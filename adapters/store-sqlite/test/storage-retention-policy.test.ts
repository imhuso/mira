import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_STORAGE_RETENTION_POLICY,
  type StorageRetentionPolicy,
} from "@mira/store-api";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

interface SeedFixture {
  readonly tmpDir: string;
  readonly dbPath: string;
}

async function seedRetentionFixture(): Promise<SeedFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-policy-"));
  const dbPath = path.join(tmpDir, "state.sqlite");
  const store = createSqliteStore({ filename: dbPath });

  // Active root session (kept)
  await store.kv.set("session:root_active", {
    id: "root_active",
    archived: false,
    promptBlobKey: "prompt_blob:keep",
  });
  await store.kv.set("prompt_blob:keep", "keep me");
  await store.kv.set("prompt_blob:orphan", "orphan blob");

  // 1. Subagent session: expired terminal agent (>14d) + child KV + aux KV + event_log
  await store.kv.set("session:child_expired", {
    id: "child_expired",
    parentSessionId: "root_active",
    archived: false,
  });
  await store.kv.set("status.usage:child_expired", { contextTokens: 1234 });
  await store.agents.upsert({
    id: "ag_expired",
    name: "expired-subagent",
    parentSessionId: "root_active",
    childSessionId: "child_expired",
    role: "coder",
    status: "expired",
    assignment: "old task",
    requestCount: 1,
    tokens: 100,
    cost: 0.01,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: NOW - 25 * DAY_MS,
    endedAt: NOW - 20 * DAY_MS,
    lastActivityAt: NOW - 20 * DAY_MS,
    depth: 1,
  });
  await store.events.append({
    type: "session.event",
    streamId: "child_expired",
    timestamp: NOW - 20 * DAY_MS,
    payload: { event: { type: "text.delta", text: "expired child event" } },
  });

  // 1b. Historical orphan child KV (no `agents` row) + its event_log
  await store.kv.set("session:child_orphan_kv", {
    id: "child_orphan_kv",
    parentSessionId: "root_active",
    archived: false,
  });
  await store.events.append({
    type: "session.event",
    streamId: "child_orphan_kv",
    timestamp: NOW - 5 * DAY_MS,
    payload: { event: { type: "text.delta", text: "orphan child kv event" } },
  });

  // 2. Archived subagent transcript (>2d archived child with <14d agent row)
  await store.kv.set("session:child_archived_5d", {
    id: "child_archived_5d",
    parentSessionId: "root_active",
    archived: true,
    archivedAt: NOW - 5 * DAY_MS,
    systemPrompt: "legacy child prompt",
  });
  await store.agents.upsert({
    id: "ag_arch_5d",
    name: "archived-5d-subagent",
    parentSessionId: "root_active",
    childSessionId: "child_archived_5d",
    role: "scout",
    status: "idle",
    assignment: "recent archived task",
    requestCount: 1,
    tokens: 50,
    cost: 0,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: NOW - 6 * DAY_MS,
    endedAt: NOW - 5 * DAY_MS,
    lastActivityAt: NOW - 5 * DAY_MS,
    depth: 1,
  });
  await store.events.appendBatch!([
    {
      type: "session.event",
      streamId: "child_archived_5d",
      timestamp: NOW - 5 * DAY_MS,
      payload: { event: { type: "text.delta", text: "archived child turn 1" } },
    },
    {
      type: "session.event",
      streamId: "child_archived_5d",
      timestamp: NOW - 5 * DAY_MS,
      payload: { event: { type: "text.delta", text: "archived child turn 2" } },
    },
  ]);

  // 2b. Archived subagent (>14d archived child whose `agents` row is ALSO expired >14d)
  await store.kv.set("session:child_archived_20d", {
    id: "child_archived_20d",
    parentSessionId: "root_active",
    archived: true,
    archivedAt: NOW - 20 * DAY_MS,
    systemPrompt: "legacy expired archived child prompt",
  });
  await store.agents.upsert({
    id: "ag_arch_20d",
    name: "archived-20d-expired-subagent",
    parentSessionId: "root_active",
    childSessionId: "child_archived_20d",
    role: "coder",
    status: "expired",
    assignment: "old archived task",
    requestCount: 2,
    tokens: 200,
    cost: 0.02,
    linesAdded: 0,
    linesRemoved: 0,
    continuationCount: 0,
    startedAt: NOW - 22 * DAY_MS,
    endedAt: NOW - 20 * DAY_MS,
    lastActivityAt: NOW - 20 * DAY_MS,
    depth: 1,
  });
  await store.events.appendBatch!([
    {
      type: "session.event",
      streamId: "child_archived_20d",
      timestamp: NOW - 20 * DAY_MS,
      payload: { event: { type: "text.delta", text: "old archived child turn 1" } },
    },
    {
      type: "session.event",
      streamId: "child_archived_20d",
      timestamp: NOW - 20 * DAY_MS,
      payload: { event: { type: "text.delta", text: "old archived child turn 2" } },
    },
  ]);

  // 3. Archived root session (>14d) with telemetry, heavy tool payload, legacy systemPrompt, and >4096 search doc
  await store.kv.set("session:root_archived_20d", {
    id: "root_archived_20d",
    archived: true,
    archivedAt: NOW - 20 * DAY_MS,
    systemPrompt: "legacy root prompt",
  });
  await store.events.appendBatch!([
    {
      type: "session.user_prompt",
      streamId: "root_archived_20d",
      timestamp: NOW - 20 * DAY_MS,
      payload: { text: "user prompt kept" },
    },
    {
      type: "session.event",
      streamId: "root_archived_20d",
      timestamp: NOW - 20 * DAY_MS,
      payload: { event: { type: "thinking.delta", text: "T".repeat(5000) } },
    },
    {
      type: "session.event",
      streamId: "root_archived_20d",
      timestamp: NOW - 20 * DAY_MS,
      payload: { event: { type: "usage", tokens: { inputTokens: 10 } } },
    },
    {
      type: "session.event",
      streamId: "root_archived_20d",
      timestamp: NOW - 20 * DAY_MS,
      payload: {
        event: { type: "tool.end", id: "tool_1", output: "O".repeat(8000) },
      },
    },
  ]);
  await store.sessionSearch.upsert({
    sessionId: "root_archived_20d",
    cwd: "/repo/mira",
    title: "Archived Root",
    recap: "Recap",
    content: "Z".repeat(9000),
    updatedAt: NOW - 20 * DAY_MS,
  });

  // 4. Fixed-rule expired rows (delivered inbox >7d, orphan stream, old autopilot event)
  const oldInbox = await store.inbox.insert({
    sessionId: "root_active",
    kind: "system.notice",
    sourceId: "sys",
    payload: { text: "old" },
    createdAt: NOW - 10 * DAY_MS,
  });
  await store.inbox.markDelivered([oldInbox.id], NOW - 9 * DAY_MS);

  await store.events.append({
    type: "session.event",
    streamId: "deleted_stream_orphan",
    timestamp: NOW - 3 * DAY_MS,
    payload: { event: { type: "text.delta", text: "orphan" } },
  });
  await store.autopilot.appendEvent!({
    cwd: "/repo",
    kind: "batch_started",
    actionable: false,
    batch: 1,
    createdAt: NOW - 45 * DAY_MS,
  });

  await store.close();

  // Backdate KV updated_at for orphan checks
  const raw = new DatabaseSync(dbPath);
  raw
    .prepare(
      "UPDATE kv_entries SET updated_at = ? WHERE key IN ('session:child_orphan_kv', 'session:child_archived_20d', 'prompt_blob:orphan', 'status.usage:child_expired')",
    )
    .run(NOW - 5 * DAY_MS);
  raw.close();

  return { tmpDir, dbPath };
}

