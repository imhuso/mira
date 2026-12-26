import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, MODEL_PROVIDER_POINT } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import type {
  AgentRuntime,
  ModelInfo,
  ModelRef,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  ThinkingLevel,
  UserInput,
} from "@mira/runtime-api";
import type {
  CommandUsageRecord,
  EventAppendInput,
  EventQuery,
  PromptHistoryRecord,
  PromptHistoryRecordInput,
  Store,
  StoredEvent,
} from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppError,
  AppPluginHost,
  ChannelService,
  checkApprovedModelOverride,
  CoreCommandRegistry,
  CoreRpcRouter,
  createSecretService,
  getConfigKeyMetadata,
  InMemorySecretBackend,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  readLeadModelOverrideParityConfig,
  RoleRegistry,
  sanitizeUnifiedLayer,
  SessionService,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const TEST_MODELS: readonly ModelInfo[] = [
  {
    id: "group/gemini-4-neon",
    provider: "magpie",
    name: "Gemini 4 Neon",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "group/claude-opus-4-6",
    provider: "magpie",
    name: "Claude Opus 4.6",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "group/gpt-5-4",
    provider: "magpie",
    name: "GPT 5.4",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "group/gemini-4-hydrogen",
    provider: "magpie",
    name: "Gemini 4 Hydrogen",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "group/candidate-backup",
    provider: "magpie",
    name: "Candidate Own Backup",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "chat-default",
    provider: "magpie",
    name: "Chat Default",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "fast-router",
    provider: "magpie",
    name: "Fast Router",
    supportsThinking: false,
  },
];

const ANTHROPIC_MODELS: readonly ModelInfo[] = [
  {
    id: "claude-opus-4-6",
    provider: "anthropic",
    name: "Anthropic Opus",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "out-of-pool-hydrogen",
    provider: "anthropic",
    name: "Out Of Pool Hydrogen",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
];

const OPENAI_MODELS: readonly ModelInfo[] = [
  {
    id: "candidate-backup",
    provider: "openai",
    name: "Candidate Own Backup",
    supportsThinking: true,
    reasoningLevels: ["low", "medium", "high"],
  },
];

function createInMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  const promptHistoryRows: PromptHistoryRecord[] = [];
  const cmdUsage = new Map<string, CommandUsageRecord>();
  let seq = 0;

  return {
    kv: {
      async get<T>(k: string) {
        return kvMap.get(k) as T | undefined;
      },
      async set<T>(k: string, v: T) {
        kvMap.set(k, v);
      },
      async delete(k: string) {
        return kvMap.delete(k);
      },
      async list(prefix?: string) {
        const out: string[] = [];
        for (const key of kvMap.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            out.push(key);
          }
        }
        return out;
      },
      async listEntries<T>(prefix?: string) {
        const out: Array<{ key: string; value: T }> = [];
        for (const [key, value] of kvMap.entries()) {
          if (!prefix || key.startsWith(prefix)) {
            out.push({ key, value: value as T });
          }
        }
        return out;
      },
    },
    events: {
      async append<TPayload = unknown>(input: EventAppendInput<TPayload>) {
        const nextSeq = ++seq;
        const stored: StoredEvent<TPayload> = {
          seq: nextSeq,
          id: input.id ?? `evt-${nextSeq}`,
          timestamp: input.timestamp ?? Date.now(),
          type: input.type,
          streamId: input.streamId,
          payload: input.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<TPayload = unknown>(q?: EventQuery) {
        return events.filter((e) => {
          if (q?.streamId && e.streamId !== q.streamId) return false;
          if (q?.type && e.type !== q.type) return false;
          return true;
        }) as StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeqInclusive: number) {
        let deleted = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          const item = events[i];
          if (item && item.streamId === streamId && item.seq >= fromSeqInclusive) {
            events.splice(i, 1);
            deleted++;
          }
        }
        return deleted;
      },
    },
    promptHistory: {
      async record(input: PromptHistoryRecordInput) {
        const row: PromptHistoryRecord = {
          id: String(promptHistoryRows.length + 1),
          text: input.text,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          count: input.count ?? 1,
          createdAt: input.createdAt ?? Date.now(),
          updatedAt: input.updatedAt ?? Date.now(),
        };
        promptHistoryRows.push(row);
        return row;
      },
      async search() {
        return [];
      },
      async count() {
        return promptHistoryRows.length;
      },
      async prune() {
        return 0;
      },
    },
    commandUsage: {
      async record(name: string, usedAt = Date.now()) {
        const key = name.trim().toLowerCase();
        const prev = cmdUsage.get(key);
        const next: CommandUsageRecord = {
          name: key,
          count: (prev?.count ?? 0) + 1,
          lastUsedAt: usedAt,
        };
        cmdUsage.set(key, next);
        return next;
      },
      async get(name: string) {
        return cmdUsage.get(name.trim().toLowerCase());
      },
      async list() {
        return [...cmdUsage.values()];
      },
    },
    async close() {},
  };
}

