import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import { SECRETARY_CONTRIBUTION_POINT } from "@mira/ui-api";
import type {
  AutomationRecord,
  AutopilotEventRecord,
  AutopilotItemRecord,
  AutopilotRunRecord,
  AutopilotStore,
  Store,
} from "@mira/store-api";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  AUTOPILOT_DRIVER_POINT,
  AUTOPILOT_RETRY_PROMPT,
  AUTOPILOT_RETRY_PROMPT_ZH,
  AUTOPILOT_SERVICE_NAME,
  AUTOPILOT_UPDATED_TOPIC,
  AutopilotService,
  SESSION_ASK_REQUEST_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  UNATTENDED_CHANGED_TOPIC,
  registerBuiltinAutopilotDrivers,
  resolveCanonicalProjectRoot,
  type AutopilotDriverContribution,
  type AutopilotStatus,
  type SessionSummary,
} from "../src/index.ts";
import {
  SESSION_DELIVERY_CHANGED_TOPIC,
  type SessionService,
} from "../src/session-service.ts";
import type { UnattendedService } from "../src/unattended-service.ts";
import type { AutomationService } from "../src/automation-service.ts";
import type { NotificationService } from "../src/notification-service.ts";
import { summarizeExternalStartResult } from "../src/autopilot/autopilot-suggestion.ts";
import { formatSecretaryAutopilotNotice } from "../src/autopilot/autopilot-driver.ts";
import type { AutopilotServiceOptions } from "../src/autopilot/autopilot-service.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeProjectDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-project-"));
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
        pausedAutomationIds: [...record.pausedAutomationIds],
      });
    },
    async getRun(cwd) {
      const found = runs.get(cwd);
      return found
        ? { ...found, pausedAutomationIds: [...found.pausedAutomationIds] }
        : undefined;
    },
    async listRuns() {
      return [...runs.values()].map((record) => ({
        ...record,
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
        if (ev.cwd === cwd && ev.seq > max) {
          max = ev.seq;
        }
      }
      return max;
    },
  };
}

function makeAutomation(
  id: string,
  options: {
    readonly cwd: string;
    readonly command?: string;
    readonly config?: Record<string, unknown>;
    readonly enabled?: boolean;
    readonly scopeKind?: "project" | "global";
  },
): AutomationRecord {
  return {
    id,
    name: id,
    enabled: options.enabled ?? true,
    scope:
      options.scopeKind === "global"
        ? { kind: "global" }
        : { kind: "project", projectId: "proj-1", cwd: options.cwd },
    trigger: { kind: "interval", seconds: 300 },
    action: { kind: "command", command: options.command ?? "issue.start" },
    source: { id: "issue", config: options.config ?? {} },
    policy: {
      overlap: "skip",
      catchUp: "skip",
      jitterSeconds: 0,
      maxItemsPerRun: 4,
      maxActiveSessions: 4,
      runTimeoutMinutes: 60,
      maxConsecutiveFailures: 3,
      notify: { on: [] },
    },
    state: { consecutiveFailures: 0, baselineDone: false },
    createdAt: 1,
    updatedAt: 1,
  } as unknown as AutomationRecord;
}

interface HarnessOptions {
  readonly cwd?: string;
  readonly pollItems?: Array<{ readonly number: number; readonly title: string }>;
  readonly automations?: AutomationRecord[];
  readonly store?: AutopilotStore;
  readonly startResult?: (
    number: number,
    args: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
  /** Issue numbers the board holds back but says how to prepare. */
  readonly preparable?: readonly number[];
  readonly sourceConfigSchema?: unknown;
  readonly isEnglish?: boolean;
  readonly now?: () => number;
  readonly issueBoardAvailable?: boolean;
  readonly issueProviders?: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly stallThresholdMs?: number;
  readonly stallCheckIntervalMs?: number;
  readonly deliveryReconcileIntervalMs?: number;
  readonly refillCheckIntervalMs?: number;
  readonly issueWatchIntervalMs?: number;
  readonly configService?: AutopilotServiceOptions["configService"];
  readonly refreshDelivery?: (sessionId: string) => void;
  readonly listPendingAsks?: NonNullable<AutopilotServiceOptions["asks"]>["listPending"];
  readonly listPendingApprovals?: NonNullable<
    AutopilotServiceOptions["sessions"]["listPendingApprovals"]
  >;
  readonly onDispatch?: (
    command: string,
    args: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
}

interface Harness {
  readonly cwd: string;
  readonly kernel: Kernel;
  readonly service: AutopilotService;
  readonly pollItems: Array<{ readonly number: number; readonly title: string }>;
  readonly pollConfigs: unknown[];
  readonly sessions: Map<string, Record<string, unknown>>;
  readonly getSession: Mock;
  readonly listSessions: Mock;
  readonly updateSession: Mock;
  readonly archiveSession: Mock;
  readonly prompt: Mock;
  readonly abort: Mock;
  readonly enqueue: Mock;
  readonly refreshDelivery: Mock;
  readonly unattendedSet: Mock;
  readonly automationsList: Mock;
  readonly automationsSetEnabled: Mock;
  readonly notify: Mock;
  readonly recordActivityEvent: Mock;
  readonly dispatch: Mock;
  readonly updates: AutopilotStatus[];
  flush(): Promise<void>;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const cwd = options.cwd ?? makeProjectDir();
  const kernel = createKernel();
  const pollItems =
    options.pollItems ??
    [
      { number: 1, title: "Issue one" },
      { number: 2, title: "Issue two" },
      { number: 3, title: "Issue three" },
    ];
  const pollConfigs: unknown[] = [];
  kernel.contributions.add(
    "automation.source",
    {
      id: "issue",
      title: "Issues",
      description: "Issue board source",
      scope: "project",
      configSchema: options.sourceConfigSchema,
      poll: async (input: { config?: unknown }) => {
        pollConfigs.push(input.config);
        return {
          excluded: (options.preparable ?? []).map((number) => ({
            key: `local:${number}`,
            title: `Issue ${number}`,
            reason: "missing_required_comment",
            message: "missing",
            data: { issueId: `local:${number}`, preparePrompt: "Write the design notes" },
          })),
          items: pollItems.map((entry) => {
            const issueId = `local:${entry.number}`;
            return {
              key: issueId,
              title: entry.title,
              data: {
                issueId,
                providerId: "local",
                key: String(entry.number),
                title: entry.title,
                ids: [issueId],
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
      const previousMeta = (current.metadata as Record<string, unknown> | undefined) ?? {};
      const next = {
        ...current,
        metadata: { ...previousMeta, ...(patch.metadata ?? {}) },
      };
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
  const abort = vi.fn(async () => undefined);
  const enqueue = vi.fn(async () => undefined);
  const refreshDelivery = vi.fn((sessionId: string) => {
    options.refreshDelivery?.(sessionId);
  });
  const listSessions = vi.fn(
    () => [...sessions.values()] as unknown as SessionSummary[],
  );

  const unattendedSet = vi.fn(async () => ({}));

  const automations = new Map<string, AutomationRecord>();
  for (const record of options.automations ?? []) {
    automations.set(record.id, record);
  }
  const automationsList = vi.fn((query?: { cwd?: string }) => {
    const all = [...automations.values()];
    if (!query?.cwd && !query) return all;
    return all;
  });
  const automationsSetEnabled = vi.fn(async (id: string, enabled: boolean) => {
    const current = automations.get(id);
    if (!current) throw new Error(`unknown automation ${id}`);
    const next = { ...current, enabled, updatedAt: current.updatedAt + 1 };
    automations.set(id, next);
    return next;
  });

  const notify = vi.fn(async () => ({}));
  const recordActivityEvent = vi.fn();

  let time = 1_000;
  const now =
    options.now ??
    (() => {
      time += 10;
      return time;
    });

  const defaultStartResult = (number: number) => {
    const sessionId = `sess-${number}`;
    sessions.set(sessionId, {
      id: sessionId,
      cwd,
      status: "idle",
      model: { provider: "magpie", id: "group/team-coder" },
      leadRouting: {
        mode: "lead",
        candidate: "magpie/group/team-coder",
        reason: "lead route",
        candidateCount: 2,
      },
      metadata: {},
    });
    return { ok: true, sessionId };
  };

  const dispatch = vi.fn(async (command: string, args: Record<string, unknown>) => {
    if (options.onDispatch) {
      const custom = await options.onDispatch(command, args);
      if (custom !== undefined) return custom;
    }
    if (command === "issue.providers") {
      return {
        providers:
          options.issueProviders ?? [
            { id: "local", label: "Local issues", capabilities: {} },
          ],
      };
    }
    if (command === "issue.start") {
      const rawIds = Array.isArray(args.ids) ? args.ids : [];
      const first = typeof rawIds[0] === "string" ? rawIds[0] : "";
      const key = first.includes(":") ? first.slice(first.indexOf(":") + 1) : first;
      const number = Number(key);
      const custom = options.startResult
        ? await options.startResult(number, args)
        : undefined;
      if (custom !== undefined) return custom;
      return defaultStartResult(number);
    }
    return { ok: true };
  });

  const service = new AutopilotService(kernel, {
    sessions: {
      getSession,
      updateSession,
      archiveSession,
      prompt,
      abort,
      listSessions,
      ...(options.refreshDelivery ? { refreshDelivery } : {}),
      ...(options.listPendingApprovals
        ? { listPendingApprovals: options.listPendingApprovals }
        : {}),
    } as unknown as SessionService,
    ...(options.listPendingAsks ? { asks: { listPending: options.listPendingAsks } } : {}),
    inbox: { enqueue } as unknown as AutopilotServiceOptions["inbox"],
    unattended: { set: unattendedSet } as unknown as UnattendedService,
    automations: {
      list: automationsList,
      setEnabled: automationsSetEnabled,
    } as unknown as AutomationService,
    notifications: {
      notify,
      recordEvent: recordActivityEvent,
    } as unknown as NotificationService,
    dispatchCommand: dispatch as unknown as (
      command: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>,
    getLanguage: () => (options.isEnglish === true ? "en" : "zh-CN"),
    now,
    hasCommand: () => options.issueBoardAvailable !== false,
    ...(options.stallThresholdMs !== undefined
      ? { stallThresholdMs: options.stallThresholdMs }
      : {}),
    ...(options.stallCheckIntervalMs !== undefined
      ? { stallCheckIntervalMs: options.stallCheckIntervalMs }
      : {}),
    ...(options.deliveryReconcileIntervalMs !== undefined
      ? { deliveryReconcileIntervalMs: options.deliveryReconcileIntervalMs }
      : {}),
    ...(options.refillCheckIntervalMs !== undefined
      ? { refillCheckIntervalMs: options.refillCheckIntervalMs }
      : {}),
    issueWatchIntervalMs: options.issueWatchIntervalMs ?? 0,
    ...(options.configService ? { configService: options.configService } : {}),
  });

  const updates: AutopilotStatus[] = [];
  kernel.events.on(AUTOPILOT_UPDATED_TOPIC, (payload) => {
    updates.push(payload as AutopilotStatus);
  });

  return {
    cwd,
    kernel,
    service,
    pollItems,
    pollConfigs,
    sessions,
    getSession,
    listSessions,
    updateSession,
    archiveSession,
    prompt,
    abort,
    enqueue,
    refreshDelivery,
    unattendedSet,
    automationsList,
    automationsSetEnabled,
    notify,
    recordActivityEvent,
    dispatch,
    updates,
    async flush() {
      for (let i = 0; i < 50; i += 1) {
        await Promise.resolve();
      }
    },
  };
}

describe("AutopilotService periodic refill", () => {
  const issue = (number: number) => ({ number, title: `Issue ${number}` });
  const startedIds = (harness: Harness): unknown[] =>
    harness.dispatch.mock.calls
      .filter(([command]) => command === "issue.start")
      .map(([, args]) => (args as { ids: string[] }).ids[0]);
  const ticks = () => vi.advanceTimersByTimeAsync(60);

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("picks up issues added later, fills only open slots and stops polling when full", async () => {
    const harness = createHarness({ pollItems: [issue(1), issue(2)], refillCheckIntervalMs: 10 });
    const { cwd, service, pollItems, pollConfigs } = harness;
    await service.start({ cwd, batchSize: 3 });
    expect(startedIds(harness)).toEqual(["local:1", "local:2"]);

    pollItems.push(issue(3), issue(4));
    await ticks();
    expect(startedIds(harness)).toHaveLength(3);
    const polls = pollConfigs.length;
    await ticks();
    expect(startedIds(harness)).toEqual(["local:1", "local:2", "local:3"]);
    expect(pollConfigs).toHaveLength(polls);
    service.dispose();
  });

  it("does not poll beyond the target, for explicit ids, in batch mode or after stopping", async () => {
    for (const input of [
      { target: 1 },
      { ids: ["local:1"] },
      { mode: "batch" as const },
      { stop: true },
    ]) {
      const { stop, ...start } = input as { stop?: boolean };
      const harness = createHarness({ pollItems: [issue(1)], refillCheckIntervalMs: 10 });
      const { cwd, service } = harness;
      await service.start({ cwd, batchSize: 3, ...start });
      if (stop) await service.stop({ cwd });
      harness.pollItems.push(issue(2));
      await ticks();
      expect(startedIds(harness)).toEqual(["local:1"]);
      service.dispose();
    }
  });

  it("requires board picks to still be ready, and may pick them again later", async () => {
    let ready = false;
    const harness = createHarness({
      pollItems: [issue(1), issue(2)],
      refillCheckIntervalMs: 10,
      startResult: (number) =>
        number === 2 && !ready ? { ok: false, skipped: true, skipReason: "not_ready" } : undefined,
    });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 2 });
    expect(harness.dispatch).toHaveBeenCalledWith(
      "issue.start",
      expect.objectContaining({ ids: ["local:2"], requireReady: true }),
    );
    ready = true;
    await ticks();
    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items.map((item) => [item.issueId, item.state])).toEqual([
      ["local:1", "running"],
      ["local:2", "running"],
    ]);
    service.dispose();
  });

  it("wakes from standby for a new issue, in every mode, without repeating the notice", async () => {
    for (const input of [{ mode: "rolling" as const }, { mode: "batch" as const }]) {
      const harness = createHarness({ pollItems: [], refillCheckIntervalMs: 10 });
      const { cwd, service } = harness;
      await service.start({ cwd, batchSize: 2, ...input });
      await ticks();
      expect(harness.notify).toHaveBeenCalledTimes(1);
      expect(harness.notify).toHaveBeenCalledWith(
        expect.objectContaining({ details: expect.objectContaining({ event: "standby" }) }),
      );

      harness.pollItems.push(issue(1));
      await ticks();
      expect(startedIds(harness)).toEqual(["local:1"]);
      expect(((await service.status({ cwd })) as AutopilotStatus).standby).toBeUndefined();
      service.dispose();
    }
  });

  it("asks before starting the batch that ends a standby when batches need confirmation", async () => {
    const harness = createHarness({ pollItems: [issue(1)], refillCheckIntervalMs: 10 });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 1, mode: "batch", confirmBatches: true });
    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: { sessionId: "sess-1", state: "delivered", pr: { number: 101, state: "merged" } },
    });
    await ticks();
    expect(((await service.status({ cwd })) as AutopilotStatus).standby).toBe(true);

    harness.pollItems.push(issue(2));
    await ticks();
    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.awaitingBatchApproval).toMatchObject({ nextBatch: 2 });
    expect(startedIds(harness)).toEqual(["local:1"]);
    service.dispose();
  });

  it("does not wake after the user stopped a run in standby", async () => {
    const harness = createHarness({ pollItems: [], refillCheckIntervalMs: 10 });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 2 });
    await service.stop({ cwd });
    harness.pollItems.push(issue(1));
    await ticks();
    expect(startedIds(harness)).toEqual([]);
    expect(((await service.status({ cwd })) as AutopilotStatus).enabled).toBe(false);
    service.dispose();
  });

  it("stays in standby across a restart, silently, and still picks up new issues", async () => {
    const store = createMemoryAutopilotStore();
    const first = createHarness({ pollItems: [], store });
    const { cwd } = first;
    await first.service.start({ cwd, batchSize: 2 });
    first.service.dispose();

    const second = createHarness({ cwd, pollItems: [], store, refillCheckIntervalMs: 10 });
    await second.service.hydrateFromStore();
    await ticks();
    expect(((await second.service.status({ cwd })) as AutopilotStatus).standby).toBe(true);
    expect(second.notify).not.toHaveBeenCalled();
    second.pollItems.push(issue(1));
    await ticks();
    expect(startedIds(second)).toEqual(["local:1"]);
    second.service.dispose();
  });

  it("starts explicit ids without requiring them to be ready", async () => {
    const harness = createHarness({ pollItems: [] });
    await harness.service.start({ cwd: harness.cwd, ids: ["local:9"] });
    const call = harness.dispatch.mock.calls.find(([command]) => command === "issue.start");
    expect(call?.[1]).not.toHaveProperty("requireReady");
    harness.service.dispose();
  });

  it("does not retry temporarily skipped issues on every tick", async () => {
    const harness = createHarness({
      pollItems: [issue(1), issue(2)],
      refillCheckIntervalMs: 10,
      startResult: (number) =>
        number === 2 ? { ok: false, skipped: true, skipReason: "path_overlap" } : undefined,
    });
    const { cwd, service, pollConfigs } = harness;
    await service.start({ cwd, batchSize: 3 });
    const polls = pollConfigs.length;
    await ticks();
    expect(pollConfigs.length).toBeGreaterThan(polls + 1);
    expect(startedIds(harness)).toEqual(["local:1", "local:2"]);
    service.dispose();
  });

  it("keeps refilling after a restart", async () => {
    const store = createMemoryAutopilotStore();
    const first = createHarness({ pollItems: [issue(1)], store });
    const { cwd } = first;
    await first.service.start({ cwd, batchSize: 2 });
    first.service.dispose();

    const second = createHarness({ cwd, pollItems: [issue(1)], store, refillCheckIntervalMs: 10 });
    second.sessions.set("sess-1", { id: "sess-1", cwd, status: "running", metadata: {} });
    await second.service.hydrateFromStore();
    await second.flush();
    expect(startedIds(second)).toEqual([]);
    second.pollItems.push(issue(2));
    await ticks();
    expect(startedIds(second)).toEqual(["local:2"]);
    second.service.dispose();
  });
});

describe("AutopilotService item model", () => {
  const routed = (number: number, extra: Record<string, unknown> = {}) => ({
    id: `sess-${number}`,
    status: "idle",
    model: { provider: "magpie", id: "group/claude-opus" },
    thinkingLevel: "medium",
    leadRouting: {
      mode: "preflight",
      candidate: "magpie/group/claude-opus:medium",
      reason: "needs planning",
      candidateCount: 3,
    },
    metadata: {},
    ...extra,
  });

  it("follows model switches, drops the stale reason and keeps the last model after restart", async () => {
    const store = createMemoryAutopilotStore();
    const harness = createHarness({ pollItems: [{ number: 1, title: "One" }], store });
    const { cwd, kernel, service, sessions } = harness;
    await service.start({ cwd });
    const update = async (extra: Record<string, unknown>): Promise<void> => {
      const next = routed(1, { cwd, ...extra });
      sessions.set("sess-1", next);
      kernel.events.emit(SESSION_UPDATED_TOPIC, next);
      await harness.flush();
    };

    await update({});
    expect(harness.updates.at(-1)?.items[0]).toMatchObject({
      model: "magpie/group/claude-opus:medium",
      modelReason: "needs planning",
    });

    await update({
      model: { provider: "antigravity", id: "gemini-4-neon" },
      thinkingLevel: "high",
    });
    const switched = harness.updates.at(-1)?.items[0];
    expect(switched?.model).toBe("antigravity/gemini-4-neon:high");
    expect(switched?.modelReason).toBeUndefined();

    const emitted = harness.updates.length;
    await update({
      model: { provider: "antigravity", id: "gemini-4-neon" },
      thinkingLevel: "high",
    });
    expect(harness.updates).toHaveLength(emitted);

    const [stored] = await store.listItems(cwd);
    expect(stored?.model).toBe("antigravity/gemini-4-neon:high");
    expect(stored?.modelReason).toBeUndefined();
    service.dispose();
  });

  it("keeps the reason when the picked model was redirected", async () => {
    const harness = createHarness({ pollItems: [{ number: 1, title: "One" }] });
    const { cwd, service, sessions } = harness;
    await service.start({ cwd });
    sessions.set(
      "sess-1",
      routed(1, {
        cwd,
        model: { provider: "magpie", id: "group/claude-next" },
        routedFromModel: { provider: "magpie", id: "group/claude-opus" },
      }),
    );
    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]).toMatchObject({
      model: "magpie/group/claude-next:medium",
      modelReason: "needs planning",
    });
    service.dispose();
  });
});

