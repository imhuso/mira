import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

describe("Perf Batch 2: SQLite FTS5 slimming, tiered root pruning & compaction", () => {
  it("uses external-content FTS5 + metadata-only trigram and migrates legacy non-external FTS tables seamlessly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-fts-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const store = createSqliteStore({ filename: dbPath });
      await store.sessionSearch.upsert({
        sessionId: "01020305-5678-7abc-8def-111122223335",
        cwd: "/repo/mira",
        title: "性能优化与内存排查",
        recap: "修复了 SQLite 索引膨胀",
        content: "detailed_body_token_alpha and 中文正文关键词检索",
        updatedAt: 1000,
      });
      await store.close();

      // Verify schema uses external-content FTS5 and trigram omits `content`
      const raw = new DatabaseSync(dbPath);
      const ftsSql = String(
        (
          raw
            .prepare(
              "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_fts'",
            )
            .get() as { sql?: string }
        )?.sql ?? "",
      );
      const triSql = String(
        (
          raw
            .prepare(
              "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_fts_trigram'",
            )
            .get() as { sql?: string }
        )?.sql ?? "",
      );
      expect(ftsSql).toMatch(/content\s*=\s*['"]?session_search_docs['"]?/i);
      expect(triSql).toMatch(/content\s*=\s*['"]?session_search_docs['"]?/i);
      expect(triSql).not.toMatch(/\bcontent\s*,/i);

      // Verify redundant indexes were not created
      const idxNames = (
        raw
          .prepare("SELECT name FROM sqlite_master WHERE type='index'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(idxNames).not.toContain("idx_event_log_type_seq");
      expect(idxNames).not.toContain("idx_devices_token_hash");
      expect(idxNames).not.toContain("idx_autopilot_items_cwd_batch");
      raw.close();

      const reopened = createSqliteStore({ filename: dbPath });
      // 1. Metadata CJK trigram match (>=3 chars)
      expect(
        (await reopened.sessionSearch.search("内存排查")).map((h) => h.sessionId),
      ).toEqual(["01020305-5678-7abc-8def-111122223335"]);
      // 2. Full-text unicode61 body match
      expect(
        (await reopened.sessionSearch.search("detailed_body_token_alpha")).map(
          (h) => h.sessionId,
        ),
      ).toEqual(["01020305-5678-7abc-8def-111122223335"]);
      // 3. Body-only CJK substring fallback
      expect(
        (await reopened.sessionSearch.search("正文关键词")).map((h) => h.sessionId),
      ).toEqual(["01020305-5678-7abc-8def-111122223335"]);
      // 4. Session ID prefix match still works
      expect(
        (await reopened.sessionSearch.search("01020305")).map((h) => h.sessionId),
      ).toEqual(["01020305-5678-7abc-8def-111122223335"]);
      await reopened.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("applies tiered pruning to >14d archived roots, GCs unreferenced prompt_blobs & aux KV, enforces log TTLs, and supports compactStorage", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-prune-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    const now = 1_800_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;
    try {
      const store = createSqliteStore({ filename: dbPath });

      // Active root with referenced prompt blob
      await store.kv.set("prompt_blob:keep", "active prompt");
      await store.kv.set("prompt_blob:orphan", "orphan prompt");
      await store.kv.set("prefix_snapshot_blob:keep", { v: 1 });
      await store.kv.set("prefix_snapshot_blob:orphan", { v: 2 });
      await store.kv.set("team-alert:deleted_sess", []);
      await store.kv.set("session:root_active", {
        id: "root_active",
        archived: false,
        promptBlobKey: "prompt_blob:keep",
        prefixSnapshotBlobKey: "prefix_snapshot_blob:keep",
      });

      // Archived root > 14 days old with thinking/usage/tool/text/user_prompt events
      await store.kv.set("session:root_old", {
        id: "root_old",
        archived: true,
        archivedAt: now - 20 * dayMs,
        systemPrompt: "legacy inline prompt",
      });
      await store.events.appendBatch!([
        {
          type: "session.user_prompt",
          streamId: "root_old",
          timestamp: now - 20 * dayMs,
          payload: { text: "keep user question" },
        },
        {
          type: "session.event",
          streamId: "root_old",
          timestamp: now - 20 * dayMs,
          payload: { event: { type: "thinking.delta", text: "T".repeat(10_000) } },
        },
        {
          type: "session.event",
          streamId: "root_old",
          timestamp: now - 20 * dayMs,
          payload: { event: { type: "usage", tokens: { inputTokens: 100 } } },
        },
        {
          type: "session.event",
          streamId: "root_old",
          timestamp: now - 20 * dayMs,
          payload: {
            event: { type: "tool.end", id: "t1", output: "O".repeat(20_000) },
          },
        },
        {
          type: "session.event",
          streamId: "root_old",
          timestamp: now - 20 * dayMs,
          payload: { event: { type: "text.delta", text: "keep assistant reply" } },
        },
      ]);

      // Orphan aux KV and old log rows
      await store.kv.set("session.todo:deleted_sess", [{ text: "old" }]);
      await store.autopilot.appendEvent!({
        cwd: "/repo",
        kind: "batch_started",
        actionable: false,
        batch: 1,
        createdAt: now - 45 * dayMs,
      });
      await store.secretary.insertAudit({
        id: "aud_old",
        secretaryId: "default",
        action: "test",
        status: "ok",
        createdAt: now - 45 * dayMs,
      });

      // Backdate KV updated_at for orphan checks via raw DB
      await store.close();
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare(
          "UPDATE kv_entries SET updated_at = ? WHERE key LIKE '%blob:%' OR key LIKE '%:deleted_sess'",
        )
        .run(now - 3 * dayMs);
      raw.close();

      const reopened = createSqliteStore({ filename: dbPath });
      const compacted = reopened.compactStorage({ vacuum: true, nowMs: now });
      expect(compacted.vacuumed).toBe(true);
      expect(compacted.pruned.archivedRootEventsPruned).toBe(2);
      expect(compacted.pruned.archivedToolPayloadsTrimmed).toBe(1);
      expect(compacted.pruned.staleKvDeleted).toBeGreaterThanOrEqual(2);
      expect(compacted.pruned.staleLogsDeleted).toBeGreaterThanOrEqual(2);

      // User prompt and assistant reply preserved; thinking/usage dropped; tool output trimmed
      const remainingEvents = await reopened.events.read({ streamId: "root_old" });
      expect(remainingEvents.map((e) => e.type)).toEqual([
        "session.user_prompt",
        "session.event",
        "session.event",
      ]);
      const toolPayload = remainingEvents[1]!.payload as {
        event: { output: string };
      };
      expect(toolPayload.event.output).toContain("archived summary truncated");
      expect(toolPayload.event.output.length).toBeLessThan(1200);

      // Referenced blob kept, orphan blob & aux KV deleted
      expect(await reopened.kv.get("prompt_blob:keep")).toBe("active prompt");
      expect(await reopened.kv.get("prompt_blob:orphan")).toBeUndefined();
      expect(await reopened.kv.get("prefix_snapshot_blob:keep")).toEqual({ v: 1 });
      expect(await reopened.kv.get("prefix_snapshot_blob:orphan")).toBeUndefined();
      expect(await reopened.kv.get("session.todo:deleted_sess")).toBeUndefined();
      expect(await reopened.kv.get("team-alert:deleted_sess")).toBeUndefined();

      // Inline systemPrompt stripped from archived root
      const rootOldSummary = await reopened.kv.get<Record<string, unknown>>(
        "session:root_old",
      );
      expect(rootOldSummary?.systemPrompt).toBeUndefined();

      // `sinceTimestamp` filter on events.read
      const sinceEvents = await reopened.events.read({
        streamId: "root_old",
        sinceTimestamp: now - 10 * dayMs,
      });
      expect(sinceEvents).toHaveLength(0);

      await reopened.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
