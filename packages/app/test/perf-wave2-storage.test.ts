import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type { EventAppendInput, EventQuery, Store, StoredEvent } from "@mira/store-api";
import { describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  RuntimeService,
  SessionService,
  StatusService,
} from "../src/index.ts";
import { GitService } from "../src/git-service.ts";
import { MemoryService } from "../src/memory-service.ts";

function createMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const eventsLog: StoredEvent[] = [];
  let seq = 0;

  return {
    kv: {
      async get<T = unknown>(key: string): Promise<T | undefined> {
        return kvMap.get(key) as T | undefined;
      },
      async set<T = unknown>(key: string, value: T): Promise<void> {
        kvMap.set(key, JSON.parse(JSON.stringify(value)));
      },
      async delete(key: string): Promise<boolean> {
        return kvMap.delete(key);
      },
      async list(prefix?: string): Promise<readonly string[]> {
        return [...kvMap.keys()]
          .filter((k) => !prefix || k.startsWith(prefix))
          .sort();
      },
      async listEntries<T = unknown>(prefix?: string) {
        return [...kvMap.entries()]
          .filter(([k]) => !prefix || k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => ({ key, value: value as T }));
      },
    },
    events: {
      async append<TPayload = unknown>(
        input: EventAppendInput<TPayload>,
      ): Promise<StoredEvent<TPayload>> {
        const stored: StoredEvent<TPayload> = {
          seq: ++seq,
          id: input.id ?? `ev_${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId !== undefined ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        eventsLog.push(stored);
        return stored;
      },
      async appendBatch<TPayload = unknown>(
        inputs: readonly EventAppendInput<TPayload>[],
      ): Promise<readonly StoredEvent<TPayload>[]> {
        const out: StoredEvent<TPayload>[] = [];
        for (const inp of inputs) {
          out.push(await this.append(inp));
        }
        return out;
      },
      async read<TPayload = unknown>(
        query?: EventQuery,
      ): Promise<readonly StoredEvent<TPayload>[]> {
        let filtered = eventsLog.filter((e) => {
          if (query?.streamId !== undefined && e.streamId !== query.streamId) {
            return false;
          }
          if (query?.type !== undefined && e.type !== query.type) {
            return false;
          }
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) {
            return false;
          }
          if (query?.beforeSeq !== undefined && e.seq >= query.beforeSeq) {
            return false;
          }
          return true;
        });
        if (query?.order === "desc") {
          filtered = [...filtered].sort((a, b) => b.seq - a.seq);
        } else {
          filtered = [...filtered].sort((a, b) => a.seq - b.seq);
        }
        if (query?.limit !== undefined && query.limit > 0) {
          filtered = filtered.slice(0, query.limit);
        }
        return filtered as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeqInclusive: number): Promise<number> {
        let removed = 0;
        for (let i = eventsLog.length - 1; i >= 0; i--) {
          if (eventsLog[i]!.streamId === streamId && eventsLog[i]!.seq >= fromSeqInclusive) {
            eventsLog.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
      async listNonEmptyStreams(): Promise<ReadonlySet<string>> {
        const s = new Set<string>();
        for (const e of eventsLog) {
          if (e.streamId) s.add(e.streamId);
        }
        return s;
      },
    },
    async close() {},
  };
}

function makeFakeRuntime(): AgentRuntime {
  let seq = 0;
  return {
    id: "fake",
    supportedApis: () => [],
    capabilities: () => ({
      subagents: false,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: true,
      rewind: "none",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(): Promise<RuntimeSession> {
      const id = `rt_${++seq}`;
      return {
        ref: { runtimeId: "fake", sessionId: id },
        async *prompt() {
          yield { type: "text.delta", text: "hello" };
          yield {
            type: "tool.start",
            id: "tc_1",
            name: "read",
            input: { path: "README.md" },
          };
          yield {
            type: "tool.end",
            id: "tc_1",
            output: "A".repeat(400),
          };
          yield {
            type: "usage",
            tokens: { inputTokens: 1200, outputTokens: 300 },
            cost: 0.015,
          };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession(ref): Promise<RuntimeSession> {
      return {
        ref,
        async *prompt() {
          yield { type: "text.delta", text: "resumed" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async listModels() {
      return [
        {
          provider: "fake",
          id: "m1",
          name: "Fake M1",
          contextWindow: 100_000,
        },
      ];
    },
  };
}

describe("Wave 2 storage slimming, turn-aligned history pagination & O(1) status hydration", () => {
  it("paginates session.history from the tail on turn boundaries without splitting turns and truncates huge tool outputs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-hist-"));
    const store = createMemoryStore();
    const kernel = createKernel();
    const runtime = makeFakeRuntime();
    kernel.services.register("store", store, "core");
    kernel.services.register("runtime", runtime, "core");
    kernel.services.register(
      "config.mira",
      new MiraConfigStore(path.join(dir, "config.yml")),
      "core",
    );
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });

    try {
      const sess = await router.sessions.createSession({
        cwd: dir,
        model: { provider: "fake", id: "m1" },
      });

      // Run 3 complete turns via RPC session.prompt (wait=true)
      for (let t = 1; t <= 3; t++) {
        await router.dispatch("session.prompt", {
          sessionId: sess.id,
          text: `Turn ${t} prompt`,
          wait: true,
        });
      }

      const full = (await router.dispatch("session.history", {
        sessionId: sess.id,
      })) as {
        events: Array<{ seq: number; type: string; payload: unknown }>;
        hasMore: boolean;
      };
      expect(full.hasMore).toBe(false);
      expect(full.events.length).toBeGreaterThanOrEqual(15);

      // Request tailLimit that cuts mid-turn (e.g. 9 events); must snap forward to complete turn boundary
      const tailPage = (await router.dispatch("session.history", {
        sessionId: sess.id,
        tailLimit: 9,
        maxToolOutputChars: 100,
      })) as {
        events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>;
        hasMore: boolean;
        earliestSeq: number | null;
      };
      expect(tailPage.hasMore).toBe(true);
      expect(tailPage.events[0]?.type).toBe("session.user_prompt");
      expect(tailPage.earliestSeq).toBe(tailPage.events[0]?.seq);

      // Verify tool.end output truncation option works
      const toolEndRow = tailPage.events.find(
        (e) =>
          e.type === "session.event" &&
          (e.payload.event as { type?: string } | undefined)?.type === "tool.end",
      );
      const toolOut = (toolEndRow?.payload.event as { output?: string } | undefined)?.output ?? "";
      expect(toolOut).toContain("[truncated 300 chars]");

      // Fetch remaining older history via beforeSeq = earliestSeq: concatenation must equal 100% of full seqs!
      const olderPage = (await router.dispatch("session.history", {
        sessionId: sess.id,
        beforeSeq: tailPage.earliestSeq!,
        tailLimit: 50,
      })) as {
        events: Array<{ seq: number; type: string }>;
        hasMore: boolean;
      };
      expect(olderPage.hasMore).toBe(false);
      const combinedSeqs = [
        ...olderPage.events.map((e) => e.seq),
        ...tailPage.events.map((e) => e.seq),
      ];
      expect(combinedSeqs).toEqual(full.events.map((e) => e.seq));
    } finally {
      await router.dispose();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates long systemPrompts via prompt_blob:<sha256> and hydrates StatusService usage in O(1) without scanning event_log", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-blob-"));
    const store = createMemoryStore();
    const sharedLongPrompt = "You are Mira engineering assistant. ".repeat(30); // > 256 chars

    // Phase 1: create 2 sessions sharing identical long systemPrompt & run a turn
    {
      const kernel = createKernel();
      const runtime = makeFakeRuntime();
      kernel.services.register("store", store, "core");
      kernel.services.register("runtime", runtime, "core");
      const configStore = new MiraConfigStore(path.join(dir, "config.yml"));
      kernel.services.register("config.mira", configStore, "core");
      const models = new ModelService(kernel, { configStore });
      const runtimes = new RuntimeService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const status = new StatusService(kernel, {
        sessions,
        git: new GitService(),
        memory: new MemoryService(kernel, { configStore }),
        runtimes,
        models,
        configStore,
      });

      const s1 = await sessions.createSession({
        cwd: dir,
        systemPrompt: sharedLongPrompt,
        model: { provider: "fake", id: "m1" },
      });
      await sessions.updateSession(s1.id, { title: "S1" });
      const s2 = await sessions.createSession({
        cwd: dir,
        systemPrompt: sharedLongPrompt,
        model: { provider: "fake", id: "m1" },
      });
      await sessions.updateSession(s2.id, { title: "S2" });
      await sessions.prompt(s1.id, { text: "run turn" });

      // Verify KV entries omit inline systemPrompt and share one prompt_blob:<sha256>
      const rawS1 = await store.kv.get<Record<string, unknown>>(`session:${s1.id}`);
      const rawS2 = await store.kv.get<Record<string, unknown>>(`session:${s2.id}`);
      expect(rawS1?.systemPrompt).toBeUndefined();
      expect(rawS2?.systemPrompt).toBeUndefined();
      expect(typeof rawS1?.systemPromptBlobKey).toBe("string");
      expect(rawS1?.systemPromptBlobKey).toBe(rawS2?.systemPromptBlobKey);
      const blobKeys = await store.kv.list("prompt_blob:");
      expect(blobKeys).toHaveLength(1);

      // Verify StatusService persisted usage snapshot
      await vi.waitFor(async () => {
        const persistedUsage = await store.kv.get<{ contextTokens: number }>(
          `status.usage:${s1.id}`,
        );
        expect(persistedUsage?.contextTokens).toBe(1500);
      });

      status.dispose();
      await sessions.disposeAll();
    }

    // Phase 2: restart services on same store; spy on store.events.read to prove StatusService hydrates in O(1)
    {
      const kernel2 = createKernel();
      const runtime2 = makeFakeRuntime();
      kernel2.services.register("store", store, "core");
      kernel2.services.register("runtime", runtime2, "core");
      const configStore2 = new MiraConfigStore(path.join(dir, "config.yml"));
      kernel2.services.register("config.mira", configStore2, "core");
      const models2 = new ModelService(kernel2, { configStore: configStore2 });
      const runtimes2 = new RuntimeService(kernel2, { configStore: configStore2 });
      const sessions2 = new SessionService(kernel2);
      await sessions2.hydrateFromStore();

      const hydratedList = sessions2.listSessions();
      expect(hydratedList).toHaveLength(2);
      const s1Id = hydratedList.find((s) => s.title === "S1")!.id;

      const eventsReadSpy = vi.spyOn(store.events, "read");
      const status2 = new StatusService(kernel2, {
        sessions: sessions2,
        git: new GitService(),
        memory: new MemoryService(kernel2, { configStore: configStore2 }),
        runtimes: runtimes2,
        models: models2,
        configStore: configStore2,
      });

      const snap = await status2.getSnapshot(s1Id);
      expect(eventsReadSpy).not.toHaveBeenCalled();
      const tokensItem = snap.items.find((it) => it.id === "session.tokens");
      expect(tokensItem?.text).toBe("↑1200 ↓300");

      status2.dispose();
      await sessions2.disposeAll();
    }

    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("persists every per-request usage event so a turn's first-request cache miss stays visible in history", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-usage-"));
    const store = createMemoryStore();
    const kernel = createKernel();
    const runtime: AgentRuntime = {
      ...makeFakeRuntime(),
      async createSession(): Promise<RuntimeSession> {
        return {
          ref: { runtimeId: "fake", sessionId: "rt_usage" },
          async *prompt() {
            // Request 1 rewrites the cache, then calls a tool.
            yield {
              type: "usage",
              tokens: { inputTokens: 4, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 25_000 },
            };
            yield { type: "tool.start", id: "tc_1", name: "read", input: {} };
            yield { type: "tool.end", id: "tc_1", output: "ok" };
            // Request 2 reads the freshly written prefix.
            yield {
              type: "usage",
              tokens: { inputTokens: 4, outputTokens: 20, cacheReadTokens: 25_040, cacheWriteTokens: 30 },
            };
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
    };
    kernel.services.register("store", store, "core");
    kernel.services.register("runtime", runtime, "core");
    kernel.services.register(
      "config.mira",
      new MiraConfigStore(path.join(dir, "config.yml")),
      "core",
    );
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });

    try {
      const sess = await router.sessions.createSession({
        cwd: dir,
        model: { provider: "fake", id: "m1" },
      });
      await router.dispatch("session.prompt", {
        sessionId: sess.id,
        text: "turn",
        wait: true,
      });
      const history = (await router.dispatch("session.history", {
        sessionId: sess.id,
      })) as {
        events: Array<{ type: string; payload: { event?: { type?: string; tokens?: { cacheReadTokens?: number } } } }>;
      };
      const kinds = history.events
        .filter((e) => e.type === "session.event")
        .map((e) => e.payload.event?.type);
      expect(kinds).toEqual(["usage", "tool.start", "tool.end", "usage", "turn.end"]);
      const usageReads = history.events
        .filter((e) => e.payload.event?.type === "usage")
        .map((e) => e.payload.event?.tokens?.cacheReadTokens);
      expect(usageReads).toEqual([0, 25_040]);
    } finally {
      await router.dispose();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
