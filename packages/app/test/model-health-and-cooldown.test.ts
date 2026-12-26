import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { MODEL_PROVIDER_POINT, createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  UserInput,
} from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import { type ModelProvider, type ModelUsageReport } from "@mira/model-api";
import {
  classifyModelError,
  inferFailureScope,
  parseDurationStringMs,
  parseErrorResetAt,
  quotaExhaustedUntil,
} from "../src/rate-limit-retry.ts";
import {
  MODEL_HEALTH_KV_KEY,
  ModelHealthRegistry,
} from "../src/model-health.ts";
import { ModelService } from "../src/model-service.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { registerModelRpcCommands } from "../src/rpc/model-rpc.ts";
import { SessionService } from "../src/session-service.ts";

function createMemoryKvStore(): Store {
  const map = new Map<string, unknown>();
  return {
    kv: {
      async get<T>(key: string) {
        return map.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        map.set(key, value);
      },
      async delete(key: string) {
        return map.delete(key);
      },
      async list(prefix?: string) {
        return [...map.keys()].filter((k) => !prefix || k.startsWith(prefix));
      },
    },
  } as unknown as Store;
}

const ISSUE_719_QUOTA_ERROR =
  '429: {"code":"insufficient_quota","message":"Individual quota reached. Resets in 30s"}';