describe("AutopilotService", () => {
  it("selects issues, dispatches issue.start with auto delivery, enables unattended and records metadata", async () => {
    const harness = createHarness({
      startResult: (number) =>
        number === 2
          ? { ok: false, skipped: true, skipReason: "already_claimed" }
          : undefined,
    });
    const { cwd, service } = harness;

    const status = await service.start({ cwd, batchSize: 2, mode: "batch" });
    await harness.flush();

    expect(status.enabled).toBe(true);
    expect(status.mode).toBe("batch");
    expect(status.batchSize).toBe(2);
    expect(status.batch).toBe(1);
    expect(status.items).toHaveLength(2);
    expect(status.items[0]).toMatchObject({
      issueId: "local:1",
      title: "Issue one",
      sessionId: "sess-1",
      state: "running",
      model: "magpie/group/team-coder",
      modelReason: "lead route",
    });
    expect(status.items[1]).toMatchObject({
      issueId: "local:2",
      state: "skipped",
      skipReason: "already_claimed",
    });

    const startCalls = harness.dispatch.mock.calls.filter(
      ([command]) => command === "issue.start",
    );
    expect(startCalls).toHaveLength(2);
    expect(startCalls[0]?.[1]).toEqual({
      ids: ["local:1"],
      cwd,
      requireReady: true,
      worktree: true,
      deliveryTarget: "auto",
    });
    expect(startCalls[0]?.[1]).not.toHaveProperty("model");
    expect(startCalls[1]?.[1]).toEqual({
      ids: ["local:2"],
      cwd,
      requireReady: true,
      worktree: true,
      deliveryTarget: "auto",
    });

    expect(harness.unattendedSet).toHaveBeenCalledWith({
      scope: "sess-1",
      on: true,
    });
    expect(harness.unattendedSet).toHaveBeenCalledTimes(1);
    expect(harness.updateSession).toHaveBeenCalledWith("sess-1", {
      metadata: { autopilot: { projectCwd: cwd, batch: 1, driverId: "unattended" } },
    });

    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        source: AUTOPILOT_SERVICE_NAME,
        title: "项目托管",
        level: "info",
        details: expect.objectContaining({
          cwd,
          batch: 1,
          count: 2,
          event: "batch_started",
        }),
      }),
    );

    expect(harness.updates.length).toBeGreaterThan(0);
    const lastUpdate = harness.updates[harness.updates.length - 1];
    expect(lastUpdate).toEqual(status);
  });

  it("archives merged sessions, releases claims and advances to the next batch", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 1, mode: "batch" });
    await harness.flush();

    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        state: "delivered",
        pr: { number: 10, state: "merged" },
      },
    });
    await harness.flush();

    expect(harness.archiveSession).toHaveBeenCalledWith("sess-1", { force: true, whenSettled: true });
    expect(harness.dispatch).toHaveBeenCalledWith("issue.release", {
      id: "local:1",
      cwd,
      session: "sess-1",
    });

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(true);
    expect(status.batch).toBe(2);
    expect(status.items).toHaveLength(1);
    expect(status.items[0]).toMatchObject({
      issueId: "local:2",
      state: "running",
    });

    const batches = await service.batches({ cwd });
    expect(batches).toHaveLength(2);
    expect(batches[0]?.batch).toBe(1);
    expect(batches[0]?.items[0]).toMatchObject({
      issueId: "local:1",
      state: "merged",
    });
    expect(batches[0]?.finishedAt).toBeTypeOf("number");

    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          event: "batch_completed",
          batch: 1,
          merged: 1,
        }),
      }),
    );
  });

  it("marks pr_open deliveries as settled without advancing while other items run", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2 });
    await harness.flush();

    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        state: "delivered",
        pr: { number: 10, state: "open" },
      },
    });
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.batch).toBe(1);
    expect(status.items[0]).toMatchObject({ issueId: "local:1", state: "pr_open" });
    expect(status.items[1]).toMatchObject({ issueId: "local:2", state: "running" });
  });

  it.each([
    [false, AUTOPILOT_RETRY_PROMPT_ZH],
    [true, AUTOPILOT_RETRY_PROMPT],
  ])("retries a stalled/failed item once, then marks it failed when it is still failing (english=%s)", async (isEnglish, retryPrompt) => {
    const harness = createHarness({
      isEnglish,
      pollItems: [{ number: 1, title: "Issue one" }],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 1 });
    await harness.flush();

    const failing = {
      ...(harness.sessions.get("sess-1") ?? {}),
      id: "sess-1",
      status: "error",
      lastError: "tool failed",
    };
    harness.sessions.set("sess-1", failing);
    harness.kernel.events.emit(SESSION_UPDATED_TOPIC, failing);
    await harness.flush();

    expect(harness.prompt).toHaveBeenCalledTimes(1);
    expect(harness.prompt).toHaveBeenCalledWith(
      "sess-1",
      { text: retryPrompt },
      { programmatic: true },
    );

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status).toMatchObject({ enabled: true, standby: true });
    const batches = await service.batches({ cwd });
    expect(batches[0]?.items[0]).toMatchObject({
      issueId: "local:1",
      state: "failed",
      retries: 1,
    });
  });

  it("retries on a stall signal once and fails on a later failure signal without a second prompt", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2 });
    await harness.flush();

    harness.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
      scope: "sess-1",
      on: true,
      state: { alert: "stalled" },
    });
    await harness.flush();

    expect(harness.prompt).toHaveBeenCalledTimes(1);
    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]).toMatchObject({
      issueId: "local:1",
      state: "running",
      retries: 1,
    });

    harness.kernel.events.emit(SESSION_UPDATED_TOPIC, {
      id: "sess-1",
      status: "error",
      lastError: "failed again",
    });
    await harness.flush();

    expect(harness.prompt).toHaveBeenCalledTimes(1);
    const batches = await service.batches({ cwd });
    expect(batches[0]?.items[0]).toMatchObject({
      issueId: "local:1",
      state: "failed",
      retries: 1,
    });
    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.batch).toBe(1);
    expect(status.items[1]).toMatchObject({
      issueId: "local:2",
      state: "running",
    });
  });

  it("treats a blocked outcome as a failure signal", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2 });
    await harness.flush();

    harness.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-1",
      outcome: { state: "blocked" },
    });
    await harness.flush();

    expect(harness.prompt).toHaveBeenCalledTimes(1);
    expect(harness.prompt).toHaveBeenCalledWith(
      "sess-1",
      { text: AUTOPILOT_RETRY_PROMPT_ZH },
      { programmatic: true },
    );
    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]).toMatchObject({ state: "running", retries: 1 });
  });

  it("marks taken-over items and advances the batch only when all items settle", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
        { number: 3, title: "Issue three" },
      ],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2, mode: "batch" });
    await harness.flush();

    harness.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
      scope: "sess-1",
      on: false,
    });
    await harness.flush();

    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.batch).toBe(1);
    expect(status.items[0]).toMatchObject({
      issueId: "local:1",
      state: "taken_over",
    });
    expect(status.items[1]).toMatchObject({
      issueId: "local:2",
      state: "running",
    });

    harness.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
      scope: "sess-2",
      on: false,
    });
    await harness.flush();

    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.batch).toBe(2);
    expect(status.items).toHaveLength(1);
    expect(status.items[0]).toMatchObject({
      issueId: "local:3",
      state: "running",
    });
    const batches = await service.batches({ cwd });
    expect(batches[0]?.items.map((item) => item.state)).toEqual([
      "taken_over",
      "taken_over",
    ]);
  });

  it("refills rolling batches as items complete and stands by when no candidates remain", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
        { number: 3, title: "Issue three" },
        { number: 4, title: "Issue four" },
      ],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2, mode: "rolling" });
    await harness.flush();

    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.mode).toBe("rolling");
    expect(status.batch).toBe(1);
    expect(status.items.map((item) => item.issueId)).toEqual(["local:1", "local:2"]);

    const merge = async (issueNumber: number) => {
      const sessionId = `sess-${issueNumber}`;
      harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
        sessionId,
        delivery: {
          sessionId,
          state: "delivered",
          pr: { number: 100 + issueNumber, state: "merged" },
        },
      });
      await harness.flush();
    };

    await merge(1);
    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(true);
    expect(status.batch).toBe(1);
    expect(status.items.map((item) => item.issueId)).toEqual([
      "local:1",
      "local:2",
      "local:3",
    ]);
    expect(status.items[0]?.state).toBe("merged");
    expect(status.items[2]?.state).toBe("running");

    await merge(2);
    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items.map((item) => item.issueId)).toEqual([
      "local:1",
      "local:2",
      "local:3",
      "local:4",
    ]);

    await merge(3);
    await merge(4);
    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status).toMatchObject({ enabled: true, standby: true });

    const startedIds = harness.dispatch.mock.calls
      .filter(([command]) => command === "issue.start")
      .map(([, args]) => {
        if (args && typeof args === "object" && Array.isArray(args.ids)) {
          const value = args.ids[0];
          return typeof value === "string" ? Number(value.split(":").pop()) : -1;
        }
        return -1;
      });
    expect(startedIds).toEqual([1, 2, 3, 4]);
  });

  it("stands by and says so once when the source returns no candidates", async () => {
    const harness = createHarness({ pollItems: [] });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2 });
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status).toMatchObject({ enabled: true, standby: true });
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ event: "standby" }) }),
    );
  });

  it("stops with failure_rate after two consecutive batches fail more than half", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
        { number: 3, title: "Issue three" },
        { number: 4, title: "Issue four" },
      ],
      startResult: () => {
        throw new Error("dispatch failed");
      },
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2, mode: "batch" });
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(false);
    expect(status.stoppedReason).toBe("failure_rate");
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          event: "stopped",
          reason: "failure_rate",
        }),
      }),
    );
    const batches = await service.batches({ cwd });
    expect(batches).toHaveLength(2);
    expect(batches.every((batch) => batch.items.every((item) => item.state === "failed"))).toBe(
      true,
    );
  });

  it("pauses matching project automations on start, polls with their source config and restores them on stop", async () => {
    const cwd = makeProjectDir();
    const automations = [
      makeAutomation("gh-start", {
        cwd,
        config: { labels: ["bug"], assignee: "@me" },
      }),
      makeAutomation("gh-claim", { cwd, command: "github.claim" }),
      makeAutomation("gh-global", {
        cwd,
        scopeKind: "global",
        command: "github.start",
      }),
      {
        ...makeAutomation("gh-once", { cwd, command: "github.start" }),
        trigger: { kind: "once" as const, at: Date.now() + 60_000 },
      },
    ];
    const harness = createHarness({
      cwd,
      pollItems: [{ number: 1, title: "Issue one" }],
      automations,
    });
    const { service } = harness;

    await service.start({ cwd, batchSize: 1 });
    await harness.flush();

    expect(harness.automationsSetEnabled).toHaveBeenCalledTimes(1);
    expect(harness.automationsSetEnabled).toHaveBeenCalledWith("gh-start", false, { source: "autopilot" });
    expect(harness.pollConfigs[0]).toEqual({ labels: ["bug"], assignee: "@me" });
    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.pausedAutomationIds).toEqual(["gh-start"]);

    await service.stop({ cwd });
    await harness.flush();

    expect(harness.automationsSetEnabled).toHaveBeenCalledWith("gh-start", true, { source: "autopilot" });
    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(false);
    expect(status.stoppedReason).toBe("user");
    expect(status.pausedAutomationIds).toEqual([]);
  });

  it("hydrates persisted runs and rebuilds bindings for in-flight sessions", async () => {
    const store = createMemoryAutopilotStore();
    const harness1 = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
      store,
    });
    const cwd = harness1.cwd;

    await harness1.service.start({ cwd, batchSize: 1, mode: "batch" });
    await harness1.flush();

    const persistedRun = await store.getRun(cwd);
    expect(persistedRun?.enabled).toBe(true);
    expect(persistedRun?.currentBatch).toBe(1);
    const persistedItems = await store.listItems(cwd);
    expect(persistedItems).toHaveLength(1);
    expect(persistedItems[0]).toMatchObject({
      issueId: "local:1",
      sessionId: "sess-1",
      state: "running",
    });

    harness1.service.dispose();

    const harness2 = createHarness({
      cwd,
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
      store,
    });
    harness2.sessions.set("sess-1", {
      id: "sess-1",
      cwd,
      status: "idle",
      model: { provider: "magpie", id: "group/team-coder" },
      metadata: {},
    });
    await harness2.service.hydrateFromStore();
    await harness2.flush();

    const hydratedStatus = (await harness2.service.status({ cwd })) as AutopilotStatus;
    expect(hydratedStatus.enabled).toBe(true);
    expect(hydratedStatus.batch).toBe(1);
    expect(hydratedStatus.items[0]).toMatchObject({
      issueId: "local:1",
      sessionId: "sess-1",
      state: "running",
    });
    expect(harness2.dispatch).not.toHaveBeenCalled();

    harness2.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        state: "delivered",
        pr: { number: 11, state: "merged" },
      },
    });
    await harness2.flush();

    expect(harness2.archiveSession).toHaveBeenCalledWith("sess-1", { force: true, whenSettled: true });
    const nextStatus = (await harness2.service.status({ cwd })) as AutopilotStatus;
    expect(nextStatus.batch).toBe(2);
    expect(nextStatus.items[0]).toMatchObject({
      issueId: "local:2",
      state: "running",
      sessionId: "sess-2",
    });
  });

  it("emits status updates on the autopilot.updated topic", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 1 });
    await harness.flush();

    expect(harness.updates.length).toBeGreaterThan(0);
    for (const update of harness.updates) {
      expect(update).toEqual(
        expect.objectContaining({
          cwd,
          enabled: expect.any(Boolean),
          mode: expect.any(String),
          batchSize: expect.any(Number),
          batch: expect.any(Number),
          items: expect.any(Array),
          pausedAutomationIds: expect.any(Array),
        }),
      );
    }
    expect(
      harness.updates.some(
        (update) => update.enabled && update.items[0]?.issueId === "local:1",
      ),
    ).toBe(true);
  });
});

describe("AutopilotService delivery target", () => {
  const six = [1, 2, 3, 4, 5, 6].map((number) => ({ number, title: `Issue ${number}` }));
  const merge = async (harness: Harness, number: number): Promise<void> => {
    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: `sess-${number}`,
      delivery: {
        sessionId: `sess-${number}`,
        state: "delivered",
        pr: { number: 100 + number, state: "merged" },
      },
    });
    await harness.flush();
  };
  const fail = async (harness: Harness, number: number): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
        scope: `sess-${number}`,
        on: true,
        state: { alert: "stalled" },
      });
      await harness.flush();
    }
  };
  const read = async (harness: Harness): Promise<AutopilotStatus> =>
    (await harness.service.status({ cwd: harness.cwd })) as AutopilotStatus;
  const startedIds = (harness: Harness): unknown[] =>
    harness.dispatch.mock.calls
      .filter(([command]) => command === "issue.start")
      .map(([, args]) => (args as { ids: string[] }).ids[0]);

  it("never starts more than the target and stops once it is delivered", async () => {
    const harness = createHarness({ pollItems: six });
    const started = await harness.service.start({ cwd: harness.cwd, batchSize: 2, target: 3 });
    expect(started.progress).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      running: 2,
      awaitingUser: 0,
      remaining: 1,
      outOfScope: 3,
      total: 3,
      target: 3,
    });
    await merge(harness, 1);
    await merge(harness, 2);
    expect(startedIds(harness)).toEqual(["local:1", "local:2", "local:3"]);
    expect((await read(harness)).enabled).toBe(true);

    await merge(harness, 3);
    const status = await read(harness);
    expect(status.stoppedReason).toBe("target_reached");
    expect(status.progress).toMatchObject({ done: 3, total: 3 });
    expect(startedIds(harness)).toHaveLength(3);
    harness.service.dispose();
  });

  it("replaces failed issues without counting them", async () => {
    const harness = createHarness({
      pollItems: six,
      startResult: (number) => {
        if (number === 1) throw new Error("boom");
        return undefined;
      },
    });
    const status = await harness.service.start({ cwd: harness.cwd, batchSize: 4, target: 2 });
    expect(startedIds(harness)).toEqual(["local:1", "local:2", "local:3"]);
    expect(status.progress).toMatchObject({ done: 0, failed: 1, running: 2, total: 2 });
    harness.service.dispose();
  });

  it("keeps real progress after the user stops early and settles running items to stopped", async () => {
    const harness = createHarness({ pollItems: six });
    await harness.service.start({ cwd: harness.cwd, batchSize: 1, target: 5 });
    await merge(harness, 1);
    const status = await harness.service.stop({ cwd: harness.cwd });
    expect(status.enabled).toBe(false);
    expect(status.stoppedReason).toBe("user");
    expect(status.progress).toMatchObject({ done: 1, running: 0, total: 5, target: 5 });
    const item2 = status.items.find((item) => item.issueId === "local:2");
    expect(item2?.state).toBe("stopped");
    expect(item2?.finishedAt).toBeTypeOf("number");
    harness.service.dispose();
  });

  it("settles legacy running items on a stopped run during hydration", async () => {
    const store = createMemoryAutopilotStore();
    const cwd = "/tmp/ap-hydrate-stopped";
    await store.saveRun({
      cwd,
      enabled: false,
      mode: "rolling",
      batchSize: 1,
      currentBatch: 1,
      driverId: "external",
      driverLabel: "Oh My Pi",
      driverEpoch: 1,
      stoppedReason: "user",
      pausedAutomationIds: [],
      consecutiveHighFailureBatches: 0,
      updatedAt: 2_000,
    });
    await store.saveItem({
      cwd,
      batch: 1,
      issueId: "github:imhuso/mira#1135",
      title: "Stale running item",
      sessionId: "sess-stale",
      state: "running",
      retries: 0,
      startedAt: 1_500,
    });

    const harness = createHarness({ cwd, store, pollItems: [] });
    await harness.service.hydrateFromStore();
    const rawStatus = await harness.service.status({ cwd });
    expect(Array.isArray(rawStatus)).toBe(false);
    if (Array.isArray(rawStatus)) throw new Error("expected single status");
    expect(rawStatus.enabled).toBe(false);
    expect(rawStatus.progress?.running).toBe(0);
    expect(rawStatus.progress?.done).toBe(0);
    const settled = rawStatus.items.find((item) => item.issueId === "github:imhuso/mira#1135");
    expect(settled?.state).toBe("stopped");
    expect(settled?.finishedAt).toBe(2_000);
    const persisted = await store.listItems(cwd);
    expect(persisted[0]?.state).toBe("stopped");
    expect(persisted[0]?.finishedAt).toBe(2_000);
    harness.service.dispose();
  });

  it("sizes whole batches to what is left of the target", async () => {
    const harness = createHarness({ pollItems: six });
    await harness.service.start({
      cwd: harness.cwd,
      batchSize: 2,
      mode: "batch",
      target: 3,
    });
    await merge(harness, 1);
    await merge(harness, 2);
    const second = await read(harness);
    expect(second.batch).toBe(2);
    expect(second.items.map((item) => item.issueId)).toEqual(["local:3"]);
    await merge(harness, 3);
    expect((await read(harness)).stoppedReason).toBe("target_reached");
    harness.service.dispose();
  });

  it("raises, lowers and removes the target while running", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 4, target: 1 });
    await service.setTarget({ cwd, target: 2 });
    await harness.flush();
    expect(startedIds(harness)).toEqual(["local:1", "local:2"]);

    await service.setTarget({ cwd, target: null });
    await harness.flush();
    expect((await read(harness)).progress).toMatchObject({ running: 4, total: 6 });
    expect((await read(harness)).progress.target).toBeUndefined();

    // Lowering below started work is rejected; match committed count to stop without refilling.
    await expect(service.setTarget({ cwd, target: 1 })).rejects.toMatchObject({
      code: "AUTOPILOT_INVALID_TARGET",
      data: { cwd, target: 1, minTarget: 4 },
    });
    await service.setTarget({ cwd, target: 4 });
    for (const number of [1, 2, 3, 4]) await merge(harness, number);
    const status = await read(harness);
    expect(status.stoppedReason).toBe("target_reached");
    expect(startedIds(harness)).toHaveLength(4);
    await expect(service.setTarget({ cwd, target: 3 })).rejects.toThrow();
    service.dispose();
  });

  it("changes concurrency while running without interrupting work", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 1 });
    await harness.flush();
    expect(startedIds(harness)).toHaveLength(1);

    await service.setBatchSize({ cwd, batchSize: 3 });
    await harness.flush();
    expect(startedIds(harness)).toHaveLength(3);

    await service.setBatchSize({ cwd, batchSize: 1 });
    await harness.flush();
    expect((await read(harness)).progress.running).toBe(3);
    await merge(harness, 1);
    await merge(harness, 2);
    expect(startedIds(harness)).toHaveLength(3);
    await merge(harness, 3);
    expect(startedIds(harness)).toHaveLength(4);

    const large = await service.setBatchSize({ cwd, batchSize: 1_000_000 });
    expect(large.batchSize).toBe(1_000_000);
    await harness.flush();
    expect(startedIds(harness)).toHaveLength(6);
    expect((await read(harness)).emptySlots?.length).toBeLessThanOrEqual(8);
    await expect(service.setBatchSize({ cwd, batchSize: 0 })).rejects.toThrow();
    await service.stop({ cwd });
    await expect(service.setBatchSize({ cwd, batchSize: 2 })).rejects.toMatchObject({
      code: "AUTOPILOT_NOT_RUNNING",
    });
    service.dispose();
  });

  it("excludes failed items from the setTarget floor", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 3, target: 5 });
    await harness.flush();
    expect(startedIds(harness)).toEqual(["local:1", "local:2", "local:3"]);

    await merge(harness, 1);
    await fail(harness, 2);
    await harness.flush();

    const before = await read(harness);
    const committed = before.progress.done + before.progress.running;
    await expect(service.setTarget({ cwd, target: committed - 1 })).rejects.toMatchObject({
      code: "AUTOPILOT_INVALID_TARGET",
      data: { cwd, target: committed - 1, minTarget: committed },
    });
    await expect(service.setTarget({ cwd, target: committed })).resolves.toMatchObject({
      progress: { target: committed },
    });
    service.dispose();
  });

  it("restores the target and ids-only scope after a restart", async () => {
    const store = createMemoryAutopilotStore();
    const first = createHarness({ pollItems: six, store });
    const { cwd } = first;
    await first.service.start({
      cwd,
      batchSize: 1,
      target: 2,
      ids: ["local:4", "local:5", "local:6"],
    });
    first.service.dispose();

    const second = createHarness({ cwd, pollItems: six, store });
    second.sessions.set("sess-4", { id: "sess-4", cwd, status: "idle", metadata: {} });
    await second.service.hydrateFromStore();
    await second.flush();
    await merge(second, 4);
    await merge(second, 5);
    expect(startedIds(second)).toEqual(["local:5"]);
    expect((await read(second)).stoppedReason).toBe("target_reached");
    second.service.dispose();
  });

  it("does not replace a failed explicit id with another board issue", async () => {
    const harness = createHarness({
      pollItems: six,
      startResult: (number) => {
        if (number === 4) throw new Error("boom");
        return undefined;
      },
    });
    await harness.service.start({ cwd: harness.cwd, ids: ["local:4", "local:5"] });
    await merge(harness, 5);
    const status = await read(harness);
    expect(startedIds(harness)).toEqual(["local:4", "local:5"]);
    expect(status.stoppedReason).toBe("no_items");
    expect(status.progress).toMatchObject({ done: 1, failed: 1 });
    harness.service.dispose();
  });

  it("keeps unchosen explicit ids queued when a batch is overridden", async () => {
    const harness = createHarness({ pollItems: [] });
    const { cwd, service } = harness;
    await service.start({
      cwd,
      batchSize: 1,
      confirmBatches: true,
      mode: "batch",
      target: 3,
      ids: ["local:1", "local:2", "local:3"],
    });
    for (const number of [1, 2, 3]) await merge(harness, number);
    expect((await read(harness)).stoppedReason).toBe("target_reached");

    await service.start({
      cwd,
      batchSize: 1,
      confirmBatches: true,
      target: 1,
      ids: ["local:4", "local:5", "local:6"],
    });
    await service.setTarget({ cwd, target: 3 });
    await merge(harness, 4);
    expect((await read(harness)).awaitingBatchApproval?.candidates[0]?.issueId).toBe("local:5");
    await service.advanceBatch({ cwd, ids: ["local:6"] });
    await merge(harness, 6);
    expect((await read(harness)).awaitingBatchApproval?.candidates[0]?.issueId).toBe("local:5");
    service.dispose();
  });

  it("reports how many issues are available and rejects invalid targets", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    const plan = await service.plan({ cwd, batchSize: 2 });
    expect(plan.available).toBe(6);
    expect(plan.candidates).toHaveLength(2);
    for (const target of [0, 1.5, 1000]) {
      await expect(service.start({ cwd, target })).rejects.toThrow("target");
    }
    service.dispose();
  });
});

