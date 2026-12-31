import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addQaRole } from "./qa-role.ts";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import { Kernel } from "@mira/kernel";
import {
  AgentService,
  CoreRpcRouter,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  MiraConfigStore,
  RoleRegistry,
  SESSION_EVENT_TOPIC,
  SessionInboxService,
  SessionService,
  TeamModeService,
  pickCrossVendorVerifierModel,
  vendorOf,
} from "../src/index.ts";

const LOCALE_ENV_KEYS = ["LANG", "LC_ALL", "LC_MESSAGES", "LANGUAGE"] as const;
let savedLocaleEnv: Partial<Record<(typeof LOCALE_ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  savedLocaleEnv = {};
  for (const key of LOCALE_ENV_KEYS) {
    savedLocaleEnv[key] = process.env[key];
  }
  process.env.LANG = "zh_CN.UTF-8";
  process.env.LC_ALL = "zh_CN.UTF-8";
  process.env.LC_MESSAGES = "zh_CN.UTF-8";
  process.env.LANGUAGE = "zh_CN:zh";
});

afterEach(() => {
  for (const key of LOCALE_ENV_KEYS) {
    const prev = savedLocaleEnv[key];
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
});

function makeRuntime(): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    },
    async abort(): Promise<void> {},
    async setModel(): Promise<void> {},
    async respond(): Promise<void> {},
    async dispose(): Promise<void> {},
  });
  return {
    id: "fake",
    capabilities: () => ({
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      seq += 1;
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };
}

describe("model-vendor & cross-vendor verifier (P1-1, P1-2)", () => {
  it("classifies known vendor families and returns undefined for unknown models / routing groups (P1-1)", () => {
    expect(vendorOf("anthropic/claude-opus-5-5")).toBe("anthropic");
    expect(vendorOf("sub2api/claude-sonnet-4-5:high")).toBe("anthropic");
    expect(vendorOf("openai/gpt-5.4")).toBe("openai");
    expect(vendorOf("openai/o3-mini")).toBe("openai");
    expect(vendorOf("openai/codex-mini")).toBe("openai");
    expect(vendorOf("google/gemini-4-neon")).toBe("google");
    expect(vendorOf("deepseek/deepseek-r1")).toBe("deepseek");
    expect(vendorOf("alibaba/qwen-max")).toBe("alibaba");
    expect(vendorOf("moonshot/kimi-k2")).toBe("moonshot");
    expect(vendorOf("zhipu/glm-4.7")).toBe("zhipu");
    expect(vendorOf("xai/grok-3")).toBe("xai");
    expect(vendorOf("magpie/devin/swe-2-1")).toBe("cognition");

    // P1-1: routing group names and unknown models must NEVER fall back to first token
    expect(vendorOf("magpie/group/team-reviewer")).toBeUndefined();
    expect(vendorOf("magpie/group/team-coder")).toBeUndefined();
    expect(vendorOf("magpie/group/team-qa")).toBeUndefined();
    expect(vendorOf("custom/llama-3.3")).toBeUndefined();
  });

  it("resolves routing group before vendor comparison: rejects/switches same-vendor group and passes cross-vendor group (P1-1)", () => {
    // Author: gemini, candidate: magpie/group/team-reviewer -> resolves to gemini -> must error without verifierModels
    const sameVendorGroupErr = pickCrossVendorVerifierModel({
      authorModel: "google/gemini-4-neon",
      candidateModel: { provider: "magpie", id: "group/team-reviewer" },
      candidateResolvedModel: "google/gemini-4-neon",
      verifierModels: [],
    });
    expect(sameVendorGroupErr.ok).toBe(false);

    // Same setup, with cross-vendor verifierModels -> switches to anthropic
    const sameVendorGroupSwitched = pickCrossVendorVerifierModel({
      authorModel: "google/gemini-4-neon",
      candidateModel: { provider: "magpie", id: "group/team-reviewer" },
      candidateResolvedModel: "google/gemini-4-neon",
      verifierModels: ["google/gemini-2.5-pro", "anthropic/claude-opus-5-5"],
    });
    expect(sameVendorGroupSwitched.ok).toBe(true);
    if (sameVendorGroupSwitched.ok) {
      expect(sameVendorGroupSwitched.switched).toBe(true);
      expect(sameVendorGroupSwitched.model).toEqual({
        provider: "anthropic",
        id: "claude-opus-5-5",
      });
    }

    // Author: gemini, candidate: magpie/group/team-reviewer -> resolves to claude -> passes directly
    const crossVendorGroupPass = pickCrossVendorVerifierModel({
      authorModel: "google/gemini-4-neon",
      candidateModel: { provider: "magpie", id: "group/team-reviewer" },
      candidateResolvedModel: "anthropic/claude-opus-5-5",
      verifierModels: [],
    });
    expect(crossVendorGroupPass.ok).toBe(true);
    if (crossVendorGroupPass.ok) {
      expect(crossVendorGroupPass.switched).toBe(false);
      expect(crossVendorGroupPass.vendor).toBe("anthropic");
    }

    // Unresolvable routing group with no verifierModels -> MUST error (never pass via "team" fallback)
    const unresolvedGroupErr = pickCrossVendorVerifierModel({
      authorModel: "google/gemini-4-neon",
      candidateModel: { provider: "magpie", id: "group/team-reviewer" },
      verifierModels: [],
    });
    expect(unresolvedGroupErr.ok).toBe(false);
    if (!unresolvedGroupErr.ok) {
      expect(unresolvedGroupErr.error).toContain("magpie/group/team-reviewer 无法解析出具体模型");
      expect(unresolvedGroupErr.error).toContain("team.verifier.models");
    }
  });

  it("enforces cross-vendor routing in AgentService.spawn for reviewer roles", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
      const configStore = new MiraConfigStore(globalConfigPath);
      configStore.write({ language: "zh-CN" });
      kernel.services.register("mira.config.store", configStore);
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath,
      });
      kernel.services.register("config.layered", layered);

      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      addQaRole(kernel);
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });

      const parent = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });

      // Without team.verifier.models, spawning reviewer with same vendor must fail
      await expect(
        agents.spawn({
          parentSessionId: parent.id,
          tasks: [{ task: "review code", agent: "reviewer", name: "评审-同厂" }],
        }),
      ).rejects.toThrow(/team\.verifier\.models/);

      // Configure cross-vendor candidate -> spawn succeeds and routes reviewer to openai/gpt-5.4
      layered.set("team.verifier.models", ["openai/gpt-5.4"], {
        scope: "project",
        cwd: repoDir,
      });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "review code", agent: "reviewer", name: "评审-跨厂" }],
      });
      expect(spawned.agents[0]?.model).toBe("openai/gpt-5.4");

      await agents.dispose();
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("fails closed when the author model is unknown", () => {
    const res = pickCrossVendorVerifierModel({
      candidateModel: { provider: "openai", id: "gpt-5.4" },
      verifierModels: ["openai/gpt-5.4"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("无法确定作者模型");
  });

  describe("spawn atomicity and mandatory cross-vendor check", () => {
    async function setup(opts?: {
      readonly parentModel?: { provider: string; id: string };
      readonly verifierModels?: readonly string[];
      readonly models?: unknown;
    }) {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      if (opts?.models) kernel.services.register("models", opts.models);
      const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
      const configStore = new MiraConfigStore(globalConfigPath);
      configStore.write({ language: "zh-CN" });
      kernel.services.register("mira.config.store", configStore);
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath,
      });
      if (opts?.verifierModels) {
        layered.set("team.verifier.models", [...opts.verifierModels], {
          scope: "project",
          cwd: repoDir,
        });
      }
      kernel.services.register("config.layered", layered);
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      addQaRole(kernel);
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });
      const parent = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        ...(opts?.parentModel ? { model: opts.parentModel } : {}),
      });
      return {
        agents,
        parent,
        async cleanup() {
          await agents.dispose();
          fs.rmSync(homeDir, { recursive: true, force: true });
          fs.rmSync(repoDir, { recursive: true, force: true });
        },
      };
    }

    it("rejects a reviewer when no author model is known instead of skipping the check", async () => {
      const h = await setup({ verifierModels: ["openai/gpt-5.4"] });
      try {
        await expect(
          h.agents.spawn({
            parentSessionId: h.parent.id,
            tasks: [{ task: "review", agent: "reviewer", name: "评审-无作者" }],
          }),
        ).rejects.toThrow(/无法确定作者模型[\s\S]*(整批未派发|whole batch was NOT dispatched)/);
        expect(h.agents.listAgents({ sessionId: h.parent.id })).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    });

    it("surfaces a routing-group resolution failure instead of swallowing it", async () => {
      const h = await setup({
        parentModel: { provider: "magpie", id: "group/team-coder" },
        verifierModels: ["openai/gpt-5.4"],
        models: {
          resolveModelTarget: async () => {
            throw new Error("magpie 配置不可读");
          },
        },
      });
      try {
        await expect(
          h.agents.spawn({
            parentSessionId: h.parent.id,
            tasks: [{ task: "review", agent: "reviewer", name: "评审-分组" }],
          }),
        ).rejects.toThrow(
          /(?:resolving group magpie\/group\/team-coder failed|分组 magpie\/group\/team-coder 解析失败)[\s\S]*magpie 配置不可读[\s\S]*(?:whole batch was NOT dispatched|整批未派发)|(?:whole batch was NOT dispatched|整批未派发)[\s\S]*(?:resolving group magpie\/group\/team-coder failed|分组 magpie\/group\/team-coder 解析失败)[\s\S]*magpie 配置不可读/,
        );
        expect(h.agents.listAgents({ sessionId: h.parent.id })).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    });

    it("dispatches nothing when any task of the batch fails validation", async () => {
      const h = await setup({ parentModel: { provider: "anthropic", id: "claude-opus-5-5" } });
      try {
        await expect(
          h.agents.spawn({
            parentSessionId: h.parent.id,
            tasks: [
              { task: "a", agent: "task", name: "编码-甲" },
              { task: "b", agent: "task", name: "编码-乙" },
              { task: "review", agent: "reviewer", name: "评审-同厂" },
            ],
          }),
        ).rejects.toThrow(/(第 3 个任务「评审-同厂」|Task #3 "评审-同厂")[\s\S]*(0 个队员已创建|0 agents created)/);
        expect(h.agents.listAgents({ sessionId: h.parent.id })).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    });

    it("rejects duplicate names in one batch and names held by an active sibling", async () => {
      const h = await setup({ parentModel: { provider: "anthropic", id: "claude-opus-5-5" } });
      try {
        await expect(
          h.agents.spawn({
            parentSessionId: h.parent.id,
            tasks: [
              { task: "a", agent: "task", name: "编码-甲" },
              { task: "b", agent: "task", name: "编码-甲" },
            ],
          }),
        ).rejects.toThrow(/(在本批内重复|more than once in this batch)[\s\S]*(整批未派发|whole batch was NOT dispatched)/);
        expect(h.agents.listAgents({ sessionId: h.parent.id })).toHaveLength(0);

        const first = await h.agents.spawn({
          parentSessionId: h.parent.id,
          tasks: [{ task: "a", agent: "task", name: "编码-甲" }],
        });
        const held = h.agents.findAgent(first.agents[0]!.id)!;
        expect(["queued", "running", "waiting_approval"]).toContain(held.status);
        await expect(
          h.agents.spawn({
            parentSessionId: h.parent.id,
            tasks: [
              { task: "c", agent: "task", name: "编码-丙" },
              { task: "a again", agent: "task", name: "编码-甲" },
            ],
          }),
        ).rejects.toThrow(new RegExp(`${held.id}[\\s\\S]*(整批未派发|whole batch was NOT dispatched)`));
        expect(h.agents.listAgents({ sessionId: h.parent.id }).map((a) => a.name)).toEqual([
          "编码-甲",
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it("dispatches an author and its cross-vendor reviewer in one batch", async () => {
      const h = await setup({
        parentModel: { provider: "anthropic", id: "claude-opus-5-5" },
        verifierModels: ["openai/gpt-5.4"],
      });
      try {
        const res = await h.agents.spawn({
          parentSessionId: h.parent.id,
          tasks: [
            { task: "code", agent: "task", name: "编码-甲" },
            { task: "review", agent: "reviewer", name: "评审-甲", reviews: ["编码-甲"] },
          ],
        });
        expect(res.agents.map((a) => a.name)).toEqual(["编码-甲", "评审-甲"]);
        expect(res.agents[1]?.model).toBe("openai/gpt-5.4");
      } finally {
        await h.cleanup();
      }
    });
  });

  it("ignores ops/scout when identifying author vendor in checkMergeReadiness (P1-2)", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-p12-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-p12-repo-"));
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
      const configStore = new MiraConfigStore(globalConfigPath);
      configStore.write({ language: "zh-CN" });
      kernel.services.register("mira.config.store", configStore);
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath,
      });
      layered.set("team.rigor.strict.paths", ["src/auth/**"], {
        scope: "project",
        cwd: repoDir,
      });
      kernel.services.register("config.layered", layered);

      const sessions = new SessionService(kernel);
      addQaRole(kernel);
      new RoleRegistry(kernel);
      const teamMode = new TeamModeService(kernel);
      if (!kernel.services.has("teamMode")) {
        kernel.services.register("teamMode", teamMode);
      }

      const headSha = "0123456789abcdef0123456789abcdef01234567";
      const lead = await sessions.createSession({ cwd: repoDir, permissionMode: "auto" });

      // Simulate session where first agent is ops (cognition), second is scout (openai),
      // actual coder is google/gemini-4-neon, and reviewer also used google/gemini-4-neon!
      const mockAgents = [
        {
          id: "a_ops",
          name: "运维-环境",
          parentSessionId: lead.id,
          role: "ops",
          servedModel: "magpie/devin/swe-2-1",
          status: "idle",
        },
        {
          id: "a_scout",
          name: "侦察-目录",
          parentSessionId: lead.id,
          role: "scout",
          servedModel: "openai/gpt-5.4",
          status: "idle",
        },
        {
          id: "a_coder",
          name: "编码-鉴权",
          parentSessionId: lead.id,
          role: "coder",
          servedModel: "google/gemini-4-neon",
          status: "idle",
        },
        {
          id: "a_qa",
          name: "测试-门禁",
          parentSessionId: lead.id,
          role: "qa",
          servedModel: "google/gemini-4-neon",
          status: "idle",
          verdict: {
            outcome: "pass" as const,
            kind: "gate" as const,
            commit: headSha,
            findings: [],
            role: "qa",
            vendor: "google",
            at: 1000,
          },
        },
        {
          id: "a_rev_same",
          name: "评审-同厂",
          parentSessionId: lead.id,
          role: "reviewer",
          servedModel: "google/gemini-4-neon",
          status: "idle",
          verdict: {
            outcome: "pass" as const,
            kind: "review" as const,
            commit: headSha,
            findings: [],
            role: "reviewer",
            vendor: "google",
            at: 2000,
          },
        },
      ];

      kernel.services.register(
        "agents",
        {
          getByChildSessionId: () => undefined,
          listAgents: () => mockAgents,
          listVerdicts: () =>
            mockAgents
              .filter((a) => "verdict" in a && a.verdict)
              .map((a) => ({
                agentId: a.id,
                agentName: a.name,
                parentSessionId: a.parentSessionId,
                role: a.role,
                verdict: a.verdict!,
              })),
        },
        "test",
      );

      // Must detect coder's vendor (google) and reject google reviewer even though ops/scout came first!
      const blocked = await teamMode.checkMergeReadiness({
        cwd: repoDir,
        headSha,
        files: ["src/auth/login.ts"],
        sessionId: lead.id,
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.vendorCheckNote).toContain("google");

      // Adding a cross-vendor reviewer (anthropic) must pass
      mockAgents.push({
        id: "a_rev_cross",
        name: "评审-跨厂",
        parentSessionId: lead.id,
        role: "reviewer",
        servedModel: "anthropic/claude-opus-5-5",
        status: "idle",
        verdict: {
          outcome: "pass" as const,
          kind: "review" as const,
          commit: headSha,
          findings: [],
          role: "reviewer",
          vendor: "anthropic",
          at: 3000,
        },
      });
      const passed = await teamMode.checkMergeReadiness({
        cwd: repoDir,
        headSha,
        files: ["src/auth/login.ts"],
        sessionId: lead.id,
      });
      expect(passed.ok).toBe(true);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  describe("multi-author commit attribution, catalog auto-routing, and config.doctor", () => {
    it("allows a Claude reviewer without explicit `reviews` when Claude lead made no commits and coding teammate used Gemini", async () => {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
      try {
        const kernel = createKernel();
        kernel.services.register("runtime", makeRuntime());
        const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
        const configStore = new MiraConfigStore(globalConfigPath);
        configStore.write({ language: "zh-CN" });
        kernel.services.register("mira.config.store", configStore);
        const layered = new LayeredConfigService({
          homeDir,
          globalConfigPath,
        });
        layered.set("team.perCallModel.enabled", true, {
          scope: "project",
          cwd: repoDir,
        });
        layered.set(
          "team.perCallModel.allow",
          ["google/gemini-3.1-pro", "anthropic/claude-sonnet-4-6"],
          {
            scope: "project",
            cwd: repoDir,
          },
        );
        kernel.services.register("config.layered", layered);

        const sessions = new SessionService(kernel);
        const inbox = new SessionInboxService(kernel, sessions);
        addQaRole(kernel);
        const roles = new RoleRegistry(kernel);
        const agents = new AgentService(kernel, sessions, roles, inbox, {
          getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
        });

        // Lead uses Claude (anthropic), makes NO commits on the branch
        const lead = await sessions.createSession({
          cwd: repoDir,
          permissionMode: "auto",
          model: { provider: "anthropic", id: "claude-opus-5-5" },
        });

        // Coding teammate runs on Gemini (google)
        await agents.spawn({
          parentSessionId: lead.id,
          tasks: [
            {
              task: "implement order coupon validation",
              agent: "task",
              name: "编码-订单",
              model: "google/gemini-3.1-pro",
            },
          ],
        });

        // Reviewer uses Claude (anthropic) WITHOUT passing `reviews` and WITHOUT team.verifier.models:
        // must NOT falsely collide with the non-committing Claude lead!
        const rev = await agents.spawn({
          parentSessionId: lead.id,
          tasks: [
            {
              task: "review order coupon validation",
              agent: "reviewer",
              name: "评审-独立",
              model: "anthropic/claude-sonnet-4-6",
            },
          ],
        });
        expect(rev.agents[0]?.model).toBe("anthropic/claude-sonnet-4-6");

        await agents.dispose();
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    });

    it("tracks git commits from both coding teammates and lead, auto-routes from ModelService.listModels to a 3rd vendor, and surfaces exact commit SHAs + servedModels on conflict & lower_rigor", async () => {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
      try {
        // Initialize real git repo so tool commit tracking records actual commit SHAs
        execFileSync("git", ["init", repoDir], { stdio: "ignore" });
        execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
        execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
        fs.mkdirSync(path.join(repoDir, "src", "order"), { recursive: true });
        fs.writeFileSync(path.join(repoDir, "src", "order", "OrderService.java"), "class OrderService {}\n");
        execFileSync("git", ["-C", repoDir, "add", "."]);
        execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

        const catalogList: Array<{
          provider: string;
          id: string;
          available: boolean;
          stale?: boolean;
        }> = [
          { provider: "google", id: "gemini-3.1-pro", available: true },
          { provider: "anthropic", id: "claude-opus-5-5", available: true },
          { provider: "openai", id: "gpt-4o-stale", available: true, stale: true },
        ];

        const kernel = createKernel();
        kernel.services.register("runtime", makeRuntime());
        kernel.services.register("models", {
          listModels: async () => catalogList,
        });
        const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
        const configStore = new MiraConfigStore(globalConfigPath);
        configStore.write({ language: "zh-CN" });
        kernel.services.register("mira.config.store", configStore);
        const layered = new LayeredConfigService({
          homeDir,
          globalConfigPath,
        });
        layered.set(
          "team.rigor.strict.paths",
          ["/**/*{Order,Cart,Payment}*.java"],
          { scope: "project", cwd: repoDir },
        );
        layered.set("team.perCallModel.enabled", true, {
          scope: "project",
          cwd: repoDir,
        });
        layered.set(
          "team.perCallModel.allow",
          ["google/gemini-3.1-pro", "anthropic/claude-sonnet-4-6"],
          {
            scope: "project",
            cwd: repoDir,
          },
        );
        kernel.services.register("config.layered", layered);

        const sessions = new SessionService(kernel);
        const inbox = new SessionInboxService(kernel, sessions);
        addQaRole(kernel);
        const roles = new RoleRegistry(kernel);
        const agents = new AgentService(kernel, sessions, roles, inbox, {
          getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
        });
        if (!kernel.services.has("agents")) {
          kernel.services.register("agents", agents);
        }
        const teamMode = new TeamModeService(kernel);
        if (!kernel.services.has("teamMode")) {
          kernel.services.register("teamMode", teamMode);
        }

        // Lead uses Claude (anthropic)
        const lead = await sessions.createSession({
          cwd: repoDir,
          permissionMode: "auto",
          model: { provider: "anthropic", id: "claude-opus-5-5" },
        });
        await teamMode.setMode({ sessionId: lead.id, mode: "on" });

        // Spawn Gemini coding teammate
        const coderSpawn = await agents.spawn({
          parentSessionId: lead.id,
          tasks: [
            {
              task: "implement order service",
              agent: "task",
              name: "编码-1",
              model: "google/gemini-3.1-pro",
              isolated: false,
            },
          ],
        });
        const coderRecord = agents.findAgent(coderSpawn.agents[0]!.id)!;

        // 1) Coding teammate commits a change on Gemini
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRecord.childSessionId,
          event: {
            type: "tool.start",
            id: "call_coder_commit",
            name: "bash",
            input: { command: 'git commit -am "feat: order logic"' },
          },
        });
        fs.writeFileSync(
          path.join(repoDir, "src", "order", "OrderService.java"),
          "class OrderService { int total() { return 1; } }\n",
        );
        execFileSync("git", ["-C", repoDir, "commit", "-am", "feat: order logic"], {
          stdio: "ignore",
        });
        const coderSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRecord.childSessionId,
          event: {
            type: "tool.end",
            id: "call_coder_commit",
            name: "bash",
            output: "committed",
          },
        });

        // 2) Lead directly commits a follow-up patch on Claude!
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: lead.id,
          event: {
            type: "tool.start",
            id: "call_lead_commit",
            name: "bash",
            input: { command: 'git commit -am "fix: lead follow-up tweak"' },
          },
        });
        fs.writeFileSync(
          path.join(repoDir, "src", "order", "OrderService.java"),
          "class OrderService { int total() { return 2; } }\n",
        );
        execFileSync(
          "git",
          ["-C", repoDir, "commit", "-am", "fix: lead follow-up tweak"],
          { stdio: "ignore" },
        );
        const leadSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: lead.id,
          event: {
            type: "tool.end",
            id: "call_lead_commit",
            name: "bash",
            output: "committed",
          },
        });

        const recorded = agents.getAuthoredCommits(lead.id, {
          cwd: repoDir,
          headSha: leadSha,
        });
        expect(recorded.map((c) => [c.commit, c.vendor])).toEqual([
          [coderSha, "google"],
          [leadSha, "anthropic"],
        ]);

        // With only Google + Anthropic available (and stale OpenAI ignored), spawning reviewer MUST fail closed
        // and report BOTH conflicting commit SHAs and servedModels!
        let spawnErr = "";
        try {
          await agents.spawn({
            parentSessionId: lead.id,
            tasks: [{ task: "review", agent: "reviewer", name: "评审-冲突" }],
          });
        } catch (err) {
          spawnErr = err instanceof Error ? err.message : String(err);
        }
        expect(spawnErr).toContain('Task #1 "评审-冲突" failed dispatch validation:');
        expect(spawnErr).toContain("没有可用的异厂商核验模型（候选模型同属厂商 anthropic，已与作者冲突）。");
        expect(spawnErr).toContain("whole batch was NOT dispatched");
        expect(spawnErr).toContain("冲突作者（按厂商汇总）：google：编码-1；anthropic：主控");
        expect(spawnErr).toContain("team://rigor");
        expect(spawnErr).not.toContain(coderSha.slice(0, 8));
        expect(spawnErr).not.toContain(leadSha.slice(0, 8));

        // lower_rigor approval card MUST include conflicting commit SHAs and servedModels for the user
        let approvalSummary = "";
        const origRequestApproval = sessions.requestInteractiveApproval.bind(sessions);
        sessions.requestInteractiveApproval = async (_sid, req) => {
          const detailObj = req.detail as { summary?: string };
          approvalSummary = detailObj?.summary ?? JSON.stringify(req.detail);
          return { kind: "allow" };
        };
        if (!kernel.services.has("sessions")) {
          kernel.services.register("sessions", sessions);
        }
        const lowered = await teamMode.requestRigorLower({
          sessionId: lead.id,
          to: "standard",
          reason: "当前仅连接 Google 与 Anthropic 两个渠道，无第三厂商可用",
          headSha: leadSha,
          cwd: repoDir,
        });
        sessions.requestInteractiveApproval = origRequestApproval;
        expect(lowered.ok).toBe(true);
        if (lowered.ok && lowered.approved) {
          expect(lowered.conflictingAuthors?.length).toBeGreaterThanOrEqual(2);
        }
        expect(approvalSummary).toContain(coderSha.slice(0, 8));
        expect(approvalSummary).toContain("google/gemini-3.1-pro");
        expect(approvalSummary).toContain(leadSha.slice(0, 8));
        expect(approvalSummary).toContain("anthropic/claude-opus-5-5");

        // Once a 3rd vendor (OpenAI) is available in ModelService.listModels, reviewer auto-routes to it
        // even with team.verifier.models completely empty!
        catalogList.push({
          provider: "openai",
          id: "gpt-5.4",
          available: true,
        });
        const routed = await agents.spawn({
          parentSessionId: lead.id,
          tasks: [{ task: "review", agent: "reviewer", name: "评审-自动跨厂" }],
        });
        expect(routed.agents[0]?.model).toBe("openai/gpt-5.4");

        await agents.dispose();
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    });

    it("reports an error in config.doctor when strict rigor lacks any cross-vendor model and passes when 2+ vendors exist in catalog", async () => {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
      try {
        const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
        const catalogModels: Array<{
          provider: string;
          id: string;
          available: boolean;
        }> = [
          { provider: "anthropic", id: "claude-opus-5-5", available: true },
          { provider: "anthropic", id: "claude-sonnet-4-6", available: true },
        ];

        const kernel = new Kernel();
        const store = new MiraConfigStore(globalConfigPath);
        kernel.services.register("mira.config.store", store, "test");
        const layered = new LayeredConfigService({
          homeDir,
          globalConfigPath,
        });
        layered.set(
          "team.rigor.strict.paths",
          ["/**/*{Order,Payment}*.java"],
          { scope: "project", cwd: repoDir },
        );
        kernel.services.register("config.layered", layered, "test");

        const router = new CoreRpcRouter(kernel);
        router.models.listModels = (async () => catalogModels) as never;

        // Single-vendor environment -> error on team.verifier.models
        const singleVendorReport = (await router.dispatch("config.doctor", {
          cwd: repoDir,
        })) as {
          ok: boolean;
          issues: Array<{ key?: string; severity: string; reason: string }>;
        };
        expect(singleVendorReport.ok).toBe(false);
        expect(
          singleVendorReport.issues.some(
            (i) =>
              i.key === "team.verifier.models" && i.severity === "error",
          ),
        ).toBe(true);

        // Add a second vendor to available model catalog (still zero team.verifier.models) -> ok: true!
        catalogModels.push({
          provider: "openai",
          id: "gpt-5.4",
          available: true,
        });
        const multiVendorReport = (await router.dispatch("config.doctor", {
          cwd: repoDir,
        })) as {
          ok: boolean;
          issues: Array<{ key?: string; severity: string }>;
        };
        expect(multiVendorReport.ok).toBe(true);
        expect(
          multiVendorReport.issues.some(
            (i) => i.key === "team.verifier.models" && i.severity === "error",
          ),
        ).toBe(false);
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    });
  });

  describe("shared checkout commit attribution accuracy", () => {
    function initTestGitRepo(dir: string): string {
      execFileSync("git", ["init", dir], { stdio: "ignore" });
      execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
      execFileSync("git", ["-C", dir, "checkout", "-b", "dev"], { stdio: "ignore" });
      fs.mkdirSync(path.join(dir, "src", "order"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".gitignore"), ".mira/\n");
      fs.writeFileSync(
        path.join(dir, "src", "order", "OrderService.java"),
        "class OrderService { int v = 0; }\n",
      );
      execFileSync("git", ["-C", dir, "add", "."]);
      execFileSync("git", ["-C", dir, "commit", "-m", "init"], { stdio: "ignore" });
      return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
    }

    async function setupRiggedEnv(
      prefix: string,
      catalogList: Array<{ provider: string; id: string; available: boolean }>,
    ) {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-home-`));
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-repo-`));
      const initSha = initTestGitRepo(repoDir);

      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      kernel.services.register("models", {
        listModels: async () => catalogList,
      });
      const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
      const configStore = new MiraConfigStore(globalConfigPath);
      configStore.write({ language: "zh-CN" });
      kernel.services.register("mira.config.store", configStore);
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath,
      });
      layered.set(
        "team.rigor.strict.paths",
        ["/**/*{Order,Cart,Payment}*.java"],
        { scope: "project", cwd: repoDir },
      );
      layered.set("team.perCallModel.enabled", true, {
        scope: "project",
        cwd: repoDir,
      });
      layered.set(
        "team.perCallModel.allow",
        [
          "google/gemini-3.1-pro",
          "deepseek/deepseek-v3.2",
          "anthropic/claude-opus-5-5",
          "openai/gpt-5.4",
        ],
        { scope: "project", cwd: repoDir },
      );
      kernel.services.register("config.layered", layered);

      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      addQaRole(kernel);
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });
      if (!kernel.services.has("agents")) {
        kernel.services.register("agents", agents);
      }
      const teamMode = new TeamModeService(kernel);
      if (!kernel.services.has("teamMode")) {
        kernel.services.register("teamMode", teamMode);
      }

      const lead = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      await teamMode.setMode({ sessionId: lead.id, mode: "on" });

      return { homeDir, repoDir, initSha, kernel, sessions, agents, teamMode, lead };
    }

    it("attributes agy run_command commit only to Gemini coder while DeepSeek QA runs in shared checkout, allowing DeepSeek review and matching merge-readiness vendors", async () => {
      const env = await setupRiggedEnv("mira-1074a", [
        { provider: "google", id: "gemini-3.1-pro", available: true },
        { provider: "deepseek", id: "deepseek-v3.2", available: true },
        { provider: "anthropic", id: "claude-opus-5-5", available: true },
      ]);
      try {
        const spawnRes = await env.agents.spawn({
          parentSessionId: env.lead.id,
          tasks: [
            {
              task: "fix order gate threshold",
              agent: "task",
              name: "编码-门禁修复",
              model: "google/gemini-3.1-pro",
              isolated: false,
            },
            {
              task: "verify invoice gate",
              agent: "qa",
              name: "质检-发票门槛门禁",
              model: "deepseek/deepseek-v3.2",
              isolated: false,
            },
          ],
        });
        const coderRec = env.agents.findAgent(spawnRes.agents[0]!.id)!;
        const qaRec = env.agents.findAgent(spawnRes.agents[1]!.id)!;

        // Seed QA checkout baseline at initSha to simulate QA running during coder's commit.
        const agentsInternal = env.agents as unknown as {
          ensureTurnState: (id: string) => {
            checkoutBaseline?: {
              cwd: string;
              headCommit: string;
              dirtyByFile: Map<string, { added: number; removed: number }>;
            };
          };
          finalizeTurnAfterPrompt: (id: string) => Promise<void>;
        };
        agentsInternal.ensureTurnState(qaRec.id).checkoutBaseline = {
          cwd: env.repoDir,
          headCommit: env.initSha,
          dirtyByFile: new Map(),
        };

        // Coder commits via agy `run_command` (with `CommandLine` and `Cwd`).
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: {
            type: "tool.start",
            id: "agy_commit_1",
            name: "run_command",
            input: {
              CommandLine: 'git commit -am "fix: gate threshold"',
              Cwd: env.repoDir,
            },
          },
        });
        fs.writeFileSync(
          path.join(env.repoDir, "src", "order", "OrderService.java"),
          "class OrderService { int v = 1; }\n",
        );
        execFileSync("git", ["-C", env.repoDir, "commit", "-am", "fix: gate threshold"], {
          stdio: "ignore",
        });
        const coderSha = execFileSync("git", ["-C", env.repoDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: {
            type: "tool.end",
            id: "agy_commit_1",
            output: "committed",
          },
        });

        // Lead also commits a tweak on anthropic.
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: env.lead.id,
          event: {
            type: "tool.start",
            id: "lead_commit_1",
            name: "run_command",
            input: {
              CommandLine: 'git commit -am "fix: lead tweak"',
              Cwd: env.repoDir,
            },
          },
        });
        fs.writeFileSync(
          path.join(env.repoDir, "src", "order", "OrderService.java"),
          "class OrderService { int v = 2; }\n",
        );
        execFileSync("git", ["-C", env.repoDir, "commit", "-am", "fix: lead tweak"], {
          stdio: "ignore",
        });
        const leadSha = execFileSync("git", ["-C", env.repoDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: env.lead.id,
          event: {
            type: "tool.end",
            id: "lead_commit_1",
            output: "committed",
          },
        });

        // QA finishes AFTER coder & lead commits: QA MUST NOT become an author of either commit.
        await agentsInternal.finalizeTurnAfterPrompt(qaRec.id);

        const recorded = env.agents.getAuthoredCommits(env.lead.id, {
          cwd: env.repoDir,
          headSha: leadSha,
        });
        expect(recorded.map((c) => [c.commit, c.actor, c.vendor])).toEqual([
          [coderSha, "编码-门禁修复", "google"],
          [leadSha, "lead", "anthropic"],
        ]);

        // Dispatch validation allows DeepSeek reviewer (not blocked by fake deepseek author).
        const revSpawn = await env.agents.spawn({
          parentSessionId: env.lead.id,
          tasks: [
            {
              task: "review order gate",
              agent: "reviewer",
              name: "评审-deepseek",
              model: "deepseek/deepseek-v3.2",
            },
          ],
        });
        expect(revSpawn.agents[0]?.model).toBe("deepseek/deepseek-v3.2");

        // Merge-readiness check sees the exact same author vendors (google + anthropic),
        // so DeepSeek review passes while google/anthropic self-reviews are rejected.
        const teamModeInternal = env.teamMode as unknown as {
          resolveSessionAuthorAttributions: (
            rootId: string,
            opts?: { readonly cwd?: string; readonly headSha?: string },
          ) => Promise<readonly { readonly actor: string; readonly vendor?: string }[]>;
        };
        const resolvedAuthors = await teamModeInternal.resolveSessionAuthorAttributions(
          env.lead.id,
          { cwd: env.repoDir, headSha: leadSha },
        );
        expect(
          new Set(resolvedAuthors.map((a) => a.vendor).filter(Boolean)),
        ).toEqual(new Set(["google", "anthropic"]));
        expect(
          resolvedAuthors.some((a) => a.actor === "质检-发票门槛门禁"),
        ).toBe(false);

        const qaAgent = env.agents.findAgent(qaRec.id)!;
        const qaYield = await env.agents.recordYield(qaAgent.childSessionId!, {
          data: { ok: true },
          verdict: {
            outcome: "pass",
            kind: "gate",
            commit: leadSha,
            findings: [],
          },
        });
        expect(qaYield.ok).toBe(true);
        await agentsInternal.finalizeTurnAfterPrompt(qaAgent.id);
        const revAgent = env.agents.findAgent(revSpawn.agents[0]!.id)!;
        const revYield = await env.agents.recordYield(revAgent.childSessionId!, {
          data: { ok: true },
          verdict: {
            outcome: "pass",
            kind: "review",
            commit: leadSha,
            findings: [],
          },
        });
        expect(revYield.ok).toBe(true);
        await agentsInternal.finalizeTurnAfterPrompt(revAgent.id);
        const readiness = await env.teamMode.checkMergeReadiness({
          cwd: env.repoDir,
          headSha: leadSha,
          files: ["src/order/OrderService.java"],
          sessionId: env.lead.id,
        });
        expect(readiness.vendorCheckNote).toBeUndefined();
        expect(readiness.missing).toEqual([]);
        expect(readiness.ok).toBe(true);

        await env.agents.dispose();
      } finally {
        fs.rmSync(env.homeDir, { recursive: true, force: true });
        fs.rmSync(env.repoDir, { recursive: true, force: true });
      }
    });

    it("attributes backgrounded run_command commits that finish after tool.end regardless of whether QA delivers before or after", async () => {
      for (const qaDeliversFirst of [true, false]) {
        const env = await setupRiggedEnv(
          qaDeliversFirst ? "mira-1074b1" : "mira-1074b2",
          [
            { provider: "google", id: "gemini-3.1-pro", available: true },
            { provider: "deepseek", id: "deepseek-v3.2", available: true },
            { provider: "anthropic", id: "claude-opus-5-5", available: true },
          ],
        );
        try {
          const spawnRes = await env.agents.spawn({
            parentSessionId: env.lead.id,
            tasks: [
              {
                task: "fix order gate in background",
                agent: "task",
                name: "编码-后台",
                model: "google/gemini-3.1-pro",
                isolated: false,
              },
              {
                task: "qa check",
                agent: "qa",
                name: "质检-并发",
                model: "deepseek/deepseek-v3.2",
                isolated: false,
              },
            ],
          });
          const coderRec = env.agents.findAgent(spawnRes.agents[0]!.id)!;
          const qaRec = env.agents.findAgent(spawnRes.agents[1]!.id)!;
          const agentsInternal = env.agents as unknown as {
            ensureTurnState: (id: string) => {
              checkoutBaseline?: {
                cwd: string;
                headCommit: string;
                dirtyByFile: Map<string, { added: number; removed: number }>;
              };
            };
            finalizeTurnAfterPrompt: (id: string) => Promise<void>;
          };
          agentsInternal.ensureTurnState(qaRec.id).checkoutBaseline = {
            cwd: env.repoDir,
            headCommit: env.initSha,
            dirtyByFile: new Map(),
          };

          // Coder starts run_command and tool.end fires BEFORE git commit lands (backgrounded).
          env.kernel.events.emit(SESSION_EVENT_TOPIC, {
            sessionId: coderRec.childSessionId,
            event: {
              type: "tool.start",
              id: "agy_bg_commit",
              name: "run_command",
              input: {
                CommandLine: 'git commit -am "fix: background commit"',
                Cwd: env.repoDir,
              },
            },
          });
          env.kernel.events.emit(SESSION_EVENT_TOPIC, {
            sessionId: coderRec.childSessionId,
            event: {
              type: "tool.end",
              id: "agy_bg_commit",
              output: "Command is still running in the background (task_id=bg1)",
            },
          });

          if (qaDeliversFirst) {
            // QA delivers BEFORE the background commit even finishes.
            await agentsInternal.finalizeTurnAfterPrompt(qaRec.id);
          }

          // Background commit finishes later.
          fs.writeFileSync(
            path.join(env.repoDir, "src", "order", "OrderService.java"),
            "class OrderService { int v = 42; }\n",
          );
          execFileSync(
            "git",
            ["-C", env.repoDir, "commit", "-am", "fix: background commit"],
            { stdio: "ignore" },
          );
          const bgSha = execFileSync("git", ["-C", env.repoDir, "rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim();

          if (!qaDeliversFirst) {
            // QA delivers AFTER the background commit finishes.
            await agentsInternal.finalizeTurnAfterPrompt(qaRec.id);
          }

          // Reading authored commits triggers deferred sweep and attributes bgSha to coder only.
          const recorded = env.agents.getAuthoredCommits(env.lead.id, {
            cwd: env.repoDir,
            headSha: bgSha,
          });
          expect(recorded.map((c) => [c.commit, c.actor, c.vendor])).toEqual([
            [bgSha, "编码-后台", "google"],
          ]);

          // DeepSeek reviewer dispatch succeeds (no false deepseek author).
          const rev = await env.agents.spawn({
            parentSessionId: env.lead.id,
            tasks: [
              {
                task: "review bg commit",
                agent: "reviewer",
                name: "评审-后台",
                model: "deepseek/deepseek-v3.2",
              },
            ],
          });
          expect(rev.agents[0]?.model).toBe("deepseek/deepseek-v3.2");

          const teamModeInternal = env.teamMode as unknown as {
            resolveSessionAuthorAttributions: (
              rootId: string,
              opts?: { readonly cwd?: string; readonly headSha?: string },
            ) => Promise<readonly { readonly actor: string; readonly vendor?: string }[]>;
          };
          const resolvedAuthors = await teamModeInternal.resolveSessionAuthorAttributions(
            env.lead.id,
            { cwd: env.repoDir, headSha: bgSha },
          );
          expect(
            new Set(resolvedAuthors.map((a) => a.vendor).filter(Boolean)),
          ).toEqual(new Set(["google"]));

          const revAgent = env.agents.findAgent(rev.agents[0]!.id)!;
          expect(
            (
              await env.agents.recordYield(qaRec.childSessionId!, {
                data: { ok: true },
                verdict: {
                  outcome: "pass",
                  kind: "gate",
                  commit: bgSha,
                  findings: [],
                },
              })
            ).ok,
          ).toBe(true);
          await agentsInternal.finalizeTurnAfterPrompt(qaRec.id);
          expect(
            (
              await env.agents.recordYield(revAgent.childSessionId!, {
                data: { ok: true },
                verdict: {
                  outcome: "pass",
                  kind: "review",
                  commit: bgSha,
                  findings: [],
                },
              })
            ).ok,
          ).toBe(true);
          await agentsInternal.finalizeTurnAfterPrompt(revAgent.id);
          const readiness = await env.teamMode.checkMergeReadiness({
            cwd: env.repoDir,
            headSha: bgSha,
            files: ["src/order/OrderService.java"],
            sessionId: env.lead.id,
          });
          expect(readiness.vendorCheckNote).toBeUndefined();
        expect(readiness.missing).toEqual([]);
        expect(readiness.ok).toBe(true);

          await env.agents.dispose();
        } finally {
          fs.rmSync(env.homeDir, { recursive: true, force: true });
          fs.rmSync(env.repoDir, { recursive: true, force: true });
        }
      }
    });

    it("enforces explicit over inferred precedence and never lets inferred overwrite explicit", async () => {
      const env = await setupRiggedEnv("mira-1074c", [
        { provider: "google", id: "gemini-3.1-pro", available: true },
        { provider: "deepseek", id: "deepseek-v3.2", available: true },
      ]);
      try {
        // Explicit first -> inferred must be ignored.
        env.agents.recordAuthoredCommit(env.lead.id, {
          commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          actor: "编码-1",
          role: "coder",
          servedModel: "google/gemini-3.1-pro",
          cwd: env.repoDir,
          source: "explicit",
        });
        env.agents.recordAuthoredCommit(env.lead.id, {
          commit: "aaaaaaaa",
          actor: "质检-误记",
          role: "qa",
          servedModel: "deepseek/deepseek-v3.2",
          cwd: env.repoDir,
          source: "inferred",
        });

        // Inferred first -> explicit corrects it.
        env.agents.recordAuthoredCommit(env.lead.id, {
          commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          actor: "编码-错",
          role: "coder",
          servedModel: "deepseek/deepseek-v3.2",
          cwd: env.repoDir,
          source: "inferred",
        });
        env.agents.recordAuthoredCommit(env.lead.id, {
          commit: "bbbbbbbb",
          actor: "编码-真",
          role: "coder",
          servedModel: "google/gemini-3.1-pro",
          cwd: env.repoDir,
          source: "explicit",
        });

        const list = env.agents.getAuthoredCommits(env.lead.id);
        expect(list.map((c) => [c.commit?.slice(0, 8), c.actor, c.vendor, c.source])).toEqual([
          ["aaaaaaaa", "编码-1", "google", "explicit"],
          ["bbbbbbbb", "编码-真", "google", "explicit"],
        ]);

        await env.agents.dispose();
      } finally {
        fs.rmSync(env.homeDir, { recursive: true, force: true });
        fs.rmSync(env.repoDir, { recursive: true, force: true });
      }
    });

    it("excludes upstream commits from merge and fast-forward origin/dev while keeping the merge commit itself", async () => {
      const env = await setupRiggedEnv("mira-1074d", [
        { provider: "google", id: "gemini-3.1-pro", available: true },
        { provider: "anthropic", id: "claude-opus-5-5", available: true },
        { provider: "deepseek", id: "deepseek-v3.2", available: true },
      ]);
      const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-remote-"));
      const upstreamDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-up-"));
      try {
        execFileSync("git", ["init", "--bare", remoteDir], { stdio: "ignore" });
        execFileSync("git", ["-C", env.repoDir, "remote", "add", "origin", remoteDir]);
        execFileSync("git", ["-C", env.repoDir, "push", "-u", "origin", "dev"], {
          stdio: "ignore",
        });
        execFileSync("git", ["clone", remoteDir, upstreamDir], { stdio: "ignore" });
        execFileSync("git", ["-C", upstreamDir, "config", "user.name", "Other"]);
        execFileSync("git", ["-C", upstreamDir, "config", "user.email", "other@example.com"]);
        execFileSync("git", ["-C", upstreamDir, "checkout", "dev"], { stdio: "ignore" });

        // Upstream commit 1 (fast-forward into local repo)
        fs.writeFileSync(path.join(upstreamDir, "up1.txt"), "up1\n");
        execFileSync("git", ["-C", upstreamDir, "add", "."]);
        execFileSync("git", ["-C", upstreamDir, "commit", "-m", "upstream ff"], {
          stdio: "ignore",
        });
        const upFfSha = execFileSync("git", ["-C", upstreamDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        execFileSync("git", ["-C", upstreamDir, "push", "origin", "dev"], {
          stdio: "ignore",
        });

        const coderSpawn = await env.agents.spawn({
          parentSessionId: env.lead.id,
          tasks: [
            {
              task: "sync origin/dev",
              agent: "task",
              name: "编码-同步主线",
              model: "google/gemini-3.1-pro",
              isolated: false,
            },
          ],
        });
        const coderRec = env.agents.findAgent(coderSpawn.agents[0]!.id)!;

        // Fast-forward merge origin/dev via run_command
        execFileSync("git", ["-C", env.repoDir, "fetch", "origin"], { stdio: "ignore" });
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: {
            type: "tool.start",
            id: "ff_merge",
            name: "run_command",
            input: { CommandLine: "git merge origin/dev", Cwd: env.repoDir },
          },
        });
        execFileSync("git", ["-C", env.repoDir, "merge", "origin/dev"], {
          stdio: "ignore",
        });
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: { type: "tool.end", id: "ff_merge", output: "Fast-forward" },
        });

        // Upstream commit 2 + local commit -> non-FF merge commit
        fs.writeFileSync(path.join(upstreamDir, "up2.txt"), "up2\n");
        execFileSync("git", ["-C", upstreamDir, "add", "."]);
        execFileSync("git", ["-C", upstreamDir, "commit", "-m", "upstream merge"], {
          stdio: "ignore",
        });
        const upMergeSha = execFileSync("git", ["-C", upstreamDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        execFileSync("git", ["-C", upstreamDir, "push", "origin", "dev"], {
          stdio: "ignore",
        });

        fs.writeFileSync(
          path.join(env.repoDir, "src", "order", "OrderService.java"),
          "class OrderService { int v = 9; }\n",
        );
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: {
            type: "tool.start",
            id: "local_commit",
            name: "run_command",
            input: {
              CommandLine: 'git commit -am "feat: local change"',
              Cwd: env.repoDir,
            },
          },
        });
        execFileSync("git", ["-C", env.repoDir, "commit", "-am", "feat: local change"], {
          stdio: "ignore",
        });
        const localSha = execFileSync("git", ["-C", env.repoDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: { type: "tool.end", id: "local_commit", output: "committed" },
        });

        execFileSync("git", ["-C", env.repoDir, "fetch", "origin"], { stdio: "ignore" });
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: {
            type: "tool.start",
            id: "non_ff_merge",
            name: "run_command",
            input: { CommandLine: "git merge --no-edit origin/dev", Cwd: env.repoDir },
          },
        });
        execFileSync("git", ["-C", env.repoDir, "merge", "--no-edit", "origin/dev"], {
          stdio: "ignore",
        });
        const mergeSha = execFileSync("git", ["-C", env.repoDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: coderRec.childSessionId,
          event: { type: "tool.end", id: "non_ff_merge", output: "Merge made" },
        });

        const recordedShas = env.agents
          .getAuthoredCommits(env.lead.id, { cwd: env.repoDir, headSha: mergeSha })
          .map((c) => c.commit);
        expect(recordedShas).toContain(localSha);
        expect(recordedShas).toContain(mergeSha);
        expect(recordedShas).not.toContain(upFfSha);
        expect(recordedShas).not.toContain(upMergeSha);

        await env.agents.dispose();
      } finally {
        fs.rmSync(remoteDir, { recursive: true, force: true });
        fs.rmSync(upstreamDir, { recursive: true, force: true });
        fs.rmSync(env.homeDir, { recursive: true, force: true });
        fs.rmSync(env.repoDir, { recursive: true, force: true });
      }
    });

    it("still records QA as an author and excludes its vendor when QA genuinely commits code via run_command", async () => {
      const env = await setupRiggedEnv("mira-1074e", [
        { provider: "google", id: "gemini-3.1-pro", available: true },
        { provider: "deepseek", id: "deepseek-v3.2", available: true },
        { provider: "anthropic", id: "claude-opus-5-5", available: true },
      ]);
      try {
        const spawnRes = await env.agents.spawn({
          parentSessionId: env.lead.id,
          tasks: [
            {
              task: "coder task",
              agent: "task",
              name: "编码-1",
              model: "google/gemini-3.1-pro",
              isolated: false,
            },
            {
              task: "qa fixes test and commits",
              agent: "qa",
              name: "质检-真提交",
              model: "deepseek/deepseek-v3.2",
              isolated: false,
            },
          ],
        });
        const qaRec = env.agents.findAgent(spawnRes.agents[1]!.id)!;

        // QA explicitly commits via run_command.
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: qaRec.childSessionId,
          event: {
            type: "tool.start",
            id: "qa_commit",
            name: "run_command",
            input: {
              CommandLine: 'git commit -am "fix: qa genuine commit"',
              Cwd: env.repoDir,
            },
          },
        });
        fs.writeFileSync(
          path.join(env.repoDir, "src", "order", "OrderService.java"),
          "class OrderService { int v = 77; }\n",
        );
        execFileSync(
          "git",
          ["-C", env.repoDir, "commit", "-am", "fix: qa genuine commit"],
          { stdio: "ignore" },
        );
        const qaSha = execFileSync("git", ["-C", env.repoDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        env.kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: qaRec.childSessionId,
          event: { type: "tool.end", id: "qa_commit", output: "committed" },
        });

        const recorded = env.agents.getAuthoredCommits(env.lead.id, {
          cwd: env.repoDir,
          headSha: qaSha,
        });
        expect(recorded.map((c) => [c.commit, c.actor, c.vendor])).toEqual([
          [qaSha, "质检-真提交", "deepseek"],
        ]);

        // Dispatching a DeepSeek reviewer MUST switch away from deepseek (and google coder) to anthropic!
        const rev = await env.agents.spawn({
          parentSessionId: env.lead.id,
          tasks: [
            {
              task: "review qa fix",
              agent: "reviewer",
              name: "评审-排除质检厂商",
              model: "deepseek/deepseek-v3.2",
            },
          ],
        });
        expect(rev.agents[0]?.model).toBe("anthropic/claude-opus-5-5");

        const teamModeInternal = env.teamMode as unknown as {
          resolveSessionAuthorAttributions: (
            rootId: string,
            opts?: { readonly cwd?: string; readonly headSha?: string },
          ) => Promise<readonly { readonly actor: string; readonly vendor?: string }[]>;
        };
        const resolvedAuthors = await teamModeInternal.resolveSessionAuthorAttributions(
          env.lead.id,
          { cwd: env.repoDir, headSha: qaSha },
        );
        expect(
          new Set(resolvedAuthors.map((a) => a.vendor).filter(Boolean)),
        ).toEqual(new Set(["deepseek", "google"]));

        // Merge readiness MUST pass with anthropic review + qa gate.
        const agentsInternal = env.agents as unknown as {
          finalizeTurnAfterPrompt: (id: string) => Promise<void>;
        };
        expect(
          (
            await env.agents.recordYield(qaRec.childSessionId!, {
              data: { ok: true },
              verdict: {
                outcome: "pass",
                kind: "gate",
                commit: qaSha,
                findings: [],
              },
            })
          ).ok,
        ).toBe(true);
        await agentsInternal.finalizeTurnAfterPrompt(qaRec.id);
        const goodRev = await env.agents.spawn({
          parentSessionId: env.lead.id,
          tasks: [
            {
              task: "review qa fix",
              agent: "reviewer",
              name: "评审-跨厂安检",
              model: "anthropic/claude-opus-5-5",
            },
          ],
        });
        const goodRevAgent = env.agents.findAgent(goodRev.agents[0]!.id)!;
        expect(
          (
            await env.agents.recordYield(goodRevAgent.childSessionId!, {
              data: { ok: true },
              verdict: {
                outcome: "pass",
                kind: "review",
                commit: qaSha,
                findings: [],
              },
            })
          ).ok,
        ).toBe(true);
        await agentsInternal.finalizeTurnAfterPrompt(goodRevAgent.id);
        const readiness = await env.teamMode.checkMergeReadiness({
          cwd: env.repoDir,
          headSha: qaSha,
          files: ["src/order/OrderService.java"],
          sessionId: env.lead.id,
        });
        expect(readiness.vendorCheckNote).toBeUndefined();
        expect(readiness.missing).toEqual([]);
        expect(readiness.ok).toBe(true);

        await env.agents.dispose();
      } finally {
        fs.rmSync(env.homeDir, { recursive: true, force: true });
        fs.rmSync(env.repoDir, { recursive: true, force: true });
      }
    });
  });
});
