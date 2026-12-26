import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, MODEL_PROVIDER_POINT } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import type {
  AgentRuntime,
  ModelInfo,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  ThinkingLevel,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  RoleRegistry,
  SessionService,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function createTestRuntime(models: readonly ModelInfo[]) {
  let seq = 0;
  const createdSessions: Array<{
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
  }> = [];
  const caps: RuntimeCapabilities = {
    subagents: true,
    sessionResume: false,
    thinkingStream: true,
    approvalCallback: false,
    mcp: false,
    modelSwitching: true,
    modelProviders: true,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: true,
    permissionModes: ["review", "default", "auto", "turbo"],
  };
  const runtime: AgentRuntime = {
    id: "pi",
    capabilities: () => caps,
    supportedApis: () => ["openai-completions"],
    registerModelProvider: () => ({ dispose() {} }),
    async listModels() {
      return models;
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      createdSessions.push({
        model: opts.model,
        thinkingLevel: opts.thinkingLevel,
      });
      return {
        ref: { runtimeId: "pi", sessionId: `sess-${++seq}` },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async setThinkingLevel() {},
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not used");
    },
  };
  return { runtime, createdSessions };
}

describe("Unified model slots, layered modelRoles, compat reader & team role toggling", () => {
  it("resolves compat modelRoles.default (:low) for new Auto sessions, supports project overrides, and reverts cleanly to compat", async () => {
    const home = makeTempDir("mira-home-");
    const project = makeTempDir("mira-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "compat:\n  omp:\n    enabled: true\n", "utf8");
    const configStore = new MiraConfigStore(configPath);
    new LayeredConfigService({ globalConfigPath: configPath, homeDir: home });

    // Seed compat ~/.omp/agent/config.yml with modelRoles.default: magpie/group/team-ops:low & smol
    const ompDir = path.join(home, ".omp", "agent");
    fs.mkdirSync(ompDir, { recursive: true });
    fs.writeFileSync(
      path.join(ompDir, "config.yml"),
      [
        "modelRoles:",
        "  default: magpie/group/team-ops:low",
        "  smol: magpie/group/team-chore",
        "  vision: magpie/vision-pro",
        "  team_coder: magpie/group/team-coder-medium",
        "modelTags:",
        "  team_coder:",
        "    name: 编码·常规",
      ].join("\n"),
    );

    const testModels: readonly ModelInfo[] = [
      {
        id: "group/team-ops",
        name: "Team Ops",
        provider: "magpie",
        reasoningLevels: ["low", "medium", "high"],
      },
      {
        id: "group/team-chore",
        name: "Team Chore",
        provider: "magpie",
      },
      {
        id: "vision-pro",
        name: "Vision Pro",
        provider: "magpie",
      },
      {
        id: "group/team-coder-medium",
        name: "Team Coder",
        provider: "magpie",
      },
      {
        id: "devin/swe-2-1",
        name: "SWE-2.1",
        provider: "magpie",
        reasoningLevels: ["low", "medium", "high"],
      },
    ];

    const kernel = createKernel();
    const { runtime } = createTestRuntime(testModels);
    kernel.services.register("runtime", runtime);
    const provider: ModelProvider = {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18080/v1",
      source: "plugin",
      apiKey: async () => "test",
      listModels: async () => testModels,
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");

    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    models.setProviderEnabled("magpie", true);
    await models.refreshProvider("magpie");
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    // 1. Default & fast tiers automatically reflect compat modelRoles (including :low suffix)
    const tiersCompat = await models.getTiers(project);
    const defTier = tiersCompat.find((t) => t.tier === "default");
    expect(defTier?.available).toBe(true);
    expect(defTier?.source).toBe("compat");
    expect(defTier?.thinkingLevel).toBe("low");
    expect(defTier?.model?.id).toBe("group/team-ops");

    const fastTier = tiersCompat.find((t) => t.tier === "fast");
    expect(fastTier?.available).toBe(true);
    expect(fastTier?.source).toBe("compat");
    expect(fastTier?.model?.id).toBe("group/team-chore");

    // 2. Creating an Auto session inherits both compat default model and :low thinking level
    const autoSess = await sessions.createSession({ cwd: project });
    expect(autoSess.modelSource).toBe("auto");
    expect(autoSess.model).toEqual({
      provider: "magpie",
      id: "group/team-ops",
    });
    expect(autoSess.thinkingLevel).toBe("low");

    // 3. Project-scoped tier override wins for this project without mutating global config
    await router.dispatch("model.tier.set", {
      tier: "default",
      model: "magpie/devin/swe-2-1:high",
      scope: "project",
      cwd: project,
    });
    const tiersProj = await models.getTiers(project);
    const defProj = tiersProj.find((t) => t.tier === "default");
    expect(defProj?.source).toBe("project");
    expect(defProj?.definedScopes).toEqual(["project"]);
    expect(defProj?.hasCompatFallback).toBe(true);
    expect(defProj?.model?.id).toBe("devin/swe-2-1");
    expect(defProj?.thinkingLevel).toBe("high");

    // 4. Clearing project override cleanly reverts to compat fallback
    await router.dispatch("model.tier.set", {
      tier: "default",
      model: "",
      scope: "project",
      cwd: project,
    });
    const tiersReverted = await models.getTiers(project);
    expect(tiersReverted.find((t) => t.tier === "default")?.source).toBe(
      "compat",
    );

    // 5. Overriding @team_coder in global and then removing from global reverts to compat instead of vanishing
    await router.dispatch("model.role.set", {
      name: "team_coder",
      model: "magpie/devin/swe-2-1:medium",
      label: "编码·自定义",
      scope: "global",
    });
    const rolesGlobal = await models.listModelRoles(project);
    const coderGlobal = rolesGlobal.find((r) => r.name === "team_coder");
    expect(coderGlobal?.source).toBe("global");
    expect(coderGlobal?.hasCompatFallback).toBe(true);
    expect(coderGlobal?.definedScopes).toEqual(["global"]);
    expect(coderGlobal?.thinkingLevel).toBe("medium");

    await router.dispatch("model.role.remove", {
      name: "team_coder",
      scope: "global",
    });
    const rolesBackToCompat = await models.listModelRoles(project);
    const coderCompat = rolesBackToCompat.find((r) => r.name === "team_coder");
    expect(coderCompat?.source).toBe("compat");
    expect(coderCompat?.model).toBe("magpie/group/team-coder-medium");
    expect(coderCompat?.label).toBe("编码·常规");

    await sessions.disposeAll();
    models.dispose();
  });

  it("maps nested team-watch roles, agentCompactionThresholdOverrides, role-family prefix fallback, and team.role.setEnabled RPC", async () => {
    const home = makeTempDir("mira-watch-");
    const project = makeTempDir("mira-watch-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "compat:\n  omp:\n    enabled: true\n", "utf8");
    const configStore = new MiraConfigStore(configPath);
    new LayeredConfigService({ globalConfigPath: configPath, homeDir: home });

    const ompDir = path.join(home, ".omp", "agent");
    const ompAgentsDir = path.join(ompDir, "agents");
    fs.mkdirSync(ompAgentsDir, { recursive: true });

    fs.writeFileSync(
      path.join(ompDir, "config.yml"),
      [
        "task:",
        "  showResolvedModelBadge: false",
        "  agentSoftRequestBudget:",
        "    coder-pro: 150",
        "  agentCompactionThresholdOverrides:",
        "    coder-pro: 110000",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(ompDir, "team-watch.yml"),
      JSON.stringify({
        enabled: true,
        enforce: true,
        contextGate: 300000,
        roles: {
          coder: { hardCap: 200, handoffNoticeAt: 115000, replyMaxChars: 900 },
          qa: { hardCap: 180 },
        },
        qaExternalWaitMinutes: 30,
        judge: { model: "magpie/group/team-chore" },
      }),
    );

    fs.writeFileSync(
      path.join(ompAgentsDir, "coder-pro.md"),
      `---\nname: coder-pro\ndescription: Senior coder\n---\nImplement cleanly.`,
    );

    const kernel = createKernel();
    const { runtime } = createTestRuntime([]);
    kernel.services.register("runtime", runtime);
    kernel.services.register("roles", new RoleRegistry(kernel, { configStore, homeDir: home }));
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    // Verify compat mapping via config.explain
    const showBadge = (await router.dispatch("config.explain", {
      key: "team.showResolvedModel",
      cwd: project,
    })) as { value: boolean; source: string };
    expect(showBadge.value).toBe(false);
    expect(showBadge.source).toBe("compat");

    const judgeModel = (await router.dispatch("config.explain", {
      key: "team.watch.judgeModel",
      cwd: project,
    })) as { value: string; source: string };
    expect(judgeModel.value).toBe("magpie/group/team-chore");
    expect(judgeModel.source).toBe("compat");

    const ctxGate = (await router.dispatch("config.explain", {
      key: "team.guard.contextGate",
      cwd: project,
    })) as { value: number; source: string };
    expect(ctxGate.value).toBe(300000);
    expect(ctxGate.source).toBe("compat");

    // Verify coder-pro gets exact softRequestBudget/compactionThreshold AND family-prefix ("coder") hardCap/handoffNoticeAt!
    const rolesBefore = (await router.dispatch("team.roles", {
      cwd: project,
    })) as Array<{
      name: string;
      disabled: boolean;
      guardrails?: {
        softRequestBudget?: number;
        compactionThreshold?: number;
        hardCap?: number;
        handoffNoticeAt?: number;
        replyMaxChars?: number;
      };
    }>;
    const coderPro = rolesBefore.find((r) => r.name === "coder-pro");
    expect(coderPro?.disabled).toBe(false);
    expect(coderPro?.guardrails).toEqual({
      softRequestBudget: 150,
      compactionThreshold: 110000,
      hardCap: 200,
      handoffNoticeAt: 115000,
      replyMaxChars: 900,
    });

    // Toggle coder-pro disabled in project scope via team.role.setEnabled
    await router.dispatch("team.role.setEnabled", {
      name: "coder-pro",
      enabled: false,
      scope: "project",
      cwd: project,
    });
    const rolesDisabled = (await router.dispatch("team.roles", {
      cwd: project,
    })) as Array<{ name: string; disabled: boolean }>;
    expect(rolesDisabled.find((r) => r.name === "coder-pro")?.disabled).toBe(
      true,
    );

    // Re-enable coder-pro
    await router.dispatch("team.role.setEnabled", {
      name: "coder-pro",
      enabled: true,
      scope: "project",
      cwd: project,
    });
    const rolesEnabled = (await router.dispatch("team.roles", {
      cwd: project,
    })) as Array<{ name: string; disabled: boolean }>;
    expect(rolesEnabled.find((r) => r.name === "coder-pro")?.disabled).toBe(
      false,
    );

    // team.role.reorder: listed roles first, unknown names ignored, rest keep order
    const before = rolesEnabled.map((r) => r.name);
    const target = before[before.length - 1]!;
    await router.dispatch("team.role.reorder", {
      order: [target, "no-such-role", "coder-pro"],
      scope: "project",
      cwd: project,
    });
    const reordered = (
      (await router.dispatch("team.roles", { cwd: project })) as Array<{ name: string }>
    ).map((r) => r.name);
    expect(reordered.slice(0, 2)).toEqual([target, "coder-pro"]);
    expect(reordered).toEqual([
      target,
      "coder-pro",
      ...before.filter((n) => n !== target && n !== "coder-pro"),
    ]);

    await sessions.disposeAll();
    models.dispose();
  });
});
