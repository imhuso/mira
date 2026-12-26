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
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectSingleProviderFallbackWarnings,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionRuntimeEventPayload,
  SessionService,
  type SessionSummary,
} from "../src/index.ts";
import {
  classifyModelError,
  inferFailureScope,
  isCredentialReloginError,
  isPermanentModelError,
  quotaExhaustedUntil,
} from "../src/rate-limit-retry.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const CAPS: RuntimeCapabilities = {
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
  modelSwitchInTurn: false,
  permissionModes: ["review", "default", "auto", "turbo"],
};

function createConfig(yaml: string): { configStore: MiraConfigStore; home: string } {
  const home = makeTempDir("mira-home-");
  const configPath = path.join(home, ".mira", "config.yml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, yaml, "utf8");
  const configStore = new MiraConfigStore(configPath);
  new LayeredConfigService({ globalConfigPath: configPath, homeDir: home });
  return { configStore, home };
}

describe("monthly third-party allowance and OAuth relogin error classification", () => {
  const now = Date.UTC(2026, 3, 18, 14, 30, 0); // 2026-04-18T14:30:00Z

  it("classifies >=5 modifier monthly third-party app allowance and Chinese monthly quota variants as provider-scoped quota-exhausted with a guessed 6h cooldown", () => {
    const samples = [
      "429 You have reached your monthly Google AI Ultra plan third-party app allowance in external tools.",
      "Error 429: monthly enterprise subscription third party app usage limit reached for your account.",
      "429 Your allowance in third party apps has been exhausted for this billing cycle.",
      "429 Third-party app allowance depleted; please upgrade or wait.",
      "429 您的 Google AI Ultra 月度第三方应用调用额度已用尽，请等待下月重置。",
      "请求失败：账号每月配额已耗尽，请切换其他渠道。",
    ];

    for (const msg of samples) {
      expect(classifyModelError(msg, now)).toEqual({ kind: "quota-exhausted" });
      expect(inferFailureScope(msg, "quota-exhausted", "gemini-3-pro")).toBe("provider");
      expect(inferFailureScope(msg, "quota-exhausted", "group/gemini-3-pro")).toBe("model");
    }

    // No reset time stated: retry after 6h instead of blocking until next month
    for (const monthlyMsg of [samples[0]!, samples[1]!, samples[4]!, samples[5]!]) {
      expect(quotaExhaustedUntil(monthlyMsg, now)).toBe(now + 6 * 3_600_000);
    }
  });

  it("distinguishes OAuth/credential relogin errors (requiresRelogin: true) from ordinary 401/403 auth/region errors", () => {
    const reloginSamples = [
      "OAuth refresh failed for google-ai-ultra: Cannot find module './refresh-helper' Run /login to sign in again.",
      "OAuth refresh returned a token that expires too soon",
      "OAuth auth derivation failed for provider google-ai-ultra",
      "Google token refresh failed: HTTP 400 invalid_grant",
      "Your sign-in is no longer valid. Please sign in again.",
      "Please re-authenticate your account.",
      "OAuth error: unauthorized_client",
      "Credential store read failed for google-ai-ultra",
      "Credential store modify failed for anthropic",
      "API key auth failed for provider openai",
      "oauth token revoked",
    ];

    for (const msg of reloginSamples) {
      expect(isCredentialReloginError(msg)).toBe(true);
      expect(isPermanentModelError(msg)).toBe(true);
      expect(classifyModelError(msg, now)).toEqual({
        kind: "auth-or-region",
        requiresRelogin: true,
      });
    }

    // Ordinary 401 / 403 stay `{ kind: "auth-or-region" }` without `requiresRelogin`
    expect(isCredentialReloginError("401 invalid_api_key")).toBe(false);
    expect(classifyModelError("401 invalid_api_key", now)).toEqual({ kind: "auth-or-region" });
    expect(classifyModelError("403 User location is not supported for the API use.", now)).toEqual({
      kind: "auth-or-region",
    });
    expect(isPermanentModelError("401 invalid_api_key")).toBe(true);
    expect(isPermanentModelError("403 User location is not supported")).toBe(true);
  });
});

describe("SessionService pre-emit cooldown, glitch-free fallback, prompt() rejection recovery, and localized relogin guidance", () => {
  const ULTRA_MODELS: readonly ModelInfo[] = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "google-ai-ultra" },
    { id: "gemini-4-flash", name: "Gemini 4 Flash", provider: "google-ai-ultra" },
  ];
  const MAGPIE_MODELS: readonly ModelInfo[] = [
    { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "magpie" },
  ];

  async function setupSessionHarness(options: {
    readonly yaml: string;
    readonly onPrompt: (
      callIdx: number,
      model: ModelRef | undefined,
      input: UserInput,
    ) => AsyncIterable<RuntimeEvent>;
  }) {
    const { configStore } = createConfig(options.yaml);
    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore);

    const notifications: Array<{ title: string; message: string; code?: string; level?: string }> =
      [];
    kernel.services.register("notifications", {
      async notify(n: { title: string; message: string; code?: string; level?: string }) {
        notifications.push(n);
      },
    });

    let callIdx = 0;
    const prompts: Array<{ model: ModelRef | undefined; text: string }> = [];
    const runtime: AgentRuntime = {
      id: "pi",
      capabilities: () => CAPS,
      supportedApis: () => ["openai-completions"],
      registerModelProvider: () => ({ dispose() {} }),
      async listModels() {
        return [...ULTRA_MODELS, ...MAGPIE_MODELS];
      },
      async createSession(o): Promise<RuntimeSession> {
        let currentModel = o.model;
        return {
          ref: { runtimeId: "pi", sessionId: `ext-${Math.random()}` },
          prompt: (input: UserInput) => {
            const idx = ++callIdx;
            const modelSnap = currentModel ? { ...currentModel } : undefined;
            prompts.push({ model: modelSnap, text: input.text });
            return options.onPrompt(idx, modelSnap, input);
          },
          abort: async () => undefined,
          setModel: async (m: ModelRef) => {
            currentModel = m;
          },
          setThinkingLevel: async () => undefined,
          respond: async () => undefined,
          dispose: async () => undefined,
        };
      },
      async resumeSession(): Promise<RuntimeSession> {
        throw new Error("not used");
      },
    };
    kernel.services.register("runtime", runtime);

    for (const [id, list] of [
      ["google-ai-ultra", ULTRA_MODELS],
      ["magpie", MAGPIE_MODELS],
    ] as const) {
      const provider: ModelProvider = {
        id,
        label: id,
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:18080/v1",
        source: "plugin",
        apiKey: async () => "test",
        listModels: async () => list,
      };
      kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");
    }

    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    for (const id of ["google-ai-ultra", "magpie"]) {
      models.setProviderEnabled(id, true);
      await models.refreshProvider(id);
    }
    const sessions = new SessionService(kernel);
    return {
      kernel,
      models,
      sessions,
      notifications,
      prompts,
      cwd: makeTempDir("mira-cwd-"),
    };
  }

  it("marks provider cooldown BEFORE emitting turn.end(error) and switches to backup without ever transitioning session status to error", async () => {
    const MONTHLY_ERR =
      "429 You have reached your monthly Google AI Ultra plan third-party app allowance.";
    const h = await setupSessionHarness({
      yaml: [
        "modelRoles:",
        "  default: google-ai-ultra/gemini-4-neon",
        "retry:",
        "  modelFallback: true",
        "  fallbackChains:",
        "    default:",
        "      - google-ai-ultra/gemini-4-flash",
        "      - magpie/claude-sonnet-4",
      ].join("\n"),
      onPrompt: (idx) => ({
        async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
          if (idx === 1) {
            yield { type: "turn.end", reason: "error", error: MONTHLY_ERR };
            return;
          }
          yield { type: "text.delta", text: "completed on backup" };
          yield { type: "turn.end", reason: "done" };
        },
      }),
    });

    let blockedDuringTurnEndEmit = false;
    h.kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
      const payload = raw as SessionRuntimeEventPayload;
      if (payload.event.type === "turn.end" && payload.event.reason === "error") {
        blockedDuringTurnEndEmit = h.models.isModelBlocked("google-ai-ultra", "gemini-4-neon");
      }
    });

    const observedStatuses: string[] = [];
    h.kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
      const summary = raw as SessionSummary;
      observedStatuses.push(summary.status);
    });

    const created = await h.sessions.createSession({
      cwd: h.cwd,
      model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
      modelRole: "default",
    });

    const continuationDone = new Promise<void>((resolve) => {
      const unsub = h.sessions.onAutoContinuation((sid, turn) => {
        if (sid === created.id) {
          unsub();
          void turn.finally(resolve);
        }
      });
    });

    await h.sessions.prompt(created.id, { text: "implement feature" });
    await continuationDone;

    // 1. Provider cooldown was already recorded synchronously when turn.end(error) fired
    expect(blockedDuringTurnEndEmit).toBe(true);
    expect(h.models.isModelBlocked("google-ai-ultra", "gemini-4-flash")).toBe(true);

    // 2. Same-provider sibling `google-ai-ultra/gemini-4-flash` was skipped; jumped straight to `magpie/claude-sonnet-4`
    expect(h.prompts.map((p) => `${p.model?.provider}/${p.model?.id}`)).toEqual([
      "google-ai-ultra/gemini-4-neon",
      "magpie/claude-sonnet-4",
    ]);

    // 3. Session never transiently entered `error` and never sent a `session.error` notification
    expect(observedStatuses).not.toContain("error");
    expect(h.notifications.some((n) => n.code === "session.error")).toBe(false);
    // Only one global quota-exhausted warning notification was emitted (not duplicated)
    expect(h.notifications.filter((n) => n.code === "model.quota-exhausted")).toHaveLength(1);

    const finalSummary = h.sessions.getSession(created.id);
    expect(finalSummary?.status).toBe("idle");
    expect(finalSummary?.lastError).toBeUndefined();

    await h.sessions.disposeAll();
    h.models.dispose();
  });

  it("recovers cleanly without rejecting beginPrompt when runtime prompt() throws before yielding turn.end", async () => {
    const OAUTH_ERR =
      "OAuth refresh failed for google-ai-ultra: Cannot find module '@mariozechner/pi-ai/oauth'. Run /login to sign in again.";
    const h = await setupSessionHarness({
      yaml: [
        "modelRoles:",
        "  default: google-ai-ultra/gemini-4-neon",
        "retry:",
        "  modelFallback: true",
        "  fallbackChains:",
        "    default:",
        "      - magpie/claude-sonnet-4",
      ].join("\n"),
      onPrompt: (idx) => ({
        async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
          if (idx === 1) {
            throw new Error(OAUTH_ERR);
          }
          yield { type: "text.delta", text: "recovered after throw" };
          yield { type: "turn.end", reason: "done" };
        },
      }),
    });

    let blockedOnSyntheticTurnEnd = false;
    h.kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
      const payload = raw as SessionRuntimeEventPayload;
      if (payload.event.type === "turn.end" && payload.event.reason === "error") {
        blockedOnSyntheticTurnEnd = h.models.isModelBlocked("google-ai-ultra", "gemini-4-neon");
      }
    });

    const observedStatuses: string[] = [];
    h.kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
      observedStatuses.push((raw as SessionSummary).status);
    });

    const created = await h.sessions.createSession({
      cwd: h.cwd,
      model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
      modelRole: "default",
    });

    const continuationDone = new Promise<void>((resolve) => {
      const unsub = h.sessions.onAutoContinuation((sid, turn) => {
        if (sid === created.id) {
          unsub();
          void turn.finally(resolve);
        }
      });
    });

    // Must resolve cleanly (not throw) because fallback recovery took over
    await expect(h.sessions.prompt(created.id, { text: "run task" })).resolves.toBeUndefined();
    await continuationDone;

    expect(blockedOnSyntheticTurnEnd).toBe(true);
    expect(observedStatuses).not.toContain("error");
    expect(h.prompts).toHaveLength(2);
    expect(h.sessions.getSession(created.id)?.status).toBe("idle");
    expect(h.notifications.some((n) => n.code === "session.error")).toBe(false);

    // Health warning notification explicitly mentions re-login and never leaks `/login`
    const authNotif = h.notifications.find((n) => n.code === "model.auth-or-region");
    expect(authNotif).toBeDefined();
    expect(authNotif?.message).toContain("mira model provider login google-ai-ultra");
    expect(authNotif?.message).not.toContain("/login");

    await h.sessions.disposeAll();
    h.models.dispose();
  });

  it("strips internal '/login' wording and appends localized relogin guidance when no fallback is available", async () => {
    const OAUTH_ERR =
      "OAuth refresh failed for google-ai-ultra: invalid_grant. Run /login to sign in again.";
    const h = await setupSessionHarness({
      yaml: "language: zh-CN\nretry:\n  modelFallback: false\n",
      onPrompt: () => ({
        async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
          yield { type: "turn.end", reason: "error", error: OAUTH_ERR };
        },
      }),
    });

    const created = await h.sessions.createSession({
      cwd: h.cwd,
      model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
    });
    await h.sessions.prompt(created.id, { text: "hello" });

    const summary = h.sessions.getSession(created.id);
    expect(summary?.status).toBe("error");
    expect(summary?.lastError).not.toContain("/login");
    expect(summary?.lastError).toContain("设置 → 模型");
    expect(summary?.lastError).toContain("mira model provider login google-ai-ultra");

    const errNotif = h.notifications.find((n) => n.code === "session.error");
    expect(errNotif?.message).not.toContain("/login");
    expect(errNotif?.message).toContain("mira model provider login google-ai-ultra");

    await h.sessions.disposeAll();
    h.models.dispose();
  });
});

