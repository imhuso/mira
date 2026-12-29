import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";
import { formatLocalDay } from "../src/usage-store.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-usage-store-"));
  dbPath = path.join(dir, "state.sqlite");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function localTs(year: number, month: number, day: number, hour: number, min = 0, sec = 0, ms = 0): number {
  return new Date(year, month - 1, day, hour, min, sec, ms).getTime();
}

describe("SqliteUsageStore", () => {
  it("tracks live usage events once across append, duplicate ids, batch append, and restart", async () => {
    const now = localTs(2026, 12, 29, 14, 0, 0);
    const store1 = createSqliteStore({ filename: dbPath });
    await store1.kv.set("session:s1", {
      id: "s1",
      title: "Refactor parser",
      projectCwd: "/repos/mira",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
    });

    const dupEvent = {
      id: "evt-usage-1",
      type: "session.event",
      streamId: "s1",
      timestamp: now,
      payload: {
        sessionId: "s1",
        event: {
          type: "usage",
          tokens: {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 500,
            cacheWriteTokens: 100,
            reasoningTokens: 50,
          },
          cost: 0.025,
        },
        usageMeta: {
          projectCwd: "/repos/mira",
          provider: "anthropic",
          model: "claude-sonnet-4",
          title: "Refactor parser",
        },
      },
    };
    await store1.events.append(dupEvent);
    // Duplicate delivery / rollbackUndo re-append with identical event id must not double count.
    await store1.events.append(dupEvent);
    await store1.events.appendBatch?.([
      {
        id: "evt-usage-2",
        type: "session.event",
        streamId: "s1",
        timestamp: now,
        payload: {
          sessionId: "s1",
          event: {
            type: "usage",
            tokens: { inputTokens: 400, outputTokens: 100 },
            cost: 0.01,
            background: true,
          },
          usageMeta: {
            projectCwd: "/repos/mira",
            provider: "anthropic",
            model: "claude-sonnet-4",
          },
        },
      },
      {
        id: "evt-text-1",
        type: "session.event",
        streamId: "s1",
        timestamp: now,
        payload: {
          sessionId: "s1",
          event: { type: "text.delta", text: "ignored" },
        },
      },
    ]);
    await store1.close();

    // Restart must preserve totals and not re-count persisted events.
    const store2 = createSqliteStore({ filename: dbPath });
    const step = store2.usage.backfillStep(100);
    expect(step.done).toBe(true);
    expect(step.ingestedEvents).toBe(0);

    const overview = store2.usage.getOverview({ range: "7d", nowMs: now });
    expect(overview.totals.inputTokens).toBe(1400);
    expect(overview.totals.outputTokens).toBe(300);
    expect(overview.totals.cacheReadTokens).toBe(500);
    expect(overview.totals.cacheWriteTokens).toBe(100);
    expect(overview.totals.reasoningTokens).toBe(50);
    // reasoningTokens is already inside outputTokens across runtimes.
    expect(overview.totals.totalTokens).toBe(2300);
    expect(overview.totals.knownCostUsd).toBeCloseTo(0.035, 6);
    expect(overview.totals.unpricedTokens).toBe(0);
    expect(overview.totals.unpricedEvents).toBe(0);
    expect(overview.totals.eventsCount).toBe(2);
    expect(overview.totals.backgroundEvents).toBe(1);
    expect(overview.sessions[0]?.title).toBe("Refactor parser");
    expect(overview.sessions[0]?.deleted).toBe(false);
    await store2.close();
  });

  it("tracks missing/invalid cost separately as unpriced instead of free", async () => {
    const now = localTs(2026, 12, 29, 10, 0, 0);
    const store = createSqliteStore({ filename: dbPath });
    await store.kv.set("session:s1", {
      id: "s1",
      title: "Mixed pricing",
      cwd: "/repos/app",
      model: { provider: "custom", id: "local-llm" },
    });
    await store.events.append({
      id: "u-priced",
      type: "session.event",
      streamId: "s1",
      timestamp: now,
      payload: {
        sessionId: "s1",
        event: {
          type: "usage",
          tokens: { inputTokens: 1000, outputTokens: 200 },
          cost: 0.02,
        },
      },
    });
    await store.events.append({
      id: "u-missing-cost",
      type: "session.event",
      streamId: "s1",
      timestamp: now,
      payload: {
        sessionId: "s1",
        event: {
          type: "usage",
          tokens: { inputTokens: 500, outputTokens: 300, cacheReadTokens: 200 },
        },
      },
    });
    await store.events.append({
      id: "u-negative-cost",
      type: "session.event",
      streamId: "s1",
      timestamp: now,
      payload: {
        sessionId: "s1",
        event: {
          type: "usage",
          tokens: { inputTokens: 100, outputTokens: 50 },
          cost: -1,
        },
      },
    });

    const overview = store.usage.getOverview({ range: "today", nowMs: now });
    expect(overview.totals.totalTokens).toBe(2350);
    expect(overview.totals.knownCostUsd).toBeCloseTo(0.02, 6);
    expect(overview.totals.unpricedTokens).toBe(1150);
    expect(overview.totals.unpricedEvents).toBe(2);
    expect(overview.totals.eventsCount).toBe(3);
    await store.close();
  });

  it("treats cost: 0 with tokens as unpriced for live writes, backfill, and mixed days", async () => {
    const now = localTs(2026, 12, 29, 11, 0, 0);

    // 1. Live write with only cost: 0 and tokens > 0.
    const liveOnlyStore = createSqliteStore({ filename: dbPath });
    await liveOnlyStore.events.append({
      id: "u-live-zero",
      type: "session.event",
      streamId: "s-zero",
      timestamp: now,
      payload: {
        sessionId: "s-zero",
        event: {
          type: "usage",
          tokens: { inputTokens: 800, outputTokens: 200 },
          cost: 0,
        },
        usageMeta: {
          projectCwd: "/repos/mira",
          provider: "custom",
          model: "unpriced-model",
          title: "Zero cost live",
        },
      },
    });
    const liveOnlyOverview = liveOnlyStore.usage.getOverview({ range: "today", nowMs: now });
    expect(liveOnlyOverview.totals.totalTokens).toBe(1000);
    expect(liveOnlyOverview.totals.knownCostUsd).toBe(0);
    expect(liveOnlyOverview.totals.unpricedTokens).toBe(1000);
    expect(liveOnlyOverview.totals.unpricedEvents).toBe(1);
    expect(liveOnlyOverview.totals.eventsCount).toBe(1);
    await liveOnlyStore.close();

    // 2 & 3. Historical backfill with cost: 0 mixed with a live cost > 0 event on the same day.
    const mixedDbPath = path.join(dir, "mixed-zero.sqlite");
    const seed = createSqliteStore({ filename: mixedDbPath });
    await seed.close();

    const raw = new DatabaseSync(mixedDbPath);
    raw.exec(`
      DROP TABLE IF EXISTS usage_daily;
      DROP TABLE IF EXISTS usage_sessions;
      DROP TABLE IF EXISTS usage_counted_events;
      DROP TABLE IF EXISTS usage_meta;
      DROP INDEX IF EXISTS idx_event_log_usage_seq;
      PRAGMA user_version = 25;
    `);
    raw
      .prepare("INSERT INTO kv_entries (key, value_json, updated_at) VALUES (?, ?, ?)")
      .run(
        "session:s-backfill",
        JSON.stringify({
          id: "s-backfill",
          title: "Backfill zero cost",
          projectCwd: "/repos/mira",
          model: { provider: "custom", id: "unpriced-model" },
        }),
        now,
      );
    raw
      .prepare(
        "INSERT INTO event_log (id, type, timestamp, stream_id, payload_json, event_kind) VALUES (?, 'session.event', ?, 's-backfill', ?, 'usage')",
      )
      .run(
        "u-hist-zero",
        now - 1000,
        JSON.stringify({
          sessionId: "s-backfill",
          event: {
            type: "usage",
            tokens: { inputTokens: 600, outputTokens: 150 },
            cost: 0,
          },
        }),
      );
    raw.close();

    const mixedStore = createSqliteStore({ filename: mixedDbPath });
    const step = mixedStore.usage.backfillStep(10);
    expect(step.done).toBe(true);
    expect(step.ingestedEvents).toBe(1);

    const afterBackfill = mixedStore.usage.getOverview({ range: "today", nowMs: now });
    expect(afterBackfill.totals.totalTokens).toBe(750);
    expect(afterBackfill.totals.knownCostUsd).toBe(0);
    expect(afterBackfill.totals.unpricedTokens).toBe(750);
    expect(afterBackfill.totals.unpricedEvents).toBe(1);

    // Same day adds a priced event (cost > 0) and another zero-cost event.
    await mixedStore.events.append({
      id: "u-live-priced",
      type: "session.event",
      streamId: "s-backfill",
      timestamp: now,
      payload: {
        sessionId: "s-backfill",
        event: {
          type: "usage",
          tokens: { inputTokens: 400, outputTokens: 100 },
          cost: 0.025,
        },
        usageMeta: {
          projectCwd: "/repos/mira",
          provider: "anthropic",
          model: "claude-sonnet-4",
          title: "Backfill zero cost",
        },
      },
    });
    await mixedStore.events.append({
      id: "u-live-zero-2",
      type: "session.event",
      streamId: "s-backfill",
      timestamp: now + 1000,
      payload: {
        sessionId: "s-backfill",
        event: {
          type: "usage",
          tokens: { inputTokens: 200, outputTokens: 50 },
          cost: 0,
        },
        usageMeta: {
          projectCwd: "/repos/mira",
          provider: "custom",
          model: "unpriced-model",
          title: "Backfill zero cost",
        },
      },
    });

    const mixedOverview = mixedStore.usage.getOverview({ range: "today", nowMs: now });
    expect(mixedOverview.totals.totalTokens).toBe(1500);
    expect(mixedOverview.totals.knownCostUsd).toBeCloseTo(0.025, 6);
    expect(mixedOverview.totals.unpricedTokens).toBe(1000);
    expect(mixedOverview.totals.unpricedEvents).toBe(2);
    expect(mixedOverview.totals.eventsCount).toBe(3);

    const todayBucket = mixedOverview.days.find((d) => d.day === formatLocalDay(now));
    expect(todayBucket?.totalTokens).toBe(1500);
    expect(todayBucket?.knownCostUsd).toBeCloseTo(0.025, 6);
    expect(todayBucket?.unpricedTokens).toBe(1000);
    expect(todayBucket?.unpricedEvents).toBe(2);
    await mixedStore.close();
  });

  it("buckets events by local calendar date across midnight", async () => {
    const beforeMidnight = localTs(2026, 12, 28, 23, 59, 59, 999);
    const afterMidnight = localTs(2026, 12, 29, 0, 0, 0, 0);
    const store = createSqliteStore({ filename: dbPath });
    await store.events.append({
      id: "u-before",
      type: "session.event",
      streamId: "s1",
      timestamp: beforeMidnight,
      payload: {
        sessionId: "s1",
        event: { type: "usage", tokens: { inputTokens: 100, outputTokens: 20 }, cost: 0.001 },
      },
    });
    await store.events.append({
      id: "u-after",
      type: "session.event",
      streamId: "s1",
      timestamp: afterMidnight,
      payload: {
        sessionId: "s1",
        event: { type: "usage", tokens: { inputTokens: 300, outputTokens: 40 }, cost: 0.002 },
      },
    });

    const todayOverview = store.usage.getOverview({ range: "today", nowMs: afterMidnight });
    expect(todayOverview.fromDay).toBe(formatLocalDay(afterMidnight));
    expect(todayOverview.totals.totalTokens).toBe(340);

    const weekOverview = store.usage.getOverview({ range: "7d", nowMs: afterMidnight });
    const dayBefore = weekOverview.days.find((d) => d.day === formatLocalDay(beforeMidnight));
    const dayAfter = weekOverview.days.find((d) => d.day === formatLocalDay(afterMidnight));
    expect(dayBefore?.totalTokens).toBe(120);
    expect(dayAfter?.totalTokens).toBe(340);
    await store.close();
  });

  it("preserves totals and saved title when a session is deleted or pruned", async () => {
    const now = localTs(2026, 12, 29, 12, 0, 0);
    const twentyDaysAgo = now - 20 * 24 * 60 * 60 * 1000;
    const store = createSqliteStore({ filename: dbPath });

    // Root session archived >14d ago (pruneStaleData deletes its usage events).
    await store.kv.set("session:root-old", {
      id: "root-old",
      title: "Archived migration",
      projectCwd: "/repos/mira",
      archived: true,
      archivedAt: twentyDaysAgo,
      model: { provider: "openai", id: "gpt-5" },
    });
    await store.events.append({
      id: "u-root-old",
      type: "session.event",
      streamId: "root-old",
      timestamp: now - 2 * 24 * 60 * 60 * 1000,
      payload: {
        sessionId: "root-old",
        event: { type: "usage", tokens: { inputTokens: 1000, outputTokens: 500 }, cost: 0.05 },
      },
    });

    // Subagent child session archived >2d ago (pruneStaleData deletes its events & KV).
    await store.kv.set("session:child-old", {
      id: "child-old",
      title: "Scout task",
      parentSessionId: "root-old",
      projectCwd: "/repos/mira",
      archived: true,
      archivedAt: twentyDaysAgo,
      model: { provider: "openai", id: "gpt-5-mini" },
    });
    await store.events.append({
      id: "u-child-old",
      type: "session.event",
      streamId: "child-old",
      timestamp: now - 1 * 24 * 60 * 60 * 1000,
      payload: {
        sessionId: "child-old",
        event: { type: "usage", tokens: { inputTokens: 600, outputTokens: 200 }, cost: 0.01 },
      },
    });

    // Explicitly deleted session.
    await store.kv.set("session:deleted-1", {
      id: "deleted-1",
      title: "Removed experiment",
      projectCwd: "/repos/lab",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
    });
    await store.events.append({
      id: "u-deleted-1",
      type: "session.event",
      streamId: "deleted-1",
      timestamp: now,
      payload: {
        sessionId: "deleted-1",
        event: { type: "usage", tokens: { inputTokens: 200, outputTokens: 100 }, cost: 0.005 },
      },
    });

    // Rename before delete so saved title tracks the latest known title.
    await store.kv.set("session:deleted-1", {
      id: "deleted-1",
      title: "Renamed before delete",
      projectCwd: "/repos/lab",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
    });

    const before = store.usage.getOverview({ range: "30d", nowMs: now });
    expect(before.totals.totalTokens).toBe(2600);
    expect(before.totals.knownCostUsd).toBeCloseTo(0.065, 6);

    await store.kv.delete("session:deleted-1");
    await store.events.deleteFromSeq("deleted-1", 0);
    store.pruneStaleData(now);

    const after = store.usage.getOverview({ range: "30d", nowMs: now });
    expect(after.totals.totalTokens).toBe(2600);
    expect(after.totals.knownCostUsd).toBeCloseTo(0.065, 6);
    const deletedEntry = after.sessions.find((s) => s.sessionId === "deleted-1");
    expect(deletedEntry?.deleted).toBe(true);
    expect(deletedEntry?.title).toBe("Renamed before delete");
    await store.close();
  });

  it("upgrades v25 databases additively, keeps min_reader_version unset, and resumes interrupted backfill without duplicating live writes", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.close();

    const now = localTs(2026, 12, 29, 15, 0, 0);
    const dayAgo = now - 24 * 60 * 60 * 1000;

    // Roll the file back to a v25 shape with retained historical usage events.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS usage_daily;
      DROP TABLE IF EXISTS usage_sessions;
      DROP TABLE IF EXISTS usage_counted_events;
      DROP TABLE IF EXISTS usage_meta;
      DROP INDEX IF EXISTS idx_event_log_usage_seq;
      PRAGMA user_version = 25;
    `);
    raw
      .prepare("INSERT INTO kv_entries (key, value_json, updated_at) VALUES (?, ?, ?)")
      .run(
        "session:hist-1",
        JSON.stringify({
          id: "hist-1",
          title: "Historical thread",
          projectCwd: "/repos/history",
          model: { provider: "magpie", id: "group/team-coder" },
        }),
        dayAgo,
      );
    const ins = raw.prepare(
      "INSERT INTO event_log (id, type, timestamp, stream_id, payload_json, event_kind) VALUES (?, 'session.event', ?, 'hist-1', ?, ?)",
    );
    ins.run(
      "hist-mr-1",
      dayAgo,
      JSON.stringify({
        sessionId: "hist-1",
        event: { type: "model.resolved", servedModel: "claude-opus-4", via: "group/team-coder" },
      }),
      "model.resolved",
    );
    for (let i = 1; i <= 5; i++) {
      ins.run(
        `hist-u-${i}`,
        dayAgo + i * 1000,
        JSON.stringify({
          sessionId: "hist-1",
          event: { type: "usage", tokens: { inputTokens: 100, outputTokens: 50 }, cost: 0.01 },
        }),
        "usage",
      );
    }
    raw.close();

    // Open upgraded v26 store: additive migration must not set min_reader_version.
    const store1 = createSqliteStore({ filename: dbPath });
    const rawCheck = new DatabaseSync(dbPath);
    expect(Number((rawCheck.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(26);
    const hasMinReader = rawCheck
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_meta'")
      .get();
    if (hasMinReader) {
      const minReader = rawCheck
        .prepare("SELECT value FROM store_meta WHERE key = 'min_reader_version'")
        .get();
      expect(minReader).toBeUndefined();
    }
    rawCheck.close();

    // Partial backfill (first 2 historical rows).
    const step1 = store1.usage.backfillStep(2);
    expect(step1.done).toBe(false);
    expect(step1.ingestedEvents).toBe(2);

    // Concurrent live write happens mid-backfill (seq > watermark).
    await store1.events.append({
      id: "live-u-1",
      type: "session.event",
      streamId: "hist-1",
      timestamp: now,
      payload: {
        sessionId: "hist-1",
        event: { type: "usage", tokens: { inputTokens: 1000, outputTokens: 200 }, cost: 0.1 },
        usageMeta: {
          projectCwd: "/repos/history",
          provider: "anthropic",
          model: "claude-sonnet-4",
          title: "Historical thread",
        },
      },
    });
    await store1.close();

    // Reopen (simulating restart after interruption) and finish backfill.
    const store2 = createSqliteStore({ filename: dbPath });
    const step2 = store2.usage.backfillStep(10);
    expect(step2.done).toBe(true);
    expect(step2.ingestedEvents).toBe(3);

    const overview = store2.usage.getOverview({ range: "7d", nowMs: now });
    // 5 historical * 150 + 1 live * 1200 = 1950
    expect(overview.totals.totalTokens).toBe(1950);
    expect(overview.totals.knownCostUsd).toBeCloseTo(0.15, 6);
    expect(overview.totals.eventsCount).toBe(6);
    expect(overview.earliestDataDay).toBe(formatLocalDay(dayAgo));
    expect(overview.completeSinceDay).toBe(formatLocalDay(Date.now()));
    expect(overview.models.map((m) => `${m.modelSource}/${m.model}`)).toEqual(
      expect.arrayContaining(["anthropic/claude-sonnet-4", "magpie/claude-opus-4"]),
    );
    await store2.close();
  });

  it("caps rankings by limit and reports total counts", async () => {
    const now = localTs(2026, 12, 29, 12, 0, 0);
    const store = createSqliteStore({ filename: dbPath });
    for (let i = 1; i <= 4; i++) {
      await store.events.append({
        id: `u-lim-${i}`,
        type: "session.event",
        streamId: `s-${i}`,
        timestamp: now,
        payload: {
          sessionId: `s-${i}`,
          event: {
            type: "usage",
            tokens: { inputTokens: i * 100, outputTokens: 0 },
            cost: i * 0.01,
          },
          usageMeta: {
            projectCwd: `/repos/p${i}`,
            provider: "anthropic",
            model: `m-${i}`,
            title: `Thread ${i}`,
          },
        },
      });
    }
    const overview = store.usage.getOverview({ range: "today", limit: 2, nowMs: now });
    expect(overview.projects).toHaveLength(2);
    expect(overview.models).toHaveLength(2);
    expect(overview.sessions).toHaveLength(2);
    expect(overview.totalProjectCount).toBe(4);
    expect(overview.totalModelCount).toBe(4);
    expect(overview.totalSessionCount).toBe(4);
    expect(overview.sessions[0]?.sessionId).toBe("s-4");
    await store.close();
  });

  it("retries failed migration step cleanly without double counting", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DELETE FROM usage_meta;
      DELETE FROM usage_daily;
      DELETE FROM usage_sessions;
      DELETE FROM usage_counted_events;
      CREATE TRIGGER usage_meta_block_insert
      BEFORE INSERT ON usage_meta
      BEGIN
        SELECT RAISE(ABORT, 'simulated usage_meta failure');
      END;
      PRAGMA user_version = 25;
    `);
    raw.close();

    // usage_meta_init fails -> keeps user_version at 25 and retries cleanly once resolved.
    expect(() => createSqliteStore({ filename: dbPath })).toThrow(/simulated usage_meta failure/);

    const afterFail = new DatabaseSync(dbPath);
    expect(
      Number((afterFail.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
    ).toBe(25);
    afterFail.exec("DROP TRIGGER usage_meta_block_insert;");
    afterFail.close();

    const retry = createSqliteStore({ filename: dbPath });
    await retry.close();

    const afterRetry = new DatabaseSync(dbPath);
    expect(
      Number((afterRetry.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
    ).toBe(26);
    afterRetry.close();
  });

  it("holds off pruning pre-watermark usage events and child session metadata until backfill completes", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.close();

    const now = localTs(2026, 12, 29, 15, 0, 0);
    const twentyDaysAgo = now - 20 * 24 * 60 * 60 * 1000;

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS usage_daily;
      DROP TABLE IF EXISTS usage_sessions;
      DROP TABLE IF EXISTS usage_counted_events;
      DROP TABLE IF EXISTS usage_meta;
      DROP INDEX IF EXISTS idx_event_log_usage_seq;
      PRAGMA user_version = 25;
    `);
    const insKv = raw.prepare(
      "INSERT INTO kv_entries (key, value_json, updated_at) VALUES (?, ?, ?)",
    );
    insKv.run(
      "session:root-arch",
      JSON.stringify({
        id: "root-arch",
        title: "Old root thread",
        projectCwd: "/repos/mira",
        archived: true,
        archivedAt: twentyDaysAgo,
        model: { provider: "magpie", id: "group/coder" },
      }),
      twentyDaysAgo,
    );
    insKv.run(
      "session:child-arch",
      JSON.stringify({
        id: "child-arch",
        title: "Old child scout",
        parentSessionId: "root-arch",
        projectCwd: "/repos/mira",
        archived: true,
        archivedAt: twentyDaysAgo,
        model: { provider: "anthropic", id: "claude-sonnet-4" },
      }),
      twentyDaysAgo,
    );
    const insEv = raw.prepare(
      "INSERT INTO event_log (id, type, timestamp, stream_id, payload_json, event_kind) VALUES (?, 'session.event', ?, ?, ?, ?)",
    );
    insEv.run(
      "mr-root",
      now - 2 * 24 * 60 * 60 * 1000,
      "root-arch",
      JSON.stringify({
        sessionId: "root-arch",
        event: { type: "model.resolved", servedModel: "claude-opus-4", via: "group/coder" },
      }),
      "model.resolved",
    );
    insEv.run(
      "u-root",
      now - 2 * 24 * 60 * 60 * 1000,
      "root-arch",
      JSON.stringify({
        sessionId: "root-arch",
        event: { type: "usage", tokens: { inputTokens: 800, outputTokens: 200 }, cost: 0.04 },
      }),
      "usage",
    );
    insEv.run(
      "u-child",
      now - 1 * 24 * 60 * 60 * 1000,
      "child-arch",
      JSON.stringify({
        sessionId: "child-arch",
        event: { type: "usage", tokens: { inputTokens: 500, outputTokens: 100 }, cost: 0.02 },
      }),
      "usage",
    );
    raw.close();

    const store = createSqliteStore({ filename: dbPath });
    expect(store.usage.getBackfillStatus().done).toBe(false);

    // Pruning while backfill is pending must preserve pre-watermark usage, model.resolved, and child KV.
    const pendingPrune = store.pruneStaleData(now);
    expect(pendingPrune.archivedRootEventsPruned ?? 0).toBe(0);
    expect(pendingPrune.subagentSessionsDeleted ?? 0).toBe(0);
    expect(pendingPrune.subagentTranscriptEventsDeleted ?? 0).toBe(0);
    expect(await store.kv.get("session:child-arch")).toBeDefined();

    // Exact batch boundary (2 usage events, limit 2) completes immediately in one step.
    const step = store.usage.backfillStep(2);
    expect(step.done).toBe(true);
    expect(step.ingestedEvents).toBe(2);

    const beforePrune = store.usage.getOverview({ range: "7d", nowMs: now });
    expect(beforePrune.totals.totalTokens).toBe(1600);
    expect(beforePrune.models.map((m) => `${m.modelSource}/${m.model}`)).toEqual(
      expect.arrayContaining(["magpie/claude-opus-4", "anthropic/claude-sonnet-4"]),
    );

    // Once backfill finishes, pruning cleans up old usage events & child KV while totals stay unchanged.
    store.pruneStaleData(now);
    expect(await store.kv.get("session:child-arch")).toBeUndefined();
    const afterPrune = store.usage.getOverview({ range: "7d", nowMs: now });
    expect(afterPrune.totals.totalTokens).toBe(1600);
    expect(afterPrune.totals.knownCostUsd).toBeCloseTo(0.06, 6);
    const childRow = afterPrune.sessions.find((s) => s.sessionId === "child-arch");
    expect(childRow?.title).toBe("Old child scout");
    expect(childRow?.deleted).toBe(true);
    await store.close();
  });

  it("does not double count rollback-undo re-appends after deleteFromSeq", async () => {
    const now = localTs(2026, 12, 29, 13, 0, 0);
    const store = createSqliteStore({ filename: dbPath });
    const ev = {
      id: "u-undo-1",
      type: "session.event",
      streamId: "s-undo",
      timestamp: now,
      payload: {
        sessionId: "s-undo",
        event: { type: "usage", tokens: { inputTokens: 600, outputTokens: 150 }, cost: 0.03 },
        usageMeta: {
          projectCwd: "/repos/mira",
          provider: "anthropic",
          model: "claude-sonnet-4",
          title: "Undo test",
        },
      },
    };
    const appended = await store.events.append(ev);
    await store.events.deleteFromSeq("s-undo", appended.seq);
    // rollbackUndo re-appends the original event with the same `id`.
    await store.events.appendBatch?.([ev]);

    const overview = store.usage.getOverview({ range: "today", nowMs: now });
    expect(overview.totals.totalTokens).toBe(750);
    expect(overview.totals.knownCostUsd).toBeCloseTo(0.03, 6);
    expect(overview.totals.eventsCount).toBe(1);
    await store.close();
  });
});
