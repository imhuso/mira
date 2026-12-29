import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { createKernel } from "@mira/kernel";
import type {
  AutopilotEventQuery,
  AutopilotEventRecord,
  AutopilotItemRecord,
  AutopilotRunRecord,
  AutopilotStore,
  Store,
} from "@mira/store-api";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  type AutomationSourceExcludedItem,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBuiltinAutopilotDrivers } from "../src/autopilot/autopilot-driver.ts";
import {
  AutopilotService,
  type AutopilotStartInput,
  type AutopilotStatus,
} from "../src/autopilot/autopilot-service.ts";
import { resolveCanonicalProjectRoot } from "../src/mira-config.ts";
import type { SessionSummary } from "../src/session-service.ts";
import {
  SESSION_DELIVERY_CHANGED_TOPIC,
  SESSION_UPDATED_TOPIC,
} from "../src/session-service.ts";
import { SESSION_ASK_RESOLVED_TOPIC } from "../src/session-activity.ts";
import { SESSION_ASK_REQUEST_TOPIC, type PendingAskView } from "../src/tools/ask-tool.ts";

class MemoryStore implements AutopilotStore {
  readonly runs = new Map<string, AutopilotRunRecord>();
  readonly items = new Map<string, AutopilotItemRecord>();
  readonly events: AutopilotEventRecord[] = [];