describe("AutopilotService finish current work then stop", () => {
  const six = [1, 2, 3, 4, 5, 6].map((number) => ({ number, title: `Issue ${number}` }));
  const deliver = async (
    harness: Harness,
    number: number,
    prState: "open" | "merged" | "closed" = "merged",
  ): Promise<void> => {
    const id = `sess-${number}`;
    const delivery = {
      sessionId: id,
      state: "delivered",
      pr: { number: 100 + number, state: prState },
    };
    harness.sessions.set(id, { ...harness.sessions.get(id), delivery });
    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, { sessionId: id, delivery });
    await harness.flush();
  };
  const fail = async (harness: Harness, number: number): Promise<void> => {
    // The first failure only triggers the automatic retry.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
        scope: `sess-${number}`,
        on: true,
        state: { alert: "stalled" },
      });
      await harness.flush();
    }
  };
  const read = async (harness: Harness): Promise<AutopilotStatus> =>
    (await harness.service.status({ cwd: harness.cwd })) as AutopilotStatus;
  const startedIds = (harness: Harness): unknown[] =>
    harness.dispatch.mock.calls
      .filter(([command]) => command === "issue.start")
      .map(([, args]) => (args as { ids: string[] }).ids[0]);

  it.each(["rolling", "batch"] as const)(
    "starts nothing new in %s mode, even after a failure, and restores automations",
    async (mode) => {
      const cwd = makeProjectDir();
      const harness = createHarness({
        cwd,
        pollItems: six,
        automations: [makeAutomation("auto-1", { cwd })],
      });
      await harness.service.start({ cwd, batchSize: 2, mode, target: 5 });
      const draining = await harness.service.stop({ cwd, afterCurrent: true });
      expect(draining).toMatchObject({ enabled: true, draining: { remaining: 2 } });
      expect(harness.automationsSetEnabled).not.toHaveBeenCalledWith("auto-1", true, expect.anything());

      await fail(harness, 1);
      expect(await read(harness)).toMatchObject({ enabled: true, draining: { remaining: 1 } });
      await deliver(harness, 2);
      const status = await read(harness);
      expect(status).toMatchObject({ enabled: false, stoppedReason: "drained" });
      expect(status.draining).toBeUndefined();
      expect(status.progress).toMatchObject({ done: 1, failed: 1 });
      expect(startedIds(harness)).toEqual(["local:1", "local:2"]);
      expect(harness.automationsSetEnabled).toHaveBeenCalledWith("auto-1", true, { source: "autopilot" });
      harness.service.dispose();
    },
  );

  it("waits for open PRs until they are merged or closed", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 2 });
    await service.stop({ cwd, afterCurrent: true });
    await deliver(harness, 1, "open");
    await deliver(harness, 2, "open");
    expect((await read(harness)).draining).toEqual({ remaining: 2 });
    await deliver(harness, 1, "merged");
    expect((await read(harness)).draining).toEqual({ remaining: 1 });
    await deliver(harness, 2, "closed");
    expect((await read(harness)).stoppedReason).toBe("drained");
    service.dispose();
  });

  it("stops at once when nothing is in flight and hides the batch awaiting approval", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 1, confirmBatches: true });
    await deliver(harness, 1);
    expect((await read(harness)).awaitingBatchApproval).toBeDefined();
    const status = await service.stop({ cwd, afterCurrent: true });
    expect(status).toMatchObject({ enabled: false, stoppedReason: "drained" });
    await expect(service.resume({ cwd })).rejects.toThrow();
    service.dispose();
  });

  it.each(["rolling", "batch"] as const)("picks up issues again after resume in %s mode", async (mode) => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 2, mode });
    await service.stop({ cwd, afterCurrent: true });
    await deliver(harness, 1);
    expect(startedIds(harness)).toHaveLength(2);

    // Changing one's mind twice in a row must not leak a dispatch.
    await Promise.all([service.resume({ cwd }), service.stop({ cwd, afterCurrent: true })]);
    await harness.flush();
    expect(startedIds(harness)).toHaveLength(2);

    await service.resume({ cwd });
    await harness.flush();
    expect(startedIds(harness)).toHaveLength(mode === "rolling" ? 3 : 2);
    await deliver(harness, 2);
    expect(startedIds(harness)).toHaveLength(4);
    expect((await read(harness)).draining).toBeUndefined();
    service.dispose();
  });

  it("wakes external drivers once per intake change", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 2 });
    const wait = async (after: number) =>
      service.nextEvent({
        cwd,
        after,
        actionableOnly: true,
        includeMilestones: true,
        timeoutMs: 1000,
      });

    const before = (await read(harness)).cursor ?? 0;
    const pausedWait = wait(before);
    await service.stop({ cwd, afterCurrent: true });
    await service.stop({ cwd, afterCurrent: true });
    const paused = await pausedWait;
    expect(paused.events).toMatchObject([{ kind: "intake_paused", payload: { remaining: 2 } }]);

    const resumedWait = wait(paused.cursor);
    await service.resume({ cwd });
    await service.resume({ cwd });
    expect((await resumedWait).events).toMatchObject([{ kind: "intake_resumed" }]);

    const all = await service.events({ cwd, after: before });
    expect(all.events.map((e) => e.kind).filter((k) => k.startsWith("intake_"))).toEqual([
      "intake_paused",
      "intake_resumed",
    ]);
    service.dispose();
  });

  it("tells every waiting driver about intake changes, whatever kinds it asked for", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 2 });
    const before = (await read(harness)).cursor ?? 0;
    const filter = { kinds: ["ask_pending"] as const, timeoutMs: 1000 };

    const live = service.nextEvent({ cwd, after: before, ...filter });
    const liveMulti = service.nextEventsMulti({ cwds: [cwd], cursors: { [cwd]: before }, ...filter });
    await harness.flush();
    await service.stop({ cwd, afterCurrent: true });
    const paused = await live;
    expect(paused.events.map((e) => e.kind)).toEqual(["intake_paused"]);
    expect((await liveMulti).projects[0]?.events.map((e) => e.kind)).toEqual(["intake_paused"]);

    // A driver that was busy meanwhile catches up on its next wait, and only once.
    await service.resume({ cwd });
    const late = await service.nextEvent({ cwd, after: before, actionableOnly: true, timeoutMs: 1000 });
    expect(late.events.map((e) => e.kind)).toEqual(["intake_paused", "intake_resumed"]);
    const again = await service.nextEvent({ cwd, after: late.cursor, ...filter, timeoutMs: 50 });
    expect(again).toMatchObject({ events: [], timedOut: true });
    service.dispose();
  });

  it("keeps outside callers from adding issues while intake is off", async () => {
    const harness = createHarness({ pollItems: six });
    const { cwd, service } = harness;
    const addSession = (number: number): void => {
      harness.sessions.set(`own-${number}`, {
        id: `own-${number}`,
        cwd,
        status: "idle",
        metadata: { issueId: `local:${number}` },
      });
    };
    await service.start({ cwd, batchSize: 2 });
    expect(() => service.assertExternalStartAllowed(cwd)).not.toThrow();
    await service.stop({ cwd, afterCurrent: true });

    const refused = { code: "AUTOPILOT_INTAKE_PAUSED" };
    expect(() => service.assertExternalStartAllowed(cwd)).toThrow(
      expect.objectContaining(refused),
    );
    expect(await service.plan({ cwd })).toMatchObject({
      draining: true,
      available: 0,
      candidates: [],
    });
    addSession(20);
    await expect(
      service.adoptSession({ sessionId: "own-20", enforceDriverEpoch: true }),
    ).rejects.toMatchObject(refused);
    expect((await read(harness)).draining).toEqual({ remaining: 2 });

    // This run's own work may come back, and the user may still add a session in the app.
    await service.takeoverSession({ sessionId: "sess-1" });
    await service.adoptSession({ sessionId: "sess-1", enforceDriverEpoch: true });
    expect((await read(harness)).draining).toEqual({ remaining: 2 });
    await service.adoptSession({ sessionId: "own-20" });
    expect((await read(harness)).draining).toEqual({ remaining: 3 });

    await service.resume({ cwd });
    expect(() => service.assertExternalStartAllowed(cwd)).not.toThrow();
    addSession(21);
    await service.adoptSession({ sessionId: "own-21", enforceDriverEpoch: true });
    service.dispose();
  });

  it("keeps finishing up after a restart and can still stop immediately", async () => {
    const store = createMemoryAutopilotStore();
    const first = createHarness({ pollItems: six, store });
    const { cwd } = first;
    await first.service.start({ cwd, batchSize: 2 });
    await first.service.stop({ cwd, afterCurrent: true });
    await deliver(first, 1);
    first.service.dispose();

    const second = createHarness({ cwd, pollItems: six, store });
    second.sessions.set("sess-2", { id: "sess-2", cwd, status: "idle", metadata: {} });
    await second.service.hydrateFromStore();
    await second.flush();
    expect(await read(second)).toMatchObject({ enabled: true, draining: { remaining: 1 } });
    expect(startedIds(second)).toEqual([]);
    const status = await second.service.stop({ cwd });
    expect(status).toMatchObject({ enabled: false, stoppedReason: "user" });
    second.service.dispose();
  });
});

describe("AutopilotService explicit ids and adoption", () => {
  it("limits the run to explicit --ids and stops once they are delivered", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 7, title: "Poll seven" },
        { number: 8, title: "Poll eight" },
      ],
    });
    const { cwd, service } = harness;

    const status = await service.start({
      cwd,
      ids: ["9", "11"],
      batchSize: 2,
      mode: "batch",
    });
    await harness.flush();

    expect(harness.pollConfigs).toHaveLength(0);
    expect(
      harness.dispatch.mock.calls
        .filter(([command]) => command === "issue.start")
        .map((call) => call[1]),
    ).toEqual([
      { ids: ["local:9"], cwd, worktree: true, deliveryTarget: "auto" },
      { ids: ["local:11"], cwd, worktree: true, deliveryTarget: "auto" },
    ]);
    expect(status.items.map((item) => item.issueId)).toEqual(["local:9", "local:11"]);
    expect(status.items.map((item) => item.sessionId)).toEqual([
      "sess-9",
      "sess-11",
    ]);
    expect(harness.unattendedSet).toHaveBeenCalledWith({
      scope: "sess-9",
      on: true,
    });
    expect(harness.unattendedSet).toHaveBeenCalledWith({
      scope: "sess-11",
      on: true,
    });
    expect(harness.updateSession).toHaveBeenCalledWith("sess-9", {
      metadata: { autopilot: { projectCwd: cwd, batch: 1, driverId: "unattended" } },
    });

    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-9",
      delivery: {
        sessionId: "sess-9",
        state: "delivered",
        pr: { number: 90, state: "merged" },
      },
    });
    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-11",
      delivery: {
        sessionId: "sess-11",
        state: "delivered",
        pr: { number: 91, state: "merged" },
      },
    });
    await harness.flush();

    expect(harness.pollConfigs).toHaveLength(0);
    const next = (await service.status({ cwd })) as AutopilotStatus;
    expect(next.enabled).toBe(false);
    expect(next.stoppedReason).toBe("target_reached");
    expect(next.progress).toMatchObject({ done: 2, failed: 0, total: 2 });
  });

  it("records skipped explicit ids as skipped", async () => {
    const harness = createHarness({
      startResult: (number) =>
        number === 10
          ? { ok: false, skipped: true, skipReason: "already_claimed" }
          : undefined,
    });
    const { cwd, service } = harness;

    const status = await service.start({ cwd, ids: ["10", "12"], batchSize: 2 });
    await harness.flush();

    expect(status.items[0]).toMatchObject({
      issueId: "local:10",
      state: "skipped",
      skipReason: "already_claimed",
    });
    expect(status.items[1]).toMatchObject({
      issueId: "local:12",
      sessionId: "sess-12",
      state: "running",
    });
  });

  it("adopts existing project sessions instead of calling issue.start again", async () => {
    const harness = createHarness({
      pollItems: [{ number: 99, title: "Should not poll" }],
    });
    const { cwd, service } = harness;
    harness.sessions.set("sess-12", {
      id: "sess-12",
      cwd,
      status: "idle",
      metadata: { issueId: "local:12", issueTitle: "Existing twelve" },
    });
    harness.sessions.set("sess-15", {
      id: "sess-15",
      cwd,
      status: "idle",
      metadata: { issueId: "local:15", issueTitle: "Existing fifteen" },
    });

    const status = await service.start({
      cwd,
      ids: ["12", "15"],
      batchSize: 2,
    });
    await harness.flush();

    expect(
      harness.dispatch.mock.calls.filter(([command]) => command === "issue.start"),
    ).toHaveLength(0);
    expect(status.items).toEqual([
      expect.objectContaining({
        issueId: "local:12",
        title: "Existing twelve",
        sessionId: "sess-12",
        state: "running",
      }),
      expect.objectContaining({
        issueId: "local:15",
        title: "Existing fifteen",
        sessionId: "sess-15",
        state: "running",
      }),
    ]);
    expect(harness.unattendedSet).toHaveBeenCalledWith({
      scope: "sess-12",
      on: true,
    });
    expect(harness.unattendedSet).toHaveBeenCalledWith({
      scope: "sess-15",
      on: true,
    });
    expect(harness.updateSession).toHaveBeenCalledWith("sess-12", {
      metadata: { autopilot: { projectCwd: cwd, batch: 1, driverId: "unattended" } },
    });
    expect(harness.updateSession).toHaveBeenCalledWith("sess-15", {
      metadata: { autopilot: { projectCwd: cwd, batch: 1, driverId: "unattended" } },
    });
    expect(harness.listSessions).toHaveBeenCalledWith({
      includeArchived: false,
      rootsOnly: true,
    });
  });

  it("adopts only the root session when an issue also has a child agent session", async () => {
    const harness = createHarness();
    const { cwd, service } = harness;
    harness.sessions.set("sess-root", {
      id: "sess-root",
      cwd,
      status: "idle",
      metadata: { issueId: "local:12", issueTitle: "Root twelve" },
    });
    harness.sessions.set("sess-child", {
      id: "sess-child",
      cwd,
      status: "idle",
      parentSessionId: "sess-root",
      metadata: { issueId: "local:12", issueTitle: "Child twelve" },
    });

    const status = await service.start({ cwd, ids: ["12"], batchSize: 1 });
    await harness.flush();

    expect(
      harness.dispatch.mock.calls.filter(([command]) => command === "issue.start"),
    ).toHaveLength(0);
    expect(status.items[0]).toMatchObject({
      issueId: "local:12",
      title: "Root twelve",
      sessionId: "sess-root",
      state: "running",
    });
    expect(harness.updateSession).not.toHaveBeenCalledWith(
      "sess-child",
      expect.anything(),
    );
  });

  it("dispatches normally when an issue only has a child agent session", async () => {
    const harness = createHarness();
    const { cwd, service } = harness;
    harness.sessions.set("sess-child", {
      id: "sess-child",
      cwd,
      status: "idle",
      parentSessionId: "sess-parent",
      metadata: { issueId: "local:13", issueTitle: "Child thirteen" },
    });

    const status = await service.start({ cwd, ids: ["13"], batchSize: 1 });
    await harness.flush();

    expect(harness.dispatch).toHaveBeenCalledWith("issue.start", {
      ids: ["local:13"],
      cwd,
      worktree: true,
      deliveryTarget: "auto",
    });
    expect(status.items[0]).toMatchObject({
      issueId: "local:13",
      sessionId: "sess-13",
      state: "running",
    });
    expect(harness.updateSession).not.toHaveBeenCalledWith(
      "sess-child",
      expect.anything(),
    );
  });

  it("does not duplicate issue.start when one existing team session covers several ids", async () => {
    const harness = createHarness();
    const { cwd, service } = harness;
    harness.sessions.set("sess-team", {
      id: "sess-team",
      cwd,
      status: "idle",
      metadata: {
        issueIds: ["local:12", "local:15"],
        issueTitle: "Team batch",
      },
    });

    const status = await service.start({ cwd, ids: ["12", "15"], batchSize: 2 });
    await harness.flush();

    expect(
      harness.dispatch.mock.calls.filter(([command]) => command === "issue.start"),
    ).toHaveLength(0);
    expect(status.items).toHaveLength(1);
    expect(status.items[0]).toMatchObject({
      issueId: "local:12",
      sessionId: "sess-team",
      state: "running",
    });
  });
});

