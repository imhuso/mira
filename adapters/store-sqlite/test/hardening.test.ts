import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-harden-"));
  tempDirs.push(dir);
  return path.join(dir, "state.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SqliteStore hardening", () => {
  it("allocates unique sequential autopilot event seqs under concurrent appendEvent calls", async () => {
    const dbPath = makeTempDb();
    const store = createSqliteStore({ filename: dbPath });
    try {
      expect(store.autopilot.appendEvent).toBeDefined();
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          store.autopilot.appendEvent!({
            cwd: "/tmp/repo-a",
            kind: "batch_started",
            actionable: false,
            batch: 1,
            title: `ev-${idx}`,
            createdAt: 1_700_000_000_000 + idx,
          }),
        ),
      );
      const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
      expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    } finally {
      store.close();
    }
  });

  it("creates new maintenance/query indexes and drops redundant usage_daily indexes on v26->v27 upgrade", () => {
    const dbPath = makeTempDb();
    // Create a store, then simulate a v26 database with the two legacy redundant indexes.
    const initial = createSqliteStore({ filename: dbPath });
    initial.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE INDEX IF NOT EXISTS idx_usage_daily_day ON usage_daily (day);
      CREATE INDEX IF NOT EXISTS idx_usage_daily_day_session ON usage_daily (day, session_id);
      DROP INDEX IF EXISTS idx_usage_counted_events_counted_at;
      DROP INDEX IF EXISTS idx_autopilot_events_created_at;
      DROP INDEX IF EXISTS idx_secretary_audit_created_at;
      DROP INDEX IF EXISTS idx_automation_seen_first_seen_at;
      DROP INDEX IF EXISTS idx_secretary_notes_secretary_created;
      DROP INDEX IF EXISTS idx_secretary_grants_secretary_created;
      DROP INDEX IF EXISTS idx_unattended_ledger_delivery_state;
      PRAGMA user_version = 26;
    `);
    raw.close();

    const upgraded = createSqliteStore({ filename: dbPath });
    upgraded.close();

    const check = new DatabaseSync(dbPath);
    const indexes = new Set(
      (
        check
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    const userVersion = Number(
      (check.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
    );
    check.close();

    expect(userVersion).toBe(27);
    expect(indexes.has("idx_usage_daily_day")).toBe(false);
    expect(indexes.has("idx_usage_daily_day_session")).toBe(false);
    expect(indexes.has("idx_usage_counted_events_counted_at")).toBe(true);
    expect(indexes.has("idx_autopilot_events_created_at")).toBe(true);
    expect(indexes.has("idx_secretary_audit_created_at")).toBe(true);
    expect(indexes.has("idx_automation_seen_first_seen_at")).toBe(true);
    expect(indexes.has("idx_secretary_notes_secretary_created")).toBe(true);
    expect(indexes.has("idx_secretary_grants_secretary_created")).toBe(true);
    expect(indexes.has("idx_unattended_ledger_delivery_state")).toBe(true);
  });
});
