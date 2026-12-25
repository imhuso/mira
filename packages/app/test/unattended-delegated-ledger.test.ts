import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  UnattendedClearLedgerOptions,
  UnattendedDecisionEnrichPatch,
  UnattendedDecisionSeenFilter,
  UnattendedDeliveryState,
  UnattendedLedgerEntry,
  UnattendedLedgerFoldPatch,
  UnattendedLedgerQuery,
  UnattendedReverseAtomicResult,
  UnattendedStateRecord,
  UnattendedStore,
} from "@mira/store-api";
import { UI_PAGE_CONTRIBUTION_POINT, type CallerContext } from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayeredConfigService } from "../src/config/index.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import {
  SESSION_EVENT_TOPIC,
  type PendingApprovalRecord,
  type SessionService,
  type SessionSummary,
} from "../src/session-service.ts";
import { AskManager, SESSION_ASK_RESOLVED_TOPIC } from "../src/tools/ask-tool.ts";
import {
  ANSWERED_REDACTED_PLACEHOLDER,
  attributeDecision,
  formatApprovalDecisionContent,
  formatAskDecisionContent,
} from "../src/unattended-attribution.ts";
import {
  UNATTENDED_LEDGER_UPDATED_TOPIC,
  UNATTENDED_PAGE_ID,
  UnattendedService,
} from "../src/unattended-service.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSession(
  overrides: Partial<SessionSummary> & { id: string; cwd: string },
): SessionSummary {
  return {
    status: "idle",
    runtimeId: "pi",
    permissionMode: "auto",
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    ...overrides,
  } as SessionSummary;
}

/**
 * In-memory UnattendedStore implementing the full v23 contract (including
 * eventKey uniqueness, atomic CAS reversal, delivery claim CAS, restart pending
 * recovery, and protected cleanup) so L4 tests never import L1 adapters.
 */