function createQuotaFallbackHarness(opts: {
  readonly failUltra: () => boolean;
  readonly getUsage?: () => ModelUsageReport | null;
}) {
  const kernel = createKernel();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-quota-"));
  const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
  configStore.update((cur) => ({
    ...cur,
    retry: {
      modelFallback: true,
      fallbackOn: "any",
      fallbackRevertPolicy: "cooldown-expiry",
      fallbackChains: { "ultra/*": ["magpie/*"] },
    },
  }));
  const modelsUsed: ModelRef[] = [];
  const runtime: AgentRuntime = {
    id: "mock-719",
    capabilities: () => ({ modelSwitching: true }) as unknown as RuntimeCapabilities,
    async createSession(sessionOpts) {
      let currentModel = sessionOpts.model ?? { provider: "ultra", id: "gemini-2.5-pro" };
      return {
        ref: { runtimeId: "mock-719", sessionId: `s-${Date.now()}` },
        prompt: async function* (): AsyncIterable<RuntimeEvent> {
          modelsUsed.push({ ...currentModel });
          if (currentModel.provider === "ultra" && opts.failUltra()) {
            yield { type: "turn.end", reason: "error", error: ISSUE_719_QUOTA_ERROR };
            return;
          }
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        abort: async () => undefined,
        setModel: async (m) => {
          currentModel = m;
        },
        respond: async () => undefined,
        dispose: async () => undefined,
      } satisfies RuntimeSession;
    },
    async resumeSession() {
      throw new Error("not used");
    },
    async listModels() {
      return [
        { id: "gemini-2.5-pro", provider: "ultra", name: "Gemini 2.5 Pro" },
        { id: "gemini-2.5-pro", provider: "magpie", name: "Magpie Gemini 2.5 Pro" },
      ];
    },
    supportedApis: () => ["openai-completions"],
  };
  kernel.services.register("runtime", runtime);
  if (opts.getUsage) {
    const getUsage = opts.getUsage;
    kernel.contributions.add(
      MODEL_PROVIDER_POINT,
      {
        id: "ultra",
        label: "Ultra",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: async () => "test-key",
        models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "ultra" }],
        getUsage: async () => getUsage(),
      } satisfies ModelProvider,
      "test-quota-usage",
    );
  }
  const models = new ModelService(kernel, { configStore });
  const sessions = new SessionService(kernel);
  return {
    models,
    sessions,
    modelsUsed,
    cleanup: () => {
      models.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function nextAutoContinuation(sessions: SessionService, sessionId: string): Promise<void> {
  // Project lib is below es2024, so Promise.withResolvers is unavailable
  return new Promise<void>((resolve) => {
    const unsub = sessions.onAutoContinuation((sid, turn) => {
      if (sid === sessionId) {
        unsub();
        void turn.finally(resolve);
      }
    });
  });
}

describe("error classification, reset parsing, and scope inference", () => {
  it("upgrades 429/rate-limit with long reset (>5m) to quota-exhausted with exact resetAfterMs", () => {
    const now = Date.UTC(2026, 11, 12, 10, 0, 0);
    const classified = classifyModelError(
      "429 Too Many Requests: quota resets in 4h 30m",
      now,
    );
    expect(classified).toEqual({
      kind: "quota-exhausted",
      resetAfterMs: (4 * 60 + 30) * 60_000,
    });
    expect(quotaExhaustedUntil("429 Too Many Requests: resets in 4h 30m", now)).toBe(
      now + (4 * 60 + 30) * 60_000,
    );
  });

  it("parses ISO timestamps, HTTP-date, and UTC time-of-day reset hints", () => {
    const now = Date.UTC(2026, 11, 12, 10, 0, 0);
    expect(
      parseErrorResetAt("Quota exhausted. Available at 2026-12-12T18:00:00Z", now),
    ).toBe(Date.UTC(2026, 11, 12, 18, 0, 0));
    expect(
      parseErrorResetAt("Retry-After: Sat, 12 Dec 2026 16:30:00 GMT", now),
    ).toBe(Date.UTC(2026, 11, 12, 16, 30, 0));
    expect(parseErrorResetAt("Limit resets at 6:30 PM UTC", now)).toBe(
      Date.UTC(2026, 11, 12, 18, 30, 0),
    );
    // Past time-of-day rolls to next UTC day
    expect(parseErrorResetAt("Limit resets at 08:00 UTC", now)).toBe(
      Date.UTC(2026, 11, 13, 8, 0, 0),
    );
  });

  it("classifies auth and region restrictions as auth-or-region and scopes to provider", () => {
    expect(
      classifyModelError("403 User location is not supported for the API use."),
    ).toEqual({ kind: "auth-or-region" });
    expect(classifyModelError("401 invalid_api_key")).toEqual({
      kind: "auth-or-region",
    });
    expect(inferFailureScope("403 region not supported", "auth-or-region", "m")).toBe(
      "provider",
    );
  });

  it("infers model scope for per-model/5h exhaustion and provider scope for account/monthly exhaustion", () => {
    expect(
      inferFailureScope(
        "RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Quota will reset in 3h.",
        "quota-exhausted",
        "m",
      ),
    ).toBe("model");
    expect(
      inferFailureScope(
        "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
        "quota-exhausted",
        "m",
      ),
    ).toBe("provider");
    expect(
      inferFailureScope(
        '429: {"message":"Devin: usage limit reached: Your weekly usage quota has been exhausted."}',
        "quota-exhausted",
        "group/gemini-4-carbon",
      ),
    ).toBe("model");
    expect(parseDurationStringMs("2h30m")).toBe(150 * 60_000);
    expect(parseDurationStringMs("invalid")).toBeUndefined();
  });
});

describe("ModelHealthRegistry state machine", () => {
  it("isolates model-scoped cooldowns from sibling models while provider-scoped blocks all", () => {
    const reg = new ModelHealthRegistry();
    const now = 1_000_000;
    reg.recordFailure({
      provider: "google-ultra",
      modelId: "gemini-2.5-pro",
      scope: "model",
      kind: "quota-exhausted",
      reason: "model capacity exhausted",
      until: now + 3_600_000,
      now,
    });
    expect(reg.isBlocked("google-ultra", "gemini-2.5-pro", now)).toBe(true);
    expect(reg.isBlocked("google-ultra", "claude-sonnet-4", now)).toBe(false);

    reg.recordFailure({
      provider: "google-ultra",
      scope: "provider",
      kind: "auth-or-region",
      reason: "region blocked",
      until: now + 3_600_000,
      now,
    });
    expect(reg.isBlocked("google-ultra", "claude-sonnet-4", now)).toBe(true);
  });

  it("trips global cooldown on repeated transient/rate-limit failures only after threshold", () => {
    const reg = new ModelHealthRegistry();
    const t0 = 1_000_000;
    expect(
      reg.recordFailure({
        provider: "acme",
        modelId: "m1",
        scope: "model",
        kind: "rate-limit",
        reason: "429",
        now: t0,
      }).entry,
    ).toBeUndefined();
    expect(
      reg.recordFailure({
        provider: "acme",
        modelId: "m1",
        scope: "model",
        kind: "rate-limit",
        reason: "429",
        now: t0 + 10_000,
      }).entry,
    ).toBeUndefined();
    const third = reg.recordFailure({
      provider: "acme",
      modelId: "m1",
      scope: "model",
      kind: "rate-limit",
      reason: "429",
      now: t0 + 20_000,
    });
    expect(third.enteredCooldown).toBe(true);
    expect(third.entry?.state).toBe("cooling");
    expect(reg.isBlocked("acme", "m1", t0 + 25_000)).toBe(true);
  });

  it("transitions to half-open at expiry, allows one probe, and clears on success", () => {
    const reg = new ModelHealthRegistry();
    const t0 = 1_000_000;
    reg.recordFailure({
      provider: "ultra",
      modelId: "pro",
      scope: "model",
      kind: "quota-exhausted",
      reason: "5h limit",
      until: t0 + 60_000,
      now: t0,
    });
    const tAfter = t0 + 61_000;
    expect(reg.inspect("ultra", "pro", tAfter)?.state).toBe("half-open");
    // Before probe is acquired, target is selectable for one probe.
    expect(reg.isBlocked("ultra", "pro", tAfter)).toBe(false);
    expect(reg.acquireProbeIfHalfOpen("ultra", "pro", tAfter)).toBe(true);
    // While probe is in flight, concurrent callers see it as blocked.
    expect(reg.isBlocked("ultra", "pro", tAfter)).toBe(true);
    expect(reg.acquireProbeIfHalfOpen("ultra", "pro", tAfter)).toBe(false);
    // Probe succeeds -> auto-cleared.
    expect(reg.recordSuccess("ultra", "pro", tAfter + 500)).toBe(true);
    expect(reg.inspect("ultra", "pro", tAfter + 500)).toBeUndefined();
  });

  it("reconciles with usage telemetry and persists across store reloads", async () => {
    const store = createMemoryKvStore();
    const reg = new ModelHealthRegistry({ store });
    const now = 2_000_000;
    reg.recordFailure({
      provider: "ultra",
      scope: "provider",
      kind: "quota-exhausted",
      reason: "quota reached",
      until: now + 3_600_000,
      resetSource: "heuristic",
      now,
    });
    reg.pause({ target: "backup/slow", durationMs: 7_200_000, reason: "save credits", now });

    // Refine until from usage report when exhausted window provides exact resetsAt
    const exactReset = now + 10_800_000;
    expect(
      reg.reconcileUsage(
        "ultra",
        {
          provider: "ultra",
          windows: [{ id: "5h", usedPercent: 100, resetsAt: exactReset }],
          fetchedAt: now,
        },
        now,
      ),
    ).toBe(true);
    expect(reg.inspect("ultra", undefined, now)?.until).toBe(exactReset);

    // Hydrate a fresh registry from the same store
    const saved = await store.kv.get(MODEL_HEALTH_KV_KEY);
    expect(Array.isArray(saved)).toBe(true);
    const reloaded = new ModelHealthRegistry({ store });
    await reloaded.loadFromStore(now + 1_000);
    expect(reloaded.inspect("ultra", undefined, now + 1_000)?.until).toBe(exactReset);
    expect(reloaded.inspect("backup", "slow", now + 1_000)?.state).toBe("paused");

    // Usage telemetry shows quota recovered -> auto-clears quota-exhausted
    expect(
      reloaded.reconcileUsage(
        "ultra",
        {
          provider: "ultra",
          windows: [{ id: "5h", usedPercent: 15, remainingPercent: 85 }],
          fetchedAt: now + 2_000,
        },
        now + 2_000,
      ),
    ).toBe(true);
    expect(reloaded.inspect("ultra", undefined, now + 2_000)).toBeUndefined();
    // Manual pause remains untouched
    expect(reloaded.inspect("backup", "slow", now + 2_000)?.state).toBe("paused");
  });

  it("does not let a sibling gateway route's healthy usage clear another route's quota", () => {
    const reg = new ModelHealthRegistry();
    const now = 3_000_000;
    reg.recordFailure({
      provider: "magpie",
      modelId: "group/gemini-4-carbon",
      scope: "model",
      kind: "quota-exhausted",
      reason: "insufficient_quota",
      until: now + 3_600_000,
      resetSource: "error",
      now,
    });
    const healthy = {
      provider: "magpie",
      windows: [{ id: "5h", usedPercent: 15, remainingPercent: 85 }],
      fetchedAt: now,
    };
    expect(reg.reconcileUsage("magpie", healthy, now, "group/team-coder-high")).toBe(false);
    expect(reg.inspect("magpie", "group/gemini-4-carbon", now)?.kind).toBe("quota-exhausted");
    // The route's own report does prove recovery.
    expect(reg.reconcileUsage("magpie", healthy, now, "group/gemini-4-carbon")).toBe(true);
    expect(reg.inspect("magpie", "group/gemini-4-carbon", now)).toBeUndefined();
  });
});

describe("RPC commands & SessionService integration", () => {
  it("supports model.health.pause, model.health.list, and model.health.clear commands", async () => {
    const kernel = createKernel();
    const store = createMemoryKvStore();
    kernel.services.register("store", store);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-health-"));
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    const models = new ModelService(kernel, { configStore });
    const commands = new CoreCommandRegistry(kernel);
    registerModelRpcCommands({
      kernel,
      commands,
      models,
      sessions: {} as never,
    } as never);

    const paused = (await commands.get("model.health.pause")!.handler({
      target: "google-ultra/gemini-2.5-pro",
      duration: "2h",
      reason: "test pause",
    })) as { entry: { key: string; state: string }; entries: unknown[] };
    expect(paused.entry.key).toBe("google-ultra/gemini-2.5-pro");
    expect(paused.entry.state).toBe("paused");

    const listed = (await commands.get("model.health.list")!.handler({})) as {
      entries: Array<{ key: string }>;
    };
    expect(listed.entries.map((e) => e.key)).toEqual(["google-ultra/gemini-2.5-pro"]);

    const cleared = (await commands.get("model.health.clear")!.handler({
      target: "google-ultra",
    })) as { cleared: number; entries: unknown[] };
    expect(cleared.cleared).toBe(1);
    expect(cleared.entries).toEqual([]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows manually selected cooled model to run and auto-clears cooldown on success", async () => {
    const kernel = createKernel();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-health-"));
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    const modelsUsed: ModelRef[] = [];
    const runtime: AgentRuntime = {
      id: "mock-health",
      capabilities: () =>
        ({
          subagents: false,
          sessionResume: false,
          thinkingStream: false,
          approvalCallback: false,
          mcp: false,
          modelSwitching: true,
          costTracking: false,
          turnContext: false,
        }) as unknown as RuntimeCapabilities,
      async createSession(opts) {
        let currentModel = opts.model ?? { provider: "ultra", id: "pro" };
        const session: RuntimeSession = {
          ref: { runtimeId: "mock-health", sessionId: `s-${Date.now()}` },
          prompt: async function* (_input: UserInput): AsyncIterable<RuntimeEvent> {
            modelsUsed.push(currentModel);
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
          abort: async () => undefined,
          setModel: async (m) => {
            currentModel = m;
          },
          respond: async () => undefined,
          dispose: async () => undefined,
        };
        return session;
      },
      async resumeSession() {
        throw new Error("not used");
      },
      async listModels() {
        return [
          { id: "pro", provider: "ultra", name: "Ultra Pro" },
          { id: "backup", provider: "magpie", name: "Magpie Backup" },
        ];
      },
      supportedApis: () => ["openai-completions"],
    };
    kernel.services.register("runtime", runtime);
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);

    // Put ultra/pro into quota cooldown
    models.recordModelFailure({
      provider: "ultra",
      modelId: "pro",
      scope: "model",
      kind: "quota-exhausted",
      reason: "5h limit",
      until: Date.now() + 3_600_000,
    });
    expect(models.isModelBlocked("ultra", "pro")).toBe(true);

    // User manually selects ultra/pro and sends a prompt -> allowed, succeeds, auto-clears cooldown!
    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "ultra", id: "pro" },
    });
    await sessions.prompt(created.id, { text: "hi" });
    expect(modelsUsed).toEqual([{ provider: "ultra", id: "pro" }]);
    expect(models.isModelBlocked("ultra", "pro")).toBe(false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("supports provider wildcard fallback chains (provider/* -> target/*) and auto-reverts when cooldown expires", async () => {
    const kernel = createKernel();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-retry-"));
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      retry: {
        modelFallback: true,
        fallbackOn: "any",
        fallbackRevertPolicy: "cooldown-expiry",
        fallbackChains: {
          "ultra/*": ["magpie/*"],
        },
      },
    }));

    const modelsUsed: ModelRef[] = [];
    let failUltra = true;
    const runtime: AgentRuntime = {
      id: "mock-528",
      capabilities: () =>
        ({
          subagents: false,
          sessionResume: false,
          thinkingStream: false,
          approvalCallback: false,
          mcp: false,
          modelSwitching: true,
          costTracking: false,
          turnContext: false,
        }) as unknown as RuntimeCapabilities,
      async createSession(opts) {
        let currentModel = opts.model ?? { provider: "ultra", id: "gemini-2.5-pro" };
        const session: RuntimeSession = {
          ref: { runtimeId: "mock-528", sessionId: `s-${Date.now()}` },
          prompt: async function* (): AsyncIterable<RuntimeEvent> {
            modelsUsed.push({ ...currentModel });
            if (currentModel.provider === "ultra" && failUltra) {
              yield {
                type: "turn.end",
                reason: "error",
                error: "429 RESOURCE_EXHAUSTED: Quota resets in 2h",
              };
              return;
            }
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
          abort: async () => undefined,
          setModel: async (m) => {
            currentModel = m;
          },
          respond: async () => undefined,
          dispose: async () => undefined,
        };
        return session;
      },
      async resumeSession() {
        throw new Error("not used");
      },
      async listModels() {
        return [
          { id: "gemini-2.5-pro", provider: "ultra", name: "Gemini 2.5 Pro" },
          { id: "gemini-2.5-pro", provider: "magpie", name: "Magpie Gemini 2.5 Pro" },
        ];
      },
      supportedApis: () => ["openai-completions"],
    };
    kernel.services.register("runtime", runtime);
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);

    // Explicitly select ultra/gemini-2.5-pro -> provider/* wildcard rule still applies!
    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "ultra", id: "gemini-2.5-pro" },
    });
    const fallbackSettled = new Promise<void>((resolve) => {
      const unsub = sessions.onAutoContinuation((sid, turn) => {
        if (sid === created.id) {
          unsub();
          void turn.finally(resolve);
        }
      });
    });
    await sessions.prompt(created.id, { text: "turn 1" });
    await fallbackSettled;

    // Failed on ultra/gemini-2.5-pro, switched via `ultra/*: ["magpie/*"]` to magpie/gemini-2.5-pro
    expect(modelsUsed).toEqual([
      { provider: "ultra", id: "gemini-2.5-pro" },
      { provider: "magpie", id: "gemini-2.5-pro" },
    ]);
    expect(models.isModelBlocked("ultra", "gemini-2.5-pro")).toBe(true);

    // Clear cooldown (simulating cooldown expiry / usage reset) -> next turn auto-reverts to ultra!
    failUltra = false;
    models.clearModelHealth("ultra");
    await sessions.prompt(created.id, { text: "turn 2" });
    expect(modelsUsed[2]).toEqual({ provider: "ultra", id: "gemini-2.5-pro" });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stays on the fallback when the primary's short guard lapses but quota never cleared", async () => {
    const kernel = createKernel();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-retry-hold-"));
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      retry: {
        modelFallback: true,
        fallbackOn: "any",
        fallbackRevertPolicy: "cooldown-expiry",
        fallbackChains: { "ultra/*": ["magpie/*"] },
      },
    }));
    const modelsUsed: ModelRef[] = [];
    const runtime: AgentRuntime = {
      id: "mock-hold",
      capabilities: () =>
        ({ modelSwitching: true }) as unknown as RuntimeCapabilities,
      async createSession(opts) {
        let currentModel = opts.model ?? { provider: "ultra", id: "gemini-2.5-pro" };
        return {
          ref: { runtimeId: "mock-hold", sessionId: `s-${Date.now()}` },
          prompt: async function* (): AsyncIterable<RuntimeEvent> {
            modelsUsed.push({ ...currentModel });
            if (currentModel.provider === "ultra") {
              // Short cooldown from the gateway (1 minute), not the actual quota recovery time
              yield { type: "turn.end", reason: "error", error: "429 RESOURCE_EXHAUSTED: spending cap reached. Resets in 30s" };
              return;
            }
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
          abort: async () => undefined,
          setModel: async (m) => {
            currentModel = m;
          },
          respond: async () => undefined,
          dispose: async () => undefined,
        } satisfies RuntimeSession;
      },
      async resumeSession() {
        throw new Error("not used");
      },
      async listModels() {
        return [
          { id: "gemini-2.5-pro", provider: "ultra", name: "Gemini 2.5 Pro" },
          { id: "gemini-2.5-pro", provider: "magpie", name: "Magpie Gemini 2.5 Pro" },
        ];
      },
      supportedApis: () => ["openai-completions"],
    };
    kernel.services.register("runtime", runtime);
    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "ultra", id: "gemini-2.5-pro" },
    });
    // Project lib is below es2024, so Promise.withResolvers is unavailable
    const settled = new Promise<void>((resolve) => {
      const unsub = sessions.onAutoContinuation((sid, turn) => {
        if (sid === created.id) {
          unsub();
          void turn.finally(resolve);
        }
      });
    });
    await sessions.prompt(created.id, { text: "turn 1" });
    await settled;

    // Cooldown expires and the entry enters half-open, but it remains (quota recovery not yet confirmed)
    const entry = models.inspectModelHealth("ultra", "gemini-2.5-pro");
    expect(entry).toBeDefined();
    const later = (entry!.until ?? Date.now()) + 1;
    const realNow = Date.now;
    Date.now = () => later;
    try {
      await sessions.prompt(created.id, { text: "turn 2" });
    } finally {
      Date.now = realNow;
    }
    expect(modelsUsed.map((m) => m.provider)).toEqual(["ultra", "magpie", "magpie"]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reverts to the primary once usage telemetry confirms its quota recovered", async () => {
    let ultraFails = true;
    let usage: ModelUsageReport | null = null;
    const h = createQuotaFallbackHarness({
      failUltra: () => ultraFails,
      getUsage: () => usage,
    });
    const created = await h.sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "ultra", id: "gemini-2.5-pro" },
    });
    const firstFallback = nextAutoContinuation(h.sessions, created.id);
    await h.sessions.prompt(created.id, { text: "turn 1" });
    await firstFallback;
    expect(h.modelsUsed.map((m) => m.provider)).toEqual(["ultra", "magpie"]);
    expect(h.models.inspectModelHealth("ultra", "gemini-2.5-pro")?.kind).toBe("quota-exhausted");

    // Past both the short reset hint and the session's minimum hold (10 minutes).
    const later = Date.now() + 11 * 60_000;
    ultraFails = false;
    usage = {
      provider: "ultra",
      fetchedAt: later,
      windows: [{ id: "5h", usedPercent: 10, remainingPercent: 90 }],
    };
    const realNow = Date.now;
    Date.now = () => later;
    try {
      await h.sessions.prompt(created.id, { text: "turn 2" });
    } finally {
      Date.now = realNow;
    }
    expect(h.modelsUsed.map((m) => m.provider)).toEqual(["ultra", "magpie", "ultra"]);
    expect(h.sessions.getSession(created.id)?.model).toEqual({
      provider: "ultra",
      id: "gemini-2.5-pro",
    });
    expect(h.models.inspectModelHealth("ultra", "gemini-2.5-pro")).toBeUndefined();
    h.cleanup();
  });

  it("stays on the backup when usage telemetry still reports the primary quota exhausted", async () => {
    let usage: ModelUsageReport | null = null;
    const h = createQuotaFallbackHarness({
      failUltra: () => true,
      getUsage: () => usage,
    });
    const created = await h.sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "ultra", id: "gemini-2.5-pro" },
    });
    const firstFallback = nextAutoContinuation(h.sessions, created.id);
    await h.sessions.prompt(created.id, { text: "turn 1" });
    await firstFallback;
    expect(h.modelsUsed.map((m) => m.provider)).toEqual(["ultra", "magpie"]);

    const later = Date.now() + 11 * 60_000;
    const resetsAt = later + 3 * 3_600_000;
    usage = {
      provider: "ultra",
      fetchedAt: later,
      windows: [
        { id: "5h", usedPercent: 100, remainingPercent: 0, status: "exhausted", resetsAt },
      ],
    };
    const realNow = Date.now;
    Date.now = () => later;
    try {
      await h.sessions.prompt(created.id, { text: "turn 2" });
    } finally {
      Date.now = realNow;
    }
    // No probe or switch back to the primary: it stays on the working backup and re-cools to
    // the real usage reset.
    expect(h.modelsUsed.map((m) => m.provider)).toEqual(["ultra", "magpie", "magpie"]);
    const entry = h.models.inspectModelHealth("ultra", "gemini-2.5-pro");
    expect(entry?.until).toBe(resetsAt);
    expect(entry?.state).toBe("cooling");
    h.cleanup();
  });

  it("allows a single half-open probe without usage telemetry and re-cools on failure", async () => {
    const h = createQuotaFallbackHarness({ failUltra: () => true });
    const created = await h.sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "ultra", id: "gemini-2.5-pro" },
    });
    const firstFallback = nextAutoContinuation(h.sessions, created.id);
    await h.sessions.prompt(created.id, { text: "turn 1" });
    await firstFallback;
    expect(h.modelsUsed.map((m) => m.provider)).toEqual(["ultra", "magpie"]);

    const later = Date.now() + 11 * 60_000;
    const realNow = Date.now;
    Date.now = () => later;
    try {
      const secondFallback = nextAutoContinuation(h.sessions, created.id);
      await h.sessions.prompt(created.id, { text: "turn 2" });
      await secondFallback;
      // Probe failed on the primary: the existing half-open failure path re-cools and falls back.
      expect(h.modelsUsed.map((m) => m.provider)).toEqual([
        "ultra",
        "magpie",
        "ultra",
        "magpie",
      ]);
      const entry = h.models.inspectModelHealth("ultra", "gemini-2.5-pro");
      expect(entry?.kind).toBe("quota-exhausted");
      expect(entry?.until).toBeGreaterThan(later);
      expect(entry?.consecutiveFailures).toBe(2);
      // Still cooling / holding: the next turn stays on the backup without probing again.
      await h.sessions.prompt(created.id, { text: "turn 3" });
      expect(h.modelsUsed.map((m) => m.provider)).toEqual([
        "ultra",
        "magpie",
        "ultra",
        "magpie",
        "magpie",
      ]);
    } finally {
      Date.now = realNow;
    }
    h.cleanup();
  });

  it("respects retry.fallbackOn='usage-limit' by skipping fallback on non-quota errors", async () => {
    const kernel = createKernel();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-retry-"));
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      retry: {
        modelFallback: true,
        fallbackOn: "usage-limit",
        fallbackChains: {
          "ultra/*": ["magpie/backup"],
        },
      },
    }));

    const modelsUsed: ModelRef[] = [];
    const runtime: AgentRuntime = {
      id: "mock-528b",
      capabilities: () =>
        ({
          subagents: false,
          sessionResume: false,
          thinkingStream: false,
          approvalCallback: false,
          mcp: false,
          modelSwitching: true,
          costTracking: false,
          turnContext: false,
        }) as unknown as RuntimeCapabilities,
      async createSession(opts) {
        let currentModel = opts.model ?? { provider: "ultra", id: "pro" };
        const session: RuntimeSession = {
          ref: { runtimeId: "mock-528b", sessionId: `s-${Date.now()}` },
          prompt: async function* (): AsyncIterable<RuntimeEvent> {
            modelsUsed.push({ ...currentModel });
            yield {
              type: "turn.end",
              reason: "error",
              error: "403 User location is not supported",
            };
          },
          abort: async () => undefined,
          setModel: async (m) => {
            currentModel = m;
          },
          respond: async () => undefined,
          dispose: async () => undefined,
        };
        return session;
      },
      async resumeSession() {
        throw new Error("not used");
      },
      async listModels() {
        return [
          { id: "pro", provider: "ultra", name: "Ultra Pro" },
          { id: "backup", provider: "magpie", name: "Magpie Backup" },
        ];
      },
      supportedApis: () => ["openai-completions"],
    };
    kernel.services.register("runtime", runtime);
    new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);

    const created = await sessions.createSession({
      cwd: process.cwd(),
      model: { provider: "ultra", id: "pro" },
    });
    await sessions.prompt(created.id, { text: "turn 1" });
    // Auth/region error is not a usage-limit -> fallbackOn='usage-limit' does NOT switch to magpie/backup
    expect(modelsUsed).toEqual([{ provider: "ultra", id: "pro" }]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("prefers immediate fallback for group/* transient errors and exponentially escalates fallback hold on repeated revert failures", async () => {
    const kernel = createKernel();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-retry-"));
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      retry: {
        modelFallback: true,
        fallbackOn: "any",
        fallbackRevertPolicy: "cooldown-expiry",
        fallbackChains: {
          "magpie/group/claude-opus-5-5": ["magpie/group/deepseek-v4.1-flash-trusted"],
        },
      },
    }));

    const modelsUsed: string[] = [];
    let failPrimary = true;
    const runtime: AgentRuntime = {
      id: "mock-864",
      capabilities: () => ({ modelSwitching: true }) as unknown as RuntimeCapabilities,
      async createSession(opts) {
        let currentModel = opts.model ?? { provider: "magpie", id: "group/claude-opus-5-5" };
        return {
          ref: { runtimeId: "mock-864", sessionId: `s-864-${Date.now()}` },
          prompt: async function* (): AsyncIterable<RuntimeEvent> {
            modelsUsed.push(currentModel.id);
            if (currentModel.id === "group/claude-opus-5-5" && failPrimary) {
              yield {
                type: "turn.end",
                reason: "error",
                error: "503 Service Unavailable",
              };
              return;
            }
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
          abort: async () => undefined,
          setModel: async (m) => {
            currentModel = m;
          },
          respond: async () => undefined,
          dispose: async () => undefined,
        } satisfies RuntimeSession;
      },
      async resumeSession() {
        throw new Error("not used");
      },
      async listModels() {
        return [
          { id: "group/claude-opus-5-5", provider: "magpie", name: "Opus Group" },
          { id: "group/deepseek-v4.1-flash-trusted", provider: "magpie", name: "DeepSeek Trusted" },
        ];
      },
      supportedApis: () => ["openai-completions"],
    };
    kernel.services.register("runtime", runtime);
    new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);

    const realNow = Date.now;
    let fakeNow = Date.UTC(2026, 11, 18, 12, 0, 0);
    Date.now = () => fakeNow;
    try {
      const created = await sessions.createSession({
        cwd: tmpDir,
        model: { provider: "magpie", id: "group/claude-opus-5-5" },
      });

      // Turn 1: group/* 503 immediately switches to fallback (no local retry backoff)
      const cont1 = nextAutoContinuation(sessions, created.id);
      await sessions.prompt(created.id, { text: "turn 1" });
      await cont1;
      expect(modelsUsed).toEqual([
        "group/claude-opus-5-5",
        "group/deepseek-v4.1-flash-trusted",
      ]);

      // Advance 11 minutes (> initial 10m FALLBACK_MIN_HOLD_MS): reverts to primary, fails again, switches back with escalated 20m hold
      fakeNow += 11 * 60_000;
      const cont2 = nextAutoContinuation(sessions, created.id);
      await sessions.prompt(created.id, { text: "turn 2" });
      await cont2;
      expect(modelsUsed).toEqual([
        "group/claude-opus-5-5",
        "group/deepseek-v4.1-flash-trusted",
        "group/claude-opus-5-5",
        "group/deepseek-v4.1-flash-trusted",
      ]);

      // Advance another 11 minutes (< escalated 20m hold): MUST stay on backup without probing primary
      fakeNow += 11 * 60_000;
      await sessions.prompt(created.id, { text: "turn 3" });
      expect(modelsUsed).toEqual([
        "group/claude-opus-5-5",
        "group/deepseek-v4.1-flash-trusted",
        "group/claude-opus-5-5",
        "group/deepseek-v4.1-flash-trusted",
        "group/deepseek-v4.1-flash-trusted",
      ]);

      // Advance 10 more minutes (total 21m > 20m): primary has recovered -> reverts and succeeds
      failPrimary = false;
      fakeNow += 10 * 60_000;
      await sessions.prompt(created.id, { text: "turn 4" });
      expect(modelsUsed[modelsUsed.length - 1]).toBe("group/claude-opus-5-5");
    } finally {
      Date.now = realNow;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
