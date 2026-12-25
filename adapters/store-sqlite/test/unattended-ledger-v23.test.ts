import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/index.ts";

describe("@mira/store-sqlite unattended_ledger v23", () => {
  const dirs: string[] = [];
  const stores: SqliteStore[] = [];

  afterEach(async () => {
    for (const s of stores.splice(0)) {
      await s.close().catch(() => {});
    }
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function tmpDb(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return path.join(dir, "state.sqlite");
  }

  it("upgrades a v22 SQLite database to v23 and reads legacy decisions conservatively", async () => {
    const dbPath = tmpDb("mira-v22-v23-");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE unattended_ledger (
        id TEXT PRIMARY KEY,
        code TEXT,
        batch_id TEXT,
        repo_root TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        detail TEXT,
        payload_json TEXT,
        source TEXT NOT NULL DEFAULT 'lead',
        resolved INTEGER NOT NULL DEFAULT 0,
        resolved_choice TEXT,
        resolved_note TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      INSERT INTO unattended_ledger (
        id, repo_root, session_id, kind, summary, detail, payload_json, source, resolved, created_at
      ) VALUES (
        'ul_legacy_1', '/tmp/legacy-repo', 'sess_old', 'decision', 'Legacy decision',
        '依据：先例', '{"topic":"Old Topic","choice":"Old Choice","basis":"先例"}', 'lead', 1, 1700000000000
      );
      PRAGMA user_version = 22;
    `);
    raw.close();

    const store = new SqliteStore({ filename: dbPath });
    stores.push(store);

    const checkDb = new DatabaseSync(dbPath);
    const ver = Number(
      (checkDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
    );
    checkDb.close();
    expect(ver).toBe(25);

    const legacy = await store.unattended.getLedger("ul_legacy_1");
    expect(legacy).toBeDefined();
    expect(legacy?.status).toBe("active");
    expect(legacy?.decider).toEqual({ kind: "session" });
    expect(legacy?.seenAt).toBeUndefined();
    // Unknown reversibility on legacy row MUST NOT be presented as certain
    expect(legacy?.reversible).toBeUndefined();

    // Unique event_key index deduplicates replays and concurrent inserts
    const first = await store.unattended.insertLedgerIfAbsentByEventKey!({
      id: "ul_new_1",
      repoRoot: "/tmp/legacy-repo",
      sessionId: "sess_new",
      kind: "decision",
      summary: "First",
      topic: "Topic",
      choice: "A",
      decider: { kind: "external", id: "ext", label: "Claude Code" },
      eventKey: "ask:a1",
      reversible: true,
      status: "active",
      source: "ask",
      resolved: true,
      createdAt: Date.now(),
    });
    const dup = await store.unattended.insertLedgerIfAbsentByEventKey!({
      id: "ul_new_2",
      repoRoot: "/tmp/legacy-repo",
      sessionId: "sess_new",
      kind: "decision",
      summary: "Duplicate",
      topic: "Topic",
      choice: "B",
      decider: { kind: "secretary" },
      eventKey: "ask:a1",
      reversible: true,
      status: "active",
      source: "ask",
      resolved: true,
      createdAt: Date.now(),
    });
    expect(first.inserted).toBe(true);
    expect(dup.inserted).toBe(false);
    expect(dup.entry.id).toBe("ul_new_1");
    expect(dup.entry.choice).toBe("A");
    expect(dup.entry.decider?.kind).toBe("external");

    // Enrich basis & tighten reversibility without altering decider/choice or loosening
    const enriched = await store.unattended.enrichDecisionByEventKey!("ask:a1", {
      basis: "Prior precedent",
      reversible: false,
      irreversibleReason: "Already published",
    });
    expect(enriched?.basis).toBe("Prior precedent");
    expect(enriched?.choice).toBe("A");
    expect(enriched?.decider?.kind).toBe("external");
    expect(enriched?.reversible).toBe(false);
    expect(enriched?.irreversibleReason).toBe("Already published");

    const attemptLoosen = await store.unattended.enrichDecisionByEventKey!("ask:a1", {
      reversible: true,
    });
    expect(attemptLoosen?.reversible).toBe(false);
  });

  it("enforces atomic reversal CAS, atomic delivery claim CAS, restart pending recovery, and cleanup/30d-prune protection with link preservation", async () => {
    const dbPath = tmpDb("mira-v23-ops-");
    const store = new SqliteStore({ filename: dbPath });
    stores.push(store);

    const repoRoot = "/tmp/mira-repo";
    const now = Date.now();
    await store.unattended.insertLedger({
      id: "ul_orig_1",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "Cache → LRU",
      topic: "Cache",
      choice: "LRU",
      decider: { kind: "external", id: "ext", label: "Antigravity" },
      eventKey: "ask:cache_1",
      reversible: true,
      status: "active",
      source: "ask",
      resolved: true,
      createdAt: now,
    });

    // Atomic reversal CAS: only the first wins
    const rev1 = await store.unattended.reverseDecisionAtomic!(
      "ul_orig_1",
      "reversed",
      {
        id: "ul_rev_1",
        repoRoot,
        sessionId: "sess_1",
        kind: "decision",
        summary: "改判「Cache」→ TTL",
        topic: "Cache",
        choice: "TTL",
        decider: { kind: "user", label: "用户" },
        reversible: true,
        status: "active",
        reversesId: "ul_orig_1",
        delivery: { state: "pending", attempts: 1, updatedAt: now },
        seenAt: now,
        source: "user",
        resolved: true,
        createdAt: now,
      },
      now,
    );
    expect(rev1.ok).toBe(true);

    const rev2 = await store.unattended.reverseDecisionAtomic!(
      "ul_orig_1",
      "withdrawn",
      {
        id: "ul_rev_2",
        repoRoot,
        sessionId: "sess_1",
        kind: "decision",
        summary: "撤回",
        decider: { kind: "user", label: "用户" },
        reversible: true,
        status: "active",
        reversesId: "ul_orig_1",
        delivery: { state: "pending", attempts: 1, updatedAt: now },
        seenAt: now,
        source: "user",
        resolved: true,
        createdAt: now,
      },
      now,
    );
    expect(rev2.ok).toBe(false);
    if (!rev2.ok) {
      expect(rev2.reason).toBe("already_reversed");
    }

    // Core restart recovery flips `pending` -> `undelivered`
    const flipped = await store.unattended.markPendingDeliveriesUndelivered!(
      "Core restarted",
      now + 1000,
    );
    expect(flipped).toBe(1);
    expect((await store.unattended.getLedger("ul_rev_1"))?.delivery?.state).toBe(
      "undelivered",
    );

    // Atomic delivery claim CAS: first claim moves undelivered -> pending, second gets claimed=false
    const claim1 = await store.unattended.claimDeliveryAttempt!("ul_rev_1", now + 2000);
    const claim2 = await store.unattended.claimDeliveryAttempt!("ul_rev_1", now + 2001);
    expect(claim1.claimed).toBe(true);
    expect(claim1.entry?.delivery?.attempts).toBe(2);
    expect(claim1.entry?.delivery?.state).toBe("pending");
    expect(claim2.claimed).toBe(false);

    // Put back to undelivered to test cleanup protection
    await store.unattended.updateDeliveryState!("ul_rev_1", "undelivered", {
      error: "network",
      updatedAt: now + 3000,
    });

    // Also add an unseen delegated decision and a resolved blocker
    await store.unattended.insertLedger({
      id: "ul_unseen_1",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "Unseen decision",
      decider: { kind: "secretary" },
      reversible: true,
      status: "active",
      source: "ask",
      resolved: true,
      createdAt: now,
    });
    await store.unattended.insertLedger({
      id: "ul_blocker_1",
      repoRoot,
      sessionId: "sess_1",
      kind: "blocker",
      summary: "Resolved blocker",
      source: "lead",
      resolved: true,
      createdAt: now,
      resolvedAt: now,
    });

    // Automatic clearLedgerForRepo keeps unseen delegated decision AND both sides of undelivered reversal link
    const cleared = await store.unattended.clearLedgerForRepo(repoRoot);
    expect(cleared).toBe(1); // only ul_blocker_1 removed
    const keptIds = (
      await store.unattended.listLedger({ repoRoot, includeResolved: true })
    ).map((e) => e.id);
    expect(keptIds).toEqual(["ul_orig_1", "ul_rev_1", "ul_unseen_1"]);

    // 30-day prune also protects unseen delegated decisions & both sides of undelivered reversal links
    const ancient = now - 60 * 24 * 60 * 60 * 1000;
    const raw = new DatabaseSync(dbPath);
    raw
      .prepare("UPDATE unattended_ledger SET created_at = ?, resolved_at = ?")
      .run(ancient, ancient);
    raw.close();

    store.pruneStaleData(now);
    const afterPruneIds = (
      await store.unattended.listLedger({ repoRoot, includeResolved: true })
    ).map((e) => e.id);
    expect(afterPruneIds).toEqual(["ul_orig_1", "ul_rev_1", "ul_unseen_1"]);

    // Once marked seen and delivered, 30-day prune cleans them cleanly
    await store.unattended.markDecisionsSeen!({ ids: ["ul_unseen_1"] }, now);
    await store.unattended.updateDeliveryState!("ul_rev_1", "delivered", {
      updatedAt: now,
    });
    store.pruneStaleData(now);
    expect(
      await store.unattended.listLedger({ repoRoot, includeResolved: true }),
    ).toEqual([]);

    // Force clear purges even unseen entries (explicit user project removal)
    await store.unattended.insertLedger({
      id: "ul_force_1",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "Unseen",
      decider: { kind: "external" },
      status: "active",
      source: "ask",
      resolved: true,
      createdAt: now,
    });
    expect(
      await store.unattended.clearLedgerForRepo(repoRoot, { force: true }),
    ).toBe(1);
    expect(
      await store.unattended.listLedger({ repoRoot, includeResolved: true }),
    ).toEqual([]);
  });

  it("refuses atomic delivery claim on superseded reversals, keeps multi-hop chains together, and clears seen_at when folding new auto-allow approvals", async () => {
    const dbPath = tmpDb("mira-v23-fixes-");
    const store = new SqliteStore({ filename: dbPath });
    stores.push(store);

    const repoRoot = "/tmp/mira-chain-repo";
    const now = Date.now();
    await store.unattended.insertLedger({
      id: "ul_o",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "Topic → A",
      topic: "Topic",
      choice: "A",
      decider: { kind: "external", id: "ext", label: "Driver" },
      eventKey: "ask:chain_1",
      reversible: true,
      status: "active",
      source: "ask",
      resolved: true,
      createdAt: now,
    });

    // Reverse O -> R1 (leave R1 undelivered)
    const r1Res = await store.unattended.reverseDecisionAtomic!(
      "ul_o",
      "reversed",
      {
        id: "ul_r1",
        repoRoot,
        sessionId: "sess_1",
        kind: "decision",
        summary: "改判 → B",
        topic: "Topic",
        choice: "B",
        decider: { kind: "user", label: "用户" },
        reversible: true,
        status: "active",
        reversesId: "ul_o",
        delivery: { state: "undelivered", attempts: 1, error: "busy", updatedAt: now },
        seenAt: now,
        source: "user",
        resolved: true,
        createdAt: now,
      },
      now,
    );
    expect(r1Res.ok).toBe(true);

    // Reverse R1 -> R2 (R1 becomes superseded while still undelivered; R2 is active & undelivered)
    const r2Res = await store.unattended.reverseDecisionAtomic!(
      "ul_r1",
      "reversed",
      {
        id: "ul_r2",
        repoRoot,
        sessionId: "sess_1",
        kind: "decision",
        summary: "改判 → C",
        topic: "Topic",
        choice: "C",
        decider: { kind: "user", label: "用户" },
        reversible: true,
        status: "active",
        reversesId: "ul_r1",
        delivery: { state: "undelivered", attempts: 1, error: "busy", updatedAt: now },
        seenAt: now,
        source: "user",
        resolved: true,
        createdAt: now,
      },
      now,
    );
    expect(r2Res.ok).toBe(true);

    // Atomic claim on superseded R1 MUST fail even though delivery_state is undelivered
    const claimR1 = await store.unattended.claimDeliveryAttempt!("ul_r1", now + 100);
    expect(claimR1.claimed).toBe(false);
    expect(claimR1.entry?.status).toBe("reversed");
    expect(claimR1.entry?.delivery?.state).toBe("undelivered");

    // While R2 is active & undelivered, clearLedgerForRepo keeps the entire O <-> R1 <-> R2 chain
    expect(await store.unattended.clearLedgerForRepo(repoRoot)).toBe(0);
    expect(
      (await store.unattended.listLedger({ repoRoot, includeResolved: true })).map((e) => e.id),
    ).toEqual(["ul_o", "ul_r1", "ul_r2"]);

    // Once R2 is delivered, superseded undelivered R1 no longer blocks clearLedgerForRepo or 30d prune
    await store.unattended.updateDeliveryState!("ul_r2", "delivered", { updatedAt: now + 200 });
    const ancient = now - 60 * 24 * 60 * 60 * 1000;
    const raw = new DatabaseSync(dbPath);
    raw
      .prepare("UPDATE unattended_ledger SET created_at = ?, resolved_at = ?")
      .run(ancient, ancient);
    raw.close();

    store.pruneStaleData(now);
    expect(
      await store.unattended.listLedger({ repoRoot, includeResolved: true }),
    ).toEqual([]);

    // Also verify clearLedgerForRepo removes all 3 when R2 is delivered (fresh timestamps)
    await store.unattended.insertLedger({
      id: "ul_o2",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "Topic2 → A",
      decider: { kind: "external" },
      reversible: true,
      status: "reversed",
      reversedById: "ul_r1_2",
      seenAt: now,
      source: "ask",
      resolved: true,
      createdAt: now,
    });
    await store.unattended.insertLedger({
      id: "ul_r1_2",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "R1",
      decider: { kind: "user" },
      reversible: true,
      status: "reversed",
      reversesId: "ul_o2",
      reversedById: "ul_r2_2",
      delivery: { state: "undelivered", attempts: 1, error: "busy", updatedAt: now },
      seenAt: now,
      source: "user",
      resolved: true,
      createdAt: now,
    });
    await store.unattended.insertLedger({
      id: "ul_r2_2",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "R2",
      decider: { kind: "user" },
      reversible: true,
      status: "active",
      reversesId: "ul_r1_2",
      delivery: { state: "delivered", attempts: 1, updatedAt: now },
      seenAt: now,
      source: "user",
      resolved: true,
      createdAt: now,
    });
    expect(await store.unattended.clearLedgerForRepo(repoRoot)).toBe(3);

    // Defect 5: updateLedgerOccurrences with clearSeenAt resets seen_at to NULL
    await store.unattended.insertLedger({
      id: "ul_auto_1",
      repoRoot,
      sessionId: "sess_1",
      kind: "decision",
      summary: "自动放行「edit」",
      decider: { kind: "session", id: "sess_1", label: "无人值守自动放行" },
      eventKey: "auto-allow:sess_1:edit:b1",
      reversible: false,
      status: "active",
      occurrences: 1,
      toolName: "edit",
      foldedApprovalIds: ["ap_1"],
      seenAt: now,
      source: "system",
      resolved: true,
      createdAt: now,
    });
    expect(
      await store.unattended.listLedger({ repoRoot, includeResolved: true, unseenOnly: true }),
    ).toEqual([]);

    await store.unattended.updateLedgerOccurrences!("ul_auto_1", 2, {
      summary: "自动放行「edit」（×2）",
      foldedApprovalIds: ["ap_1", "ap_2"],
      clearSeenAt: true,
    });
    const refreshed = await store.unattended.getLedger("ul_auto_1");
    expect(refreshed?.occurrences).toBe(2);
    expect(refreshed?.seenAt).toBeUndefined();
    expect(
      (await store.unattended.listLedger({ repoRoot, includeResolved: true, unseenOnly: true })).map(
        (e) => e.id,
      ),
    ).toEqual(["ul_auto_1"]);
    // Protected from clearLedgerForRepo again because seen_at was cleared
    expect(await store.unattended.clearLedgerForRepo(repoRoot)).toBe(0);
  });
});