describe("single-provider fallback chain validation & deduplicated warnings", () => {
  it("detectSingleProviderFallbackWarnings flags role, model, provider, and leadCandidate chains that stay on one provider", () => {
    const warnings = detectSingleProviderFallbackWarnings({
      chains: {
        default: ["google-ai-ultra/gemini-4-flash", "google-ai-ultra/gemini-2.5-pro"],
        heterogeneous: ["google-ai-ultra/gemini-4-flash", "magpie/claude-sonnet-4"],
        "google-ai-ultra/gemini-4-neon": ["google-ai-ultra/gemini-4-flash:high"],
        "google-ai-ultra/*": ["google-ai-ultra/gemini-2.5-pro"],
        "ultra/*": ["magpie/*"],
        unconfiguredRoleTwoSame: ["anth/a", "anth/b"],
        unconfiguredRoleSingle: ["anth/a"],
      },
      rolePrimaryModels: {
        default: "google-ai-ultra/gemini-4-neon",
        heterogeneous: "google-ai-ultra/gemini-4-neon",
      },
      leadCandidates: [
        {
          model: "google-ai-ultra/gemini-4-neon",
          fallbacks: ["google-ai-ultra/gemini-4-flash"],
        },
        {
          model: "google-ai-ultra/gemini-2.5-pro",
          fallbacks: ["magpie/claude-sonnet-4"],
        },
      ],
    });

    expect(warnings.map((w) => ({ scope: w.scope, key: w.key, provider: w.provider }))).toEqual([
      { scope: "role", key: "default", provider: "google-ai-ultra" },
      {
        scope: "model",
        key: "google-ai-ultra/gemini-4-neon",
        provider: "google-ai-ultra",
      },
      { scope: "provider", key: "google-ai-ultra/*", provider: "google-ai-ultra" },
      { scope: "role", key: "unconfiguredRoleTwoSame", provider: "anth" },
      {
        scope: "leadCandidate",
        key: "google-ai-ultra/gemini-4-neon",
        provider: "google-ai-ultra",
      },
    ]);
  });

  it("surfaces fallbackWarning on ModelRoleView & LeadCandidateView and logs console.warn once per chain when no cross-provider candidate resolves", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { configStore } = createConfig(
      [
        "modelRoles:",
        "  team_coder: google-ai-ultra/gemini-4-neon",
        "  team_reviewer: google-ai-ultra/gemini-4-neon",
        "session:",
        "  leadCandidates:",
        "    - model: google-ai-ultra/gemini-4-neon",
        "      fallbacks:",
        "        - google-ai-ultra/gemini-4-flash",
        "    - model: google-ai-ultra/gemini-4-flash",
        "      fallbacks:",
        "        - magpie/claude-sonnet-4",
        "retry:",
        "  fallbackChains:",
        "    team_coder:",
        "      - google-ai-ultra/gemini-4-flash",
        "    team_reviewer:",
        "      - magpie/claude-sonnet-4",
      ].join("\n"),
    );

    const kernel = createKernel();
    const modelsList: readonly ModelInfo[] = [
      { id: "gemini-4-neon", name: "Neon", provider: "google-ai-ultra" },
      { id: "gemini-4-flash", name: "Flash", provider: "google-ai-ultra" },
      { id: "claude-sonnet-4", name: "Sonnet", provider: "magpie" },
    ];
    kernel.services.register("runtime", {
      id: "pi",
      capabilities: () => CAPS,
      supportedApis: () => ["openai-completions"],
      registerModelProvider: () => ({ dispose() {} }),
      async listModels() {
        return modelsList;
      },
      async createSession(): Promise<RuntimeSession> {
        throw new Error("not used");
      },
      async resumeSession(): Promise<RuntimeSession> {
        throw new Error("not used");
      },
    });
    for (const id of ["google-ai-ultra", "magpie"] as const) {
      kernel.contributions.add(
        MODEL_PROVIDER_POINT,
        {
          id,
          label: id,
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:18080/v1",
          source: "plugin",
          apiKey: async () => "test",
          listModels: async () => modelsList.filter((m) => m.provider === id),
        },
        "test",
      );
    }

    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    for (const id of ["google-ai-ultra", "magpie"]) {
      models.setProviderEnabled(id, true);
      await models.refreshProvider(id);
    }

    const roles = await models.listModelRoles();
    const coderRole = roles.find((r) => r.name === "team_coder");
    const reviewerRole = roles.find((r) => r.name === "team_reviewer");
    expect(coderRole?.fallbackWarning).toContain("google-ai-ultra");
    expect(reviewerRole?.fallbackWarning).toBeUndefined();

    const leadView = await models.getLeadCandidates();
    expect(leadView.candidates[0]?.fallbackWarning).toContain("google-ai-ultra");
    expect(leadView.candidates[1]?.fallbackWarning).toBeUndefined();

    // Resolving same-provider fallback chain warns exactly once even across repeated calls
    await models.resolveRoleFallbackCandidates("team_coder");
    await models.resolveRoleFallbackCandidates("team_coder");
    await models.resolveModelFallbackCandidates(
      { provider: "google-ai-ultra", id: "gemini-4-neon" },
      "team_coder",
    );
    // Heterogeneous role does NOT warn
    await models.resolveRoleFallbackCandidates("team_reviewer");
    // Lead candidate same-provider chain warns once
    await models.resolveLeadFallbackCandidates("google-ai-ultra/gemini-4-neon");
    await models.resolveLeadFallbackCandidates("google-ai-ultra/gemini-4-neon");

    const emittedMessages = warnSpy.mock.calls.map((args) => String(args[0]));
    expect(emittedMessages.filter((m) => m.includes("team_coder"))).toHaveLength(1);
    expect(emittedMessages.filter((m) => m.includes("team_reviewer"))).toHaveLength(0);
    expect(emittedMessages.filter((m) => m.includes("google-ai-ultra/gemini-4-neon"))).toHaveLength(
      1,
    );

    models.dispose();
  });
});