describe("SqliteStore retention policy, compactStorage(prune:false), and reclaimableBytes", () => {
  it("omitted policy matches DEFAULT_STORAGE_RETENTION_POLICY exactly", async () => {
    const f1 = await seedRetentionFixture();
    const f2 = await seedRetentionFixture();
    try {
      const s1 = createSqliteStore({ filename: f1.dbPath });
      const s2 = createSqliteStore({ filename: f2.dbPath });
      const rDefault = s1.pruneStaleData(NOW);
      const rExplicit = s2.pruneStaleData(NOW, DEFAULT_STORAGE_RETENTION_POLICY);
      expect(rDefault).toEqual(rExplicit);
      expect(rDefault.agentsDeleted).toBe(2);
      expect(rDefault.subagentSessionsDeleted).toBe(3);
      expect(rDefault.subagentTranscriptEventsDeleted).toBe(2);
      expect(rDefault.archivedRootEventsPruned).toBe(2);
      expect(rDefault.archivedToolPayloadsTrimmed).toBe(1);
      await s1.close();
      await s2.close();
    } finally {
      fs.rmSync(f1.tmpDir, { recursive: true, force: true });
      fs.rmSync(f2.tmpDir, { recursive: true, force: true });
    }
  });

  for (const mode of ["prune", "compact"] as const) {
    it(`disabling subagentSessions keeps agents, child KV, orphan child KV, aux KV, and their event_log (${mode})`, async () => {
      const fx = await seedRetentionFixture();
      try {
        const store = createSqliteStore({ filename: fx.dbPath });
        const policy: StorageRetentionPolicy = {
          subagentSessions: { enabled: false, days: 14 },
          subagentTranscripts: { enabled: true, days: 2 },
          archivedTranscripts: { enabled: true, days: 14 },
        };
        const res =
          mode === "prune"
            ? store.pruneStaleData(NOW, policy)
            : store.compactStorage({ nowMs: NOW, policy }).pruned;

        expect(res.agentsDeleted).toBe(0);
        expect(res.subagentSessionsDeleted).toBeUndefined();
        // Other rules still ran
        expect(res.subagentTranscriptEventsDeleted).toBe(4);
        expect(res.archivedRootEventsPruned).toBe(2);

        // Neither expired agent nor orphan child nor their event_logs were deleted directly or indirectly
        expect(await store.agents.get("ag_expired")).toBeDefined();
        expect(await store.kv.get("session:child_expired")).toBeDefined();
        expect(await store.kv.get("status.usage:child_expired")).toBeDefined();
        expect(
          await store.events.read({ streamId: "child_expired" }),
        ).toHaveLength(1);
        expect(await store.kv.get("session:child_orphan_kv")).toBeDefined();
        expect(
          await store.events.read({ streamId: "child_orphan_kv" }),
        ).toHaveLength(1);

        // True non-subagent orphan stream was still cleaned
        expect(
          await store.events.read({ streamId: "deleted_stream_orphan" }),
        ).toHaveLength(0);

        await store.close();
      } finally {
        fs.rmSync(fx.tmpDir, { recursive: true, force: true });
      }
    });

    it(`disabling subagentTranscripts keeps archived child event_log even when agents expired and across repeated runs (${mode})`, async () => {
      const fx = await seedRetentionFixture();
      try {
        const store = createSqliteStore({ filename: fx.dbPath });
        const policy: StorageRetentionPolicy = {
          subagentSessions: { enabled: true, days: 14 },
          subagentTranscripts: { enabled: false, days: 2 },
          archivedTranscripts: { enabled: true, days: 14 },
        };
        const res =
          mode === "prune"
            ? store.pruneStaleData(NOW, policy)
            : store.compactStorage({ nowMs: NOW, policy }).pruned;

        expect(res.subagentTranscriptEventsDeleted).toBeUndefined();
        expect(
          await store.events.read({ streamId: "child_archived_5d" }),
        ).toHaveLength(2);
        // Critical C8 indirect path: archived 20d child whose `agents` row also expired (>14d)
        // must NOT lose its event_log via staleAgentChildren -> orphan event_log sweep.
        expect(
          await store.events.read({ streamId: "child_archived_20d" }),
        ).toHaveLength(2);
        // Legacy inline systemPrompt on archived children is preserved while subagentTranscripts is off.
        const child5dKv = await store.kv.get<Record<string, unknown>>(
          "session:child_archived_5d",
        );
        expect(child5dKv?.systemPrompt).toBe("legacy child prompt");
        const child20dKv = await store.kv.get<Record<string, unknown>>(
          "session:child_archived_20d",
        );
        expect(child20dKv?.systemPrompt).toBe("legacy expired archived child prompt");

        // Other rules still ran
        expect(res.agentsDeleted).toBe(2);
        expect(res.archivedRootEventsPruned).toBe(2);

        // Second run must ALSO keep child_archived_20d's event_log (no delayed orphan sweep).
        const res2 =
          mode === "prune"
            ? store.pruneStaleData(NOW + 2 * DAY_MS, policy)
            : store.compactStorage({ nowMs: NOW + 2 * DAY_MS, policy }).pruned;
        expect(res2.subagentTranscriptEventsDeleted).toBeUndefined();
        expect(
          await store.events.read({ streamId: "child_archived_20d" }),
        ).toHaveLength(2);

        await store.close();
      } finally {
        fs.rmSync(fx.tmpDir, { recursive: true, force: true });
      }
    });

    it(`disabling archivedTranscripts keeps telemetry, tool payloads, search docs, and legacy systemPrompt intact (${mode})`, async () => {
      const fx = await seedRetentionFixture();
      try {
        const store = createSqliteStore({ filename: fx.dbPath });
        const policy: StorageRetentionPolicy = {
          subagentSessions: { enabled: true, days: 14 },
          subagentTranscripts: { enabled: true, days: 2 },
          archivedTranscripts: { enabled: false, days: 14 },
        };
        const res =
          mode === "prune"
            ? store.pruneStaleData(NOW, policy)
            : store.compactStorage({ nowMs: NOW, policy }).pruned;

        expect(res.archivedRootEventsPruned).toBeUndefined();
        expect(res.archivedToolPayloadsTrimmed).toBeUndefined();

        const rootEvents = await store.events.read({
          streamId: "root_archived_20d",
        });
        expect(rootEvents).toHaveLength(4);
        const toolEv = rootEvents[3]!.payload as { event: { output: string } };
        expect(toolEv.event.output).toBe("O".repeat(8000));

        const docState = await store.sessionSearch.getDocState!(
          "root_archived_20d",
        );
        expect(docState?.content.length).toBe(9000);

        const rootKv = await store.kv.get<Record<string, unknown>>(
          "session:root_archived_20d",
        );
        expect(rootKv?.systemPrompt).toBe("legacy root prompt");

        // Other rules still ran
        expect(res.agentsDeleted).toBe(2);
        expect(res.subagentTranscriptEventsDeleted).toBe(2);

        await store.close();
      } finally {
        fs.rmSync(fx.tmpDir, { recursive: true, force: true });
      }
    });

    it(`respects custom retention days for each rule (${mode})`, async () => {
      const fx = await seedRetentionFixture();
      try {
        const store = createSqliteStore({ filename: fx.dbPath });
        const policy: StorageRetentionPolicy = {
          // Expired agent is 20d old -> kept under 30d threshold
          subagentSessions: { enabled: true, days: 30 },
          // Archived child is 5d old -> kept under 7d threshold
          subagentTranscripts: { enabled: true, days: 7 },
          // Archived root is 20d old -> kept under 30d threshold
          archivedTranscripts: { enabled: true, days: 30 },
        };
        const res =
          mode === "prune"
            ? store.pruneStaleData(NOW, policy)
            : store.compactStorage({ nowMs: NOW, policy }).pruned;

        expect(res.agentsDeleted).toBe(0);
        // 5d archived child kept under 7d threshold; 20d archived child pruned (2 events)
        expect(res.subagentTranscriptEventsDeleted).toBe(2);
        expect(res.archivedRootEventsPruned).toBeUndefined();
        expect(await store.agents.get("ag_expired")).toBeDefined();
        expect(
          await store.events.read({ streamId: "child_archived_5d" }),
        ).toHaveLength(2);
        expect(
          await store.events.read({ streamId: "child_archived_20d" }),
        ).toHaveLength(0);
        expect(
          await store.events.read({ streamId: "root_archived_20d" }),
        ).toHaveLength(4);

        await store.close();
      } finally {
        fs.rmSync(fx.tmpDir, { recursive: true, force: true });
      }
    });
  }

  it("compactStorage({ prune: false }) deletes zero rows across all tables", async () => {
    const fx = await seedRetentionFixture();
    try {
      const countRows = (dbPath: string) => {
        const raw = new DatabaseSync(dbPath);
        const counts = {
          kv: Number(
            (raw.prepare("SELECT COUNT(*) AS c FROM kv_entries").get() as { c: number }).c,
          ),
          events: Number(
            (raw.prepare("SELECT COUNT(*) AS c FROM event_log").get() as { c: number }).c,
          ),
          agents: Number(
            (raw.prepare("SELECT COUNT(*) AS c FROM agents").get() as { c: number }).c,
          ),
          inbox: Number(
            (raw.prepare("SELECT COUNT(*) AS c FROM session_inbox").get() as { c: number }).c,
          ),
          autopilot: Number(
            (raw.prepare("SELECT COUNT(*) AS c FROM autopilot_events").get() as { c: number }).c,
          ),
          searchLen: Number(
            (
              raw
                .prepare(
                  "SELECT length(content) AS len FROM session_search_docs WHERE session_id = 'root_archived_20d'",
                )
                .get() as { len: number }
            ).len,
          ),
        };
        raw.close();
        return counts;
      };

      const before = countRows(fx.dbPath);

      const store = createSqliteStore({ filename: fx.dbPath });
      const compacted = store.compactStorage({
        prune: false,
        vacuum: true,
        nowMs: NOW,
      });
      expect(compacted.vacuumed).toBe(true);
      expect(compacted.pruned).toEqual({
        inboxDeleted: 0,
        agentsDeleted: 0,
        orphanEventsDeleted: 0,
      });
      await store.close();

      const after = countRows(fx.dbPath);
      expect(after).toEqual(before);
    } finally {
      fs.rmSync(fx.tmpDir, { recursive: true, force: true });
    }
  });

  it("reclaimableBytes is read-only and reports freelist bytes before and after compaction", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-free-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store = createSqliteStore({ filename: dbPath });
      const big = "A".repeat(16_000);
      const batch = [];
      for (let i = 0; i < 60; i++) {
        batch.push({
          type: "session.event",
          streamId: "bulk_stream",
          timestamp: NOW,
          payload: { text: big },
        });
      }
      await store.events.appendBatch!(batch);
      await store.events.deleteFromSeq("bulk_stream", 1);

      const free1 = store.reclaimableBytes();
      const free2 = store.reclaimableBytes();
      expect(free1).toBeGreaterThan(200_000);
      expect(free2).toBe(free1);

      const compacted = store.compactStorage({ prune: false, vacuum: true });
      expect(compacted.vacuumed).toBe(true);
      expect(store.reclaimableBytes()).toBe(0);

      await store.close();
      expect(store.reclaimableBytes()).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
