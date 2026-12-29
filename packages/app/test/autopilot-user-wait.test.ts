import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import type {
  AutopilotEventRecord,
  AutopilotItemRecord,
  AutopilotRunRecord,
  AutopilotStore,
  Store,
} from "@mira/store-api";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  AskManager,
  AUTOPILOT_DRIVER_POINT,
  AUTOPILOT_UPDATED_TOPIC,
  AutopilotService,
  ChannelService,
  NotificationService,
  SESSION_APPROVAL_RESOLVED_TOPIC,
  SESSION_ASK_REQUEST_TOPIC,
  SESSION_ASK_RESOLVED_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  SessionService,
  resolveCanonicalProjectRoot,
  type AutopilotServiceOptions,
  type AutopilotStatus,
  type PendingAskView,
  type SessionSummary,
} from "../src/index.ts";
import {
  SESSION_DELIVERY_CHANGED_TOPIC,
  type PendingApprovalRecord,
} from "../src/session-service.ts";
import type { AutomationService } from "../src/automation-service.ts";
import type { UnattendedService } from "../src/unattended-service.ts";

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeProjectDir(prefix = "mira-ap-uwait-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return resolveCanonicalProjectRoot(dir);
}

function createMemoryAutopilotStore(): AutopilotStore {
  const runs = new Map<string, AutopilotRunRecord>();
  const items = new Map<string, AutopilotItemRecord>();
  const events: AutopilotEventRecord[] = [];
  let nextSeq = 1;
  const itemKey = (record: AutopilotItemRecord): string =>
    `${record.cwd}\u0000${record.batch}\u0000${record.issueId}`;
  return {
    async saveRun(record) {
      runs.set(record.cwd, {
        ...record,
        ...(record.queuedIds ? { queuedIds: [...record.queuedIds] } : {}),
        ...(record.queueHold ? { queueHold: { ...record.queueHold } } : {}),
        pausedAutomationIds: [...record.pausedAutomationIds],
      });
    },
    async getRun(cwd) {
      const found = runs.get(cwd);
      return found
        ? {
            ...found,
            ...(found.queuedIds ? { queuedIds: [...found.queuedIds] } : {}),
            ...(found.queueHold ? { queueHold: { ...found.queueHold } } : {}),
            pausedAutomationIds: [...found.pausedAutomationIds],
          }
        : undefined;
    },
    async listRuns() {
      return [...runs.values()].map((record) => ({
        ...record,
        ...(record.queuedIds ? { queuedIds: [...record.queuedIds] } : {}),
        ...(record.queueHold ? { queueHold: { ...record.queueHold } } : {}),
        pausedAutomationIds: [...record.pausedAutomationIds],
      }));
    },
    async saveItem(record) {
      items.set(itemKey(record), {
        ...record,
        ...(record.userWait ? { userWait: { ...record.userWait } } : {}),
      });
    },
    async deleteItem(cwd, batch, issueId) {
      return items.delete(`${cwd}\u0000${batch}\u0000${issueId}`) ? 1 : 0;
    },
    async listItems(cwd, batch) {
      return [...items.values()]
        .filter((record) => record.cwd === cwd && (batch === undefined || record.batch === batch))
        .sort((a, b) => a.batch - b.batch || a.issueId.localeCompare(b.issueId))
        .map((record) => ({
          ...record,
          ...(record.userWait ? { userWait: { ...record.userWait } } : {}),
        }));
    },
    async deleteItems(cwd) {
      let deleted = 0;
      for (const [key, record] of items) {
        if (record.cwd === cwd) {
          items.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    },
    async appendEvent(input) {
      const record: AutopilotEventRecord = {
        seq: nextSeq++,
        cwd: input.cwd,
        batch: input.batch,
        kind: input.kind,
        actionable: input.actionable,
        createdAt: input.createdAt,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.issueId ? { issueId: input.issueId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.payload ? { payload: { ...input.payload } } : {}),
      };
      events.push(record);
      return record;
    },
    async listEvents(cwd, query) {
      const after = query?.after ?? 0;
      const limit = query?.limit ?? 100;
      const kindSet =
        query?.kinds && query.kinds.length > 0 ? new Set(query.kinds) : undefined;
      return events
        .filter(
          (ev) =>
            ev.cwd === cwd &&
            ev.seq > after &&
            (!query?.actionableOnly || ev.actionable) &&
            (!kindSet || kindSet.has(ev.kind)),
        )
        .slice(0, limit);
    },
    async latestEventSeq(cwd) {
      let max = 0;
      for (const ev of events) {
        if (ev.cwd === cwd && ev.seq > max) max = ev.seq;
      }
      return max;
    },
  };
}

interface UserWaitHarnessOptions {
  readonly cwd?: string;
  readonly pollItems?: Array<{ readonly number: number; readonly title: string }>;
  readonly pollByCwd?: ReadonlyMap<
    string,
    Array<{ readonly number: number; readonly title: string }>
  >;
  readonly store?: AutopilotStore;
  readonly now?: () => number;
  readonly isEnglish?: boolean;
  readonly userWaitReminderMs?: number;
  readonly userWaitRestartGraceMs?: number;
  readonly configService?: AutopilotServiceOptions["configService"];
  readonly notifications?: AutopilotServiceOptions["notifications"];
}

interface UserWaitHarness {
  readonly cwd: string;
  readonly kernel: Kernel;
  readonly store: AutopilotStore;
  readonly service: AutopilotService;
  readonly sessions: Map<string, Record<string, unknown>>;
  readonly pendingAsks: Map<string, PendingAskView>;
  readonly pendingApprovals: Map<string, PendingApprovalRecord[]>;
  readonly dispatch: Mock;
  readonly notify: Mock;
  readonly updates: AutopilotStatus[];
  readonly startedIds: () => string[];
  addAsk(view: PendingAskView, emit?: boolean): void;
  resolveAsk(askId: string, emit?: boolean): void;
  addApproval(rec: PendingApprovalRecord, emit?: boolean, emitOnSessionId?: string): void;
  resolveApproval(
    requestId: string,
    options?: {
      readonly status?: "allowed" | "denied" | "expired";
      readonly keepInChildMap?: boolean;
      readonly parentSessionId?: string;
      readonly childSessionId?: string;
      readonly emit?: boolean;
    },
  ): void;
  settleMerged(sessionId: string): void;
  flush(): Promise<void>;
}

function createHarness(options: UserWaitHarnessOptions = {}): UserWaitHarness {
  const cwd = options.cwd ?? makeProjectDir();
  const kernel = createKernel();
  const defaultPollItems = options.pollItems ?? [
    { number: 1, title: "Fix login timeout" },
    { number: 2, title: "Add export button" },
    { number: 3, title: "Clean up cache" },
    { number: 4, title: "Refine billing copy" },
    { number: 5, title: "Audit permissions" },
  ];
  kernel.contributions.add(
    "automation.source",
    {
      id: "issue",
      title: "Issues",
      description: "Issue board source",
      scope: "project",
      poll: async (input: { cwd?: string }) => {
        const list =
          (input.cwd && options.pollByCwd?.get(input.cwd)) || defaultPollItems;
        return {
          items: list.map((entry) => {
            const issueId = `local:${entry.number}`;
            return {
              key: issueId,
              title: entry.title,
              data: {
                issueId,
                providerId: "local",
                key: String(entry.number),
                title: entry.title,
              },
            };
          }),
        };
      },
    },
    "issue-board",
  );

  const store = options.store ?? createMemoryAutopilotStore();
  kernel.services.register("store", { autopilot: store } as unknown as Store);
  kernel.contributions.add(
    AUTOPILOT_DRIVER_POINT,
    {
      id: "external",
      label: "External",
      description: "External driver",
      builtin: true,
    },
    "core",
  );

  const sessions = new Map<string, Record<string, unknown>>();
  const pendingAsks = new Map<string, PendingAskView>();
  // Map of sessionId -> approvals stored on that session (can include forwarded duplicates)
  const pendingApprovals = new Map<string, PendingApprovalRecord[]>();

  const getSession = vi.fn((id: string) => sessions.get(id) as SessionSummary | undefined);
  const updateSession = vi.fn(
    async (id: string, patch: { metadata?: Record<string, unknown> }) => {
      const current = sessions.get(id) ?? { id, status: "idle", metadata: {} };
      const prev = (current.metadata as Record<string, unknown> | undefined) ?? {};
      const next = { ...current, metadata: { ...prev, ...(patch.metadata ?? {}) } };
      sessions.set(id, next);
      return next;
    },
  );
  const archiveSession = vi.fn(async (id: string) => {
    const current = sessions.get(id) ?? { id };
    const next = { ...current, archived: true };
    sessions.set(id, next);
    return next;
  });
  const prompt = vi.fn(async () => undefined);
  const listSessions = vi.fn(() => [...sessions.values()] as unknown as SessionSummary[]);
  const listPendingApprovals = vi.fn((sessionId?: string): readonly PendingApprovalRecord[] => {
    if (sessionId) {
      return [...(pendingApprovals.get(sessionId) ?? [])].sort(
        (a, b) => a.createdAt - b.createdAt,
      );
    }
    const all: PendingApprovalRecord[] = [];
    for (const list of pendingApprovals.values()) {
      all.push(...list);
    }
    return all.sort((a, b) => a.createdAt - b.createdAt);
  });

  const asks = {
    listPending: (sessionId?: string): readonly PendingAskView[] => {
      const out: PendingAskView[] = [];
      for (const view of pendingAsks.values()) {
        if (!sessionId || view.sessionId === sessionId) {
          out.push(view);
        }
      }
      return out.sort((a, b) => a.createdAt - b.createdAt);
    },
  };

  let seq = 0;
  const now = options.now ?? (() => Date.now());
  const notify = vi.fn(async () => ({}));

  const dispatch = vi.fn(async (command: string, args: Record<string, unknown>) => {
    if (command === "issue.providers") {
      return { providers: [{ id: "local", label: "Local", capabilities: {} }] };
    }
    if (command === "issue.get") {
      return { status: "done" };
    }
    if (command === "issue.start") {
      const rawIds = Array.isArray(args.ids) ? args.ids : [];
      const first = typeof rawIds[0] === "string" ? rawIds[0] : "";
      const key = first.includes(":") ? first.slice(first.indexOf(":") + 1) : first;
      const number = Number(key);
      seq += 1;
      const sessionId = `sess-${number}-${seq}`;
      const projectCwd = typeof args.cwd === "string" ? args.cwd : cwd;
      sessions.set(sessionId, {
        id: sessionId,
        cwd: projectCwd,
        projectCwd,
        status: "running",
        metadata: {},
      });
      return { ok: true, sessionId };
    }
    return { ok: true };
  });

  const service = new AutopilotService(kernel, {
    sessions: {
      getSession,
      updateSession,
      archiveSession,
      prompt,
      listSessions,
      listPendingApprovals,
    } as unknown as SessionService,
    asks,
    unattended: { set: vi.fn(async () => ({})) } as unknown as UnattendedService,
    automations: {
      list: vi.fn(() => []),
      setEnabled: vi.fn(async () => undefined),
    } as unknown as AutomationService,
    notifications:
      options.notifications ??
      ({
        notify,
        recordEvent: vi.fn(),
      } as unknown as NotificationService),
    dispatchCommand: dispatch as unknown as (
      command: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>,
    getLanguage: () => (options.isEnglish === true ? "en" : "zh-CN"),
    now,
    hasCommand: () => true,
    issueWatchIntervalMs: 0,
    refillCheckIntervalMs: 0,
    deliveryReconcileIntervalMs: 0,
    stallCheckIntervalMs: 0,
    ...(options.userWaitReminderMs !== undefined
      ? { userWaitReminderMs: options.userWaitReminderMs }
      : {}),
    ...(options.userWaitRestartGraceMs !== undefined
      ? { userWaitRestartGraceMs: options.userWaitRestartGraceMs }
      : {}),
    ...(options.configService ? { configService: options.configService } : {}),
  });

  const updates: AutopilotStatus[] = [];
  kernel.events.on(AUTOPILOT_UPDATED_TOPIC, (payload) => {
    updates.push(payload as AutopilotStatus);
  });

  const flush = async () => {
    for (let i = 0; i < 60; i += 1) {
      await Promise.resolve();
    }
  };

  return {
    cwd,
    kernel,
    store,
    service,
    sessions,
    pendingAsks,
    pendingApprovals,
    dispatch,
    notify,
    updates,
    startedIds: () =>
      dispatch.mock.calls
        .filter(([cmd]) => cmd === "issue.start")
        .map(([, args]) => (args as { ids: string[] }).ids[0]!),
    addAsk(view, emit = true) {
      pendingAsks.set(view.askId, view);
      if (emit) {
        kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, view);
      }
    },
    resolveAsk(askId, emit = true) {
      const existing = pendingAsks.get(askId);
      pendingAsks.delete(askId);
      if (emit) {
        kernel.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
          askId,
          ...(existing ? { sessionId: existing.sessionId } : {}),
          cancelled: false,
        });
      }
    },
    addApproval(rec, emit = true, emitOnSessionId) {
      const list = pendingApprovals.get(rec.sessionId) ?? [];
      list.push(rec);
      pendingApprovals.set(rec.sessionId, list);
      if (emit) {
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: emitOnSessionId ?? rec.sessionId,
          event: {
            type: "approval.request",
            id: rec.id,
            action: rec.action,
            detail: rec.detail,
            userOnly: (rec as { userOnly?: boolean }).userOnly,
          },
        });
      }
    },
    resolveApproval(requestId, opts = {}) {
      let foundSessionId: string | undefined;
      if (!opts.keepInChildMap) {
        for (const [sid, list] of pendingApprovals) {
          const next = list.filter((r) => String(r.id) !== requestId);
          if (next.length !== list.length) {
            foundSessionId = foundSessionId ?? sid;
            if (next.length === 0) pendingApprovals.delete(sid);
            else pendingApprovals.set(sid, next);
          }
        }
      } else {
        // Simulate holdResolvedApproval: parent map cleared, child map still holds it
        if (opts.parentSessionId) {
          const parentList = pendingApprovals.get(opts.parentSessionId) ?? [];
          pendingApprovals.set(
            opts.parentSessionId,
            parentList.filter((r) => String(r.id) !== requestId),
          );
        }
        foundSessionId = opts.childSessionId ?? opts.parentSessionId;
      }
      if (opts.emit !== false) {
        kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
          requestId,
          sessionId: opts.childSessionId ?? foundSessionId ?? "",
          status: opts.status ?? "allowed",
          ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
          ...(opts.childSessionId ? { childSessionId: opts.childSessionId } : {}),
        });
      }
    },
    settleMerged(sessionId: string) {
      const current = sessions.get(sessionId) ?? { id: sessionId };
      const next = {
        ...current,
        status: "idle",
        outcome: { state: "done", summary: "ok", source: "explicit" },
        delivery: {
          state: "delivered",
          pr: { number: 1, state: "merged", url: "https://x/1" },
        },
      };
      sessions.set(sessionId, next);
      kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
        sessionId,
        delivery: next.delivery,
      });
    },
    flush,
  };
}

