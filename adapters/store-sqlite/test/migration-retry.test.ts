import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteStore } from "../src/index.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-migration-retry-"));
  dbPath = path.join(dir, "state.sqlite");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function readUserVersion(file = dbPath): number {
  const raw = new DatabaseSync(file);
  try {
    return Number(
      (raw.prepare("PRAGMA user_version").get() as { user_version?: number })
        ?.user_version ?? 0,
    );
  } finally {
    raw.close();
  }
}

function listColumns(table: string, file = dbPath): string[] {
  const raw = new DatabaseSync(file);
  try {
    return (
      raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    ).map((c) => c.name);
  } finally {
    raw.close();
  }
}

function listIndexes(file = dbPath): string[] {
  const raw = new DatabaseSync(file);
  try {
    return (
      raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
  } finally {
    raw.close();
  }
}

function execRaw(sql: string, file = dbPath): void {
  const raw = new DatabaseSync(file);
  try {
    raw.exec(sql);
  } finally {
    raw.close();
  }
}

function runStoreOpenInChild(
  file: string,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      "bun",
      [
        "-e",
        `import { createSqliteStore } from ${JSON.stringify(
          path.resolve(import.meta.dirname, "../src/index.ts"),
        )}; const store = createSqliteStore({ filename: ${JSON.stringify(
          file,
        )} }); await store.close();`,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("SQLite schema migration retry and repair", () => {
  it("rolls back a failing critical step, keeps user_version unchanged, preserves rows, and retries cleanly", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:keep", { id: "keep", title: "Preserve me" });
    await seed.close();

    const compressed = Buffer.concat([
      Buffer.from([0x4d, 0x5a, 0x01]),
      deflateRawSync(JSON.stringify({ event: { type: "tool.end", ok: true } })),
    ]);

    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP INDEX IF EXISTS idx_event_log_stream_kind_seq;");
    raw.exec("DROP INDEX IF EXISTS idx_event_log_usage_seq;");
    raw.exec("ALTER TABLE event_log DROP COLUMN event_kind;");
    raw
      .prepare(
        "INSERT INTO event_log (id, type, timestamp, stream_id, payload_json) VALUES (?, 'session.event', 100, 's1', ?)",
      )
      .run("e-plain", JSON.stringify({ event: { type: "text.delta", text: "hi" } }));
    raw
      .prepare(
        "INSERT INTO event_log (id, type, timestamp, stream_id, payload_json) VALUES (?, 'session.event', 101, 's1', ?)",
      )
      .run("e-blob", compressed);
    raw
      .prepare(
        "INSERT INTO event_log (id, type, timestamp, stream_id, payload_json) VALUES (?, 'session.event', 102, 's1', ?)",
      )
      .run("e-bad", "{not-json");
    raw.exec(`
      CREATE TRIGGER fail_event_log_update
      BEFORE UPDATE ON event_log
      BEGIN
        SELECT RAISE(ABORT, 'simulated disk error on event_log');
      END;
      PRAGMA user_version = 24;
    `);
    raw.close();

    expect(() => createSqliteStore({ filename: dbPath })).toThrow(
      /Failed to upgrade database.*event_log.*simulated disk error.*not deleted or reset/i,
    );
    // Version and partial column addition must both be rolled back.
    expect(readUserVersion()).toBe(24);
    expect(listColumns("event_log")).not.toContain("event_kind");

    // Existing rows survive the failed update.
    const checkRaw = new DatabaseSync(dbPath);
    const countBefore = Number(
      (checkRaw.prepare("SELECT COUNT(*) AS n FROM event_log").get() as { n: number })
        .n,
    );
    checkRaw.exec("DROP TRIGGER fail_event_log_update;");
    checkRaw.close();
    expect(countBefore).toBe(3);

    // Next startup retries and completes the upgrade, including plain & compressed event_kind backfill.
    const recovered = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(listColumns("event_log")).toContain("event_kind");
    expect(listIndexes()).toContain("idx_event_log_stream_kind_seq");
    expect(await recovered.kv.get("session:keep")).toEqual({
      id: "keep",
      title: "Preserve me",
    });
    const textEvents = await recovered.events.read({
      streamId: "s1",
      eventKinds: ["text.delta"],
    });
    const blobEvents = await recovered.events.read({
      streamId: "s1",
      eventKinds: ["tool.end"],
    });
    expect(textEvents.map((e) => e.id)).toEqual(["e-plain"]);
    expect(blobEvents.map((e) => e.id)).toEqual(["e-blob"]);
    await recovered.close();

    const afterRaw = new DatabaseSync(dbPath);
    const badRow = afterRaw
      .prepare("SELECT event_kind FROM event_log WHERE id = 'e-bad'")
      .get() as { event_kind: string | null };
    afterRaw.close();
    expect(badRow.event_kind).toBeNull();
  });

  it("rolls back legacy autopilot_items rebuild on failure and ignores a stale autopilot_items_v8 table", async () => {
    execRaw(`
      CREATE TABLE autopilot_items (
        cwd TEXT NOT NULL,
        batch INTEGER NOT NULL,
        issue_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        session_id TEXT,
        model TEXT,
        model_reason TEXT,
        state TEXT NOT NULL,
        skip_reason TEXT,
        retries INTEGER NOT NULL DEFAULT 0,
        finished_at INTEGER,
        PRIMARY KEY (cwd, batch, issue_number)
      );
      INSERT INTO autopilot_items (cwd, batch, issue_number, title, state, retries)
      VALUES ('/repo/a', 1, 12, 'Legacy issue', 'running', 0);
      -- Simulate a leftover table from an older interrupted upgrade.
      CREATE TABLE autopilot_items_v8 (stale INTEGER);
      -- Block the rebuild temp table name with an existing table, then remove it.
      CREATE TABLE autopilot_items_v8_tmp (blocker INTEGER);
      PRAGMA user_version = 7;
    `);

    expect(() => createSqliteStore({ filename: dbPath })).toThrow(
      /Failed to upgrade database.*autopilot_items_v8.*not deleted or reset/i,
    );
    expect(readUserVersion()).toBe(7);
    expect(listColumns("autopilot_items")).toContain("issue_number");

    execRaw("DROP TABLE autopilot_items_v8_tmp;");
    const store = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(listColumns("autopilot_items")).not.toContain("issue_number");
    expect(listColumns("autopilot_items")).toContain("issue_id");
    expect(await store.autopilot.listItems("/repo/a")).toMatchObject([
      {
        cwd: "/repo/a",
        batch: 1,
        issueId: "github:12",
        title: "Legacy issue",
        state: "running",
      },
    ]);
    await store.close();
  });

  it("keeps user_version unchanged with a warning when a non-critical step fails, then finishes on next start", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seed = createSqliteStore({ filename: dbPath });
    await seed.unattended.insertLedger({
      id: "ul-1",
      repoRoot: "/repo",
      sessionId: "s1",
      kind: "decision",
      summary: "Keep decision",
      source: "lead",
      resolved: false,
      createdAt: 1000,
    });
    await seed.unattended.insertLedger({
      id: "ul-2",
      repoRoot: "/repo",
      sessionId: "s1",
      kind: "decision",
      summary: "Dup key",
      source: "lead",
      resolved: false,
      createdAt: 1001,
    });
    await seed.close();

    execRaw(`
      DROP INDEX idx_unattended_ledger_event_key;
      UPDATE unattended_ledger SET event_key = 'dup-key';
      PRAGMA user_version = 24;
    `);

    const degraded = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(24);
    expect(listIndexes()).not.toContain("idx_unattended_ledger_event_key");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/idx_unattended_ledger_event_key.*Keeping schema version at 24.*not deleted or reset/i),
    );
    expect(await degraded.unattended.getLedger("ul-1")).toMatchObject({
      summary: "Keep decision",
    });
    await degraded.close();

    execRaw("UPDATE unattended_ledger SET event_key = NULL;");
    const fixed = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(listIndexes()).toContain("idx_unattended_ledger_event_key");
    expect(await fixed.unattended.getLedger("ul-1")).toMatchObject({
      summary: "Keep decision",
    });
    await fixed.close();
  });

  it("repairs a database already marked at the latest version when columns or indexes are missing", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.agents.upsert({
      id: "a1",
      name: "worker",
      parentSessionId: "p1",
      role: "coder",
      status: "idle",
      assignment: "work",
      requestCount: 1,
      tokens: 10,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 100,
      lastActivityAt: 100,
      depth: 1,
    });
    await seed.autopilot.saveItem({
      cwd: "/repo/r",
      batch: 1,
      issueId: "github:9",
      title: "Existing item",
      state: "running",
      retries: 0,
    });
    await seed.close();

    execRaw(`
      ALTER TABLE agents DROP COLUMN review_state_json;
      ALTER TABLE autopilot_items DROP COLUMN timeline_json;
      DROP INDEX idx_unattended_ledger_event_key;
    `);
    expect(readUserVersion()).toBe(27);

    const repaired = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(listColumns("agents")).toContain("review_state_json");
    expect(listColumns("autopilot_items")).toContain("timeline_json");
    expect(listIndexes()).toContain("idx_unattended_ledger_event_key");
    expect(await repaired.agents.get("a1")).toMatchObject({
      id: "a1",
      assignment: "work",
    });
    expect(await repaired.autopilot.listItems("/repo/r")).toMatchObject([
      { issueId: "github:9", title: "Existing item" },
    ]);
    await repaired.autopilot.saveItem({
      cwd: "/repo/r",
      batch: 1,
      issueId: "github:9",
      title: "Existing item",
      state: "running",
      retries: 0,
      timeline: [{ kind: "resumed", at: 200 }],
    });
    expect((await repaired.autopilot.listItems("/repo/r"))[0]?.timeline).toEqual([
      { kind: "resumed", at: 200 },
    ]);
    await repaired.close();
  });

  it("refuses to open when a non-migrated table column is missing without deleting data", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:device-test", { ok: true });
    await seed.close();

    execRaw(`
      INSERT INTO devices (id, name, platform, token_hash, scopes, created_at, last_seen_at)
      VALUES ('d1', 'Phone', 'ios', 'hash1', 'operate', 100, 100);
      ALTER TABLE devices DROP COLUMN push_token;
    `);

    expect(() => createSqliteStore({ filename: dbPath })).toThrow(
      /Failed to repair database.*devices missing columns: push_token.*not deleted or reset/i,
    );
    const raw = new DatabaseSync(dbPath);
    const device = raw.prepare("SELECT id, name FROM devices WHERE id = 'd1'").get();
    raw.close();
    expect(device).toMatchObject({ id: "d1", name: "Phone" });
  });

  it("upgrades an older schema missing unattended_ledger.batch_id and preserves data across repeated runs", async () => {
    execRaw(`
      CREATE TABLE unattended_ledger (
        id TEXT PRIMARY KEY,
        repo_root TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        detail TEXT,
        source TEXT NOT NULL DEFAULT 'lead',
        resolved INTEGER NOT NULL DEFAULT 0,
        resolved_note TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      INSERT INTO unattended_ledger (id, repo_root, session_id, kind, summary, created_at)
      VALUES ('ul-old', '/repo', 's1', 'blocker', '连续 3 轮无工具调用，判定停滞', 500);

      CREATE TABLE automations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        scope_kind TEXT NOT NULL,
        project_id TEXT,
        cwd TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_json TEXT NOT NULL,
        source_json TEXT,
        action_json TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        skip_reason TEXT,
        skip_count INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        items_json TEXT NOT NULL DEFAULT '[]',
        session_ids_json TEXT NOT NULL DEFAULT '[]',
        error TEXT
      );

      CREATE TABLE secretary_dispatches (
        session_id TEXT PRIMARY KEY,
        secretary_id TEXT NOT NULL DEFAULT 'default',
        origin_session_id TEXT,
        project_id TEXT,
        project_name TEXT,
        cwd TEXT NOT NULL,
        goal TEXT NOT NULL,
        auto_continue_count INTEGER NOT NULL DEFAULT 0,
        max_continues INTEGER NOT NULL DEFAULT 10,
        status TEXT NOT NULL,
        last_outcome TEXT,
        last_report_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        reported_at INTEGER
      );

      CREATE TABLE session_search_docs (
        session_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        project_cwd TEXT,
        title TEXT NOT NULL DEFAULT '',
        recap TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      PRAGMA user_version = 6;
    `);

    const first = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(listColumns("unattended_ledger")).toContain("batch_id");
    expect(listColumns("unattended_ledger")).toContain("seen_at");
    expect(listColumns("automation_runs")).toContain("cache_write_tokens");
    expect(listColumns("automations")).toContain("metadata_json");
    expect(listColumns("secretary_dispatches")).toContain("origin");
    expect(listColumns("session_search_docs")).toContain("last_indexed_seq");
    expect(listIndexes()).toContain("idx_unattended_ledger_batch");
    expect(await first.unattended.getLedger("ul-old")).toMatchObject({
      kind: "incident",
      resolved: true,
    });
    await first.close();

    // Repeat the upgrade against the already-migrated schema.
    execRaw("PRAGMA user_version = 6;");
    const second = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(await second.unattended.getLedger("ul-old")).toMatchObject({
      kind: "incident",
      resolved: true,
    });
    await second.close();
  });

  it("does no extra writes when opening a healthy up-to-date database", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:healthy", { title: "ok" });
    await seed.close();

    const before = new DatabaseSync(dbPath);
    const changesBefore = Number(
      (before.prepare("PRAGMA data_version").get() as { data_version?: number })
        ?.data_version ?? 0,
    );
    before.close();

    const mtimeBefore = fs.statSync(dbPath).mtimeMs;
    const reopened = createSqliteStore({ filename: dbPath });
    await reopened.close();
    const after = new DatabaseSync(dbPath);
    const changesAfter = Number(
      (after.prepare("PRAGMA data_version").get() as { data_version?: number })
        ?.data_version ?? 0,
    );
    after.close();

    expect(readUserVersion()).toBe(27);
    expect(changesAfter).toBe(changesBefore);
    expect(fs.statSync(dbPath).mtimeMs).toBe(mtimeBefore);
  });

  it("reports a clear read-only error without changing version or losing data", async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:ro", { title: "Readonly safe" });
    await seed.close();

    execRaw(`
      ALTER TABLE agents DROP COLUMN review_state_json;
      PRAGMA user_version = 24;
    `);
    fs.chmodSync(dbPath, 0o444);
    try {
      expect(() => createSqliteStore({ filename: dbPath })).toThrow(
        /read-only|readonly/i,
      );
      expect(readUserVersion()).toBe(24);
    } finally {
      for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(candidate)) {
          fs.chmodSync(candidate, 0o644);
        }
      }
    }

    const recovered = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(listColumns("agents")).toContain("review_state_json");
    expect(await recovered.kv.get("session:ro")).toEqual({
      title: "Readonly safe",
    });
    await recovered.close();
  });

  it("fails fast on a locked database without advancing version and succeeds after unlock", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:lock", { title: "Lock safe" });
    await seed.close();

    execRaw(`
      ALTER TABLE agents DROP COLUMN review_state_json;
      PRAGMA user_version = 24;
    `);

    const locker = new DatabaseSync(dbPath);
    locker.exec("BEGIN EXCLUSIVE;");
    const startedAt = Date.now();
    try {
      expect(() => createSqliteStore({ filename: dbPath })).toThrow(
        /locked|busy/i,
      );
    } finally {
      locker.exec("ROLLBACK;");
      locker.close();
    }
    // Must not retry busy_timeout for every individual migration step (e.g. > 30s).
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    expect(readUserVersion()).toBe(24);

    const recovered = createSqliteStore({ filename: dbPath });
    expect(readUserVersion()).toBe(27);
    expect(await recovered.kv.get("session:lock")).toEqual({
      title: "Lock safe",
    });
    await recovered.close();
  }, 30_000);

  it("waits for a brief exclusive lock held by another process during initial open", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:wait", { title: "Wait safe" });
    await seed.close();

    // Switch back to DELETE rollback journal so BEGIN EXCLUSIVE blocks
    // assertReadableStore()'s initial SELECT on sqlite_master.
    execRaw("PRAGMA journal_mode = DELETE;");

    let lockExited: Promise<number | null> = Promise.resolve(null);
    const child = spawn(
      process.execPath,
      [
        "-e",
        [
          `import { DatabaseSync } from "node:sqlite";`,
          `const db = new DatabaseSync(${JSON.stringify(dbPath)});`,
          `db.exec("BEGIN EXCLUSIVE;");`,
          `process.stdout.write("locked\\n");`,
          `setTimeout(() => { db.exec("ROLLBACK;"); db.close(); process.exit(0); }, 500);`,
        ].join(" "),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    lockExited = new Promise((resolve) => {
      child.on("close", (code) => resolve(code));
    });

    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (stdout.includes("locked\n")) {
          resolve();
        }
      });
      child.once("close", (code) => {
        if (!stdout.includes("locked\n")) {
          reject(
            new Error(
              `Lock holder exited early (code=${String(code)}): ${stderr}`,
            ),
          );
        }
      });
    });

    const startedAt = Date.now();
    try {
      const store = createSqliteStore({ filename: dbPath });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
      expect(await store.kv.get("session:wait")).toEqual({
        title: "Wait safe",
      });
      await store.close();
    } finally {
      expect(await lockExited, stderr).toBe(0);
    }
  }, 15_000);

  it("serializes concurrent multi-process switches from DELETE mode to WAL cleanly", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:wal-switch", { title: "WAL safe" });
    await seed.close();

    execRaw("PRAGMA journal_mode = DELETE;");

    const results = await Promise.all([
      runStoreOpenInChild(dbPath),
      runStoreOpenInChild(dbPath),
      runStoreOpenInChild(dbPath),
      runStoreOpenInChild(dbPath),
    ]);
    for (const res of results) {
      expect(res.code, res.stderr).toBe(0);
    }

    const raw = new DatabaseSync(dbPath);
    const mode = String(
      (raw.prepare("PRAGMA journal_mode").get() as { journal_mode?: string })
        ?.journal_mode ?? "",
    ).toLowerCase();
    raw.close();
    expect(mode).toBe("wal");

    const store = createSqliteStore({ filename: dbPath });
    expect(await store.kv.get("session:wal-switch")).toEqual({
      title: "WAL safe",
    });
    await store.close();
  }, 20_000);

  it("serializes concurrent multi-process upgrades cleanly", async () => {
    const seed = createSqliteStore({ filename: dbPath });
    await seed.kv.set("session:multi", { title: "Multi safe" });
    await seed.close();

    execRaw(`
      ALTER TABLE agents DROP COLUMN review_state_json;
      ALTER TABLE autopilot_items DROP COLUMN timeline_json;
      PRAGMA user_version = 23;
    `);

    const results = await Promise.all([
      runStoreOpenInChild(dbPath),
      runStoreOpenInChild(dbPath),
      runStoreOpenInChild(dbPath),
    ]);
    for (const res of results) {
      expect(res.code, res.stderr).toBe(0);
    }
    expect(readUserVersion()).toBe(27);
    expect(listColumns("agents")).toContain("review_state_json");
    expect(listColumns("autopilot_items")).toContain("timeline_json");

    const store = createSqliteStore({ filename: dbPath });
    expect(await store.kv.get("session:multi")).toEqual({
      title: "Multi safe",
    });
    await store.close();
  }, 20_000);

  it("rolls back a failing FTS5 migration, keeps LIKE search working, and retries next start", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seed = createSqliteStore({ filename: dbPath });
    await seed.sessionSearch.upsert({
      sessionId: "s-fts",
      cwd: "/repo",
      title: "Retry search",
      recap: "",
      content: "unique_fts_rollback_token",
      updatedAt: 100,
    });
    await seed.close();

    // Block `DROP TABLE IF EXISTS session_fts` with a view of the same name so
    // the FTS5 migration fails inside its transaction and falls back cleanly.
    execRaw(`
      DROP TABLE session_fts;
      CREATE VIEW session_fts AS SELECT 'legacy' AS stub;
    `);

    const degraded = createSqliteStore({ filename: dbPath });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/FTS5 index migration for session_fts failed/i),
    );
    expect(
      (await degraded.sessionSearch.search("unique_fts_rollback_token")).map(
        (h) => h.sessionId,
      ),
    ).toEqual(["s-fts"]);
    await degraded.close();

    // Confirm the failed rebuild left the blocking view untouched and kept session_search_docs intact.
    const raw = new DatabaseSync(dbPath);
    const ftsRow = raw
      .prepare("SELECT type FROM sqlite_master WHERE name = 'session_fts'")
      .get() as { type?: string } | undefined;
    raw.exec("DROP VIEW session_fts;");
    raw.close();
    expect(ftsRow?.type).toBe("view");

    const recovered = createSqliteStore({ filename: dbPath });
    expect(
      (await recovered.sessionSearch.search("unique_fts_rollback_token")).map(
        (h) => h.sessionId,
      ),
    ).toEqual(["s-fts"]);
    await recovered.close();

    const afterRaw = new DatabaseSync(dbPath);
    const upgradedFts = afterRaw
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_fts'")
      .get() as { sql?: string } | undefined;
    afterRaw.close();
    expect(upgradedFts?.sql ?? "").toMatch(
      /content\s*=\s*['"]?session_search_docs['"]?/i,
    );
  });
});