function createMemoryUnattendedStore(): UnattendedStore & {
  readonly rows: Map<string, UnattendedLedgerEntry>;
} {
  const states = new Map<string, UnattendedStateRecord>();
  const rows = new Map<string, UnattendedLedgerEntry>();

  const collectProtectedIds = (entries: readonly UnattendedLedgerEntry[]): Set<string> => {
    const byId = new Map<string, UnattendedLedgerEntry>();
    for (const e of entries) byId.set(e.id, e);
    const out = new Set<string>();
    const queue: UnattendedLedgerEntry[] = [];
    for (const e of entries) {
      const unseenDelegated =
        e.kind === "decision" &&
        e.seenAt === undefined &&
        (e.decider?.kind ?? "session") !== "user";
      const undeliveredReversal =
        e.kind === "decision" &&
        Boolean(e.reversesId) &&
        (e.status ?? "active") === "active" &&
        (e.delivery?.state === "pending" || e.delivery?.state === "undelivered");
      if (unseenDelegated || undeliveredReversal) {
        out.add(e.id);
        queue.push(e);
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const linkedId of [cur.reversesId, cur.reversedById]) {
        if (!linkedId || out.has(linkedId)) continue;
        out.add(linkedId);
        const linked = byId.get(linkedId);
        if (linked) queue.push(linked);
      }
    }
    return out;
  };

  return {
    rows,
    async upsertState(record: UnattendedStateRecord) {
      states.set(record.scope, record);
    },
    async getState(scope: string) {
      return states.get(scope);
    },
    async listStates() {
      return [...states.values()];
    },
    async deleteState(scope: string) {
      return states.delete(scope);
    },
    async insertLedger(entry: UnattendedLedgerEntry) {
      rows.set(entry.id, entry);
      return entry;
    },
    async insertLedgerIfAbsentByEventKey(entry: UnattendedLedgerEntry) {
      if (entry.eventKey) {
        for (const existing of rows.values()) {
          if (existing.eventKey === entry.eventKey) {
            return { entry: existing, inserted: false };
          }
        }
      }
      rows.set(entry.id, entry);
      return { entry, inserted: true };
    },
    async getLedgerByEventKey(eventKey: string) {
      for (const existing of rows.values()) {
        if (existing.eventKey === eventKey) return existing;
      }
      return undefined;
    },
    async enrichDecisionByEventKey(
      eventKey: string,
      patch: UnattendedDecisionEnrichPatch,
    ) {
      for (const [id, existing] of rows) {
        if (existing.eventKey !== eventKey || existing.kind !== "decision") continue;
        const tightened = existing.reversible === false || patch.reversible === false;
        const next: UnattendedLedgerEntry = {
          ...existing,
          ...(patch.basis !== undefined ? { basis: patch.basis } : {}),
          ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
          ...(tightened
            ? {
                reversible: false,
                irreversibleReason:
                  existing.reversible === false
                    ? existing.irreversibleReason
                    : (patch.irreversibleReason ?? existing.irreversibleReason ?? "决策已标记为不可撤回"),
              }
            : {}),
        };
        rows.set(id, next);
        return next;
      }
      return undefined;
    },
    async reverseDecisionAtomic(
      originalId: string,
      nextStatus: "reversed" | "withdrawn",
      reversalEntry: UnattendedLedgerEntry,
      seenAt = Date.now(),
    ): Promise<UnattendedReverseAtomicResult> {
      const existing = rows.get(originalId);
      if (!existing) return { ok: false, reason: "not_found" };
      if (existing.kind !== "decision") {
        return { ok: false, reason: "not_decision", entry: existing };
      }
      if (existing.reversible === false) {
        return { ok: false, reason: "irreversible", entry: existing };
      }
      if ((existing.status ?? "active") !== "active") {
        return { ok: false, reason: "already_reversed", entry: existing };
      }
      const updated: UnattendedLedgerEntry = {
        ...existing,
        status: nextStatus,
        reversedById: reversalEntry.id,
        seenAt: existing.seenAt ?? seenAt,
      };
      rows.set(originalId, updated);
      rows.set(reversalEntry.id, reversalEntry);
      return { ok: true, original: updated, reversal: reversalEntry };
    },
    async claimDeliveryAttempt(id: string, updatedAt = Date.now()) {
      const existing = rows.get(id);
      if (
        !existing ||
        existing.delivery?.state !== "undelivered" ||
        (existing.status ?? "active") !== "active"
      ) {
        return { claimed: false, ...(existing ? { entry: existing } : {}) };
      }
      const next: UnattendedLedgerEntry = {
        ...existing,
        delivery: {
          state: "pending",
          attempts: (existing.delivery.attempts ?? 0) + 1,
          ...(existing.delivery.sessionId
            ? { sessionId: existing.delivery.sessionId }
            : {}),
          updatedAt,
        },
      };
      rows.set(id, next);
      return { claimed: true, entry: next };
    },
    async updateDeliveryState(
      id: string,
      state: UnattendedDeliveryState,
      opts?: { error?: string; sessionId?: string; updatedAt?: number },
    ) {
      const existing = rows.get(id);
      if (!existing) return undefined;
      const prev = existing.delivery ?? { state: "pending" as const, attempts: 1 };
      const next: UnattendedLedgerEntry = {
        ...existing,
        delivery: {
          state,
          attempts: prev.attempts,
          ...(state !== "delivered" && opts?.error ? { error: opts.error } : {}),
          ...(opts?.sessionId ?? prev.sessionId
            ? { sessionId: opts?.sessionId ?? prev.sessionId }
            : {}),
          updatedAt: opts?.updatedAt ?? Date.now(),
        },
      };
      rows.set(id, next);
      return next;
    },
    async markPendingDeliveriesUndelivered(error: string, updatedAt = Date.now()) {
      let n = 0;
      for (const [id, item] of rows) {
        if (item.delivery?.state === "pending") {
          rows.set(id, {
            ...item,
            delivery: {
              ...item.delivery,
              state: "undelivered",
              error: item.delivery.error ?? error,
              updatedAt,
            },
          });
          n += 1;
        }
      }
      return n;
    },
    async markDecisionsSeen(
      filter: UnattendedDecisionSeenFilter,
      seenAt = Date.now(),
    ) {
      const idSet = filter.ids?.length ? new Set(filter.ids) : undefined;
      const updatedIds: string[] = [];
      for (const [id, item] of rows) {
        if (item.kind !== "decision" || item.seenAt !== undefined) continue;
        if (idSet && !idSet.has(id)) continue;
        if (filter.repoRoot && item.repoRoot !== filter.repoRoot) continue;
        if (filter.sessionId && item.sessionId !== filter.sessionId) continue;
        if (filter.deciderKind && (item.decider?.kind ?? "session") !== filter.deciderKind) {
          continue;
        }
        if (filter.status && (item.status ?? "active") !== filter.status) continue;
        rows.set(id, { ...item, seenAt });
        updatedIds.push(id);
      }
      return { updatedCount: updatedIds.length, updatedIds };
    },
    async updateLedgerOccurrences(
      id: string,
      occurrences: number,
      patch?: UnattendedLedgerFoldPatch,
    ) {
      const existing = rows.get(id);
      if (!existing) return false;
      const base: UnattendedLedgerEntry = patch?.clearSeenAt
        ? (({ seenAt: _cleared, ...rest }) => rest)(existing)
        : existing;
      rows.set(id, {
        ...base,
        occurrences,
        ...(patch?.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch?.detail !== undefined ? { detail: patch.detail } : {}),
        ...(patch?.toolName !== undefined ? { toolName: patch.toolName } : {}),
        ...(patch?.foldedApprovalIds !== undefined
          ? { foldedApprovalIds: patch.foldedApprovalIds }
          : {}),
      });
      return true;
    },
    async getLedger(id: string) {
      return rows.get(id);
    },
    async listLedger(query?: UnattendedLedgerQuery) {
      return [...rows.values()]
        .filter((item) => {
          if (query?.repoRoot && item.repoRoot !== query.repoRoot) return false;
          if (query?.sessionId && item.sessionId !== query.sessionId) return false;
          if (query?.batchId && item.batchId !== query.batchId) return false;
          if (query?.kind && item.kind !== query.kind) return false;
          if (!query?.includeResolved && item.resolved) return false;
          if (
            query?.deciderKind &&
            (item.decider?.kind ?? (item.kind === "decision" ? "session" : undefined)) !==
              query.deciderKind
          ) {
            return false;
          }
          if (
            query?.status &&
            (item.status ?? (item.kind === "decision" ? "active" : undefined)) !==
              query.status
          ) {
            return false;
          }
          if (query?.unseenOnly && item.seenAt !== undefined) return false;
          return true;
        })
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async resolveLedger(id: string, note?: string, resolvedAt = Date.now(), choice?: string) {
      const item = rows.get(id);
      if (!item || item.resolved) return false;
      rows.set(id, {
        ...item,
        resolved: true,
        ...(choice ? { resolvedChoice: choice } : {}),
        ...(note ? { resolvedNote: note } : {}),
        resolvedAt,
      });
      return true;
    },
    async clearLedgerForRepo(repoRoot: string, options?: UnattendedClearLedgerOptions) {
      const repoItems = [...rows.values()].filter((e) => e.repoRoot === repoRoot);
      const protectedIds = options?.force ? new Set<string>() : collectProtectedIds(repoItems);
      let n = 0;
      for (const item of repoItems) {
        if (!protectedIds.has(item.id)) {
          rows.delete(item.id);
          n += 1;
        }
      }
      return n;
    },
  };
}

describe("unified delegated decision ledger & reversal", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  async function createHarness(opts?: {
    sessions?: Map<string, SessionSummary>;
    respondImpl?: (
      sid: string,
      reqId: string,
      decision: unknown,
    ) => Promise<{ readonly settled: boolean }>;
    beginPromptImpl?: (sid: string, input: { text: string }, meta?: unknown) => Promise<void>;
    createSessionImpl?: (input: { cwd: string; permissionMode?: string }) => Promise<SessionSummary>;
    inboxEnqueueImpl?: (item: unknown) => Promise<void>;
    pendingApprovals?: PendingApprovalRecord[];
    autopilotDriver?: { cwd: string; driver: { id: string; label?: string }; issueId?: string; hasMergedPr?: boolean };
  }) {
    const tmp = fs.realpathSync(makeTempDir("mira-"));
    dirs.push(tmp);
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const unattendedStore = createMemoryUnattendedStore();

    const kernel = createKernel();
    kernel.services.register("store", { unattended: unattendedStore }, "core");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "config.yml"),
      homeDir: tmp,
    });
    kernel.services.register("config.layered", layered, "core");

    const sessionsMap =
      opts?.sessions ??
      new Map<string, SessionSummary>([
        ["sess_main", makeFakeSession({ id: "sess_main", cwd: repoDir, title: "Main Task" })],
        [
          "sess_sec",
          makeFakeSession({
            id: "sess_sec",
            cwd: repoDir,
            title: "Secretary",
            metadata: { role: "secretary" },
          }),
        ],
        [
          "sess_other",
          makeFakeSession({ id: "sess_other", cwd: repoDir, title: "Other Agent" }),
        ],
        [
          "sess_child",
          makeFakeSession({
            id: "sess_child",
            cwd: repoDir,
            parentSessionId: "sess_main",
            title: "Child Agent",
          }),
        ],
      ]);

    const promptsDelivered: Array<{ sessionId: string; text: string; meta?: unknown }> = [];
    const inboxDelivered: Array<{ sessionId: string; kind: string; sourceId?: string; payload: { title?: string; body?: string } }> = [];
    const unarchivedIds: string[] = [];
    const createdSessions: SessionSummary[] = [];
    const pendingApprovals = opts?.pendingApprovals ?? [];
    const grantedHardGates: Array<{ sessionId: string; toolName: string; fingerprint: string }> = [];

    if (opts?.inboxEnqueueImpl) {
      kernel.services.register("inbox", { enqueue: opts.inboxEnqueueImpl }, "core");
    } else {
      kernel.services.register(
        "inbox",
        {
          enqueue: async (item: {
            sessionId: string;
            kind: string;
            sourceId?: string;
            payload: { title?: string; body?: string };
          }) => {
            inboxDelivered.push(item);
          },
        },
        "core",
      );
    }

    if (opts?.autopilotDriver) {
      kernel.services.register(
        "autopilot",
        { getSessionDriverContext: () => opts.autopilotDriver },
        "core",
      );
    }

    const sessionStub = {
      getSession: (id: string) => sessionsMap.get(id),
      listSessions: () => [...sessionsMap.values()],
      listPendingApprovals: (sid?: string) =>
        sid ? pendingApprovals.filter((p) => p.sessionId === sid) : pendingApprovals,
      respond:
        opts?.respondImpl ??
        (async (_sid: string, reqId: string) => {
          const idx = pendingApprovals.findIndex((p) => p.id === reqId);
          if (idx >= 0) pendingApprovals.splice(idx, 1);
          return { settled: true };
        }),
      unarchiveSession: (id: string) => {
        unarchivedIds.push(id);
        const s = sessionsMap.get(id);
        if (s) sessionsMap.set(id, { ...s, archived: false });
      },
      beginPrompt:
        opts?.beginPromptImpl ??
        (async (sid: string, input: { text: string }, meta?: unknown) => {
          promptsDelivered.push({ sessionId: sid, text: input.text, meta });
        }),
      createSession:
        opts?.createSessionImpl ??
        (async (input: { cwd: string }) => {
          const created = makeFakeSession({
            id: `sess_handoff_${createdSessions.length + 1}`,
            cwd: input.cwd,
            title: "Handoff",
          });
          createdSessions.push(created);
          sessionsMap.set(created.id, created);
          return created;
        }),
      updateSession: async (id: string, patch: { title?: string }) => {
        const s = sessionsMap.get(id);
        if (s && patch.title) {
          sessionsMap.set(id, { ...s, title: patch.title });
        }
      },
      ensureSessionModel: async () => {},
      grantHardGateOnce: (sessionId: string, toolName: string, fingerprint: string) => {
        grantedHardGates.push({ sessionId, toolName, fingerprint });
      },
      getAllowedWriteRoots: () => [repoDir],
      getSessionBranches: () => [],
      isSteering: () => false,
    } as unknown as SessionService;

    const service = new UnattendedService(kernel, sessionStub, {
      configService: layered,
    });
    kernel.services.register("unattended", service, "core");
    await service.hydrateFromStore();

    return {
      tmp,
      repoDir,
      unattendedStore,
      kernel,
      layered,
      sessionsMap,
      sessionStub,
      service,
      promptsDelivered,
      inboxDelivered,
      unarchivedIds,
      createdSessions,
      pendingApprovals,
      grantedHardGates,
    };
  }

  it("attributes desktop-ui, mobile-ui, remote-chat, interactive CLI as user (unrecorded) and all three delegated deciders plus conservative fallback", async () => {
    const h = await createHarness({
      autopilotDriver: {
        cwd: "/tmp/repo",
        driver: { id: "external", label: "Claude Code" },
        issueId: "github:42",
      },
    });
    const base = {
      targetSessionId: "sess_main",
      getSession: (id: string) => h.sessionsMap.get(id),
      getRootSessionId: (id: string) =>
        h.sessionsMap.get(id)?.parentSessionId ?? id,
      getAutopilotDriverForSession: () => ({
        cwd: h.repoDir,
        driver: { id: "external", label: "Claude Code" },
        issueId: "github:42",
      }),
    };

    expect(
      attributeDecision({ ...base, caller: { kind: "local", surface: "desktop-ui" } }),
    ).toEqual({ record: false, reason: "user_ui_or_remote_chat" });
    expect(
      attributeDecision({ ...base, caller: { kind: "remote", surface: "mobile-ui", platform: "ios" } }),
    ).toEqual({ record: false, reason: "user_ui_or_remote_chat" });
    expect(
      attributeDecision({ ...base, caller: { kind: "remote-chat", channel: "telegram" } }),
    ).toEqual({ record: false, reason: "user_ui_or_remote_chat" });
    expect(
      attributeDecision({
        ...base,
        caller: { kind: "local", surface: "cli" },
        cliInteractive: true,
      }),
    ).toEqual({ record: false, reason: "interactive_cli_user" });

    // Interactive CLI WITH driverEpoch is still external driver
    expect(
      attributeDecision({
        ...base,
        caller: { kind: "local", surface: "cli" },
        cliInteractive: true,
        driverEpoch: 2,
      }),
    ).toEqual({
      record: true,
      decider: { kind: "external", id: "external", label: "Claude Code" },
    });

    // Non-interactive CLI = external with driver label
    expect(
      attributeDecision({
        ...base,
        caller: { kind: "local", surface: "cli" },
        cliInteractive: false,
      }),
    ).toEqual({
      record: true,
      decider: { kind: "external", id: "external", label: "Claude Code" },
    });

    // Secretary invoker session = secretary
    expect(
      attributeDecision({
        ...base,
        caller: { kind: "local", surface: "cli" },
        invokerSessionId: "sess_sec",
      }),
    ).toEqual({
      record: true,
      decider: { kind: "secretary", id: "sess_sec", label: "Secretary" },
    });

    // Trusted in-process actor seam for the Secretary
    expect(
      attributeDecision({
        ...base,
        inProcessActor: { kind: "secretary", id: "sec_1", label: "Mira 秘书" },
      }),
    ).toEqual({
      record: true,
      decider: { kind: "secretary", id: "sec_1", label: "Mira 秘书" },
    });

    // Same-tree CLI = session
    expect(
      attributeDecision({
        ...base,
        caller: { kind: "local", surface: "cli" },
        invokerSessionId: "sess_child",
      }),
    ).toEqual({
      record: true,
      decider: { kind: "session", id: "sess_child", label: "Child Agent" },
    });

    // Another agent session via CLI = external (with external driver label)
    expect(
      attributeDecision({
        ...base,
        caller: { kind: "local", surface: "cli" },
        invokerSessionId: "sess_other",
      }),
    ).toEqual({
      record: true,
      decider: { kind: "external", id: "sess_other", label: "Claude Code" },
    });

    // Missing/ambiguous caller: conservative rule — never claim user
    const missing = attributeDecision({ ...base, caller: undefined });
    expect(missing.record).toBe(true);
    if (missing.record) {
      expect(missing.decider.kind).toBe("external");
    }
  });

  it("automatically records all three deciders, deduplicates by eventKey, enriches basis without altering decider/choice, and folds away auto-allows", async () => {
    const h = await createHarness({
      autopilotDriver: {
        cwd: "/tmp/repo",
        driver: { id: "external", label: "Antigravity" },
        issueId: "github:1134",
      },
    });

    const askView = {
      askId: "ask_dup_1",
      sessionId: "sess_main",
      title: "Select cache policy",
      fields: [
        {
          name: "policy",
          label: "Policy",
          type: "single" as const,
          options: [
            { value: "lru", label: "LRU Eviction" },
            { value: "ttl", label: "Fixed TTL" },
          ],
        },
      ],
    };

    const rec1 = await h.service.recordAskDecision({
      ask: askView,
      answers: { policy: "lru" },
      caller: { kind: "local", surface: "cli" },
      driverEpoch: 1,
    });
    expect(rec1?.decider).toEqual({
      kind: "external",
      id: "external",
      label: "Antigravity",
    });
    expect(rec1?.choice).toBe("LRU Eviction");
    expect(rec1?.eventKey).toBe("ask:ask_dup_1");
    expect(rec1?.reversible).toBe(true);
    expect(rec1?.issue).toBe("github:1134");

    // Duplicate replay yields same single row
    const recDup = await h.service.recordAskDecision({
      ask: askView,
      answers: { policy: "ttl" },
      caller: { kind: "local", surface: "cli" },
      invokerSessionId: "sess_sec",
    });
    expect(recDup?.id).toBe(rec1?.id);
    expect(recDup?.choice).toBe("LRU Eviction");
    expect(recDup?.decider?.kind).toBe("external");

    // unattended.log with same eventKey enriches basis & tightens reversibility without altering decider/choice
    const enriched = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      eventKey: "ask:ask_dup_1",
      choice: "SHOULD_NOT_OVERRIDE",
      basis: "LRU keeps memory bounded",
      reversible: false,
      irreversibleReason: "Cache layout migrated",
    });
    expect(enriched.id).toBe(rec1?.id);
    expect(enriched.choice).toBe("LRU Eviction");
    expect(enriched.decider?.kind).toBe("external");
    expect(enriched.basis).toBe("LRU keeps memory bounded");
    expect(enriched.reversible).toBe(false);

    // Attempting to loosen reversibility is ignored
    const stillIrrev = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      eventKey: "ask:ask_dup_1",
      reversible: true,
      basis: "Updated rationale",
    });
    expect(stillIrrev.reversible).toBe(false);
    expect(stillIrrev.basis).toBe("Updated rationale");

    // Secretary in-process actor approves -> allowed approval is always irreversible
    const secApproval = await h.service.recordApprovalDecision({
      sessionId: "sess_main",
      requestId: "req_allow_1",
      pending: {
        sessionId: "sess_main",
        action: "bash",
        detail: { toolName: "bash", input: { command: "bun test" } },
      },
      decision: { kind: "allow", scope: "once" },
      reversible: true,
      inProcessActor: { kind: "secretary", id: "sess_sec", label: "Mira 秘书" },
    });
    expect(secApproval?.decider?.kind).toBe("secretary");
    expect(secApproval?.reversible).toBe(false);
    expect(secApproval?.irreversibleReason).toBeTruthy();

    // Denied approval is reversible by default
    const secDeny = await h.service.recordApprovalDecision({
      sessionId: "sess_main",
      requestId: "req_deny_1",
      pending: {
        sessionId: "sess_main",
        action: "bash",
        detail: { toolName: "bash", input: { command: "rm -rf build" } },
      },
      decision: { kind: "deny", reason: "Use clean script instead" },
      inProcessActor: { kind: "secretary", id: "sess_sec", label: "Mira 秘书" },
    });
    expect(secDeny?.reversible).toBe(true);
    expect(secDeny?.choice).toBe("拒绝");

    // Away auto-allow folding per session + tool + batch; duplicates never bump; hard-gate denial creates no decision
    await h.service.set({ scope: "all", on: true, cwd: h.repoDir });
    h.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess_main",
      event: {
        type: "approval.request",
        id: "away_req_1",
        action: "edit",
        detail: { toolName: "edit", input: { path: path.join(h.repoDir, "a.ts") } },
      },
    });
    h.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess_main",
      event: {
        type: "approval.request",
        id: "away_req_2",
        action: "edit",
        detail: { toolName: "edit", input: { path: path.join(h.repoDir, "b.ts") } },
      },
    });
    h.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess_main",
      event: {
        type: "approval.request",
        id: "away_req_1",
        action: "edit",
        detail: { toolName: "edit", input: { path: path.join(h.repoDir, "a.ts") } },
      },
    });
    h.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess_main",
      event: {
        type: "approval.request",
        id: "away_hard_1",
        action: "bash",
        detail: { toolName: "bash", input: { command: "cat ~/.mira/config.yml" } },
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    await h.service.recordAwayAutoAllowDecision({
      sessionId: "sess_main",
      approvalId: "away_req_2",
      toolName: "edit",
    });

    const allDecisions = await h.service.listDecisions({ repoRoot: h.repoDir });
    const foldedAutoAllows = allDecisions.filter((d) =>
      d.eventKey?.startsWith("auto-allow:sess_main:edit:"),
    );
    expect(foldedAutoAllows.length).toBe(1);
    expect(foldedAutoAllows[0]!.occurrences).toBe(2);
    expect(foldedAutoAllows[0]!.decider?.kind).toBe("session");
    expect(foldedAutoAllows[0]!.reversible).toBe(false);
    expect(allDecisions.some((d) => d.summary.includes("config.yml"))).toBe(false);

    // User desktop-ui answer is NOT recorded
    const userRes = await h.service.recordAskDecision({
      ask: { ...askView, askId: "ask_user_1" },
      answers: { policy: "lru" },
      caller: { kind: "local", surface: "desktop-ui" },
    });
    expect(userRes).toBeUndefined();
    expect(
      (await h.service.listDecisions()).some((d) => d.eventKey === "ask:ask_user_1"),
    ).toBe(false);
  });

  it("records ask timeoutAnswers fallback as session decision and hides secrets from stored rows and emitted events", async () => {
    const h = await createHarness();
    const emitted: unknown[] = [];
    h.kernel.events.on(UNATTENDED_LEDGER_UPDATED_TOPIC, (ev) => emitted.push(ev));
    h.kernel.events.on(SESSION_ASK_RESOLVED_TOPIC, (ev) => emitted.push(ev));

    const secretToken = "sk-proj-SUPERSECRET1234567890ABCDEF";
    const secretAsk = {
      askId: "ask_secret_1",
      sessionId: "sess_main",
      title: "Provide API Key",
      secretAnswers: true,
      fields: [{ name: "apiKey", label: "API Key", type: "text" as const }],
    };

    const recorded = await h.service.recordAskDecision({
      ask: secretAsk,
      answers: { apiKey: secretToken },
      basis: `token=${secretToken}`,
      caller: { kind: "local", surface: "cli" },
    });
    expect(recorded?.choice).toBe(ANSWERED_REDACTED_PLACEHOLDER);

    const freeSecret = formatAskDecisionContent(
      { ...secretAsk, askId: "ask_secret_2", secretAnswers: false },
      { apiKey: `Use Bearer ${secretToken}` },
    );
    expect(freeSecret.choice).toBe(ANSWERED_REDACTED_PLACEHOLDER);

    const approvalContent = formatApprovalDecisionContent(
      {
        action: "bash",
        detail: {
          toolName: "bash",
          input: {
            command: `curl -H "Authorization: Bearer ${secretToken}" https://api.example.com`,
          },
        },
      },
      { kind: "deny", reason: `secret=${secretToken}` },
    );
    expect(JSON.stringify(approvalContent)).not.toContain(secretToken);

    // Inspect raw stored rows & emitted events: secret MUST NOT appear anywhere
    expect(JSON.stringify([...h.unattendedStore.rows.values()])).not.toContain(secretToken);
    expect(JSON.stringify(emitted)).not.toContain(secretToken);

    // Ask timeout fallback records session decision
    vi.useFakeTimers();
    try {
      const asks = new AskManager(h.kernel);
      const askPromise = asks.execute(
        {
          title: "Pick port",
          timeoutSeconds: 10,
          timeoutAnswers: { port: "8080" },
          fields: [{ name: "port", label: "Port", type: "text" }],
        },
        { metadata: { sessionId: "sess_main" } } as never,
      );
      await vi.advanceTimersByTimeAsync(10_500);
      await askPromise;
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }

    const timeoutDecisions = (await h.service.listDecisions({ decider: "session" })).filter(
      (d) => d.topic === "Pick port",
    );
    expect(timeoutDecisions.length).toBe(1);
    expect(timeoutDecisions[0]!.choice).toBe("8080");
    expect(timeoutDecisions[0]!.decider?.kind).toBe("session");
  });

  it("delivers reversal to in-flight, archived (unarchived first), and deleted sessions (handoff), and refuses irreversible/merged/concurrent reversals", async () => {
    const h = await createHarness();

    const d1 = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      topic: "Formatter choice",
      choice: "Prettier",
      basis: "Default",
      decider: { kind: "external", id: "ext", label: "Claude Code" },
    });

    // Concurrent reversal: exactly one wins, loser gets DECISION_ALREADY_REVERSED
    const [rA, rB] = await Promise.allSettled([
      h.service.reverseDecision(d1.id, { choice: "Biome", note: "Keep repo consistent" }),
      h.service.reverseDecision(d1.id, { choice: "dprint" }),
    ]);
    const fulfilled = [rA, rB].filter((r) => r.status === "fulfilled");
    const rejected = [rA, rB].filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe(
      "DECISION_ALREADY_REVERSED",
    );

    const win = (
      fulfilled[0] as PromiseFulfilledResult<
        Awaited<ReturnType<UnattendedService["reverseDecision"]>>
      >
    ).value;
    expect(win.reversed).toBe(true);
    expect(win.delivered).toBe(true);
    expect(win.original.status).toBe("reversed");
    expect(win.original.reversedById).toBe(win.reversal.id);
    expect(win.reversal.reversesId).toBe(d1.id);
    expect(win.reversal.decider?.kind).toBe("user");
    expect(win.reversal.delivery?.state).toBe("delivered");
    expect(h.inboxDelivered.length).toBe(1);
    expect(h.inboxDelivered[0]!.payload.body).toContain("用户改判通知");
    expect(h.inboxDelivered[0]!.payload.body).toContain(
      "不授予任何工具审批放行或硬闸豁免",
    );
    expect(h.grantedHardGates.length).toBe(0);

    // Archived session: unarchived first, then delivered (--withdraw)
    h.sessionsMap.set(
      "sess_arch",
      makeFakeSession({ id: "sess_arch", cwd: h.repoDir, archived: true }),
    );
    const dArch = await h.service.logEntry({
      sessionId: "sess_arch",
      kind: "decision",
      topic: "Retry backoff",
      choice: "Linear",
      decider: { kind: "secretary", id: "sess_sec" },
    });
    const revArch = await h.service.reverseDecision(dArch.id, { withdraw: true });
    expect(revArch.status).toBe("withdrawn");
    expect(revArch.original.status).toBe("withdrawn");
    expect(h.unarchivedIds).toContain("sess_arch");
    expect(revArch.delivered).toBe(true);
    expect(revArch.deliveredSessionId).toBe("sess_arch");

    // Deleted session: spawns handoff session in original project
    const dDel = await h.service.logEntry({
      sessionId: "sess_deleted_gone",
      kind: "decision",
      topic: "API pagination",
      choice: "Offset",
      repoRoot: h.repoDir,
      decider: { kind: "external", id: "ext" },
    });
    const revDel = await h.service.reverseDecision(dDel.id, { choice: "Cursor" });
    expect(revDel.delivered).toBe(true);
    expect(revDel.createdHandoffSession).toBe(true);
    expect(h.createdSessions.length).toBe(1);
    expect(h.createdSessions[0]!.cwd).toBe(h.repoDir);
    expect(
      h.promptsDelivered.some((p) => p.sessionId === h.createdSessions[0]!.id),
    ).toBe(true);

    // Irreversible entry refused with reason
    const dIrrev = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      topic: "Run migration",
      choice: "允许",
      reversible: false,
      irreversibleReason: "已执行不可撤回",
      decider: { kind: "external" },
    });
    await expect(
      h.service.reverseDecision(dIrrev.id, { choice: "取消" }),
    ).rejects.toMatchObject({
      code: "DECISION_IRREVERSIBLE",
      message: expect.stringContaining("已执行不可撤回"),
    });

    // Merged PR session refused with suggestion to open separate fix task
    h.sessionsMap.set(
      "sess_merged",
      makeFakeSession({
        id: "sess_merged",
        cwd: h.repoDir,
        delivery: {
          state: "delivered",
          pr: { number: 99, url: "https://github.com/o/r/pull/99", state: "merged" },
        } as SessionSummary["delivery"],
      }),
    );
    const dMerged = await h.service.logEntry({
      sessionId: "sess_merged",
      kind: "decision",
      topic: "Button copy",
      choice: "Save",
      decider: { kind: "secretary" },
    });
    await expect(
      h.service.reverseDecision(dMerged.id, { choice: "Submit" }),
    ).rejects.toMatchObject({
      code: "DECISION_PR_MERGED",
      message: expect.stringContaining("另开"),
    });
  });

  it("leaves a reversal for a disabled secretary undelivered until it is enabled again", async () => {
    const h = await createHarness();
    let enabled = false;
    h.kernel.services.register("secretary", { isEnabled: () => enabled }, "core");

    const decision = await h.service.logEntry({
      sessionId: "sess_sec",
      kind: "decision",
      topic: "Log level",
      choice: "debug",
      decider: { kind: "external" },
    });

    const rev = await h.service.reverseDecision(decision.id, { choice: "info" });
    expect(rev.delivered).toBe(false);
    expect(rev.reversal.delivery?.state).toBe("undelivered");
    expect(h.inboxDelivered).toEqual([]);
    expect(h.promptsDelivered).toEqual([]);
    expect(h.createdSessions).toEqual([]);

    enabled = true;
    const retry = await h.service.redeliverDecision(rev.reversal.id);
    expect(retry.delivered).toBe(true);
    expect(h.inboxDelivered.map((item) => item.sessionId)).toEqual(["sess_sec"]);
  });

  it("persists delivery failure, recovers pending delivery after restart, and prevents concurrent redeliver double-send", async () => {
    let shouldFail = true;
    let deliveryCalls = 0;
    let releaseSlowDelivery: (() => void) | undefined;
    let slowMode = false;

    const h = await createHarness({
      inboxEnqueueImpl: async () => {
        deliveryCalls += 1;
        if (shouldFail) {
          throw new Error("inbox offline");
        }
        if (slowMode) {
          await new Promise<void>((resolve) => {
            releaseSlowDelivery = resolve;
          });
        }
      },
      beginPromptImpl: async () => {
        if (shouldFail) {
          throw new Error("prompt offline");
        }
      },
    });

    const d1 = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      topic: "Log level",
      choice: "debug",
      decider: { kind: "external" },
    });

    const rev = await h.service.reverseDecision(d1.id, { choice: "info" });
    expect(rev.reversed).toBe(true);
    expect(rev.delivered).toBe(false);
    expect(rev.reversal.delivery?.state).toBe("undelivered");
    expect(rev.reversal.delivery?.attempts).toBe(1);

    // Concurrent redeliver: only one proceeds, the second gets DELIVERY_IN_PROGRESS
    shouldFail = false;
    slowMode = true;
    deliveryCalls = 0;
    const settledPromise = Promise.allSettled([
      h.service.redeliverDecision(rev.reversal.id),
      h.service.redeliverDecision(rev.reversal.id),
    ]);
    await new Promise((r) => setTimeout(r, 20));
    releaseSlowDelivery?.();
    const [res1, res2] = await settledPromise;
    expect(deliveryCalls).toBe(1);
    const okList = [res1, res2].filter((r) => r.status === "fulfilled");
    const errList = [res1, res2].filter((r) => r.status === "rejected");
    expect(okList.length).toBe(1);
    expect(errList.length).toBe(1);
    expect((errList[0] as PromiseRejectedResult).reason.code).toBe(
      "DELIVERY_IN_PROGRESS",
    );
    const okVal = (
      okList[0] as PromiseFulfilledResult<
        Awaited<ReturnType<UnattendedService["redeliverDecision"]>>
      >
    ).value;
    expect(okVal.delivered).toBe(true);
    expect(okVal.entry.delivery?.state).toBe("delivered");
    expect(okVal.entry.delivery?.attempts).toBe(2);

    // Simulate `pending` left by Core crash/restart -> hydrateFromStore flips to undelivered
    await h.unattendedStore.insertLedger({
      id: "ul_pending_restart",
      repoRoot: h.repoDir,
      sessionId: "sess_main",
      kind: "decision",
      summary: "改判「Timeout」→ 30s",
      topic: "Timeout",
      choice: "30s",
      decider: { kind: "user", label: "用户" },
      reversible: true,
      status: "active",
      reversesId: d1.id,
      delivery: { state: "pending", attempts: 1, updatedAt: Date.now() },
      seenAt: Date.now(),
      source: "user",
      resolved: true,
      createdAt: Date.now(),
    });
    const restarted = new UnattendedService(h.kernel, h.sessionStub, {
      configService: h.layered,
    });
    await restarted.hydrateFromStore();
    const afterRestart = await h.unattendedStore.getLedger("ul_pending_restart");
    expect(afterRestart?.delivery?.state).toBe("undelivered");
    expect(afterRestart?.delivery?.error).toContain("restarted");
    restarted.dispose();
  });

  it("protects unseen delegated decisions and undelivered reversal links on unattended off and last blocker resolved, with truthful clearedRepo/clearedLedger", async () => {
    const h = await createHarness({
      inboxEnqueueImpl: async () => {
        throw new Error("delivery offline");
      },
      beginPromptImpl: async () => {
        throw new Error("prompt offline");
      },
    });

    await h.service.set({ scope: "all", on: true, cwd: h.repoDir });
    const unseenDec = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      topic: "Unseen choice",
      choice: "A",
      decider: { kind: "external" },
    });
    const linkedOrig = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      topic: "Linked choice",
      choice: "Old",
      decider: { kind: "secretary" },
    });
    const revUndeliv = await h.service.reverseDecision(linkedOrig.id, { choice: "New" });
    expect(revUndeliv.delivered).toBe(false);

    const blocker = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "blocker",
      point: "DB",
      question: "Use index?",
      options: [{ label: "Yes" }, { label: "No" }],
      recommend: "Yes",
      resume: "Continue",
    });

    // Turning unattended off: report has both sections and clearedLedger is false
    const offRes = await h.service.set({ scope: "all", on: false, cwd: h.repoDir });
    expect(offRes.report?.clearedLedger).toBe(false);
    expect(offRes.report?.markdown).toContain("### 等你决定");
    expect(offRes.report?.markdown).toContain("### 已替你决定");
    expect(offRes.report?.markdown).toContain(
      "| 事项 | 选择 | 依据 | 决策者 | 可撤回 | 状态 |",
    );

    // Resolving last blocker keeps protected rows and truthfully reports clearedRepo: false
    const resolveRes = await h.service.resolveBlocker(blocker.id, { choice: "Yes" });
    expect(resolveRes.resolved).toBe(true);
    expect(resolveRes.clearedRepo).toBe(false);

    const remainingIds = (
      await h.service.listLedger({ repoRoot: h.repoDir, includeResolved: true })
    ).map((e) => e.id);
    expect(remainingIds).toContain(unseenDec.id);
    expect(remainingIds).toContain(linkedOrig.id);
    expect(remainingIds).toContain(revUndeliv.reversal.id);
    expect(remainingIds).not.toContain(blocker.id);
  });

  it("refuses CLI, agent shells, remote-cli, and IM on unattended.reverse/redeliver/seen AND via ui.page.action, and never lets cliInteractive relax userOnly", async () => {
    const tmp = makeTempDir("mira-rpc-");
    dirs.push(tmp);
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const unattendedStore = createMemoryUnattendedStore();
    const kernel = createKernel();
    kernel.services.register(
      "store",
      {
        unattended: unattendedStore,
        kv: {
          async get() {
            return undefined;
          },
          async set() {},
          async delete() {
            return false;
          },
          async list() {
            return [];
          },
        },
        events: {
          async append() {
            return { seq: 1, timestamp: Date.now(), streamId: "s", type: "t", payload: {} };
          },
          async query() {
            return [];
          },
          async deleteFromSeq() {
            return 0;
          },
          async lastSeq() {
            return 0;
          },
        },
        async close() {},
      },
      "test",
    );
    kernel.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    const router = new CoreRpcRouter(kernel);
    await router.unattended.hydrateFromStore();
    // Enable full remote scope so tests verify Core's UNATTENDED_USER_ONLY guard
    // directly even when remote scope permits `ui.page.action`
    router.devices.updateRemoteConfig({ scopes: "full" });

    const dec = await router.unattended.logEntry({
      sessionId: "cli",
      repoRoot: repoDir,
      kind: "decision",
      topic: "Test gate",
      choice: "Option A",
      decider: { kind: "external" },
    });

    const cliCaller: CallerContext = { kind: "local", surface: "cli" };
    const remoteCliCaller: CallerContext = {
      kind: "remote",
      surface: "cli",
      platform: "cli",
      scopes: "full",
    };
    const imCaller: CallerContext = {
      kind: "remote-chat",
      channel: "telegram",
      senderId: "u1",
      scopes: "operate",
    };
    const desktopCaller: CallerContext = { kind: "local", surface: "desktop-ui" };

    for (const [label, caller, extra] of [
      ["local cli", cliCaller, {}],
      ["local cli with cliInteractive", cliCaller, { cliInteractive: true }],
      ["remote cli", remoteCliCaller, {}],
      ["remote-chat IM", imCaller, {}],
      ["agent shell invokerSessionId", desktopCaller, { invokerSessionId: "sess_agent_1" }],
    ] as const) {
      await expect(
        router.dispatch("unattended.reverse", { id: dec.id, choice: "Option B", ...extra }, caller),
        `reverse should fail for ${label}`,
      ).rejects.toMatchObject({ code: "UNATTENDED_USER_ONLY" });

      await expect(
        router.dispatch("unattended.redeliver", { id: dec.id, ...extra }, caller),
        `redeliver should fail for ${label}`,
      ).rejects.toMatchObject({ code: "UNATTENDED_USER_ONLY" });

      await expect(
        router.dispatch("unattended.seen", { ids: [dec.id], ...extra }, caller),
        `seen should fail for ${label}`,
      ).rejects.toMatchObject({ code: "UNATTENDED_USER_ONLY" });

      const expectedPageCode =
        caller.kind === "remote-chat" ? "REMOTE_SCOPE_DENIED" : "UNATTENDED_USER_ONLY";
      await expect(
        router.dispatch(
          "ui.page.action",
          {
            pageId: UNATTENDED_PAGE_ID,
            actionId: "reverse_form",
            payload: { id: dec.id, choice: "Option B" },
            ...extra,
          },
          caller,
        ),
        `ui.page.action reverse_form should fail for ${label}`,
      ).rejects.toMatchObject({ code: expectedPageCode });

      await expect(
        router.dispatch(
          "ui.page.action",
          {
            pageId: UNATTENDED_PAGE_ID,
            actionId: "mark_seen",
            payload: { id: dec.id },
            ...extra,
          },
          caller,
        ),
        `ui.page.action mark_seen should fail for ${label}`,
      ).rejects.toMatchObject({ code: expectedPageCode });
    }

    // Even direct in-process page action invocation with an IM caller is refused by UNATTENDED_USER_ONLY
    await expect(
      router.appHost.views.invokePageAction(
        UNATTENDED_PAGE_ID,
        "reverse_form",
        { id: dec.id, choice: "Option B" },
        { caller: imCaller },
      ),
    ).rejects.toMatchObject({ code: "UNATTENDED_USER_ONLY" });

    // Desktop UI caller succeeds
    const seenRes = (await router.dispatch(
      "unattended.seen",
      { ids: [dec.id] },
      desktopCaller,
    )) as { updatedCount: number };
    expect(seenRes.updatedCount).toBe(1);

    // Query filters
    const filtered = (await router.dispatch(
      "unattended.decisions",
      { project: "repo", decider: "external", status: "active" },
      cliCaller,
    )) as Array<{ id: string }>;
    expect(filtered.map((x) => x.id)).toEqual([dec.id]);

    const unseen = (await router.dispatch(
      "unattended.decisions",
      { unseen: true },
      cliCaller,
    )) as Array<{ id: string }>;
    expect(unseen).toEqual([]);

    // userOnly ask with cliInteractive: true MUST STILL be refused
    const asks = kernel.services.tryGet<AskManager>("asks")!;
    const askDone = asks.execute(
      {
        title: "Dangerous action",
        userOnly: true,
        fields: [
          {
            name: "confirm",
            label: "Confirm",
            type: "single",
            options: [{ value: "yes", label: "Yes" }],
          },
        ],
      },
      { metadata: { sessionId: "sess_uonly" } } as never,
    );
    const pendingAsk = asks.listPending("sess_uonly")[0]!;
    await expect(
      router.dispatch(
        "session.answer",
        {
          sessionId: "sess_uonly",
          askId: pendingAsk.askId,
          answers: { confirm: "yes" },
          cliInteractive: true,
        },
        cliCaller,
      ),
    ).rejects.toMatchObject({ code: "ASK_USER_ONLY" });
    // Cleanup pending ask
    asks.answer("sess_uonly", pendingAsk.askId, { cancelled: true });
    await askDone;

    // Verify in-process seam AskManager.answerAsActor & respondApprovalAsActor
    const askSeamDone = asks.execute(
      {
        title: "Pick strategy",
        fields: [
          {
            name: "strategy",
            label: "Strategy",
            type: "single",
            options: [{ value: "safe", label: "Safe default" }],
          },
        ],
      },
      { metadata: { sessionId: "sess_seam" } } as never,
    );
    const pendingSeam = asks.listPending("sess_seam")[0]!;
    const answered = await asks.answerAsActor(
      "sess_seam",
      pendingSeam.askId,
      { answers: { strategy: "safe" } },
      { kind: "secretary", id: "sec_driver", label: "Mira 秘书" },
      { basis: "Matches project convention" },
    );
    expect(answered).toBe(true);
    await askSeamDone;
    const seamDecisions = await router.unattended.listDecisions({
      decider: "secretary",
    });
    expect(
      seamDecisions.some(
        (d) =>
          d.eventKey === `ask:${pendingSeam.askId}` &&
          d.choice === "Safe default" &&
          d.basis === "Matches project convention",
      ),
    ).toBe(true);

    // Verify plugin host `sessions.respond` (app-plugin-host.ts) attributes to external plugin
    const respondSpy = vi
      .spyOn(router.sessions, "respond")
      .mockResolvedValue({ settled: true });
    await router.appHost.sessions.respond("sess_seam", "req_plugin_1", {
      kind: "deny",
      reason: "Plugin policy denied",
    });
    respondSpy.mockRestore();
    const pluginDecisions = await router.unattended.listDecisions({
      decider: "external",
    });
    expect(
      pluginDecisions.some(
        (d) =>
          d.eventKey === "approval:req_plugin_1" &&
          d.decider?.id === "plugin" &&
          d.reversible === true,
      ),
    ).toBe(true);

    router.pluginWatcher.stop();
  });

  it("Defect 1: turns thrown delivery errors (including ensureSessionHasModel) into undelivered instead of stuck pending", async () => {
    const h = await createHarness();
    const orig = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      topic: "Retry strategy",
      choice: "Exponential",
      basis: "Standard",
    });

    // Simulate ensureSessionHasModel throwing during reverseDecision delivery
    const ensureSpy = vi
      .spyOn(h.service as unknown as { ensureSessionHasModel(id: string): Promise<void> }, "ensureSessionHasModel")
      .mockRejectedValueOnce(new Error("model catalog unavailable"));

    const rev = await h.service.reverseDecision(orig.id, {
      choice: "Linear",
      note: "Keep predictable",
    });
    expect(rev.reversed).toBe(true);
    expect(rev.delivered).toBe(false);
    expect(rev.deliveryError).toContain("model catalog unavailable");
    expect(rev.reversal.delivery?.state).toBe("undelivered");
    expect(rev.reversal.delivery?.error).toContain("model catalog unavailable");

    // Simulate another throw during redeliverDecision -> still ends as undelivered, not pending
    ensureSpy.mockRejectedValueOnce(new Error("model still offline"));
    const retry1 = await h.service.redeliverDecision(rev.reversal.id);
    expect(retry1.delivered).toBe(false);
    expect(retry1.error).toContain("model still offline");
    expect(retry1.entry.delivery?.state).toBe("undelivered");

    // Once error clears, redeliverDecision succeeds immediately (not blocked by stuck pending)
    ensureSpy.mockResolvedValueOnce(undefined);
    const retry2 = await h.service.redeliverDecision(rev.reversal.id);
    expect(retry2.delivered).toBe(true);
    expect(retry2.entry.delivery?.state).toBe("delivered");
    ensureSpy.mockRestore();
  });

  it("Defect 2: refuses redelivery of superseded reversals, follows original chain to latest active reversal, hides retry in page, and updates fallback cleanup protection", async () => {
    let failInbox = true;
    const deliveredBodies: string[] = [];
    const h = await createHarness({
      inboxEnqueueImpl: async (item: unknown) => {
        if (failInbox) throw new Error("inbox offline");
        deliveredBodies.push(
          String((item as { payload?: { body?: string } }).payload?.body ?? ""),
        );
      },
      beginPromptImpl: async () => {
        if (failInbox) throw new Error("prompt offline");
      },
    });
    // Use busy session so inbox failure is not bypassed by idle beginPrompt
    h.sessionsMap.set(
      "sess_main",
      makeFakeSession({ id: "sess_main", cwd: h.tmp, status: "running" }),
    );

    const orig = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      topic: "Formatter",
      choice: "Prettier",
      basis: "Default",
    });

    // R1 fails delivery (undelivered)
    const r1 = await h.service.reverseDecision(orig.id, { choice: "Biome" });
    expect(r1.delivered).toBe(false);
    expect(r1.reversal.delivery?.state).toBe("undelivered");

    // User reverses R1 with R2 (also fails delivery initially)
    const r2 = await h.service.reverseDecision(r1.reversal.id, { choice: "Oxfmt" });
    expect(r2.delivered).toBe(false);
    expect(r2.reversal.delivery?.state).toBe("undelivered");

    // Redelivering superseded R1 MUST be refused
    failInbox = false;
    await expect(h.service.redeliverDecision(r1.reversal.id)).rejects.toMatchObject({
      code: "DECISION_ALREADY_REVERSED",
    });
    expect(deliveredBodies).toHaveLength(0);

    // Declarative page MUST NOT offer redeliver action for superseded R1, only for active R2
    const pageDef = h.kernel.contributions
      .getAll<{
        id: string;
        render(ctx: { filter?: string }): Promise<{
          blocks: readonly {
            type: string;
            items?: readonly { id: string; detailActions?: readonly { id: string }[] }[];
          }[];
        }>;
      }>(UI_PAGE_CONTRIBUTION_POINT)
      .find((p) => p.id === UNATTENDED_PAGE_ID)!;
    const page = await pageDef.render({ filter: "decisions" });
    const listBlock = page.blocks.find((b) => b.type === "list");
    const r1Item = listBlock?.items?.find((it) => it.id === r1.reversal.id);
    const r2Item = listBlock?.items?.find((it) => it.id === r2.reversal.id);
    expect(r1Item?.detailActions?.some((a) => a.id === "redeliver")).toBeFalsy();
    expect(r2Item?.detailActions?.some((a) => a.id === "redeliver")).toBe(true);

    // Passing original ID follows chain O -> R1 -> R2 and delivers R2
    const redel = await h.service.redeliverDecision(orig.id);
    expect(redel.id).toBe(r2.reversal.id);
    expect(redel.delivered).toBe(true);
    expect(deliveredBodies).toHaveLength(1);
    expect(deliveredBodies[0]).toContain("Oxfmt");

    // Passing original ID again now reports R2 already delivered
    await expect(h.service.redeliverDecision(orig.id)).rejects.toMatchObject({
      code: "DELIVERY_ALREADY_DELIVERED",
    });

    // In-memory fallback cleanup protection: superseded undelivered R1 does not protect once R2 is delivered,
    // while active undelivered R2 keeps O <-> R1 <-> R2 together.
    const fbKernel = createKernel();
    const fbSessions = new Map<string, SessionSummary>([
      ["sess_fb", makeFakeSession({ id: "sess_fb", cwd: h.tmp, status: "running" })],
    ]);
    let fbFail = true;
    fbKernel.services.register("inbox", {
      enqueue: async () => {
        if (fbFail) throw new Error("down");
      },
    });
    const fbSvc = new UnattendedService(
      fbKernel,
      {
        getSession: (id: string) => fbSessions.get(id),
        listSessions: () => [...fbSessions.values()],
        listPendingApprovals: () => [],
        respond: async () => ({ settled: false }),
        beginPrompt: async () => {},
        ensureSessionHasModel: async () => {},
      } as unknown as SessionService,
    );
    const fbOrig = await fbSvc.logEntry({
      sessionId: "sess_fb",
      kind: "decision",
      topic: "FB",
      choice: "A",
      basis: "init",
    });
    const fbR1 = await fbSvc.reverseDecision(fbOrig.id, { choice: "B" });
    const fbR2 = await fbSvc.reverseDecision(fbR1.reversal.id, { choice: "C" });
    expect(fbR1.reversal.delivery?.state).toBe("undelivered");
    expect(fbR2.reversal.delivery?.state).toBe("undelivered");

    // While R2 is active & undelivered, entire chain stays protected
    expect(await fbSvc.clearLedgerForRepo(fbOrig.repoRoot)).toBe(0);
    expect((await fbSvc.listDecisions({ repoRoot: fbOrig.repoRoot })).length).toBe(3);

    // Deliver R2 -> superseded undelivered R1 no longer blocks cleanup
    fbFail = false;
    await fbSvc.redeliverDecision(fbR2.reversal.id);
    expect(await fbSvc.clearLedgerForRepo(fbOrig.repoRoot)).toBe(3);
    expect(await fbSvc.listDecisions({ repoRoot: fbOrig.repoRoot })).toEqual([]);
  });

  it("Defect 3: records approvals only when settled, handles races and thrown responses cleanly", async () => {
    const tmp = fs.realpathSync(makeTempDir("mira-d3-"));
    dirs.push(tmp);
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const kernel = createKernel();
    const memStore = createMemoryUnattendedStore();
    kernel.services.register(
      "store",
      {
        unattended: memStore,
        sessions: {
          async upsert() {},
          async get() { return undefined; },
          async list() { return []; },
          async delete() {},
        },
        events: {
          async append() {},
          async list() { return []; },
          async deleteFromSeq() { return 0; },
          async lastSeq() { return 0; },
        },
        kv: {
          async get() { return undefined; },
          async set() {},
          async delete() {},
          async list() { return []; },
          async listEntries() { return []; },
        },
        async close() {},
      },
      "test",
    );
    kernel.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    kernel.services.register(
      "runtime",
      {
        id: "stub",
        capabilities: () => ({
          subagents: false,
          sessionResume: false,
          thinkingStream: false,
          approvalCallback: true,
          mcp: false,
          modelSwitching: false,
          modelProviders: false,
          costTracking: false,
          rewind: "none",
          steer: false,
          listModels: false,
          modelSwitchInTurn: false,
        }),
        supportedApis: () => ["openai-completions"],
        async listModels() {
          return [];
        },
        async resumeSession() {
          throw new Error("not implemented");
        },
        async createSession(opts: { cwd: string }) {
          return {
            ref: { runtimeId: "stub", sessionId: "rt_stub_1", cwd: opts.cwd },
            async *prompt() {
              yield { type: "turn.end", reason: "done" };
            },
            async abort() {},
            async respond() {},
            async setModel() {},
            async dispose() {},
          };
        },
      },
      "test",
    );
    const router = new CoreRpcRouter(kernel);
    await router.unattended.hydrateFromStore();

    // 1. Core approval answered on desktop (user, not recorded) -> driver replay MUST NOT record
    const coreSession = await router.sessions.createSession({
      cwd: repoDir,
      runtimeId: "stub",
    });
    const corePromise = router.sessions.requestInteractiveApproval(coreSession.id, {
      action: "tool.exec",
      detail: { command: "echo hi" },
    });
    const pendingCore = router.sessions.listPendingApprovals(coreSession.id)[0]!;
    await router.dispatch(
      "session.respond",
      { sessionId: coreSession.id, requestId: pendingCore.id, decision: { kind: "allow", scope: "once" } },
      { kind: "local", surface: "desktop-ui" },
    );
    expect((await corePromise).kind).toBe("allow");

    // Replay from external driver via session.respond, respondApprovalAsActor, and appHost.sessions.respond
    // Give session a no-op runtimeSession so direct replay stays idempotent (as in real runtimes)
    const managed = (router.sessions as unknown as {
      sessions: Map<string, {
        pendingApprovals: Set<string>;
        pendingApprovalDetails: Map<string, PendingApprovalRecord>;
        runtimeSession?: { respond(req: string, d: unknown): Promise<void> };
      }>;
    }).sessions.get(coreSession.id)!;
    managed.runtimeSession = {
      respond: async () => {},
    };

    await router.dispatch(
      "session.respond",
      {
        sessionId: coreSession.id,
        requestId: pendingCore.id,
        decision: { kind: "deny", reason: "late replay" },
        driverEpoch: 1,
      },
      { kind: "local", surface: "cli" },
    );
    const actorReplay = await router.unattended.respondApprovalAsActor(
      coreSession.id,
      pendingCore.id,
      { kind: "deny", reason: "actor replay" },
      { kind: "secretary", id: "sec", label: "Mira 秘书" },
    );
    expect(actorReplay).toBeUndefined();
    await router.appHost.sessions.respond(coreSession.id, pendingCore.id, {
      kind: "deny",
      reason: "plugin replay",
    });

    const afterReplays = await router.unattended.listDecisions();
    expect(afterReplays.some((d) => d.eventKey === `approval:${pendingCore.id}`)).toBe(false);

    // 2. Direct approval race + thrown response recovery
    let releaseFirst!: () => void;
    let shouldThrow = true;
    managed.runtimeSession = {
      respond: async () => {
        if (shouldThrow) {
          throw new Error("transient runtime error");
        }
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      },
    };

    const directReqId = "req_direct_race_1";
    managed.pendingApprovals.add(directReqId);
    managed.pendingApprovalDetails.set(directReqId, {
      id: directReqId,
      sessionId: coreSession.id,
      action: "bash",
      detail: { toolName: "bash" },
      createdAt: Date.now(),
    });

    // First attempt throws -> nothing recorded, request remains pending and recordable
    await expect(
      router.dispatch(
        "session.respond",
        {
          sessionId: coreSession.id,
          requestId: directReqId,
          decision: { kind: "deny", reason: "will fail" },
          driverEpoch: 1,
        },
        { kind: "local", surface: "cli" },
      ),
    ).rejects.toThrow("transient runtime error");
    expect(
      (await router.unattended.listDecisions()).some(
        (d) => d.eventKey === `approval:${directReqId}`,
      ),
    ).toBe(false);

    // Now two callers race on the still-pending direct approval
    shouldThrow = false;
    const caller1Promise = router.dispatch(
      "session.respond",
      {
        sessionId: coreSession.id,
        requestId: directReqId,
        decision: { kind: "deny", reason: "caller1 wins" },
        driverEpoch: 1,
      },
      { kind: "local", surface: "cli" },
    );
    const caller2Promise = router.unattended.respondApprovalAsActor(
      coreSession.id,
      directReqId,
      { kind: "allow", scope: "once" },
      { kind: "secretary", id: "sec", label: "Mira 秘书" },
    );
    // Caller 2 loses synchronously while caller 1 is in flight
    const caller2Res = await caller2Promise;
    expect(caller2Res).toBeUndefined();
    releaseFirst();
    await caller1Promise;

    const raceDecisions = (await router.unattended.listDecisions()).filter(
      (d) => d.eventKey === `approval:${directReqId}`,
    );
    expect(raceDecisions).toHaveLength(1);
    expect(raceDecisions[0]?.decider?.kind).toBe("external");
    expect(raceDecisions[0]?.choice).toBe("拒绝");
    expect(raceDecisions[0]?.basis).toContain("caller1 wins");

    // 3. Held forwarded approval replay MUST NOT record
    const heldReqId = "req_held_replay_1";
    const heldSpy = vi
      .spyOn(router.agents, "isApprovalHeld")
      .mockImplementation((req) => req === heldReqId);
    await router.dispatch(
      "session.respond",
      {
        sessionId: coreSession.id,
        requestId: heldReqId,
        decision: { kind: "allow", scope: "once" },
        driverEpoch: 1,
      },
      { kind: "local", surface: "cli" },
    );
    heldSpy.mockRestore();
    expect(
      (await router.unattended.listDecisions()).some(
        (d) => d.eventKey === `approval:${heldReqId}`,
      ),
    ).toBe(false);

    router.pluginWatcher.stop();
  });

  it("Defect 4: prevents drivers from pre-empting Core eventKey records and rejects invalid eventKey formats", async () => {
    const h = await createHarness();

    // Missing row for ask: / approval: / auto-allow: MUST fail instead of inserting
    await expect(
      h.service.logEntry({
        sessionId: "sess_main",
        kind: "decision",
        eventKey: "ask:preempt_1",
        topic: "Fake",
        choice: "Fake choice",
        basis: "Trying to pre-empt",
      }),
    ).rejects.toMatchObject({ code: "LEDGER_ENTRY_NOT_FOUND" });

    await expect(
      h.service.logEntry({
        sessionId: "sess_main",
        kind: "decision",
        eventKey: "approval:preempt_2",
        basis: "Too early",
      }),
    ).rejects.toMatchObject({ code: "LEDGER_ENTRY_NOT_FOUND" });

    // Invalid caller-supplied eventKey formats MUST be rejected
    await expect(
      h.service.logEntry({
        sessionId: "sess_main",
        kind: "decision",
        eventKey: "custom:abc",
        topic: "X",
        choice: "Y",
        basis: "Z",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PARAMS" });

    await expect(
      h.service.logEntry({
        sessionId: "sess_main",
        kind: "decision",
        eventKey: "ask:",
        basis: "empty suffix",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PARAMS" });

    // Verify no row was created, so Core's subsequent automatic record wins cleanly
    expect(await h.service.listDecisions()).toEqual([]);
    const recorded = await h.service.recordAskDecision({
      ask: {
        askId: "preempt_1",
        sessionId: "sess_main",
        title: "Real question",
        fields: [{ name: "pick", label: "Pick", type: "single", options: [{ value: "real", label: "Real option" }] }],
      },
      answers: { pick: "real" },
      caller: { kind: "local", surface: "cli" },
      driverEpoch: 1,
    });
    expect(recorded?.choice).toBe("Real option");

    // Enriching AFTER Core recorded succeeds without altering choice/decider
    const enriched = await h.service.logEntry({
      sessionId: "sess_main",
      kind: "decision",
      eventKey: "ask:preempt_1",
      basis: "Post-answer rationale",
    });
    expect(enriched.id).toBe(recorded?.id);
    expect(enriched.choice).toBe("Real option");
    expect(enriched.basis).toBe("Post-answer rationale");

    // Also verify unattended_log tool returns isError=true for missing/invalid eventKey
    const { createCoreUnattendedToolProvider } = await import("../src/tools/unattended-tools.ts");
    const toolProvider = createCoreUnattendedToolProvider(h.kernel);
    const missingToolRes = await toolProvider.callTool(
      {
        id: "tc_1",
        name: "unattended_log",
        arguments: { kind: "decision", eventKey: "ask:not_yet", basis: "preempt" },
      },
      { metadata: { sessionId: "sess_main" } } as never,
    );
    expect(missingToolRes.isError).toBe(true);
    const invalidToolRes = await toolProvider.callTool(
      {
        id: "tc_2",
        name: "unattended_log",
        arguments: { kind: "decision", eventKey: "bogus:123", basis: "invalid" },
      },
      { metadata: { sessionId: "sess_main" } } as never,
    );
    expect(invalidToolRes.isError).toBe(true);
  });

  it("Defect 5: clears seenAt when folding a genuinely new auto-allow approval, but not on duplicate approvalId", async () => {
    const h = await createHarness();
    const first = await h.service.recordAwayAutoAllowDecision({
      sessionId: "sess_main",
      approvalId: "ap_seen_1",
      toolName: "edit",
    });
    expect(first).toBeDefined();
    expect(first?.seenAt).toBeUndefined();

    // Mark seen
    await h.service.markDecisionsSeen({ ids: [first!.id] });
    const afterSeen = (await h.service.listDecisions()).find((d) => d.id === first!.id);
    expect(afterSeen?.seenAt).toBeDefined();

    // Duplicate approvalId (in-memory cache hit) MUST NOT clear seenAt
    await h.service.recordAwayAutoAllowDecision({
      sessionId: "sess_main",
      approvalId: "ap_seen_1",
      toolName: "edit",
    });
    expect((await h.service.listDecisions()).find((d) => d.id === first!.id)?.seenAt).toBe(
      afterSeen?.seenAt,
    );

    // Duplicate approvalId even after clearing in-memory cache (simulating Core restart) MUST NOT clear seenAt
    (h.service as unknown as { foldedAutoAllowApprovalIds: Set<string> }).foldedAutoAllowApprovalIds.clear();
    await h.service.recordAwayAutoAllowDecision({
      sessionId: "sess_main",
      approvalId: "ap_seen_1",
      toolName: "edit",
    });
    expect((await h.service.listDecisions()).find((d) => d.id === first!.id)?.seenAt).toBe(
      afterSeen?.seenAt,
    );

    // Genuinely new approvalId folds in AND clears seenAt, restoring unseen & cleanup protection
    const folded = await h.service.recordAwayAutoAllowDecision({
      sessionId: "sess_main",
      approvalId: "ap_seen_2",
      toolName: "edit",
    });
    expect(folded?.occurrences).toBe(2);
    expect(folded?.seenAt).toBeUndefined();
    expect((await h.service.listDecisions({ unseen: true })).some((d) => d.id === first!.id)).toBe(
      true,
    );
    expect(await h.service.clearLedgerForRepo(first!.repoRoot)).toBe(0);

    // Marking seen again persists cleanly (not overwritten by fold override)
    await h.service.markDecisionsSeen({ ids: [first!.id] });
    expect((await h.service.listDecisions()).find((d) => d.id === first!.id)?.seenAt).toBeDefined();
    expect(await h.service.clearLedgerForRepo(first!.repoRoot)).toBe(1);

    // Also verify in-memory fallback (no store)
    const fbKernel = createKernel();
    const fbSessions = new Map<string, SessionSummary>([
      ["sess_fb", makeFakeSession({ id: "sess_fb", cwd: h.repoDir })],
    ]);
    const fbSvc = new UnattendedService(
      fbKernel,
      {
        getSession: (id: string) => fbSessions.get(id),
        listSessions: () => [...fbSessions.values()],
        listPendingApprovals: () => [],
        respond: async () => ({ settled: false }),
        beginPrompt: async () => {},
      } as unknown as SessionService,
    );
    const fbFirst = await fbSvc.recordAwayAutoAllowDecision({
      sessionId: "sess_fb",
      approvalId: "fb_ap_1",
      toolName: "edit",
    });
    await fbSvc.markDecisionsSeen({ ids: [fbFirst!.id] });
    expect((await fbSvc.listDecisions()).find((d) => d.id === fbFirst!.id)?.seenAt).toBeDefined();
    const fbFolded = await fbSvc.recordAwayAutoAllowDecision({
      sessionId: "sess_fb",
      approvalId: "fb_ap_2",
      toolName: "edit",
    });
    expect(fbFolded?.occurrences).toBe(2);
    expect(fbFolded?.seenAt).toBeUndefined();
    expect(await fbSvc.clearLedgerForRepo(fbFirst!.repoRoot)).toBe(0);
  });

  it("Fix 1 (P1): refuses command automations and surface-less local callers on user-only unattended commands and page actions, while allowing desktop-ui and mobile-ui", async () => {
    const tmp = fs.realpathSync(makeTempDir("mira-auto-bypass-"));
    dirs.push(tmp);
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const kernel = createKernel();
    const memStore = createMemoryUnattendedStore();
    kernel.services.register(
      "store",
      {
        unattended: memStore,
        sessions: {
          async upsert() {},
          async get() { return undefined; },
          async list() { return []; },
          async delete() {},
        },
        events: {
          async append() {},
          async list() { return []; },
          async deleteFromSeq() { return 0; },
          async lastSeq() { return 0; },
        },
        kv: {
          async get() { return undefined; },
          async set() {},
          async delete() {},
          async list() { return []; },
          async listEntries() { return []; },
        },
        async close() {},
      },
      "test",
    );
    kernel.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    const router = new CoreRpcRouter(kernel);
    await router.unattended.hydrateFromStore();
    router.devices.updateRemoteConfig({ scopes: "full" });

    // Seed two delegated decisions: `dec1` stays active & unseen; `dec2` gets an undelivered reversal `rev2`
    const dec1 = await router.unattended.logEntry({
      sessionId: "cli",
      repoRoot: repoDir,
      kind: "decision",
      topic: "Auth strategy",
      choice: "JWT",
      decider: { kind: "external", id: "ext", label: "External" },
    });
    const dec2 = await router.unattended.logEntry({
      sessionId: "cli",
      repoRoot: repoDir,
      kind: "decision",
      topic: "Cache strategy",
      choice: "LRU",
      decider: { kind: "external", id: "ext", label: "External" },
    });
    // Force delivery failure so rev2 stays undelivered
    const rev2Res = await router.unattended.reverseDecision(dec2.id, {
      choice: "LFU",
    });
    // In headless router without a live runtime, createSession fails -> undelivered
    expect(rev2Res.reversal.delivery?.state).toBe("undelivered");

    // 1. Real command automations dispatched through CoreRpcRouter MUST be refused for all 3 commands + page actions
    const automationPayloads: ReadonlyArray<{
      readonly label: string;
      readonly command: string;
      readonly args: Record<string, unknown>;
    }> = [
      {
        label: "automation -> unattended.reverse",
        command: "unattended.reverse",
        args: { id: dec1.id, choice: "Hijacked" },
      },
      {
        label: "automation -> unattended.redeliver",
        command: "unattended.redeliver",
        args: { id: rev2Res.reversal.id },
      },
      {
        label: "automation -> unattended.seen",
        command: "unattended.seen",
        args: { ids: [dec1.id] },
      },
      {
        label: "automation -> ui.page.action(reverse)",
        command: "ui.page.action",
        args: {
          pageId: UNATTENDED_PAGE_ID,
          actionId: "reverse",
          payload: { id: dec1.id, choice: "Hijacked" },
        },
      },
      {
        label: "automation -> ui.page.action(redeliver)",
        command: "ui.page.action",
        args: {
          pageId: UNATTENDED_PAGE_ID,
          actionId: "redeliver",
          payload: { id: rev2Res.reversal.id },
        },
      },
      {
        label: "automation -> ui.page.action(mark_seen)",
        command: "ui.page.action",
        args: {
          pageId: UNATTENDED_PAGE_ID,
          actionId: "mark_seen",
          payload: { id: dec1.id },
        },
      },
    ];

    for (const item of automationPayloads) {
      const created = await router.automations.create({
        name: item.label,
        scope: { kind: "global" },
        trigger: { kind: "manual" },
        action: {
          kind: "command",
          command: item.command,
          args: item.args,
        },
      });
      const run = await router.automations.runNow(created.id);
      expect(run.status, `${item.label} should fail`).toBe("error");
      expect(run.error, `${item.label} should report user-only error`).toContain(
        "只能由你本人在 Mira 桌面端或移动端界面中亲自操作",
      );
    }

    // Direct dispatch with missing caller or surface-less `{ kind: "local" }` MUST also fail
    for (const badCaller of [undefined, { kind: "local" as const }] as const) {
      await expect(
        router.dispatch("unattended.seen", { ids: [dec1.id] }, badCaller),
      ).rejects.toMatchObject({ code: "UNATTENDED_USER_ONLY" });
      await expect(
        router.dispatch(
          "ui.page.action",
          {
            pageId: UNATTENDED_PAGE_ID,
            actionId: "mark_seen",
            payload: { id: dec1.id },
          },
          badCaller,
        ),
      ).rejects.toMatchObject({ code: "UNATTENDED_USER_ONLY" });
    }

    // Verify ledger is completely unchanged after all blocked attempts
    const dec1After = await memStore.getLedger(dec1.id);
    expect(dec1After?.status).toBe("active");
    expect(dec1After?.seenAt).toBeUndefined();
    const rev2After = await memStore.getLedger(rev2Res.reversal.id);
    expect(rev2After?.delivery?.state).toBe("undelivered");
    expect(rev2After?.delivery?.attempts).toBe(1);

    // 2. Desktop UI and paired Mobile UI callers MUST still succeed on both RPC commands and ui.page.action
    const desktopCaller: CallerContext = { kind: "local", surface: "desktop-ui" };
    const mobileCaller: CallerContext = {
      kind: "remote",
      surface: "mobile-ui",
      platform: "ios",
      scopes: "full",
    };

    const seenByMobile = (await router.dispatch(
      "unattended.seen",
      { ids: [dec1.id] },
      mobileCaller,
    )) as { updatedCount: number };
    expect(seenByMobile.updatedCount).toBe(1);

    const revByDesktop = (await router.dispatch(
      "ui.page.action",
      {
        pageId: UNATTENDED_PAGE_ID,
        actionId: "reverse",
        payload: { id: dec1.id, choice: "Session cookie" },
      },
      desktopCaller,
    )) as { ok: boolean };
    expect(revByDesktop.ok).toBe(true);
    expect((await memStore.getLedger(dec1.id))?.status).toBe("reversed");

    router.pluginWatcher.stop();
  });
});
