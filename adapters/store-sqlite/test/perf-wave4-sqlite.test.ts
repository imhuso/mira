import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

describe("Wave 4 SQLite 100x storage shrinkage & write-amplification guards", () => {
  it("cascade-prunes expired/orphan/archived-7d subagent child KV + event_log, strips archived child systemPrompt, and shrinks legacy auto_vacuum=0 DB on disk", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    const now = 1_800_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;

    try {
      // Pre-create legacy auto_vacuum=0 DB before opening SqliteStore
      {
        const raw = new DatabaseSync(dbPath);
        raw.exec("PRAGMA journal_mode = WAL; CREATE TABLE seed_legacy (x INT); DROP TABLE seed_legacy;");
        raw.close();
      }

      const store = createSqliteStore({ filename: dbPath });

      // Active root session (kept)
      await store.kv.set("session:root_active", {
        id: "root_active",
        title: "Active Root",
        archived: false,
      });
      await store.events.append({
        type: "session.event",
        streamId: "root_active",
        timestamp: now - 10 * dayMs,
        payload: { event: { type: "text.delta", text: "keep active root" } },
      });

      // 1. Expired terminal agent (>14d) WITH lingering child session KV + large event_log
      await store.kv.set("session:child_expired_agent", {
        id: "child_expired_agent",
        parentSessionId: "root_active",
        archived: false,
      });
      await store.kv.set("status.usage:child_expired_agent", { contextTokens: 5000 });
      await store.agents.upsert({
        id: "ag_old",
        name: "old-coder",
        parentSessionId: "root_active",
        childSessionId: "child_expired_agent",
        role: "coder",
        status: "expired",
        assignment: "old",
        requestCount: 5,
        tokens: 5000,
        cost: 0.05,
        linesAdded: 10,
        linesRemoved: 2,
        continuationCount: 0,
        startedAt: now - 20 * dayMs,
        endedAt: now - 15 * dayMs,
        lastActivityAt: now - 15 * dayMs,
        depth: 1,
      });

      // 2. Historical leaked orphan child session whose `agents` row was ALREADY deleted earlier
      await store.kv.set("session:child_leaked_no_agent", {
        id: "child_leaked_no_agent",
        parentSessionId: "root_active",
        archived: true,
        archivedAt: now - 30 * dayMs,
      });

      // 3. Archived root (>8d) + archived child (>8d, still has <14d agent row) with inline systemPrompt
      await store.kv.set("session:root_archived_8d", {
        id: "root_archived_8d",
        archived: true,
        archivedAt: now - 8 * dayMs,
      });
      await store.kv.set("session:child_archived_8d", {
        id: "child_archived_8d",
        parentSessionId: "root_archived_8d",
        archived: true,
        archivedAt: now - 8 * dayMs,
        systemPrompt: "S".repeat(20_000),
      });
      await store.agents.upsert({
        id: "ag_arch_8d",
        name: "arch-scout",
        parentSessionId: "root_archived_8d",
        childSessionId: "child_archived_8d",
        role: "scout",
        status: "idle",
        assignment: "recent arch",
        requestCount: 2,
        tokens: 1000,
        cost: 0.01,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: now - 9 * dayMs,
        endedAt: now - 8 * dayMs,
        lastActivityAt: now - 8 * dayMs,
        depth: 1,
      });

      // Bulk-insert > 5 MB of stale subagent events so freelist >= 1024 pages triggers auto_vacuum migration + disk shrink
      const bigChunk = "X".repeat(24_000);
      const batch = [];
      for (let i = 0; i < 240; i++) {
        batch.push({
          type: "session.event",
          streamId: i % 3 === 0 ? "child_expired_agent" : i % 3 === 1 ? "child_leaked_no_agent" : "child_archived_8d",
          timestamp: now - 9 * dayMs,
          payload: { event: { type: "tool.end", id: `t_${i}`, output: bigChunk } },
        });
      }
      await store.events.appendBatch!(batch);
      // Force WAL into main DB file so we can measure real before/after disk size
      await store.close();
      const sizeBeforeBytes = fs.statSync(dbPath).size;
      expect(sizeBeforeBytes).toBeGreaterThan(5 * 1024 * 1024);

      const reopened = createSqliteStore({ filename: dbPath });
      const pruned = reopened.pruneStaleData(now);
      expect(pruned.agentsDeleted).toBe(1);
      expect(pruned.orphanEventsDeleted).toBe(240);

      expect(await reopened.kv.get("session:child_expired_agent")).toBeUndefined();
      expect(await reopened.kv.get("status.usage:child_expired_agent")).toBeUndefined();
      expect(await reopened.kv.get("session:child_leaked_no_agent")).toBeUndefined();

      // Archived 8d child keeps summary without inline systemPrompt, while its heavy event_log is pruned
      const archChildSummary = await reopened.kv.get<Record<string, unknown>>(
        "session:child_archived_8d",
      );
      expect(archChildSummary).toBeDefined();
      expect(archChildSummary?.systemPrompt).toBeUndefined();
      expect(await reopened.events.read({ streamId: "child_archived_8d" })).toHaveLength(0);

      // Active root session remains untouched
      expect(await reopened.events.read({ streamId: "root_active" })).toHaveLength(1);

      const sizeAfterBytes = fs.statSync(dbPath).size;
      expect(sizeAfterBytes).toBeLessThan(sizeBeforeBytes * 0.2);

      await reopened.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports lazy KV cache isolation, 7-column AgentStore.updateProgress, and unchanged FTS skip", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-write-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store = createSqliteStore({ filename: dbPath });

      // 1. Lazy KV cache must isolate caller mutations after set()
      const mutable = { title: "original", nested: { count: 1 } };
      await store.kv.set("session:s1", mutable);
      mutable.title = "mutated";
      mutable.nested.count = 999;
      const fetched = await store.kv.get<{ title: string; nested: { count: number } }>(
        "session:s1",
      );
      expect(fetched).toEqual({ title: "original", nested: { count: 1 } });

      // 2. AgentStore.updateProgress updates counters without clobbering large context/assignment
      await store.agents.upsert({
        id: "ag_prog",
        name: "coder-1",
        parentSessionId: "s1",
        role: "coder",
        status: "running",
        assignment: "preserve assignment",
        context: "preserve 50KB context",
        solutionSpace: "src/**",
        requestCount: 1,
        tokens: 100,
        cost: 0.01,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1000,
        lastActivityAt: 1000,
        depth: 1,
      });
      const ok = await store.agents.updateProgress!({
        id: "ag_prog",
        requestCount: 12,
        tokens: 48_000,
        cost: 0.42,
        linesAdded: 88,
        linesRemoved: 14,
        lastActivityAt: 5000,
        lastActivity: "Running edit",
      });
      expect(ok).toBe(true);
      const ag = await store.agents.get("ag_prog");
      expect(ag?.requestCount).toBe(12);
      expect(ag?.tokens).toBe(48_000);
      expect(ag?.linesAdded).toBe(88);
      expect(ag?.lastActivity).toBe("Running edit");
      expect(ag?.assignment).toBe("preserve assignment");
      expect(ag?.context).toBe("preserve 50KB context");

      // 3. SessionSearchStore.upsert skips FTS re-tokenization on unchanged text while still searchable
      await store.sessionSearch.upsert({
        sessionId: "s1",
        cwd: "/repo",
        title: "Quantum Cache Engine",
        recap: "recap",
        content: "unique_trigram_needle_xyz",
        updatedAt: 100,
      });
      await store.sessionSearch.upsert({
        sessionId: "s1",
        cwd: "/repo",
        title: "Quantum Cache Engine",
        recap: "recap",
        content: "unique_trigram_needle_xyz",
        updatedAt: 200,
      });
      const hits = await store.sessionSearch.search("trigram_needle");
      expect(hits.map((h) => h.sessionId)).toContain("s1");

      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prunes >48h archived subagent streams and reclaims >8MB freelist in one pass under incremental auto_vacuum", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;
    try {
      const store = createSqliteStore({ filename: dbPath });

      await store.kv.set("session:root_archived_3d", {
        id: "root_archived_3d",
        archived: true,
        archivedAt: now - 72 * hourMs,
      });
      await store.kv.set("session:child_archived_3d", {
        id: "child_archived_3d",
        parentSessionId: "root_archived_3d",
        archived: true,
        archivedAt: now - 72 * hourMs,
      });
      await store.kv.set("session:child_archived_12h", {
        id: "child_archived_12h",
        parentSessionId: "root_archived_3d",
        archived: true,
        archivedAt: now - 12 * hourMs,
      });

      const bigChunk = "Y".repeat(32_000);
      const batch = [];
      // ~12.8 MB of >48h archived child events (>3000 pages, exceeding old 2000-page cap)
      for (let i = 0; i < 400; i++) {
        batch.push({
          type: "session.event",
          streamId: "child_archived_3d",
          timestamp: now - 73 * hourMs,
          payload: { event: { type: "tool.end", id: `t_${i}`, output: bigChunk } },
        });
      }
      batch.push({
        type: "session.event",
        streamId: "child_archived_12h",
        timestamp: now - 12 * hourMs,
        payload: { event: { type: "text.delta", text: "recent child" } },
      });
      batch.push({
        type: "session.event",
        streamId: "root_archived_3d",
        timestamp: now - 72 * hourMs,
        payload: { event: { type: "text.delta", text: "keep root transcript" } },
      });
      await store.events.appendBatch!(batch);
      await store.close();

      const sizeBefore = fs.statSync(dbPath).size;
      expect(sizeBefore).toBeGreaterThan(10 * 1024 * 1024);

      const reopened = createSqliteStore({ filename: dbPath });
      const pruned = reopened.pruneStaleData(now);
      expect(pruned.orphanEventsDeleted).toBe(400);
      expect(await reopened.events.read({ streamId: "child_archived_3d" })).toHaveLength(0);
      expect(await reopened.events.read({ streamId: "child_archived_12h" })).toHaveLength(1);
      expect(await reopened.events.read({ streamId: "root_archived_3d" })).toHaveLength(1);

      const sizeAfter = fs.statSync(dbPath).size;
      // Full batched incremental_vacuum shrinks the entire >10 MB freelist in one pass
      expect(sizeAfter).toBeLessThan(2 * 1024 * 1024);
      await reopened.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
