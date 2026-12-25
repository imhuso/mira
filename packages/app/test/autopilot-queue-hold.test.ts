import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type {
  AutopilotEventRecord,
  AutopilotItemRecord,
  AutopilotRunRecord,
  AutopilotStore,
  Store,
} from "@mira/store-api";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  AGENT_UPDATED_TOPIC,
  AUTOPILOT_UPDATED_TOPIC,
  AutopilotService,
  SESSION_UPDATED_TOPIC,
  computeAgentQueueSnapshot,
  createEmptySchedulerState,
  resolveCanonicalProjectRoot,
  type AgentQueueSnapshot,
  type AutopilotServiceOptions,
  type AutopilotStatus,
  type SchedulerCandidate,
  type SchedulerSnapshot,
  type SessionSummary,
} from "../src/index.ts";
import type { AutomationService } from "../src/automation-service.ts";
import type { NotificationService } from "../src/notification-service.ts";
import {
  SESSION_DELIVERY_CHANGED_TOPIC,
  type SessionService,
} from "../src/session-service.ts";
import type { UnattendedService } from "../src/unattended-service.ts";

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeProjectDir(prefix = "mira-ap-qhold-"): string {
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
      items.set(itemKey(record), { ...record });
    },
    async deleteItem(cwd, batch, issueId) {
      return items.delete(`${cwd}\u0000${batch}\u0000${issueId}`) ? 1 : 0;
    },
    async listItems(cwd, batch) {
      return [...items.values()]
        .filter((record) => record.cwd === cwd && (batch === undefined || record.batch === batch))
        .sort((a, b) => a.batch - b.batch || a.issueId.localeCompare(b.issueId))
        .map((record) => ({ ...record }));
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

interface QueueHarnessOptions {
  readonly cwd?: string;
  readonly pollItems?: Array<{ readonly number: number; readonly title: string }>;
  readonly pollByCwd?: ReadonlyMap<string, Array<{ readonly number: number; readonly title: string }>>;
  readonly store?: AutopilotStore;
  readonly queue?: () => AgentQueueSnapshot | undefined;
  readonly queueHoldAt?: number;
  readonly queueResumeAt?: number;
  readonly queueHoldCheckIntervalMs?: number;
  readonly refillCheckIntervalMs?: number;
  readonly configService?: AutopilotServiceOptions["configService"];
  readonly isEnglish?: boolean;
  readonly startResult?: (
    number: number,
    args: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
}

interface QueueHarness {
  readonly cwd: string;
  readonly kernel: Kernel;
  readonly store: AutopilotStore;
  readonly service: AutopilotService;
  readonly sessions: Map<string, Record<string, unknown>>;
  readonly dispatch: Mock;
  readonly recordActivityEvent: Mock;
  readonly updates: AutopilotStatus[];
  readonly startedIds: () => string[];
  settleMerged(sessionId: string): void;
  settleFailed(sessionId: string): Promise<void>;
  flush(): Promise<void>;
}

function createHarness(options: QueueHarnessOptions = {}): QueueHarness {
  const cwd = options.cwd ?? makeProjectDir();
  const kernel = createKernel();
  const defaultPollItems = options.pollItems ?? [
    { number: 1, title: "Issue 1" },
    { number: 2, title: "Issue 2" },
    { number: 3, title: "Issue 3" },
    { number: 4, title: "Issue 4" },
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

  const sessions = new Map<string, Record<string, unknown>>();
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
  const recordActivityEvent = vi.fn();

  let seq = 0;
  let nowTs = 1_000;
  const now = () => {
    nowTs += 10;
    return nowTs;
  };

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
      if (options.startResult) {
        const custom = await options.startResult(number, args);
        if (custom !== undefined) return custom;
      }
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
    } as unknown as SessionService,
    unattended: { set: vi.fn(async () => ({})) } as unknown as UnattendedService,
    automations: {
      list: vi.fn(() => []),
      setEnabled: vi.fn(async () => undefined),
    } as unknown as AutomationService,
    notifications: {
      notify: vi.fn(async () => ({})),
      recordEvent: recordActivityEvent,
    } as unknown as NotificationService,
    dispatchCommand: dispatch as unknown as (
      command: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>,
    isEnglish: () => options.isEnglish === true,
    now,
    hasCommand: () => true,
    issueWatchIntervalMs: 0,
    ...(options.queue ? { getAgentQueue: options.queue } : {}),
    ...(options.queueHoldAt !== undefined ? { queueHoldAt: options.queueHoldAt } : {}),
    ...(options.queueResumeAt !== undefined ? { queueResumeAt: options.queueResumeAt } : {}),
    ...(options.queueHoldCheckIntervalMs !== undefined
      ? { queueHoldCheckIntervalMs: options.queueHoldCheckIntervalMs }
      : {}),
    ...(options.refillCheckIntervalMs !== undefined
      ? { refillCheckIntervalMs: options.refillCheckIntervalMs }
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
    dispatch,
    recordActivityEvent,
    updates,
    startedIds: () =>
      dispatch.mock.calls
        .filter(([cmd]) => cmd === "issue.start")
        .map(([, args]) => ((args as { ids: string[] }).ids)[0]!),
    settleMerged(sessionId: string) {
      const current = sessions.get(sessionId) ?? { id: sessionId };
      const next = {
        ...current,
        status: "idle",
        outcome: { state: "done", summary: "ok", source: "explicit" },
        delivery: { state: "delivered", pr: { number: 1, state: "merged", url: "https://x/1" } },
      };
      sessions.set(sessionId, next);
      kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
        sessionId,
        delivery: next.delivery,
      });
    },
    async settleFailed(sessionId: string) {
      const current = sessions.get(sessionId) ?? { id: sessionId };
      const failedSnap = { ...current, status: "error", lastError: "boom" };
      sessions.set(sessionId, failedSnap);
      // First failure triggers retry; prompt resolves and finalize sees error again -> markFailed.
      kernel.events.emit(SESSION_UPDATED_TOPIC, failedSnap);
      await flush();
    },
    flush,
  };
}

describe("computeAgentQueueSnapshot exclusions", () => {
  const mkCand = (
    id: string,
    projectKey: string,
    overrides: Partial<SchedulerCandidate> = {},
  ): SchedulerCandidate => ({
    agentId: id,
    name: id,
    role: "coder",
    parentSessionId: `p-${id}`,
    rootSessionId: `r-${id}`,
    projectKey,
    projectCap: 6,
    queueIndex: 0,
    queuedAt: 100,
    reviewsPeers: false,
    isResumer: false,
    waitingFor: [],
    ...overrides,
  });

  it("counts normal queued and held approval resumers while excluding review waits and other projects' lower caps", () => {
    const snapshot: SchedulerSnapshot = {
      globalCap: 6,
      totalInUse: 6,
      projectInUse: new Map([
        ["/proj/a", 4],
        ["/proj/b", 1],
        ["/proj/c", 1],
      ]),
      holders: [],
      candidates: [
        // Waiting on global capacity -> counts for everyone
        mkCand("a1", "/proj/a", { projectCap: 6 }),
        // Held approval resumer waiting on global capacity -> counts for everyone
        mkCand("c1", "/proj/c", { projectCap: 6, isResumer: true, resolvedAt: 120 }),
        // Waiting on a review target -> EXCLUDED for everyone
        mkCand("r1", "/proj/a", {
          projectCap: 6,
          waitingFor: [{ agentId: "h1", name: "coder-1" }],
        }),
        // Blocked by project B's own lower cap (cap 1, inUse 1 < global 6)
        mkCand("b1", "/proj/b", { projectCap: 1 }),
        mkCand("b2", "/proj/b", { projectCap: 1 }),
      ],
      fairState: createEmptySchedulerState(),
    };

    // Project A sees global (a1 + c1) = 2; excludes r1 and B's own-cap b1/b2.
    expect(computeAgentQueueSnapshot(snapshot, "/proj/a")).toEqual({
      queued: 2,
      inUse: 6,
      limit: 6,
    });

    // Project B sees global (a1 + c1) + its own-cap blocked (b1 + b2) = 4; still excludes r1.
    expect(computeAgentQueueSnapshot(snapshot, "/proj/b")).toEqual({
      queued: 4,
      inUse: 6,
      limit: 6,
    });
  });

  it("handles unlimited globalCap (null): only counts candidates blocked by this project's own cap", () => {
    const snapshot: SchedulerSnapshot = {
      globalCap: null,
      totalInUse: 3,
      projectInUse: new Map([
        ["/proj/a", 2],
        ["/proj/b", 1],
      ]),
      holders: [],
      candidates: [
        mkCand("a1", "/proj/a", { projectCap: 2 }),
        mkCand("b1", "/proj/b", { projectCap: 1 }),
        mkCand("c1", "/proj/c", { projectCap: null }),
      ],
      fairState: createEmptySchedulerState(),
    };
    expect(computeAgentQueueSnapshot(snapshot, "/proj/a")).toEqual({
      queued: 1,
      inUse: 3,
      limit: null,
    });
    expect(computeAgentQueueSnapshot(snapshot, "/proj/c")).toEqual({
      queued: 0,
      inUse: 3,
      limit: null,
    });
  });
});

describe("AutopilotService teammate queue hold", () => {
  it("holds rolling refill at threshold, does not flap between thresholds, re-emits live numbers, and auto-refills on release with one event each", async () => {
    let queue: AgentQueueSnapshot = { queued: 0, inUse: 2, limit: 6 };
    const h = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
        { number: 3, title: "Issue 3" },
        { number: 4, title: "Issue 4" },
      ],
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });

    const s0 = await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    expect(s0.queueHold).toBeUndefined();

    // Queue spikes to 4; item 1 merges -> rolling refill holds instead of starting #3
    queue = { queued: 4, inUse: 6, limit: 6 };
    const sess1 = s0.items.find((i) => i.issueId === "local:1")!.sessionId!;
    h.settleMerged(sess1);
    await h.flush();

    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    const heldStatus = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(heldStatus.queueHold).toMatchObject({
      queued: 4,
      inUse: 6,
      limit: 6,
      resumeAt: 1,
    });
    // No item created for #3 while held
    expect(heldStatus.items.map((i) => i.issueId)).toEqual(["local:1", "local:2"]);

    // Between thresholds (3, then 2): stays held, live numbers re-emitted, no second dispatch_held
    const updatesBefore = h.updates.length;
    queue = { queued: 3, inUse: 6, limit: 6 };
    h.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-1", status: "queued" });
    await h.flush();
    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    expect(h.updates.length).toBeGreaterThan(updatesBefore);
    expect(h.updates.at(-1)?.queueHold?.queued).toBe(3);

    queue = { queued: 2, inUse: 5, limit: 6 };
    h.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-2", status: "idle" });
    await h.flush();
    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    expect(((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).queueHold).toMatchObject({
      queued: 2,
      inUse: 5,
      limit: 6,
      resumeAt: 1,
    });

    // Drops to resumeAt (1): releases and automatically starts #3
    queue = { queued: 1, inUse: 4, limit: 6 };
    h.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-3", status: "idle" });
    await h.flush();
    expect(h.startedIds()).toEqual(["local:1", "local:2", "local:3"]);
    expect(((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).queueHold).toBeUndefined();

    // Queue rises to 3 (below holdAt 4): must NOT re-hold when another slot opens
    queue = { queued: 3, inUse: 6, limit: 6 };
    const sess2 = ((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).items.find(
      (i) => i.issueId === "local:2",
    )!.sessionId!;
    h.settleMerged(sess2);
    await h.flush();
    expect(h.startedIds()).toEqual(["local:1", "local:2", "local:3", "local:4"]);

    const eventsRes = await h.service.events({
      cwd: h.cwd,
      actionableOnly: true,
      includeMilestones: true,
    });
    const heldEvents = eventsRes.events.filter((e) => e.kind === "dispatch_held");
    const resumedEvents = eventsRes.events.filter((e) => e.kind === "dispatch_resumed");
    expect(heldEvents).toHaveLength(1);
    expect(heldEvents[0]?.actionable).toBe(false);
    expect(heldEvents[0]?.payload).toMatchObject({ queued: 4, inUse: 6, limit: 6, resumeAt: 1 });
    expect(resumedEvents).toHaveLength(1);
    expect(resumedEvents[0]?.actionable).toBe(false);
    expect(resumedEvents[0]?.payload).toMatchObject({
      reason: "queue_eased",
      queued: 1,
      inUse: 4,
      limit: 6,
      resumeAt: 1,
    });
    // Activity logs recorded for hold and resume
    expect(
      h.recordActivityEvent.mock.calls.some(
        ([ev]) => (ev as { details?: { event?: string } }).details?.event === "dispatch_held",
      ),
    ).toBe(true);
    expect(
      h.recordActivityEvent.mock.calls.some(
        ([ev]) => (ev as { details?: { event?: string } }).details?.event === "dispatch_resumed",
      ),
    ).toBe(true);
    h.service.dispose();
  });

  it("allows one start when nothing is in flight, for two projects at once, and tries next when skipped", async () => {
    const cwdA = makeProjectDir("mira-ap-proj-a-");
    const cwdB = makeProjectDir("mira-ap-proj-b-");
    const pollByCwd = new Map([
      [
        cwdA,
        [
          { number: 1, title: "A1 (skipped)" },
          { number: 2, title: "A2" },
          { number: 3, title: "A3" },
        ],
      ],
      [
        cwdB,
        [
          { number: 10, title: "B10" },
          { number: 11, title: "B11" },
        ],
      ],
    ]);
    const queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };
    const h = createHarness({
      cwd: cwdA,
      pollByCwd,
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
      startResult: (num) => (num === 1 ? { ok: false, skipped: true, skipReason: "not_ready" } : undefined),
    });

    // Project A: #1 is skipped -> tries #2 (runs!) -> holds #3
    const statusA = await h.service.start({ cwd: cwdA, mode: "rolling", batchSize: 3 });
    expect(statusA.items.map((i) => `${i.issueId}:${i.state}`)).toEqual([
      "local:1:skipped",
      "local:2:running",
    ]);
    expect(statusA.queueHold?.queued).toBe(5);

    // Project B: independently has nothing in flight -> allowed #10 -> holds #11
    const statusB = await h.service.start({ cwd: cwdB, mode: "rolling", batchSize: 3 });
    expect(statusB.items.map((i) => `${i.issueId}:${i.state}`)).toEqual(["local:10:running"]);
    expect(statusB.queueHold?.queued).toBe(5);

    h.service.dispose();
  });

  it("keeps batch mode in the same batch while held, prevents premature failure-rate stop, and fills remainder on release", async () => {
    let queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };
    const h = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
        { number: 3, title: "Issue 3" },
        { number: 4, title: "Issue 4" },
      ],
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });

    // Batch 1 starts under hold: 1 runs, 3 owed, held
    const s1 = await h.service.start({ cwd: h.cwd, mode: "batch", batchSize: 4 });
    expect(s1.batch).toBe(1);
    expect(s1.items.map((i) => i.issueId)).toEqual(["local:1"]);
    expect(s1.queueHold?.queued).toBe(5);
    expect((await h.store.getRun(h.cwd))?.queueHold?.batchRemaining).toBe(3);

    // Item 1 fails while still held: stays Batch 1, starts #2, does NOT complete batch or trip streak
    await h.settleFailed(s1.items[0]!.sessionId!);
    const s2 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s2.enabled).toBe(true);
    expect(s2.batch).toBe(1);
    expect(s2.items.map((i) => `${i.issueId}:${i.state}`)).toEqual([
      "local:1:failed",
      "local:2:running",
    ]);
    expect(s2.queueHold?.queued).toBe(5);
    expect((await h.store.getRun(h.cwd))?.queueHold?.batchRemaining).toBe(2);
    expect((await h.store.getRun(h.cwd))?.consecutiveHighFailureBatches).toBe(0);

    // Item 2 ALSO fails while still held: still Batch 1 (starts #3), still no failure_rate stop!
    await h.settleFailed(s2.items[1]!.sessionId!);
    const s3 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s3.enabled).toBe(true);
    expect(s3.batch).toBe(1);
    expect(s3.items.map((i) => `${i.issueId}:${i.state}`)).toEqual([
      "local:1:failed",
      "local:2:failed",
      "local:3:running",
    ]);
    expect((await h.store.getRun(h.cwd))?.queueHold?.batchRemaining).toBe(1);

    // Only ONE dispatch_held event so far (same hold)
    const heldBeforeRelease = (await h.service.events({ cwd: h.cwd })).events.filter(
      (e) => e.kind === "dispatch_held",
    );
    expect(heldBeforeRelease).toHaveLength(1);
    expect(
      (await h.service.events({ cwd: h.cwd })).events.filter((e) => e.kind === "batch_completed"),
    ).toHaveLength(0);

    // Queue eases -> fills remaining #4 into Batch 1
    queue = { queued: 1, inUse: 3, limit: 6 };
    h.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-free", status: "idle" });
    await h.flush();

    const s4 = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(s4.batch).toBe(1);
    expect(s4.queueHold).toBeUndefined();
    expect(s4.items.map((i) => i.issueId)).toEqual(["local:1", "local:2", "local:3", "local:4"]);

    // #3 and #4 both merge -> Batch 1 settles with 2/4 failed (50%, NOT > 50%), completes once
    h.settleMerged(s4.items[2]!.sessionId!);
    h.settleMerged(s4.items[3]!.sessionId!);
    await h.flush();

    const completedEvents = (await h.service.events({ cwd: h.cwd })).events.filter(
      (e) => e.kind === "batch_completed",
    );
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0]?.batch).toBe(1);
    // All 4 issues exhausted -> stops cleanly with no_items (not failure_rate!)
    const finalStatus = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(finalStatus.enabled).toBe(false);
    expect(finalStatus.stoppedReason).toBe("no_items");
    h.service.dispose();
  });

  it("gates --ids in both rolling and batch modes without consuming queuedIds while held", async () => {
    let queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };

    // 1. Batch mode --ids (5 ids > batchSize 2: full list is one batch, unstarted survive in queuedIds)
    const hBatch = createHarness({
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });
    const sb = await hBatch.service.start({
      cwd: hBatch.cwd,
      mode: "batch",
      batchSize: 2,
      ids: ["local:1", "local:2", "local:3", "local:4", "local:5"],
    });
    expect(sb.items.map((i) => i.issueId)).toEqual(["local:1"]);
    expect(sb.queueHold?.queued).toBe(5);
    const savedBatchRun = await hBatch.store.getRun(hBatch.cwd);
    expect(savedBatchRun?.queuedIds).toEqual(["local:2", "local:3", "local:4", "local:5"]);
    expect(savedBatchRun?.queueHold?.batchRemaining).toBe(4);

    // Release -> all 4 remaining ids start into Batch 1
    queue = { queued: 0, inUse: 1, limit: 6 };
    hBatch.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-1", status: "idle" });
    await hBatch.flush();
    const sb2 = (await hBatch.service.status({ cwd: hBatch.cwd })) as AutopilotStatus;
    expect(sb2.batch).toBe(1);
    expect(sb2.items.map((i) => i.issueId)).toEqual([
      "local:1",
      "local:2",
      "local:3",
      "local:4",
      "local:5",
    ]);
    expect((await hBatch.store.getRun(hBatch.cwd))?.queuedIds).toBeUndefined();
    hBatch.service.dispose();

    // 2. Rolling mode --ids
    queue = { queued: 4, inUse: 6, limit: 6 };
    const hRolling = createHarness({
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });
    const sr = await hRolling.service.start({
      cwd: hRolling.cwd,
      mode: "rolling",
      batchSize: 3,
      ids: ["local:10", "local:11", "local:12", "local:13"],
    });
    expect(sr.items.map((i) => i.issueId)).toEqual(["local:10"]);
    expect(sr.queueHold?.queued).toBe(4);
    expect((await hRolling.store.getRun(hRolling.cwd))?.queuedIds).toEqual([
      "local:11",
      "local:12",
      "local:13",
    ]);

    queue = { queued: 1, inUse: 2, limit: 6 };
    hRolling.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-2", status: "idle" });
    await hRolling.flush();
    expect(hRolling.startedIds()).toEqual(["local:10", "local:11", "local:12"]);
    expect((await hRolling.store.getRun(hRolling.cwd))?.queuedIds).toEqual(["local:13"]);
    hRolling.service.dispose();
  });

  it("does not gate autopilot.advance or manual issue.start", async () => {
    let queue: AgentQueueSnapshot = { queued: 0, inUse: 1, limit: 6 };
    const h = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
        { number: 3, title: "Issue 3" },
      ],
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });

    const s1 = await h.service.start({
      cwd: h.cwd,
      mode: "batch",
      batchSize: 1,
      confirmBatches: true,
    });
    expect(s1.items.map((i) => i.issueId)).toEqual(["local:1"]);

    // Settle batch 1 -> enters pendingBatchApproval for batch 2 (not queueHold!)
    queue = { queued: 6, inUse: 6, limit: 6 };
    h.settleMerged(s1.items[0]!.sessionId!);
    await h.flush();
    const awaiting = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(awaiting.awaitingBatchApproval?.nextBatch).toBe(2);
    expect(awaiting.queueHold).toBeUndefined();

    // Explicit autopilot.advance bypasses queue hold and dispatches ALL confirmed ids
    const advanced = await h.service.advanceBatch({
      cwd: h.cwd,
      ids: ["local:2", "local:3"],
    });
    expect(advanced.batch).toBe(2);
    expect(advanced.queueHold).toBeUndefined();
    expect(advanced.items.map((i) => i.issueId)).toEqual(["local:2", "local:3"]);

    // Manual issue.start (outside autopilot) is unaffected by queue hold
    const manualResult = await h.dispatch("issue.start", {
      ids: ["local:99"],
      cwd: h.cwd,
    });
    expect((manualResult as { ok?: boolean }).ok).toBe(true);
    h.service.dispose();
  });

  it("restores hold after restart without a second event, waits if queue provider is hydrating, and releases when eased", async () => {
    const store = createMemoryAutopilotStore();
    const cwd = makeProjectDir();
    let queue: AgentQueueSnapshot | undefined = { queued: 5, inUse: 6, limit: 6 };

    const first = createHarness({
      cwd,
      store,
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
        { number: 3, title: "Issue 3" },
      ],
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });
    const started = await first.service.start({ cwd, mode: "batch", batchSize: 3 });
    expect(started.items.map((i) => i.issueId)).toEqual(["local:1"]);
    expect(started.queueHold).toBeDefined();
    const savedSession = first.sessions.get(started.items[0]!.sessionId!)!;
    first.service.dispose();

    // Simulate restart where AgentService is STILL hydrating (getAgentQueue returns undefined)
    queue = undefined;
    const second = createHarness({
      cwd,
      store,
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
        { number: 3, title: "Issue 3" },
      ],
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });
    second.sessions.set(String(savedSession.id), savedSession);
    await second.service.hydrateFromStore();
    await second.flush();

    // Hold MUST NOT be released while queue provider is hydrating, and NO second dispatch_held
    const restoredWhileHydrating = (await second.service.status({ cwd })) as AutopilotStatus;
    expect(restoredWhileHydrating.queueHold).toBeDefined();
    expect(second.startedIds()).toEqual([]);
    expect(
      (await second.service.events({ cwd })).events.filter((e) => e.kind === "dispatch_held"),
    ).toHaveLength(1);

    // AgentService finishes hydrating with queue still high (queued 4 > resumeAt 1) -> stays held
    queue = { queued: 4, inUse: 6, limit: 6 };
    second.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-r", status: "queued" });
    await second.flush();
    expect(((await second.service.status({ cwd })) as AutopilotStatus).queueHold?.queued).toBe(4);
    expect(second.startedIds()).toEqual([]);
    expect(
      (await second.service.events({ cwd })).events.filter((e) => e.kind === "dispatch_held"),
    ).toHaveLength(1);

    // Queue eases to 1 -> releases and fills remaining 2 items into Batch 1!
    queue = { queued: 1, inUse: 2, limit: 6 };
    second.kernel.events.emit(AGENT_UPDATED_TOPIC, { id: "ag-r", status: "idle" });
    await second.flush();
    const afterRelease = (await second.service.status({ cwd })) as AutopilotStatus;
    expect(afterRelease.queueHold).toBeUndefined();
    expect(afterRelease.batch).toBe(1);
    expect(afterRelease.items.map((i) => i.issueId)).toEqual(["local:1", "local:2", "local:3"]);
    expect(
      (await second.service.events({ cwd })).events.filter((e) => e.kind === "dispatch_resumed"),
    ).toHaveLength(1);
    second.service.dispose();
  });

  it("clears hold on stop and drain, never holds on empty board/full batchSize/reached target, and respects config=0 and live config updates", async () => {
    let queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };
    let cfgHoldAt = 4;
    let cfgResumeAt = 1;
    const configService = {
      getEffectiveConfig: () =>
        ({
          autopilot: {
            queueHoldAt: cfgHoldAt,
            queueResumeAt: cfgResumeAt,
          },
        }) as ReturnType<NonNullable<AutopilotServiceOptions["configService"]>["getEffectiveConfig"]>,
    };

    // 1. Empty board -> stops with no_items, no queueHold
    const hEmpty = createHarness({
      pollItems: [],
      queue: () => queue,
      configService,
      queueHoldCheckIntervalMs: 0,
    });
    const emptyStatus = await hEmpty.service.start({ cwd: hEmpty.cwd, mode: "rolling", batchSize: 4 });
    expect(emptyStatus.enabled).toBe(false);
    expect(emptyStatus.stoppedReason).toBe("no_items");
    expect(emptyStatus.queueHold).toBeUndefined();
    hEmpty.service.dispose();

    // 2. Full batchSize=1 or target=1 -> no free slot, no queueHold
    const hFull = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
      ],
      queue: () => queue,
      configService,
      queueHoldCheckIntervalMs: 0,
    });
    const fullStatus = await hFull.service.start({
      cwd: hFull.cwd,
      mode: "rolling",
      batchSize: 1,
    });
    expect(fullStatus.items).toHaveLength(1);
    expect(fullStatus.queueHold).toBeUndefined();
    hFull.service.dispose();

    // 3. Drain clears hold (no dispatch_resumed) and stop clears hold
    const hDrain = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
      ],
      queue: () => queue,
      configService,
      queueHoldCheckIntervalMs: 0,
    });
    const sHeld = await hDrain.service.start({ cwd: hDrain.cwd, mode: "rolling", batchSize: 2 });
    expect(sHeld.queueHold).toBeDefined();

    const sDraining = await hDrain.service.stop({ cwd: hDrain.cwd, afterCurrent: true });
    expect(sDraining.draining).toEqual({ remaining: 1 });
    expect(sDraining.queueHold).toBeUndefined();
    expect((await hDrain.store.getRun(hDrain.cwd))?.queueHold).toBeUndefined();
    expect(
      (await hDrain.service.events({ cwd: hDrain.cwd })).events.filter(
        (e) => e.kind === "dispatch_resumed",
      ),
    ).toHaveLength(0);

    // Resume from drain while still congested -> re-enters hold
    await hDrain.service.resume({ cwd: hDrain.cwd });
    await hDrain.flush();
    expect(((await hDrain.service.status({ cwd: hDrain.cwd })) as AutopilotStatus).queueHold).toBeDefined();

    // Immediate stop clears hold
    const sStopped = await hDrain.service.stop({ cwd: hDrain.cwd });
    expect(sStopped.enabled).toBe(false);
    expect(sStopped.queueHold).toBeUndefined();
    hDrain.service.dispose();

    // 4. Config queueHoldAt=0 disables hold; live config.updated takes effect without restart
    const hCfg = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
      ],
      queue: () => queue,
      configService,
      queueHoldCheckIntervalMs: 0,
    });
    await hCfg.service.start({ cwd: hCfg.cwd, mode: "rolling", batchSize: 2 });
    expect(((await hCfg.service.status({ cwd: hCfg.cwd })) as AutopilotStatus).queueHold).toBeDefined();
    expect(hCfg.startedIds()).toEqual(["local:1"]);

    // Live disable via config.updated -> immediately releases and starts #2
    cfgHoldAt = 0;
    hCfg.kernel.events.emit("config.updated", { key: "autopilot.queueHoldAt" });
    await hCfg.flush();
    expect(((await hCfg.service.status({ cwd: hCfg.cwd })) as AutopilotStatus).queueHold).toBeUndefined();
    expect(hCfg.startedIds()).toEqual(["local:1", "local:2"]);
    hCfg.service.dispose();
  });

  it("releases via fallback timer even when refillCheckIntervalMs is 0 and coexists with waitingForSession", async () => {
    vi.useFakeTimers();
    let queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };
    const h = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
      ],
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      refillCheckIntervalMs: 0,
      queueHoldCheckIntervalMs: 25,
    });

    await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
    expect(h.startedIds()).toEqual(["local:1"]);
    expect(((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).queueHold).toBeDefined();

    // Queue drops WITHOUT emitting any agent.updated event -> fallback timer catches it!
    queue = { queued: 0, inUse: 1, limit: 6 };
    await vi.advanceTimersByTimeAsync(40);
    await h.flush();
    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    expect(((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).queueHold).toBeUndefined();
    h.service.dispose();
  });

  it("coexists with waitingForSession without wrongful stops and clamps queueResumeAt <= queueHoldAt - 1", async () => {
    let queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };
    let overlapActive = true;
    const h = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
      ],
      queue: () => queue,
      queueHoldAt: 2,
      queueResumeAt: 5, // must clamp to 1
      queueHoldCheckIntervalMs: 0,
      startResult: (num) => {
        if (num === 2 && overlapActive) {
          return { ok: false, skipped: true, skipReason: "path_overlap" };
        }
        return undefined;
      },
    });

    const s1 = await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
    expect(s1.queueHold?.resumeAt).toBe(1);

    // #1 finishes while still held -> #2 is tried (0 running), hits path_overlap -> enters waitingForSession (not no_items, no queueHold)
    h.settleMerged(s1.items[0]!.sessionId!);
    await h.flush();
    const waiting = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(waiting.enabled).toBe(true);
    expect(waiting.waitingForSession).toBe(true);
    expect(waiting.queueHold).toBeUndefined();

    // Conflicting session ends -> resumes waiting and starts #2 (1 start allowed with 0 running)
    overlapActive = false;
    h.kernel.events.emit(SESSION_UPDATED_TOPIC, {
      id: "other-sess",
      cwd: h.cwd,
      projectCwd: h.cwd,
      status: "idle",
      archived: true,
    });
    await h.flush();
    const resumed = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
    expect(resumed.waitingForSession).toBeUndefined();
    expect(resumed.items.find((i) => i.issueId === "local:2")?.state).toBe("running");
    h.service.dispose();
  });

  it("disables hold completely when queueHoldAt is 0 from the start", async () => {
    const queue: AgentQueueSnapshot = { queued: 10, inUse: 6, limit: 6 };
    const h = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
      ],
      queue: () => queue,
      queueHoldAt: 0,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });
    const st = await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
    expect(h.startedIds()).toEqual(["local:1", "local:2"]);
    expect(st.queueHold).toBeUndefined();
    h.service.dispose();
  });

  it("releases with reason=nothing_to_start and truthful zh/en text when queue is still long", async () => {
    const queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };

    for (const isEnglish of [false, true]) {
      const h = createHarness({
        pollItems: [
          { number: 1, title: "Issue 1" },
          { number: 2, title: "Issue 2" },
        ],
        queue: () => queue,
        queueHoldAt: 4,
        queueResumeAt: 1,
        queueHoldCheckIntervalMs: 0,
        isEnglish,
      });

      const s1 = await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
      expect(s1.queueHold).toBeDefined();
      expect(h.startedIds()).toEqual(["local:1"]);

      // #1 settles while queue is still long (queued=5) -> #2 starts as the 1 allowed item,
      // then no candidates remain, so the hold clears with reason="nothing_to_start".
      h.settleMerged(s1.items[0]!.sessionId!);
      await h.flush();

      const after = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
      expect(after.queueHold).toBeUndefined();
      expect(h.startedIds()).toEqual(["local:1", "local:2"]);

      const eventsRes = await h.service.events({ cwd: h.cwd });
      const heldEvents = eventsRes.events.filter((e) => e.kind === "dispatch_held");
      const resumedEvents = eventsRes.events.filter((e) => e.kind === "dispatch_resumed");
      expect(heldEvents).toHaveLength(1);
      expect(resumedEvents).toHaveLength(1);
      expect(resumedEvents[0]?.payload).toMatchObject({
        reason: "nothing_to_start",
        queued: 5,
        inUse: 6,
        limit: 6,
        resumeAt: 1,
      });

      const resumedActivity = h.recordActivityEvent.mock.calls
        .map(([ev]) => ev as { title?: string; message?: string; details?: Record<string, unknown> })
        .find((ev) => ev.details?.event === "dispatch_resumed");
      expect(resumedActivity?.details?.reason).toBe("nothing_to_start");
      if (isEnglish) {
        expect(resumedActivity?.message).toContain("nothing left to start");
        expect(resumedActivity?.message).not.toContain("queue eased");
      } else {
        expect(resumedActivity?.message).toContain("暂无可开工任务");
        expect(resumedActivity?.message).not.toContain("已缓解");
      }
      h.service.dispose();
    }

    // Batch mode: owed reaches 0 while queue is still long -> reason="nothing_to_start"
    const hBatch = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
        { number: 3, title: "Issue 3" },
      ],
      queue: () => queue,
      queueHoldAt: 4,
      queueResumeAt: 1,
      queueHoldCheckIntervalMs: 0,
    });
    const b1 = await hBatch.service.start({ cwd: hBatch.cwd, mode: "batch", batchSize: 2 });
    expect(b1.queueHold).toBeDefined();
    hBatch.settleMerged(b1.items[0]!.sessionId!);
    await hBatch.flush();
    const bAfter = (await hBatch.service.status({ cwd: hBatch.cwd })) as AutopilotStatus;
    expect(bAfter.queueHold).toBeUndefined();
    const bResumed = (await hBatch.service.events({ cwd: hBatch.cwd })).events.filter(
      (e) => e.kind === "dispatch_resumed",
    );
    expect(bResumed).toHaveLength(1);
    expect(bResumed[0]?.payload).toMatchObject({
      reason: "nothing_to_start",
      queued: 5,
    });
    hBatch.service.dispose();
  });

  it("releases with reason=disabled and matching zh/en text when queueHoldAt becomes 0", async () => {
    const queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };

    for (const isEnglish of [false, true]) {
      let cfgHoldAt = 4;
      const configService = {
        getEffectiveConfig: () =>
          ({
            autopilot: {
              queueHoldAt: cfgHoldAt,
              queueResumeAt: 1,
            },
          }) as ReturnType<
            NonNullable<AutopilotServiceOptions["configService"]>["getEffectiveConfig"]
          >,
      };
      const h = createHarness({
        pollItems: [
          { number: 1, title: "Issue 1" },
          { number: 2, title: "Issue 2" },
        ],
        queue: () => queue,
        configService,
        queueHoldCheckIntervalMs: 0,
        isEnglish,
      });

      await h.service.start({ cwd: h.cwd, mode: "rolling", batchSize: 2 });
      expect(((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).queueHold).toBeDefined();

      cfgHoldAt = 0;
      h.kernel.events.emit("config.updated", { key: "autopilot.queueHoldAt" });
      await h.flush();

      expect(((await h.service.status({ cwd: h.cwd })) as AutopilotStatus).queueHold).toBeUndefined();
      expect(h.startedIds()).toEqual(["local:1", "local:2"]);

      const resumedEvents = (await h.service.events({ cwd: h.cwd })).events.filter(
        (e) => e.kind === "dispatch_resumed",
      );
      expect(resumedEvents).toHaveLength(1);
      expect(resumedEvents[0]?.payload).toMatchObject({
        reason: "disabled",
        queued: 5,
        inUse: 6,
        limit: 6,
        resumeAt: 0,
      });

      const resumedActivity = h.recordActivityEvent.mock.calls
        .map(([ev]) => ev as { title?: string; message?: string; details?: Record<string, unknown> })
        .find((ev) => ev.details?.event === "dispatch_resumed");
      expect(resumedActivity?.details?.reason).toBe("disabled");
      if (isEnglish) {
        expect(resumedActivity?.message).toContain("disabled by configuration");
        expect(resumedActivity?.message).not.toContain("queue eased");
      } else {
        expect(resumedActivity?.message).toContain("已关闭排队暂缓配置");
        expect(resumedActivity?.message).not.toContain("已缓解");
      }
      h.service.dispose();
    }
  });

  it("emits exactly one paired dispatch_resumed when transitioning from held to waitingForSession", async () => {
    const queue: AgentQueueSnapshot = { queued: 5, inUse: 6, limit: 6 };

    for (const mode of ["rolling", "batch"] as const) {
      const h = createHarness({
        pollItems: [
          { number: 1, title: "Issue 1" },
          { number: 2, title: "Issue 2" },
        ],
        queue: () => queue,
        queueHoldAt: 4,
        queueResumeAt: 1,
        queueHoldCheckIntervalMs: 0,
        startResult: (num) => {
          if (num === 2) {
            return { ok: false, skipped: true, skipReason: "path_overlap" };
          }
          return undefined;
        },
      });

      const s1 = await h.service.start({ cwd: h.cwd, mode, batchSize: 2 });
      expect(s1.queueHold).toBeDefined();

      // #1 finishes while still held -> #2 hits path_overlap -> transitions to waitingForSession
      h.settleMerged(s1.items[0]!.sessionId!);
      await h.flush();

      const waiting = (await h.service.status({ cwd: h.cwd })) as AutopilotStatus;
      expect(waiting.waitingForSession).toBe(true);
      expect(waiting.queueHold).toBeUndefined();

      const eventsRes = await h.service.events({ cwd: h.cwd });
      const heldEvents = eventsRes.events.filter((e) => e.kind === "dispatch_held");
      const resumedEvents = eventsRes.events.filter((e) => e.kind === "dispatch_resumed");
      expect(heldEvents).toHaveLength(1);
      expect(resumedEvents).toHaveLength(1);
      expect(resumedEvents[0]?.payload).toMatchObject({
        reason: "nothing_to_start",
        queued: 5,
        inUse: 6,
        limit: 6,
        resumeAt: 1,
      });
      h.service.dispose();
    }
  });
});
