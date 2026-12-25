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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppPluginHost,
  ChannelService,
  CoreCommandRegistry,
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
  parseLeadRouterJsonDecision,
  SessionService,
  type SessionSummary,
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

interface RecordedPromptCall {
  readonly sessionModel?: ModelRef;
  readonly thinkingLevel?: ThinkingLevel;
  readonly systemPrompt?: string;
  readonly text: string;
}

function createRoutingTestRuntime(
  models: readonly ModelInfo[],
  options?: {
    readonly onRouterPrompt?: (
      modelId: string,
      text: string,
      systemPrompt: string,
    ) => Promise<string> | string;
  },
) {
  let seq = 0;
  const promptCalls: RecordedPromptCall[] = [];
  const abortedSessionIds: string[] = [];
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
      const sessionId = `rt-sess-${++seq}`;
      let currentModel = opts.model;
      let currentThinking = opts.thinkingLevel;
      let aborted = false;
      return {
        ref: { runtimeId: "pi", sessionId },
        async *prompt(input): AsyncIterable<RuntimeEvent> {
          const text = typeof input === "string" ? input : input.text;
          promptCalls.push({
            sessionModel: currentModel,
            thinkingLevel: currentThinking,
            systemPrompt: opts.systemPrompt,
            text,
          });
          if (
            options?.onRouterPrompt &&
            (opts.systemPrompt ?? "").includes("轻量前置选模路由器")
          ) {
            const reply = await options.onRouterPrompt(
              currentModel?.id ?? "unknown",
              text,
              opts.systemPrompt ?? "",
            );
            if (!aborted && reply) {
              yield { type: "text.delta", text: reply };
            }
          } else {
            yield {
              type: "text.delta",
              text: `handled by ${currentModel?.id ?? "auto"}`,
            };
          }
          yield { type: "turn.end", reason: aborted ? "aborted" : "done" };
        },
        async abort() {
          aborted = true;
          abortedSessionIds.push(sessionId);
        },
        async respond() {},
        async setModel(m: ModelRef) {
          currentModel = m;
        },
        async setThinkingLevel(lvl: ThinkingLevel) {
          currentThinking = lvl;
        },
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not used");
    },
  };
  return { runtime, promptCalls, abortedSessionIds };
}

const TEST_MODELS: readonly ModelInfo[] = [
  {
    id: "haiku-fast",
    name: "Haiku Fast",
    provider: "magpie",
  },
  {
    id: "judge-mini",
    name: "Judge Mini",
    provider: "magpie",
    reasoningLevels: ["low", "medium"],
  },
  {
    id: "chat-default",
    name: "Chat Default",
    provider: "magpie",
    reasoningLevels: ["low", "medium"],
  },
  {
    id: "sonnet-daily",
    name: "Sonnet Daily",
    provider: "magpie",
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "opus-arch",
    name: "Opus Architect",
    provider: "magpie",
    reasoningLevels: ["medium", "high", "xhigh"],
  },
];

