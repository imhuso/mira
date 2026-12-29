import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent, SessionRef } from "@mira/runtime-api";
import type { Store, UsageOverview } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import { SessionService } from "../src/session-service.ts";
import { UsageService } from "../src/usage/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createInMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: Array<{
    seq: number;
    id: string;
    type: string;
    timestamp: number;
    streamId?: string;
    payload: unknown;
  }> = [];
  let seq = 0;
  let backfillCalls = 0;
  return {
    kv: {
      async get<T = unknown>(key: string) {
        return kvMap.get(key) as T | undefined;
      },
      async set<T = unknown>(key: string, value: T) {
        kvMap.set(key, value);
      },
      async delete(key: string) {
        return kvMap.delete(key);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix));
      },
    },
    events: {
      async append(event) {
        const stored = {
          seq: ++seq,
          id: event.id ?? `e-${seq}`,
          type: event.type,
          timestamp: event.timestamp ?? Date.now(),
          ...(event.streamId !== undefined ? { streamId: event.streamId } : {}),
          payload: event.payload,
        };
        events.push(stored);
        return stored as never;
      },
      async read() {
        return events as never;
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    usage: {
      backfillStep() {
        backfillCalls += 1;
        const done = backfillCalls >= 2;
        return {
          done,
          cursorSeq: done ? 10 : 5,
          highWatermarkSeq: 10,
          progress: done ? 1 : 0.5,
          processedEvents: backfillCalls * 5,
          ingestedEvents: 5,
          completeSinceDay: "2026-12-29",
          timezone: "UTC",
        };
      },
      getBackfillStatus() {
        return {
          done: backfillCalls >= 2,
          cursorSeq: backfillCalls >= 2 ? 10 : backfillCalls * 5,
          highWatermarkSeq: 10,
          progress: backfillCalls >= 2 ? 1 : 0.5,
          processedEvents: backfillCalls * 5,
        };
      },
      getOverview(options) {
        const range = options?.range ?? "7d";
        const limit = options?.limit ?? 10;
        const day = "2026-12-29";
        return {
          range,
          fromDay: day,
          toDay: day,
          timezone: "UTC",
          completeSinceDay: day,
          backfill: {
            done: true,
            cursorSeq: 10,
            highWatermarkSeq: 10,
            progress: 1,
            processedEvents: 10,
          },
          totals: {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 120,
            knownCostUsd: 0.01,
            unpricedTokens: 0,
            unpricedEvents: 0,
            eventsCount: 1,
            backgroundEvents: 0,
          },
          days: [],
          projects: [],
          models: [],
          sessions: [],
          limit,
          totalProjectCount: 0,
          totalModelCount: 0,
          totalSessionCount: 0,
        };
      },
    },
    async close() {},
  };
}

function createFakeRuntime(): AgentRuntime {
  let seq = 0;
  const makeSession = (sessionId: string, cwd?: string) => {
    const ref: SessionRef = {
      runtimeId: "fake",
      sessionId,
      cwd,
    };
    return {
      ref,
      async *prompt(): AsyncIterable<RuntimeEvent> {
        yield {
          type: "usage",
          tokens: { inputTokens: 100, outputTokens: 20 },
          cost: 0.01,
        };
        yield { type: "turn.end", reason: "done" };
      },
      async respond() {},
      async setModel() {},
      async setThinkingLevel() {},
      async abort() {},
      async dispose() {},
    };
  };
  return {
    id: "fake",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: true,
      rewind: "none",
      steer: false,
      listModels: false,
      modelSwitchInTurn: false,
      permissionModes: ["default"],
    }),
    async createSession(opts) {
      return makeSession(`fake-${++seq}`, opts.cwd);
    },
    async resumeSession(ref) {
      return makeSession(ref.sessionId, ref.cwd);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
    async dispose() {},
  };
}

describe("usage.overview Core command and UsageService", () => {
  it("registers usage.overview as an operate-readable command and validates parameters", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-usage-rpc-"));
    tempDirs.push(dir);
    const store = createInMemoryStore();
    const kernel = createKernel();
    kernel.services.register("store", store);
    kernel.services.register("runtime", createFakeRuntime());
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, undefined, undefined, {
      headless: true,
      pluginsConfigPath: path.join(dir, "plugins.yml"),
    });

    try {
      const remoteCaller = {
        kind: "remote" as const,
        deviceId: "dev_test1",
        platform: "ios" as const,
        scopes: "operate" as const,
      };
      expect(isCommandAllowedForCaller("usage.overview", remoteCaller, "operate")).toBe(true);

      const res = (await router.dispatch("usage.overview", { range: "30d", limit: 5 })) as UsageOverview;
      expect(res.range).toBe("30d");
      expect(res.limit).toBe(5);
      expect(res.totals.totalTokens).toBe(120);

      await expect(
        router.dispatch("usage.overview", { range: "year" }),
      ).rejects.toThrow(/range/);
      await expect(
        router.dispatch("usage.overview", { limit: 100 }),
      ).rejects.toThrow(/limit/);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
      await store.close();
    }
  });

  it("runs batched background backfill to completion and falls back cleanly without a usage store", async () => {
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("store", store);
    const svc = new UsageService({ kernel, backfillBatchSize: 5, backfillPauseMs: 0 });
    await svc.startBackfillInBackground();
    expect(store.usage?.getBackfillStatus().done).toBe(true);
    expect(store.usage?.getBackfillStatus().processedEvents).toBe(10);
    svc.dispose();

    const emptyKernel = createKernel();
    const emptySvc = new UsageService({ kernel: emptyKernel });
    const overview = emptySvc.getOverview({ range: "7d" });
    expect(overview.days).toHaveLength(7);
    expect(overview.totals.totalTokens).toBe(0);
    expect(overview.backfill.done).toBe(true);
    emptySvc.dispose();
  });
});
