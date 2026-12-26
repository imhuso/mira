import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AutopilotItemRecord, AutopilotRunRecord } from "@mira/store-api";
import { createSqliteStore } from "../src/index.ts";

describe("SqliteAutopilotStore", () => {
  it("persists runs and items across restarts and supports batch filtering and cleanup", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-sqlite-"));
    const dbFile = path.join(tmpDir, "state.sqlite");

    try {
      const store1 = createSqliteStore({ filename: dbFile });
      const run: AutopilotRunRecord = {
        cwd: "/tmp/project-a",
        enabled: true,
        mode: "rolling",
        batchSize: 3,
        currentBatch: 1,
        pausedAutomationIds: ["auto-1", "auto-2"],
        consecutiveHighFailureBatches: 1,
        waitingForSession: true,
        targetCount: 5,
        idsOnly: true,
        draining: true,
        updatedAt: 1000,
      };
      await store1.autopilot.saveRun(run);
      await store1.autopilot.saveRun({
        cwd: "/tmp/project-b",
        enabled: false,
        mode: "batch",
        batchSize: 4,
        currentBatch: 2,
        stoppedReason: "no_items",
        pausedAutomationIds: [],
        consecutiveHighFailureBatches: 0,
        updatedAt: 1100,
      });

      const item1: AutopilotItemRecord = {
        cwd: "/tmp/project-a",
        batch: 1,
        issueId: "local:10",
        title: "First issue",
        sessionId: "sess-10",
        model: "magpie/group/team-coder",
        modelReason: "lead route",
        state: "running",
        retries: 0,
      };
      const item2: AutopilotItemRecord = {
        cwd: "/tmp/project-a",
        batch: 2,
        issueId: "local:11",
        title: "Second issue",
        state: "skipped",
        skipReason: "already_claimed",
        retries: 0,
        finishedAt: 1200,
      };
      await store1.autopilot.saveItem(item1);
      await store1.autopilot.saveItem(item2);
      await store1.close();

      const store2 = createSqliteStore({ filename: dbFile });
      const runs = await store2.autopilot.listRuns();
      expect(runs).toHaveLength(2);
      const loadedRun = await store2.autopilot.getRun("/tmp/project-a");
      expect(loadedRun).toEqual({ ...run, driverEpoch: 1 });
      const stoppedRun = await store2.autopilot.getRun("/tmp/project-b");
      expect(stoppedRun?.stoppedReason).toBe("no_items");
      expect(stoppedRun?.enabled).toBe(false);

      const allItems = await store2.autopilot.listItems("/tmp/project-a");
      expect(allItems.map((item) => item.issueId)).toEqual(["local:10", "local:11"]);
      expect(allItems[0]).toEqual(item1);
      expect(allItems[1]).toEqual(item2);

      const batch2 = await store2.autopilot.listItems("/tmp/project-a", 2);
      expect(batch2).toHaveLength(1);
      expect(batch2[0]?.issueId).toBe("local:11");

      await store2.autopilot.saveItem({
        ...item1,
        state: "merged",
        retries: 1,
        finishedAt: 2000,
      });
      await store2.autopilot.saveRun({
        ...run,
        enabled: false,
        stoppedReason: "user",
        pausedAutomationIds: [],
        updatedAt: 2100,
      });
      await store2.close();

      const store3 = createSqliteStore({ filename: dbFile });
      const updatedRun = await store3.autopilot.getRun("/tmp/project-a");
      expect(updatedRun?.enabled).toBe(false);
      expect(updatedRun?.stoppedReason).toBe("user");
      expect(updatedRun?.pausedAutomationIds).toEqual([]);
      const updatedItem = (await store3.autopilot.listItems("/tmp/project-a", 1))[0];
      expect(updatedItem?.state).toBe("merged");
      expect(updatedItem?.retries).toBe(1);
      expect(updatedItem?.finishedAt).toBe(2000);

      expect(await store3.autopilot.deleteItem("/tmp/project-a", 2, "local:11")).toBe(1);
      expect(await store3.autopilot.deleteItem("/tmp/project-a", 2, "local:11")).toBe(0);
      const deleted = await store3.autopilot.deleteItems("/tmp/project-a");
      expect(deleted).toBe(1);
      expect(await store3.autopilot.listItems("/tmp/project-a")).toEqual([]);
      expect(await store3.autopilot.getRun("/tmp/project-a")).toBeDefined();
      await store3.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migrates legacy issue_number autopilot items to github:<number> issue ids", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-sqlite-mig-"));
    const dbFile = path.join(tmpDir, "legacy.sqlite");
    const req = createRequire(import.meta.url);

    try {
      const legacySql = `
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
        CREATE INDEX idx_autopilot_items_cwd_batch ON autopilot_items (cwd, batch);
        INSERT INTO autopilot_items (cwd, batch, issue_number, title, session_id, state, retries)
        VALUES ('/tmp/project-a', 1, 12, 'Legacy issue', 'sess-12', 'running', 0);
        PRAGMA user_version = 7;
      `;
      const raw = "Bun" in globalThis
        ? new (req("bun:sqlite") as {
            Database: new (p: string) => { exec(sql: string): void; close(): void };
          }).Database(dbFile)
        : new (req("node:sqlite") as {
            DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
          }).DatabaseSync(dbFile);
      raw.exec(legacySql);
      raw.close();

      const store = createSqliteStore({ filename: dbFile });
      const items = await store.autopilot.listItems("/tmp/project-a");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        cwd: "/tmp/project-a",
        batch: 1,
        issueId: "github:12",
        title: "Legacy issue",
        sessionId: "sess-12",
        state: "running",
      });
      await store.autopilot.saveItem({
        ...items[0]!,
        issueId: "local:12",
        title: "New issue",
        issueSnapshot: {
          status: "open",
          contentHash: "h",
          lastCommentAt: 5,
          checkedAt: 6,
          ownWrites: [[1, null]],
        },
      });
      const migrated = await store.autopilot.listItems("/tmp/project-a");
      expect(migrated.map((item) => item.issueSnapshot?.ownWrites)).toEqual([
        undefined,
        [[1, null]],
      ]);
      expect((await store.autopilot.listItems("/tmp/project-a")).map((item) => item.issueId)).toEqual([
        "github:12",
        "local:12",
      ]);
      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("adds waiting_for_session when opening a v8 database", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-sqlite-mig-run-"));
    const dbFile = path.join(tmpDir, "legacy-run.sqlite");
    const req = createRequire(import.meta.url);

    try {
      const legacySql = `
        CREATE TABLE autopilot_runs (
          cwd TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          mode TEXT NOT NULL,
          batch_size INTEGER NOT NULL,
          current_batch INTEGER NOT NULL,
          stopped_reason TEXT,
          paused_automation_ids_json TEXT NOT NULL DEFAULT '[]',
          consecutive_high_failure_batches INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO autopilot_runs (
          cwd, enabled, mode, batch_size, current_batch,
          paused_automation_ids_json, consecutive_high_failure_batches, updated_at
        ) VALUES ('/tmp/project-legacy-run', 1, 'batch', 2, 1, '[]', 0, 900);
        PRAGMA user_version = 8;
      `;
      const raw = "Bun" in globalThis
        ? new (req("bun:sqlite") as {
            Database: new (p: string) => { exec(sql: string): void; close(): void };
          }).Database(dbFile)
        : new (req("node:sqlite") as {
            DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
          }).DatabaseSync(dbFile);
      raw.exec(legacySql);
      raw.close();

      const store = createSqliteStore({ filename: dbFile });
      const run = await store.autopilot.getRun("/tmp/project-legacy-run");
      expect(run).toMatchObject({ cwd: "/tmp/project-legacy-run", enabled: true });
      expect(run?.waitingForSession).toBeUndefined();
      await store.autopilot.saveRun({
        ...run!,
        waitingForSession: true,
        updatedAt: 1000,
      });
      expect(
        (await store.autopilot.getRun("/tmp/project-legacy-run"))?.waitingForSession,
      ).toBe(true);
      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migrates v9 database to v10 with driver columns and persists cursor event feed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-sqlite-v10-"));
    const dbFile = path.join(tmpDir, "v9.sqlite");
    const req = createRequire(import.meta.url);

    try {
      const legacySql = `
        CREATE TABLE autopilot_runs (
          cwd TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          mode TEXT NOT NULL,
          batch_size INTEGER NOT NULL,
          current_batch INTEGER NOT NULL,
          stopped_reason TEXT,
          paused_automation_ids_json TEXT NOT NULL DEFAULT '[]',
          consecutive_high_failure_batches INTEGER NOT NULL DEFAULT 0,
          waiting_for_session INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO autopilot_runs (
          cwd, enabled, mode, batch_size, current_batch,
          paused_automation_ids_json, consecutive_high_failure_batches, waiting_for_session, updated_at
        ) VALUES ('/tmp/project-v9', 1, 'batch', 2, 1, '[]', 0, 0, 900);
        PRAGMA user_version = 9;
      `;
      const raw = "Bun" in globalThis
        ? new (req("bun:sqlite") as {
            Database: new (p: string) => { exec(sql: string): void; close(): void };
          }).Database(dbFile)
        : new (req("node:sqlite") as {
            DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
          }).DatabaseSync(dbFile);
      raw.exec(legacySql);
      raw.close();

      const store = createSqliteStore({ filename: dbFile });
      const run = await store.autopilot.getRun("/tmp/project-v9");
      expect(run).toMatchObject({ cwd: "/tmp/project-v9", enabled: true });

      await store.autopilot.saveRun({
        ...run!,
        driverId: "external",
        driverLabel: "Antigravity",
        updatedAt: 1000,
      });
      const updatedRun = await store.autopilot.getRun("/tmp/project-v9");
      expect(updatedRun?.driverId).toBe("external");
      expect(updatedRun?.driverLabel).toBe("Antigravity");

      const ev1 = await store.autopilot.appendEvent!({
        cwd: "/tmp/project-v9",
        batch: 1,
        kind: "batch_started",
        actionable: false,
        title: "Batch 1 started",
        createdAt: 1001,
      });
      const ev2 = await store.autopilot.appendEvent!({
        cwd: "/tmp/project-v9",
        batch: 1,
        kind: "ask_pending",
        actionable: true,
        sessionId: "sess-1",
        issueId: "local:1",
        title: "Need decision",
        payload: { requestId: "ask-1" },
        createdAt: 1002,
      });
      expect(ev2.seq).toBeGreaterThan(ev1.seq);
      expect(await store.autopilot.latestEventSeq!("/tmp/project-v9")).toBe(ev2.seq);

      const allEvents = await store.autopilot.listEvents!("/tmp/project-v9", {
        after: 0,
      });
      expect(allEvents.map((e) => e.kind)).toEqual(["batch_started", "ask_pending"]);
      expect(allEvents[1]?.payload).toEqual({ requestId: "ask-1" });

      const actionableOnly = await store.autopilot.listEvents!("/tmp/project-v9", {
        after: 0,
        actionableOnly: true,
      });
      expect(actionableOnly.map((e) => e.seq)).toEqual([ev2.seq]);

      const afterFirst = await store.autopilot.listEvents!("/tmp/project-v9", {
        after: ev1.seq,
      });
      expect(afterFirst.map((e) => e.seq)).toEqual([ev2.seq]);

      const ev3 = await store.autopilot.appendEvent!({
        cwd: "/tmp/project-v9",
        batch: 1,
        kind: "batch_completed",
        actionable: false,
        createdAt: 1003,
      });
      const byKinds = await store.autopilot.listEvents!("/tmp/project-v9", {
        after: 0,
        kinds: ["ask_pending", "batch_completed"],
      });
      expect(byKinds.map((e) => e.seq)).toEqual([ev2.seq, ev3.seq]);

      const byKindsActionable = await store.autopilot.listEvents!("/tmp/project-v9", {
        after: 0,
        actionableOnly: true,
        kinds: ["ask_pending", "batch_completed"],
      });
      expect(byKindsActionable.map((e) => e.seq)).toEqual([ev2.seq]);

      await store.autopilot.saveRun({
        ...updatedRun!,
        confirmBatches: true,
        pendingBatchApproval: {
          nextBatch: 2,
          candidates: [
            { issueId: "local:10", title: "Candidate 10" },
            { issueId: "local:11", title: "Candidate 11" },
          ],
        },
        updatedAt: 1004,
      });
      const withPending = await store.autopilot.getRun("/tmp/project-v9");
      expect(withPending?.confirmBatches).toBe(true);
      expect(withPending?.pendingBatchApproval).toEqual({
        nextBatch: 2,
        candidates: [
          { issueId: "local:10", title: "Candidate 10" },
          { issueId: "local:11", title: "Candidate 11" },
        ],
      });

      await store.autopilot.saveRun({
        ...updatedRun!,
        confirmBatches: true,
        updatedAt: 1005,
      });
      expect(
        (await store.autopilot.getRun("/tmp/project-v9"))?.pendingBatchApproval,
      ).toBeUndefined();

      await store.autopilot.saveRun({
        ...updatedRun!,
        mode: "rolling",
        queuedIds: ["local:20", "local:21", "local:22"],
        updatedAt: 1006,
      });
      expect((await store.autopilot.getRun("/tmp/project-v9"))?.queuedIds).toEqual([
        "local:20",
        "local:21",
        "local:22",
      ]);

      await store.autopilot.saveRun({
        ...updatedRun!,
        mode: "rolling",
        updatedAt: 1007,
      });
      expect((await store.autopilot.getRun("/tmp/project-v9"))?.queuedIds).toBeUndefined();

      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migrates v18 database to v19 with queue_hold_json and round-trips queueHold", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-sqlite-v18-"));
    const dbFile = path.join(tmpDir, "v18.sqlite");
    const req = createRequire(import.meta.url);

    try {
      const v18Sql = `
        CREATE TABLE autopilot_runs (
          cwd TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          mode TEXT NOT NULL,
          batch_size INTEGER NOT NULL,
          current_batch INTEGER NOT NULL,
          driver_id TEXT,
          driver_label TEXT,
          confirm_batches INTEGER NOT NULL DEFAULT 0,
          pending_batch_approval_json TEXT,
          queued_ids_json TEXT,
          stopped_reason TEXT,
          paused_automation_ids_json TEXT NOT NULL DEFAULT '[]',
          consecutive_high_failure_batches INTEGER NOT NULL DEFAULT 0,
          waiting_for_session INTEGER NOT NULL DEFAULT 0,
          target_count INTEGER,
          ids_only INTEGER NOT NULL DEFAULT 0,
          draining INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO autopilot_runs (
          cwd, enabled, mode, batch_size, current_batch,
          paused_automation_ids_json, consecutive_high_failure_batches, updated_at
        ) VALUES ('/tmp/project-v18', 1, 'batch', 4, 1, '[]', 0, 1000);
        PRAGMA user_version = 18;
      `;
      const raw = "Bun" in globalThis
        ? new (req("bun:sqlite") as {
            Database: new (p: string) => { exec(sql: string): void; close(): void };
          }).Database(dbFile)
        : new (req("node:sqlite") as {
            DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
          }).DatabaseSync(dbFile);
      raw.exec(v18Sql);
      raw.close();

      const store1 = createSqliteStore({ filename: dbFile });
      const loaded = await store1.autopilot.getRun("/tmp/project-v18");
      expect(loaded).toMatchObject({ cwd: "/tmp/project-v18", enabled: true, mode: "batch" });
      expect(loaded?.queueHold).toBeUndefined();

      await store1.autopilot.saveRun({
        ...loaded!,
        queueHold: { since: 123456, batchRemaining: 3 },
        updatedAt: 2000,
      });
      await store1.close();

      const store2 = createSqliteStore({ filename: dbFile });
      const withHold = await store2.autopilot.getRun("/tmp/project-v18");
      expect(withHold?.queueHold).toEqual({ since: 123456, batchRemaining: 3 });

      await store2.autopilot.saveRun({
        ...withHold!,
        mode: "rolling",
        queueHold: { since: 234567 },
        updatedAt: 3000,
      });
      expect((await store2.autopilot.getRun("/tmp/project-v18"))?.queueHold).toEqual({
        since: 234567,
      });

      const { queueHold: _cleared, ...withoutHold } = withHold!;
      await store2.autopilot.saveRun({ ...withoutHold, updatedAt: 4000 });
      expect((await store2.autopilot.getRun("/tmp/project-v18"))?.queueHold).toBeUndefined();

      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migrates v19 database to v20 with user_wait_json and round-trips item userWait", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-sqlite-v19-"));
    const dbFile = path.join(tmpDir, "v19.sqlite");
    const req = createRequire(import.meta.url);

    try {
      const v19Sql = `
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
        ) VALUES ('/tmp/project-v19', 1, 'local:1', 'Waiting item', 'sess-1', 'running', 0);
        PRAGMA user_version = 19;
      `;
      const raw = "Bun" in globalThis
        ? new (req("bun:sqlite") as {
            Database: new (p: string) => { exec(sql: string): void; close(): void };
          }).Database(dbFile)
        : new (req("node:sqlite") as {
            DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
          }).DatabaseSync(dbFile);
      raw.exec(v19Sql);
      raw.close();

      const store1 = createSqliteStore({ filename: dbFile });
      const initial = (await store1.autopilot.listItems("/tmp/project-v19"))[0]!;
      expect(initial).toMatchObject({
        cwd: "/tmp/project-v19",
        batch: 1,
        issueId: "local:1",
        state: "running",
      });
      expect(initial.userWait).toBeUndefined();

      await store1.autopilot.saveItem({
        ...initial,
        userWait: {
          since: 100_000,
          fingerprint: "approval:merge-approval||||high-risk||",
          reminderCount: 0,
        },
      });
      await store1.close();

      const store2 = createSqliteStore({ filename: dbFile });
      const loaded = (await store2.autopilot.listItems("/tmp/project-v19"))[0]!;
      expect(loaded.userWait).toEqual({
        since: 100_000,
        fingerprint: "approval:merge-approval||||high-risk||",
        reminderCount: 0,
      });

      await store2.autopilot.saveItem({
        ...loaded,
        userWait: {
          since: 100_000,
          fingerprint: "approval:merge-approval||||high-risk||",
          reminderCount: 2,
          lastRemindedAt: 5_500_000,
        },
      });
      expect((await store2.autopilot.listItems("/tmp/project-v19"))[0]?.userWait).toEqual({
        since: 100_000,
        fingerprint: "approval:merge-approval||||high-risk||",
        reminderCount: 2,
        lastRemindedAt: 5_500_000,
      });

      const { userWait: _cleared, ...withoutWait } = loaded;
      await store2.autopilot.saveItem(withoutWait);
      expect((await store2.autopilot.listItems("/tmp/project-v19"))[0]?.userWait).toBeUndefined();

      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("upgrades v21 to v22, round-trips driverEpoch/driverSwitched/startedAt, and safely backfills started_at", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-sqlite-v22-"));
    const dbFile = path.join(tmpDir, "v21.sqlite");
    const req = createRequire(import.meta.url);

    try {
      const v21Sql = `
        CREATE TABLE autopilot_runs (
          cwd TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          mode TEXT NOT NULL,
          batch_size INTEGER NOT NULL,
          current_batch INTEGER NOT NULL,
          driver_id TEXT,
          driver_label TEXT,
          confirm_batches INTEGER NOT NULL DEFAULT 0,
          pending_batch_approval_json TEXT,
          queued_ids_json TEXT,
          stopped_reason TEXT,
          paused_automation_ids_json TEXT NOT NULL DEFAULT '[]',
          consecutive_high_failure_batches INTEGER NOT NULL DEFAULT 0,
          waiting_for_session INTEGER NOT NULL DEFAULT 0,
          target_count INTEGER,
          ids_only INTEGER NOT NULL DEFAULT 0,
          draining INTEGER NOT NULL DEFAULT 0,
          queue_hold_json TEXT,
          updated_at INTEGER NOT NULL
        );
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
          user_wait_json TEXT,
          PRIMARY KEY (cwd, batch, issue_id)
        );
        CREATE TABLE autopilot_events (
          cwd TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          actionable INTEGER NOT NULL DEFAULT 0,
          batch INTEGER NOT NULL,
          issue_id TEXT,
          session_id TEXT,
          title TEXT,
          payload_json TEXT,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (cwd, seq)
        );

        -- Active rolling run: old run had batch 1 item_started before autopilot_stopped
        INSERT INTO autopilot_runs (cwd, enabled, mode, batch_size, current_batch, updated_at)
        VALUES ('/repo/active', 1, 'rolling', 2, 1, 9000);
        INSERT INTO autopilot_items (cwd, batch, issue_id, title, state, retries, finished_at)
        VALUES
          ('/repo/active', 1, 'github:1', 'Matched item_started', 'running', 0, NULL),
          ('/repo/active', 1, 'github:2', 'No event in current run', 'running', 0, NULL),
          ('/repo/active', 1, 'github:3', 'Skipped stays null', 'skipped', 0, 5000);
        INSERT INTO autopilot_events (cwd, seq, kind, actionable, batch, issue_id, payload_json, created_at)
        VALUES
          ('/repo/active', 1, 'item_started', 0, 1, 'github:1', NULL, 1000),
          ('/repo/active', 2, 'item_started', 0, 1, 'github:2', NULL, 1100),
          ('/repo/active', 3, 'autopilot_stopped', 0, 1, NULL, NULL, 2000),
          ('/repo/active', 4, 'item_started', 0, 1, 'github:1', NULL, 3000);

        -- Active batch run: single valid batch_started fallback
        INSERT INTO autopilot_runs (cwd, enabled, mode, batch_size, current_batch, updated_at)
        VALUES ('/repo/batch', 1, 'batch', 2, 1, 9000);
        INSERT INTO autopilot_items (cwd, batch, issue_id, title, state, retries)
        VALUES
          ('/repo/batch', 1, 'github:10', 'From batch_started', 'running', 0),
          ('/repo/batch', 1, 'github:11', 'Not listed running', 'running', 0);
        INSERT INTO autopilot_events (cwd, seq, kind, actionable, batch, issue_id, payload_json, created_at)
        VALUES
          ('/repo/batch', 1, 'batch_started', 0, 1, NULL, '{"items":[{"issueId":"github:10","state":"running"},{"issueId":"github:11","state":"skipped"}]}', 4100);

        -- Malformed JSON payload tolerated and leaves started_at NULL
        INSERT INTO autopilot_runs (cwd, enabled, mode, batch_size, current_batch, updated_at)
        VALUES ('/repo/malformed', 1, 'batch', 2, 1, 9000);
        INSERT INTO autopilot_items (cwd, batch, issue_id, title, state, retries)
        VALUES
          ('/repo/malformed', 1, 'github:12', 'Malformed payload only', 'running', 0);
        INSERT INTO autopilot_events (cwd, seq, kind, actionable, batch, issue_id, payload_json, created_at)
        VALUES
          ('/repo/malformed', 1, 'batch_started', 0, 1, NULL, '{bad json', 4000);

        -- Stopped run: uses the segment ending with its last autopilot_stopped
        INSERT INTO autopilot_runs (cwd, enabled, mode, batch_size, current_batch, stopped_reason, updated_at)
        VALUES ('/repo/stopped', 0, 'rolling', 2, 1, 'user', 9000);
        INSERT INTO autopilot_items (cwd, batch, issue_id, title, state, retries, finished_at)
        VALUES
          ('/repo/stopped', 1, 'github:20', 'Stopped segment item', 'merged', 0, 8000),
          ('/repo/stopped', 1, 'github:21', 'Candidate after finished_at', 'merged', 0, 4000);
        INSERT INTO autopilot_events (cwd, seq, kind, actionable, batch, issue_id, payload_json, created_at)
        VALUES
          ('/repo/stopped', 1, 'item_started', 0, 1, 'github:20', NULL, 100),
          ('/repo/stopped', 2, 'autopilot_stopped', 0, 1, NULL, NULL, 200),
          ('/repo/stopped', 3, 'item_started', 0, 1, 'github:20', NULL, 5000),
          ('/repo/stopped', 4, 'item_started', 0, 1, 'github:21', NULL, 5100),
          ('/repo/stopped', 5, 'autopilot_stopped', 0, 1, NULL, NULL, 8500);

        -- Repeated batch_started for the same batch in a segment => ambiguous => leave NULL
        INSERT INTO autopilot_runs (cwd, enabled, mode, batch_size, current_batch, updated_at)
        VALUES ('/repo/dup-batch', 1, 'batch', 2, 1, 9000);
        INSERT INTO autopilot_items (cwd, batch, issue_id, title, state, retries)
        VALUES
          ('/repo/dup-batch', 1, 'github:30', 'Repeated batch_started', 'running', 0);
        INSERT INTO autopilot_events (cwd, seq, kind, actionable, batch, issue_id, payload_json, created_at)
        VALUES
          ('/repo/dup-batch', 1, 'batch_started', 0, 1, NULL, '{"items":[{"issueId":"github:30","state":"running"}]}', 1000),
          ('/repo/dup-batch', 2, 'batch_started', 0, 1, NULL, '{"items":[{"issueId":"github:30","state":"running"}]}', 2000);

        -- Repeated item_started for same (batch, issue_id) when old stop/batch_started was trimmed => NULL
        INSERT INTO autopilot_runs (cwd, enabled, mode, batch_size, current_batch, stopped_reason, updated_at)
        VALUES ('/repo/dup-item', 0, 'rolling', 2, 1, 'user', 9000);
        INSERT INTO autopilot_items (cwd, batch, issue_id, title, state, retries, finished_at)
        VALUES
          ('/repo/dup-item', 1, 'github:40', 'Duplicate item_started across runs', 'merged', 0, 8000);
        INSERT INTO autopilot_events (cwd, seq, kind, actionable, batch, issue_id, payload_json, created_at)
        VALUES
          ('/repo/dup-item', 1, 'item_started', 0, 1, 'github:40', NULL, 100),
          ('/repo/dup-item', 2, 'item_started', 0, 1, 'github:40', NULL, 5000),
          ('/repo/dup-item', 3, 'autopilot_stopped', 0, 1, NULL, NULL, 8500);

        PRAGMA user_version = 21;
      `;

      const openRaw = () =>
        "Bun" in globalThis
          ? new (req("bun:sqlite") as {
              Database: new (p: string) => {
                exec(sql: string): void;
                prepare(sql: string): { get(): Record<string, unknown> | null };
                close(): void;
              };
            }).Database(dbFile)
          : new (req("node:sqlite") as {
              DatabaseSync: new (p: string) => {
                exec(sql: string): void;
                prepare(sql: string): { get(): Record<string, unknown> | undefined };
                close(): void;
              };
            }).DatabaseSync(dbFile);

      const raw = openRaw();
      raw.exec(v21Sql);
      raw.close();

      // First open triggers v21 -> v22 migration and backfill.
      const store1 = createSqliteStore({ filename: dbFile });
      const activeRun = await store1.autopilot.getRun("/repo/active");
      expect(activeRun?.driverEpoch).toBe(1);
      expect(activeRun?.driverSwitched).toBeUndefined();

      const activeItems = await store1.autopilot.listItems("/repo/active");
      expect(activeItems.find((i) => i.issueId === "github:1")?.startedAt).toBe(3000);
      expect(activeItems.find((i) => i.issueId === "github:2")?.startedAt).toBeUndefined();
      expect(activeItems.find((i) => i.issueId === "github:3")?.startedAt).toBeUndefined();

      const batchItems = await store1.autopilot.listItems("/repo/batch");
      expect(batchItems.find((i) => i.issueId === "github:10")?.startedAt).toBe(4100);
      expect(batchItems.find((i) => i.issueId === "github:11")?.startedAt).toBeUndefined();

      const malformedItems = await store1.autopilot.listItems("/repo/malformed");
      expect(malformedItems.find((i) => i.issueId === "github:12")?.startedAt).toBeUndefined();

      const stoppedItems = await store1.autopilot.listItems("/repo/stopped");
      expect(stoppedItems.find((i) => i.issueId === "github:20")?.startedAt).toBe(5000);
      expect(stoppedItems.find((i) => i.issueId === "github:21")?.startedAt).toBeUndefined();

      const dupBatchItems = await store1.autopilot.listItems("/repo/dup-batch");
      expect(dupBatchItems.find((i) => i.issueId === "github:30")?.startedAt).toBeUndefined();

      const dupItemItems = await store1.autopilot.listItems("/repo/dup-item");
      expect(dupItemItems.find((i) => i.issueId === "github:40")?.startedAt).toBeUndefined();

      // Save & round-trip new fields.
      await store1.autopilot.saveRun({
        ...activeRun!,
        driverEpoch: 4,
        driverSwitched: true,
        updatedAt: 10_000,
      });
      await store1.autopilot.saveItem({
        ...activeItems.find((i) => i.issueId === "github:2")!,
        startedAt: 6200,
      });
      await store1.close();

      // Reopen (idempotent) and verify user_version = 22 and persisted values.
      const rawCheck = openRaw();
      const uv = rawCheck.prepare("PRAGMA user_version").get();
      expect(Number(uv?.user_version)).toBe(25);
      rawCheck.close();

      const store2 = createSqliteStore({ filename: dbFile });
      const reloadedRun = await store2.autopilot.getRun("/repo/active");
      expect(reloadedRun?.driverEpoch).toBe(4);
      expect(reloadedRun?.driverSwitched).toBe(true);
      const reloadedItem = (await store2.autopilot.listItems("/repo/active")).find(
        (i) => i.issueId === "github:2",
      );
      expect(reloadedItem?.startedAt).toBe(6200);
      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("round-trips item timelines, migrates v24 and ignores broken timeline_json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-timeline-"));
    const dbFile = path.join(tmpDir, "state.sqlite");
    const req = createRequire(import.meta.url);
    // The runtime picks the module; neither has types that both Bun and Node checks accept.
    type RawDatabase = new (file: string) => { exec(sql: string): void; close(): void };
    const [moduleName, exportName] =
      "Bun" in globalThis ? ["bun:sqlite", "Database"] : ["node:sqlite", "DatabaseSync"];
    const sqlite: Record<string, RawDatabase> = req(moduleName);
    const rawExec = (sql: string) => {
      const db = new sqlite[exportName]!(dbFile);
      db.exec(sql);
      db.close();
    };
    const item: AutopilotItemRecord = {
      cwd: "/tmp/timeline",
      batch: 1,
      issueId: "local:1",
      title: "Timeline",
      state: "running",
      retries: 0,
    };
    const timeline: NonNullable<AutopilotItemRecord["timeline"]> = [
      { kind: "waiting", at: 100 },
      { kind: "resumed", at: 200 },
      { kind: "pr_opened", at: 300 },
    ];
    const load = async () => {
      const store = createSqliteStore({ filename: dbFile });
      const items = await store.autopilot.listItems(item.cwd);
      await store.close();
      return items;
    };

    try {
      const seed = createSqliteStore({ filename: dbFile });
      await seed.autopilot.saveItem(item);
      await seed.close();
      rawExec("ALTER TABLE autopilot_items DROP COLUMN timeline_json; PRAGMA user_version = 24;");

      const migrated = createSqliteStore({ filename: dbFile });
      expect(await migrated.autopilot.listItems(item.cwd)).toEqual([expect.objectContaining(item)]);
      await migrated.autopilot.saveItem({ ...item, timeline });
      await migrated.close();
      expect((await load())[0]?.timeline).toEqual(timeline);

      for (const broken of ["not json", '{"kind":"waiting"}', '[null,{"kind":"waiting","at":0}]']) {
        rawExec(`UPDATE autopilot_items SET timeline_json = '${broken}';`);
        const [loaded] = await load();
        expect(loaded?.issueId).toBe(item.issueId);
        expect(loaded?.timeline).toBeUndefined();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