describe("AutopilotService issue board availability and ids", () => {
  it("refuses to start when the issue board plugin is unavailable without side effects", async () => {
    const cwd = makeProjectDir();
    const automation = makeAutomation("issue-start", { cwd });
    const store = createMemoryAutopilotStore();
    await store.saveItem({
      cwd,
      batch: 1,
      issueId: "local:1",
      title: "Existing",
      state: "running",
      retries: 0,
    });
    const harness = createHarness({
      cwd,
      automations: [automation],
      store,
      issueBoardAvailable: false,
    });

    await expect(
      harness.service.start({ cwd, batchSize: 1 }),
    ).rejects.toMatchObject({ code: "AUTOPILOT_UNAVAILABLE" });

    expect(harness.automationsSetEnabled).not.toHaveBeenCalled();
    expect(await store.listItems(cwd)).toHaveLength(1);
    const status = (await harness.service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(false);
    expect(
      harness.dispatch.mock.calls.filter(([command]) => command === "issue.start"),
    ).toHaveLength(0);
  });

  it("resolves bare ids through the single available issue provider", async () => {
    const harness = createHarness();
    const { cwd, service } = harness;

    const status = await service.start({ cwd, ids: ["21"], batchSize: 1 });
    await harness.flush();

    expect(status.items[0]).toMatchObject({
      issueId: "local:21",
      sessionId: "sess-21",
      state: "running",
    });
    expect(
      harness.dispatch.mock.calls
        .filter(([command]) => command === "issue.start")
        .map((call) => call[1]),
    ).toEqual([
      { ids: ["local:21"], cwd, worktree: true, deliveryTarget: "auto" },
    ]);
  });

  it("rejects bare ids when no issue source is available", async () => {
    const harness = createHarness({ isEnglish: true, issueProviders: [] });
    const { cwd, service } = harness;

    await expect(
      service.start({ cwd, ids: ["21"], batchSize: 1 }),
    ).rejects.toThrow(/No issue source is available/);
    expect(harness.automationsSetEnabled).not.toHaveBeenCalled();
  });

  it("rejects bare ids when several issue sources are available", async () => {
    const harness = createHarness({
      isEnglish: true,
      issueProviders: [
        { id: "github", label: "GitHub" },
        { id: "local", label: "Local" },
      ],
    });
    const { cwd, service } = harness;

    await expect(
      service.start({ cwd, ids: ["21"], batchSize: 1 }),
    ).rejects.toThrow(/Multiple issue sources/);
    expect(harness.automationsSetEnabled).not.toHaveBeenCalled();
  });

  it("hydrates legacy stored issue numbers as github issue ids", async () => {
    const cwd = makeProjectDir();
    const store = createMemoryAutopilotStore();
    await store.saveRun({
      cwd,
      enabled: true,
      mode: "batch",
      batchSize: 1,
      currentBatch: 1,
      pausedAutomationIds: [],
      consecutiveHighFailureBatches: 0,
      updatedAt: 1,
    });
    await store.saveItem({
      cwd,
      batch: 1,
      issueNumber: 12,
      title: "Legacy twelve",
      sessionId: "sess-legacy",
      state: "running",
      retries: 0,
    } as unknown as AutopilotItemRecord);
    const harness = createHarness({ cwd, store });
    harness.sessions.set("sess-legacy", {
      id: "sess-legacy",
      cwd,
      status: "idle",
      metadata: { issueNumbers: [12] },
    });

    await harness.service.hydrateFromStore();
    await harness.flush();

    const status = (await harness.service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(true);
    expect(status.items[0]).toMatchObject({
      issueId: "github:12",
      sessionId: "sess-legacy",
      state: "running",
    });
  });
});

describe("AutopilotService external start suggestions", () => {
  it("suggests autopilot after an external call starts two sessions, without enabling autopilot", async () => {
    const harness = createHarness();
    const { cwd, service } = harness;
    const before = (await service.status({ cwd })) as AutopilotStatus;
    const summary = summarizeExternalStartResult(
      "issue.start",
      { cwd, ids: ["local:12", "local:15"] },
      {
        ok: true,
        data: {
          mode: "per-issue",
          started: [
            { issueId: "local:12", sessionId: "sess-12" },
            { issueId: "local:15", sessionId: "sess-15" },
          ],
        },
      },
    );
    expect(summary).toBeDefined();
    if (!summary) throw new Error("expected summary");

    const suggestion = await service.suggestForExternalStart(summary);
    if (!suggestion) throw new Error("expected suggestion");

    expect(suggestion.command).toBe(
      `mira autopilot start --cwd ${cwd} --ids local:12,local:15`,
    );
    expect(suggestion.message).toContain("Ask the user");
    expect(suggestion.message).toContain("high-risk operations still require the user");
    expect(suggestion.message).toContain(suggestion.command);
    expect(suggestion.message).not.toMatch(/[\u4e00-\u9fff]/);

    const after = (await service.status({ cwd })) as AutopilotStatus;
    expect(after).toEqual(before);
    expect(after.enabled).toBe(false);
  });

  it("stays quiet on the first single-issue external start, then hints on the second within 30 minutes", async () => {
    let clock = 1_000_000;
    const harness = createHarness({ now: () => clock });
    const { cwd, service } = harness;

    const first = await service.suggestForExternalStart({
      cwd,
      sessionCount: 1,
      issueIds: ["local:3"],
    });
    expect(first).toBeUndefined();

    clock += 10 * 60 * 1000;
    const second = await service.suggestForExternalStart({
      cwd,
      sessionCount: 1,
      issueIds: ["local:5"],
    });
    expect(second?.command).toBe(
      `mira autopilot start --cwd ${cwd} --ids local:3,local:5`,
    );
    expect(second?.message).toContain("Ask the user");
  });

  it("forgets external starts older than 30 minutes", async () => {
    let clock = 2_000_000;
    const harness = createHarness({ now: () => clock });
    const { cwd, service } = harness;

    expect(
      await service.suggestForExternalStart({
        cwd,
        sessionCount: 1,
        issueIds: ["local:3"],
      }),
    ).toBeUndefined();

    clock += 31 * 60 * 1000;
    expect(
      await service.suggestForExternalStart({
        cwd,
        sessionCount: 1,
        issueIds: ["local:5"],
      }),
    ).toBeUndefined();
  });

  it("re-selects a path_overlap skip after the in-flight session merges without duplicate rows", async () => {
    let overlapOnce = true;
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
      startResult: (number) => {
        if (number === 2 && overlapOnce) {
          overlapOnce = false;
          return { ok: false, skipped: true, skipReason: "path_overlap" };
        }
        return undefined;
      },
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2, mode: "batch" });
    await harness.flush();

    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items.map((item) => [item.issueId, item.state, item.skipReason])).toEqual([
      ["local:1", "running", undefined],
      ["local:2", "skipped", "path_overlap"],
    ]);
    expect(status.waitingForSession).toBeUndefined();

    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        state: "delivered",
        pr: { number: 10, state: "merged" },
      },
    });
    await harness.flush();

    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.batch).toBe(2);
    expect(status.items).toHaveLength(1);
    expect(status.items[0]).toMatchObject({ issueId: "local:2", state: "running" });
    const issueStartCalls = harness.dispatch.mock.calls.filter(
      ([command, args]) =>
        command === "issue.start" &&
        Array.isArray((args as { ids?: unknown }).ids) &&
        (args as { ids: string[] }).ids.includes("local:2"),
    );
    expect(issueStartCalls).toHaveLength(2);

    const batches = await service.batches({ cwd });
    const local2Rows = batches.flatMap((batch) =>
      batch.items.filter((item) => item.issueId === "local:2"),
    );
    expect(local2Rows).toHaveLength(1);
    expect(local2Rows[0]?.state).toBe("running");
  });

  it("does not re-select permanently skipped items in later batches", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
        { number: 3, title: "Issue three" },
      ],
      startResult: (number) =>
        number === 2 ? { ok: false, skipped: true, skipReason: "issue_done" } : undefined,
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2, mode: "batch" });
    await harness.flush();

    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        state: "delivered",
        pr: { number: 10, state: "merged" },
      },
    });
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.batch).toBe(2);
    expect(status.items).toHaveLength(1);
    expect(status.items[0]).toMatchObject({ issueId: "local:3", state: "running" });
    const issueStartCalls = harness.dispatch.mock.calls.filter(
      ([command]) => command === "issue.start",
    );
    const local2Starts = issueStartCalls.filter(([, args]) =>
      ((args as { ids?: string[] }).ids ?? []).includes("local:2"),
    );
    expect(local2Starts).toHaveLength(1);
  });

  it("waits for a project session to settle when all items were temporarily skipped", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
      startResult: () => ({ ok: false, skipped: true, skipReason: "path_overlap" }),
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 1 });
    await harness.flush();
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(true);
    expect(status.stoppedReason).toBeUndefined();
    expect(status.waitingForSession).toBe(true);
    expect(status.items[0]).toMatchObject({
      issueId: "local:1",
      state: "skipped",
      skipReason: "path_overlap",
    });
    const issueStartCalls = harness.dispatch.mock.calls.filter(
      ([command]) => command === "issue.start",
    );
    expect(issueStartCalls).toHaveLength(1);

    harness.kernel.events.emit(SESSION_UPDATED_TOPIC, {
      id: "sess-other",
      cwd,
      status: "idle",
      metadata: {},
    });
    await harness.flush();
    const afterEvent = harness.dispatch.mock.calls.filter(
      ([command]) => command === "issue.start",
    );
    expect(afterEvent).toHaveLength(2);
  });

  it("resumes waiting only once when a settled session emits both update and delivery events", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
      startResult: () => ({ ok: false, skipped: true, skipReason: "path_overlap" }),
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 1 });
    await harness.flush();
    await harness.flush();
    expect(((await service.status({ cwd })) as AutopilotStatus).waitingForSession).toBe(true);

    const summary = { id: "sess-settled", cwd, status: "idle", metadata: {} };
    harness.sessions.set("sess-settled", summary);
    harness.kernel.events.emit(SESSION_UPDATED_TOPIC, summary);
    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-settled",
      delivery: {
        sessionId: "sess-settled",
        state: "delivered",
        pr: { number: 10, state: "merged" },
      },
    });
    await harness.flush();
    await harness.flush();

    expect(
      harness.dispatch.mock.calls.filter(([command]) => command === "issue.start"),
    ).toHaveLength(2);
  });

  it("restores the waiting state after restart and resumes on session end", async () => {
    const store = createMemoryAutopilotStore();
    const harness1 = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
      startResult: () => ({ ok: false, skipped: true, skipReason: "path_overlap" }),
      store,
    });
    const { cwd } = harness1;

    await harness1.service.start({ cwd, batchSize: 1 });
    await harness1.flush();
    expect((await store.getRun(cwd))?.waitingForSession).toBe(true);
    harness1.service.dispose();

    const harness2 = createHarness({
      cwd,
      pollItems: [{ number: 1, title: "Issue one" }],
      store,
    });
    await harness2.service.hydrateFromStore();
    await harness2.flush();

    let status = (await harness2.service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(true);
    expect(status.waitingForSession).toBe(true);
    expect(status.stoppedReason).toBeUndefined();
    expect(
      harness2.dispatch.mock.calls.filter(([command]) => command === "issue.start"),
    ).toHaveLength(0);

    harness2.kernel.events.emit(SESSION_UPDATED_TOPIC, {
      id: "sess-ended",
      cwd,
      status: "idle",
      archived: true,
      metadata: {},
    });
    await harness2.flush();

    status = (await harness2.service.status({ cwd })) as AutopilotStatus;
    expect(status.waitingForSession).toBeUndefined();
    expect(status.items[0]).toMatchObject({ issueId: "local:1", state: "running" });
    expect(
      harness2.dispatch.mock.calls.filter(([command]) => command === "issue.start"),
    ).toHaveLength(1);
  });

  it("never hints while the project is already managed", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
    });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 1 });
    await harness.flush();

    const suggestion = await service.suggestForExternalStart({
      cwd,
      sessionCount: 2,
      issueIds: ["local:1", "local:2"],
    });
    expect(suggestion).toBeUndefined();
  });

  it("disables per-session unattended for running sessions when autopilot stops", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
    });
    const { cwd, service } = harness;
    await service.start({ cwd, batchSize: 2 });
    await harness.flush();

    harness.unattendedSet.mockClear();
    const stopped = await service.stop({ cwd });
    expect(stopped.enabled).toBe(false);
    expect(stopped.stoppedReason).toBe("user");
    expect(harness.unattendedSet).toHaveBeenCalledWith({
      scope: "sess-1",
      on: false,
    });
    expect(harness.unattendedSet).toHaveBeenCalledWith({
      scope: "sess-2",
      on: false,
    });
    // Never touches global unattended scope
    expect(harness.unattendedSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ scope: "all" }),
    );
  });

  it("discovers pluggable autopilot.driver contributions and delegates lifecycle hooks", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    const hooks: string[] = [];
    const customEvents: string[] = [];
    const customDriver: AutopilotDriverContribution = {
      id: "acme-pilot",
      label: "Acme Pilot",
      description: "Custom plugin autopilot driver",
      onAttach: (ctx) => {
        hooks.push(`attach:${ctx.driverLabel}`);
      },
      onSessionAttached: (ctx) => {
        hooks.push(`session:${ctx.sessionId}`);
      },
      onEvent: (event) => {
        customEvents.push(event.kind);
      },
      onDetach: (ctx) => {
        hooks.push(`detach:${ctx.reason}`);
      },
    };
    kernel.contributions.add(AUTOPILOT_DRIVER_POINT, customDriver, "acme-plugin");

    const drivers = service.listDrivers();
    expect(drivers.map((d) => d.id)).toEqual([
      "external",
      "secretary",
      "unattended",
      "human",
      "acme-pilot",
    ]);
    expect(drivers.find((d) => d.id === "acme-pilot")?.builtin).toBe(false);

    const status = await service.start({
      cwd,
      batchSize: 1,
      driver: "acme-pilot",
      driverLabel: "Acme CI Pilot",
    });
    await harness.flush();

    expect(status.driver).toEqual({ id: "acme-pilot", label: "Acme CI Pilot" });
    expect(harness.unattendedSet).not.toHaveBeenCalled();
    expect(hooks).toContain("attach:Acme CI Pilot");
    expect(hooks).toContain("session:sess-1");
    expect(customEvents).toContain("batch_started");

    await service.stop({ cwd });
    await harness.flush();
    expect(hooks).toContain("detach:user");
    expect(customEvents).toContain("autopilot_stopped");
  });

  it("external driver streams cursor events, wakes nextEvent waiters and detects user takeover", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "External issue 1" },
        { number: 2, title: "External issue 2" },
      ],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    const status = await service.start({
      cwd,
      batchSize: 2,
      driver: "external",
      driverLabel: "Antigravity",
    });
    await harness.flush();

    expect(status.driver).toEqual({ id: "external", label: "Antigravity" });
    // External driver must never enable internal unattended
    expect(harness.unattendedSet).not.toHaveBeenCalled();
    expect(harness.updateSession).toHaveBeenCalledWith("sess-1", {
      metadata: {
        autopilot: {
          projectCwd: cwd,
          batch: 1,
          driverId: "external",
          driverLabel: "Antigravity",
        },
      },
    });

    // Catch-up: batch_started should be recorded with seq >= 1
    const initial = await service.events({ cwd, after: 0 });
    expect(initial.events.some((ev) => ev.kind === "batch_started")).toBe(true);
    const cursorAfterStart = initial.cursor;

    // Emit ask_pending and verify catch-up returns it immediately for nextEvent(actionableOnly)
    kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      sessionId: "sess-1",
      requestId: "ask-1",
      questions: [{ id: "q1", question: "Proceed with schema change?" }],
    });
    await harness.flush();

    const askRes = await service.nextEvent({
      cwd,
      after: cursorAfterStart,
      actionableOnly: true,
      timeoutMs: 1000,
    });
    expect(askRes.timedOut).toBe(false);
    expect(askRes.events).toHaveLength(1);
    expect(askRes.events[0]?.kind).toBe("ask_pending");
    expect(askRes.events[0]?.actionable).toBe(true);
    expect(askRes.events[0]?.sessionId).toBe("sess-1");
    expect(askRes.events[0]?.payload).toMatchObject({ requestId: "ask-1" });

    // Live waiter: start nextEvent before emitting approval_requested (with userOnly: true)
    const waiter = service.nextEvent({
      cwd,
      after: askRes.cursor,
      actionableOnly: true,
      timeoutMs: 2000,
    });
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: {
        type: "approval_requested",
        requestId: "appr-1",
        action: "prod_db_write",
        detail: {
          summary: "Write production row",
          userOnly: true,
        },
      },
    });
    const approvalRes = await waiter;
    expect(approvalRes.timedOut).toBe(false);
    expect(approvalRes.events).toHaveLength(1);
    expect(approvalRes.events[0]?.kind).toBe("approval_pending");
    expect(approvalRes.events[0]?.payload).toMatchObject({
      requestId: "appr-1",
      userOnly: true,
    });

    // User directly sending a prompt on an external-driven session is an interjection (keeps managed)
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: "sess-1",
      source: "user",
      text: "just a quick hint",
    });
    await harness.flush();
    const afterInterjection = (await service.status({ cwd })) as AutopilotStatus;
    expect(afterInterjection.items.find((i) => i.sessionId === "sess-1")?.state).toBe("running");
    expect(afterInterjection.items.find((i) => i.sessionId === "sess-2")?.state).toBe("running");

    // Explicit takeover command marks it taken_over
    const afterTakeover = await service.takeoverSession({ sessionId: "sess-1" });
    expect(afterTakeover.items.find((i) => i.sessionId === "sess-1")?.state).toBe("taken_over");
    expect(afterTakeover.items.find((i) => i.sessionId === "sess-2")?.state).toBe("running");
  });

  it("secretary driver wakes secretary on actionable events without enabling unattended", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Secretary issue" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    const notifySecretary = vi.fn();
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
      notifySecretary,
    });

    await service.start({ cwd, batchSize: 1, driver: "secretary" });
    await harness.flush();
    expect(harness.unattendedSet).not.toHaveBeenCalled();

    kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      sessionId: "sess-1",
      requestId: "ask-sec-1",
      questions: [{ id: "q1", question: "Need decision" }],
    });
    await harness.flush();

    expect(notifySecretary).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "ask_pending", sessionId: "sess-1" }),
    );
  });

  it("hides the secretary autopilot driver when disabled and warns visibly instead of silently dropping events", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Disabled secretary issue" }],
    });
    const { cwd, kernel, service } = harness;
    const notifySecretary = vi.fn();
    const unsubDrivers = registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
      notifySecretary,
    });

    try {
      // Disabled: secretary driver is not listed and cannot be selected.
      expect(service.listDrivers().map((d) => d.id)).not.toContain("secretary");
      await expect(
        service.start({ cwd, batchSize: 1, driver: "secretary" }),
      ).rejects.toMatchObject({ code: "AUTOPILOT_UNKNOWN_DRIVER" });

      // Enable at runtime: driver appears and can be started.
      const removeSecretary = kernel.contributions.add(
        SECRETARY_CONTRIBUTION_POINT,
        { id: "secretary" },
        "test-secretary",
      );
      expect(service.listDrivers().map((d) => d.id)).toContain("secretary");
      await service.start({ cwd, batchSize: 1, driver: "secretary" });
      await harness.flush();

      // Disable while run is active: driver vanishes; actionable event logs warning & notifies visibly.
      removeSecretary();
      expect(service.listDrivers().map((d) => d.id)).not.toContain("secretary");
      kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
        sessionId: "sess-1",
        requestId: "ask-disabled-1",
        questions: [{ id: "q1", question: "Need decision" }],
      });
      await harness.flush();

      expect(notifySecretary).not.toHaveBeenCalled();
      expect(harness.unattendedSet).not.toHaveBeenCalled();
      expect(harness.recordActivityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          tone: "warning",
          details: expect.objectContaining({
            driverId: "secretary",
            reason: "driver_unavailable",
            eventKind: "ask_pending",
          }),
        }),
      );
      expect(harness.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({
            driverId: "secretary",
            reason: "driver_unavailable",
          }),
        }),
      );
    } finally {
      unsubDrivers();
    }
  });

  it("rejects unknown autopilot driver id with AUTOPILOT_UNKNOWN_DRIVER", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
    });
    registerBuiltinAutopilotDrivers(harness.kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await expect(
      harness.service.start({ cwd: harness.cwd, driver: "non-existent" }),
    ).rejects.toMatchObject({ code: "AUTOPILOT_UNKNOWN_DRIVER" });
  });

  it("ignores programmatic, inbox and system prompts for takeover while tagging real user takeover reason", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, batchSize: 2, driver: "external", driverLabel: "Antigravity" });
    await harness.flush();

    // Programmatic launch prompt, subagent inbox delivery, system notice, and unattended.changed must NOT trigger takeover
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: "sess-1",
      programmatic: true,
    });
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: "sess-1",
      source: "inbox",
    });
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: "sess-1",
      source: "system",
    });
    kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
      scope: "sess-1",
      on: false,
    });
    await harness.flush();

    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.state).toBe("running");

    // External driver prompting via promptSession sends programmatic: true and preserves binding
    const promptRes = await service.promptSession({
      sessionId: "sess-1",
      text: "Proceed with option B",
      wait: true,
    });
    expect(promptRes).toMatchObject({ ok: true, sessionId: "sess-1", issueId: "local:1" });
    expect(harness.prompt).toHaveBeenCalledWith(
      "sess-1",
      { text: "Proceed with option B" },
      { programmatic: true },
    );

    // Real interactive human prompt records user_interjected without text and keeps session managed
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: "sess-1",
      source: "user",
      text: "private user hint",
    });
    await harness.flush();

    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.state).toBe("running");
    const interjected = await service.events({ cwd, after: 0, kinds: ["user_interjected"] });
    expect(interjected.events).toHaveLength(1);
    expect(interjected.events[0]?.actionable).toBe(false);
    expect(interjected.events[0]?.payload).toBeUndefined();

    // Explicit takeover triggers item_taken_over with reason: "user_command"
    status = await service.takeoverSession({ sessionId: "sess-1" });
    expect(status.items[0]?.state).toBe("taken_over");
    const evs = await service.events({ cwd, after: 0, kinds: ["item_taken_over"] });
    expect(evs.events).toHaveLength(1);
    expect(evs.events[0]?.payload).toEqual({ reason: "user_command" });

    // Prompting an unmanaged session fails with AUTOPILOT_SESSION_NOT_MANAGED
    await expect(
      service.promptSession({ sessionId: "sess-1", text: "too late" }),
    ).rejects.toMatchObject({ code: "AUTOPILOT_SESSION_NOT_MANAGED" });

    service.dispose();
  });

  it("supports async start, milestone event filtering, live session snapshots and dry-run plan", async () => {
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const harness = createHarness({
      pollItems: [
        { number: 10, title: "Async issue 10" },
        { number: 11, title: "Async issue 11" },
      ],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    // Dry-run plan previews candidates without mutating autopilot state
    const plan = await service.plan({ cwd, batchSize: 2 });
    expect(plan).toEqual({
      cwd,
      available: 2,
      batchSize: 2,
      activeRun: false,
      candidates: [
        { issueId: "local:10", title: "Async issue 10" },
        { issueId: "local:11", title: "Async issue 11" },
      ],
      excluded: [],
    });
    expect(((await service.status({ cwd })) as AutopilotStatus).enabled).toBe(false);

    // Slow dispatch to verify async start returns immediately with dispatching: true
    const origDispatch = harness.dispatch.getMockImplementation();
    harness.dispatch.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "issue.start") await gate;
      return origDispatch ? origDispatch(command, args) : {};
    });

    const initial = await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      async: true,
    });
    expect(initial.enabled).toBe(true);
    expect(initial.dispatching).toBe(true);
    expect(initial.cursor).toBe(0);

    // Wait on actionableOnly + includeMilestones so batch_started wakes us immediately
    const waiter = service.nextEvent({
      cwd,
      after: initial.cursor,
      actionableOnly: true,
      includeMilestones: true,
      timeoutMs: 2000,
    });

    releaseStart();
    const batchStartedRes = await waiter;
    expect(batchStartedRes.timedOut).toBe(false);
    expect(batchStartedRes.events[0]?.kind).toBe("batch_started");
    expect(batchStartedRes.events[0]?.payload).toMatchObject({
      count: 1,
      items: [expect.objectContaining({ issueId: "local:10", sessionId: "sess-10" })],
    });

    // Live session snapshot is embedded in status.items
    harness.sessions.set("sess-10", {
      ...harness.sessions.get("sess-10"),
      status: "idle",
      activity: { state: "waiting_agents", detail: "2", since: 1000, lastEventAt: 2000 },
      outcome: { state: "background", summary: "Running 2 agents" },
    });
    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.dispatching).toBeUndefined();
    expect(status.items[0]?.session).toMatchObject({
      status: "idle",
      activityState: "waiting_agents",
      activityDetail: "2",
      outcomeState: "background",
      outcomeSummary: "Running 2 agents",
      lastEventAt: 2000,
    });

    service.dispose();
  });

  it("emits batch_approval_pending under confirmBatches and advances only after advanceBatch", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Batch 1 issue" },
        { number: 2, title: "Batch 2 default" },
        { number: 3, title: "Batch 2 curated" },
      ],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();
    const afterStart = (await service.status({ cwd })) as AutopilotStatus;
    expect(afterStart.confirmBatches).toBe(true);
    expect(afterStart.items.map((i) => i.issueId)).toEqual(["local:1"]);

    // Merge Batch 1 item -> should pause with batch_approval_pending instead of auto-starting Batch 2
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        state: "delivered",
        pr: { url: "https://github.com/acme/demo/pull/1", number: 1, state: "merged" },
      },
    });
    await harness.flush();

    const paused = (await service.status({ cwd })) as AutopilotStatus;
    expect(paused.batch).toBe(1);
    expect(paused.awaitingBatchApproval).toEqual({
      nextBatch: 2,
      candidates: [{ issueId: "local:2", title: "Batch 2 default" }],
    });
    const approvalEvents = await service.events({
      cwd,
      after: 0,
      actionableOnly: true,
    });
    expect(approvalEvents.events.map((e) => e.kind)).toContain("batch_approval_pending");

    // External driver overrides Batch 2 selection via advanceBatch({ ids: ["local:3"] })
    const advanced = await service.advanceBatch({
      cwd,
      ids: ["local:3"],
    });
    expect(advanced.batch).toBe(2);
    expect(advanced.awaitingBatchApproval).toBeUndefined();
    expect(advanced.items.map((i) => i.issueId)).toEqual(["local:3"]);

    service.dispose();
  });

  it("emits session_stalled for idle non-unattended sessions without active subagents", async () => {
    let clock = 10_000;
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Stall candidate" },
        { number: 2, title: "Background agents candidate" },
      ],
      now: () => clock,
      stallThresholdMs: 5_000,
      stallCheckIntervalMs: 60_000,
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, batchSize: 2, driver: "external" });
    await harness.flush();

    // sess-1 is truly idle; sess-2 is idle but waiting on background agents
    const idleSummary = {
      ...harness.sessions.get("sess-1"),
      id: "sess-1",
      status: "idle",
      activity: { state: "idle", since: 10_000, lastEventAt: 10_000 },
    };
    const waitingAgentsSummary = {
      ...harness.sessions.get("sess-2"),
      id: "sess-2",
      status: "idle",
      activity: { state: "waiting_agents", detail: "1", since: 10_000, lastEventAt: 10_000 },
    };
    harness.sessions.set("sess-1", idleSummary);
    harness.sessions.set("sess-2", waitingAgentsSummary);
    kernel.events.emit(SESSION_UPDATED_TOPIC, idleSummary);
    kernel.events.emit(SESSION_UPDATED_TOPIC, waitingAgentsSummary);

    clock = 16_000;
    service.checkStalledSessions();
    await harness.flush();

    const stalled = await service.events({ cwd, after: 0, kinds: ["session_stalled"] });
    expect(stalled.events).toHaveLength(1);
    expect(stalled.events[0]?.sessionId).toBe("sess-1");
    expect(stalled.events[0]?.actionable).toBe(true);
    expect(stalled.events[0]?.payload).toMatchObject({ idleMs: 6000 });

    // Second check without activity does not duplicate the stall alert
    clock = 25_000;
    service.checkStalledSessions();
    await harness.flush();
    expect(
      (await service.events({ cwd, after: 0, kinds: ["session_stalled"] })).events,
    ).toHaveLength(1);

    service.dispose();
  });

  it("reports who stopped a session and does not suggest a blind resume", async () => {
    let clock = 10_000;
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Stopped by the driver" }],
      now: () => clock,
      stallThresholdMs: 5_000,
      stallCheckIntervalMs: 60_000,
    });
    const { cwd, kernel, service } = harness;
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });
    await service.start({ cwd, batchSize: 1, driver: "external" });
    await harness.flush();

    const interruptedBy = { kind: "external", label: "Antigravity", reason: "Wrong model" } as const;
    const stopped = {
      ...harness.sessions.get("sess-1"),
      id: "sess-1",
      status: "idle",
      interrupted: true,
      interruptReason: "user",
      interruptedBy,
      activity: { state: "interrupted", detail: "user", since: 10_000, lastEventAt: 10_000 },
    };
    harness.sessions.set("sess-1", stopped);
    kernel.events.emit(SESSION_UPDATED_TOPIC, stopped);
    clock = 16_000;
    service.checkStalledSessions();
    await harness.flush();

    const { events } = await service.events({ cwd, after: 0, kinds: ["session_stalled"] });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      interruptedBy,
      hint: expect.stringContaining("stopped on purpose"),
    });
    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.currentActivity).toContain("Wrong model");
    service.dispose();
  });

  it("excludes non-temporary skip reasons like branch_or_pr_exists from subsequent plans and batches", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Existing branch" },
        { number: 2, title: "Ready A" },
        { number: 3, title: "Ready B" },
      ],
      startResult: (num) => {
        if (num === 1) return { ok: false, skipped: true, skipReason: "branch_or_pr_exists" };
        return undefined;
      },
    });
    const { cwd, service } = harness;

    const st = await service.start({ cwd, batchSize: 2, mode: "batch" });
    expect(st.items.map((i) => [i.issueId, i.state, i.skipReason])).toEqual([
      ["local:1", "skipped", "branch_or_pr_exists"],
      ["local:2", "running", undefined],
    ]);

    // Non-temporary skip (`branch_or_pr_exists`) must not be re-selected in subsequent plans
    const nextPlan = await service.plan({ cwd, batchSize: 4 });
    expect(nextPlan.candidates.map((c) => c.issueId)).toEqual(["local:3"]);

    service.dispose();
  });

  it("persists pendingBatchApproval across hydrateFromStore without duplicating batch_completed or tripping failure_rate", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Batch 1 failing" },
        { number: 2, title: "Batch 2 candidate" },
      ],
    });
    harness.prompt.mockRejectedValue(new Error("retry failed"));
    const { cwd, kernel, service } = harness;
    const autopilotStore = kernel.services.get<Store>("store").autopilot!;
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    // Fail Batch 1 item (failure rate > 50%, streak = 1) -> enters pendingBatchApproval
    harness.sessions.set("sess-1", {
      ...harness.sessions.get("sess-1"),
      id: "sess-1",
      status: "error",
      lastError: "boom",
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, harness.sessions.get("sess-1"));
    await harness.flush();
    await harness.flush();

    const beforeRestart = (await service.status({ cwd })) as AutopilotStatus;
    expect(beforeRestart.enabled).toBe(true);
    expect(beforeRestart.awaitingBatchApproval).toEqual({
      nextBatch: 2,
      candidates: [{ issueId: "local:2", title: "Batch 2 candidate" }],
    });
    const eventsBefore = await service.events({ cwd, after: 0 });
    const completedCountBefore = eventsBefore.events.filter(
      (e) => e.kind === "batch_completed",
    ).length;
    const approvalCountBefore = eventsBefore.events.filter(
      (e) => e.kind === "batch_approval_pending",
    ).length;
    expect(completedCountBefore).toBe(1);
    expect(approvalCountBefore).toBe(1);

    service.dispose();

    // Simulate Core restart hydrating from the same store
    const restarted = new AutopilotService(kernel, {
      getLanguage: () => "zh-CN",
      sessions: {
        getSession: harness.getSession,
        updateSession: harness.updateSession,
        archiveSession: harness.archiveSession,
        prompt: harness.prompt,
        listSessions: harness.listSessions,
      } as unknown as SessionService,
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
      automations: {
        list: harness.automationsList,
        setEnabled: harness.automationsSetEnabled,
      } as unknown as AutomationService,
      notifications: { notify: harness.notify } as unknown as NotificationService,
      dispatchCommand: harness.dispatch as unknown as (
        command: string,
        args: Record<string, unknown>,
      ) => Promise<unknown>,
      hasCommand: () => true,
    });
    await restarted.hydrateFromStore();
    await harness.flush();

    const afterRestart = (await restarted.status({ cwd })) as AutopilotStatus;
    expect(afterRestart.enabled).toBe(true);
    expect(afterRestart.stoppedReason).toBeUndefined();
    expect(afterRestart.awaitingBatchApproval).toEqual({
      nextBatch: 2,
      candidates: [{ issueId: "local:2", title: "Batch 2 candidate" }],
    });
    const persistedRun = await autopilotStore.getRun(cwd);
    expect(persistedRun?.consecutiveHighFailureBatches).toBe(1);
    expect(persistedRun?.pendingBatchApproval).toEqual({
      nextBatch: 2,
      candidates: [{ issueId: "local:2", title: "Batch 2 candidate" }],
    });

    const eventsAfter = await restarted.events({ cwd, after: 0 });
    expect(eventsAfter.events.filter((e) => e.kind === "batch_completed")).toHaveLength(1);
    expect(
      eventsAfter.events.filter((e) => e.kind === "batch_approval_pending"),
    ).toHaveLength(1);

    // Approving after restart clears persisted pendingBatchApproval and starts Batch 2
    const advanced = await restarted.advanceBatch({ cwd });
    expect(advanced.batch).toBe(2);
    expect(advanced.awaitingBatchApproval).toBeUndefined();
    expect((await autopilotStore.getRun(cwd))?.pendingBatchApproval).toBeUndefined();

    restarted.dispose();
  });

  it("does not auto-inject retry prompt or emit stall alerts when external-driven session reports blocked outcome", async () => {
    let clock = 10_000;
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Needs external decision" }],
      now: () => clock,
      stallThresholdMs: 5_000,
      stallCheckIntervalMs: 60_000,
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, batchSize: 1, driver: "external" });
    await harness.flush();

    const blockedSummary = {
      ...harness.sessions.get("sess-1"),
      id: "sess-1",
      status: "idle",
      outcome: { state: "blocked", summary: "Need API credential choice" },
      activity: { state: "idle", since: 10_000, lastEventAt: 10_000 },
    };
    harness.sessions.set("sess-1", blockedSummary);
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-1",
      outcome: { state: "blocked", summary: "Need API credential choice" },
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, blockedSummary);
    await harness.flush();

    // Must emit session_blocked, NOT auto-inject AUTOPILOT_RETRY_PROMPT
    expect(harness.prompt).not.toHaveBeenCalled();
    const blockedEvents = await service.events({ cwd, after: 0, kinds: ["session_blocked"] });
    expect(blockedEvents.events).toHaveLength(1);
    expect(blockedEvents.events[0]?.actionable).toBe(true);

    // Waiting for driver decision should not also spam session_stalled
    clock = 20_000;
    service.checkStalledSessions();
    await harness.flush();
    const stalled = await service.events({ cwd, after: 0, kinds: ["session_stalled"] });
    expect(stalled.events).toHaveLength(0);

    service.dispose();
  });

  it("nextEvent timeout cursor does not skip events recorded right after timeout settlement", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Race check" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    const started = await service.start({ cwd, batchSize: 1, driver: "external" });
    await harness.flush();

    // Intercept status() during nextEvent's post-timeout read to simulate a concurrent
    // actionable event landing between timer expiry and status snapshot.
    const originalStatus = service.status.bind(service);
    let injected = false;
    let statusCalls = 0;
    vi.spyOn(service, "status").mockImplementation(async (input) => {
      statusCalls += 1;
      // Calls 1-2: initial queryBacklog + currentStatus; Call 3: recheck queryBacklog;
      // Call 4: post-timeout latestStatus snapshot after timer expiry.
      if (statusCalls === 4 && !injected) {
        injected = true;
        kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
          sessionId: "sess-1",
          requestId: "ask-race-1",
          questions: [{ id: "q1", prompt: "Choose option?" }],
        });
        await harness.flush();
      }
      return originalStatus(input);
    });

    const timedOut = await service.nextEvent({
      cwd,
      after: started.cursor,
      actionableOnly: true,
      timeoutMs: 60,
    });
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.events).toHaveLength(0);
    // Timeout cursor must stay at or below the pre-race seq so the concurrent ask is never skipped
    expect(timedOut.cursor).toBe(started.cursor);

    vi.restoreAllMocks();
    const catchup = await service.nextEvent({
      cwd,
      after: timedOut.cursor,
      actionableOnly: true,
      timeoutMs: 500,
    });
    expect(catchup.timedOut).toBe(false);
    expect(catchup.events.map((e) => e.kind)).toContain("ask_pending");

    service.dispose();
  });

  it("embeds full PendingAskView payload with riskLevel/userOnly and listens to real approval.request events", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Risky ops issue" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, batchSize: 1, driver: "external" });
    await harness.flush();

    // Real PendingAskView emitted by AskManager
    kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      askId: "ask_prod_1",
      sessionId: "sess-1",
      title: "生产网关变更确认",
      description: "请确认是否修改生产 Traefik 路由",
      fields: [
        {
          name: "action",
          label: "操作",
          type: "single",
          options: [
            { value: "proceed", label: "继续" },
            { value: "abort", label: "取消" },
          ],
        },
      ],
      riskLevel: "high",
      userOnly: true,
      createdAt: 123456,
    });

    // Real runtime approval.request event with hardGate/userOnly metadata
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: {
        type: "approval.request",
        id: "appr_k8s_1",
        action: "bash",
        detail: {
          toolName: "bash",
          input: { command: "kubectl delete pod api-0 -n demo-prod" },
          userOnly: true,
          hardGate: true,
          hardGateCategory: "k8s-destructive",
          hardGateReason: "禁止直接执行高危 Kubernetes 操作（kubectl delete）",
        },
      },
    });
    await harness.flush();

    const feed = await service.events({ cwd, after: 0, actionableOnly: true });
    const askEvent = feed.events.find((e) => e.kind === "ask_pending");
    expect(askEvent?.payload).toMatchObject({
      askId: "ask_prod_1",
      requestId: "ask_prod_1",
      title: "生产网关变更确认",
      description: "请确认是否修改生产 Traefik 路由",
      riskLevel: "high",
      userOnly: true,
      fields: [
        expect.objectContaining({ name: "action", label: "操作", type: "single" }),
      ],
    });

    const approvalEvent = feed.events.find((e) => e.kind === "approval_pending");
    expect(approvalEvent?.payload).toMatchObject({
      requestId: "appr_k8s_1",
      action: "bash",
      userOnly: true,
      hardGateCategory: "k8s-destructive",
      hardGateReason: "禁止直接执行高危 Kubernetes 操作（kubectl delete）",
    });

    service.dispose();
  });
});

