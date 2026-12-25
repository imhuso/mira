import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

const temps: string[] = [];
const req = createRequire(import.meta.url);

interface RawSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
  };
  close(): void;
}

function openRawDb(dbFile: string): RawSqliteDb {
  if ("Bun" in globalThis) {
    const mod = req("bun:sqlite") as { Database: new (p: string) => RawSqliteDb };
    return new mod.Database(dbFile);
  }
  const mod = req("node:sqlite") as { DatabaseSync: new (p: string) => RawSqliteDb };
  return new mod.DatabaseSync(dbFile);
}

function readSchemaMeta(dbFile: string): { userVersion: number; columns: string[] } {
  const db = openRawDb(dbFile);
  try {
    const versionRow = db.prepare("PRAGMA user_version").get();
    const cols = db
      .prepare("PRAGMA table_info(autopilot_items)")
      .all()
      .map((row) => String(row.name));
    return { userVersion: Number(versionRow?.user_version ?? 0), columns: cols };
  } finally {
    db.close();
  }
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite autopilot_items skip_blockers_json persistence and v21 migrations", () => {
  it("persists and reloads structured skip blockers and userWait on a fresh v21 database", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-blockers-fresh-"));
    temps.push(dir);
    const dbFile = path.join(dir, "state.sqlite");

    const store1 = createSqliteStore({ filename: dbFile });
    await store1.autopilot.saveItem({
      cwd: "/tmp/proj",
      batch: 1,
      issueId: "github:20",
      title: "Blocked work",
      state: "skipped",
      skipReason: "blocked_by_dependencies",
      blockers: [
        { id: "12", title: "Base auth" },
        { id: "15" },
      ],
      retries: 0,
      finishedAt: 1_700_000_000_000,
    });
    await store1.autopilot.saveItem({
      cwd: "/tmp/proj",
      batch: 1,
      issueId: "github:21",
      title: "Waiting work",
      sessionId: "sess-21",
      state: "running",
      retries: 0,
      userWait: {
        since: 1_700_000_100_000,
        fingerprint: "ask:confirm-deploy",
        reminderCount: 1,
        lastRemindedAt: 1_700_001_900_000,
      },
    });
    await store1.close();

    const meta = readSchemaMeta(dbFile);
    expect(meta.userVersion).toBe(25);
    expect(meta.columns).toContain("skip_blockers_json");
    expect(meta.columns).toContain("user_wait_json");

    const store2 = createSqliteStore({ filename: dbFile });
    const loaded = await store2.autopilot.listItems("/tmp/proj");
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toMatchObject({
      issueId: "github:20",
      state: "skipped",
      skipReason: "blocked_by_dependencies",
      blockers: [
        { id: "12", title: "Base auth" },
        { id: "15" },
      ],
    });
    expect(loaded[1]).toMatchObject({
      issueId: "github:21",
      state: "running",
      userWait: {
        since: 1_700_000_100_000,
        fingerprint: "ask:confirm-deploy",
        reminderCount: 1,
        lastRemindedAt: 1_700_001_900_000,
      },
    });
    await store2.close();
  });

  it("migrates v20 database with only user_wait_json (main shape) to v21 while preserving existing rows and userWait", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-v20-main-"));
    temps.push(dir);
    const dbFile = path.join(dir, "state.sqlite");

    const existingUserWait = {
      since: 1_700_000_500_000,
      fingerprint: "approval:protected-branch||||main",
      reminderCount: 2,
      lastRemindedAt: 1_700_004_100_000,
    };

    const raw = openRawDb(dbFile);
    raw.exec(`
      CREATE TABLE autopilot_items (
        cwd TEXT NOT NULL,
        batch INTEGER NOT NULL,
        issue_id TEXT NOT NULL,
        title TEXT NOT NULL,
        session_id TEXT,
        model TEXT,
        model_reason TEXT,
        state TEXT NOT NULL,
        skip_reason TEXT,
        retries INTEGER NOT NULL DEFAULT 0,
        finished_at INTEGER,
        issue_snapshot_json TEXT,
        user_wait_json TEXT,
        PRIMARY KEY (cwd, batch, issue_id)
      );
      INSERT INTO autopilot_items (
        cwd, batch, issue_id, title, session_id, state, retries, user_wait_json
      ) VALUES (
        '/tmp/proj-v20-main',
        1,
        'github:101',
        'Existing waiting task',
        'sess-101',
        'running',
        1,
        '${JSON.stringify(existingUserWait)}'
      );
      PRAGMA user_version = 20;
    `);
    raw.close();

    const store1 = createSqliteStore({ filename: dbFile });
    const migratedItems = await store1.autopilot.listItems("/tmp/proj-v20-main");
    expect(migratedItems).toHaveLength(1);
    expect(migratedItems[0]).toMatchObject({
      cwd: "/tmp/proj-v20-main",
      batch: 1,
      issueId: "github:101",
      title: "Existing waiting task",
      sessionId: "sess-101",
      state: "running",
      retries: 1,
      userWait: existingUserWait,
    });
    expect(migratedItems[0]?.blockers).toBeUndefined();

    await store1.autopilot.saveItem({
      cwd: "/tmp/proj-v20-main",
      batch: 1,
      issueId: "github:102",
      title: "Dependency blocked task",
      state: "skipped",
      skipReason: "blocked_by_dependencies",
      blockers: [{ id: "99", title: "Prerequisite" }],
      retries: 0,
      finishedAt: 1_700_005_000_000,
    });
    await store1.close();

    const meta = readSchemaMeta(dbFile);
    expect(meta.userVersion).toBe(25);
    expect(meta.columns).toContain("user_wait_json");
    expect(meta.columns).toContain("skip_blockers_json");

    // Reopening at v21 is idempotent and preserves both columns.
    const store2 = createSqliteStore({ filename: dbFile });
    const reloaded = await store2.autopilot.listItems("/tmp/proj-v20-main");
    expect(reloaded).toHaveLength(2);
    expect(reloaded[0]?.userWait).toEqual(existingUserWait);
    expect(reloaded[1]?.blockers).toEqual([{ id: "99", title: "Prerequisite" }]);
    await store2.close();
  });

  it("migrates v20 database with only skip_blockers_json (legacy branch shape) to v21 while preserving blockers", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-v20-branch-"));
    temps.push(dir);
    const dbFile = path.join(dir, "state.sqlite");

    const existingBlockers = [{ id: "42", title: "Core migration" }];
    const raw = openRawDb(dbFile);
    raw.exec(`
      CREATE TABLE autopilot_items (
        cwd TEXT NOT NULL,
        batch INTEGER NOT NULL,
        issue_id TEXT NOT NULL,
        title TEXT NOT NULL,
        session_id TEXT,
        model TEXT,
        model_reason TEXT,
        state TEXT NOT NULL,
        skip_reason TEXT,
        skip_blockers_json TEXT,
        retries INTEGER NOT NULL DEFAULT 0,
        finished_at INTEGER,
        issue_snapshot_json TEXT,
        PRIMARY KEY (cwd, batch, issue_id)
      );
      INSERT INTO autopilot_items (
        cwd, batch, issue_id, title, state, skip_reason, skip_blockers_json, retries, finished_at
      ) VALUES (
        '/tmp/proj-v20-branch',
        2,
        'github:201',
        'Existing blocked task',
        'skipped',
        'blocked_by_dependencies',
        '${JSON.stringify(existingBlockers)}',
        0,
        1700006000000
      );
      PRAGMA user_version = 20;
    `);
    raw.close();

    const store1 = createSqliteStore({ filename: dbFile });
    const migratedItems = await store1.autopilot.listItems("/tmp/proj-v20-branch");
    expect(migratedItems).toHaveLength(1);
    expect(migratedItems[0]).toMatchObject({
      issueId: "github:201",
      state: "skipped",
      skipReason: "blocked_by_dependencies",
      blockers: existingBlockers,
    });
    expect(migratedItems[0]?.userWait).toBeUndefined();

    await store1.autopilot.saveItem({
      cwd: "/tmp/proj-v20-branch",
      batch: 2,
      issueId: "github:202",
      title: "Waiting task",
      sessionId: "sess-202",
      state: "running",
      retries: 0,
      userWait: {
        since: 1_700_007_000_000,
        fingerprint: "ask:pick-option",
        reminderCount: 0,
      },
    });
    await store1.close();

    const meta = readSchemaMeta(dbFile);
    expect(meta.userVersion).toBe(25);
    expect(meta.columns).toContain("user_wait_json");
    expect(meta.columns).toContain("skip_blockers_json");

    const store2 = createSqliteStore({ filename: dbFile });
    const reloaded = await store2.autopilot.listItems("/tmp/proj-v20-branch");
    expect(reloaded[0]?.blockers).toEqual(existingBlockers);
    expect(reloaded[1]?.userWait).toEqual({
      since: 1_700_007_000_000,
      fingerprint: "ask:pick-option",
      reminderCount: 0,
    });
    await store2.close();
  });

  it("migrates v19 database to v21 adding both user_wait_json and skip_blockers_json idempotently", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-v19-both-"));
    temps.push(dir);
    const dbFile = path.join(dir, "state.sqlite");

    const raw = openRawDb(dbFile);
    raw.exec(`
      CREATE TABLE autopilot_items (
        cwd TEXT NOT NULL,
        batch INTEGER NOT NULL,
        issue_id TEXT NOT NULL,
        title TEXT NOT NULL,
        session_id TEXT,
        model TEXT,
        model_reason TEXT,
        state TEXT NOT NULL,
        skip_reason TEXT,
        retries INTEGER NOT NULL DEFAULT 0,
        finished_at INTEGER,
        issue_snapshot_json TEXT,
        PRIMARY KEY (cwd, batch, issue_id)
      );
      INSERT INTO autopilot_items (
        cwd, batch, issue_id, title, session_id, state, retries
      ) VALUES ('/tmp/proj-v19', 1, 'github:301', 'Legacy task', 'sess-301', 'running', 0);
      PRAGMA user_version = 19;
    `);
    raw.close();

    const store1 = createSqliteStore({ filename: dbFile });
    const items = await store1.autopilot.listItems("/tmp/proj-v19");
    expect(items).toHaveLength(1);
    expect(items[0]?.issueId).toBe("github:301");
    await store1.close();

    const meta = readSchemaMeta(dbFile);
    expect(meta.userVersion).toBe(25);
    expect(meta.columns).toContain("user_wait_json");
    expect(meta.columns).toContain("skip_blockers_json");

    // Simulate re-running migration logic against an already-migrated schema.
    const rawAgain = openRawDb(dbFile);
    rawAgain.exec("PRAGMA user_version = 19;");
    rawAgain.close();

    const store2 = createSqliteStore({ filename: dbFile });
    const itemsAfterRerun = await store2.autopilot.listItems("/tmp/proj-v19");
    expect(itemsAfterRerun).toHaveLength(1);
    expect(itemsAfterRerun[0]?.issueId).toBe("github:301");
    await store2.close();
    expect(readSchemaMeta(dbFile).userVersion).toBe(25);
  });
});