interface GovernedHarnessOptions {
  readonly store?: Store;
  readonly configPath?: string;
  readonly onPrompt?: (
    model: ModelRef | undefined,
    text: string,
    attempt: number,
  ) => { readonly error?: string; readonly reply?: string };
}

async function createGovernedHarness(options: GovernedHarnessOptions = {}) {
  const home = makeTempDir("mira-home-");
  const project = makeTempDir("mira-proj-");
  const configPath = options.configPath ?? path.join(home, ".mira", "config.yml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const configStore = new MiraConfigStore(configPath);
  const store = options.store ?? createInMemoryStore();

  const kernel = createKernel();
  kernel.services.register("store", store);

  let seq = 0;
  let attempts = 0;
  const switchedModels: Array<{
    readonly sessionId: string;
    readonly model: ModelRef;
  }> = [];
  const promptCalls: Array<{
    readonly sessionId: string;
    readonly model?: ModelRef;
    readonly text: string;
  }> = [];

  const runtime: AgentRuntime = {
    id: "pi",
    supportedApis: () => ["openai-completions"],
    registerModelProvider: () => ({ dispose() {} }),
    capabilities: () => ({
      sessionResume: true,
      streaming: true,
      thinkingStream: false,
      toolCalls: true,
      approvalCallback: false,
      mcp: false,
      customTools: true,
      imageAttachments: false,
      permissionModes: ["default", "auto", "turbo"],
      thinkingLevels: true,
      compaction: true,
      contextShake: true,
      contextUsage: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      subagents: false,
      modelSwitching: true,
      modelProviders: true,
      listModels: true,
      modelSwitchInTurn: true,
    }),
    async listModels() {
      return [...TEST_MODELS, ...ANTHROPIC_MODELS, ...OPENAI_MODELS];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const id = `rt-801-${++seq}`;
      let curModel = opts.model;
      let curThinking: ThinkingLevel | undefined = opts.thinkingLevel;
      return {
        ref: { runtimeId: "pi", sessionId: id, cwd: opts.cwd },
        async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
          if (curModel?.id === "fast-router") {
            const idx = input.text.includes("复杂架构") ? 1 : 0;
            yield {
              type: "text.delta",
              text: JSON.stringify({ index: idx, reason: "匹配主控候选" }),
            };
            yield { type: "turn.end", reason: "done" };
            return;
          }
          attempts += 1;
          promptCalls.push({
            sessionId: id,
            model: curModel,
            text: input.text,
          });
          const res = options.onPrompt?.(curModel, input.text, attempts);
          if (res?.error) {
            yield { type: "turn.end", reason: "error", error: res.error };
            return;
          }
          yield { type: "text.delta", text: res?.reply ?? "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel(m: ModelRef) {
          curModel = m;
          switchedModels.push({ sessionId: id, model: m });
        },
        async setThinkingLevel(level: ThinkingLevel) {
          curThinking = level;
          void curThinking;
        },
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession(ref, opts): Promise<RuntimeSession> {
      return this.createSession({
        ...opts,
        cwd: ref.cwd ?? opts?.cwd ?? project,
      });
    },
  };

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
  const anthropicProvider: ModelProvider = {
    id: "anthropic",
    label: "Anthropic",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18081/v1",
    source: "plugin",
    apiKey: async () => "test",
    listModels: async () => ANTHROPIC_MODELS,
  };
  kernel.contributions.add(MODEL_PROVIDER_POINT, anthropicProvider, "test");
  const openaiProvider: ModelProvider = {
    id: "openai",
    label: "OpenAI",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18082/v1",
    source: "plugin",
    apiKey: async () => "test",
    listModels: async () => OPENAI_MODELS,
  };
  kernel.contributions.add(MODEL_PROVIDER_POINT, openaiProvider, "test");

  const models = new ModelService(kernel, { configStore });
  models.syncProviders();
  models.setProviderEnabled("magpie", true);
  models.setProviderEnabled("anthropic", true);
  models.setProviderEnabled("openai", true);
  await models.refreshProvider("magpie");
  await models.refreshProvider("anthropic");
  await models.refreshProvider("openai");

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
  await router.waitForHydration();

  // Seed default chat tier, fast router, and leadCandidates
  await router.dispatch("model.tier.set", {
    tier: "default",
    model: "magpie/chat-default:low",
    scope: "global",
  });
  await router.dispatch("model.tier.set", {
    tier: "fast",
    model: "magpie/fast-router",
    scope: "global",
  });

  return {
    home,
    project,
    configPath,
    configStore,
    store,
    kernel,
    models,
    sessions,
    appHost,
    router,
    switchedModels,
    promptCalls,
    async dispose() {
      await sessions.disposeAll();
      await router.dispose();
      models.dispose();
    },
  };
}

async function waitForIdle(sessions: SessionService, sessionId: string, maxTries = 80) {
  for (let i = 0; i < maxTries; i += 1) {
    const cur = sessions.getSession(sessionId);
    if (!cur || cur.status !== "running") return cur;
    await new Promise((r) => setTimeout(r, 20));
  }
  return sessions.getSession(sessionId);
}

describe("Governed lead model selection, override policy, and bounded fallback", () => {
  it("config schema & parity: defaults to false/[], drops invalid allow entries individually, and syncs via config.get/set", async () => {
    // 1. Metadata exists for CLI discoverability
    expect(getConfigKeyMetadata("session.leadModelOverride.enabled")).toBeDefined();
    expect(getConfigKeyMetadata("session.leadModelOverride.allow")).toBeDefined();

    // 2. Per-item validation drops invalid entries while preserving valid siblings
    const sanitized = sanitizeUnifiedLayer(
      {
        session: {
          leadModelOverride: {
            enabled: "not-a-boolean",
            allow: [
              "magpie/group/gpt-5-4",
              "",
              "   ",
              123,
              null,
              "invalid model with space",
              "magpie/group/gpt-5-4",
              "magpie/group/claude-opus-4-6:high",
            ],
          },
        },
      },
      "global",
    );
    expect(sanitized.diagnostics.some((d) => d.key === "session.leadModelOverride.enabled")).toBe(
      true,
    );
    const sanitizedOv = (
      sanitized.data.session as { leadModelOverride?: { enabled?: unknown; allow?: unknown } }
    )?.leadModelOverride;
    expect(sanitizedOv?.enabled).toBeUndefined();
    expect(sanitizedOv?.allow).toEqual([
      "magpie/group/gpt-5-4",
      "magpie/group/claude-opus-4-6:high",
    ]);

    // 3. LayeredConfigService + parity-config + config.get/set RPC parity
    const h = await createGovernedHarness();
    try {
      expect(readLeadModelOverrideParityConfig(h.configStore, h.project)).toEqual({
        enabled: false,
        allow: [],
      });

      const events: Array<{ key?: string; value?: unknown }> = [];
      h.kernel.events.on<{ key?: string; value?: unknown }>("config.updated", (ev) => {
        events.push(ev);
      });

      const beforeEnabled = (await h.router.dispatch("config.get", {
        key: "session.leadModelOverride.enabled",
      })) as { value: unknown };
      expect(beforeEnabled.value).toBe(false);

      await h.router.dispatch("config.set", {
        key: "session.leadModelOverride.enabled",
        value: true,
      });
      await h.router.dispatch("config.set", {
        key: "session.leadModelOverride.allow",
        value: ["magpie/group/gpt-5-4", "", "bad space"],
      });

      const afterEnabled = (await h.router.dispatch("config.get", {
        key: "session.leadModelOverride.enabled",
      })) as { value: unknown };
      const afterAllow = (await h.router.dispatch("config.get", {
        key: "session.leadModelOverride.allow",
      })) as { value: unknown };

      expect(afterEnabled.value).toBe(true);
      expect(afterAllow.value).toEqual(["magpie/group/gpt-5-4"]);
      expect(readLeadModelOverrideParityConfig(h.configStore, h.project)).toEqual({
        enabled: true,
        allow: ["magpie/group/gpt-5-4"],
      });
      expect(events.some((e) => e.key === "session.leadModelOverride.enabled")).toBe(true);
      expect(events.some((e) => e.key === "session.leadModelOverride.allow")).toBe(true);

      // Direct LayeredConfigService read verifies file persistence
      const layered = new LayeredConfigService({
        globalConfigPath: h.configPath,
        homeDir: h.home,
      });
      expect(layered.getValue("session.leadModelOverride.enabled")).toBe(true);
      expect(layered.getValue("session.leadModelOverride.allow")).toEqual([
        "magpie/group/gpt-5-4",
      ]);
    } finally {
      await h.dispose();
    }
  });

  it("shared validator (Decision 9): matches provider/id, bare id, inherits effort, and preserves RoleRegistry sub-agent governance (Acceptance 8)", async () => {
    // 1. Direct unit checks on checkApprovedModelOverride
    const disabledRes = checkApprovedModelOverride({
      requested: { provider: "magpie", id: "group/claude-opus-4-6" },
      enabled: false,
      approvedEntries: [{ spec: "magpie/group/claude-opus-4-6:high" }],
    });
    expect(disabledRes.allowed).toBe(false);
    expect(disabledRes.reasonCode).toBe("disabled");

    // Provider/id match with omitted effort inherits candidate's configured effort
    const inheritedEffort = checkApprovedModelOverride({
      requested: { provider: "magpie", id: "group/claude-opus-4-6" },
      enabled: true,
      approvedEntries: [{ spec: "magpie/group/claude-opus-4-6:high" }],
    });
    expect(inheritedEffort.allowed).toBe(true);
    expect(inheritedEffort.matchedFrom).toBe("approved");
    expect(inheritedEffort.effectiveThinkingLevel).toBe("high");

    // Explicit effort overrides candidate default
    const explicitEffort = checkApprovedModelOverride({
      requested: { provider: "magpie", id: "group/claude-opus-4-6" },
      requestedThinkingLevel: "low",
      enabled: true,
      approvedEntries: [{ spec: "magpie/group/claude-opus-4-6:high" }],
    });
    expect(explicitEffort.allowed).toBe(true);
    expect(explicitEffort.effectiveThinkingLevel).toBe("low");

    // Bare id matches when provider is omitted, but DIFFERENT provider does NOT match by default
    const bareMatch = checkApprovedModelOverride({
      requested: "group/claude-opus-4-6",
      enabled: true,
      approvedEntries: [{ spec: "magpie/group/claude-opus-4-6:high" }],
    });
    expect(bareMatch.allowed).toBe(true);
    expect(bareMatch.effectiveThinkingLevel).toBe("high");

    const wrongProvider = checkApprovedModelOverride({
      requested: "other/group/claude-opus-4-6",
      enabled: true,
      approvedEntries: [{ spec: "magpie/group/claude-opus-4-6:high" }],
    });
    expect(wrongProvider.allowed).toBe(false);
    expect(wrongProvider.reasonCode).toBe("not_in_approved_set");

    // 2. RoleRegistry regression check (Acceptance 8)
    const h = await createGovernedHarness();
    try {
      await h.models.setModelRole("team_coder", "magpie/group/claude-opus-4-6", "编码");
      const registry = new RoleRegistry(h.kernel, {
        configStore: h.configStore,
        homeDir: h.home,
      });

      await expect(
        registry.resolveForDispatch({
          roleName: "task",
          requestedModel: "magpie/group/claude-opus-4-6",
        }),
      ).rejects.toThrow(/disabled by team\.perCallModel\.enabled/);

      const opAllowed = await registry.resolveForDispatch({
        roleName: "task",
        requestedModel: "magpie/group/claude-opus-4-6",
        effort: "hi",
        operatorInitiated: true,
      });
      expect(opAllowed.model).toEqual({
        provider: "magpie",
        id: "group/claude-opus-4-6",
      });
      expect(opAllowed.thinkingLevel).toBe("high");

      await expect(
        registry.resolveForDispatch({
          roleName: "task",
          requestedModel: "magpie/group/gemini-4-hydrogen",
          operatorInitiated: true,
        }),
      ).rejects.toThrow(/not in the approved model list/i);
    } finally {
      await h.dispose();
    }
  });

  it("Acceptance 1-4: dispatch auto-routing, override switch, allowlist, disabled candidate rejection, operatorInitiated, and CLI schema guard", async () => {
    const h = await createGovernedHarness();
    try {
      await h.router.dispatch("model.lead.set", {
        scope: "global",
        candidates: [
          { model: "magpie/group/gemini-4-neon:medium", when: "常规任务" },
          { model: "magpie/group/claude-opus-4-6:high", when: "复杂架构重构" },
          {
            model: "magpie/group/gemini-4-hydrogen:medium",
            when: "已禁用候选",
            enabled: false,
          },
        ],
      });

      const gh = h.appHost.forPlugin("github-issues");

      // Acceptance 1: dispatch without model -> preflight selects from enabled candidates, leadRouting populated
      const autoSess = await gh.sessions.start({
        cwd: h.project,
        title: "#801 复杂架构重构",
        prompt: "实现复杂架构重构",
        routingContext: "复杂架构重构任务",
      });
      await waitForIdle(h.sessions, autoSess.id);
      const autoSnap = h.sessions.getSession(autoSess.id)!;
      expect(autoSnap.leadGoverned).toBe(true);
      expect(autoSnap.model).toEqual({
        provider: "magpie",
        id: "group/claude-opus-4-6",
      });
      expect(autoSnap.thinkingLevel).toBe("high");
      expect(autoSnap.leadRouting?.mode).toBe("preflight");
      expect(autoSnap.leadRouting?.candidate).toBe("magpie/group/claude-opus-4-6:high");

      // Acceptance 1b: flow.start and session.create with dispatchSource are also governed
      const dispatchCreated = (await h.router.dispatch("session.create", {
        cwd: h.project,
        metadata: { dispatchSource: "external-agent" },
      })) as { id: string; leadGoverned?: boolean; model?: ModelRef; leadRouting?: unknown };
      expect(dispatchCreated.leadGoverned).toBe(true);
      expect(dispatchCreated.model).toEqual({
        provider: "magpie",
        id: "group/gemini-4-neon",
      });
      expect(dispatchCreated.leadRouting).toBeDefined();

      // Acceptance 2: dispatch with enabled pool model while override switch is OFF -> rejected with structured data
      const countBeforeReject = h.sessions.listSessions().length;
      let errOff: unknown;
      try {
        await gh.sessions.start({
          cwd: h.project,
          title: "#801 explicit while off",
          prompt: "run",
          model: { provider: "magpie", id: "group/claude-opus-4-6" },
        });
      } catch (e) {
        errOff = e;
      }
      expect(errOff).toBeInstanceOf(AppError);
      const appErrOff = errOff as AppError;
      expect(appErrOff.code).toBe("LEAD_MODEL_NOT_ALLOWED");
      expect(appErrOff.rpcCode).toBe(-32010);
      expect(appErrOff.data?.reason).toBe("override_disabled");
      expect(Array.isArray(appErrOff.data?.candidates)).toBe(true);
      expect((appErrOff.data?.candidates as Array<{ model: string }> | undefined)?.length).toBe(3);
      expect(h.sessions.listSessions().length).toBe(countBeforeReject);

      // Acceptance 4: operatorInitiated=true bypasses switch when OFF, still enforces pool/allow
      const opInPool = await gh.sessions.start({
        cwd: h.project,
        title: "#801 UI manual pick",
        prompt: "run",
        model: { provider: "magpie", id: "group/claude-opus-4-6" },
        operatorInitiated: true,
      });
      await waitForIdle(h.sessions, opInPool.id);
      expect(opInPool.model).toEqual({
        provider: "magpie",
        id: "group/claude-opus-4-6",
      });
      // Omitting thinkingLevel inherits the candidate's configured `:high` effort (Decision 2)
      expect(opInPool.thinkingLevel).toBe("high");

      let errOpOutOfPool: unknown;
      try {
        await gh.sessions.start({
          cwd: h.project,
          title: "#801 UI out of pool",
          prompt: "run",
          model: { provider: "magpie", id: "group/gpt-5-4" },
          operatorInitiated: true,
        });
      } catch (e) {
        errOpOutOfPool = e;
      }
      expect(errOpOutOfPool).toBeInstanceOf(AppError);
      expect((errOpOutOfPool as AppError).code).toBe("LEAD_MODEL_NOT_ALLOWED");
      expect((errOpOutOfPool as AppError).data?.reason).toBe("not_in_pool");

      // Acceptance 3: switch ON + enabled pool -> allowed; + allowlist -> allowed;
      //               + out-of-pool -> rejected; + disabled candidate -> rejected
      await h.router.dispatch("config.set", {
        key: "session.leadModelOverride.enabled",
        value: true,
      });
      await h.router.dispatch("config.set", {
        key: "session.leadModelOverride.allow",
        value: ["magpie/group/gpt-5-4"],
      });

      const onInPool = await gh.sessions.start({
        cwd: h.project,
        title: "#801 switch on pool",
        prompt: "run",
        model: { provider: "magpie", id: "group/gemini-4-neon" },
      });
      await waitForIdle(h.sessions, onInPool.id);
      expect(onInPool.model).toEqual({
        provider: "magpie",
        id: "group/gemini-4-neon",
      });
      expect(onInPool.thinkingLevel).toBe("medium");

      const onInAllow = await gh.sessions.start({
        cwd: h.project,
        title: "#801 switch on allow",
        prompt: "run",
        model: { provider: "magpie", id: "group/gpt-5-4" },
      });
      await waitForIdle(h.sessions, onInAllow.id);
      expect(onInAllow.model).toEqual({
        provider: "magpie",
        id: "group/gpt-5-4",
      });

      await expect(
        gh.sessions.start({
          cwd: h.project,
          title: "#801 switch on out of pool",
          prompt: "run",
          model: { provider: "magpie", id: "chat-default" },
        }),
      ).rejects.toMatchObject({ code: "LEAD_MODEL_NOT_ALLOWED" });

      let errDisabled: unknown;
      try {
        await gh.sessions.start({
          cwd: h.project,
          title: "#801 switch on disabled candidate",
          prompt: "run",
          model: { provider: "magpie", id: "group/gemini-4-hydrogen" },
        });
      } catch (e) {
        errDisabled = e;
      }
      expect(errDisabled).toBeInstanceOf(AppError);
      expect((errDisabled as AppError).code).toBe("LEAD_MODEL_NOT_ALLOWED");
      expect((errDisabled as AppError).data?.reason).toBe("candidate_disabled");

      // CLI schema guard: `operatorInitiated` must NOT be exposed as a CLI flag
      const cmds = h.router.commands.list();
      const createCmd = cmds.find((c) => c.id === "session.create");
      const setModelCmd = cmds.find((c) => c.id === "session.setModel");
      expect(createCmd?.inputSchema?.properties?.operatorInitiated).toBeUndefined();
      expect(setModelCmd?.inputSchema?.properties?.operatorInitiated).toBeUndefined();
    } finally {
      await h.dispose();
    }
  });

  it("Acceptance 5: all lead candidates disabled/unavailable rejects governed launch with NO_LEAD_CANDIDATE_AVAILABLE without falling back to default, while manual sessions still work", async () => {
    const h = await createGovernedHarness();
    try {
      // Mark one candidate quota-exhausted, one disabled, one nonexistent
      h.models.markProviderQuotaExhausted(
        "magpie",
        "quota exhausted",
        Date.now() + 60_000,
        { modelId: "group/gemini-4-neon", scope: "model" },
      );
      await h.router.dispatch("model.lead.set", {
        scope: "global",
        candidates: [
          { model: "magpie/group/claude-opus-4-6", enabled: false },
          { model: "magpie/group/gemini-4-neon", enabled: true },
          { model: "magpie/group/does-not-exist", enabled: true },
        ],
      });

      const gh = h.appHost.forPlugin("github-issues");
      let err: unknown;
      try {
        await gh.sessions.start({
          cwd: h.project,
          title: "#801 none available",
          prompt: "run",
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AppError);
      const appErr = err as AppError;
      expect(appErr.code).toBe("NO_LEAD_CANDIDATE_AVAILABLE");
      expect(appErr.rpcCode).toBe(-32011);
      expect(appErr.message).toContain("没有可用的主控候选");
      const dataCandidates = appErr.data?.candidates as Array<{
        model: string;
        unavailableReason: string;
      }>;
      expect(dataCandidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            model: "magpie/group/claude-opus-4-6",
            unavailableReason: "disabled",
          }),
          expect.objectContaining({
            model: "magpie/group/gemini-4-neon",
            unavailableReason: "quota",
          }),
          expect.objectContaining({
            model: "magpie/group/does-not-exist",
            unavailableReason: "missing",
          }),
        ]),
      );
      expect(h.sessions.listSessions()).toHaveLength(0);

      // commands.startWork (flow-rpc) is also governed and rejects instead of falling back to default
      await expect(
        h.router.dispatch("commands.startWork", {
          cwd: h.project,
          extraPrompt: "start work",
        }),
      ).rejects.toMatchObject({ code: "NO_LEAD_CANDIDATE_AVAILABLE" });

      // Ordinary manual chat session is NOT affected: still uses default chat model and allows free explicit model
      const manualAuto = await h.sessions.createSession({ cwd: h.project });
      expect(manualAuto.leadGoverned).toBeUndefined();
      expect(manualAuto.model).toEqual({ provider: "magpie", id: "chat-default" });

      const manualExplicit = await h.sessions.createSession({
        cwd: h.project,
        model: { provider: "magpie", id: "group/gemini-4-hydrogen" },
      });
      expect(manualExplicit.model).toEqual({
        provider: "magpie",
        id: "group/gemini-4-hydrogen",
      });
    } finally {
      await h.dispose();
    }
  });

  it("Acceptance 6: governed runtime fallback uses candidate own fallbacks -> remaining enabled candidates, never retry.fallbackChains or disabled candidates", async () => {
    let failCount = 0;
    const h = await createGovernedHarness({
      onPrompt(model) {
        if (
          model?.id === "group/gemini-4-neon" ||
          model?.id === "candidate-backup"
        ) {
          failCount += 1;
          return {
            error:
              model.id === "candidate-backup"
                ? "The model candidate-backup does not exist or is unsupported."
                : "User location is not supported for the API use.",
          };
        }
        return { reply: `handled by ${model?.id}` };
      },
    });
    try {
      // Configure out-of-pool model in retry.fallbackChains.default (must be IGNORED for governed sessions)
      await h.router.dispatch("config.set", {
        key: "retry.fallbackChains",
        value: {
          default: ["anthropic/out-of-pool-hydrogen"],
          "magpie/group/gemini-4-neon": ["anthropic/out-of-pool-hydrogen"],
        },
      });

      // Part A: candidate has NO own fallbacks -> falls back directly to next enabled candidate, NEVER hydrogen or disabled
      await h.router.dispatch("model.lead.set", {
        scope: "global",
        candidates: [
          { model: "magpie/group/gemini-4-neon:medium", when: "默认" },
          {
            model: "anthropic/out-of-pool-hydrogen:medium",
            when: "禁用",
            enabled: false,
          },
          { model: "anthropic/claude-opus-4-6:high", when: "备选主控" },
        ],
      });

      const direct = await h.models.resolveGovernedLeadFallbackCandidates(
        { provider: "magpie", id: "group/gemini-4-neon" },
        "magpie/group/gemini-4-neon:medium",
        h.project,
      );
      expect(direct.map((c) => `${c.model.provider}/${c.model.id}`)).toEqual([
        "anthropic/claude-opus-4-6",
      ]);

      const gh = h.appHost.forPlugin("github-issues");
      const s1 = await gh.sessions.start({
        cwd: h.project,
        title: "#801 fallback no own list",
        prompt: "fix bug",
      });
      await new Promise((r) => setTimeout(r, 80));
      await waitForIdle(h.sessions, s1.id);
      const s1After = h.sessions.getSession(s1.id)!;
      expect(failCount).toBeGreaterThanOrEqual(1);
      expect(s1After.model).toEqual({
        provider: "anthropic",
        id: "claude-opus-4-6",
      });
      expect(
        h.promptCalls.some((c) => c.model?.id === "out-of-pool-hydrogen"),
      ).toBe(false);

      // Clear magpie cooldown for Part B
      h.models.clearModelHealth();

      // Part B: explicit in-pool session with candidate's own fallbacks -> tries own fallbacks first, then remaining enabled candidates
      await h.router.dispatch("model.lead.set", {
        scope: "global",
        candidates: [
          {
            model: "magpie/group/gemini-4-neon:medium",
            fallbacks: ["openai/candidate-backup:low"],
          },
          { model: "anthropic/claude-opus-4-6:high" },
        ],
      });
      const ordered = await h.models.resolveGovernedLeadFallbackCandidates(
        { provider: "magpie", id: "group/gemini-4-neon" },
        "magpie/group/gemini-4-neon:medium",
        h.project,
      );
      expect(ordered.map((c) => `${c.model.provider}/${c.model.id}`)).toEqual([
        "openai/candidate-backup",
        "anthropic/claude-opus-4-6",
      ]);

      const s2 = await gh.sessions.start({
        cwd: h.project,
        title: "#801 explicit in-pool fallback",
        prompt: "fix bug 2",
        model: { provider: "magpie", id: "group/gemini-4-neon" },
        operatorInitiated: true,
      });
      for (let i = 0; i < 40; i += 1) {
        const cur = h.sessions.getSession(s2.id);
        if (cur?.model?.id === "claude-opus-4-6" && cur.status !== "running") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const s2After = h.sessions.getSession(s2.id)!;
      // neon failed -> switched to candidate-backup (which also failed) -> switched to claude-opus-4-6
      expect(s2After.model).toEqual({
        provider: "anthropic",
        id: "claude-opus-4-6",
      });
      const s2AttemptedModels = h.switchedModels.map((s) => s.model.id);
      expect(s2AttemptedModels).toContain("candidate-backup");
      expect(s2AttemptedModels).toContain("claude-opus-4-6");
      expect(s2AttemptedModels).not.toContain("out-of-pool-hydrogen");
    } finally {
      await h.dispose();
    }
  });

  it("Acceptance 7 (setModel) & restart persistence: mid-session setModel stays governed before and after Core restart", async () => {
    const sharedStore = createInMemoryStore();
    const sharedHome = makeTempDir("mira-restart-home-");
    const sharedConfigPath = path.join(sharedHome, ".mira", "config.yml");

    const h1 = await createGovernedHarness({
      store: sharedStore,
      configPath: sharedConfigPath,
    });
    let sessionId = "";
    try {
      await h1.router.dispatch("model.lead.set", {
        scope: "global",
        candidates: [
          { model: "magpie/group/gemini-4-neon:medium", when: "常规" },
          { model: "magpie/group/claude-opus-4-6:high", when: "复杂" },
        ],
      });

      const gh = h1.appHost.forPlugin("github-issues");
      const started = await gh.sessions.start({
        cwd: h1.project,
        title: "#801 persist governance",
        prompt: "run",
      });
      await waitForIdle(h1.sessions, started.id);
      sessionId = started.id;

      // Non-operator setModel while switch is OFF -> rejected even for in-pool model
      await expect(
        gh.sessions.setModel(sessionId, {
          provider: "magpie",
          id: "group/claude-opus-4-6",
        }),
      ).rejects.toMatchObject({ code: "LEAD_MODEL_NOT_ALLOWED" });

      // RPC session.setModel without operatorInitiated -> rejected
      await expect(
        h1.router.dispatch("session.setModel", {
          sessionId,
          model: "magpie/group/claude-opus-4-6",
        }),
      ).rejects.toMatchObject({ code: "LEAD_MODEL_NOT_ALLOWED" });

      // Operator-initiated setModel to out-of-pool model -> rejected
      await expect(
        gh.sessions.setModel(
          sessionId,
          { provider: "magpie", id: "group/gemini-4-hydrogen" },
          undefined,
          { operatorInitiated: true },
        ),
      ).rejects.toMatchObject({ code: "LEAD_MODEL_NOT_ALLOWED" });

      // Operator-initiated setModel to in-pool enabled candidate -> allowed & inherits candidate effort
      await h1.router.dispatch("session.setModel", {
        sessionId,
        model: "magpie/group/claude-opus-4-6",
        operatorInitiated: true,
      });
      expect(h1.sessions.getSession(sessionId)?.model).toEqual({
        provider: "magpie",
        id: "group/claude-opus-4-6",
      });
      expect(h1.sessions.getSession(sessionId)?.thinkingLevel).toBe("high");

      // Wait a tick for async kv.set persistence before simulating Core restart
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      // Simulate Core restart without disposing/deleting persisted sessions from store
      await h1.router.dispose();
      h1.models.dispose();
    }

    // Boot a fresh SessionService/Core from the same persisted store
    const h2 = await createGovernedHarness({
      store: sharedStore,
      configPath: sharedConfigPath,
    });
    try {
      await h2.sessions.hydrateFromStore();
      const restored = h2.sessions.getSession(sessionId);
      expect(restored?.leadGoverned).toBe(true);

      // After restart, non-operator setModel is STILL blocked
      await expect(
        h2.router.dispatch("session.setModel", {
          sessionId,
          model: "magpie/group/gemini-4-neon",
        }),
      ).rejects.toMatchObject({ code: "LEAD_MODEL_NOT_ALLOWED" });

      // After restart, operator setModel to out-of-pool is STILL blocked
      await expect(
        h2.router.dispatch("session.setModel", {
          sessionId,
          model: "magpie/group/gemini-4-hydrogen",
          operatorInitiated: true,
        }),
      ).rejects.toMatchObject({ code: "LEAD_MODEL_NOT_ALLOWED" });

      // After restart, operator setModel to in-pool succeeds
      await h2.router.dispatch("session.setModel", {
        sessionId,
        model: "magpie/group/gemini-4-neon",
        operatorInitiated: true,
      });
      expect(h2.sessions.getSession(sessionId)?.model).toEqual({
        provider: "magpie",
        id: "group/gemini-4-neon",
      });

      // Switching back to auto (`null`) on governed session re-selects from enabled lead candidates (never chat-default)
      await h2.router.dispatch("session.setModel", {
        sessionId,
        model: null,
        operatorInitiated: true,
      });
      expect(h2.sessions.getSession(sessionId)?.model).toEqual({
        provider: "magpie",
        id: "group/gemini-4-neon",
      });
      expect(h2.sessions.getSession(sessionId)?.model?.id).not.toBe("chat-default");
    } finally {
      await h2.dispose();
    }
  });
});