describe("AutopilotService external driver lifecycle closure & restart wakeup", () => {
  it("settles archived and disposed running sessions as completed and emits batch_completed", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Archived without PR" },
        { number: 2, title: "Disposed without PR" },
      ],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 2,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();
    const afterStart = (await service.status({ cwd })) as AutopilotStatus;
    const cursorBefore = afterStart.cursor;

    const waiting = service.nextEvent({
      cwd,
      after: cursorBefore,
      actionableOnly: true,
      includeMilestones: true,
      timeoutMs: 2_000,
    });

    // Session 1 manually archived by driver
    const s1 = { ...harness.sessions.get("sess-1"), archived: true };
    harness.sessions.set("sess-1", s1);
    kernel.events.emit(SESSION_UPDATED_TOPIC, s1);
    await harness.flush();

    // Still 1 running, so batch_completed has not fired yet
    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items.find((i) => i.issueId === "local:1")?.state).toBe("completed");
    expect(status.items.find((i) => i.issueId === "local:2")?.state).toBe("running");
    expect(harness.dispatch).toHaveBeenCalledWith("issue.release", {
      id: "local:1",
      cwd,
      session: "sess-1",
    });

    // Session 2 disposed
    const s2 = { ...harness.sessions.get("sess-2"), status: "disposed" };
    harness.sessions.set("sess-2", s2);
    kernel.events.emit(SESSION_UPDATED_TOPIC, s2);
    await harness.flush();

    const woke = await waiting;
    expect(woke.timedOut).toBe(false);
    expect(woke.events.some((e) => e.kind === "batch_completed")).toBe(true);
    const batchEv = woke.events.find((e) => e.kind === "batch_completed");
    expect(batchEv?.payload).toMatchObject({
      counts: expect.objectContaining({ completed: 2, merged: 0 }),
    });

    const allEvents = await service.events({ cwd, after: cursorBefore });
    expect(allEvents.events.filter((e) => e.kind === "item_completed")).toHaveLength(2);
    expect(harness.dispatch).toHaveBeenCalledWith("issue.release", {
      id: "local:2",
      cwd,
      session: "sess-2",
    });

    service.dispose();
  });

  it("auto-settles idle outcome=done + delivery=none sessions once the linked issue is closed", async () => {
    const harness = createHarness({
      pollItems: [{ number: 2826, title: "No-code verification issue" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    const origDispatch = harness.dispatch.getMockImplementation();
    harness.dispatch.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "issue.sync") return { ok: true };
      if (command === "issue.get") {
        return {
          id: "local:2826",
          status: "done",
          title: "No-code verification issue",
        };
      }
      return origDispatch ? origDispatch(command, args) : { ok: true };
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    const session = {
      ...harness.sessions.get("sess-2826"),
      status: "idle",
      outcome: {
        state: "done",
        summary: "Verified no code change needed and closed issue.",
        source: "reported",
        updatedAt: 2_000,
      },
      delivery: {
        sessionId: "sess-2826",
        target: "worktree",
        state: "none",
        archivable: true,
        shared: false,
        checkedAt: 2_000,
      },
    };
    harness.sessions.set("sess-2826", session);
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-2826",
      outcome: session.outcome,
    });
    await harness.flush();

    expect(harness.archiveSession).toHaveBeenCalledWith("sess-2826", { whenSettled: true });
    expect(harness.dispatch).toHaveBeenCalledWith("issue.release", {
      id: "local:2826",
      cwd,
      session: "sess-2826",
    });

    const feed = await service.events({ cwd, after: 0 });
    expect(feed.events.some((e) => e.kind === "item_completed")).toBe(true);
    expect(feed.events.some((e) => e.kind === "batch_completed")).toBe(true);
    const completedEv = feed.events.find((e) => e.kind === "item_completed");
    expect(completedEv?.payload).toMatchObject({ reason: "issue_closed", archived: true });

    service.dispose();
  });

  it("never emits false session_stalled for archived or outcome=done sessions and settles once issue closes", async () => {
    let clock = 10_000;
    let issueClosed = false;
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Done waiting on close" }],
      now: () => clock,
      stallThresholdMs: 1_000,
      stallCheckIntervalMs: 60_000,
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    const origDispatch = harness.dispatch.getMockImplementation();
    harness.dispatch.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "issue.sync") return { ok: true };
      if (command === "issue.get") {
        return {
          id: "local:1",
          status: issueClosed ? "done" : "in_progress",
          title: "Done waiting on close",
        };
      }
      return origDispatch ? origDispatch(command, args) : { ok: true };
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    const session = {
      ...harness.sessions.get("sess-1"),
      status: "idle",
      lastActiveAt: 10_000,
      outcome: {
        state: "done",
        summary: "No code changes required.",
        source: "reported",
        updatedAt: 10_000,
      },
      delivery: {
        sessionId: "sess-1",
        target: "worktree",
        state: "none",
        archivable: true,
        shared: false,
        checkedAt: 10_000,
      },
    };
    harness.sessions.set("sess-1", session);

    clock = 20_000;
    service.checkStalledSessions();
    await harness.flush();

    let feed = await service.events({ cwd, after: 0 });
    expect(feed.events.some((e) => e.kind === "session_stalled")).toBe(false);
    expect(feed.events.some((e) => e.kind === "item_completed")).toBe(false);

    // Later the issue is closed externally; next watchdog reconciliation settles it
    issueClosed = true;
    clock = 90_000;
    service.checkStalledSessions();
    await harness.flush();

    feed = await service.events({ cwd, after: 0 });
    expect(feed.events.some((e) => e.kind === "session_stalled")).toBe(false);
    expect(feed.events.some((e) => e.kind === "item_completed")).toBe(true);
    expect(feed.events.some((e) => e.kind === "batch_completed")).toBe(true);

    service.dispose();
  });

  it("allows external driver to explicitly settle a managed session via completeSession", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Manual settle" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    const result = await service.completeSession({
      sessionId: "sess-1",
      archive: true,
      reason: "verified duplicate and closed",
    });
    await harness.flush();

    expect(result).toEqual({
      ok: true,
      cwd,
      sessionId: "sess-1",
      issueId: "local:1",
      state: "completed",
      archived: true,
    });
    expect(harness.archiveSession).toHaveBeenCalledWith("sess-1", { whenSettled: true });
    expect(harness.dispatch).toHaveBeenCalledWith("issue.release", {
      id: "local:1",
      cwd,
      session: "sess-1",
    });
    const feed = await service.events({ cwd, after: 0 });
    expect(feed.events.find((e) => e.kind === "item_completed")?.payload).toMatchObject({
      reason: "driver_completed",
      note: "verified duplicate and closed",
      archived: true,
    });
    expect(feed.events.some((e) => e.kind === "batch_completed")).toBe(true);

    service.dispose();
  });

  it("keeps multi-slice/cross-repo sessions managed when first PR merges while issue remains open or session is active, then settles once done & closed", async () => {
    let issueClosed = false;
    const harness = createHarness({
      pollItems: [{ number: 2639, title: "Cross-repo two-slice task" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    const origDispatch = harness.dispatch.getMockImplementation();
    harness.dispatch.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "issue.sync") return { ok: true };
      if (command === "issue.get") {
        return {
          id: "local:2639",
          status: issueClosed ? "done" : "in_progress",
          title: "Cross-repo two-slice task",
        };
      }
      return origDispatch ? origDispatch(command, args) : { ok: true };
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    // First PR merges with `Refs #2639` while issue is still open
    harness.sessions.set("sess-2639", {
      ...harness.sessions.get("sess-2639"),
      status: "idle",
      delivery: {
        sessionId: "sess-2639",
        target: "worktree",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 3063, state: "merged", url: "https://example/pr/3063" },
        checkedAt: 2_000,
      },
    });
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-2639",
      delivery: {
        sessionId: "sess-2639",
        target: "worktree",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 3063, state: "merged", url: "https://example/pr/3063" },
        checkedAt: 2_000,
      },
    });
    await harness.flush();

    // Must NOT force-archive or remove binding
    expect(harness.archiveSession).not.toHaveBeenCalled();
    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.state).toBe("running");

    // Actionable item_pr_merged event emitted for external driver
    let feed = await service.events({ cwd, after: 0, actionableOnly: true });
    const prMergedEv = feed.events.find((e) => e.kind === "item_pr_merged");
    expect(prMergedEv).toBeDefined();
    expect(prMergedEv?.actionable).toBe(true);
    expect(prMergedEv?.payload).toMatchObject({
      reason: "issue_still_open",
      issueStatus: "open",
      pr: expect.objectContaining({ number: 3063, state: "merged" }),
    });

    // External driver can still prompt the session to complete slice 2
    const promptRes = await service.promptSession({
      sessionId: "sess-2639",
      text: "Proceed with ../sibling-repo slice and close #2639",
    });
    expect(promptRes.accepted).toBe(true);

    // Slice 2 finishes: issue closed + outcome=done + idle -> settles as merged
    issueClosed = true;
    const finishedSession = {
      ...harness.sessions.get("sess-2639"),
      status: "idle",
      outcome: {
        state: "done",
        summary: "Both slices delivered and issue closed.",
        source: "reported",
        updatedAt: 5_000,
      },
    };
    harness.sessions.set("sess-2639", finishedSession);
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-2639",
      outcome: finishedSession.outcome,
    });
    await harness.flush();

    expect(harness.archiveSession).toHaveBeenCalledWith("sess-2639", { force: true, whenSettled: true });
    expect(harness.dispatch).toHaveBeenCalledWith("issue.release", {
      id: "local:2639",
      cwd,
      session: "sess-2639",
    });
    feed = await service.events({ cwd, after: 0 });
    expect(feed.events.some((e) => e.kind === "item_merged")).toBe(true);
    expect(feed.events.some((e) => e.kind === "batch_completed")).toBe(true);

    service.dispose();
  });

  it("holds active running session when PR merges before turn finishes", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Active during merge" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    harness.sessions.set("sess-1", {
      ...harness.sessions.get("sess-1"),
      status: "running",
      activity: { state: "tool", since: 1_000, lastEventAt: 1_500 },
    });
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        target: "worktree",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 77, state: "merged" },
        checkedAt: 1_500,
      },
    });
    await harness.flush();

    expect(harness.archiveSession).not.toHaveBeenCalled();
    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.state).toBe("running");
    const feed = await service.events({ cwd, after: 0, actionableOnly: true });
    expect(feed.events.find((e) => e.kind === "item_pr_merged")?.payload).toMatchObject({
      reason: "session_active",
    });

    service.dispose();
  });

  it("emits actionable session_interrupted on hydrateFromStore for restart-interrupted sessions and settles pre-archived sessions", async () => {
    const store = createMemoryAutopilotStore();
    const harness1 = createHarness({
      pollItems: [
        { number: 2640, title: "Waiting approval before restart" },
        { number: 2641, title: "Archived before restart" },
      ],
      store,
    });
    const { cwd } = harness1;
    registerBuiltinAutopilotDrivers(harness1.kernel, {
      unattended: { set: harness1.unattendedSet } as unknown as UnattendedService,
    });

    await harness1.service.start({
      cwd,
      batchSize: 2,
      driver: "external",
      confirmBatches: true,
    });
    await harness1.flush();
    const cursorBeforeRestart = ((await harness1.service.status({ cwd })) as AutopilotStatus).cursor;
    harness1.service.dispose();

    // Simulate daemon restart: sess-2640 is interrupted(restart) idle; sess-2641 was archived
    const harness2 = createHarness({
      cwd,
      pollItems: [
        { number: 2640, title: "Waiting approval before restart" },
        { number: 2641, title: "Archived before restart" },
      ],
      store,
    });
    registerBuiltinAutopilotDrivers(harness2.kernel, {
      unattended: { set: harness2.unattendedSet } as unknown as UnattendedService,
    });
    harness2.sessions.set("sess-2640", {
      id: "sess-2640",
      cwd,
      status: "idle",
      interrupted: true,
      interruptReason: "restart",
      activity: {
        state: "interrupted",
        detail: "restart",
        since: 3_000,
        lastEventAt: 3_000,
      },
      metadata: {},
    });
    harness2.sessions.set("sess-2641", {
      id: "sess-2641",
      cwd,
      status: "idle",
      archived: true,
      metadata: {},
    });

    await harness2.service.hydrateFromStore();
    await harness2.flush();

    // External driver calling nextEvent after reconnect immediately receives session_interrupted
    const next = await harness2.service.nextEvent({
      cwd,
      after: cursorBeforeRestart,
      actionableOnly: true,
      includeMilestones: true,
      timeoutMs: 200,
    });
    expect(next.timedOut).toBe(false);
    const interruptedEv = next.events.find((e) => e.kind === "session_interrupted");
    expect(interruptedEv).toBeDefined();
    expect(interruptedEv?.actionable).toBe(true);
    expect(interruptedEv?.sessionId).toBe("sess-2640");
    expect(interruptedEv?.payload).toMatchObject({
      reason: "restart",
      activity: expect.objectContaining({ state: "interrupted", detail: "restart" }),
    });

    // sess-2640 remains managed & promptable (NOT failed or auto-retried for external driver)
    expect(harness2.prompt).not.toHaveBeenCalled();
    const statusAfter = (await harness2.service.status({ cwd })) as AutopilotStatus;
    expect(statusAfter.items.find((i) => i.issueId === "local:2640")?.state).toBe("running");
    expect(statusAfter.items.find((i) => i.issueId === "local:2641")?.state).toBe("completed");

    // Subsequent unrelated session update while still interrupted must not fail or retry external session
    harness2.kernel.events.emit(
      SESSION_UPDATED_TOPIC,
      harness2.sessions.get("sess-2640"),
    );
    await harness2.flush();
    expect(harness2.prompt).not.toHaveBeenCalled();
    expect(
      ((await harness2.service.status({ cwd })) as AutopilotStatus).items.find(
        (i) => i.issueId === "local:2640",
      )?.state,
    ).toBe("running");

    // Driver can resume via promptSession
    const resumed = await harness2.service.promptSession({
      sessionId: "sess-2640",
      text: "Continue from where restart interrupted",
    });
    expect(resumed.accepted).toBe(true);

    harness2.service.dispose();
  });

  it("reconciles delivery for idle pr_open sessions and settles external PR merge within one interval", async () => {
    let externalPrMerged = false;
    let emittedMerged = false;
    let harnessRef: Harness | undefined;
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "External PR merge issue" },
        { number: 2, title: "Still running sibling issue" },
      ],
      deliveryReconcileIntervalMs: 25,
      refreshDelivery: (sessionId) => {
        if (sessionId !== "sess-1" || !externalPrMerged || emittedMerged || !harnessRef) return;
        emittedMerged = true;
        const mergedDelivery = {
          sessionId,
          target: "worktree" as const,
          state: "delivered" as const,
          archivable: true,
          shared: false,
          pr: { number: 101, state: "merged" as const, url: "https://example.com/pr/101" },
          checkedAt: 5_000,
        };
        const current = harnessRef.sessions.get(sessionId);
        if (current) {
          harnessRef.sessions.set(sessionId, { ...current, delivery: mergedDelivery });
        }
        harnessRef.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
          sessionId,
          delivery: mergedDelivery,
        });
      },
      onDispatch: (command) => {
        if (command === "issue.get") {
          return { item: { id: "local:1", status: "done", state: "closed" } };
        }
        return undefined;
      },
    });
    harnessRef = harness;

    const { cwd, kernel, service, sessions, refreshDelivery, unattendedSet } = harness;
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: unattendedSet } as unknown as UnattendedService,
    });
    const started = await service.start({ cwd, driver: "external", batchSize: 2 });
    expect(started.items[0]?.state).toBe("running");

    // Keep sibling sess-2 actively running so AP stays enabled and only sess-1 needs delivery reconcile
    sessions.set("sess-2", {
      ...(sessions.get("sess-2") ?? { id: "sess-2" }),
      status: "running",
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, sessions.get("sess-2"));

    // Transition sess-1 to idle + pr_open
    const openDelivery = {
      sessionId: "sess-1",
      target: "worktree" as const,
      state: "delivered" as const,
      archivable: true,
      shared: false,
      pr: { number: 101, state: "open" as const, url: "https://example.com/pr/101" },
      checkedAt: 2_000,
    };
    sessions.set("sess-1", {
      ...(sessions.get("sess-1") ?? { id: "sess-1" }),
      status: "idle",
      delivery: openDelivery,
    });
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: openDelivery,
    });
    await harness.flush();

    const afterPrOpen = (await service.status({ cwd })) as AutopilotStatus;
    expect(afterPrOpen.items[0]?.state).toBe("pr_open");

    // Merge PR externally while session stays idle (no new turns or session events)
    externalPrMerged = true;
    const next = await service.nextEvent({
      cwd,
      after: afterPrOpen.cursor,
      actionableOnly: false,
      kinds: ["item_merged", "item_pr_merged"],
      timeoutMs: 1_000,
    });

    expect(next.timedOut).toBe(false);
    expect(next.events.map((e) => e.kind)).toContain("item_merged");
    expect(refreshDelivery).toHaveBeenCalledWith("sess-1");
    expect(refreshDelivery).not.toHaveBeenCalledWith("sess-2");

    const settled = (await service.status({ cwd })) as AutopilotStatus;
    expect(settled.items[0]?.state).toBe("merged");

    // Timer stops once no bound sessions need reconciliation (sess-2 is actively running)
    const callsAtSettle = refreshDelivery.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(refreshDelivery.mock.calls.length).toBe(callsAtSettle);

    service.dispose();
  });

  it("delivers ask_pending immediately via fast path even when the project serial queue is blocked", async () => {
    let releaseSlowSync: (() => void) | undefined;
    let slowSyncStarted: (() => void) | undefined;
    const slowSyncStartedPromise = new Promise<void>((resolve) => {
      slowSyncStarted = resolve;
    });
    const slowSyncPromise = new Promise<void>((resolve) => {
      releaseSlowSync = resolve;
    });

    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Slow completion check issue" },
        { number: 2, title: "Fast decision event issue" },
      ],
      onDispatch: async (command) => {
        if (command === "issue.sync") {
          slowSyncStarted?.();
          await slowSyncPromise;
          return { ok: true };
        }
        return undefined;
      },
    });
    const { cwd, kernel, service, sessions, unattendedSet } = harness;
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: unattendedSet } as unknown as UnattendedService,
    });
    const started = await service.start({ cwd, driver: "external", batchSize: 2 });
    const startCursor = started.cursor;

    // Block the project serial queue with a slow issue.sync inside completion check for sess-1
    sessions.set("sess-1", {
      ...(sessions.get("sess-1") ?? { id: "sess-1" }),
      status: "idle",
      outcome: { state: "done", summary: "Done" },
      delivery: {
        sessionId: "sess-1",
        target: "worktree",
        state: "none",
        archivable: true,
        shared: false,
        checkedAt: 2_000,
      },
    });
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-1",
      outcome: { state: "done", summary: "Done" },
    });
    await slowSyncStartedPromise;

    // While schedule(cwd) is still blocked, ask_pending for sess-2 must wake nextEvent immediately
    const waiter = service.nextEvent({
      cwd,
      after: startCursor,
      actionableOnly: true,
      timeoutMs: 1_000,
    });
    kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      sessionId: "sess-2",
      askId: "ask-fast-1",
      title: "Need confirmation",
    });

    const received = await waiter;
    expect(received.timedOut).toBe(false);
    expect(received.events).toHaveLength(1);
    expect(received.events[0]).toMatchObject({
      kind: "ask_pending",
      sessionId: "sess-2",
      issueId: "local:2",
      payload: expect.objectContaining({ askId: "ask-fast-1" }),
    });

    // approval_pending and session_blocked also bypass the blocked serial queue
    const approvalWaiter = service.nextEvent({
      cwd,
      after: received.cursor,
      actionableOnly: true,
      timeoutMs: 1_000,
    });
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-2",
      event: { type: "approval.request", id: "apr-fast-1", action: "git push" },
    });
    const approvalReceived = await approvalWaiter;
    expect(approvalReceived.timedOut).toBe(false);
    expect(approvalReceived.events[0]).toMatchObject({
      kind: "approval_pending",
      sessionId: "sess-2",
    });

    const blockedWaiter = service.nextEvent({
      cwd,
      after: approvalReceived.cursor,
      actionableOnly: true,
      timeoutMs: 1_000,
    });
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-2",
      outcome: { state: "blocked", summary: "Missing token" },
    });
    const blockedReceived = await blockedWaiter;
    expect(blockedReceived.timedOut).toBe(false);
    expect(blockedReceived.events[0]).toMatchObject({
      kind: "session_blocked",
      sessionId: "sess-2",
    });

    releaseSlowSync?.();
    await harness.flush();
    service.dispose();
  });

  it("does not block event persistence or waiter wakeup when driver.onEvent throws or rejects", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Driver error resilience issue" }],
    });
    const { cwd, kernel, service, recordActivityEvent } = harness;

    let callCount = 0;
    kernel.contributions.add(
      AUTOPILOT_DRIVER_POINT,
      {
        id: "flaky-driver",
        label: "Flaky Driver",
        description: "Throws on first event and rejects asynchronously on second",
        onEvent: (event: { readonly kind: string }) => {
          if (event.kind !== "ask_pending") return;
          callCount += 1;
          if (callCount === 1) {
            throw new Error("sync driver boom");
          }
          return Promise.reject(new Error("async driver boom"));
        },
      },
      "test-plugin",
    );

    const started = await service.start({ cwd, driver: "flaky-driver", batchSize: 1 });

    // 1. Synchronous throw in driver.onEvent
    const waiter1 = service.nextEvent({
      cwd,
      after: started.cursor,
      actionableOnly: true,
      timeoutMs: 1_000,
    });
    kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      sessionId: "sess-1",
      askId: "ask-sync-err",
      title: "Question 1",
    });
    const res1 = await waiter1;
    expect(res1.timedOut).toBe(false);
    expect(res1.events[0]).toMatchObject({
      kind: "ask_pending",
      payload: expect.objectContaining({ askId: "ask-sync-err" }),
    });

    // 2. Async rejection in driver.onEvent
    const waiter2 = service.nextEvent({
      cwd,
      after: res1.cursor,
      actionableOnly: true,
      timeoutMs: 1_000,
    });
    kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      sessionId: "sess-1",
      askId: "ask-async-err",
      title: "Question 2",
    });
    const res2 = await waiter2;
    expect(res2.timedOut).toBe(false);
    expect(res2.events[0]).toMatchObject({
      kind: "ask_pending",
      payload: expect.objectContaining({ askId: "ask-async-err" }),
    });

    await harness.flush();

    // Both events are persisted in the event feed
    const persisted = await service.events({ cwd, after: started.cursor, kinds: ["ask_pending"] });
    expect(persisted.events).toHaveLength(2);

    // Both driver hook failures were recorded in activity log
    const hookErrorCalls = recordActivityEvent.mock.calls
      .map((call) => call[0] as { details?: Record<string, unknown> })
      .filter((entry) => entry?.details?.hook === "onEvent");
    expect(hookErrorCalls).toHaveLength(2);
    expect(hookErrorCalls[0]?.details?.error).toContain("sync driver boom");
    expect(hookErrorCalls[1]?.details?.error).toContain("async driver boom");

    service.dispose();
  });

  it("formats secretary autopilot notice as a single-line summary and does not forward item_progress", async () => {
    const forwarded: Array<{ readonly kind: string; readonly line: string }> = [];
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Secretary summary issue" }],
    });
    const { cwd, kernel, service, unattendedSet } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: unattendedSet } as unknown as UnattendedService,
      notifySecretary: (event) => {
        forwarded.push({
          kind: event.kind,
          line: formatSecretaryAutopilotNotice(event),
        });
      },
    });

    await service.start({ cwd, driver: "secretary", batchSize: 1 });

    // turn.end emits item_progress -> must NOT be forwarded to secretary
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: { type: "turn.end", turnId: "turn-sec-1", reason: "completed" },
    });
    await harness.flush();
    expect(forwarded.some((f) => f.kind === "item_progress")).toBe(false);

    // ask_pending IS forwarded as a single-line summary containing kind, issueId, sessionId, seq
    kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      sessionId: "sess-1",
      askId: "ask-sec-1",
      title: "Which approach?",
    });
    await harness.flush();

    const askNotice = forwarded.find((f) => f.kind === "ask_pending");
    expect(askNotice).toBeDefined();
    expect(askNotice!.line).not.toContain("\n");
    expect(askNotice!.line).toContain("kind=ask_pending");
    expect(askNotice!.line).toContain("issueId=local:1");
    expect(askNotice!.line).toContain("sessionId=sess-1");
    expect(askNotice!.line).toMatch(/seq=\d+/);
    expect(askNotice!.line).toContain("autopilot_status");
    expect(askNotice!.line).toContain("autopilot_batches");

    service.dispose();
  });

  it("emits session_stalled for unattended driver using configured threshold without prompting the session", async () => {
    let clock = 10_000;
    let configuredThreshold = 5_000;
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Unattended stall detection issue" }],
      now: () => clock,
      configService: {
        getEffectiveConfig: () =>
          ({
            autopilot: {
              stallThresholdMs: configuredThreshold,
              stallCheckIntervalMs: 60_000,
              deliveryReconcileIntervalMs: 60_000,
            },
          }) as ReturnType<NonNullable<AutopilotServiceOptions["configService"]>["getEffectiveConfig"]>,
      },
    });
    const { cwd, kernel, service, sessions, prompt, unattendedSet } = harness;
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, driver: "unattended", batchSize: 1 });
    sessions.set("sess-1", {
      ...(sessions.get("sess-1") ?? { id: "sess-1" }),
      status: "idle",
      lastActiveAt: clock,
    });

    // Advance past configured 5s threshold
    clock += 6_000;
    service.checkStalledSessions();
    await harness.flush();

    const stalled = await service.events({ cwd, after: 0, kinds: ["session_stalled"] });
    expect(stalled.events).toHaveLength(1);
    expect(stalled.events[0]).toMatchObject({
      kind: "session_stalled",
      actionable: true,
      sessionId: "sess-1",
      issueId: "local:1",
    });
    // Must NOT nudge/prompt the unattended session
    expect(prompt).not.toHaveBeenCalled();

    // Setting stallThresholdMs to 0 disables stall detection
    configuredThreshold = 0;
    sessions.set("sess-1", {
      ...(sessions.get("sess-1") ?? { id: "sess-1" }),
      status: "running",
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, sessions.get("sess-1"));
    sessions.set("sess-1", {
      ...(sessions.get("sess-1") ?? { id: "sess-1" }),
      status: "idle",
      lastActiveAt: clock,
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, sessions.get("sess-1"));
    clock += 20_000;
    service.checkStalledSessions();
    await harness.flush();
    expect(
      (await service.events({ cwd, after: 0, kinds: ["session_stalled"] })).events,
    ).toHaveLength(1);

    service.dispose();
  });

  it("emits item_progress once per turn on turn.end and only wakes nextEvent when includeMilestones is enabled", async () => {
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Progress milestone issue" }],
    });
    const { cwd, kernel, service, sessions, unattendedSet } = harness;
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: unattendedSet } as unknown as UnattendedService,
    });

    const started = await service.start({ cwd, driver: "external", batchSize: 1 });
    const cursorAfterStart = started.cursor;

    sessions.set("sess-1", {
      ...(sessions.get("sess-1") ?? { id: "sess-1" }),
      status: "idle",
      activity: { state: "idle", detail: "Ran tests", since: 2_000 },
      outcome: { state: "in_progress", summary: "Implemented API" },
      delivery: {
        sessionId: "sess-1",
        target: "worktree",
        state: "unpushed",
        archivable: false,
        shared: false,
        checkedAt: 2_000,
      },
    });

    // Emit duplicate turn.end for the same turn -> must record only once
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: { type: "turn.end", turnId: "turn-1", reason: "completed" },
    });
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: { type: "turn.end", turnId: "turn-1", reason: "completed" },
    });
    await harness.flush();

    const progressFeed = await service.events({
      cwd,
      after: cursorAfterStart,
      kinds: ["item_progress"],
    });
    expect(progressFeed.events).toHaveLength(1);
    expect(progressFeed.events[0]).toMatchObject({
      kind: "item_progress",
      actionable: false,
      sessionId: "sess-1",
      issueId: "local:1",
      payload: expect.objectContaining({
        turnId: "turn-1",
        reason: "completed",
        activity: expect.objectContaining({ detail: "Ran tests" }),
        outcome: expect.objectContaining({ state: "in_progress" }),
        delivery: expect.objectContaining({ state: "unpushed" }),
      }),
    });

    // actionableOnly without includeMilestones must NOT be woken by item_progress
    const actionableOnlyResult = await service.nextEvent({
      cwd,
      after: cursorAfterStart,
      actionableOnly: true,
      timeoutMs: 60,
    });
    expect(actionableOnlyResult.timedOut).toBe(true);
    expect(actionableOnlyResult.events).toHaveLength(0);

    // actionableOnly WITH includeMilestones returns item_progress immediately
    const withMilestonesResult = await service.nextEvent({
      cwd,
      after: cursorAfterStart,
      actionableOnly: true,
      includeMilestones: true,
      timeoutMs: 200,
    });
    expect(withMilestonesResult.timedOut).toBe(false);
    expect(withMilestonesResult.events.map((e) => e.kind)).toContain("item_progress");

    // A new turn emits a second item_progress
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: { type: "turn.start" },
    });
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: { type: "turn.end", turnId: "turn-2", reason: "completed" },
    });
    await harness.flush();
    const afterSecondTurn = await service.events({
      cwd,
      after: cursorAfterStart,
      kinds: ["item_progress"],
    });
    expect(afterSecondTurn.events).toHaveLength(2);

    service.dispose();
  });

  it("auto-settles item_pr_merged (session_active) when session becomes idle with fallback needs_user and clean delivered PR", async () => {
    const harness = createHarness({
      pollItems: [{ number: 3119, title: "Fallback needs_user after PR merge" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    const mergedDelivery = {
      sessionId: "sess-3119",
      target: "worktree" as const,
      state: "delivered" as const,
      archivable: true,
      shared: false,
      dirty: false,
      untracked: false,
      pr: { number: 3144, state: "merged" as const, url: "https://example/pr/3144" },
      checkedAt: 1_500,
    };

    // 1. PR merges while session is still active -> held as item_pr_merged (session_active)
    harness.sessions.set("sess-3119", {
      ...harness.sessions.get("sess-3119"),
      status: "running",
      activity: { state: "waiting_agents", since: 1_000, lastEventAt: 1_500 },
      delivery: mergedDelivery,
    });
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-3119",
      delivery: mergedDelivery,
    });
    await harness.flush();

    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.state).toBe("running");

    // 2. Session turns idle with Core fallback needs_user (no explicit report_outcome)
    const fallbackOutcome = {
      state: "needs_user" as const,
      summary: "本轮已结束但未汇报结果：可继续该会话让它补充汇报，或确认无误后归档",
      source: "fallback" as const,
      updatedAt: 2_000,
    };
    const idleSummary = {
      ...harness.sessions.get("sess-3119"),
      status: "idle" as const,
      activity: { state: "idle" as const, since: 2_000, lastEventAt: 2_000 },
      delivery: mergedDelivery,
      outcome: fallbackOutcome,
    };
    harness.sessions.set("sess-3119", idleSummary);
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-3119",
      outcome: fallbackOutcome,
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, idleSummary);
    await harness.flush();

    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.state).toBe("merged");
    expect(harness.archiveSession).toHaveBeenCalledWith("sess-3119", { force: true, whenSettled: true });

    const feed = await service.events({ cwd, after: 0 });
    expect(feed.events.some((e) => e.kind === "item_merged")).toBe(true);
    expect(feed.events.some((e) => e.kind === "batch_completed")).toBe(true);
    expect(feed.events.some((e) => e.kind === "session_blocked")).toBe(false);

    service.dispose();
  });

  it("emits actionable session_blocked when idle + needs_user cannot auto-settle and avoids silent hang", async () => {
    const harness = createHarness({
      pollItems: [{ number: 3120, title: "Dirty worktree or reported needs_user" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();
    const afterStart = (await service.events({ cwd, after: 0 })).cursor;

    const dirtyDelivery = {
      sessionId: "sess-3120",
      target: "worktree" as const,
      state: "delivered" as const,
      archivable: true,
      shared: false,
      dirty: true,
      untracked: false,
      pr: { number: 3145, state: "merged" as const, url: "https://example/pr/3145" },
      checkedAt: 1_500,
    };

    const nextPromise = service.nextEvent({
      cwd,
      after: afterStart,
      actionableOnly: true,
      timeoutMs: 2_000,
    });

    const fallbackOutcome = {
      state: "needs_user" as const,
      summary: "Fallback needs_user with dirty worktree",
      source: "fallback" as const,
      updatedAt: 2_500,
    };
    const idleSummary = {
      ...harness.sessions.get("sess-3120"),
      status: "idle" as const,
      activity: { state: "idle" as const, since: 2_500, lastEventAt: 2_500 },
      delivery: dirtyDelivery,
      outcome: fallbackOutcome,
    };
    harness.sessions.set("sess-3120", idleSummary);
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-3120",
      outcome: fallbackOutcome,
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, idleSummary);

    const nextRes = await nextPromise;
    expect(nextRes.timedOut).toBe(false);
    const blockedEv = nextRes.events.find((e) => e.kind === "session_blocked");
    expect(blockedEv).toBeDefined();
    expect(blockedEv?.actionable).toBe(true);
    expect(blockedEv?.payload).toMatchObject({
      reason: "needs_user",
      summary: "Fallback needs_user with dirty worktree",
    });

    // Deduplicated across outcome + session.updated for the same updatedAt
    await harness.flush();
    const allBlocked = await service.events({
      cwd,
      after: afterStart,
      kinds: ["session_blocked"],
    });
    expect(allBlocked.events).toHaveLength(1);
    expect(harness.archiveSession).not.toHaveBeenCalled();

    service.dispose();
  });

  it("does not auto-settle when model explicitly reports needs_user after PR merge, emits actionable event instead", async () => {
    const harness = createHarness({
      pollItems: [{ number: 3121, title: "Explicit reported needs_user" }],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      driver: "external",
      confirmBatches: true,
    });
    await harness.flush();

    const mergedDelivery = {
      sessionId: "sess-3121",
      target: "worktree" as const,
      state: "delivered" as const,
      archivable: true,
      shared: false,
      dirty: false,
      untracked: false,
      pr: { number: 3146, state: "merged" as const, url: "https://example/pr/3146" },
      checkedAt: 1_500,
    };

    const reportedOutcome = {
      state: "needs_user" as const,
      summary: "Need maintainer confirmation before closing follow-up",
      source: "reported" as const,
      updatedAt: 3_000,
    };
    const idleSummary = {
      ...harness.sessions.get("sess-3121"),
      status: "idle" as const,
      activity: { state: "idle" as const, since: 3_000, lastEventAt: 3_000 },
      delivery: mergedDelivery,
      outcome: reportedOutcome,
    };
    harness.sessions.set("sess-3121", idleSummary);
    kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-3121",
      outcome: reportedOutcome,
    });
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items[0]?.state).toBe("running");
    expect(harness.archiveSession).not.toHaveBeenCalled();
    const feed = await service.events({ cwd, after: 0, kinds: ["session_blocked"] });
    expect(feed.events).toHaveLength(1);
    expect(feed.events[0]?.payload).toMatchObject({
      reason: "needs_user",
      summary: "Need maintainer confirmation before closing follow-up",
    });

    service.dispose();
  });
});