describe("AutopilotService userOnly wait slots and reminders", () => {
  it("frees concurrency slot and triggers rolling refill on userOnly ask, keeps item.state running, and retakes slot cleanly on response", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const h = createHarness({ userWaitReminderMs: 0 });

    const s0 = await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    expect(s0.progress).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      running: 2,
      awaitingUser: 0,
      remaining: 3,
      outOfScope: 0,
      total: 5,
    });

    const sess1 = s0.items.find((i) => i.issueId === "local:1")!.sessionId!;
    const sess2 = s0.items.find((i) => i.issueId === "local:2")!.sessionId!;
    const updatesBefore = h.updates.length;

    // Issue 1 raises a userOnly ask -> frees slot -> #3 starts immediately!
    h.addAsk({
      askId: "ask-u1",
      sessionId: sess1,
      title: "Approve production DNS change",
      fields: [{ name: "confirm", label: "Proceed?", type: "single" }],
      userOnly: true,
      createdAt: Date.now(),
    });
    await h.flush();

    expect(h.startedIds()).toEqual(["local:1", "local:2", "local:3"]);
    const s1 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    const item1 = s1.items.find((i) => i.issueId === "local:1")!;
    expect(item1.state).toBe("running");
    expect(item1.userWait).toEqual({
      reason: "ask",
      title: "Approve production DNS change",
      since: 1_000_000,
      sessionId: sess1,
      requestId: "ask-u1",
      count: 1,
    });
    expect(s1.progress).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      running: 2,
      awaitingUser: 1,
      remaining: 2,
      outOfScope: 0,
      total: 5,
    });
    expect(h.updates.length).toBeGreaterThan(updatesBefore);

    // User answers ask-u1 -> item 1 retakes its slot immediately (3 actively running > batchSize 2)
    const updatesBeforeClear = h.updates.length;
    h.resolveAsk("ask-u1");
    await h.flush();

    const s2 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s2.items.find((i) => i.issueId === "local:1")!.userWait).toBeUndefined();
    expect(s2.progress).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      running: 3,
      awaitingUser: 0,
      remaining: 2,
      outOfScope: 0,
      total: 5,
    });
    expect(h.updates.length).toBeGreaterThan(updatesBeforeClear);

    // Issue 2 merges -> 2 still running === batchSize 2 -> negative/zero slots clamped, NO #4 yet!
    h.settleMerged(sess2);
    await h.flush();
    expect(h.startedIds()).toEqual(["local:1", "local:2", "local:3"]);

    // Issue 1 merges -> 1 still running < batchSize 2 -> #4 starts!
    h.settleMerged(sess1);
    await h.flush();
    expect(h.startedIds()).toEqual(["local:1", "local:2", "local:3", "local:4"]);

    h.service.dispose();
  });

  it("does NOT free slot for ordinary (non-userOnly) ask or approval and preserves driver events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const h = createHarness({ userWaitReminderMs: 0 });

    const s0 = await h.service.start({
      cwd: h.cwd,
      mode: "rolling",
      batchSize: 2,
      driver: "external",
    });
    const sess1 = s0.items.find((i) => i.issueId === "local:1")!.sessionId!;
    const sess2 = s0.items.find((i) => i.issueId === "local:2")!.sessionId!;

    h.addAsk({
      askId: "ask-normal",
      sessionId: sess1,
      title: "Which button color?",
      fields: [],
      userOnly: false,
      createdAt: Date.now(),
    });
    h.addApproval({
      id: "appr-normal",
      sessionId: sess2,
      action: "bash",
      detail: { toolName: "bash", userOnly: false },
      createdAt: Date.now(),
    });
    await h.flush();

    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    const status = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(status.progress.running).toBe(2);
    expect(status.progress.awaitingUser).toBe(0);
    expect(status.items.every((i) => i.userWait === undefined)).toBe(true);

    const events = (await h.service.events({ cwd: h.cwd })).events;
    expect(events.some((e) => e.kind === "ask_pending")).toBe(true);
    expect(events.some((e) => e.kind === "approval_pending")).toBe(true);

    h.service.dispose();
  });

  it("never exceeds target when items wait, and does not stop early for target, drain, batch, or empty pool", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000_000);

    // 1. Target is not exceeded and run does not end early while waiting
    const hTarget = createHarness({ userWaitReminderMs: 0 });
    const st0 = await hTarget.service.start({
      cwd: hTarget.cwd,
      mode: "rolling",
      batchSize: 2,
      target: 2,
    });
    expect(hTarget.startedIds()).toEqual(["local:1", "local:2"]);
    const tSess1 = st0.items[0]!.sessionId!;
    const tSess2 = st0.items[1]!.sessionId!;

    hTarget.addAsk({
      askId: "ask-t1",
      sessionId: tSess1,
      title: "Confirm",
      fields: [],
      userOnly: true,
      createdAt: Date.now(),
    });
    await hTarget.flush();
    // Target is 2 and 2 are already committed -> must NOT start #3!
    expect(hTarget.startedIds()).toEqual(["local:1", "local:2"]);

    hTarget.settleMerged(tSess2);
    await hTarget.flush();
    // Only 1 merged and #1 is still waiting -> must stay enabled!
    expect(((await hTarget.service.status({ cwd: hTarget.cwd })) as AutopilotStatus).enabled).toBe(
      true,
    );
    hTarget.service.dispose();

    // 2. Drain (stop --afterCurrent) does not end early while an item waits
    const hDrain = createHarness({
      pollItems: [{ number: 1, title: "Only issue" }],
      userWaitReminderMs: 0,
    });
    const sd0 = await hDrain.service.start({ cwd: hDrain.cwd, mode: "rolling", batchSize: 2 });
    const dSess1 = sd0.items[0]!.sessionId!;
    hDrain.addAsk({
      askId: "ask-d1",
      sessionId: dSess1,
      title: "Confirm drain",
      fields: [],
      userOnly: true,
      createdAt: Date.now(),
    });
    await hDrain.flush();
    const drained = await hDrain.service.stop({ cwd: hDrain.cwd, afterCurrent: true });
    expect(drained.enabled).toBe(true);
    expect(drained.draining).toEqual({ remaining: 1 });
    expect(drained.progress.awaitingUser).toBe(1);
    expect(drained.progress.running).toBe(0);
    hDrain.service.dispose();

    // 3. Empty pool in rolling mode does NOT stopExhausted while an item waits
    const hEmpty = createHarness({
      pollItems: [{ number: 1, title: "Sole issue" }],
      userWaitReminderMs: 0,
    });
    const se0 = await hEmpty.service.start({ cwd: hEmpty.cwd, mode: "rolling", batchSize: 2 });
    const eSess1 = se0.items[0]!.sessionId!;
    hEmpty.addAsk({
      askId: "ask-e1",
      sessionId: eSess1,
      title: "Confirm sole",
      fields: [],
      userOnly: true,
      createdAt: Date.now(),
    });
    await hEmpty.flush();
    const se1 = (await hEmpty.service.status({ cwd: hEmpty.cwd })) as AutopilotStatus;
    expect(se1.enabled).toBe(true);
    expect(se1.stoppedReason).toBeUndefined();
    expect(se1.progress).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      running: 0,
      awaitingUser: 1,
      remaining: 0,
      outOfScope: 0,
      total: 1,
    });
    hEmpty.service.dispose();

    // 4. Batch mode keeps fixed membership (no refill) and does not settle/advance while waiting
    const hBatch = createHarness({ userWaitReminderMs: 0 });
    const sb0 = await hBatch.service.start({ cwd: hBatch.cwd, mode: "batch", batchSize: 2 });
    expect(hBatch.startedIds()).toEqual(["local:1", "local:2"]);
    const bSess1 = sb0.items[0]!.sessionId!;
    const bSess2 = sb0.items[1]!.sessionId!;

    hBatch.addApproval({
      id: "appr-b1",
      sessionId: bSess1,
      action: "merge-approval",
      detail: { userOnly: true, title: "High-risk merge" },
      createdAt: Date.now(),
    });
    await hBatch.flush();
    // Batch mode does NOT start #3!
    expect(hBatch.startedIds()).toEqual(["local:1", "local:2"]);
    expect(
      ((await hBatch.service.status({ cwd: hBatch.cwd })) as AutopilotStatus).progress,
    ).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      running: 1,
      awaitingUser: 1,
      remaining: 3,
      outOfScope: 0,
      total: 5,
    });

    // Item 2 merges -> batch 1 MUST NOT settle or advance to batch 2 while item 1 waits!
    hBatch.settleMerged(bSess2);
    await hBatch.flush();
    const sb1 = (await hBatch.service.status({ cwd: hBatch.cwd })) as AutopilotStatus;
    expect(sb1.batch).toBe(1);
    expect(hBatch.startedIds()).toEqual(["local:1", "local:2"]);

    // Resolve and merge item 1 -> now batch 1 settles and advances to batch 2!
    hBatch.resolveApproval("appr-b1");
    hBatch.settleMerged(bSess1);
    await hBatch.flush();
    const sb2 = (await hBatch.service.status({ cwd: hBatch.cwd })) as AutopilotStatus;
    expect(sb2.batch).toBe(2);
    expect(hBatch.startedIds()).toEqual(["local:1", "local:2", "local:3", "local:4"]);
    hBatch.service.dispose();
  });

  it("covers descendant (child and grandchild) asks and approvals, targets child session, deduplicates forwarded requests, and handles held resolution", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(4_000_000);
    const h = createHarness({ userWaitReminderMs: 0 });

    const s0 = await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
    const rootSess = s0.items[0]!.sessionId!;

    // Register child and grandchild sessions
    const childSess = "child-sess-1";
    const grandchildSess = "grandchild-sess-1";
    h.sessions.set(childSess, {
      id: childSess,
      cwd: h.cwd,
      parentSessionId: rootSess,
      status: "running",
      metadata: {},
    });
    h.sessions.set(grandchildSess, {
      id: grandchildSess,
      cwd: h.cwd,
      parentSessionId: childSess,
      status: "running",
      metadata: {},
    });

    // 1. Forwarded child approval present on BOTH child and parent (with detail.childSessionId) -> deduplicated!
    h.addApproval(
      {
        id: "appr-child-1",
        sessionId: childSess,
        action: "bash",
        detail: { userOnly: true, hardGateReason: "Protected branch push" },
        createdAt: 4_000_010,
      },
      false,
    );
    h.addApproval(
      {
        id: "appr-child-1",
        sessionId: rootSess,
        action: "bash",
        detail: {
          userOnly: true,
          hardGateReason: "Protected branch push",
          childSessionId: childSess,
        },
        createdAt: 4_000_020,
      },
      true,
      rootSess,
    );
    await h.flush();

    expect(h.startedIds()).toEqual(["local:1", "local:2", "local:3"]);
    const s1 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s1.items.find((i) => i.issueId === "local:1")!.userWait).toEqual({
      reason: "approval",
      title: "Protected branch push",
      since: 4_000_010,
      sessionId: childSess,
      requestId: "appr-child-1",
      count: 1,
    });

    // 2. Grandchild raises a userOnly ask -> count becomes 2 (earliest stays appr-child-1)
    h.addAsk({
      askId: "ask-grandchild-1",
      sessionId: grandchildSess,
      title: "Confirm migration drop",
      fields: [],
      userOnly: true,
      createdAt: 4_000_050,
    });
    await h.flush();
    const s2 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s2.items.find((i) => i.issueId === "local:1")!.userWait?.count).toBe(2);

    // 3. Resolve appr-child-1 via holdResolvedApproval (still in child map!) -> clears appr-child-1 immediately,
    //    leaving grandchild's ask as primary targeting grandchildSess!
    h.resolveApproval("appr-child-1", {
      keepInChildMap: true,
      parentSessionId: rootSess,
      childSessionId: childSess,
    });
    await h.flush();
    const s3 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s3.items.find((i) => i.issueId === "local:1")!.userWait).toEqual({
      reason: "ask",
      title: "Confirm migration drop",
      since: 4_000_010,
      sessionId: grandchildSess,
      requestId: "ask-grandchild-1",
      count: 1,
    });

    // 4. Grandchild session gets disposed -> wait clears even if ask map still had it!
    h.sessions.set(grandchildSess, {
      ...h.sessions.get(grandchildSess),
      status: "disposed",
    });
    h.kernel.events.emit(SESSION_UPDATED_TOPIC, h.sessions.get(grandchildSess));
    await h.flush();
    const s4 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s4.items.find((i) => i.issueId === "local:1")!.userWait).toBeUndefined();
    expect(s4.progress.awaitingUser).toBe(0);

    // 5. Top-level userOnly: true on approval record is also recognized
    h.addApproval(
      {
        id: "appr-top-uonly",
        sessionId: childSess,
        action: "deploy",
        createdAt: 4_000_100,
        userOnly: true,
      } as PendingApprovalRecord,
      true,
    );
    await h.flush();
    const s5 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s5.items.find((i) => i.issueId === "local:1")!.userWait).toMatchObject({
      reason: "approval",
      sessionId: childSess,
      requestId: "appr-top-uonly",
      count: 1,
    });

    h.service.dispose();
  });

  it("reminds on doubling intervals capped at 4h, merges across items/projects + near-due items, stops on clear, and respects 0 / live config changes", async () => {
    vi.useFakeTimers();
    const T0 = 10_000_000;
    vi.setSystemTime(T0);

    const cwdA = makeProjectDir("mira-ap-proj-alpha-");
    const cwdB = makeProjectDir("mira-ap-proj-beta-");
    let cfgIntervalMs = 30 * 60_000; // 30m

    const h = createHarness({
      cwd: cwdA,
      pollByCwd: new Map([
        [
          cwdA,
          [
            { number: 1, title: "Alpha auth fix" },
            { number: 2, title: "Alpha billing fix" },
          ],
        ],
        [cwdB, [{ number: 10, title: "Beta deploy check" }]],
      ]),
      configService: {
        getEffectiveConfig: () =>
          ({
            autopilot: { userWaitReminderMs: cfgIntervalMs },
          }) as ReturnType<
            NonNullable<AutopilotServiceOptions["configService"]>["getEffectiveConfig"]
          >,
      },
    });

    const sA = await h.service.start({ cwd: cwdA, mode: "rolling", batchSize: 2 });
    const sB = await h.service.start({ cwd: cwdB, mode: "rolling", batchSize: 1 });
    const sessA1 = sA.items[0]!.sessionId!;
    const sessB1 = sB.items[0]!.sessionId!;

    // Alpha #1 starts waiting at T0
    h.addAsk({
      askId: "ask-a1",
      sessionId: sessA1,
      title: "Confirm auth secret",
      fields: [],
      userOnly: true,
      createdAt: T0,
    });
    await h.flush();

    // Beta #10 starts waiting 60s later (within 2m lookahead merge window of Alpha #1!)
    await vi.advanceTimersByTimeAsync(60_000);
    h.addApproval({
      id: "appr-b10",
      sessionId: sessB1,
      action: "deploy",
      detail: { userOnly: true, title: "Prod rollout" },
      createdAt: Date.now(),
    });
    await h.flush();

    // Before 30m: no reminder yet
    await vi.advanceTimersByTimeAsync(28 * 60_000);
    const remindersBefore = h.notify.mock.calls.filter(
      ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
    );
    expect(remindersBefore).toHaveLength(0);

    // At 30m: ONE merged reminder covering BOTH Alpha #1 AND Beta #10!
    await vi.advanceTimersByTimeAsync(60_000);
    const remindersAt30m = h.notify.mock.calls.filter(
      ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
    );
    expect(remindersAt30m).toHaveLength(1);
    const firstPayload = remindersAt30m[0]![0] as {
      level: string;
      title: string;
      message: string;
      skipInboxAlert?: boolean;
    };
    expect(firstPayload.level).toBe("needs-user");
    expect(firstPayload.skipInboxAlert).toBe(true);
    expect(firstPayload.message).toContain("Alpha auth fix");
    expect(firstPayload.message).toContain("Beta deploy check");
    expect(firstPayload.message).toContain("30 分钟");
    expect(firstPayload.message).not.toMatch(/userOnly|AutopilotService|OMP/i);

    // 5 minutes later: Beta #10 must NOT trigger a second reminder moments later!
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(1);

    // Next reminder is 60m after 1st reminder (so at +55m more -> 2nd reminder fires)
    await vi.advanceTimersByTimeAsync(54 * 60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(2);

    // 3rd reminder is 120m after 2nd
    await vi.advanceTimersByTimeAsync(119 * 60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(3);

    // 4th reminder is 240m (4h cap!) after 3rd, and 5th is ALSO capped at 240m (4h)
    await vi.advanceTimersByTimeAsync(240 * 60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(240 * 60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(5);

    // Live config set to 0 disables further reminders without restart!
    cfgIntervalMs = 0;
    h.kernel.events.emit("config.updated", { key: "autopilot.userWaitReminderMs" });
    await vi.advanceTimersByTimeAsync(500 * 60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(5);

    // Re-enable live config, then clear both waits -> reminders stop immediately
    cfgIntervalMs = 30 * 60_000;
    h.kernel.events.emit("config.updated", { key: "autopilot.userWaitReminderMs" });
    h.resolveAsk("ask-a1");
    h.resolveApproval("appr-b10");
    await h.flush();
    await vi.advanceTimersByTimeAsync(300 * 60_000);
    expect(
      h.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(5);

    h.service.dispose();
  });

  it("delivers repeat reminders through real NotificationService without content-dedup swallowing them", async () => {
    vi.useFakeTimers();
    const T0 = 20_000_000;
    vi.setSystemTime(T0);

    const sentTexts: string[] = [];
    const cwd = makeProjectDir("mira-ap-realnotif-");
    const kernel = createKernel();
    const channels = new ChannelService(kernel);
    kernel.contributions.add(
      "channel",
      {
        id: "mock-ch",
        name: "Mock Channel",
        status: () => ({ connected: true }),
        send: async (msg: { text: string }) => {
          sentTexts.push(msg.text);
          return { ok: true, messageId: `m-${sentTexts.length}` };
        },
      },
      "mock-plugin",
    );
    const realNotifications = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () => ({
        enabled: true,
        events: {
          needsInput: true,
          done: true,
          error: true,
          stalled: true,
          teamAlert: true,
        },
        suppressWhenFocused: false,
        mergeWindowSec: 600, // Large merge window; needs-user must bypass it!
        sound: false,
        channels: ["mock-ch"],
        levels: ["needs-user", "error", "stalled", "budget"],
      }),
    });

    const h = createHarness({
      cwd,
      isEnglish: true,
      userWaitReminderMs: 10_000, // 10s for fast repeat test
      notifications: realNotifications,
    });

    const s0 = await h.service.start({ cwd, mode: "rolling", batchSize: 1 });
    const sess1 = s0.items[0]!.sessionId!;
    h.addAsk({
      askId: "ask-real-1",
      sessionId: sess1,
      title: "Confirm action",
      fields: [],
      userOnly: true,
      createdAt: T0,
    });
    await h.flush();

    // 1st reminder at +10s, 2nd at +20s (+30s total): both within 600s mergeWindowSec, both MUST deliver!
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("Fix login timeout");

    await vi.advanceTimersByTimeAsync(20_000);
    expect(sentTexts).toHaveLength(2);
    expect(sentTexts[1]).toContain("Fix login timeout");

    h.service.dispose();
    realNotifications.dispose();
  });

  it("restores since and reminder schedule across restart on equivalent request without burst, never gets stuck, and drops stale records", async () => {
    vi.useFakeTimers();
    const T0 = 50_000_000;
    vi.setSystemTime(T0);

    const store = createMemoryAutopilotStore();
    const cwd = makeProjectDir("mira-ap-restart-");

    // First process: start issue 1, enter userWait, receive 1st reminder at +30m
    const h1 = createHarness({
      cwd,
      store,
      pollItems: [{ number: 1, title: "Fix DB failover" }],
      userWaitReminderMs: 30 * 60_000,
    });
    const s0 = await h1.service.start({ cwd, mode: "rolling", batchSize: 1 });
    const sess1 = s0.items[0]!.sessionId!;
    h1.addApproval({
      id: "appr-old-uuid",
      sessionId: sess1,
      action: "merge-approval",
      detail: { userOnly: true, title: "High-risk SQL merge" },
      createdAt: T0,
    });
    await h1.flush();

    // Advance 30m -> 1st reminder fires and persists reminderCount=1, lastRemindedAt=T0+30m
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    const storedBeforeRestart = (await store.listItems(cwd)).find(
      (i) => i.issueId === "local:1",
    )!;
    expect(storedBeforeRestart.userWait).toMatchObject({
      since: T0,
      reminderCount: 1,
      lastRemindedAt: T0 + 30 * 60_000,
    });
    h1.service.dispose();

    // Simulate Core being offline for 90 minutes (so 2nd reminder at T0+90m is OVERDUE at T0+120m!)
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    const T_RESTART = Date.now(); // T0 + 120m

    // Second process starts up: NO live requests yet
    const h2 = createHarness({
      cwd,
      store,
      pollItems: [{ number: 1, title: "Fix DB failover" }],
      userWaitReminderMs: 30 * 60_000,
      userWaitRestartGraceMs: 60_000,
    });
    h2.sessions.set(sess1, {
      id: sess1,
      cwd,
      projectCwd: cwd,
      status: "idle",
      metadata: {},
    });
    await h2.service.hydrateFromStore();
    await h2.flush();

    // After restart with NO live request: item must NOT count as waiting!
    const afterHydrate = (await h2.service.status({ cwd })) as AutopilotStatus;
    expect(afterHydrate.items.find((i) => i.issueId === "local:1")!.userWait).toBeUndefined();
    expect(afterHydrate.progress.awaitingUser).toBe(0);
    expect(afterHydrate.progress.running).toBe(1);

    // Session resumes and raises an EQUIVALENT approval with a brand new random id!
    h2.addApproval({
      id: "appr-new-uuid",
      sessionId: sess1,
      action: "merge-approval",
      detail: { userOnly: true, title: "High-risk SQL merge" },
      createdAt: T_RESTART,
    });
    await h2.flush();

    // Inherits original `since = T0`!
    const afterReRaise = (await h2.service.status({ cwd })) as AutopilotStatus;
    expect(afterReRaise.items.find((i) => i.issueId === "local:1")!.userWait).toEqual({
      reason: "approval",
      title: "High-risk SQL merge",
      since: T0,
      sessionId: sess1,
      requestId: "appr-new-uuid",
      count: 1,
    });

    // Must NOT burst immediately at startup (grace period is 60s)!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(
      h2.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(0);

    // After 60s grace period -> fires ONCE, advances reminderCount to 2, next due in 120m!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(
      h2.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(1);
    const storedAfterGrace = (await store.listItems(cwd)).find(
      (i) => i.issueId === "local:1",
    )!;
    expect(storedAfterGrace.userWait?.reminderCount).toBe(2);

    // Next reminder is 120m later (not 30m!)
    await vi.advanceTimersByTimeAsync(119 * 60_000);
    expect(
      h2.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(
      h2.notify.mock.calls.filter(
        ([n]) => (n as { details?: { event?: string } }).details?.event === "user_wait_reminder",
      ),
    ).toHaveLength(2);
    h2.service.dispose();

    // Third process: session moves on (turn.end with no live request) -> dormant record dropped!
    const h3 = createHarness({
      cwd,
      store,
      pollItems: [{ number: 1, title: "Fix DB failover" }],
      userWaitReminderMs: 30 * 60_000,
    });
    h3.sessions.set(sess1, {
      id: sess1,
      cwd,
      projectCwd: cwd,
      status: "running",
      metadata: {},
    });
    await h3.service.hydrateFromStore();
    await h3.flush();
    h3.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: sess1,
      event: { type: "turn.end", turnId: "t-after-restart", reason: "completed" },
    });
    await h3.flush();
    const droppedItem = (await store.listItems(cwd)).find((i) => i.issueId === "local:1")!;
    expect(droppedItem.userWait).toBeUndefined();
    h3.service.dispose();
  });

  it("drops stale persisted userWait records on user prompt and when stopped", async () => {
    vi.useFakeTimers();
    const T0 = 80_000_000;
    vi.setSystemTime(T0);

    const store = createMemoryAutopilotStore();
    const cwd = makeProjectDir("mira-ap-stale-");
    await store.saveRun({
      cwd,
      enabled: true,
      mode: "rolling",
      batchSize: 2,
      currentBatch: 1,
      pausedAutomationIds: [],
      consecutiveHighFailureBatches: 0,
      updatedAt: T0,
    });
    await store.saveItem({
      cwd,
      batch: 1,
      issueId: "local:1",
      title: "Old wait",
      sessionId: "sess-1",
      state: "running",
      retries: 0,
      userWait: {
        since: T0 - 25 * 60 * 60_000, // > 24h stale
        fingerprint: "ask:old|||",
        reminderCount: 4,
        lastRemindedAt: T0 - 25 * 60 * 60_000,
      },
    });
    await store.saveItem({
      cwd,
      batch: 1,
      issueId: "local:2",
      title: "Recent dormant wait",
      sessionId: "sess-2",
      state: "running",
      retries: 0,
      userWait: {
        since: T0 - 10 * 60_000,
        fingerprint: "ask:recent|||",
        reminderCount: 0,
      },
    });

    const h = createHarness({
      cwd,
      store,
      pollItems: [],
      userWaitReminderMs: 30 * 60_000,
    });
    h.sessions.set("sess-1", { id: "sess-1", cwd, status: "idle", metadata: {} });
    h.sessions.set("sess-2", { id: "sess-2", cwd, status: "idle", metadata: {} });
    await h.service.hydrateFromStore();
    await h.flush();

    // >24h stale record is dropped immediately during hydrate
    const loaded1 = (await store.listItems(cwd)).find((i) => i.issueId === "local:1")!;
    expect(loaded1.userWait).toBeUndefined();

    // Recent dormant record is dropped on user prompt when no live request exists
    h.kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: "sess-2",
      source: "user",
      programmatic: false,
    });
    await h.flush();
    const loaded2 = (await store.listItems(cwd)).find((i) => i.issueId === "local:2")!;
    expect(loaded2.userWait).toBeUndefined();

    h.service.dispose();
  });

  it("works with real SessionService and real AskManager for root approval, child approval, and userOnly ask", async () => {
    const cwd = makeProjectDir("mira-ap-real-svc-");
    const kernel = createKernel();
    const autopilotStore = createMemoryAutopilotStore();
    const kvMap = new Map<string, unknown>();
    let evSeq = 0;
    kernel.services.register("store", {
      autopilot: autopilotStore,
      kv: {
        async get<T>(key: string) {
          return kvMap.get(key) as T | undefined;
        },
        async set(key: string, value: unknown) {
          kvMap.set(key, value);
        },
        async delete(key: string) {
          return kvMap.delete(key);
        },
        async list(prefix = "") {
          return [...kvMap.keys()].filter((k) => k.startsWith(prefix));
        },
      },
      events: {
        async append(input: {
          readonly id?: string;
          readonly type: string;
          readonly timestamp?: number;
          readonly streamId?: string;
          readonly payload: unknown;
        }) {
          evSeq += 1;
          return {
            seq: evSeq,
            id: input.id ?? `ev-${evSeq}`,
            type: input.type,
            timestamp: input.timestamp ?? Date.now(),
            ...(input.streamId ? { streamId: input.streamId } : {}),
            payload: input.payload,
          };
        },
        async read() {
          return [];
        },
        async deleteFromSeq() {
          return 0;
        },
      },
      async close() {},
    } as unknown as Store);
    let rtSeq = 0;
    const stubRuntime = {
      id: "stub",
      name: "Stub",
      capabilities: () => ({
        streaming: true,
        toolCalls: true,
        approvalCallback: true,
        abort: true,
        sessionFork: false,
      }),
      async createSession() {
        rtSeq += 1;
        return {
          ref: { runtimeId: "stub", sessionId: `rt-sess-${rtSeq}` },
          async *prompt() {
            // no-op
          },
          async respond() {
            // no-op
          },
          async abort() {
            // no-op
          },
          async dispose() {
            // no-op
          },
        };
      },
      async listModels() {
        return [];
      },
    } as unknown as AgentRuntime;
    kernel.services.register("runtime", stubRuntime);

    const sessions = new SessionService(kernel);
    const asks = new AskManager(kernel);
    kernel.services.register("asks", asks);

    const pollItems = [
      { number: 1, title: "Root approval task" },
      { number: 2, title: "Child approval task" },
      { number: 3, title: "Refill after root wait" },
      { number: 4, title: "Refill after child wait" },
      { number: 5, title: "Refill after ask wait" },
    ];
    kernel.contributions.add(
      "automation.source",
      {
        id: "issue",
        title: "Issues",
        description: "Issue board source",
        scope: "project",
        poll: async () => ({
          items: pollItems.map((entry) => ({
            key: `local:${entry.number}`,
            title: entry.title,
            data: {
              issueId: `local:${entry.number}`,
              providerId: "local",
              key: String(entry.number),
              title: entry.title,
            },
          })),
        }),
      },
      "issue-board",
    );

    const dispatch = vi.fn(async (command: string, args: Record<string, unknown>) => {
      if (command === "issue.providers") {
        return { providers: [{ id: "local", label: "Local", capabilities: {} }] };
      }
      if (command === "issue.start") {
        const created = await sessions.createSession({
          cwd,
          model: { id: "test-model", provider: "stub" },
        });
        return { ok: true, sessionId: created.id };
      }
      return { ok: true };
    });

    const service = new AutopilotService(kernel, {
      sessions,
      asks,
      unattended: { set: vi.fn(async () => ({})) } as unknown as UnattendedService,
      automations: {
        list: vi.fn(() => []),
        setEnabled: vi.fn(async () => undefined),
      } as unknown as AutomationService,
      notifications: {
        notify: vi.fn(async () => ({})),
        recordEvent: vi.fn(),
      } as unknown as NotificationService,
      dispatchCommand: dispatch as unknown as (
        command: string,
        args: Record<string, unknown>,
      ) => Promise<unknown>,
      getLanguage: () => "en",
      hasCommand: () => true,
      issueWatchIntervalMs: 0,
      refillCheckIntervalMs: 0,
      deliveryReconcileIntervalMs: 0,
      stallCheckIntervalMs: 0,
      userWaitReminderMs: 0,
    });

    const flush = async () => {
      for (let i = 0; i < 60; i += 1) {
        await Promise.resolve();
      }
    };
    const startedIds = () =>
      dispatch.mock.calls
        .filter(([cmd]) => cmd === "issue.start")
        .map(([, args]) => (args as { ids: string[] }).ids[0]!);

    try {
      const s0 = await service.start({ cwd, mode: "rolling", batchSize: 2 });
      expect(startedIds()).toEqual(["local:1", "local:2"]);
      const sess1 = s0.items.find((i) => i.issueId === "local:1")!.sessionId!;
      const sess2 = s0.items.find((i) => i.issueId === "local:2")!.sessionId!;

      // 1. Real SessionService.requestInteractiveApproval on root session -> wait appears & slot refills (#3)!
      const rootApprovalPromise = sessions.requestInteractiveApproval(sess1, {
        action: "merge-approval",
        detail: { userOnly: true, title: "High-risk root merge" },
      });
      await flush();

      expect(startedIds()).toEqual(["local:1", "local:2", "local:3"]);
      const s1 = (await service.status({ cwd })) as AutopilotStatus;
      const item1 = s1.items.find((i) => i.issueId === "local:1")!;
      expect(item1.userWait).toMatchObject({
        reason: "approval",
        title: "High-risk root merge",
        sessionId: sess1,
        count: 1,
      });
      expect(s1.progress.awaitingUser).toBe(1);
      expect(s1.progress.running).toBe(2);

      // Respond via real SessionService.respond -> wait clears!
      const rootReqId = item1.userWait!.requestId;
      await sessions.respond(sess1, rootReqId, { kind: "allow", scope: "once" });
      await expect(rootApprovalPromise).resolves.toEqual({ kind: "allow", scope: "once" });
      await flush();

      const s2 = (await service.status({ cwd })) as AutopilotStatus;
      expect(s2.items.find((i) => i.issueId === "local:1")!.userWait).toBeUndefined();
      expect(s2.progress.awaitingUser).toBe(0);
      expect(s2.progress.running).toBe(3);

      // 2. Real child session approval via real SessionService -> wait appears targeting child session!
      const child = await sessions.createSession({
        cwd,
        model: { id: "test-model", provider: "stub" },
        metadata: { parentSessionId: sess2 },
      });
      const childApprovalPromise = sessions.requestInteractiveApproval(child.id, {
        action: "bash",
        detail: { userOnly: true, hardGateReason: "Protected branch push" },
      });
      await flush();

      const s3 = (await service.status({ cwd })) as AutopilotStatus;
      const item2 = s3.items.find((i) => i.issueId === "local:2")!;
      expect(item2.userWait).toMatchObject({
        reason: "approval",
        title: "Protected branch push",
        sessionId: child.id,
        count: 1,
      });
      expect(s3.progress.awaitingUser).toBe(1);
      expect(s3.progress.running).toBe(2);

      const childReqId = item2.userWait!.requestId;
      await sessions.respond(child.id, childReqId, { kind: "deny", reason: "no" });
      await expect(childApprovalPromise).resolves.toEqual({ kind: "deny", reason: "no" });
      await flush();

      const s4 = (await service.status({ cwd })) as AutopilotStatus;
      expect(s4.items.find((i) => i.issueId === "local:2")!.userWait).toBeUndefined();
      expect(s4.progress.awaitingUser).toBe(0);

      // 3. Real AskManager.openDecision with userOnly: true -> wait appears, then clears on answer!
      const resolvedAsk = vi.fn();
      const askView = asks.openDecision(
        {
          sessionId: sess1,
          title: "Confirm prod secret rotation",
          fields: [{ name: "confirm", label: "Confirm", type: "single" }],
          userOnly: true,
        },
        resolvedAsk,
      );
      await flush();

      const s5 = (await service.status({ cwd })) as AutopilotStatus;
      expect(s5.items.find((i) => i.issueId === "local:1")!.userWait).toMatchObject({
        reason: "ask",
        title: "Confirm prod secret rotation",
        sessionId: sess1,
        requestId: askView.askId,
        count: 1,
      });

      expect(asks.answer(sess1, askView.askId, { answers: { confirm: "yes" } })).toBe(true);
      await flush();
      expect(resolvedAsk).toHaveBeenCalledTimes(1);
      const s6 = (await service.status({ cwd })) as AutopilotStatus;
      expect(s6.items.find((i) => i.issueId === "local:1")!.userWait).toBeUndefined();
      expect(s6.progress.awaitingUser).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it("logs and preserves previous wait state when reading pending requests throws", async () => {
    vi.useFakeTimers();
    const T0 = 90_000_000;
    vi.setSystemTime(T0);

    const h = createHarness({ userWaitReminderMs: 30 * 60_000 });
    const s0 = await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
    const sess1 = s0.items[0]!.sessionId!;

    h.addAsk({
      askId: "ask-keep-1",
      sessionId: sess1,
      title: "Confirm action",
      fields: [],
      userOnly: true,
      createdAt: T0,
    });
    await h.flush();
    expect(
      ((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).items.find(
        (i) => i.issueId === "local:1",
      )?.userWait?.requestId,
    ).toBe("ask-keep-1");

    // Make listPendingApprovals throw on the next reconcile & reminder check
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const listApprovalsMock = (
      h.service as unknown as {
        options: { sessions: { listPendingApprovals: Mock } };
      }
    ).options.sessions.listPendingApprovals;
    listApprovalsMock.mockImplementation(() => {
      throw new Error("transient read failure");
    });

    // Trigger an unrelated approval-resolved event -> must log error and NOT clear existing wait!
    h.kernel.events.emit(SESSION_APPROVAL_RESOLVED_TOPIC, {
      requestId: "other-req",
      sessionId: sess1,
      status: "expired",
    });
    await h.flush();

    expect(errSpy).toHaveBeenCalled();
    const afterError = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(afterError.items.find((i) => i.issueId === "local:1")?.userWait?.requestId).toBe(
      "ask-keep-1",
    );
    expect(afterError.progress.awaitingUser).toBe(1);

    // Persisted record must also still exist
    const persisted = (await h.store.listItems(h.cwd)).find((i) => i.issueId === "local:1");
    expect(persisted?.userWait).toBeDefined();

    errSpy.mockRestore();
    h.service.dispose();
  });
});
