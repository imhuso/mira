import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

describe("SqliteSecretaryStore", () => {
  it("persists proposals, dispatches, grants, and audits across restarts and enforces atomic CAS proposal claims", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sec-sqlite-"));
    const dbFile = path.join(tmpDir, "state.sqlite");

    try {
      const store1 = createSqliteStore({ filename: dbFile });
      const sec1 = store1.secretary;

      await sec1.insertProposal({
        id: "sprop_1",
        secretaryId: "default",
        kind: "session_create",
        payload: { projectId: "proj_1", projectName: "mira", prompt: "Run tests" },
        status: "pending",
        originSessionId: "sec_sess_1",
        createdAt: 1000,
      });

      // Atomic CAS: only the first transition from pending -> executing succeeds
      const [claimA, claimB] = await Promise.all([
        sec1.transitionProposalStatus("sprop_1", "pending", "executing", {
          decidedAt: 1100,
        }),
        sec1.transitionProposalStatus("sprop_1", "pending", "executing", {
          decidedAt: 1101,
        }),
      ]);
      expect([claimA, claimB].filter(Boolean).length).toBe(1);

      await sec1.transitionProposalStatus("sprop_1", "executing", "completed", {
        decidedAt: 1200,
        result: { ok: true, sessionId: "disp_sess_1" },
      });

      await sec1.upsertDispatch({
        sessionId: "disp_sess_1",
        secretaryId: "default",
        origin: "dispatch",
        originSessionId: "sec_sess_1",
        projectId: "proj_1",
        projectName: "mira",
        cwd: "/tmp/mira",
        goal: "Verify all tests pass",
        autoContinueCount: 1,
        maxContinues: 10,
        status: "running",
        createdAt: 1200,
        updatedAt: 1250,
      });

      await sec1.upsertDispatch({
        sessionId: "grant_sess_1",
        secretaryId: "default",
        origin: "grant",
        projectName: "mira",
        cwd: "/tmp/mira",
        goal: "Follow up on user task",
        autoContinueCount: 0,
        maxContinues: 0,
        status: "running",
        createdAt: 1260,
        updatedAt: 1260,
      });

      await sec1.upsertGrant({
        sessionId: "existing_sess_9",
        secretaryId: "default",
        grantedBy: "user_mention",
        createdAt: 1300,
      });

      await sec1.insertAudit({
        id: "saud_1",
        secretaryId: "default",
        originSessionId: "sec_sess_1",
        action: "session_create",
        targetId: "disp_sess_1",
        status: "executed",
        detail: { projectName: "mira" },
        createdAt: 1200,
      });

      const note = {
        id: "snote_1",
        secretaryId: "default",
        kind: "requirement" as const,
        cwd: "/tmp/mira",
        projectName: "mira",
        text: "Do not merge yet",
        createdAt: 1400,
        updatedAt: 1400,
      };
      await sec1.upsertNote(note);
      await sec1.upsertNote({ ...note, text: "Do not merge before Friday", updatedAt: 1500 });
      await sec1.upsertNote({
        id: "snote_2",
        secretaryId: "default",
        kind: "task",
        text: "Review the release notes",
        createdAt: 1450,
        updatedAt: 1450,
      });

      await store1.close();

      // Re-open database to verify Core restart persistence
      const store2 = createSqliteStore({ filename: dbFile });
      const sec2 = store2.secretary;

      const proposal = await sec2.getProposal("sprop_1");
      expect(proposal?.status).toBe("completed");
      expect(proposal?.result).toEqual({ ok: true, sessionId: "disp_sess_1" });

      const dispatch = await sec2.getDispatch("disp_sess_1");
      expect(dispatch?.goal).toBe("Verify all tests pass");
      expect(dispatch?.autoContinueCount).toBe(1);
      expect(dispatch?.origin).toBe("dispatch");

      const grantDispatch = await sec2.getDispatch("grant_sess_1");
      expect(grantDispatch?.origin).toBe("grant");
      expect(grantDispatch?.maxContinues).toBe(0);
      expect(await sec2.deleteDispatch("grant_sess_1")).toBe(true);
      expect(await sec2.getDispatch("grant_sess_1")).toBeUndefined();

      const grants = await sec2.listGrants("default");
      expect(grants.map((g) => g.sessionId)).toEqual(["existing_sess_9"]);

      expect(await sec2.listNotes("default")).toEqual([
        {
          id: "snote_1",
          secretaryId: "default",
          kind: "requirement",
          cwd: "/tmp/mira",
          projectName: "mira",
          text: "Do not merge before Friday",
          createdAt: 1400,
          updatedAt: 1500,
        },
        {
          id: "snote_2",
          secretaryId: "default",
          kind: "task",
          text: "Review the release notes",
          createdAt: 1450,
          updatedAt: 1450,
        },
      ]);
      expect(await sec2.deleteNote("snote_1")).toBe(true);
      expect((await sec2.listNotes("default")).map((n) => n.id)).toEqual(["snote_2"]);

      const audits = await sec2.listAudit({ since: 1000 });
      expect(audits.length).toBe(1);
      expect(audits[0]?.action).toBe("session_create");

      await store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migrates legacy secretary_proposals tables additively and enforces request dedupe and submitter counts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sec-migrate-"));
    const dbFile = path.join(tmpDir, "state.sqlite");

    try {
      const { createRequire } = await import("node:module");
      const req = createRequire(import.meta.url);
      const Database =
        "Bun" in globalThis
          ? (req("bun:sqlite") as {
              Database: new (p: string) => { exec(sql: string): void; close(): void };
            }).Database
          : (req("node:sqlite") as {
              DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
            }).DatabaseSync;
      const legacy = new Database(dbFile);
      legacy.exec(`
        CREATE TABLE secretary_proposals (
          id TEXT PRIMARY KEY,
          secretary_id TEXT NOT NULL DEFAULT 'default',
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL,
          origin_session_id TEXT,
          created_at INTEGER NOT NULL,
          decided_at INTEGER,
          result_json TEXT
        );
        INSERT INTO secretary_proposals (
          id, secretary_id, kind, payload_json, status, created_at
        ) VALUES (
          'sprop_legacy', 'default', 'session_create', '{"projectId":"p1","prompt":"hi"}', 'pending', 100
        );
      `);
      legacy.close();

      const store = createSqliteStore({ filename: dbFile });
      const sec = store.secretary;

      const oldRow = await sec.getProposal("sprop_legacy");
      expect(oldRow?.id).toBe("sprop_legacy");
      expect(oldRow?.externalDedupeKey).toBeUndefined();

      await sec.insertProposal({
        id: "sprop_ext_1",
        secretaryId: "default",
        kind: "session_create",
        payload: {
          projectId: "p1",
          externalIntake: true,
          externalOrigin: {
            channelId: "ext-bot",
            peerId: "-1001",
            messageId: "42",
            senderKey: "user:7",
            originalText: "add dark mode",
          },
        },
        status: "pending",
        externalDedupeKey: "ext-bot:-1001:42",
        externalSubmitterKey: "ext-bot:-1001:user:7",
        createdAt: 1000,
      });

      await expect(
        sec.insertProposal({
          id: "sprop_ext_dup",
          secretaryId: "default",
          kind: "session_create",
          payload: { projectId: "p1" },
          status: "pending",
          externalDedupeKey: "ext-bot:-1001:42",
          externalSubmitterKey: "ext-bot:-1001:user:7",
          createdAt: 1001,
        }),
      ).rejects.toThrow(/UNIQUE constraint/i);

      await sec.transitionProposalStatus("sprop_ext_1", "pending", "completed", {
        decidedAt: 1200,
        result: { ok: true, sessionId: "sess_abc" },
      });

      await sec.insertProposal({
        id: "sprop_ext_2",
        secretaryId: "default",
        kind: "session_create",
        payload: { projectId: "p1" },
        status: "pending",
        externalDedupeKey: "ext-bot:-1001:43",
        externalSubmitterKey: "ext-bot:-1001:user:7",
        createdAt: 2000,
      });

      expect((await sec.getProposalByDedupeKey?.("ext-bot:-1001:42"))?.id).toBe(
        "sprop_ext_1",
      );
      expect((await sec.getProposalByResultSessionId?.("sess_abc"))?.id).toBe(
        "sprop_ext_1",
      );
      expect(
        await sec.countProposalsBySubmitter?.("ext-bot:-1001:user:7", {
          status: "pending",
        }),
      ).toBe(1);
      expect(
        await sec.countProposalsBySubmitter?.("ext-bot:-1001:user:7", {
          sinceCreatedAt: 500,
        }),
      ).toBe(2);
      expect(
        await sec.countProposalsBySubmitter?.("ext-bot:-1001:user:7", {
          sinceCreatedAt: 1500,
        }),
      ).toBe(1);

      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("repairs a latest-version (user_version = 25) database missing external_dedupe_key and external_submitter_key while preserving old proposals", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sec-repair-v25-"));
    const dbFile = path.join(tmpDir, "state.sqlite");

    try {
      const { createRequire } = await import("node:module");
      const req = createRequire(import.meta.url);
      const Database =
        "Bun" in globalThis
          ? (req("bun:sqlite") as {
              Database: new (p: string) => {
                exec(sql: string): void;
                prepare(sql: string): { all(): Array<Record<string, unknown>> };
                close(): void;
              };
            }).Database
          : (req("node:sqlite") as {
              DatabaseSync: new (p: string) => {
                exec(sql: string): void;
                prepare(sql: string): { all(): Array<Record<string, unknown>> };
                close(): void;
              };
            }).DatabaseSync;

      const latestMissing = new Database(dbFile);
      latestMissing.exec(`
        PRAGMA user_version = 25;
        CREATE TABLE secretary_proposals (
          id TEXT PRIMARY KEY,
          secretary_id TEXT NOT NULL DEFAULT 'default',
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL,
          origin_session_id TEXT,
          created_at INTEGER NOT NULL,
          decided_at INTEGER,
          result_json TEXT
        );
        INSERT INTO secretary_proposals (
          id, secretary_id, kind, payload_json, status, created_at
        ) VALUES (
          'sprop_v25_old', 'default', 'session_create', '{"projectId":"p1","prompt":"keep me"}', 'pending', 500
        );
      `);
      latestMissing.close();

      const store = createSqliteStore({ filename: dbFile });
      const oldRow = await store.secretary.getProposal("sprop_v25_old");
      expect(oldRow?.id).toBe("sprop_v25_old");
      expect(oldRow?.payload).toEqual({ projectId: "p1", prompt: "keep me" });
      expect(oldRow?.externalDedupeKey).toBeUndefined();
      expect(oldRow?.externalSubmitterKey).toBeUndefined();

      await store.secretary.insertProposal({
        id: "sprop_v25_new",
        secretaryId: "default",
        kind: "session_create",
        payload: { projectId: "p1" },
        status: "pending",
        externalDedupeKey: "ext-bot:-1001:99",
        externalSubmitterKey: "ext-bot:-1001:user:9",
        createdAt: 600,
      });
      await expect(
        store.secretary.insertProposal({
          id: "sprop_v25_dup",
          secretaryId: "default",
          kind: "session_create",
          payload: { projectId: "p1" },
          status: "pending",
          externalDedupeKey: "ext-bot:-1001:99",
          externalSubmitterKey: "ext-bot:-1001:user:9",
          createdAt: 601,
        }),
      ).rejects.toThrow(/UNIQUE constraint/i);
      await store.close();

      const inspect = new Database(dbFile);
      const cols = inspect
        .prepare("PRAGMA table_info(secretary_proposals)")
        .all()
        .map((c) => String(c.name));
      const indexes = inspect
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'secretary_proposals'",
        )
        .all()
        .map((r) => String(r.name));
      inspect.close();

      expect(cols).toContain("external_dedupe_key");
      expect(cols).toContain("external_submitter_key");
      expect(indexes).toContain("idx_secretary_proposals_external_dedupe");
      expect(indexes).toContain("idx_secretary_proposals_external_submitter");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