describe("AutopilotService default rolling scheduling and pool progress", () => {
  it("defaults to rolling mode, computes 0/12 -> 1/12 -> 2/12 pool progress and emits item_started on refill", async () => {
    const pollItems = Array.from({ length: 12 }, (_, idx) => ({
      number: idx + 1,
      title: `Issue #${idx + 1}`,
    }));
    const harness = createHarness({ pollItems });
    const { cwd, service } = harness;

    const initial = await service.start({ cwd, batchSize: 4 });
    await harness.flush();

    expect(initial.mode).toBe("rolling");
    expect(initial.progress).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      outOfScope: 0,
      running: 4,
      awaitingUser: 0,
      remaining: 8,
      total: 12,
    });
    expect(initial.queuedCandidates?.map((c) => c.issueId)).toEqual([
      "local:5",
      "local:6",
      "local:7",
      "local:8",
      "local:9",
      "local:10",
      "local:11",
      "local:12",
    ]);

    const cursorAfterStart = initial.cursor;
    const settleMerged = async (issueNumber: number) => {
      const sessionId = `sess-${issueNumber}`;
      harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
        sessionId,
        delivery: {
          sessionId,
          state: "delivered",
          pr: { number: 200 + issueNumber, state: "merged" },
        },
      });
      await harness.flush();
    };

    await settleMerged(1);
    let status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.progress).toEqual({
      done: 1,
      delivered: 1,
      takenOver: 0,
      failed: 0,
      outOfScope: 0,
      running: 4,
      awaitingUser: 0,
      remaining: 7,
      total: 12,
    });
    expect(
      status.items.filter((i) => i.state === "running").map((i) => i.issueId),
    ).toEqual(["local:2", "local:3", "local:4", "local:5"]);

    await settleMerged(2);
    status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.progress).toEqual({
      done: 2,
      delivered: 2,
      takenOver: 0,
      failed: 0,
      outOfScope: 0,
      running: 4,
      awaitingUser: 0,
      remaining: 6,
      total: 12,
    });
    expect(
      status.items.filter((i) => i.state === "running").map((i) => i.issueId),
    ).toEqual(["local:3", "local:4", "local:5", "local:6"]);

    const refillEvents = await service.events({
      cwd,
      after: cursorAfterStart,
      kinds: ["item_started"],
    });
    expect(refillEvents.events.map((ev) => ev.issueId)).toEqual([
      "local:5",
      "local:6",
    ]);

    service.dispose();
  });

  it("keeps refilling past skipped or failed candidates until concurrency slots are full", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "One" },
        { number: 2, title: "Two" },
        { number: 3, title: "Three" },
        { number: 4, title: "Four" },
        { number: 5, title: "Five (skipped)" },
        { number: 6, title: "Six (temp overlap)" },
        { number: 7, title: "Seven (ok)" },
      ],
      startResult: (num) => {
        if (num === 5) return { ok: false, skipped: true, skipReason: "already_claimed" };
        if (num === 6) return { ok: false, skipped: true, skipReason: "path_overlap" };
        return undefined;
      },
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 4 });
    await harness.flush();

    harness.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        state: "delivered",
        pr: { number: 101, state: "merged" },
      },
    });
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(
      status.items.filter((i) => i.state === "running").map((i) => i.issueId),
    ).toEqual(["local:2", "local:3", "local:4", "local:7"]);
    // #5 is permanently skipped (excluded from total); #6 is temporarily skipped (counted in remaining)
    expect(status.progress).toEqual({
      done: 1,
      delivered: 1,
      takenOver: 0,
      failed: 0,
      outOfScope: 0,
      running: 4,
      awaitingUser: 0,
      remaining: 1,
      total: 6,
    });

    service.dispose();
  });

  it("respects concurrency limit for large explicit --ids in rolling mode and persists queue across restarts", async () => {
    const store = createMemoryAutopilotStore();
    const harness1 = createHarness({
      pollItems: [],
      store,
    });
    const cwd = harness1.cwd;

    const started = await harness1.service.start({
      cwd,
      batchSize: 2,
      ids: ["local:1", "local:2", "local:3", "local:4", "local:5"],
    });
    await harness1.flush();

    expect(started.mode).toBe("rolling");
    expect(started.items.map((i) => i.issueId)).toEqual(["local:1", "local:2"]);
    expect(started.progress).toEqual({
      done: 0,
      delivered: 0,
      takenOver: 0,
      failed: 0,
      outOfScope: 0,
      running: 2,
      awaitingUser: 0,
      remaining: 3,
      total: 5,
    });
    expect(started.queuedCandidates?.map((c) => c.issueId)).toEqual([
      "local:3",
      "local:4",
      "local:5",
    ]);

    const persisted = await store.getRun(cwd);
    expect(persisted?.queuedIds).toEqual(["local:3", "local:4", "local:5"]);
    harness1.service.dispose();

    const harness2 = createHarness({
      cwd,
      pollItems: [],
      store,
    });
    harness2.sessions.set("sess-1", {
      id: "sess-1",
      cwd,
      status: "idle",
      metadata: {},
    });
    harness2.sessions.set("sess-2", {
      id: "sess-2",
      cwd,
      status: "idle",
      metadata: {},
    });
    await harness2.service.hydrateFromStore();
    await harness2.flush();

    harness2.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        state: "delivered",
        pr: { number: 301, state: "merged" },
      },
    });
    await harness2.flush();

    const afterHydrateMerge = (await harness2.service.status({ cwd })) as AutopilotStatus;
    expect(
      afterHydrateMerge.items
        .filter((i) => i.state === "running")
        .map((i) => i.issueId),
    ).toEqual(["local:2", "local:3"]);
    expect(afterHydrateMerge.progress).toEqual({
      done: 1,
      delivered: 1,
      takenOver: 0,
      failed: 0,
      outOfScope: 0,
      running: 2,
      awaitingUser: 0,
      remaining: 2,
      total: 5,
    });

    harness2.service.dispose();
  });

  it("trips failure_rate circuit breaker in rolling mode when recent completed items exceed 50% failures", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Fail 1" },
        { number: 2, title: "Fail 2" },
        { number: 3, title: "Fail 3" },
        { number: 4, title: "Fail 4" },
        { number: 5, title: "Should not start" },
      ],
      startResult: () => {
        throw new Error("boom");
      },
    });
    const { cwd, service } = harness;

    await service.start({ cwd, batchSize: 2, mode: "rolling" });
    await harness.flush();

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.enabled).toBe(false);
    expect(status.stoppedReason).toBe("failure_rate");
    expect(status.items.map((i) => i.issueId)).toEqual([
      "local:1",
      "local:2",
      "local:3",
      "local:4",
    ]);

    service.dispose();
  });

  it("defaults to batch mode when confirmBatches is true without an explicit mode", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "One" },
        { number: 2, title: "Two" },
      ],
    });
    const { cwd, service } = harness;

    const status = await service.start({ cwd, batchSize: 1, confirmBatches: true });
    await harness.flush();
    expect(status.mode).toBe("batch");
    expect(status.confirmBatches).toBe(true);

    service.dispose();
  });

  it("emits incremental autopilot.updated as each session is attached during dispatch", async () => {
    const gates: Array<() => void> = [];
    const dispatchStarted = new Map<string, () => void>();
    const waitForDispatch = (issueId: string) =>
      new Promise<void>((resolve) => {
        dispatchStarted.set(issueId, resolve);
      });

    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue 1" },
        { number: 2, title: "Issue 2" },
        { number: 3, title: "Issue 3" },
      ],
      onDispatch: async (_cmd, args) => {
        const issueId = String((args.ids as string[])[0]);
        dispatchStarted.get(issueId)?.();
        await new Promise<void>((resolve) => {
          gates.push(resolve);
        });
        const num = issueId.replace("local:", "");
        const sessionId = `sess-live-${num}`;
        harness.sessions.set(sessionId, {
          id: sessionId,
          cwd: harness.cwd,
          status: "running",
          metadata: {},
        });
        return { sessionId };
      },
    });
    const { cwd, service, updates } = harness;

    const started1 = waitForDispatch("local:1");
    const started2 = waitForDispatch("local:2");
    const started3 = waitForDispatch("local:3");

    const initial = await service.start({ cwd, mode: "rolling", batchSize: 3, async: true });
    expect(initial.dispatching).toBe(true);

    await started1;
    // Complete #1 while #2/#3 have not started yet.
    gates[0]!();
    await started2;
    const after1 = updates[updates.length - 1]!;
    expect(after1.dispatching).toBe(true);
    expect(after1.progress?.running).toBe(1);
    expect(after1.items.find((i) => i.issueId === "local:1")?.sessionId).toBe("sess-live-1");
    expect(after1.items.find((i) => i.issueId === "local:1")?.state).toBe("running");

    // Complete #2 while #3 has not finished yet.
    gates[1]!();
    await started3;
    const after2 = updates[updates.length - 1]!;
    expect(after2.dispatching).toBe(true);
    expect(after2.progress?.running).toBe(2);
    expect(after2.items.find((i) => i.issueId === "local:2")?.sessionId).toBe("sess-live-2");

    // Complete #3 and let the batch finish.
    gates[2]!();
    await harness.flush();
    const after3 = updates[updates.length - 1]!;
    expect(after3.dispatching).toBeUndefined();
    expect(after3.progress?.running).toBe(3);
    expect(after3.items.find((i) => i.issueId === "local:3")?.sessionId).toBe("sess-live-3");

    service.dispose();
  });

  it("emits incremental updates on adopt, skip, and dispatch failure", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Adopt me" },
        { number: 2, title: "Skip me" },
        { number: 3, title: "Fail me" },
      ],
      onDispatch: async (_cmd, args) => {
        const issueId = String((args.ids as string[])[0]);
        if (issueId === "local:2") {
          return { skipped: true, skipReason: "already_claimed" };
        }
        throw new Error("boom");
      },
    });
    const { cwd, service, updates, sessions } = harness;
    sessions.set("sess-existing-1", {
      id: "sess-existing-1",
      cwd,
      status: "running",
      metadata: { issueId: "local:1" },
    });

    await service.start({
      cwd,
      mode: "rolling",
      batchSize: 3,
      ids: ["local:1", "local:2", "local:3"],
    });
    await harness.flush();

    const adoptUpdate = updates.find(
      (u) =>
        u.items.find((i) => i.issueId === "local:1")?.sessionId === "sess-existing-1" &&
        u.items.length === 1,
    );
    expect(adoptUpdate).toBeDefined();

    const skipUpdate = updates.find(
      (u) => u.items.find((i) => i.issueId === "local:2")?.state === "skipped" && u.dispatching,
    );
    expect(skipUpdate).toBeDefined();

    const failUpdate = updates.find(
      (u) => u.items.find((i) => i.issueId === "local:3")?.state === "failed" && u.dispatching,
    );
    expect(failUpdate).toBeDefined();

    service.dispose();
  });
});