  async saveRun(record: AutopilotRunRecord) {
    this.runs.set(record.cwd, { ...record });
  }
  async getRun(cwd: string) {
    return this.runs.get(cwd);
  }
  async listRuns() {
    return [...this.runs.values()];
  }
  async saveItem(record: AutopilotItemRecord) {
    this.items.set(`${record.cwd}:${record.batch}:${record.issueId}`, { ...record });
  }
  async deleteItem(cwd: string, batch: number, issueId: string) {
    return this.items.delete(`${cwd}:${batch}:${issueId}`) ? 1 : 0;
  }
  async listItems(cwd: string, batch?: number) {
    return [...this.items.values()].filter(
      (item) => item.cwd === cwd && (batch === undefined || item.batch === batch),
    );
  }
  async deleteItems(cwd: string) {
    let removed = 0;
    for (const [key, item] of this.items) {
      if (item.cwd === cwd && this.items.delete(key)) removed += 1;
    }
    return removed;
  }
  async appendEvent(input: Omit<AutopilotEventRecord, "seq">) {
    const record: AutopilotEventRecord = { seq: this.events.length + 1, ...input };
    this.events.push(record);
    return record;
  }
  async listEvents(cwd: string, options?: AutopilotEventQuery) {
    return this.events.filter((ev) => ev.cwd === cwd && ev.seq > (options?.after ?? 0));
  }
  async latestEventSeq(cwd: string) {
    return this.events.findLast((ev) => ev.cwd === cwd)?.seq ?? 0;
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function createHarness(options: { readonly refillCheckIntervalMs?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-hosting-"));
  const cwd = resolveCanonicalProjectRoot(dir);
  const kernel = createKernel();
  const store = new MemoryStore();
  kernel.services.register("store", { autopilot: store } as unknown as Store, "core");
  const sessions = new Map<string, SessionSummary>();
  const asks: PendingAskView[] = [];
  const dispatchResults = new Map<string, unknown>();
  const pool: string[] = [];
  const excluded: AutomationSourceExcludedItem[] = [];
  const state = { clock: 1_000, maxTotalRunning: 0, queueHoldAt: 0, queued: 0, pollFails: false };

  kernel.contributions.add(
    COMMAND_CONTRIBUTION_POINT,
    {
      id: "issue.start",
      domain: "issue",
      action: "start",
      description: "stub",
      inputSchema: { type: "object" },
      handler: async () => ({}),
    },
    "test",
  );
  kernel.contributions.add(
    AUTOMATION_SOURCE_CONTRIBUTION_POINT,
    {
      id: "issue",
      title: "Issues",
      poll: async () => {
        if (state.pollFails) throw new Error("offline");
        return {
          items: pool.map((key) => ({ key, title: key, data: { issueId: key, title: key } })),
          excluded,
        };
      },
    },
    "test",
  );
  const unattended = {
    set: async () => ({ state: {}, status: {}, unblockedCount: 0 }) as never,
  };
  registerBuiltinAutopilotDrivers(kernel, { unattended });
  const service = new AutopilotService(kernel, {
    sessions: {
      getSession: (id) => sessions.get(id),
      listSessions: () => [...sessions.values()],
      listPendingApprovals: () => [],
      updateSession: async (id) => sessions.get(id)!,
      archiveSession: async (id) => sessions.get(id)!,
      prompt: async () => ({}) as never,
    },
    asks: { listPending: (sid) => asks.filter((ask) => !sid || ask.sessionId === sid) },
    unattended,
    automations: { list: () => [], setEnabled: async () => ({}) as never },
    notifications: { notify: async () => ({}) as never },
    configService: {
      getEffectiveConfig: () =>
        ({
          autopilot: {
            maxTotalRunning: state.maxTotalRunning,
            queueHoldAt: state.queueHoldAt,
            queueResumeAt: 0,
          },
        }) as never,
    },
    getAgentQueue: () => ({ queued: state.queued, inUse: 0, limit: 1 }),
    dispatchCommand: async (command, args) => {
      if (command === "issue.list") return { issues: [] };
      if (command !== "issue.start") return {};
      const issueId = (args.ids as string[])[0]!;
      if (dispatchResults.has(issueId)) return dispatchResults.get(issueId);
      const id = `s-${issueId.replace(":", "-")}`;
      sessions.set(id, {
        id,
        runtimeId: "stub",
        permissionMode: "default",
        permissionSource: "settings",
        cwd,
        projectCwd: cwd,
        status: "running",
        createdAt: state.clock,
        lastActiveAt: state.clock,
        metadata: { issueId },
      } as SessionSummary);
      return { ok: true, sessionIds: [id], actions: [{ sessionId: id }] };
    },
    hasCommand: (id) => id === "issue.start" || id === "issue.list",
    getLanguage: () => "en",
    now: () => state.clock,
    stallThresholdMs: 60_000,
    stallCheckIntervalMs: 0,
    deliveryReconcileIntervalMs: 0,
    refillCheckIntervalMs: options.refillCheckIntervalMs ?? 0,
    issueWatchIntervalMs: 0,
  });
  cleanups.push(() => {
    service.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const status = async () => (await service.status({ cwd })) as AutopilotStatus;
  const patch = (issueId: string, changes: Partial<SessionSummary>): SessionSummary => {
    const id = `s-${issueId.replace(":", "-")}`;
    const next = { ...sessions.get(id)!, ...changes } as SessionSummary;
    sessions.set(id, next);
    return next;
  };
  return {
    patch,
    async close(issueId: string) {
      kernel.events.emit(SESSION_UPDATED_TOPIC, patch(issueId, { archived: true, status: "idle" }));
      await settle();
    },
    setPr(issueId: string, prState: "open" | "merged") {
      const sessionId = `s-${issueId.replace(":", "-")}`;
      const delivery = {
        sessionId,
        state: "delivered",
        pr: { number: 7, state: prState },
      } as unknown as NonNullable<SessionSummary["delivery"]>;
      patch(issueId, { delivery });
      kernel.events.emit(SESSION_DELIVERY_CHANGED_TOPIC, { sessionId, delivery });
    },
    cwd,
    kernel,
    store,
    service,
    sessions,
    asks,
    dispatchResults,
    pool,
    excluded,
    state,
    status,
    start: (input: Omit<AutopilotStartInput, "cwd">) =>
      service.start({ cwd, driver: "external", ...input }),
    item: async (issueId: string) => (await status()).items.find((i) => i.issueId === issueId)!,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await nextTick();
  }
}

function outcome(state: string, summary: string, source = "reported") {
  return { state, summary, source, reportedAt: 1 } as unknown as SessionSummary["outcome"];
}

describe("autopilot hosting status", () => {
  it("summarises only a reported outcome: first line, redacted and shortened", async () => {
    const h = createHarness();
    await h.start({ ids: ["local:1", "local:2"], batchSize: 2 });
    const secret = `ghp_${"a1B2".repeat(9)}`;
    h.patch("local:1", {
      status: "idle",
      outcome: outcome("can_close", `Fixed with ${secret} ${"x".repeat(300)}\nsecond line`),
    });
    h.patch("local:2", { status: "idle", outcome: outcome("can_close", "Guessed", "derived") });
    await h.close("local:1");
    await h.close("local:2");

    const reported = (await h.item("local:1")).resultSummary!;
    expect(reported.startsWith("Fixed with ")).toBe(true);
    expect(reported).not.toContain(secret);
    expect(reported).not.toContain("second line");
    expect(reported).toHaveLength(160);
    expect(reported.endsWith("…")).toBe(true);
    expect(await h.item("local:2")).not.toHaveProperty("resultSummary");
  });

  it("exposes activity only while running, without tool names or session content", async () => {
    const h = createHarness();
    await h.start({ ids: ["local:1"], batchSize: 1 });
    h.patch("local:1", {
      activity: {
        state: "tool",
        since: 2_000,
        lastEventAt: 2_500,
        toolName: "secret_tool",
        detail: "cat /etc/private-thing",
      } as unknown as SessionSummary["activity"],
    });

    const running = await h.item("local:1");
    expect(running.lastActivityAt).toBe(2_500);
    expect(running.currentActivity).toBeTruthy();
    expect(running.currentActivity).not.toMatch(/secret_tool|private-thing/);
    expect(running).not.toHaveProperty("resultSummary");

    h.patch("local:1", { outcome: outcome("can_close", "Done") });
    await h.close("local:1");
    const finished = await h.item("local:1");
    expect(finished).not.toHaveProperty("currentActivity");
    expect(finished).not.toHaveProperty("lastActivityAt");
  });

  it("orders start, wait, resume, PR and finish without repeating waits", async () => {
    const h = createHarness();
    // A second issue keeps the run going while the first waits for its PR to merge.
    await h.start({ ids: ["local:1", "local:2"], batchSize: 1 });
    const sessionId = "s-local-1";
    const ask: PendingAskView = {
      askId: "a1",
      sessionId,
      title: "Pick one",
      fields: [],
      createdAt: 2_000,
      userOnly: true,
    };

    h.state.clock = 2_000;
    h.asks.push(ask);
    h.kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, ask);
    await settle();
    h.state.clock = 2_500;
    h.kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, ask);
    await settle();
    h.state.clock = 3_000;
    h.asks.length = 0;
    h.kernel.events.emit(SESSION_ASK_RESOLVED_TOPIC, { sessionId, askId: "a1" });
    await settle();

    h.state.clock = 4_000;
    h.setPr("local:1", "open");
    await settle();
    const open = await h.item("local:1");
    expect(open.state).toBe("pr_open");
    expect(open.timeline?.map((e) => e.kind)).toEqual([
      "started",
      "waiting",
      "resumed",
      "pr_opened",
    ]);

    h.state.clock = 5_000;
    h.patch("local:1", { status: "idle", outcome: outcome("done", "Shipped") });
    h.setPr("local:1", "merged");
    await settle();
    expect((await h.item("local:1")).timeline).toEqual([
      { kind: "started", at: 1_000 },
      { kind: "waiting", at: 2_000 },
      { kind: "resumed", at: 3_000 },
      { kind: "pr_opened", at: 4_000 },
      { kind: "pr_merged", at: 5_000 },
      { kind: "finished", at: 5_000 },
    ]);
  });

  it("omits the start of an item stored without one", async () => {
    const h = createHarness();
    await h.store.saveRun({
      cwd: h.cwd,
      enabled: true,
      mode: "rolling",
      batchSize: 1,
      currentBatch: 1,
      idsOnly: true,
      driverId: "external",
      pausedAutomationIds: [],
      consecutiveHighFailureBatches: 0,
      createdAt: 1,
      updatedAt: 1,
    } as AutopilotRunRecord);
    await h.store.saveItem({
      cwd: h.cwd,
      batch: 1,
      issueId: "local:1",
      title: "old",
      state: "merged",
      finishedAt: 900,
      createdAt: 1,
      updatedAt: 900,
    } as unknown as AutopilotItemRecord);
    await h.service.hydrateFromStore();

    expect((await h.item("local:1")).timeline).toEqual([{ kind: "finished", at: 900 }]);
  });

  it("counts delivered and taken-over apart, and not a session closed without a result", async () => {
    const h = createHarness();
    await h.start({ ids: ["local:1", "local:2", "local:3"], batchSize: 3 });
    h.patch("local:1", { status: "idle", outcome: outcome("can_close", "Done") });
    await h.close("local:1");
    await h.close("local:2");
    await h.service.takeoverSession({ sessionId: "s-local-3" });

    expect((await h.status()).progress).toMatchObject({ done: 3, delivered: 1, takenOver: 1 });
  });

  it("explains dependency and claim skips, one entry per free slot", async () => {
    const h = createHarness();
    h.pool.push("local:1", "local:2");
    h.dispatchResults.set("local:1", {
      ok: false,
      skipped: true,
      skipReason: "blocked_by_dependencies",
      blockers: [{ id: "local:9" }],
    });
    h.dispatchResults.set("local:2", { ok: false, skipped: true, skipReason: "already_claimed" });
    await h.start({ batchSize: 3 });
    await settle();

    expect((await h.status()).emptySlots).toEqual([
      { reason: "dependency", issueId: "local:1", blockedBy: ["local:9"] },
      { reason: "claimed", issueId: "local:2" },
      { reason: "no_candidates" },
    ]);
  });

  it("explains candidates the source excluded", async () => {
    const h = createHarness();
    h.excluded.push(
      {
        key: "local:3",
        title: "dep",
        reason: "blocked_dependency",
        message: "blocked",
        data: { issueId: "local:3", detail: { blockers: [{ id: "local:8" }] } },
      },
      {
        key: "local:4",
        title: "held",
        reason: "active_session",
        message: "held",
        data: { issueId: "local:4" },
      },
    );
    h.pool.push("local:1");
    await h.start({ batchSize: 3 });
    await settle();

    expect((await h.status()).emptySlots).toEqual([
      { reason: "dependency", issueId: "local:3", blockedBy: ["local:8"] },
      { reason: "claimed", issueId: "local:4" },
    ]);
  });

  it("reports slots past the delivery target as target_reached", async () => {
    const h = createHarness();
    await h.start({ ids: ["local:1", "local:2"], batchSize: 3, target: 1 });
    await settle();

    expect((await h.status()).emptySlots).toEqual([
      { reason: "target_reached" },
      { reason: "target_reached" },
    ]);
  });

  it("names the user wait and the batch gate in batch mode", async () => {
    const h = createHarness();
    await h.start({ ids: ["local:1", "local:2", "local:3"], batchSize: 3, mode: "batch" });
    h.patch("local:2", { status: "idle", outcome: outcome("can_close", "Done") });
    await h.close("local:2");
    expect((await h.status()).emptySlots).toEqual([{ reason: "awaiting_batch" }]);

    const ask: PendingAskView = {
      askId: "a1",
      sessionId: "s-local-1",
      title: "Pick one",
      fields: [],
      createdAt: 2_000,
      userOnly: true,
    };
    h.asks.push(ask);
    h.kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, ask);
    await settle();
    expect((await h.status()).emptySlots).toEqual([
      { reason: "awaiting_user", issueId: "local:1" },
      { reason: "awaiting_batch" },
    ]);
  });

  it("reports queue_hold when the global limit blocks dispatch", async () => {
    const h = createHarness();
    h.state.queueHoldAt = 1;
    h.state.queued = 5;
    await h.start({ ids: ["local:1", "local:2"], batchSize: 2 });
    await settle();

    // A held queue still lets one issue through, so only the second slot waits.
    expect((await h.status()).emptySlots).toEqual([{ reason: "queue_hold" }]);
  });

  describe("runs limited to explicit ids", () => {
    const limited = async (outside: string[]) => {
      const h = createHarness();
      h.pool.push("local:1", "local:2", ...outside);
      await h.start({ ids: ["local:1", "local:2"], batchSize: 3 });
      await settle();
      h.patch("local:2", { outcome: outcome("can_close", "Done") });
      await h.close("local:2");
      return h;
    };

    it("tells an exhausted limit apart and counts ready issues outside it", async () => {
      const h = await limited(["local:3", "local:4"]);
      const status = await h.status();
      expect(status.emptySlots).toEqual([
        { reason: "scope_exhausted" },
        { reason: "scope_exhausted" },
      ]);
      expect(status.issueScope).toEqual({ outsideReady: 2 });
      // Still "beyond the target", which this run does not have.
      expect(status.progress).toMatchObject({ remaining: 0, outOfScope: 0 });
      expect([...h.sessions.keys()]).toEqual(["s-local-1", "s-local-2"]);
    });

    it("keeps the cause after intake is paused and resumed", async () => {
      const h = await limited(["local:3"]);
      await h.service.stop({ cwd: h.cwd, afterCurrent: true });
      await h.service.resume({ cwd: h.cwd });
      await settle();
      const status = await h.status();
      expect(status.emptySlots?.[0]).toEqual({ reason: "scope_exhausted" });
      expect(status.issueScope).toEqual({ outsideReady: 1 });
    });

    it("reports no_candidates when nothing is ready outside the limit or without one", async () => {
      const h = await limited([]);
      expect((await h.status()).emptySlots?.[0]).toEqual({ reason: "no_candidates" });
      expect((await h.status()).issueScope).toEqual({ outsideReady: 0 });

      const all = createHarness();
      all.pool.push("local:1");
      await all.start({ batchSize: 2 });
      await settle();
      expect((await all.status()).emptySlots).toEqual([{ reason: "no_candidates" }]);
      expect((await all.status()).issueScope).toBeUndefined();
    });

    it("does not claim there is nothing outside when the board cannot be read", async () => {
      const h = createHarness();
      h.state.pollFails = true;
      await h.start({ ids: ["local:1"], batchSize: 2 });
      await settle();
      expect((await h.status()).emptySlots).toEqual([{ reason: "scope_exhausted" }]);
      expect((await h.status()).issueScope).toEqual({});
    });

    it("refreshes the outside count while slots stay free", async () => {
      const h = createHarness({ refillCheckIntervalMs: 10 });
      await h.start({ ids: ["local:1"], batchSize: 2 });
      await settle();
      expect((await h.status()).issueScope).toEqual({ outsideReady: 0 });
      h.pool.push("local:3");
      await vi.waitFor(async () =>
        expect((await h.status()).issueScope).toEqual({ outsideReady: 1 }),
      );
      expect(h.sessions.has("s-local-3")).toBe(false);
    });

    it("widens to all issues and keeps managing the session in flight", async () => {
      const h = await limited(["local:3", "local:4", "local:5"]);
      const before = await h.status();
      const widened = await h.service.clearScope({ cwd: h.cwd });
      expect(widened.issueScope).toBeUndefined();
      expect(widened.progress.remaining).toBe(3);
      await settle();

      const status = await h.status();
      expect(status.driverEpoch).toBe(before.driverEpoch);
      expect(await h.item("local:1")).toMatchObject({ state: "running", sessionId: "s-local-1" });
      expect(status.progress).toMatchObject({ done: 1, running: 3, remaining: 1 });
      expect(h.store.runs.get(h.cwd)?.idsOnly).toBeUndefined();

      // Settling the original session is still noticed, and its slot goes to a board issue.
      h.patch("local:1", { outcome: outcome("can_close", "Done") });
      await h.close("local:1");
      expect((await h.item("local:1")).state).toBe("completed");
      expect((await h.item("local:5")).state).toBe("running");
    });

    it("leaves intake paused when widened while finishing up", async () => {
      const h = await limited(["local:3"]);
      await h.service.stop({ cwd: h.cwd, afterCurrent: true });
      await h.service.clearScope({ cwd: h.cwd });
      await settle();
      expect((await h.status()).draining).toEqual({ remaining: 1 });
      expect(h.sessions.has("s-local-3")).toBe(false);
      await h.service.resume({ cwd: h.cwd });
      await settle();
      expect(h.sessions.has("s-local-3")).toBe(true);
    });

    it("rejects widening when Autopilot is not running", async () => {
      const h = createHarness();
      await expect(h.service.clearScope({ cwd: h.cwd })).rejects.toMatchObject({
        code: "AUTOPILOT_NOT_RUNNING",
      });
    });
  });

  it("names the options a repeated start did not apply and how to apply them", async () => {
    const h = createHarness();
    h.pool.push("local:1", "local:2");
    await h.start({ ids: ["local:1"], batchSize: 2 });
    await settle();

    const changed = await h.start({
      ids: ["local:2"],
      batchSize: 3,
      target: 5,
      mode: "batch",
      confirmBatches: true,
    });
    expect(changed.alreadyRunning).toBe(true);
    expect(changed.driverSwitched).toBeUndefined();
    expect(changed.ignoredOptions?.map((entry) => entry.option)).toEqual([
      "target",
      "batchSize",
      "ids",
      "mode",
      "confirmBatches",
    ]);
    expect(changed.message).toContain("--target 5");
    expect(changed.message).toContain("--batchSize 3");
    expect(changed.message).toContain("--afterCurrent");
    expect(changed).toMatchObject({ batchSize: 2, mode: "rolling" });

    // No ids does not mean "all issues" for a run that is already limited.
    const bare = await h.start({});
    expect(bare.ignoredOptions).toBeUndefined();
    expect(bare.message).toContain("mira autopilot clear-scope");

    const same = await h.start({ ids: ["local:1"], batchSize: 2, mode: "rolling" });
    expect(same.alreadyRunning).toBeUndefined();
    expect(same.message).toBeUndefined();
  });
});
