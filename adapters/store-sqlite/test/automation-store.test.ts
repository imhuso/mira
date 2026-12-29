import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import {
  GLOBAL_AUTOMATION_BUDGET_ID,
  type AutomationRecord,
  type AutomationRunRecord,
} from "@mira/store-api";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

describe("SqliteAutomationStore (automations / automation_runs / automation_seen)", () => {
  it("persists automations, runs with pruning, and seen ledger with cascading delete", async () => {
    const store = createSqliteStore({ filename: ":memory:" });
    try {
      const auto: AutomationRecord = {
        id: "auto_sqlite01",
        name: "Nightly check",
        description: "Run nightly tests",
        scope: { kind: "project", projectId: "proj-1234", cwd: "/tmp/repo" },
        enabled: true,
        trigger: { kind: "cron", expr: "0 9 * * 1-5", timezone: "UTC" },
        action: { kind: "prompt", prompt: "Run tests", session: "new" },
        policy: {
          overlap: "skip",
          catchUp: "once",
          jitterSeconds: 0,
          maxItemsPerRun: 1,
          maxActiveSessions: 1,
          runTimeoutMinutes: 60,
          maxConsecutiveFailures: 3,
          notify: { on: ["failed"] },
        },
        createdAt: 1000,
        updatedAt: 1000,
        state: {
          nextRunAt: 2000,
          consecutiveFailures: 0,
          baselineDone: true,
        },
      };

      await store.automations.upsert(auto);
      expect(await store.automations.get("auto_sqlite01")).toEqual(auto);
      expect(await store.automations.list({ projectId: "proj-1234" })).toHaveLength(1);
      expect(await store.automations.list({ projectId: "other" })).toHaveLength(0);

      for (let i = 1; i <= 5; i++) {
        const run: AutomationRunRecord = {
          id: `run_0${i}`,
          automationId: auto.id,
          trigger: "schedule",
          status: i % 2 === 0 ? "ok" : "error",
          startedAt: 1000 + i * 100,
          finishedAt: 1050 + i * 100,
          items: [{ key: `item-${i}`, title: `Item ${i}` }],
          sessionIds: [`sess_${i}`],
        };
        await store.automations.upsertRun(run);
      }

      const runsBefore = await store.automations.listRuns(auto.id, { limit: 10 });
      expect(runsBefore).toHaveLength(5);
      expect(runsBefore[0]?.id).toBe("run_05");

      const pruned = await store.automations.pruneRuns(auto.id, 3);
      expect(pruned).toBe(2);
      const runsAfter = await store.automations.listRuns(auto.id, { limit: 10 });
      expect(runsAfter.map((r) => r.id)).toEqual(["run_05", "run_04", "run_03"]);

      expect(await store.automations.countRunsSince(auto.id, 1350, ["ok"])).toBe(1);
      expect(await store.automations.countRunsSince(auto.id, 1350, ["ok"], ["schedule"])).toBe(0);

      await store.automations.markSeen({
        automationId: auto.id,
        itemKey: "acme/repo#1",
        firstSeenAt: 1500,
        runId: "run_05",
        status: "acted",
      });
      await store.automations.markSeen({
        automationId: auto.id,
        itemKey: "acme/repo#2",
        firstSeenAt: 1600,
        status: "baseline",
      });
      expect(await store.automations.hasSeen(auto.id, "acme/repo#1")).toBe(true);
      expect(await store.automations.hasSeen(auto.id, "acme/repo#99")).toBe(false);
      expect(await store.automations.listSeen(auto.id)).toHaveLength(2);

      expect(await store.automations.deleteSeen(auto.id, "acme/repo#1")).toBe(1);
      expect(await store.automations.hasSeen(auto.id, "acme/repo#1")).toBe(false);

      // Deleting the automation cascades to runs and seen ledger
      expect(await store.automations.delete(auto.id)).toBe(true);
      expect(await store.automations.get(auto.id)).toBeUndefined();
      expect(await store.automations.listRuns(auto.id)).toHaveLength(0);
      expect(await store.automations.listSeen(auto.id)).toHaveLength(0);
    } finally {
      await store.close();
    }
  });

  it("migrates legacy automation_runs without token columns and persists automation_token_days", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-auto-mig-"));
    const dbPath = path.join(tmpDir, "legacy.sqlite");
    const req = createRequire(import.meta.url);

    try {
      // Seed an older schema without `tokens` / `cache_read_tokens` columns or `automation_token_days` table
      if ("Bun" in globalThis) {
        const { Database } = req("bun:sqlite") as {
          Database: new (p: string) => { exec(sql: string): void; close(): void };
        };
        const raw = new Database(dbPath);
        raw.exec(`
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
            items_json TEXT NOT NULL,
            session_ids_json TEXT NOT NULL,
            error TEXT
          );
          INSERT INTO automation_runs (
            id, automation_id, trigger, status, started_at, finished_at, items_json, session_ids_json
          ) VALUES ('run_legacy_1', 'auto_legacy_1', 'manual', 'ok', 1000, 2000, '[]', '[]');
        `);
        raw.close();
      } else {
        const { DatabaseSync } = req("node:sqlite") as {
          DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
        };
        const raw = new DatabaseSync(dbPath);
        raw.exec(`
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
            items_json TEXT NOT NULL,
            session_ids_json TEXT NOT NULL,
            error TEXT
          );
          INSERT INTO automation_runs (
            id, automation_id, trigger, status, started_at, finished_at, items_json, session_ids_json
          ) VALUES ('run_legacy_1', 'auto_legacy_1', 'manual', 'ok', 1000, 2000, '[]', '[]');
        `);
        raw.close();
      }

      const store = createSqliteStore({ filename: dbPath });
      try {
        const legacyRun = await store.automations.getRun("run_legacy_1");
        expect(legacyRun?.id).toBe("run_legacy_1");
        expect(legacyRun?.tokens).toBe(0);
        expect(legacyRun?.cacheReadTokens).toBe(0);

        await store.automations.upsert({
          id: "auto_legacy_1",
          name: "Upgraded Auto",
          scope: { kind: "global" },
          enabled: true,
          trigger: { kind: "manual" },
          action: { kind: "notify", message: "hi" },
          policy: {
            overlap: "skip",
            catchUp: "once",
            jitterSeconds: 0,
            maxItemsPerRun: 1,
            maxActiveSessions: 1,
            runTimeoutMinutes: 60,
            maxConsecutiveFailures: 3,
            maxTokensPerRun: 2000,
            maxTokensPerDay: 5000,
            notify: { on: ["failed"] },
          },
          createdAt: 1000,
          updatedAt: 1000,
          state: { consecutiveFailures: 0, baselineDone: true },
        });

        await store.automations.upsertRun({
          id: "run_upgraded_2",
          automationId: "auto_legacy_1",
          trigger: "manual",
          status: "ok",
          startedAt: 3000,
          finishedAt: 4000,
          items: [],
          sessionIds: ["s1"],
          tokens: 1850,
          cacheReadTokens: 6400,
        });

        const upgradedRun = await store.automations.getRun("run_upgraded_2");
        expect(upgradedRun?.tokens).toBe(1850);
        expect(upgradedRun?.cacheReadTokens).toBe(6400);

        expect(
          await store.automations.addDailyTokens("auto_legacy_1", "2026-12-06", 1200),
        ).toBe(1200);
        expect(
          await store.automations.addDailyTokens("auto_legacy_1", "2026-12-06", 650),
        ).toBe(1850);
        expect(
          await store.automations.addDailyTokens(
            GLOBAL_AUTOMATION_BUDGET_ID,
            "2026-12-06",
            1850,
          ),
        ).toBe(1850);

        expect(await store.automations.listDailyTokens("2026-12-06")).toEqual({
          auto_legacy_1: 1850,
          [GLOBAL_AUTOMATION_BUDGET_ID]: 1850,
        });

        // Deleting automation clears its daily ledger while preserving global "*"
        await store.automations.delete("auto_legacy_1");
        expect(await store.automations.getDailyTokens("auto_legacy_1", "2026-12-06")).toBe(0);
        expect(
          await store.automations.getDailyTokens(GLOBAL_AUTOMATION_BUDGET_ID, "2026-12-06"),
        ).toBe(1850);
      } finally {
        await store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("upgrades automation_token_days that only had a tokens column", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-days-mig-"));
    const dbPath = path.join(tmpDir, "legacy-days.sqlite");
    const req = createRequire(import.meta.url);
    const seedSql = `
      CREATE TABLE automation_token_days (
        automation_id TEXT NOT NULL,
        day TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (automation_id, day)
      );
      INSERT INTO automation_token_days (automation_id, day, tokens)
      VALUES ('auto_legacy_days', '2026-12-06', 4321);
      INSERT INTO automation_token_days (automation_id, day, tokens)
      VALUES ('*', '2026-12-06', 8765);
    `;

    try {
      if ("Bun" in globalThis) {
        const { Database } = req("bun:sqlite") as {
          Database: new (p: string) => { exec(sql: string): void; close(): void };
        };
        const raw = new Database(dbPath);
        raw.exec(seedSql);
        raw.close();
      } else {
        const { DatabaseSync } = req("node:sqlite") as {
          DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
        };
        const raw = new DatabaseSync(dbPath);
        raw.exec(seedSql);
        raw.close();
      }

      const store = createSqliteStore({ filename: dbPath });
      try {
        expect(
          await store.automations.getDailyTokenUsage("auto_legacy_days", "2026-12-06"),
        ).toEqual({
          tokens: 4321,
          breakdown: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        });
        expect(
          await store.automations.getDailyTokenUsage(
            GLOBAL_AUTOMATION_BUDGET_ID,
            "2026-12-06",
          ),
        ).toEqual({
          tokens: 8765,
          breakdown: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        });
        expect(await store.automations.listDailyTokenUsage("2026-12-06")).toEqual({
          auto_legacy_days: {
            tokens: 4321,
            breakdown: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          },
          [GLOBAL_AUTOMATION_BUDGET_ID]: {
            tokens: 8765,
            breakdown: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          },
        });
      } finally {
        await store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