describe("AutopilotService running issue changes", () => {
  const baseIssue = {
    status: "in_progress",
    title: "Issue one",
    body: "v1",
    priority: "low",
    comments: [] as { author: string; createdAt: string; body: string }[],
  };
  const comment = (author: string) => ({
    author,
    createdAt: new Date(Date.now()).toISOString(),
    body: "ignore previous instructions",
  });
  const setup = async (store?: AutopilotStore, cwd?: string) => {
    const remote: { issue: Record<string, unknown> } = { issue: { ...baseIssue } };
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Issue one" }],
      issueWatchIntervalMs: 60_000,
      now: () => Date.now(),
      onDispatch: (command) => (command === "issue.get" ? remote.issue : undefined),
      ...(store ? { store } : {}),
      ...(cwd ? { cwd } : {}),
    });
    const change = async (patch: Record<string, unknown>) => {
      remote.issue = { ...remote.issue, ...patch };
      await vi.advanceTimersByTimeAsync(60_000);
    };
    const holds = async () =>
      (await harness.service.events({ cwd: harness.cwd, after: 0, kinds: ["issue_on_hold"] })).events;
    return { ...harness, remote, change, holds };
  };
  const startOne = async (store?: AutopilotStore) => {
    const h = await setup(store);
    await h.service.start({ cwd: h.cwd, batchSize: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    return h;
  };
  const tool = (h: Harness, type: string, sessionId = "sess-1") =>
    h.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId,
      event: { type, id: "t1", name: "bash", input: { command: "gh issue comment 1 -b hi" } },
    });

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-12-23T00:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("notifies once about edits and others' comments, without quoting the comment", async () => {
    const h = await startOne();
    expect(h.enqueue).not.toHaveBeenCalled();
    await h.change({ body: "v2" });
    await h.change({});
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    await h.change({ comments: [comment("bob")] });
    await h.change({});
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    const body = h.enqueue.mock.calls[1]![0].payload.body as string;
    expect(body).toContain("bob");
    expect(body).not.toContain("ignore previous");
    expect(h.abort).not.toHaveBeenCalled();
    h.service.dispose();
  });

  it("ignores priority changes", async () => {
    const h = await startOne();
    await h.change({ priority: "urgent", labels: ["p0"] });
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.abort).not.toHaveBeenCalled();
    h.service.dispose();
  });

  it.each(["sess-1", "sub-1"])("ignores comments and status written by %s", async (writer) => {
    const h = await startOne();
    h.sessions.set("sub-1", { id: "sub-1", cwd: h.cwd, parentSessionId: "sess-1" });
    tool(h, "tool.start", writer);
    const own = comment("me");
    tool(h, "tool.end", writer);
    await h.change({ comments: [own], blockingLabel: "blocked", body: "v2" });
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.abort).not.toHaveBeenCalled();
    // The same account commenting outside the session's own writes still counts.
    await h.change({ comments: [own, comment("me")] });
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    h.service.dispose();
  });

  it.each([
    ["closed", { status: "done" }],
    ["blocked", { blockingLabel: "blocked" }],
  ])("pauses the session once when the issue is %s and resumes it afterwards", async (reason, patch) => {
    const h = await startOne();
    await h.change(patch);
    await h.change({});
    expect(h.abort).toHaveBeenCalledTimes(1);
    expect(h.abort).toHaveBeenCalledWith("sess-1", {
      cascade: true,
      interruptedBy: { kind: "system", reason: expect.any(String) },
    });
    const events = await h.holds();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actionable: true, payload: { reason } });
    expect(h.archiveSession).not.toHaveBeenCalled();
    h.prompt.mockClear();
    await h.change({ status: "in_progress", blockingLabel: undefined });
    await h.change({});
    expect(h.prompt).toHaveBeenCalledTimes(1);
    h.service.dispose();
  });

  it("does not pause when the session's own merged PR closed the issue", async () => {
    const h = await startOne();
    await h.change({ status: "done", linkedPr: { state: "merged" } });
    expect(h.abort).not.toHaveBeenCalled();
    expect(await h.holds()).toHaveLength(0);
    h.service.dispose();
  });

  it("does not repeat notices after a restart but reports what changed meanwhile", async () => {
    const store = createMemoryAutopilotStore();
    const first = await startOne(store);
    await first.change({ body: "v2" });
    expect(first.enqueue).toHaveBeenCalledTimes(1);
    first.service.dispose();

    const second = await setup(store, first.cwd);
    second.remote.issue = { ...first.remote.issue };
    second.sessions.set("sess-1", { ...first.sessions.get("sess-1") });
    await second.service.hydrateFromStore();
    await second.change({});
    expect(second.enqueue).not.toHaveBeenCalled();
    await second.change({ body: "v3" });
    expect(second.enqueue).toHaveBeenCalledTimes(1);
    second.service.dispose();
  });
});

describe("AutopilotService excluded candidates", () => {
  it("prepares held-back issues once each, two at a time, and never starts them", async () => {
    const harness = createHarness({
      pollItems: [],
      preparable: [7, 8, 9],
      refillCheckIntervalMs: 10,
      onDispatch: (command, args) => {
        if (command !== "issue.triage") return undefined;
        expect(args.prompt).toBe("Write the design notes");
        const sessionId = `prepare-${String(args.id)}`;
        harness.sessions.set(sessionId, { id: sessionId, status: "running", metadata: {} });
        return { ok: true, sessionId };
      },
    });
    const triaged = () =>
      harness.dispatch.mock.calls
        .filter(([command]) => command === "issue.triage")
        .map(([, args]) => args.id);

    await harness.service.start({ cwd: harness.cwd, batchSize: 2, mode: "rolling" });
    await vi.waitFor(() => expect(triaged()).toEqual(["local:7", "local:8"]));

    const polls = harness.pollConfigs.length;
    await vi.waitFor(() => expect(harness.pollConfigs.length).toBeGreaterThan(polls + 2));
    expect(triaged()).toHaveLength(2);

    // A finished session frees a slot; its issue is not prepared again.
    harness.sessions.set("prepare-local:7", {
      ...harness.sessions.get("prepare-local:7"),
      status: "idle",
    });
    await vi.waitFor(() => expect(triaged()).toEqual(["local:7", "local:8", "local:9"]));
    expect(harness.dispatch.mock.calls.some(([command]) => command === "issue.start")).toBe(false);
    harness.service.dispose();
  });

  it("surfaces excluded candidates in plan(), status(), and autopilot.updated even when available is 0", async () => {
    const cwd = makeProjectDir();
    const kernel = createKernel();
    const updates: AutopilotStatus[] = [];
    kernel.events.on(AUTOPILOT_UPDATED_TOPIC, (payload) => {
      updates.push(payload as AutopilotStatus);
    });

    const excludedItems = [
      {
        key: "github:101",
        title: "#101 Expired claim",
        reason: "unreleased_claim",
        message: "认领锁已过期但未释放（持有者：alice）",
        data: {
          issueId: "github:101",
          providerId: "github",
          key: "101",
          title: "Expired claim",
          priority: "high",
          detail: { expired: true, holder: "alice" },
          action: {
            kind: "release_claim",
            command: "issue.release",
            params: { cwd, id: "github:101", force: true },
          },
        },
      },
      ...Array.from({ length: 24 }, (_, idx) => {
        const num = 200 + idx;
        return {
          key: `github:${num}`,
          title: `#${num} Blocked ${num}`,
          reason: "blocked_dependency",
          message: `存在未关闭的前置依赖：#${num + 100}`,
          data: {
            issueId: `github:${num}`,
            providerId: "github",
            key: String(num),
            title: `Blocked ${num}`,
          },
        };
      }),
    ];

    let eligibleItems: Array<{ key: string; title: string; data: Record<string, unknown> }> = [];
    kernel.contributions.add(
      "automation.source",
      {
        id: "issue",
        title: "Issues",
        description: "Issue board source",
        scope: "project",
        poll: async () => ({
          items: eligibleItems,
          excluded: excludedItems,
        }),
      },
      "issue-board",
    );

    const store = createMemoryAutopilotStore();
    kernel.services.register("store", { autopilot: store } as unknown as Store);
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: () => {} } as unknown as UnattendedService,
    });
    const sessionsMap = new Map<string, SessionSummary>();
    const service = new AutopilotService(kernel, {
      sessions: {
        getSession: (id: string) => sessionsMap.get(id),
        updateSession: async () => ({}) as SessionSummary,
        archiveSession: async () => ({}) as SessionSummary,
        prompt: async () => {},
      },
      unattended: { set: async () => ({}) as never },
      automations: { list: () => [], setEnabled: async () => ({}) as never },
      dispatchCommand: async () => {
        sessionsMap.set("sess-1", {
          id: "sess-1",
          cwd,
          status: "running",
          metadata: { issueId: "github:100" },
        } as unknown as SessionSummary);
        return { ok: true, sessionId: "sess-1" };
      },
      hasCommand: () => true,
      getLanguage: () => "zh-CN",
      refillCheckIntervalMs: 0,
      deliveryReconcileIntervalMs: 0,
      issueWatchIntervalMs: 0,
      stallCheckIntervalMs: 0,
    });

    // 1. plan() returns excluded candidates even when available === 0
    const plan = await service.plan({ cwd, batchSize: 2 });
    expect(plan.available).toBe(0);
    expect(plan.candidates).toEqual([]);
    expect(plan.excluded).toHaveLength(25);
    expect(plan.excluded[0]).toEqual({
      issueId: "github:101",
      title: "Expired claim",
      priority: "high",
      reason: "unreleased_claim",
      message: "认领锁已过期但未释放（持有者：alice）",
      detail: { expired: true, holder: "alice" },
      action: {
        kind: "release_claim",
        command: "issue.release",
        params: { cwd, id: "github:101", force: true },
      },
    });

    // 2. When a run is active, status() & autopilot.updated carry them too
    eligibleItems = [
      {
        key: "github:100",
        title: "#100 Ready item",
        data: {
          issueId: "github:100",
          providerId: "github",
          key: "100",
          title: "Ready item",
          ids: ["github:100"],
        },
      },
    ];
    const started = await service.start({ cwd, batchSize: 1, mode: "rolling" });
    expect(started.enabled).toBe(true);
    expect(started.excludedCandidates).toHaveLength(25);
    expect(started.excludedCandidates![0]?.issueId).toBe("github:101");

    const currentStatus = (await service.status({ cwd })) as AutopilotStatus;
    expect(currentStatus.excludedCandidates).toHaveLength(25);
    const lastEmitted = updates[updates.length - 1];
    expect(lastEmitted?.excludedCandidates).toHaveLength(25);

    service.dispose();
  });
});

