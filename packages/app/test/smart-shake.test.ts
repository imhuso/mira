import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  OutboundPrivacyFilter,
  PromptCacheOutboundFingerprint,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  SessionShakeOptions,
  SessionShakeResult,
  UserInput,
} from "@mira/runtime-api";
import type { EventAppendInput, EventQuery, Store, StoredEvent } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import {
  compactionNamespaceSchema,
  getConfigKeyMetadata,
  LayeredConfigService,
} from "../src/config/index.ts";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";
import {
  DEFAULT_SMART_SHAKE_MODE,
  MiraConfigStore,
  resolveCompactionConfig,
} from "../src/mira-config.ts";
import { registerConfigRpcCommands } from "../src/rpc/config-rpc.ts";
import { registerSessionRpcCommands } from "../src/rpc/session-rpc.ts";
import { simulateContextShakeReplay } from "../src/session/context-shake-replay.ts";
import { CACHE_FINGERPRINT_KV_PREFIX } from "../src/session/prefix-snapshot.ts";
import {
  classifyPromptCacheState,
  decideSmartShake,
  estimateRemainingRequests,
  sanitizeSmartShakeDecisionRecord,
  SMART_SHAKE_DECISIONS_KV_PREFIX,
} from "../src/session/smart-shake.ts";
import {
  SESSION_EVENT_TOPIC,
  SessionService,
} from "../src/session-service.ts";
import {
  defaultOutputSpillStore,
  OutputSpillStore,
} from "../src/tools/spill-store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-smart-shake-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMemoryStore(): Store & { readonly kvMap: Map<string, unknown> } {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;

  return {
    kvMap,
    kv: {
      async get<T>(key: string): Promise<T | undefined> {
        const val = kvMap.get(key);
        return val === undefined ? undefined : (structuredClone(val) as T);
      },
      async set(key: string, value: unknown): Promise<void> {
        kvMap.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<boolean> {
        return kvMap.delete(key);
      },
      async list(prefix?: string): Promise<readonly string[]> {
        const keys = [...kvMap.keys()];
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      },
      async listEntries<T>(prefix?: string) {
        const out: Array<{ readonly key: string; readonly value: T }> = [];
        for (const [key, value] of kvMap.entries()) {
          if (!prefix || key.startsWith(prefix)) {
            out.push({ key, value: structuredClone(value) as T });
          }
        }
        return out;
      },
    },
    events: {
      async append<TPayload = unknown>(input: EventAppendInput<TPayload>) {
        const row: StoredEvent<TPayload> = {
          seq: ++seq,
          id: input.id ?? `ev-${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: structuredClone(input.payload),
        };
        events.push(row);
        return row;
      },
      async read<TPayload = unknown>(query: EventQuery = {}) {
        let filtered = events.filter((e) => {
          if (query.streamId && e.streamId !== query.streamId) return false;
          if (query.type && e.type !== query.type) return false;
          if (query.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          if (query.beforeSeq !== undefined && e.seq >= query.beforeSeq) return false;
          return true;
        });
        if (query.order === "desc") {
          filtered = [...filtered].reverse();
        }
        if (query.limit !== undefined) {
          filtered = filtered.slice(0, query.limit);
        }
        return filtered as StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number) {
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeq) {
            events.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
    },
    workspaces: {
      async list() {
        return [];
      },
      async upsert() {},
      async remove() {
        return false;
      },
    },
    devices: {
      async list() {
        return [];
      },
      async get() {
        return undefined;
      },
      async getByTokenHash() {
        return undefined;
      },
      async upsert() {},
      async touchLastSeen() {},
      async revoke() {
        return false;
      },
      async remove() {
        return false;
      },
    },
  } as unknown as Store & { readonly kvMap: Map<string, unknown> };
}

interface ShakeCallRecord {
  readonly options: SessionShakeOptions | undefined;
  readonly spillRefs: Array<string | undefined>;
}

class SmartShakeRecordingRuntime implements AgentRuntime {
  readonly id = "pi";
  readonly shakeCalls: ShakeCallRecord[] = [];
  readonly prompts: UserInput[] = [];
  readonly onCacheFingerprintBySession = new Map<
    string,
    (fp: PromptCacheOutboundFingerprint) => void
  >();
  previewFreedTokens = 60_000;
  actualFreedTokens = 60_000;
  spillPayloadText = "SECRET_TOKEN=sk-test-1234567890abcdef\nfull command output";
  nextPromptEvents: () => RuntimeEvent[] = () => [
    {
      type: "usage",
      tokens: {
        inputTokens: 1_000,
        outputTokens: 200,
        cacheReadTokens: 199_000,
        cacheWriteTokens: 0,
      },
    },
    { type: "text.delta", text: "ok" },
    { type: "turn.end", reason: "done" },
  ];
  private seq = 0;

  emitCacheFingerprint(sessionId: string, fp: PromptCacheOutboundFingerprint): void {
    this.onCacheFingerprintBySession.get(sessionId)?.(fp);
  }

  capabilities(): RuntimeCapabilities {
    return {
      subagents: false,
      sessionResume: true,
      thinkingStream: false,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "none",
      steer: false,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["default", "auto"],
      contextShake: true,
    };
  }

  async createSession(opts: SessionOptions): Promise<RuntimeSession> {
    const ref: SessionRef = {
      runtimeId: this.id,
      sessionId: `rt-${++this.seq}`,
      cwd: opts.cwd,
    };
    const coreSessionId =
      typeof opts.metadata?.sessionId === "string"
        ? opts.metadata.sessionId
        : undefined;
    if (opts.onCacheFingerprint) {
      this.onCacheFingerprintBySession.set(ref.sessionId, opts.onCacheFingerprint);
      if (coreSessionId) {
        this.onCacheFingerprintBySession.set(coreSessionId, opts.onCacheFingerprint);
      }
      this.onCacheFingerprintBySession.set("__latest__", opts.onCacheFingerprint);
    }
    return this.buildSession(ref);
  }

  async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
    return this.buildSession(ref);
  }

  private buildSession(ref: SessionRef): RuntimeSession {
    return {
      ref,
      prompt: async function* (this: SmartShakeRecordingRuntime, input: UserInput) {
        this.prompts.push(input);
        for (const ev of this.nextPromptEvents()) {
          yield ev;
        }
      }.bind(this),
      abort: async () => {},
      setModel: async () => {},
      shake: async (options?: SessionShakeOptions): Promise<SessionShakeResult> => {
        const spillRefs: Array<string | undefined> = [];
        if (!options?.preview && typeof options?.spillOriginal === "function") {
          const r = await options.spillOriginal({
            toolName: "bash",
            toolCallId: "call-1",
            text: this.spillPayloadText,
          });
          spillRefs.push(r);
        }
        this.shakeCalls.push({ options, spillRefs });
        const freedTokens = options?.preview
          ? this.previewFreedTokens
          : this.actualFreedTokens;
        return {
          target: options?.target === "images" ? "images" : "all",
          shakenCount: freedTokens > 0 ? 1 : 0,
          freedChars: Math.round(freedTokens * 3.5),
          freedTokens,
          tokensBefore: 200_000,
          tokensAfter: Math.max(0, 200_000 - freedTokens),
        };
      },
      respond: async () => {},
      dispose: async () => {},
    };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    return [];
  }

  supportedApis(): readonly string[] {
    return ["anthropic-messages"];
  }
}

describe("smart-shake pure decision engine", () => {
  it("classifies prompt cache invalidation causes accurately", () => {
    const baseFp: PromptCacheOutboundFingerprint = {
      timestamp: 1_000_000,
      lastCacheTouchAt: 1_000_000,
      provider: "anthropic",
      model: "claude-opus-5-6",
      retention: "short",
      systemHash: "aaaa1111aaaa1111",
      systemLength: 1000,
      toolsHash: "bbbb2222bbbb2222",
      toolsLength: 2000,
      messageCount: 10,
      messagesPrefixHash: "cccc3333cccc3333",
      messagesPrefixLength: 50_000,
      privacyPolicyHash: "off",
      inputTokens: 100,
      cacheReadTokens: 150_000,
      cacheWriteTokens: 10_000,
    };

    expect(classifyPromptCacheState({ now: 1_050_000 })).toEqual({
      state: "invalid",
      reason: "no_cache",
    });

    expect(
      classifyPromptCacheState({
        fingerprint: { ...baseFp, cacheReadTokens: 0, cacheWriteTokens: 0 },
        now: 1_050_000,
      }),
    ).toEqual({ state: "invalid", reason: "no_cache" });

    expect(
      classifyPromptCacheState({
        fingerprint: baseFp,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        now: 1_050_000,
      }),
    ).toEqual({ state: "invalid", reason: "model_changed" });

    expect(
      classifyPromptCacheState({
        fingerprint: baseFp,
        provider: "anthropic",
        model: "claude-opus-5-6",
        pendingPrefixReset: "compaction",
        now: 1_050_000,
      }),
    ).toEqual({ state: "invalid", reason: "prefix_reset" });

    expect(
      classifyPromptCacheState({
        fingerprint: baseFp,
        provider: "anthropic",
        model: "claude-opus-5-6",
        currentPrivacyPolicyHash: "1234abcd5678ef90",
        now: 1_050_000,
      }),
    ).toEqual({ state: "invalid", reason: "privacy_changed" });

    expect(
      classifyPromptCacheState({
        fingerprint: baseFp,
        provider: "anthropic",
        model: "claude-opus-5-6",
        currentPrivacyPolicyHash: "off",
        now: 1_000_000 + 5 * 60_000,
      }).state,
    ).toBe("expired");

    expect(
      classifyPromptCacheState({
        fingerprint: { ...baseFp, retention: "long" },
        provider: "anthropic",
        model: "claude-opus-5-6",
        currentPrivacyPolicyHash: "off",
        now: 1_000_000 + 30 * 60_000,
      }).state,
    ).toBe("valid");

    expect(
      classifyPromptCacheState({
        fingerprint: { ...baseFp, retention: "long" },
        provider: "anthropic",
        model: "claude-opus-5-6",
        currentPrivacyPolicyHash: "off",
        now: 1_000_000 + 60 * 60_000,
      }).state,
    ).toBe("expired");
  });

  it("estimates remaining requests conservatively from recent completed turns", () => {
    expect(estimateRemainingRequests(undefined)).toBe(1);
    expect(estimateRemainingRequests([])).toBe(1);
    expect(estimateRemainingRequests([0, -2])).toBe(1);
    expect(estimateRemainingRequests([8])).toBe(8);
    expect(estimateRemainingRequests([10, 4])).toBe(4);
    expect(estimateRemainingRequests([3, 20, 7, 15, 5])).toBe(7);
    // Uses only the last 5 positive counts.
    expect(estimateRemainingRequests([100, 100, 100, 2, 2, 4, 6, 8])).toBe(4);
  });

  it("enforces threshold, min freed, cooldown, expired/invalid, valid break-even, and missing price rules", () => {
    const opusPrices = { cacheReadPerMTok: 0.2, cacheWritePerMTok: 5.0 };

    // mode = off -> none, shouldRecord = false
    expect(
      decideSmartShake({
        mode: "off",
        contextTokens: 250_000,
        freedTokensEstimate: 80_000,
        cacheState: "expired",
        cacheReason: "expired",
        prices: opusPrices,
        cooldownRemainingTurns: 0,
      }),
    ).toMatchObject({ action: "none", shouldRecord: false, wouldShake: false });

    // <= 100k -> below_threshold
    expect(
      decideSmartShake({
        mode: "enabled",
        contextTokens: 100_000,
        freedTokensEstimate: 40_000,
        cacheState: "expired",
        cacheReason: "expired",
        prices: opusPrices,
        cooldownRemainingTurns: 0,
      }),
    ).toMatchObject({ action: "skip", reason: "below_threshold", wouldShake: false });

    // freed <= 0 -> nothing_to_shake
    expect(
      decideSmartShake({
        mode: "enabled",
        contextTokens: 200_000,
        freedTokensEstimate: 0,
        cacheState: "expired",
        cacheReason: "expired",
        prices: opusPrices,
        cooldownRemainingTurns: 0,
      }),
    ).toMatchObject({ action: "skip", reason: "nothing_to_shake" });

    // freed < max(20k, 15% of 200k = 30k) -> freed_too_small
    expect(
      decideSmartShake({
        mode: "enabled",
        contextTokens: 200_000,
        freedTokensEstimate: 25_000,
        cacheState: "expired",
        cacheReason: "expired",
        prices: opusPrices,
        cooldownRemainingTurns: 0,
      }),
    ).toMatchObject({ action: "skip", reason: "freed_too_small" });

    // cooldown > 0 -> cooldown
    expect(
      decideSmartShake({
        mode: "enabled",
        contextTokens: 200_000,
        freedTokensEstimate: 60_000,
        cacheState: "expired",
        cacheReason: "expired",
        prices: opusPrices,
        cooldownRemainingTurns: 2,
      }),
    ).toMatchObject({ action: "skip", reason: "cooldown" });

    // cache expired & >100k -> shake (enabled) / record (record), cost=0
    expect(
      decideSmartShake({
        mode: "enabled",
        contextTokens: 200_000,
        freedTokensEstimate: 60_000,
        cacheState: "expired",
        cacheReason: "expired",
        prices: opusPrices,
        historyRequestCounts: [5],
        cooldownRemainingTurns: 0,
      }),
    ).toMatchObject({
      action: "shake",
      wouldShake: true,
      reason: "cache_expired",
      estimatedCostUsd: 0,
    });

    expect(
      decideSmartShake({
        mode: "record",
        contextTokens: 200_000,
        freedTokensEstimate: 60_000,
        cacheState: "expired",
        cacheReason: "expired",
        prices: opusPrices,
        historyRequestCounts: [5],
        cooldownRemainingTurns: 0,
      }),
    ).toMatchObject({
      action: "record",
      wouldShake: true,
      reason: "cache_expired",
    });

    // cache valid, missing price -> price_missing
    expect(
      decideSmartShake({
        mode: "enabled",
        contextTokens: 250_000,
        freedTokensEstimate: 100_000,
        cacheState: "valid",
        cacheReason: "valid",
        prices: undefined,
        historyRequestCounts: [100],
        cooldownRemainingTurns: 0,
      }),
    ).toMatchObject({ action: "skip", reason: "price_missing", wouldShake: false });

    // cache valid, Opus 5.6 (25x write/read), 5 remaining requests -> NOT profitable
    // benefit = 5 * 60k * 0.2 / 1e6 = $0.06; cost = 140k * 4.8 / 1e6 = $0.672
    const unprofitable = decideSmartShake({
      mode: "enabled",
      contextTokens: 200_000,
      freedTokensEstimate: 60_000,
      cacheState: "valid",
      cacheReason: "valid",
      prices: opusPrices,
      historyRequestCounts: [5],
      cooldownRemainingTurns: 0,
    });
    expect(unprofitable.action).toBe("skip");
    expect(unprofitable.reason).toBe("not_profitable");
    expect(unprofitable.estimatedBenefitUsd).toBeLessThan(unprofitable.estimatedCostUsd!);

    // cache valid, large freed + many remaining requests -> profitable (> 1.25x cost)
    // benefit = 60 * 120k * 0.2 / 1e6 = $1.44; cost = 80k * 4.8 / 1e6 = $0.384; 1.44 > 0.48
    const profitable = decideSmartShake({
      mode: "enabled",
      contextTokens: 200_000,
      freedTokensEstimate: 120_000,
      cacheState: "valid",
      cacheReason: "valid",
      prices: opusPrices,
      historyRequestCounts: [60, 70, 65],
      cooldownRemainingTurns: 0,
    });
    expect(profitable.action).toBe("shake");
    expect(profitable.wouldShake).toBe(true);
    expect(profitable.reason).toBe("cache_valid_profitable");
    expect(profitable.netUsd).toBeGreaterThan(0);
  });

  it("strips any unexpected raw text or secrets during decision record sanitization", () => {
    const clean = sanitizeSmartShakeDecisionRecord({
      timestamp: 123456,
      mode: "record",
      decision: "would_shake",
      wouldShake: true,
      executed: false,
      reason: "cache_expired",
      cacheState: "expired",
      cacheReason: "expired",
      provider: "anthropic",
      model: "claude-opus-5-6",
      contextTokens: 180_000,
      freedTokensEstimate: 50_000,
      promptText: "SUPER SECRET USER PROMPT",
      apiKey: "sk-live-secret",
    });
    expect(JSON.stringify(clean)).not.toContain("SUPER SECRET");
    expect(JSON.stringify(clean)).not.toContain("sk-live-secret");
    expect(clean.provider).toBe("anthropic");
    expect(clean.decision).toBe("would_shake");
  });
});

describe("SessionService smart-shake integration, spill privacy, replay, and config RPC", () => {
  async function setupCore(options?: {
    smartShakeMode?: "off" | "record" | "enabled";
    models?: readonly ModelInfo[];
    privacyFilter?: OutboundPrivacyFilter;
  }) {
    const tmpDir = makeTempDir();
    const configPath = path.join(tmpDir, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    if (options?.smartShakeMode) {
      configStore.update((cfg) => ({
        ...cfg,
        compaction: {
          ...cfg.compaction,
          smartShake: { mode: options.smartShakeMode },
        },
      }));
    }

    const kernel = createKernel();
    const store = createMemoryStore();
    kernel.services.register("store", store, "test");
    kernel.services.register("mira.config.store", configStore, "test");

    const runtime = new SmartShakeRecordingRuntime();
    kernel.services.register("runtime", runtime, "test");

    const modelList = options?.models ?? [
      {
        id: "claude-opus-5-6",
        name: "Claude Opus 5.6",
        provider: "anthropic",
        contextWindow: 1_000_000,
        cost: {
          input: 2.0,
          output: 10.0,
          cacheRead: 0.2,
          cacheWrite: 5.0,
        },
      },
    ];
    kernel.services.register(
      "models",
      {
        listModels: async () => modelList,
        listProviders: async () => [
          { id: "anthropic", baseUrl: "https://api.anthropic.com" },
        ],
      },
      "test",
    );

    if (options?.privacyFilter) {
      kernel.services.register("privacy", options.privacyFilter, "test");
    }

    const sessions = new SessionService(kernel);
    const commands = new CoreCommandRegistry(kernel);
    const rpcCtx = {
      kernel,
      commands,
      sessions,
      getConfigStore: () => configStore,
      configService: {
        isUnifiedKey: () => false,
        defaultWriteScope: () => "global" as const,
      },
      devices: {
        getRemoteConfig: () => ({ scopes: {} }),
      },
      models: {
        syncProviders: () => {},
      },
    };
    registerConfigRpcCommands(
      rpcCtx as unknown as Parameters<typeof registerConfigRpcCommands>[0],
    );
    registerSessionRpcCommands(
      rpcCtx as unknown as Parameters<typeof registerSessionRpcCommands>[0],
    );

    const runCommand = async (id: string, params: Record<string, unknown>) => {
      const cmd = commands.get(id);
      if (!cmd) throw new Error(`Command not found: ${id}`);
      return await cmd.handler(params);
    };

    return { tmpDir, configStore, kernel, store, runtime, sessions, commands, runCommand };
  }

  async function waitIdle(sessions: SessionService, id: string) {
    for (let i = 0; i < 80; i++) {
      const s = sessions.getSession(id);
      if (s?.status !== "running") return;
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("record mode (default) previews and records would_shake without mutating requests, and cleans up on dispose", async () => {
    const { sessions, runtime, store, runCommand } = await setupCore();
    const created = await sessions.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });

    // Turn 1: establishes observed context of 200k tokens.
    await sessions.prompt(created.id, { text: "turn 1" });
    await waitIdle(sessions, created.id);

    // Seed an expired cache fingerprint (>5m old).
    const expiredFp: PromptCacheOutboundFingerprint = {
      timestamp: Date.now() - 10 * 60_000,
      lastCacheTouchAt: Date.now() - 10 * 60_000,
      provider: "anthropic",
      model: "claude-opus-5-6",
      retention: "short",
      systemHash: "aaaa1111aaaa1111",
      systemLength: 100,
      toolsHash: "bbbb2222bbbb2222",
      toolsLength: 100,
      messageCount: 4,
      messagesPrefixHash: "cccc3333cccc3333",
      messagesPrefixLength: 10_000,
      privacyPolicyHash: "off",
      inputTokens: 1000,
      cacheReadTokens: 199_000,
      cacheWriteTokens: 0,
    };
    const created2 = await sessions.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    await sessions.prompt(created2.id, { text: "seed context 200k" });
    await waitIdle(sessions, created2.id);
    runtime.emitCacheFingerprint("__latest__", expiredFp);

    runtime.shakeCalls.length = 0;
    await sessions.prompt(created2.id, { text: "turn after expiry" });
    await waitIdle(sessions, created2.id);

    // Only preview was called; no actual non-preview shake occurred.
    expect(runtime.shakeCalls).toHaveLength(1);
    expect(runtime.shakeCalls[0]!.options?.preview).toBe(true);

    const res = (await runCommand("session.contextShakeDecisions", {
      sessionId: created2.id,
    })) as {
      total: number;
      records: Array<{ decision: string; reason: string; executed: boolean; mode: string }>;
      byDecision: Record<string, number>;
    };
    expect(res.total).toBe(1);
    expect(res.records[0]).toMatchObject({
      mode: "record",
      decision: "would_shake",
      reason: "cache_expired",
      executed: false,
    });
    expect(res.byDecision.would_shake).toBe(1);
    expect(store.kvMap.has(`${SMART_SHAKE_DECISIONS_KV_PREFIX}${created2.id}`)).toBe(true);

    // Dispose cleans up persisted decisions.
    await sessions.disposeSession(created2.id);
    expect(store.kvMap.has(`${SMART_SHAKE_DECISIONS_KV_PREFIX}${created2.id}`)).toBe(false);
  });

  it("enabled mode shakes once when expired & >100k, respects cooldown next turn, and skips unprofitable/unpriced valid cache", async () => {
    const { sessions, runtime, store } = await setupCore({
      smartShakeMode: "enabled",
    });

    const s1 = await sessions.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    const expiredFp: PromptCacheOutboundFingerprint = {
      timestamp: Date.now() - 10 * 60_000,
      lastCacheTouchAt: Date.now() - 10 * 60_000,
      provider: "anthropic",
      model: "claude-opus-5-6",
      retention: "short",
      systemHash: "aaaa1111aaaa1111",
      systemLength: 100,
      toolsHash: "bbbb2222bbbb2222",
      toolsLength: 100,
      messageCount: 4,
      messagesPrefixHash: "cccc3333cccc3333",
      messagesPrefixLength: 10_000,
      privacyPolicyHash: "off",
      inputTokens: 1000,
      cacheReadTokens: 199_000,
      cacheWriteTokens: 0,
    };
    await store.kv.set(`${CACHE_FINGERPRINT_KV_PREFIX}${s1.id}`, expiredFp);

    // Turn 1 sets observed context = 200k.
    await sessions.prompt(s1.id, { text: "turn 1" });
    await waitIdle(sessions, s1.id);
    runtime.emitCacheFingerprint("__latest__", expiredFp);

    runtime.shakeCalls.length = 0;
    // Turn 2: expired & 200k -> preview + actual shake!
    await sessions.prompt(s1.id, { text: "turn 2" });
    await waitIdle(sessions, s1.id);
    expect(runtime.shakeCalls.map((c) => Boolean(c.options?.preview))).toEqual([
      true,
      false,
    ]);

    // Turn 3: immediately after shake -> cooldown prevents another shake (and skips preview).
    runtime.shakeCalls.length = 0;
    await sessions.prompt(s1.id, { text: "turn 3" });
    await waitIdle(sessions, s1.id);
    expect(runtime.shakeCalls).toHaveLength(0);

    const decisions1 = await sessions.getContextShakeDecisions(s1.id);
    expect(decisions1.records.map((r) => `${r.decision}:${r.reason}`)).toEqual([
      "shaken:cache_expired",
      "skipped:cooldown",
    ]);

    // Valid cache, NOT profitable -> preview only, no shake.
    const s2 = await sessions.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    const freshFp: PromptCacheOutboundFingerprint = {
      ...expiredFp,
      timestamp: Date.now(),
      lastCacheTouchAt: Date.now(),
    };
    await sessions.prompt(s2.id, { text: "seed" });
    await waitIdle(sessions, s2.id);
    runtime.emitCacheFingerprint("__latest__", freshFp);

    runtime.shakeCalls.length = 0;
    await sessions.prompt(s2.id, { text: "valid not profitable" });
    await waitIdle(sessions, s2.id);
    expect(runtime.shakeCalls.map((c) => Boolean(c.options?.preview))).toEqual([
      true,
    ]);
    const d2 = await sessions.getContextShakeDecisions(s2.id);
    expect(d2.records[0]).toMatchObject({
      decision: "skipped",
      reason: "not_profitable",
      executed: false,
    });

    // Missing price on valid cache -> skipped price_missing.
    const { sessions: sNoPrice, runtime: rtNoPrice } =
      await setupCore({
        smartShakeMode: "enabled",
        models: [
          {
            id: "claude-opus-5-6",
            name: "Unpriced Opus",
            provider: "anthropic",
            contextWindow: 1_000_000,
          },
        ],
      });
    const s3 = await sNoPrice.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    await sNoPrice.prompt(s3.id, { text: "seed" });
    await waitIdle(sNoPrice, s3.id);
    rtNoPrice.emitCacheFingerprint("__latest__", freshFp);

    rtNoPrice.shakeCalls.length = 0;
    await sNoPrice.prompt(s3.id, { text: "valid no price" });
    await waitIdle(sNoPrice, s3.id);
    expect(rtNoPrice.shakeCalls.map((c) => Boolean(c.options?.preview))).toEqual([
      true,
    ]);
    const d3 = await sNoPrice.getContextShakeDecisions(s3.id);
    expect(d3.records[0]).toMatchObject({
      decision: "skipped",
      reason: "price_missing",
    });

    // Valid cache + profitable (high historical request count + large freed tokens) -> shakes once, then cooldown.
    const { sessions: sProf, runtime: rtProf } = await setupCore({
      smartShakeMode: "enabled",
    });
    rtProf.previewFreedTokens = 120_000;
    rtProf.actualFreedTokens = 120_000;
    rtProf.nextPromptEvents = () => [
      ...Array.from({ length: 65 }, () => ({
        type: "usage" as const,
        tokens: {
          inputTokens: 1_000,
          outputTokens: 100,
          cacheReadTokens: 199_000,
          cacheWriteTokens: 0,
        },
      })),
      { type: "text.delta" as const, text: "done" },
      { type: "turn.end" as const, reason: "done" as const },
    ];
    const s4 = await sProf.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    await sProf.prompt(s4.id, { text: "turn with 65 requests" });
    await waitIdle(sProf, s4.id);
    rtProf.emitCacheFingerprint("__latest__", freshFp);

    rtProf.shakeCalls.length = 0;
    await sProf.prompt(s4.id, { text: "profitable valid cache turn" });
    await waitIdle(sProf, s4.id);
    expect(rtProf.shakeCalls.map((c) => Boolean(c.options?.preview))).toEqual([
      true,
      false,
    ]);
    const d4 = await sProf.getContextShakeDecisions(s4.id);
    expect(d4.records[0]).toMatchObject({
      decision: "shaken",
      reason: "cache_valid_profitable",
      executed: true,
    });

    // Context <= 100k -> below_threshold without invoking preview.
    const { sessions: sSmall, runtime: rtSmall } = await setupCore({
      smartShakeMode: "enabled",
    });
    rtSmall.nextPromptEvents = () => [
      {
        type: "usage",
        tokens: {
          inputTokens: 1_000,
          outputTokens: 100,
          cacheReadTokens: 49_000,
          cacheWriteTokens: 0,
        },
      },
      { type: "turn.end", reason: "done" },
    ];
    const s5 = await sSmall.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    await sSmall.prompt(s5.id, { text: "small context seed" });
    await waitIdle(sSmall, s5.id);
    rtSmall.shakeCalls.length = 0;
    await sSmall.prompt(s5.id, { text: "still small" });
    await waitIdle(sSmall, s5.id);
    expect(rtSmall.shakeCalls).toHaveLength(0);
    const d5 = await sSmall.getContextShakeDecisions(s5.id);
    expect(d5.records[0]).toMatchObject({
      decision: "skipped",
      reason: "below_threshold",
    });
  });

  it("masks spilled original output with privacy filter and fails closed when masking rejects", async () => {
    const maskFilter: OutboundPrivacyFilter = {
      begin: () => ({
        placeholderNote: "",
        mask: async (texts) =>
          texts.map((t) => t.text.replace(/sk-test-[a-z0-9]+/gi, "{{SECRET_masked}}")),
        restore: (s) => s,
        createRestorer: () => ({ push: (d) => d, flush: () => "" }),
      }),
    };
    const { sessions, runtime } = await setupCore({ privacyFilter: maskFilter });
    const s = await sessions.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });

    await sessions.shakeSession(s.id, { target: "all" });
    const ref = runtime.shakeCalls[0]?.spillRefs[0];
    expect(ref).toMatch(/^proc:\/\/spill\/.+\.log$/);
    const spillFileName = ref!.replace("proc://spill/", "");
    // File basename is not an in-memory map key, so reading exercises the disk fallback
    // that stays readable across Core restarts.
    const stored = defaultOutputSpillStore.readSpill(spillFileName);
    expect(stored?.record).toBeUndefined();
    expect(stored?.text).toContain("{{SECRET_masked}}");
    expect(stored?.text).not.toContain("sk-test-1234567890abcdef");
    // Fresh OutputSpillStore instance (simulating Core restart) can also read the reference.
    const afterRestart = new OutputSpillStore().readSpill(spillFileName);
    expect(afterRestart?.text).toBe(stored?.text);

    // Failing privacy filter -> fail closed (no spill ref, shake still completes).
    const failingFilter: OutboundPrivacyFilter = {
      begin: () => ({
        placeholderNote: "",
        mask: async () => {
          throw new Error("detector failed");
        },
        restore: (s) => s,
        createRestorer: () => ({ push: (d) => d, flush: () => "" }),
      }),
    };
    const { sessions: sFail, runtime: rtFail } = await setupCore({
      privacyFilter: failingFilter,
    });
    const sf = await sFail.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    const res = await sFail.shakeSession(sf.id, { target: "all" });
    expect(res.ok).toBe(true);
    expect(rtFail.shakeCalls[0]?.spillRefs[0]).toBeUndefined();
  });

  it("replays recorded usage events and outputs baseline vs policy total cost and request counts", async () => {
    const baseTs = 1_700_000_000_000;
    const pureSummary = simulateContextShakeReplay(
      [
        {
          sessionId: "s-replay",
          provider: "anthropic",
          model: "claude-opus-5-6",
          retention: "short",
          prices: {
            inputPerMTok: 2.0,
            outputPerMTok: 10.0,
            cacheReadPerMTok: 0.2,
            cacheWritePerMTok: 5.0,
          },
          samples: [
            {
              timestamp: baseTs,
              inputTokens: 1_000,
              outputTokens: 200,
              cacheReadTokens: 0,
              cacheWriteTokens: 200_000,
              contextTokens: 201_000,
            },
            // Idle > 5 minutes -> cache expired, context > 100k -> smart shake fires!
            {
              timestamp: baseTs + 10 * 60_000,
              inputTokens: 1_000,
              outputTokens: 200,
              cacheReadTokens: 0,
              cacheWriteTokens: 200_000,
              contextTokens: 201_000,
            },
            {
              timestamp: baseTs + 10 * 60_000 + 10_000,
              inputTokens: 500,
              outputTokens: 200,
              cacheReadTokens: 200_000,
              cacheWriteTokens: 0,
              contextTokens: 200_500,
            },
          ],
        },
      ],
      { cutPercent: 25 },
    );

    expect(pureSummary.sessions).toBe(1);
    expect(pureSummary.shakeCount).toBeGreaterThanOrEqual(1);
    expect(pureSummary.baseline.requestCount).toBe(3);
    expect(pureSummary.policy.requestCount).toBe(3);
    expect(pureSummary.policy.totalCostUsd).toBeLessThan(
      pureSummary.baseline.totalCostUsd,
    );
    expect(pureSummary.savedUsd).toBeGreaterThan(0);
    expect(pureSummary.savedPercent).toBeGreaterThan(0);

    // Also test via registered RPC command with stored events.
    const { sessions, store, runCommand } = await setupCore();
    const s = await sessions.createSession({
      cwd: makeTempDir(),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    });
    await store.events.append({
      streamId: s.id,
      type: SESSION_EVENT_TOPIC,
      timestamp: baseTs,
      payload: {
        sessionId: s.id,
        event: {
          type: "usage",
          tokens: {
            inputTokens: 1_000,
            outputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 200_000,
          },
        },
      },
    });
    await store.events.append({
      streamId: s.id,
      type: SESSION_EVENT_TOPIC,
      timestamp: baseTs + 8 * 60_000,
      payload: {
        sessionId: s.id,
        event: {
          type: "usage",
          tokens: {
            inputTokens: 1_000,
            outputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 200_000,
          },
        },
      },
    });

    const rpcRes = (await runCommand("session.contextShakeReplay", {
      sessionIds: [s.id],
      cutPercent: 30,
    })) as {
      sessions: number;
      baseline: { totalCostUsd: number; requestCount: number };
      policy: { totalCostUsd: number; requestCount: number };
      savedUsd: number;
    };
    expect(rpcRes.sessions).toBe(1);
    expect(rpcRes.baseline.requestCount).toBe(2);
    expect(rpcRes.policy.requestCount).toBe(2);
    expect(rpcRes.savedUsd).toBeGreaterThan(0);
  });

  it("validates config defaults, compaction.get/set, config.set, command aliases, and remote operate scopes", async () => {
    // Schema & resolver defaults to "record".
    expect(compactionNamespaceSchema.parse({}).smartShake.mode).toBe("record");
    expect(resolveCompactionConfig({}).smartShake.mode).toBe(
      DEFAULT_SMART_SHAKE_MODE,
    );
    expect(getConfigKeyMetadata("compaction.smartShake.mode")).toBeDefined();

    const { commands, runCommand, configStore, kernel } = await setupCore();
    const updatedEvents: unknown[] = [];
    kernel.events.on("config.updated", (p) => updatedEvents.push(p));

    const initial = (await runCommand("compaction.get", {})) as {
      smartShake: { mode: string };
    };
    expect(initial.smartShake.mode).toBe("record");

    const setRes = (await runCommand("compaction.set", {
      smartShake: { mode: "enabled" },
    })) as { enabled: boolean; thresholdPercent: number; smartShake: { mode: string } };
    expect(setRes.smartShake.mode).toBe("enabled");
    expect(setRes.thresholdPercent).toBe(60);
    expect(
      updatedEvents.some(
        (e) =>
          (e as { key?: string; value?: { smartShake?: { mode?: string } } })
            .key === "compaction" &&
          (e as { value?: { smartShake?: { mode?: string } } }).value
            ?.smartShake?.mode === "enabled",
      ),
    ).toBe(true);

    // config.set valid & invalid values.
    await runCommand("config.set", {
      key: "compaction.smartShake.mode",
      value: "off",
    });
    expect(configStore.read().compaction?.smartShake?.mode).toBe("off");

    await expect(
      runCommand("config.set", {
        key: "compaction.smartShake.mode",
        value: "invalid-mode",
      }),
    ).rejects.toThrow(/off \| record \| enabled/);

    await expect(
      runCommand("compaction.set", {
        smartShake: { mode: "bogus" },
      }),
    ).rejects.toThrow(/off \| record \| enabled/);

    // LayeredConfigService supports compaction.smartShake.mode with default "record" and rejects invalid values.
    const layeredDir = makeTempDir();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(layeredDir, "config.yml"),
    });
    expect(layered.getEffectiveConfig().compaction.smartShake.mode).toBe("record");
    layered.set("compaction.smartShake.mode", "enabled", { scope: "global" });
    expect(layered.getEffectiveConfig().compaction.smartShake.mode).toBe("enabled");
    expect(() =>
      layered.set("compaction.smartShake.mode", "invalid", { scope: "global" }),
    ).toThrow();

    // Command aliases & remote operate permission.
    expect(commands.get("session.contextShakeDecisions")?.aliases).toContain(
      "context-shake-decisions",
    );
    expect(commands.get("session.contextShakeReplay")?.aliases).toContain(
      "context-shake-replay",
    );
    const remoteCaller = { kind: "remote" as const, deviceId: "dev-1" };
    expect(
      isCommandAllowedForCaller(
        "session.contextShakeDecisions",
        remoteCaller,
        "operate",
      ),
    ).toBe(true);
    expect(
      isCommandAllowedForCaller(
        "session.contextShakeReplay",
        remoteCaller,
        "operate",
      ),
    ).toBe(true);
  });
});