describe("Decoupled lead candidate pool, explicit pre-flight matcher & Team Start-Work", () => {
  it("parses JSON, code-fenced JSON, and leading-index router outputs safely", () => {
    expect(
      parseLeadRouterJsonDecision(
        '{"index": 1, "reason": "复杂架构重构任务"}',
        2,
      ),
    ).toEqual({ index: 1, reason: "复杂架构重构任务" });
    expect(
      parseLeadRouterJsonDecision(
        '```json\n{"index":0,"reason":"日常常规问答"}\n```',
        2,
      ),
    ).toEqual({ index: 0, reason: "日常常规问答" });
    expect(parseLeadRouterJsonDecision('{"index": 5}', 2)).toBeNull();
    expect(parseLeadRouterJsonDecision("unparseable text", 2)).toBeNull();
  });

  it("keeps default chat tier completely decoupled from session.leadCandidates and manages explicit routerModel + project local overrides", async () => {
    const home = makeTempDir("mira-home-");
    const project = makeTempDir("mira-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);

    const kernel = createKernel();
    const { runtime } = createRoutingTestRuntime(TEST_MODELS);
    kernel.services.register("runtime", runtime);
    const provider: ModelProvider = {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18080/v1",
      source: "plugin",
      apiKey: async () => "test",
      listModels: async () => TEST_MODELS,
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");

    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    models.setProviderEnabled("magpie", true);
    await models.refreshProvider("magpie");
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    // 1. Set everyday default chat model -> does NOT fabricate or mutate leadCandidates
    await router.dispatch("model.tier.set", {
      tier: "default",
      model: "magpie/chat-default:low",
      scope: "global",
    });
    await router.dispatch("model.tier.set", {
      tier: "fast",
      model: "magpie/haiku-fast",
      scope: "global",
    });

    const initialLead = await models.getLeadCandidates(project);
    expect(initialLead.candidates).toEqual([]);
    expect(initialLead.routerModel).toBe("magpie/haiku-fast");
    expect(initialLead.routerConfiguredModel).toBeUndefined();

    // 2. Set dynamic lead candidates + explicit routerModel -> does NOT mutate default chat tier
    await router.dispatch("model.lead.set", {
      scope: "global",
      routerModel: "magpie/judge-mini:low",
      candidates: [
        {
          model: "magpie/sonnet-daily:medium",
          when: "日常单模块功能开发与常规修复",
        },
        {
          model: "magpie/opus-arch:high",
          when: "跨模块架构重构与疑难排错",
        },
      ],
    });

    const tiersAfterLeadSet = await models.getTiers(project);
    const defTier = tiersAfterLeadSet.find((t) => t.tier === "default");
    expect(defTier?.configured).toBe("magpie/chat-default:low");

    const afterGlobalLead = await models.getLeadCandidates(project);
    expect(afterGlobalLead.candidates.map((c) => c.model)).toEqual([
      "magpie/sonnet-daily:medium",
      "magpie/opus-arch:high",
    ]);
    expect(afterGlobalLead.routerConfiguredModel).toBe("magpie/judge-mini:low");
    expect(afterGlobalLead.routerModel).toBe("magpie/judge-mini");
    expect(afterGlobalLead.routerThinkingLevel).toBe("low");

    // 3. Clearing routerModel alone falls back to fast tier while keeping candidates intact
    await router.dispatch("model.lead.set", {
      scope: "global",
      routerModel: null,
    });
    const afterClearRouter = await models.getLeadCandidates(project);
    expect(afterClearRouter.routerConfiguredModel).toBeUndefined();
    expect(afterClearRouter.routerModel).toBe("magpie/haiku-fast");
    expect(afterClearRouter.candidates).toHaveLength(2);

    // 4. Project local override overrides global for `project` without mutating global
    await router.dispatch("model.lead.set", {
      scope: "local",
      cwd: project,
      routerModel: "magpie/judge-mini:low",
      candidates: [
        { model: "magpie/opus-arch:xhigh", when: "本项目固定高阶主控" },
      ],
    });
    const projLead = await models.getLeadCandidates(project);
    expect(projLead.source).toBe("local");
    expect(projLead.definedScopes).toContain("local");
    expect(projLead.candidates).toHaveLength(1);
    expect(projLead.routerConfiguredModel).toBe("magpie/judge-mini:low");

    // 5. Resetting project local override restores global pool + fast router
    await router.dispatch("model.lead.set", {
      scope: "local",
      cwd: project,
      candidates: [],
      routerModel: null,
    });
    const projRestored = await models.getLeadCandidates(project);
    expect(projRestored.source).toBe("global");
    expect(projRestored.candidates).toHaveLength(2);
    expect(projRestored.routerConfiguredModel).toBeUndefined();

    // 6. Add & remove commands work cleanly
    await router.dispatch("model.lead.add", {
      model: "magpie/haiku-fast",
      when: "超轻量脚本调整",
      scope: "global",
    });
    expect((await models.getLeadCandidates()).candidates).toHaveLength(3);
    await router.dispatch("model.lead.remove", {
      index: 2,
      scope: "global",
    });
    expect((await models.getLeadCandidates()).candidates).toHaveLength(2);

    // 7. Candidate enable/disable toggle: defaults to enabled, survives set round-trips
    const beforeToggle = await models.getLeadCandidates();
    expect(beforeToggle.candidates.every((c) => c.enabled !== false)).toBe(true);
    await router.dispatch("model.lead.enable", {
      target: "1",
      enabled: false,
      scope: "global",
    });
    const afterDisable = await models.getLeadCandidates();
    expect(afterDisable.candidates[0]?.enabled).not.toBe(false);
    expect(afterDisable.candidates[1]?.enabled).toBe(false);
    // model.lead.set rewriting unrelated fields must not drop the enabled flag
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "magpie/sonnet-daily:medium", when: "日常单模块功能开发与常规修复" },
        { model: "magpie/opus-arch:high", when: "跨模块架构重构与疑难排错", enabled: false },
      ],
    });
    const roundTripped = await models.getLeadCandidates();
    expect(roundTripped.candidates[1]?.enabled).toBe(false);
    await router.dispatch("model.lead.enable", {
      target: "magpie/opus-arch:high",
      enabled: true,
      scope: "global",
    });
    const afterEnable = await models.getLeadCandidates();
    expect(afterEnable.candidates[1]?.enabled).not.toBe(false);
    // unknown target is rejected
    await expect(
      router.dispatch("model.lead.enable", {
        target: "magpie/unknown-model",
        enabled: false,
        scope: "global",
      }),
    ).rejects.toThrow();

    await sessions.disposeAll();
    models.dispose();
  });

  it("uses default chat tier for non-team sessions and dynamically matches from leadCandidates when Team Mode or Start-Work is active", async () => {
    const home = makeTempDir("mira-route-home-");
    const project = makeTempDir("mira-route-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);

    let routerCalls = 0;
    let lastRouterModelId = "";
    let lastRouterTaskPrompt = "";
    const kernel = createKernel();
    const { runtime, promptCalls } = createRoutingTestRuntime(TEST_MODELS, {
      onRouterPrompt(modelId, text) {
        routerCalls++;
        lastRouterModelId = modelId;
        lastRouterTaskPrompt = text;
        if (
          text.includes("重构多租户核心架构") ||
          text.includes("分布式一致性")
        ) {
          return '{"index": 1, "reason": "跨模块架构设计任务，匹配高阶推理主控"}';
        }
        return '{"index": 0, "reason": "常规单模块功能开发"}';
      },
    });
    kernel.services.register("runtime", runtime);
    const provider: ModelProvider = {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18080/v1",
      source: "plugin",
      apiKey: async () => "test",
      listModels: async () => TEST_MODELS,
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");

    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    models.setProviderEnabled("magpie", true);
    await models.refreshProvider("magpie");
    const sessions = new SessionService(kernel);
    const commands = new CoreCommandRegistry(kernel);
    const channels = new ChannelService(kernel);
    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
    });
    const appHost = new AppPluginHost({
      kernel,
      sessions,
      channels,
      commands,
      listWorkspaces: async () => [],
      getSecrets: () => secrets,
    });
    const router = new CoreRpcRouter(kernel, sessions, models);

    await router.dispatch("model.tier.set", {
      tier: "default",
      model: "magpie/chat-default:low",
      scope: "global",
    });
    await router.dispatch("model.tier.set", {
      tier: "fast",
      model: "magpie/haiku-fast",
      scope: "global",
    });
    await router.dispatch("model.lead.set", {
      scope: "global",
      routerModel: "magpie/judge-mini:low",
      candidates: [
        {
          model: "magpie/sonnet-daily:medium",
          when: "日常单点修复与常规功能实现",
        },
        {
          model: "magpie/opus-arch:high",
          when: "跨模块架构重构、分布式系统设计与深度排错",
        },
      ],
    });

    // A. Ordinary casual chat: uses `default` tier (`chat-default:low`) with ZERO router calls
    const casual = await sessions.createSession({ cwd: project });
    await sessions.prompt(casual.id, { text: "帮我看一下 README 里的拼写" });
    await new Promise((r) => setTimeout(r, 30));
    expect(routerCalls).toBe(0);
    expect(casual.model).toEqual({ provider: "magpie", id: "chat-default" });
    expect(casual.thinkingLevel).toBe("low");

    // B. Plugin Start-Work with `teamMode: true` activates Team Mode before Turn 0 & routes via explicit `judge-mini`
    const ghApi = appHost.forPlugin("github-issues");
    const started = await ghApi.sessions.start({
      cwd: project,
      title: "#2288 重构多租户核心架构",
      prompt: "请处理 GitHub Issue #2288",
      routingContext:
        "GitHub Issue: acme/erp#2288 重构多租户核心架构与跨模块事务边界\nLabels: architecture, refactor",
      teamMode: true,
      permissionMode: "turbo",
      worktree: false,
    });
    for (let i = 0; i < 100; i++) {
      if (sessions.getSession(started.id)?.status !== "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(routerCalls).toBe(1);
    expect(lastRouterModelId).toBe("judge-mini");
    expect(lastRouterTaskPrompt).toContain("重构多租户核心架构与跨模块事务边界");
    const startedSnap = sessions.getSession(started.id)!;
    expect(startedSnap.teamMode).toBe(true);
    expect(startedSnap.model).toEqual({ provider: "magpie", id: "opus-arch" });
    expect(startedSnap.thinkingLevel).toBe("high");
    expect(startedSnap.leadRouting).toEqual({
      mode: "preflight",
      routerModel: "magpie/judge-mini",
      reason: "跨模块架构设计任务，匹配高阶推理主控",
      candidateCount: 2,
      candidate: "magpie/opus-arch:high",
    });

    // Ensure `routingContext` was NOT leaked into the actual lead prompt while Team Mode rules WERE injected
    const leadPromptCall = promptCalls.find(
      (c) => c.sessionModel?.id === "opus-arch",
    );
    expect(leadPromptCall?.text).toContain("请处理 GitHub Issue #2288");
    expect(leadPromptCall?.text).not.toContain("Labels: architecture, refactor");

    // C. Plugin Start-Work defaults to `leadGoverned: true`: even with
    // `teamMode: false`, it still routes from `session.leadCandidates` instead of `default`.
    // Opting out explicitly (`leadGoverned: false`) preserves non-team `default` tier behavior.
    const governedNonTeamStarted = await ghApi.sessions.start({
      cwd: project,
      title: "#2289 修一个小样式",
      prompt: "请处理 GitHub Issue #2289",
      routingContext: "重构多租户核心架构",
      teamMode: false,
      permissionMode: "turbo",
      worktree: false,
    });
    for (let i = 0; i < 100; i++) {
      if (sessions.getSession(governedNonTeamStarted.id)?.status !== "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(routerCalls).toBe(2);
    const governedNonTeamSnap = sessions.getSession(governedNonTeamStarted.id)!;
    expect(governedNonTeamSnap.leadGoverned).toBe(true);
    expect(governedNonTeamSnap.teamMode).toBeUndefined();
    expect(governedNonTeamSnap.model).toEqual({
      provider: "magpie",
      id: "opus-arch",
    });
    expect(governedNonTeamSnap.leadRouting?.mode).toBe("preflight");

    const ungovernedNonTeamStarted = await ghApi.sessions.start({
      cwd: project,
      title: "#2289b 非受控启动",
      prompt: "请处理任务",
      routingContext: "重构多租户核心架构",
      teamMode: false,
      leadGoverned: false,
      permissionMode: "turbo",
      worktree: false,
    });
    for (let i = 0; i < 100; i++) {
      if (sessions.getSession(ungovernedNonTeamStarted.id)?.status !== "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(routerCalls).toBe(2); // did NOT invoke router when leadGoverned: false
    const nonTeamSnap = sessions.getSession(ungovernedNonTeamStarted.id)!;
    expect(nonTeamSnap.teamMode).toBeUndefined();
    expect(nonTeamSnap.model).toEqual({
      provider: "magpie",
      id: "chat-default",
    });

    // D. Manual Team-Mode main session turn 0 switches from `chat-default` to routed lead candidate
    const teamSess = await sessions.createSession({
      cwd: project,
    });
    await router.dispatch("team.mode.set", {
      sessionId: teamSess.id,
      mode: "on",
    });
    expect(teamSess.model?.id).toBe("chat-default");
    await sessions.prompt(teamSess.id, {
      text: "请设计多活数据中心分布式一致性存储架构方案",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(routerCalls).toBe(3);
    const teamAfterTurn0 = sessions.getSession(teamSess.id)!;
    expect(teamAfterTurn0.model).toEqual({
      provider: "magpie",
      id: "opus-arch",
    });
    expect(teamAfterTurn0.thinkingLevel).toBe("high");
    expect(teamAfterTurn0.leadRouting?.mode).toBe("preflight");

    await sessions.disposeAll();
    models.dispose();
  });

  it("excludes disabled candidates from pre-flight routing and fallback", async () => {
    const home = makeTempDir("mira-lead-toggle-home-");
    const project = makeTempDir("mira-lead-toggle-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);

    const kernel = createKernel();
    const { runtime } = createRoutingTestRuntime(TEST_MODELS);
    kernel.services.register("runtime", runtime);
    const provider: ModelProvider = {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18080/v1",
      source: "plugin",
      apiKey: async () => "test",
      listModels: async () => TEST_MODELS,
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");

    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    models.setProviderEnabled("magpie", true);
    await models.refreshProvider("magpie");
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "magpie/sonnet-daily:low", when: "日常默认" },
        { model: "magpie/opus-arch:high", when: "复杂重构" },
      ],
    });

    // Disable candidate #1 (index 0) -> routing falls back to the only enabled candidate (#2).
    await router.dispatch("model.lead.enable", {
      target: "0",
      enabled: false,
      scope: "global",
    });
    const disabledView = await models.getLeadCandidates();
    expect(disabledView.candidates[0]?.enabled).toBe(false);

    const sess = await sessions.createSession({
      cwd: project,
      preflightRouting: {
        enabled: true,
        context: "Issue #998: 常规单模块修复",
        teamMode: true,
      },
    });
    expect(sess.model).toEqual({ provider: "magpie", id: "opus-arch" });
    expect(sess.thinkingLevel).toBe("high");

    // Re-enabling restores #1 as the first enabled candidate.
    await router.dispatch("model.lead.enable", {
      target: "magpie/sonnet-daily:low",
      enabled: true,
      scope: "global",
    });
    const enabledView = await models.getLeadCandidates();
    expect(enabledView.candidates[0]?.enabled).not.toBe(false);

    await sessions.disposeAll();
    models.dispose();
  });

  it("fails open to Candidate #1 without blocking session startup when pre-flight router times out", async () => {
    const home = makeTempDir("mira-timeout-home-");
    const project = makeTempDir("mira-timeout-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      [
        "session:",
        "  leadRouter:",
        "    modelRole: fast",
        "    timeoutMs: 250",
      ].join("\n"),
      "utf8",
    );
    const configStore = new MiraConfigStore(configPath);

    let markRouterEntered: (() => void) | undefined;
    const routerEntered = new Promise<void>((resolve) => {
      markRouterEntered = resolve;
    });
    let releaseRouterPrompt: (() => void) | undefined;
    const routerGate = new Promise<void>((resolve) => {
      releaseRouterPrompt = resolve;
    });
    const kernel = createKernel();
    const { runtime, abortedSessionIds } = createRoutingTestRuntime(
      TEST_MODELS,
      {
        async onRouterPrompt() {
          markRouterEntered?.();
          await routerGate;
          return '{"index": 1, "reason": "too late"}';
        },
      },
    );
    kernel.services.register("runtime", runtime);
    const provider: ModelProvider = {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18080/v1",
      source: "plugin",
      apiKey: async () => "test",
      listModels: async () => TEST_MODELS,
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");

    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    models.setProviderEnabled("magpie", true);
    await models.refreshProvider("magpie");
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    await router.dispatch("model.tier.set", {
      tier: "fast",
      model: "magpie/haiku-fast",
      scope: "global",
    });
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "magpie/sonnet-daily:low", when: "日常默认" },
        { model: "magpie/opus-arch:high", when: "复杂重构" },
      ],
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let fallbackSess: SessionSummary;
    try {
      let settled = false;
      const createPromise = sessions
        .createSession({
          cwd: project,
          preflightRouting: {
            enabled: true,
            context: "Issue #999: 复杂重构需求",
            teamMode: true,
          },
        })
        .then((res) => {
          settled = true;
          return res;
        });

      await routerEntered;
      // Before the 250ms deadline, pre-flight router is still in flight.
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBe(false);

      // Crossing the 250ms deadline fails open immediately without waiting for onRouterPrompt.
      await vi.advanceTimersByTimeAsync(50);
      fallbackSess = await createPromise;
    } finally {
      releaseRouterPrompt?.();
      vi.useRealTimers();
    }

    expect(abortedSessionIds.length).toBeGreaterThanOrEqual(1);
    expect(fallbackSess.model).toEqual({
      provider: "magpie",
      id: "sonnet-daily",
    });
    expect(fallbackSess.thinkingLevel).toBe("low");
    expect(fallbackSess.leadRouting?.mode).toBe("fallback");

    await sessions.disposeAll();
    models.dispose();
  });
});