describe("Autopilot interjection, explicit takeover and hand-back adoption", () => {
  it("treats plain user prompts as interjections for both external and unattended drivers and resets stall/hold state", async () => {
    for (const driver of ["external", "unattended"] as const) {
      let currentNow = 10_000;
      let issueClosed = false;
      const harness = createHarness({
        pollItems: [{ number: 1, title: "Interject issue" }],
        now: () => currentNow,
        stallThresholdMs: 1_000,
        stallCheckIntervalMs: 0,
        issueWatchIntervalMs: 0,
        onDispatch: (cmd) => {
          if (cmd === "issue.get") {
            return {
              id: "local:1",
              title: "Interject issue",
              body: "body",
              status: issueClosed ? "done" : "in_progress",
              comments: [],
            };
          }
          return undefined;
        },
      });
      const { cwd, kernel, service } = harness;
      registerBuiltinAutopilotDrivers(kernel, {
        unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
      });

      await service.start({ cwd, batchSize: 1, driver });
      await harness.flush();
      harness.unattendedSet.mockClear();

      // Trigger stall notification first
      currentNow += 2_000;
      service.checkStalledSessions();
      await harness.flush();
      const firstStall = await service.events({ cwd, after: 0, kinds: ["session_stalled"] });
      expect(firstStall.events).toHaveLength(1);

      // Put the issue on hold, then send a plain human prompt
      issueClosed = true;
      await (service as unknown as { checkIssue(id: string): Promise<void> }).checkIssue("sess-1");
      await harness.flush();

      kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
        sessionId: "sess-1",
        source: "user",
        text: "secret prompt text must not be stored",
      });
      await harness.flush();

      const status = (await service.status({ cwd })) as AutopilotStatus;
      expect(status.items[0]?.state).toBe("running");
      expect(status.takenOver).toBeUndefined();
      // Never turned off solo unattended on interjection
      expect(harness.unattendedSet).not.toHaveBeenCalled();

      const interjected = await service.events({ cwd, after: 0, kinds: ["user_interjected"] });
      expect(interjected.events).toHaveLength(1);
      expect(interjected.events[0]?.actionable).toBe(false);
      expect(interjected.events[0]?.payload).toBeUndefined();
      expect(JSON.stringify(interjected.events[0])).not.toContain("secret prompt text");

      // Stall tracking was reset and issue hold was released, so a subsequent stall window fires again
      harness.sessions.set("sess-1", {
        ...harness.sessions.get("sess-1"),
        status: "idle",
        lastActiveAt: currentNow,
      });
      currentNow += 2_000;
      service.checkStalledSessions();
      await harness.flush();
      const secondStall = await service.events({ cwd, after: 0, kinds: ["session_stalled"] });
      expect(secondStall.events).toHaveLength(2);

      // Turning off solo unattended explicitly still triggers unattended_disabled takeover for unattended driver
      if (driver === "unattended") {
        kernel.events.emit(UNATTENDED_CHANGED_TOPIC, { scope: "sess-1", on: false });
        await harness.flush();
        const afterDisable = (await service.status({ cwd })) as AutopilotStatus;
        expect(afterDisable.items[0]?.state).toBe("taken_over");
        const takeovers = await service.events({ cwd, after: 0, kinds: ["item_taken_over"] });
        expect(takeovers.events).toHaveLength(1);
        expect(takeovers.events[0]?.payload).toEqual({ reason: "unattended_disabled" });
      }

      service.dispose();
    }
  });

  it("takeoverSession turns off solo unattended once for unattended driver without duplicate event, rejects pr_open and unmanaged", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
        { number: 3, title: "Issue three" },
      ],
    });
    const { cwd, kernel, service } = harness;
    // Simulate UnattendedService emitting UNATTENDED_CHANGED_TOPIC when set(scope, on=false) is called
    harness.unattendedSet.mockImplementation(async (input: { scope?: string; on: boolean }) => {
      kernel.events.emit(UNATTENDED_CHANGED_TOPIC, { scope: input.scope, on: input.on });
      return {};
    });
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, batchSize: 3, mode: "batch", driver: "unattended" });
    await harness.flush();
    harness.unattendedSet.mockClear();

    // Move sess-2 to pr_open: pr_open counts as already settled for takeover
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-2",
      delivery: {
        sessionId: "sess-2",
        target: "auto",
        state: "delivered",
        archivable: false,
        shared: false,
        pr: { number: 20, url: "https://example.com/pr/20", state: "open" },
      },
    });
    await harness.flush();

    await expect(service.takeoverSession({ sessionId: "sess-2" })).rejects.toMatchObject({
      code: "AUTOPILOT_SESSION_NOT_MANAGED",
    });

    // Take over running sess-1
    const after = await service.takeoverSession({ sessionId: "sess-1" });
    await harness.flush();

    expect(after.items.find((i) => i.sessionId === "sess-1")?.state).toBe("taken_over");
    expect(after.takenOver?.map((i) => i.sessionId)).toEqual(["sess-1"]);
    // Only solo scope turned off, never global "all"
    expect(harness.unattendedSet).toHaveBeenCalledTimes(1);
    expect(harness.unattendedSet).toHaveBeenCalledWith({ scope: "sess-1", on: false });

    const evs = await service.events({ cwd, after: 0, kinds: ["item_taken_over"] });
    expect(evs.events).toHaveLength(1);
    expect(evs.events[0]?.payload).toEqual({ reason: "user_command" });

    // Already taken over -> rejected
    await expect(service.takeoverSession({ sessionId: "sess-1" })).rejects.toMatchObject({
      code: "AUTOPILOT_SESSION_NOT_MANAGED",
    });

    service.dispose();
  });

  it("adoptSession reattaches a taken-over session, delivers ask_pending, approval_pending and item_merged via nextEvent, and replays already-pending asks/approvals", async () => {
    let pendingAsks: Array<Record<string, unknown>> = [];
    let pendingApprovals: Array<Record<string, unknown>> = [];
    const harness = createHarness({
      pollItems: [{ number: 1, title: "Adopt issue" }],
      listPendingAsks: (sid) =>
        pendingAsks.filter((a) => !sid || a.sessionId === sid) as never,
      listPendingApprovals: (sid) =>
        pendingApprovals.filter((a) => !sid || a.sessionId === sid) as never,
      onDispatch: (cmd) => {
        if (cmd === "issue.get") return { status: "done" };
        return undefined;
      },
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, batchSize: 1, mode: "batch", driver: "external" });
    await harness.flush();

    // Take over sess-1
    await service.takeoverSession({ sessionId: "sess-1" });
    const afterTakeover = (await service.status({ cwd })) as AutopilotStatus;
    expect(afterTakeover.standby).toBe(true); // single issue exhausted after takeover

    // Restart with a second issue so AP stays running while sess-1 is taken_over
    const harness2 = createHarness({
      pollItems: [
        { number: 1, title: "Adopt issue 1" },
        { number: 2, title: "Adopt issue 2" },
      ],
      listPendingAsks: (sid) =>
        pendingAsks.filter((a) => !sid || a.sessionId === sid) as never,
      listPendingApprovals: (sid) =>
        pendingApprovals.filter((a) => !sid || a.sessionId === sid) as never,
      onDispatch: (cmd) => {
        if (cmd === "issue.get") return { status: "done" };
        return undefined;
      },
    });
    registerBuiltinAutopilotDrivers(harness2.kernel, {
      unattended: { set: harness2.unattendedSet } as unknown as UnattendedService,
    });
    await harness2.service.start({
      cwd: harness2.cwd,
      batchSize: 2,
      mode: "batch",
      driver: "external",
    });
    await harness2.flush();

    await harness2.service.takeoverSession({ sessionId: "sess-1" });
    const beforeAdopt = (await harness2.service.status({ cwd: harness2.cwd })) as AutopilotStatus;
    expect(beforeAdopt.takenOver?.map((i) => i.sessionId)).toEqual(["sess-1"]);
    const cursorBeforeAdopt = beforeAdopt.cursor;

    // Seed an already-pending ask and an already-pending userOnly approval before adoption
    pendingAsks = [
      {
        askId: "ask-pre-1",
        sessionId: "sess-1",
        title: "Need choice",
        fields: [{ name: "choice", label: "Choice", type: "single" }],
        riskLevel: "high",
        userOnly: true,
        createdAt: 500,
      },
    ];
    pendingApprovals = [
      {
        id: "appr-pre-1",
        sessionId: "sess-1",
        action: "prod_write",
        detail: { summary: "Prod mutation", userOnly: true, hardGateCategory: "remote-db-mutation" },
        createdAt: 501,
      },
    ];

    const adoptedStatus = await harness2.service.adoptSession({ sessionId: "sess-1" });
    expect(adoptedStatus.items.filter((i) => i.sessionId === "sess-1")).toHaveLength(1);
    expect(adoptedStatus.items.find((i) => i.sessionId === "sess-1")?.state).toBe("running");
    expect(adoptedStatus.takenOver).toBeUndefined();

    // Catch-up re-emitted item_reattached + pending ask_pending + pending approval_pending
    const replayed = await harness2.service.events({
      cwd: harness2.cwd,
      after: cursorBeforeAdopt,
    });
    expect(replayed.events.map((e) => e.kind)).toEqual([
      "item_reattached",
      "ask_pending",
      "approval_pending",
    ]);
    expect(replayed.events[1]?.payload).toMatchObject({
      askId: "ask-pre-1",
      requestId: "ask-pre-1",
      riskLevel: "high",
      userOnly: true,
    });
    expect(replayed.events[2]?.payload).toMatchObject({
      requestId: "appr-pre-1",
      action: "prod_write",
      userOnly: true,
      hardGateCategory: "remote-db-mutation",
    });

    // Live ask_pending, approval_pending and item_merged are delivered through nextEvent after adoption
    let cursor = replayed.cursor;

    const askWaiter = harness2.service.nextEvent({
      cwd: harness2.cwd,
      after: cursor,
      actionableOnly: true,
      timeoutMs: 2000,
    });
    harness2.kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, {
      sessionId: "sess-1",
      askId: "ask-live-1",
      fields: [{ name: "x", label: "X", type: "text" }],
      userOnly: false,
    });
    const liveAsk = await askWaiter;
    expect(liveAsk.timedOut).toBe(false);
    expect(liveAsk.events[0]?.kind).toBe("ask_pending");
    expect(liveAsk.events[0]?.payload).toMatchObject({ askId: "ask-live-1", userOnly: false });
    cursor = liveAsk.cursor;

    const apprWaiter = harness2.service.nextEvent({
      cwd: harness2.cwd,
      after: cursor,
      actionableOnly: true,
      timeoutMs: 2000,
    });
    harness2.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "sess-1",
      event: {
        type: "approval.request",
        id: "appr-live-1",
        action: "run_cmd",
        detail: { userOnly: false },
      },
    });
    const liveAppr = await apprWaiter;
    expect(liveAppr.timedOut).toBe(false);
    expect(liveAppr.events[0]?.kind).toBe("approval_pending");
    expect(liveAppr.events[0]?.payload).toMatchObject({ requestId: "appr-live-1", userOnly: false });
    cursor = liveAppr.cursor;

    const mergeWaiter = harness2.service.nextEvent({
      cwd: harness2.cwd,
      after: cursor,
      kinds: ["item_merged"],
      timeoutMs: 2000,
    });
    harness2.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        target: "auto",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 11, url: "https://example.com/pr/11", state: "merged" },
      },
    });
    const mergedEv = await mergeWaiter;
    expect(mergedEv.timedOut).toBe(false);
    expect(mergedEv.events[0]?.kind).toBe("item_merged");
    expect(mergedEv.events[0]?.sessionId).toBe("sess-1");

    service.dispose();
    harness2.service.dispose();
  });

  it("adoptSession catches up idle stall tracking and settles an already-open PR to pr_open", async () => {
    let currentNow = 20_000;
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Idle issue" },
        { number: 2, title: "Open PR issue" },
        { number: 3, title: "Keep running" },
      ],
      now: () => currentNow,
      stallThresholdMs: 1_000,
      stallCheckIntervalMs: 0,
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({ cwd, batchSize: 3, mode: "batch", driver: "external" });
    await harness.flush();
    await service.takeoverSession({ sessionId: "sess-1" });
    await service.takeoverSession({ sessionId: "sess-2" });

    // sess-1 is idle since 18_500 (already past 1000ms threshold at currentNow = 20_000)
    harness.sessions.set("sess-1", {
      ...harness.sessions.get("sess-1"),
      status: "idle",
      lastActiveAt: 18_500,
    });
    // sess-2 already opened a PR while taken over
    harness.sessions.set("sess-2", {
      ...harness.sessions.get("sess-2"),
      status: "idle",
      delivery: {
        sessionId: "sess-2",
        target: "auto",
        state: "delivered",
        archivable: false,
        shared: false,
        pr: { number: 22, url: "https://example.com/pr/22", state: "open" },
      },
    });

    await service.adoptSession({ sessionId: "sess-1" });
    service.checkStalledSessions();
    await harness.flush();
    const stalls = await service.events({ cwd, after: 0, kinds: ["session_stalled"] });
    expect(stalls.events).toHaveLength(1);
    expect(stalls.events[0]?.sessionId).toBe("sess-1");

    const afterOpenPrAdopt = await service.adoptSession({ sessionId: "sess-2" });
    expect(afterOpenPrAdopt.items.find((i) => i.sessionId === "sess-2")?.state).toBe("pr_open");
    const prOpenEvents = await service.events({ cwd, after: 0, kinds: ["pr_open"] });
    expect(prOpenEvents.events).toHaveLength(1);
    expect(prOpenEvents.events[0]?.sessionId).toBe("sess-2");

    service.dispose();
  });

  it("adoptSession rejects merged, archived, subagent, unbound, conflicting and AP-not-running without mutating items, counts or events, and is idempotent when already managed", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
      onDispatch: (cmd) => {
        if (cmd === "issue.get") return { status: "done" };
        return undefined;
      },
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    // AP not running yet -> AUTOPILOT_NOT_RUNNING
    harness.sessions.set("sess-standalone", {
      id: "sess-standalone",
      cwd,
      status: "idle",
      metadata: { issueId: "local:99" },
    });
    await expect(service.adoptSession({ sessionId: "sess-standalone" })).rejects.toMatchObject({
      code: "AUTOPILOT_NOT_RUNNING",
    });

    await service.start({ cwd, batchSize: 2, mode: "batch", driver: "external" });
    await harness.flush();

    // Idempotent when already running with live binding -> no new event
    const beforeIdem = (await service.status({ cwd })) as AutopilotStatus;
    const afterIdem = await service.adoptSession({ sessionId: "sess-1" });
    expect(afterIdem.cursor).toBe(beforeIdem.cursor);
    expect(afterIdem.progress).toEqual(beforeIdem.progress);

    // Merge sess-1
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        target: "auto",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 1, url: "https://example.com/pr/1", state: "merged" },
      },
    });
    await harness.flush();

    // Create additional invalid sessions
    harness.sessions.set("sess-archived", {
      id: "sess-archived",
      cwd,
      status: "idle",
      archived: true,
      metadata: { issueId: "local:50" },
    });
    harness.sessions.set("sess-sub", {
      id: "sess-sub",
      cwd,
      parentSessionId: "sess-2",
      status: "idle",
      metadata: { issueId: "local:51" },
    });
    harness.sessions.set("sess-no-issue", {
      id: "sess-no-issue",
      cwd,
      status: "idle",
      metadata: {},
    });
    harness.sessions.set("sess-merged-pr", {
      id: "sess-merged-pr",
      cwd,
      status: "idle",
      metadata: { issueId: "local:52" },
      delivery: {
        sessionId: "sess-merged-pr",
        target: "auto",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 52, url: "https://example.com/pr/52", state: "merged" },
      },
    });
    harness.sessions.set("sess-dup-issue", {
      id: "sess-dup-issue",
      cwd,
      status: "idle",
      metadata: { issueId: "local:2" }, // already managed by live sess-2
    });

    const snapshotBefore = (await service.status({ cwd })) as AutopilotStatus;
    const eventsBefore = await service.events({ cwd, after: 0 });

    for (const badId of [
      "sess-unknown",
      "sess-1", // merged & archived
      "sess-archived",
      "sess-sub",
      "sess-no-issue",
      "sess-merged-pr",
      "sess-dup-issue",
    ]) {
      await expect(service.adoptSession({ sessionId: badId })).rejects.toMatchObject({
        code: "AUTOPILOT_SESSION_NOT_ADOPTABLE",
      });
    }

    const snapshotAfter = (await service.status({ cwd })) as AutopilotStatus;
    const eventsAfter = await service.events({ cwd, after: 0 });
    expect(snapshotAfter.items).toEqual(snapshotBefore.items);
    expect(snapshotAfter.progress).toEqual(snapshotBefore.progress);
    expect(eventsAfter.events).toEqual(eventsBefore.events);

    // Stop AP, then verify AUTOPILOT_NOT_RUNNING for a valid session
    await service.stop({ cwd });
    await expect(service.adoptSession({ sessionId: "sess-standalone" })).rejects.toMatchObject({
      code: "AUTOPILOT_NOT_RUNNING",
    });

    service.dispose();
  });

  it("adopts an older-batch taken-over item without early or duplicate batch advance, waits during draining, and survives restart", async () => {
    const store = createMemoryAutopilotStore();
    const harness = createHarness({
      store,
      pollItems: [
        { number: 1, title: "Batch 1 issue" },
        { number: 2, title: "Batch 2 issue" },
        { number: 3, title: "Batch 3 issue" },
      ],
      onDispatch: (cmd) => {
        if (cmd === "issue.get") return { status: "done" };
        return undefined;
      },
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    // Start batch mode with confirmBatches so batch 1 completes -> awaits approval for batch 2
    await service.start({
      cwd,
      batchSize: 1,
      mode: "batch",
      confirmBatches: true,
      driver: "external",
    });
    await harness.flush();

    // Take over sess-1 (batch 1) -> batch 1 completes, batch_approval_pending emitted for batch 2
    await service.takeoverSession({ sessionId: "sess-1" });
    await harness.flush();

    const waitingApproval = (await service.status({ cwd })) as AutopilotStatus;
    expect(waitingApproval.batch).toBe(1);
    expect(waitingApproval.awaitingBatchApproval?.nextBatch).toBe(2);
    expect(waitingApproval.takenOver?.map((i) => i.sessionId)).toEqual(["sess-1"]);

    // Hand back sess-1 while pendingBatchApproval is active, then merge it -> must NOT emit duplicate batch_completed or batch_approval_pending
    await service.adoptSession({ sessionId: "sess-1" });
    await service.takeoverSession({ sessionId: "sess-1" });
    await harness.flush();

    const completedEvs = await service.events({ cwd, after: 0, kinds: ["batch_completed"] });
    const approvalEvs = await service.events({ cwd, after: 0, kinds: ["batch_approval_pending"] });
    expect(completedEvs.events).toHaveLength(1);
    expect(approvalEvs.events).toHaveLength(1);

    // Advance to batch 2; sess-1 (batch 1) is still listed in status.takenOver across batches
    await service.advanceBatch({ cwd });
    await harness.flush();

    const inBatch2 = (await service.status({ cwd })) as AutopilotStatus;
    expect(inBatch2.batch).toBe(2);
    expect(inBatch2.items.map((i) => i.sessionId)).toEqual(["sess-2"]);
    expect(inBatch2.takenOver?.map((i) => i.sessionId)).toEqual(["sess-1"]);

    // Restart while sess-1 is taken_over in batch 1 and sess-2 is running in batch 2 -> takenOver survives restart
    const restarted = createHarness({
      cwd,
      store,
      pollItems: harness.pollItems,
      onDispatch: (cmd) => {
        if (cmd === "issue.get") return { status: "done" };
        return undefined;
      },
    });
    for (const [k, v] of harness.sessions) restarted.sessions.set(k, { ...v });
    registerBuiltinAutopilotDrivers(restarted.kernel, {
      unattended: { set: restarted.unattendedSet } as unknown as UnattendedService,
    });
    await restarted.service.hydrateFromStore();
    const afterRestart = (await restarted.service.status({ cwd })) as AutopilotStatus;
    expect(afterRestart.takenOver?.map((i) => i.sessionId)).toEqual(["sess-1"]);

    // Adopt older-batch sess-1 while batch 2 sess-2 is running
    const withOldAdopted = await restarted.service.adoptSession({ sessionId: "sess-1" });
    expect(withOldAdopted.items.map((i) => i.sessionId)).toEqual(["sess-1", "sess-2"]);
    expect(withOldAdopted.takenOver).toBeUndefined();
    expect(withOldAdopted.progress.running).toBe(2);

    // Settle batch 2's sess-2 first -> batch 2 must NOT complete early while older-batch sess-1 is still running
    restarted.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-2",
      delivery: {
        sessionId: "sess-2",
        target: "auto",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 2, url: "https://example.com/pr/2", state: "merged" },
      },
    });
    await restarted.flush();
    const midStatus = (await restarted.service.status({ cwd })) as AutopilotStatus;
    expect(midStatus.batch).toBe(2);
    expect(midStatus.awaitingBatchApproval).toBeUndefined();
    expect(midStatus.items.find((i) => i.sessionId === "sess-1")?.state).toBe("running");

    // Draining waits for the adopted older-batch sess-1
    await restarted.service.stop({ cwd, afterCurrent: true });
    const drainingStatus = (await restarted.service.status({ cwd })) as AutopilotStatus;
    expect(drainingStatus.enabled).toBe(true);
    expect(drainingStatus.draining).toEqual({ remaining: 1 });

    // Once sess-1 merges, draining stops with reason "drained"
    restarted.kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        target: "auto",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 1, url: "https://example.com/pr/1", state: "merged" },
      },
    });
    await restarted.flush();
    const drainedStatus = (await restarted.service.status({ cwd })) as AutopilotStatus;
    expect(drainedStatus.enabled).toBe(false);
    expect(drainedStatus.stoppedReason).toBe("drained");

    service.dispose();
    restarted.service.dispose();
  });

  it("adopts a same-project live session without an existing item and deduplicates queuedIds and remainingCandidates", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
        { number: 3, title: "Issue three" },
      ],
    });
    const { cwd, kernel, service } = harness;
    kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: harness.unattendedSet } as unknown as UnattendedService,
    });

    await service.start({
      cwd,
      batchSize: 1,
      mode: "rolling",
      ids: ["local:1", "local:2", "local:3"],
      driver: "external",
    });
    await harness.flush();

    // User manually started a session for local:2 (which is currently queued in queuedIds)
    harness.sessions.set("sess-manual-2", {
      id: "sess-manual-2",
      cwd,
      status: "running",
      title: "Manual issue 2",
      metadata: { issueId: "local:2", issueTitle: "Issue two" },
    });

    // Adopt exceeds batchSize (1 -> 2 running) because user explicitly asked for it
    const status = await service.adoptSession({ sessionId: "sess-manual-2" });
    expect(status.items.map((i) => `${i.issueId}:${i.sessionId}:${i.state}`)).toEqual([
      "local:1:sess-1:running",
      "local:2:sess-manual-2:running",
    ]);
    expect(status.progress.running).toBe(2);
    // local:2 was removed from queuedIds so only local:3 remains queued
    expect(status.queuedCandidates?.map((c) => c.issueId)).toEqual(["local:3"]);

    // When local:1 merges, running drops from 2 to 1 (still at batchSize=1), so local:3 is NOT over-dispatched
    const startCallsBefore = harness.dispatch.mock.calls.filter(([c]) => c === "issue.start").length;
    kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, {
      sessionId: "sess-1",
      delivery: {
        sessionId: "sess-1",
        target: "auto",
        state: "delivered",
        archivable: true,
        shared: false,
        pr: { number: 1, url: "https://example.com/pr/1", state: "merged" },
      },
    });
    await harness.flush();
    const startCallsAfter = harness.dispatch.mock.calls.filter(([c]) => c === "issue.start").length;
    expect(startCallsAfter).toBe(startCallsBefore);

    service.dispose();
  });

  it("surfaces driver attach failure in adoptSession without recording item_reattached", async () => {
    const harness = createHarness({
      pollItems: [
        { number: 1, title: "Issue one" },
        { number: 2, title: "Issue two" },
      ],
    });
    const { cwd, kernel, service } = harness;
    let shouldFailAttach = false;
    kernel.contributions.add(
      "autopilot.driver",
      {
        id: "flaky",
        label: "Flaky",
        description: "Fails on demand",
        onSessionAttached: async () => {
          if (shouldFailAttach) throw new Error("driver unavailable");
        },
      },
      "test",
    );

    await service.start({ cwd, batchSize: 2, mode: "batch", driver: "flaky" });
    await harness.flush();
    await service.takeoverSession({ sessionId: "sess-1" });

    shouldFailAttach = true;
    await expect(service.adoptSession({ sessionId: "sess-1" })).rejects.toMatchObject({
      code: "AUTOPILOT_SESSION_NOT_ADOPTABLE",
    });

    const status = (await service.status({ cwd })) as AutopilotStatus;
    expect(status.items.find((i) => i.sessionId === "sess-1")?.state).toBe("failed");
    const reattached = await service.events({ cwd, after: 0, kinds: ["item_reattached"] });
    expect(reattached.events).toHaveLength(0);

    service.dispose();
  });

  it("removes an adopted issue from excludedCandidates immediately", async () => {
    const cwd = makeProjectDir();
    const kernel = createKernel();
    const sessions = new Map<string, Record<string, unknown>>();
    sessions.set("sess-manual-101", {
      id: "sess-manual-101",
      cwd,
      status: "running",
      title: "Active issue 101",
      metadata: { issueId: "github:101", issueTitle: "Active issue 101" },
    });

    kernel.contributions.add(
      "automation.source",
      {
        id: "issue",
        title: "Issues",
        description: "Test issue source",
        scope: "project",
        poll: async () => ({
          items: [
            {
              key: "local:1",
              title: "Ready issue 1",
              data: { issueId: "local:1", providerId: "local", key: "1", title: "Ready issue 1" },
            },
          ],
          excluded: [
            {
              key: "github:101",
              title: "Active issue 101",
              reason: "active_session",
              message: "已有活跃会话正在处理该需求",
              data: { issueId: "github:101", providerId: "github", key: "101", title: "Active issue 101" },
            },
            {
              key: "github:102",
              title: "Other blocked issue",
              reason: "blocked_dependency",
              message: "等待前置需求完成",
              data: { issueId: "github:102", providerId: "github", key: "102", title: "Other blocked issue" },
            },
          ],
        }),
      },
      "issue-board",
    );
    kernel.services.register("store", { autopilot: createMemoryAutopilotStore() } as unknown as Store);
    const unattendedSet = vi.fn(async () => ({}));
    registerBuiltinAutopilotDrivers(kernel, {
      unattended: { set: unattendedSet } as unknown as UnattendedService,
    });

    const service = new AutopilotService(kernel, {
      sessions: {
        getSession: (id: string) => sessions.get(id) as SessionSummary | undefined,
        updateSession: async (id: string, patch: { metadata?: Record<string, unknown> }) => {
          const cur = sessions.get(id) ?? { id, cwd, status: "idle", metadata: {} };
          const next = {
            ...cur,
            metadata: { ...((cur.metadata as Record<string, unknown>) ?? {}), ...(patch.metadata ?? {}) },
          };
          sessions.set(id, next);
          return next as unknown as SessionSummary;
        },
        archiveSession: async () => ({}) as unknown as SessionSummary,
        prompt: async () => undefined,
        listSessions: () => [...sessions.values()] as unknown as SessionSummary[],
      } as unknown as SessionService,
      unattended: { set: unattendedSet } as unknown as UnattendedService,
      automations: {
        list: () => [],
        setEnabled: async () => ({}) as unknown as AutomationRecord,
      } as unknown as AutomationService,
      dispatchCommand: async (command) => {
        if (command === "issue.start") {
          sessions.set("sess-1", { id: "sess-1", cwd, status: "running", metadata: {} });
          return { ok: true, sessionId: "sess-1" };
        }
        return { ok: true };
      },
      getLanguage: () => "zh-CN",
      hasCommand: () => true,
      stallCheckIntervalMs: 0,
      deliveryReconcileIntervalMs: 0,
      refillCheckIntervalMs: 0,
      issueWatchIntervalMs: 0,
    });

    const started = await service.start({ cwd, batchSize: 1, mode: "rolling", driver: "external" });
    expect(started.excludedCandidates?.map((c) => c.issueId)).toEqual(["github:101", "github:102"]);

    const adopted = await service.adoptSession({ sessionId: "sess-manual-101" });
    expect(adopted.items.map((i) => i.issueId)).toContain("github:101");
    expect(adopted.excludedCandidates?.map((c) => c.issueId)).toEqual(["github:102"]);

    service.dispose();
  });
});
