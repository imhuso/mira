import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, MODEL_PROVIDER_POINT, RUNTIME_POINT } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import type {
  AgentRuntime,
  Disposable,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeModelProvider,
  RuntimeSession,
  SessionOptions,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AppPluginHost,
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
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
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const BASE_CAPS: RuntimeCapabilities = {
  subagents: false,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  mcp: true,
  modelSwitching: true,
  modelProviders: true,
  costTracking: false,
  rewind: "in-place",
  steer: true,
  listModels: true,
  modelSwitchInTurn: true,
  permissionModes: ["review", "default", "auto", "turbo"],
  turnContext: true,
};

function createTestRuntime(opts: {
  readonly id?: string;
  readonly models?: readonly ModelInfo[];
  readonly supportsModelProviders?: boolean;
  readonly syncDynamicOnRegister?: boolean;
}) {
  const id = opts.id ?? "pi";
  let liveModels: ModelInfo[] = [...(opts.models ?? [])];
  let createdCount = 0;
  let registrations = 0;
  const registered = new Map<string, RuntimeModelProvider>();

  const runtime: AgentRuntime = {
    id,
    capabilities: () => ({
      ...BASE_CAPS,
      modelProviders: opts.supportsModelProviders ?? true,
    }),
    async createSession(sessionOpts: SessionOptions): Promise<RuntimeSession> {
      createdCount += 1;
      const sessionId = `${id}-sess-${createdCount}`;
      let activeModel = sessionOpts.model;
      return {
        ref: { runtimeId: id, sessionId, cwd: sessionOpts.cwd },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "text.delta", text: `ok:${activeModel?.id ?? "none"}` };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel(m) {
          activeModel = m;
        },
        async setThinkingLevel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not used");
    },
    async listModels() {
      return [...liveModels];
    },
    supportedApis: () => ["openai-completions", "anthropic-messages"],
    ...(opts.supportsModelProviders !== false
      ? {
          registerModelProvider(provider: RuntimeModelProvider): Disposable {
            registrations += 1;
            registered.set(provider.id, provider);
            if (opts.syncDynamicOnRegister && provider.listModels) {
              void provider
                .listModels()
                .then((fetched) => {
                  liveModels = [
                    ...liveModels.filter((m) => m.provider !== provider.id),
                    ...fetched.map((m) => ({
                      ...m,
                      provider: m.provider ?? provider.id,
                    })),
                  ];
                })
                .catch(() => {});
            }
            return {
              dispose() {
                registered.delete(provider.id);
              },
            };
          },
        }
      : {}),
  };

  return {
    runtime,
    setLiveModels(next: readonly ModelInfo[]) {
      liveModels = [...next];
    },
    getCreatedCount: () => createdCount,
    getRegistrations: () => registrations,
  };
}

describe("Batch model selection, config doctor & runtime preflight", () => {
  it("uses lead candidates for plugin launches when defaultModel is unset, including teamMode=false fallback", async () => {
    const home = makeTempDir("mira-lead-home-");
    const project = makeTempDir("mira-lead-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);
    const layered = new LayeredConfigService({
      homeDir: home,
      globalConfigPath: configPath,
    });

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);
    kernel.services.register("config.layered", layered);

    const leadModel: ModelInfo = {
      id: "group/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "magpie",
      reasoningLevels: ["low", "medium", "high"],
    };
    const rt = createTestRuntime({ id: "pi", models: [leadModel] });
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "runtime-pi");

    const provider: ModelProvider = {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:3425/v1",
      source: "plugin",
      requiresApiKey: false,
      apiKey: async () => undefined,
      listModels: async () => [leadModel],
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "models-magpie");

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });
    models.syncProviders();
    await models.refreshProvider("magpie");

    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);
    const host = kernel.services.get<AppPluginHost>("app");

    // No defaultModel configured at all; only leadCandidates has an available model.
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "magpie/group/deepseek-v4.1-flash:high", when: "默认主力" },
      ],
    });

    // 1. teamMode: true -> selects lead candidate + thinkingLevel
    const teamSess = await host.sessions.start({
      cwd: project,
      title: "批量开工 #10 #11",
      prompt: "处理批量 Issue",
      teamMode: true,
    });
    expect(teamSess.model).toEqual({
      provider: "magpie",
      id: "group/deepseek-v4.1-flash",
    });
    expect(teamSess.thinkingLevel).toBe("high");

    // 2. teamMode: false with defaultModel unset -> falls back cleanly to lead candidate instead of NO_MODEL_CONFIGURED
    const nonTeamSess = await host.sessions.start({
      cwd: project,
      title: "批量开工（非团队）",
      prompt: "处理 Issue",
      teamMode: false,
    });
    expect(nonTeamSess.model).toEqual({
      provider: "magpie",
      id: "group/deepseek-v4.1-flash",
    });

    await sessions.disposeAll();
    models.dispose();
  });

  it("reports defaultModel missing in config.doctor: error when no lead candidates, warning when lead candidates exist, clean once set", async () => {
    const home = makeTempDir("mira-doctor-home-");
    const project = makeTempDir("mira-doctor-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);
    const layered = new LayeredConfigService({
      homeDir: home,
      globalConfigPath: configPath,
    });

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);
    kernel.services.register("config.layered", layered);

    const m1: ModelInfo = {
      id: "group/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "magpie",
    };
    const rt = createTestRuntime({ id: "pi", models: [m1] });
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "runtime-pi");
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "magpie",
        label: "Magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3425/v1",
        source: "plugin",
        requiresApiKey: false,
        apiKey: async () => undefined,
        listModels: async () => [m1],
      } satisfies ModelProvider,
      "models-magpie",
    );

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });
    models.syncProviders();
    await models.refreshProvider("magpie");
    const router = new CoreRpcRouter(kernel, undefined, models);

    // Case 1: defaultModel unset + leadCandidates empty -> error
    const noModelReport = (await router.dispatch("config.doctor", {
      cwd: project,
    })) as {
      ok: boolean;
      issues: Array<{ key: string; severity: string; reason: string }>;
    };
    expect(noModelReport.ok).toBe(false);
    const errIssue = noModelReport.issues.find(
      (i) => i.key === "models.defaultModel",
    );
    expect(errIssue?.severity).toBe("error");
    expect(errIssue?.reason).toContain("默认模型未设置");
    expect(errIssue?.reason).toContain("无可用模型");

    // Case 2: defaultModel unset + leadCandidates has available model -> warning (not silent healthy!)
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [{ model: "magpie/group/deepseek-v4.1-flash" }],
    });
    const warnReport = (await router.dispatch("config.doctor", {
      cwd: project,
    })) as {
      ok: boolean;
      issues: Array<{ key: string; severity: string; reason: string }>;
    };
    expect(warnReport.ok).toBe(false);
    const warnIssue = warnReport.issues.find(
      (i) => i.key === "models.defaultModel",
    );
    expect(warnIssue?.severity).toBe("warning");
    expect(warnIssue?.reason).toContain("默认模型未设置");

    // Case 3: default tier configured -> no defaultModel diagnostic, healthy!
    await router.dispatch("model.tier.set", {
      tier: "default",
      model: "magpie/group/deepseek-v4.1-flash",
      scope: "global",
    });
    const okReport = (await router.dispatch("config.doctor", {
      cwd: project,
    })) as {
      ok: boolean;
      issues: Array<{ key: string; severity: string; reason: string }>;
    };
    expect(okReport.ok).toBe(true);
    expect(
      okReport.issues.some((i) => i.key === "models.defaultModel"),
    ).toBe(false);

    models.dispose();
  });

  it("keeps model.list aligned with active runtime availability across multiple runtimes and dynamic refreshes", async () => {
    const home = makeTempDir("mira-align-home-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);
    configStore.write({ runtime: "pi" });

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);

    const modelA: ModelInfo = {
      id: "group/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "magpie",
    };
    const modelBOnlyInDim: ModelInfo = {
      id: "group/claude-opus-5-5",
      name: "Claude Opus 5.5",
      provider: "magpie",
    };

    // Register `dim` BEFORE `pi` while active configured runtime is `pi`.
    // Previously listModels() consulted providerRuntimes[0] (`dim`) and falsely marked
    // `magpie/group/claude-opus-5-5` as available:true even though active `pi` did not have it.
    const dimRt = createTestRuntime({
      id: "dim",
      models: [modelA, modelBOnlyInDim],
    });
    const piRt = createTestRuntime({
      id: "pi",
      models: [modelA],
      syncDynamicOnRegister: true,
    });
    kernel.contributions.add(RUNTIME_POINT, dimRt.runtime, "runtime-dim");
    kernel.contributions.add(RUNTIME_POINT, piRt.runtime, "runtime-pi");

    let gatewayModels: ModelInfo[] = [modelA];
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "magpie",
        label: "Magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3425/v1",
        source: "plugin",
        requiresApiKey: false,
        apiKey: async () => undefined,
        listModels: async () => gatewayModels,
      } satisfies ModelProvider,
      "models-magpie",
    );

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });
    models.syncProviders();
    await models.refreshProvider("magpie");

    const listed = await models.listModels({ provider: "magpie" });
    expect(
      listed.find((m) => m.ref === "magpie/group/deepseek-v4.1-flash")
        ?.available,
    ).toBe(true);
    // Must NOT falsely report dim-only model as available when active runtime is `pi`!
    expect(
      listed.find((m) => m.ref === "magpie/group/claude-opus-5-5")?.available,
    ).toBeFalsy();
    await expect(
      models.assertModelAvailable({
        provider: "magpie",
        id: "group/claude-opus-5-5",
      }),
    ).rejects.toThrow(/not available/i);

    // When gateway genuinely adds a new model, refresh/assertModelAvailable re-syncs to runtime.
    const modelC: ModelInfo = {
      id: "group/new-model",
      name: "New Model",
      provider: "magpie",
    };
    gatewayModels = [modelA, modelC];
    await models.refreshProvider("magpie");
    await new Promise((r) => setTimeout(r, 20));
    await expect(
      models.assertModelAvailable({ provider: "magpie", id: "group/new-model" }),
    ).resolves.toBeUndefined();

    models.dispose();
  });

  it("rejects unavailable explicit model before creating any session and falls back across unavailable lead candidates", async () => {
    const home = makeTempDir("mira-preflight-home-");
    const project = makeTempDir("mira-preflight-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);
    const layered = new LayeredConfigService({
      homeDir: home,
      globalConfigPath: configPath,
    });

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);
    kernel.services.register("config.layered", layered);

    const liveModel: ModelInfo = {
      id: "group/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "magpie",
    };
    const rt = createTestRuntime({ id: "pi", models: [liveModel] });
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "runtime-pi");
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "magpie",
        label: "Magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3425/v1",
        source: "plugin",
        requiresApiKey: false,
        apiKey: async () => undefined,
        listModels: async () => [liveModel],
      } satisfies ModelProvider,
      "models-magpie",
    );

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });
    models.syncProviders();
    await models.refreshProvider("magpie");

    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);
    const host = kernel.services.get<AppPluginHost>("app");

    // 1. Explicit unavailable model -> fails BEFORE creating runtime session or persisting any error session
    // (When governed & override disabled, rejected by LEAD_MODEL_NOT_ALLOWED; when ungoverned, rejected by MODEL_UNAVAILABLE)
    await expect(
      host.sessions.start({
        cwd: project,
        title: "Bad Model Launch (governed)",
        prompt: "run",
        model: { provider: "magpie", id: "group/claude-opus-5-5" },
        teamMode: true,
      }),
    ).rejects.toThrow(/单次指定主控模型/);
    await expect(
      host.sessions.start({
        cwd: project,
        title: "Bad Model Launch (ungoverned)",
        prompt: "run",
        model: { provider: "magpie", id: "group/claude-opus-5-5" },
        leadGoverned: false,
        teamMode: true,
      }),
    ).rejects.toThrow(/Model "magpie\/group\/claude-opus-5-5" is not available/);
    expect(sessions.listSessions()).toHaveLength(0);
    expect(rt.getCreatedCount()).toBe(0);

    // 2. Direct session.create with unavailable explicit model -> also fails with 0 sessions
    await expect(
      sessions.createSession({
        cwd: project,
        model: { provider: "magpie", id: "group/claude-opus-5-5" },
      }),
    ).rejects.toThrow(/not available/);
    expect(sessions.listSessions()).toHaveLength(0);
    expect(rt.getCreatedCount()).toBe(0);

    // 3. Lead candidate pool: #1 unavailable in runtime, #2 available -> skips #1 and starts cleanly with #2
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "magpie/group/claude-opus-5-5", when: "高阶" },
        { model: "magpie/group/deepseek-v4.1-flash", when: "回退" },
      ],
    });
    const fallbackSess = await host.sessions.start({
      cwd: project,
      title: "Fallback Lead",
      prompt: "run",
      teamMode: true,
    });
    expect(fallbackSess.model).toEqual({
      provider: "magpie",
      id: "group/deepseek-v4.1-flash",
    });
    expect(fallbackSess.status).not.toBe("error");
    expect(sessions.listSessions()).toHaveLength(1);

    // 4. Candidate #1 unavailable in runtime, but its own `fallbacks` has a live model -> uses fallback
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        {
          model: "magpie/group/claude-opus-5-5",
          fallbacks: ["magpie/group/deepseek-v4.1-flash"],
        },
      ],
    });
    const candidateFallbackSess = await host.sessions.start({
      cwd: project,
      title: "Per-candidate Fallback",
      prompt: "run",
      teamMode: true,
    });
    expect(candidateFallbackSess.model).toEqual({
      provider: "magpie",
      id: "group/deepseek-v4.1-flash",
    });

    // 5. All lead candidates unavailable -> governed launch fails with NO_LEAD_CANDIDATE_AVAILABLE and creates NO session
    const countBefore = sessions.listSessions().length;
    const rtCreatedBefore = rt.getCreatedCount();
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [{ model: "magpie/group/claude-opus-5-5" }],
    });
    await expect(
      host.sessions.start({
        cwd: project,
        title: "All Unavailable",
        prompt: "run",
        teamMode: true,
      }),
    ).rejects.toThrow(/没有可用的主控候选/);
    expect(sessions.listSessions()).toHaveLength(countBefore);
    expect(rt.getCreatedCount()).toBe(rtCreatedBefore);

    await sessions.disposeAll();
    models.dispose();
  });

  it("never falls back to another runtime when a runtime-native provider's declared runtimeId is missing (P1 #1)", async () => {
    const home = makeTempDir("mira-missing-rt-home-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);
    configStore.write({ runtime: "pi" });

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);

    // Only `pi` runtime is registered, and it has a model under raw provider `anthropic`.
    const piModel: ModelInfo = {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      provider: "anthropic",
    };
    const piRt = createTestRuntime({ id: "pi", models: [piModel] });
    kernel.contributions.add(RUNTIME_POINT, piRt.runtime, "runtime-pi");

    // Stale runtime-native provider declaring missing runtimeId `codex`, sharing rawProviderId `anthropic`.
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "codex:anthropic",
        rawProviderId: "anthropic",
        runtimeId: "codex",
        label: "Codex Anthropic",
        api: "anthropic-messages",
        baseUrl: "",
        source: "runtime",
        readOnly: true,
        apiKey: async () => undefined,
        models: [piModel],
      } satisfies ModelProvider,
      "models-codex",
    );

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });

    // Must NOT borrow pi's `anthropic/claude-sonnet-4-6`!
    const allListed = await models.listModels({ provider: "codex:anthropic" });
    expect(allListed).toHaveLength(1);
    expect(allListed[0]?.available).toBe(false);
    expect(allListed[0]?.unavailableReason).toContain("codex");

    const availableOnly = await models.listModels({
      provider: "codex:anthropic",
      includeUnavailable: false,
    });
    expect(availableOnly).toHaveLength(0);

    await expect(
      models.assertModelAvailable({
        provider: "codex:anthropic",
        id: "claude-sonnet-4-6",
      }),
    ).rejects.toThrow(/not available/i);

    models.dispose();
  });

  it("aligns offline/auth_error/stale checks between listModels and assertModelAvailable without trusting stale runtime cache (P1 #2)", async () => {
    const home = makeTempDir("mira-offline-home-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);

    const cachedModel: ModelInfo = {
      id: "group/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "magpie",
    };
    // Runtime still holds cached model in memory even after gateway goes offline!
    const piRt = createTestRuntime({ id: "pi", models: [cachedModel] });
    kernel.contributions.add(RUNTIME_POINT, piRt.runtime, "runtime-pi");

    let gatewayError: Error | null = null;
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "magpie",
        label: "Magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3425/v1",
        source: "plugin",
        requiresApiKey: false,
        apiKey: async () => undefined,
        listModels: async () => {
          if (gatewayError) throw gatewayError;
          return [cachedModel];
        },
      } satisfies ModelProvider,
      "models-magpie",
    );

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });
    models.syncProviders();
    await models.refreshProvider("magpie");

    // Initially online: both listModels and assertModelAvailable report available.
    expect(
      (await models.listModels({ provider: "magpie", includeUnavailable: false })).length,
    ).toBe(1);
    await expect(
      models.assertModelAvailable({
        provider: "magpie",
        id: "group/deepseek-v4.1-flash",
      }),
    ).resolves.toBeUndefined();

    // Gateway goes offline while runtime.listModels() still returns the stale cached model.
    gatewayError = new Error("connect ECONNREFUSED 127.0.0.1:3425");
    await models.refreshProvider("magpie");

    // listModels(includeUnavailable: false) excludes it, and listModels(includeUnavailable: true) marks available: false.
    expect(
      await models.listModels({ provider: "magpie", includeUnavailable: false }),
    ).toHaveLength(0);
    const offlineList = await models.listModels({
      provider: "magpie",
      includeUnavailable: true,
    });
    expect(offlineList[0]?.available).toBe(false);
    expect(offlineList[0]?.stale).toBe(true);

    // assertModelAvailable attempts a refresh, sees it is still offline/stale, and rejects despite runtime cache!
    await expect(
      models.assertModelAvailable({
        provider: "magpie",
        id: "group/deepseek-v4.1-flash",
      }),
    ).rejects.toThrow(/unavailable.*ECONNREFUSED/i);

    // Auth error behaves identically.
    gatewayError = new Error("401 Unauthorized: invalid gateway key");
    await models.refreshProvider("magpie");
    await expect(
      models.assertModelAvailable({
        provider: "magpie",
        id: "group/deepseek-v4.1-flash",
      }),
    ).rejects.toThrow(/unavailable.*401/i);

    // Once gateway recovers, assertModelAvailable refreshes once and succeeds cleanly!
    gatewayError = null;
    await expect(
      models.assertModelAvailable({
        provider: "magpie",
        id: "group/deepseek-v4.1-flash",
      }),
    ).resolves.toBeUndefined();

    models.dispose();
  });

  it("falls back from empty/unavailable lead candidates to models.tiers.default in team mode, while never falling back on explicit --model (P1 #3)", async () => {
    const home = makeTempDir("mira-home-");
    const project = makeTempDir("mira-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);
    const layered = new LayeredConfigService({
      homeDir: home,
      globalConfigPath: configPath,
    });

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);
    kernel.services.register("config.layered", layered);

    const defaultModel: ModelInfo = {
      id: "group/default-sonnet",
      name: "Default Sonnet",
      provider: "magpie",
    };
    const leadModel: ModelInfo = {
      id: "group/lead-opus",
      name: "Lead Opus",
      provider: "magpie",
    };
    const rt = createTestRuntime({ id: "pi", models: [defaultModel, leadModel] });
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "runtime-pi");
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "magpie",
        label: "Magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3425/v1",
        source: "plugin",
        requiresApiKey: false,
        apiKey: async () => undefined,
        listModels: async () => [defaultModel, leadModel],
      } satisfies ModelProvider,
      "models-magpie",
    );

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });
    models.syncProviders();
    await models.refreshProvider("magpie");

    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);
    const host = kernel.services.get<AppPluginHost>("app");

    // Configure available default tier.
    await router.dispatch("model.tier.set", {
      tier: "default",
      model: "magpie/group/default-sonnet",
      scope: "global",
    });

    // 1. Governed launch with empty lead candidate pool -> rejects with NO_LEAD_CANDIDATE_AVAILABLE (never falls back to default);
    //    non-governed team session still falls back to `models.tiers.default`.
    await expect(
      host.sessions.start({
        cwd: project,
        title: "Governed Empty Pool",
        prompt: "run",
        teamMode: true,
      }),
    ).rejects.toThrow(/没有可用的主控候选/);
    const emptyPoolSess = await sessions.createSession({
      cwd: project,
      teamMode: true,
    });
    expect(emptyPoolSess.model).toEqual({
      provider: "magpie",
      id: "group/default-sonnet",
    });

    // 2. When all lead candidates are unavailable in runtime -> governed launch rejects; non-governed team session falls back to default.
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [{ model: "magpie/group/nonexistent-opus" }],
    });
    await expect(
      host.sessions.start({
        cwd: project,
        title: "Governed All Candidates Unavailable",
        prompt: "run",
        teamMode: true,
      }),
    ).rejects.toThrow(/没有可用的主控候选/);
    const unavailPoolSess = await sessions.createSession({
      cwd: project,
      teamMode: true,
    });
    expect(unavailPoolSess.model).toEqual({
      provider: "magpie",
      id: "group/default-sonnet",
    });

    // 3. Direct session.create({ teamMode: true }) without preflightRouting prefers lead candidates when available.
    await router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [{ model: "magpie/group/lead-opus" }],
    });
    const directTeamSess = await sessions.createSession({
      cwd: project,
      teamMode: true,
    });
    expect(directTeamSess.model).toEqual({
      provider: "magpie",
      id: "group/lead-opus",
    });

    // 4. Explicit unavailable --model MUST NOT fall back to default or leadCandidates, and creates 0 sessions.
    const countBefore = sessions.listSessions().length;
    await expect(
      host.sessions.start({
        cwd: project,
        title: "Explicit Bad Model",
        prompt: "run",
        model: { provider: "magpie", id: "group/nonexistent-opus" },
        leadGoverned: false,
        teamMode: true,
      }),
    ).rejects.toThrow(/not available/i);
    expect(sessions.listSessions()).toHaveLength(countBefore);

    await sessions.disposeAll();
    models.dispose();
  });

  it("evaluates global defaultModel diagnostic against global leadCandidates under config.doctor --all without workspace leakage (P2 #4)", async () => {
    const home = makeTempDir("mira-doctor-all-home-");
    const wsA = makeTempDir("mira-doctor-all-wsA-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const configStore = new MiraConfigStore(configPath);
    const layered = new LayeredConfigService({
      homeDir: home,
      globalConfigPath: configPath,
    });

    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);
    kernel.services.register("config.layered", layered);

    const liveModel: ModelInfo = {
      id: "group/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "magpie",
    };
    const rt = createTestRuntime({ id: "pi", models: [liveModel] });
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "runtime-pi");
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "magpie",
        label: "Magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3425/v1",
        source: "plugin",
        requiresApiKey: false,
        apiKey: async () => undefined,
        listModels: async () => [liveModel],
      } satisfies ModelProvider,
      "models-magpie",
    );

    const models = new ModelService(kernel, {
      configStore,
      secrets: createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      }),
    });
    models.syncProviders();
    await models.refreshProvider("magpie");
    const router = new CoreRpcRouter(kernel, undefined, models);

    // Register wsA and configure project-scoped leadCandidates ONLY in wsA (global has none, defaultModel unset).
    await router.dispatch("workspace.add", { path: wsA });
    await router.dispatch("model.lead.set", {
      scope: "project",
      cwd: wsA,
      candidates: [{ model: "magpie/group/deepseek-v4.1-flash" }],
    });

    // Global `--all` check must NOT let wsA's project leadCandidates downgrade global error to warning!
    const allReport = (await router.dispatch("config.doctor", {
      all: true,
    })) as {
      ok: boolean;
      issues: Array<{ key: string; severity: string; reason: string }>;
    };
    expect(allReport.ok).toBe(false);
    const globalIssue = allReport.issues.find(
      (i) => i.key === "models.defaultModel",
    );
    expect(globalIssue?.severity).toBe("error");

    // Single-project check for wsA sees wsA's effective leadCandidates -> warning.
    const projectReport = (await router.dispatch("config.doctor", {
      cwd: wsA,
    })) as {
      ok: boolean;
      issues: Array<{ key: string; severity: string; reason: string }>;
    };
    expect(projectReport.ok).toBe(false);
    const projectIssue = projectReport.issues.find(
      (i) => i.key === "models.defaultModel",
    );
    expect(projectIssue?.severity).toBe("warning");

    models.dispose();
  });
});
