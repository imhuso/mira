import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
} from "@mira/runtime-api";
import type { SessionSearchDocument, Store } from "@mira/store-api";
import { describe, expect, it } from "vitest";
import { matchSessionIdQueryRank } from "../src/session-recap-helpers.ts";
import { SessionService } from "../src/session-service.ts";

function createInMemoryStoreWithSearch(): Store {
  const kvMap = new Map<string, unknown>();
  const docs = new Map<string, SessionSearchDocument>();
  let seq = 0;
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
      async list(prefix = "") {
        return [...kvMap.keys()].filter((k) => k.startsWith(prefix));
      },
    },
    events: {
      async append(event) {
        return {
          seq: ++seq,
          id: `ev-${seq}`,
          type: event.type,
          timestamp: event.timestamp ?? Date.now(),
          ...(event.streamId ? { streamId: event.streamId } : {}),
          payload: event.payload,
        };
      },
      async read() {
        return [];
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    sessionSearch: {
      async upsert(doc) {
        docs.set(doc.sessionId, doc);
      },
      async remove(sessionId) {
        return docs.delete(sessionId);
      },
      async search(query) {
        const q = query.trim().toLowerCase();
        const hits = [];
        let rank = 1;
        for (const doc of docs.values()) {
          if (
            doc.title.toLowerCase().includes(q) ||
            doc.recap.toLowerCase().includes(q) ||
            doc.content.toLowerCase().includes(q)
          ) {
            hits.push({ sessionId: doc.sessionId, rank: rank++ });
          }
        }
        return hits;
      },
    },
    async close() {},
  };
}

function createStubRuntime(ids: readonly string[]): AgentRuntime {
  let idx = 0;
  return {
    id: "stub",
    supportedApis: () => [],
    capabilities: () => ({
      sessionResume: false,
      streaming: true,
      thinkingStream: false,
      toolCalls: false,
      approvalCallback: false,
      mcp: false,
      customTools: false,
      imageAttachments: false,
      permissionModes: ["default", "auto"],
      thinkingLevels: false,
      compaction: false,
      contextShake: false,
      contextUsage: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      subagents: false,
      modelSwitching: false,
      modelProviders: false,
      listModels: true,
      modelSwitchInTurn: false,
    }),
    async listModels() {
      return [];
    },
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const sessionId = ids[idx++] ?? `stub-${idx}`;
      return {
        ref: { runtimeId: "stub", sessionId, cwd: opts.cwd },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "text.delta", text: "ok" };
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
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
  };
}

describe("SessionService.searchSessions by session ID", () => {
  it("matches exact, prefix, suffix, #prefix, backticked, and compact UUIDs ahead of FTS hits", async () => {
    const store = createInMemoryStoreWithSearch();
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register(
      "runtime",
      createStubRuntime([
        "01020304-5678-7abc-8def-111122223333",
        "01020304-9999-7000-8888-444455556666",
      ]),
      "test",
    );

    const sessions = new SessionService(kernel);
    const s1 = await sessions.createSession({ cwd: "/tmp/proj-a" });
    const s2 = await sessions.createSession({ cwd: "/tmp/proj-b" });
    await sessions.updateSession(s1.id, { title: "First session" });
    await sessions.updateSession(s2.id, { title: "Second session" });

    // Exact UUID match works immediately even before any prompt turn
    const exact = await sessions.searchSessions(s1.id);
    expect(exact.map((x) => x.id)).toEqual([s1.id]);

    // Shared prefix returns both, ordered by recency
    const byPrefix = await sessions.searchSessions("01020304");
    expect(byPrefix.map((x) => x.id)).toContain(s1.id);
    expect(byPrefix.map((x) => x.id)).toContain(s2.id);

    // Unique suffix matches only s1
    const bySuffix = await sessions.searchSessions("111122223333");
    expect(bySuffix.map((x) => x.id)).toEqual([s1.id]);

    // Leading # and backticks work
    expect(
      (await sessions.searchSessions("#55556666")).map((x) => x.id),
    ).toEqual([s2.id]);
    expect(
      (await sessions.searchSessions(`\`${s1.id}\``)).map((x) => x.id),
    ).toEqual([s1.id]);

    // Archived session only matches when includeArchived is true
    await sessions.archiveSession(s1.id);
    expect(await sessions.searchSessions("111122223333")).toEqual([]);
    expect(
      (
        await sessions.searchSessions("111122223333", { includeArchived: true })
      ).map((x) => x.id),
    ).toEqual([s1.id]);

    // Short 2-char hex does not false-match UUIDs
    expect(matchSessionIdQueryRank(s1.id, "ab")).toBeNull();
    expect(await sessions.searchSessions("ab")).toEqual([]);

    await sessions.disposeAll();
    await store.close();
  });

  it("matches child/subagent sessions by title, agentName, and multi-token queries", async () => {
    const store = createInMemoryStoreWithSearch();
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register(
      "runtime",
      createStubRuntime([
        "root-session-001",
        "child-session-001",
        "child-session-002",
      ]),
      "test",
    );

    const sessions = new SessionService(kernel);
    const root = await sessions.createSession({ cwd: "/tmp/proj-team" });
    await sessions.updateSession(root.id, { title: "Refactor auth pipeline" });

    const childWithTitle = await sessions.createSession({
      cwd: "/tmp/proj-team",
      metadata: {
        parentSessionId: root.id,
        agentName: "auth-reviewer",
      },
    });
    await sessions.updateSession(childWithTitle.id, {
      title: "Inspect OAuth token refresh",
    });

    const childAgentOnly = await sessions.createSession({
      cwd: "/tmp/proj-team",
      metadata: {
        parentSessionId: root.id,
        agentName: "schema-migrator",
      },
    });

    // Matches child session by title
    const byChildTitle = await sessions.searchSessions("OAuth token");
    expect(byChildTitle.map((x) => x.id)).toContain(childWithTitle.id);

    // Matches child session by metadata.agentName even without a custom title
    const byAgentName = await sessions.searchSessions("schema-migrator");
    expect(byAgentName.map((x) => x.id)).toContain(childAgentOnly.id);

    // Matches child session by combined title + agentName tokens
    const byCombined = await sessions.searchSessions("auth-reviewer OAuth");
    expect(byCombined.map((x) => x.id)).toContain(childWithTitle.id);

    await sessions.disposeAll();
    await store.close();
  });
});
