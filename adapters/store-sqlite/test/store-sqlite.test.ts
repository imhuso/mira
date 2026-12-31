import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

describe("@mira/store-sqlite", () => {
  it("supports KvStore CRUD and prefix listing without LIKE wildcard leakage", async () => {
    const store = createSqliteStore({ filename: ":memory:" });

    expect(await store.kv.get("missing")).toBeUndefined();
    await store.kv.set("session:1", { id: "1", title: "First" });
    await store.kv.set("session:2", { id: "2", title: "Second" });
    await store.kv.set("session_other:3", { id: "3" });
    await store.kv.set("workspace:a", { path: "/tmp/a" });

    expect(await store.kv.get<{ id: string; title: string }>("session:1")).toEqual({
      id: "1",
      title: "First",
    });

    // Update existing key
    await store.kv.set("session:1", { id: "1", title: "Updated" });
    expect(await store.kv.get<{ id: string; title: string }>("session:1")).toEqual({
      id: "1",
      title: "Updated",
    });

    expect(await store.kv.list("session:")).toEqual(["session:1", "session:2"]);
    expect(await store.kv.list()).toEqual([
      "session:1",
      "session:2",
      "session_other:3",
      "workspace:a",
    ]);

    expect(await store.kv.delete("session:2")).toBe(true);
    expect(await store.kv.delete("session:2")).toBe(false);
    expect(await store.kv.list("session:")).toEqual(["session:1"]);

    await store.close();
  });

  it("persists KV and EventLog across close/reopen on disk and filters by streamId/type/afterSeq/limit", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-test-"));
    const dbPath = path.join(tmpDir, "state.sqlite");

    try {
      const store1 = createSqliteStore({ filename: dbPath });
      await store1.kv.set("meta:boot", { count: 1 });

      const ev1 = await store1.events.append({
        type: "session.user_prompt",
        streamId: "sess-a",
        payload: { text: "hello" },
      });
      const ev2 = await store1.events.append({
        type: "session.event",
        streamId: "sess-a",
        payload: { type: "text.delta", text: "world" },
      });
      const ev3 = await store1.events.append({
        type: "session.event",
        streamId: "sess-b",
        payload: { type: "turn.end", reason: "done" },
      });

      expect(ev1.seq).toBe(1);
      expect(ev2.seq).toBe(2);
      expect(ev3.seq).toBe(3);
      await store1.close();

      // Reopen database from disk
      const store2 = createSqliteStore({ filename: dbPath });
      expect(await store2.kv.get("meta:boot")).toEqual({ count: 1 });

      const sessAEvents = await store2.events.read({ streamId: "sess-a" });
      expect(sessAEvents).toHaveLength(2);
      expect(sessAEvents.map((e) => e.seq)).toEqual([1, 2]);

      const afterFirst = await store2.events.read({ afterSeq: 1 });
      expect(afterFirst.map((e) => e.seq)).toEqual([2, 3]);

      const limited = await store2.events.read({ type: "session.event", limit: 1 });
      expect(limited).toHaveLength(1);
      expect(limited[0]?.seq).toBe(2);

      // Truncating sess-a from seq 2 leaves seq 1 in sess-a and does not touch sess-b (seq 3).
      const deletedCount = await store2.events.deleteFromSeq("sess-a", 2);
      expect(deletedCount).toBe(1);
      expect((await store2.events.read({ streamId: "sess-a" })).map((e) => e.seq)).toEqual([1]);
      expect((await store2.events.read({ streamId: "sess-b" })).map((e) => e.seq)).toEqual([3]);

      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists queued agent pending_spec_json across SQLite reopen", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-agent-spec-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store1 = createSqliteStore({ filename: dbPath });
      const rec = {
        id: "agent_queued_1",
        name: "iso-coder",
        parentSessionId: "sess-1",
        threadId: "backend",
        role: "coder",
        status: "queued" as const,
        assignment: "Implement feature in isolation",
        pendingSpec: {
          spec: { agent: "coder", task: "Implement feature", isolated: true, effort: "high" },
          cwd: "/tmp/repo",
          permissionMode: "auto",
        },
        requestCount: 0,
        tokens: 0,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1000,
        lastActivityAt: 1000,
        depth: 1,
      };
      await store1.agents.upsert(rec);
      await store1.close();

      const store2 = createSqliteStore({ filename: dbPath });
      const loaded = (await store2.agents.get("agent_queued_1")) as unknown as {
        threadId?: string;
        pendingSpec?: { spec?: { isolated?: boolean; effort?: string }; permissionMode?: string };
      };
      expect(loaded?.threadId).toBe("backend");
      expect(loaded?.pendingSpec?.spec?.isolated).toBe(true);
      expect(loaded?.pendingSpec?.spec?.effort).toBe("high");
      expect(loaded?.pendingSpec?.permissionMode).toBe("auto");
      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists the served model switch history across SQLite reopen", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-agent-served-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store1 = createSqliteStore({ filename: dbPath });
      await store1.agents.upsert({
        id: "agent_served_1",
        name: "coder",
        parentSessionId: "sess-1",
        role: "coder",
        model: "magpie/group/team-coder-medium",
        servedModel: "sub2api/claude-opus-5-5",
        servedModels: ["google/gemini-4-neon", "sub2api/claude-opus-5-5"],
        status: "running",
        assignment: "x",
        requestCount: 0,
        tokens: 0,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1000,
        lastActivityAt: 1000,
        depth: 1,
      });
      await store1.close();

      const store2 = createSqliteStore({ filename: dbPath });
      const loaded = await store2.agents.get("agent_served_1");
      expect(loaded?.servedModels).toEqual(["google/gemini-4-neon", "sub2api/claude-opus-5-5"]);
      expect(loaded?.servedModel).toBe("sub2api/claude-opus-5-5");
      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists structured agent verdict across SQLite reopen", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-agent-verdict-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store1 = createSqliteStore({ filename: dbPath });
      await store1.agents.upsert({
        id: "agent_verdict_1",
        name: "reviewer",
        parentSessionId: "sess-1",
        role: "reviewer",
        status: "idle",
        assignment: "review commit",
        requestCount: 2,
        tokens: 100,
        cost: 0.01,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1000,
        lastActivityAt: 2000,
        verdict: {
          outcome: "pass",
          kind: "review",
          commit: "0123456789abcdef0123456789abcdef01234567",
          findings: [{ file: "src/a.ts", line: 10, problem: "minor note", severity: "P2" }],
          role: "reviewer",
          servedModel: "anthropic/claude-opus-5-5",
          at: 2000,
        },
        depth: 1,
      });
      await store1.close();

      const store2 = createSqliteStore({ filename: dbPath });
      const loaded = await store2.agents.get("agent_verdict_1");
      expect(loaded?.verdict).toEqual({
        outcome: "pass",
        kind: "review",
        commit: "0123456789abcdef0123456789abcdef01234567",
        findings: [{ file: "src/a.ts", line: 10, problem: "minor note", severity: "P2" }],
        role: "reviewer",
        servedModel: "anthropic/claude-opus-5-5",
        at: 2000,
      });
      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("matches continuous CJK title substrings even when FTS already matches other sessions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-cjk-"));
    try {
      const store = createSqliteStore({ filename: path.join(tmpDir, "state.sqlite") });
      // Session 1 has space/punctuation-delimited "命中" in content so FTS unicode61 hits it.
      await store.sessionSearch.upsert({
        sessionId: "sess-old-body",
        cwd: "/tmp/repo",
        title: "Old unrelated title",
        recap: "",
        content: "日志里出现「命中」一次",
        updatedAt: 1000,
      });
      // Session 2 has continuous CJK title containing "命中" (not tokenized by FTS5 unicode61).
      await store.sessionSearch.upsert({
        sessionId: "sess-cjk-title",
        cwd: "/tmp/repo",
        title: "[测试] Magpie 分组模型实际命中展示",
        recap: "",
        content: "OK",
        updatedAt: 2000,
      });

      const hits = await store.sessionSearch.search("命中", { limit: 10 });
      expect(hits.map((h) => h.sessionId)).toEqual([
        "sess-cjk-title",
        "sess-old-body",
      ]);

      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists and reloads AgentRecord.dismissedAt across SQLite connections", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-dismiss-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store1 = createSqliteStore({ filename: dbPath });
      await store1.agents.upsert({
        id: "agent_dismiss_1",
        name: "失败探针",
        parentSessionId: "sess_parent_1",
        role: "scout",
        status: "failed",
        assignment: "Probe service",
        requestCount: 1,
        tokens: 120,
        cost: 0.002,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1000,
        endedAt: 2000,
        lastActivityAt: 2000,
        error: "Timeout",
        dismissedAt: 3500,
        depth: 1,
      });
      await store1.close();

      const store2 = createSqliteStore({ filename: dbPath });
      const reloaded = await store2.agents.get("agent_dismiss_1");
      expect(reloaded?.status).toBe("failed");
      expect(reloaded?.dismissedAt).toBe(3500);
      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists failureReason, takenOverBy, and takenOverAt in review_state_json across SQLite reopen", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-failure-takeover-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store1 = createSqliteStore({ filename: dbPath });
      await store1.agents.upsert({
        id: "agent_fail_takeover_1",
        name: "reviewer-write",
        parentSessionId: "sess_parent_ft",
        role: "reviewer",
        status: "failed",
        assignment: "Write docs",
        requestCount: 1,
        tokens: 80,
        cost: 0.001,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1000,
        endedAt: 2000,
        lastActivityAt: 2000,
        error: "Read-only role cannot write",
        failureReason: "capability",
        takenOverBy: "agent_coder_2",
        takenOverAt: 2500,
        depth: 1,
      });
      await store1.agents.upsert({
        id: "agent_fail_takeover_2",
        name: "scout-quota",
        parentSessionId: "sess_parent_ft",
        role: "scout",
        status: "failed",
        assignment: "Search repo",
        requestCount: 1,
        tokens: 40,
        cost: 0.001,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1100,
        endedAt: 2100,
        lastActivityAt: 2100,
        error: "Rate limit",
        failureReason: "quota_model",
        takenOverBy: "lead",
        takenOverAt: 2600,
        depth: 1,
      });
      await store1.close();

      const store2 = createSqliteStore({ filename: dbPath });
      const reloaded1 = await store2.agents.get("agent_fail_takeover_1");
      expect(reloaded1?.failureReason).toBe("capability");
      expect(reloaded1?.takenOverBy).toBe("agent_coder_2");
      expect(reloaded1?.takenOverAt).toBe(2500);

      const listed = await store2.agents.list({ parentSessionId: "sess_parent_ft" });
      expect(listed).toHaveLength(2);
      expect(listed.map((r) => ({
        id: r.id,
        failureReason: r.failureReason,
        takenOverBy: r.takenOverBy,
        takenOverAt: r.takenOverAt,
      }))).toEqual([
        {
          id: "agent_fail_takeover_1",
          failureReason: "capability",
          takenOverBy: "agent_coder_2",
          takenOverAt: 2500,
        },
        {
          id: "agent_fail_takeover_2",
          failureReason: "quota_model",
          takenOverBy: "lead",
          takenOverAt: 2600,
        },
      ]);
      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("pruneStaleData deletes expired inbox, terminal agents (ended_at/last_activity_at), and orphan event_log rows", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-prune-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    const now = 1_800_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;
    try {
      const store = createSqliteStore({ filename: dbPath });

      // Seed active session KV so orphan detection works
      await store.kv.set("session:sess_keep", { id: "sess_keep" });

      // 1. Delivered inbox > 7 days old vs fresh delivered inbox
      const oldInbox = await store.inbox.insert({
        sessionId: "sess_keep",
        kind: "system.notice",
        sourceId: "src1",
        payload: { text: "old" },
        createdAt: now - 10 * dayMs,
      });
      await store.inbox.markDelivered([oldInbox.id], now - 8 * dayMs);

      const recentInbox = await store.inbox.insert({
        sessionId: "sess_keep",
        kind: "system.notice",
        sourceId: "src2",
        payload: { text: "recent" },
        createdAt: now - 1 * dayMs,
      });
      await store.inbox.markDelivered([recentInbox.id], now - 1 * dayMs);

      // 2. Terminal agent > 14 days old vs running agent
      await store.agents.upsert({
        id: "agent_old_idle",
        name: "旧空闲子代理",
        parentSessionId: "sess_keep",
        role: "scout",
        status: "idle",
        assignment: "old task",
        requestCount: 1,
        tokens: 10,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: now - 20 * dayMs,
        endedAt: now - 15 * dayMs,
        lastActivityAt: now - 15 * dayMs,
        depth: 1,
      });
      await store.agents.upsert({
        id: "agent_running",
        name: "运行中子代理",
        parentSessionId: "sess_keep",
        role: "coder",
        status: "running",
        assignment: "active task",
        requestCount: 1,
        tokens: 10,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: now - 20 * dayMs,
        lastActivityAt: now - 20 * dayMs,
        depth: 1,
      });

      // 3. Orphan event_log > 24h old vs live session event_log
      await store.events.append({
        type: "session.event",
        streamId: "sess_deleted_orphan",
        timestamp: now - 2 * dayMs,
        payload: { event: { type: "text.delta", text: "stale" } },
      });
      await store.events.append({
        type: "session.event",
        streamId: "sess_keep",
        timestamp: now - 2 * dayMs,
        payload: { event: { type: "text.delta", text: "keep" } },
      });

      const pruned = store.pruneStaleData(now);
      expect(pruned).toEqual({
        inboxDeleted: 1,
        agentsDeleted: 1,
        orphanEventsDeleted: 1,
      });

      expect(await store.agents.get("agent_old_idle")).toBeUndefined();
      expect(await store.agents.get("agent_running")).toBeDefined();
      expect(await store.events.read({ streamId: "sess_deleted_orphan" })).toHaveLength(0);
      expect(await store.events.read({ streamId: "sess_keep" })).toHaveLength(1);
      const remainingInbox = await store.inbox.list("sess_keep", { includeDelivered: true });
      expect(remainingInbox.map((i) => i.id)).toEqual([recentInbox.id]);

      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports reverse tail cursor queries (order=desc + beforeSeq) on EventLog", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-tail-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store = createSqliteStore({ filename: dbPath });
      const appended = [];
      for (let i = 1; i <= 10; i++) {
        appended.push(
          await store.events.append({
            type: "session.event",
            streamId: "sess_tail",
            payload: { idx: i },
          }),
        );
      }

      const lastThreeDesc = await store.events.read<{ idx: number }>({
        streamId: "sess_tail",
        order: "desc",
        limit: 3,
      });
      expect(lastThreeDesc.map((e) => e.payload.idx)).toEqual([10, 9, 8]);

      const prevPageDesc = await store.events.read<{ idx: number }>({
        streamId: "sess_tail",
        beforeSeq: lastThreeDesc[2]!.seq,
        order: "desc",
        limit: 3,
      });
      expect(prevPageDesc.map((e) => e.payload.idx)).toEqual([7, 6, 5]);

      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("queries external SQLite databases read-only via store.externalSqlite without creating or modifying files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ext-sqlite-"));
    const mainDbPath = path.join(tmpDir, "state.sqlite");
    const extDbPath = path.join(tmpDir, "external.sqlite");
    const missingDbPath = path.join(tmpDir, "missing.sqlite");
    try {
      // Seed an external SQLite database using a separate SqliteStore instance
      const extStore = createSqliteStore({ filename: extDbPath });
      await extStore.kv.set("greeting", { text: "hello" });
      await extStore.close();

      const bytesBefore = fs.readFileSync(extDbPath);
      const store = createSqliteStore({ filename: mainDbPath });

      const rows = store.externalSqlite.query(extDbPath, (query) =>
        query("SELECT key, value_json FROM kv_entries WHERE key = ?", ["greeting"]),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toBe("greeting");
      expect(rows[0]?.value_json).toBe(JSON.stringify({ text: "hello" }));

      // Missing database throws and is never created
      expect(() =>
        store.externalSqlite.query(missingDbPath, (query) =>
          query("SELECT 1 AS ok"),
        ),
      ).toThrow();
      expect(fs.existsSync(missingDbPath)).toBe(false);

      // Write statements fail on the read-only connection and leave the file unchanged
      expect(() =>
        store.externalSqlite.query(extDbPath, (query) =>
          query("CREATE TABLE should_fail (id INTEGER PRIMARY KEY)"),
        ),
      ).toThrow();
      expect(fs.readFileSync(extDbPath).equals(bytesBefore)).toBe(true);

      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
