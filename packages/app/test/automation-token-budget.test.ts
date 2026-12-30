import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import type {
  AutomationQuery,
  AutomationRecord,
  AutomationRunRecord,
  AutomationRunStatus,
  AutomationSeenRecord,
  AutomationStore,
  Store,
} from "@mira/store-api";
import { GLOBAL_AUTOMATION_BUDGET_ID } from "@mira/store-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppError,
  type AutomationBudgetSnapshot,
  type AutomationClock,
  AutomationService,
  ChannelService,
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  NOTIFICATION_SERVICE_NAME,
  NotificationService,
  normalizeAutomationPolicy,
  parseMiraConfig,
  SESSION_EVENT_TOPIC,
  SessionService,
} from "../src/index.ts";

class FakeClock implements AutomationClock {
  private currentMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, { dueAt: number; fn: () => void }>();

  constructor(initialMs: number) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setNow(ms: number): void {
    this.currentMs = ms;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.set(id, { dueAt: this.currentMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(id: ReturnType<typeof setTimeout>): void {
    this.timers.delete(id as unknown as number);
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestDue = Infinity;
      for (const [id, t] of this.timers) {
        if (t.dueAt <= target && t.dueAt < earliestDue) {
          earliestDue = t.dueAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) {
        this.currentMs = target;
        break;
      }
      const timer = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = Math.max(this.currentMs, timer.dueAt);
      timer.fn();
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

function createMemoryStore(): Store & { readonly automations: AutomationStore } {
  const kvMap = new Map<string, unknown>();
  const autos = new Map<string, AutomationRecord>();
  const runs = new Map<string, AutomationRunRecord>();
  const seen = new Map<string, AutomationSeenRecord>();
  const tokenDays = new Map<string, number>();
  const tokenBreakdowns = new Map<
    string,
    { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
  >();

  const automations: AutomationStore = {
    async upsert(record) {
      autos.set(record.id, record);
    },
    async get(id) {
      return autos.get(id);
    },
    async list(query?: AutomationQuery) {
      return Array.from(autos.values()).filter((a) => {
        if (
          query?.projectId !== undefined &&
          (a.scope.kind !== "project" || a.scope.projectId !== query.projectId)
        ) {
          return false;
        }
        if (query?.enabled !== undefined && a.enabled !== query.enabled) {
          return false;
        }
        return true;
      });
    },
    async delete(id) {
      for (const [rid, r] of runs) {
        if (r.automationId === id) runs.delete(rid);
      }
      for (const [k, s] of seen) {
        if (s.automationId === id) seen.delete(k);
      }
      for (const k of tokenDays.keys()) {
        if (k.startsWith(`${id}::`)) tokenDays.delete(k);
      }
      return autos.delete(id);
    },
    async upsertRun(run) {
      runs.set(run.id, run);
    },
    async getRun(runId) {
      return runs.get(runId);
    },
    async listRuns(automationId, options) {
      const limit = options?.limit ?? 50;
      return Array.from(runs.values())
        .filter((r) => r.automationId === automationId)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, limit);
    },
    async pruneRuns(automationId, keepCount) {
      const list = Array.from(runs.values())
        .filter((r) => r.automationId === automationId)
        .sort((a, b) => b.startedAt - a.startedAt);
      let removed = 0;
      for (const r of list.slice(keepCount)) {
        runs.delete(r.id);
        removed++;
      }
      return removed;
    },
    async countRunsSince(automationId, sinceMs, statuses?: readonly AutomationRunStatus[]) {
      return Array.from(runs.values()).filter(
        (r) =>
          r.automationId === automationId &&
          r.startedAt >= sinceMs &&
          (!statuses || statuses.includes(r.status)),
      ).length;
    },
    async hasSeen(automationId, itemKey) {
      return seen.has(`${automationId}::${itemKey}`);
    },
    async listSeen(automationId) {
      return Array.from(seen.values()).filter((s) => s.automationId === automationId);
    },
    async markSeen(record) {
      seen.set(`${record.automationId}::${record.itemKey}`, record);
    },
    async deleteSeen(automationId, itemKey) {
      if (itemKey !== undefined) {
        return seen.delete(`${automationId}::${itemKey}`) ? 1 : 0;
      }
      let n = 0;
      for (const [k, s] of seen) {
        if (s.automationId === automationId) {
          seen.delete(k);
          n++;
        }
      }
      return n;
    },
    async addDailyTokens(automationId, day, deltaTokens, breakdown) {
      const delta = Math.max(0, Math.floor(deltaTokens));
      const key = `${automationId}::${day}`;
      const next = (tokenDays.get(key) ?? 0) + delta;
      if (delta > 0) {
        tokenDays.set(key, next);
      }
      const prevBd = tokenBreakdowns.get(key) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      const nextBd = {
        inputTokens: prevBd.inputTokens + Math.max(0, Math.floor(breakdown?.inputTokens ?? 0)),
        outputTokens: prevBd.outputTokens + Math.max(0, Math.floor(breakdown?.outputTokens ?? 0)),
        cacheReadTokens:
          prevBd.cacheReadTokens + Math.max(0, Math.floor(breakdown?.cacheReadTokens ?? 0)),
        cacheWriteTokens:
          prevBd.cacheWriteTokens + Math.max(0, Math.floor(breakdown?.cacheWriteTokens ?? 0)),
      };
      tokenBreakdowns.set(key, nextBd);
      return tokenDays.get(key) ?? 0;
    },
    async getDailyTokens(automationId, day) {
      return tokenDays.get(`${automationId}::${day}`) ?? 0;
    },
    async listDailyTokens(day) {
      const suffix = `::${day}`;
      const out: Record<string, number> = {};
      for (const [k, v] of tokenDays) {
        if (k.endsWith(suffix)) {
          out[k.slice(0, k.length - suffix.length)] = v;
        }
      }
      return out;
    },
    async getDailyTokenUsage(automationId, day) {
      const key = `${automationId}::${day}`;
      return {
        tokens: tokenDays.get(key) ?? 0,
        breakdown: tokenBreakdowns.get(key) ?? {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
    },
    async listDailyTokenUsage(day) {
      const suffix = `::${day}`;
      const out: Record<
        string,
        {
          tokens: number;
          breakdown: {
            inputTokens: number;
            outputTokens: number;
            cacheReadTokens: number;
            cacheWriteTokens: number;
          };
        }
      > = {};
      for (const [k, v] of tokenDays) {
        if (k.endsWith(suffix)) {
          const id = k.slice(0, k.length - suffix.length);
          out[id] = {
            tokens: v,
            breakdown: tokenBreakdowns.get(k) ?? {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          };
        }
      }
      return out;
    },
  };

  return {
    kv: {
      async get<T>(key: string) {
        return kvMap.get(key) as T | undefined;
      },
      async set<T>(key: string, val: T) {
        kvMap.set(key, val);
      },
      async delete(key: string) {
        return kvMap.delete(key);
      },
      async list(prefix?: string) {
        return Array.from(kvMap.keys()).filter((k) => !prefix || k.startsWith(prefix));
      },
    },
    events: {
      async append(ev) {
        return {
          id: ev.id ?? "ev_1",
          seq: 1,
          timestamp: ev.timestamp ?? Date.now(),
          type: ev.type,
          ...(ev.streamId !== undefined ? { streamId: ev.streamId } : {}),
          payload: ev.payload,
        };
      },
      async read() {
        return [];
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    automations,
    async close() {},
  };
}

interface ControlledPromptOptions {
  onPrompt?: (ctx: {
    runtimeSessionId: string;
    emit: (ev: RuntimeEvent) => void;
    finish: (reason?: "done" | "aborted" | "error") => void;
    isAborted: () => boolean;
  }) => Promise<void> | void;
  onAbort?: (runtimeSessionId: string) => void;
}

function createControlledStubRuntime(options: ControlledPromptOptions = {}): AgentRuntime {
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: true,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  let counter = 0;

  return {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [{ id: "stub-model", name: "Stub", provider: "stub", contextWindow: 32_768 }];
    },
    async createSession(): Promise<RuntimeSession> {
      const rtId = `rt_${++counter}`;
      let aborted = false;
      let finishTurn: ((reason?: "done" | "aborted" | "error") => void) | undefined;

      return {
        ref: { runtimeId: "stub", sessionId: rtId },
        async *prompt(input): AsyncIterable<RuntimeEvent> {
          // The follow-up asking for a missing report is not the work being budgeted.
          if (/没有汇报结果|without a reported result/.test(input.text)) {
            yield { type: "turn.end", reason: "done" };
            return;
          }
          const queue: RuntimeEvent[] = [];
          let doneReason: "done" | "aborted" | "error" | undefined;
          let wake: (() => void) | undefined;

          const notify = () => {
            const fn = wake;
            wake = undefined;
            fn?.();
          };

          finishTurn = (reason = "done") => {
            if (doneReason) return;
            doneReason = reason;
            notify();
          };

          if (options.onPrompt) {
            void Promise.resolve(
              options.onPrompt({
                runtimeSessionId: rtId,
                emit: (ev) => {
                  queue.push(ev);
                  notify();
                },
                finish: (reason = "done") => finishTurn?.(reason),
                isAborted: () => aborted,
              }),
            );
          } else {
            queue.push({ type: "text.delta", text: "ok" });
            doneReason = "done";
          }

          while (true) {
            while (queue.length > 0) {
              yield queue.shift()!;
            }
            if (aborted) {
              yield { type: "turn.end", reason: "aborted" };
              return;
            }
            if (doneReason) {
              yield { type: "turn.end", reason: doneReason };
              return;
            }
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        },
        async abort() {
          aborted = true;
          options.onAbort?.(rtId);
          finishTurn?.("aborted");
        },
        async respond() {},
        async setModel() {},
        async dispose() {
          aborted = true;
          finishTurn?.("aborted");
        },
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupHarness(options: {
  initialTimeIso?: string;
  runtime?: AgentRuntime;
  globalMaxTokensPerDay?: number;
  budgetWeights?: { cacheRead?: number; cacheWrite?: number };
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-budget-"));
  tempDirs.push(tmpDir);

  const initialMs = new Date(options.initialTimeIso ?? "2026-12-06T10:00:00").getTime();
  const clock = new FakeClock(initialMs);
  const kernel = createKernel();
  const store = createMemoryStore();
  kernel.services.register("store", store);

  const runtime = options.runtime ?? createControlledStubRuntime();
  kernel.contributions.add(RUNTIME_POINT, runtime, "stub");
  kernel.services.register("runtime", runtime);

  const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
  configStore.write({
    runtime: "stub",
    models: { default: "stub/stub-model" },
    ...(options.globalMaxTokensPerDay !== undefined ||
    options.budgetWeights !== undefined
      ? {
          automations: {
            ...(options.globalMaxTokensPerDay !== undefined
              ? { maxTokensPerDay: options.globalMaxTokensPerDay }
              : {}),
            ...(options.budgetWeights !== undefined
              ? { budgetWeights: options.budgetWeights }
              : {}),
          },
        }
      : {}),
  });
  kernel.services.register("mira.config.store", configStore);

  const channels = new ChannelService(kernel);
  kernel.services.register("channels", channels);
  const notifications = new NotificationService({ kernel, channels });
  const notifySpy = vi.spyOn(notifications, "notify");
  kernel.services.register(NOTIFICATION_SERVICE_NAME, notifications);

  const models = new ModelService(kernel, { configStore });
  const sessions = new SessionService(kernel);
  const automations = new AutomationService(kernel, sessions, {
    clock,
    configStore,
    getDefaultCwd: async () => tmpDir,
  });
  kernel.services.register("automations", automations);
  const router = new CoreRpcRouter(kernel, sessions, models, undefined, {
    headless: true,
  });

  return {
    tmpDir,
    clock,
    kernel,
    store,
    configStore,
    sessions,
    automations,
    router,
    notifySpy,
  };
}

describe("Automation Token Budget", () => {
  it("1. computes weighted tokens (input + output + cacheWrite*1.25 + cacheRead*0.1, excluding reasoning) and reflects in automation.budget", async () => {
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit, finish }) => {
        emit({
          type: "usage",
          tokens: {
            inputTokens: 400,
            outputTokens: 150,
            cacheWriteTokens: 250,
            reasoningTokens: 200,
            cacheReadTokens: 9000,
          },
        });
        emit({ type: "text.delta", text: "done" });
        finish("done");
      },
    });
    const { router, automations } = setupHarness({ runtime });
    try {
      const created = (await router.dispatch("automation.create", {
        name: "Metering Check",
        manual: true,
        cwd: os.tmpdir(),
        prompt: "Count tokens",
        model: "stub/stub-model",
        policy: { maxTokensPerDay: 5000 },
      })) as AutomationRecord;

      const run = (await router.dispatch("automation.run", {
        id: created.id,
      })) as AutomationRunRecord;

      expect(run.status).toBe("ok");
      // round(400 + 150 + 250 * 1.25 + 9000 * 0.1) = 1763 (reasoningTokens=200 not double-counted)
      expect(run.tokens).toBe(1763);
      expect(run.cacheReadTokens).toBe(9000);

      const budget = (await router.dispatch("automation.budget", {
        id: created.id,
      })) as AutomationBudgetSnapshot;
      expect(budget.global.used).toBe(1763);
      expect(budget.automations).toMatchObject([
        {
          id: created.id,
          name: "Metering Check",
          used: 1763,
          limit: 5000,
          warnRatio: 0.8,
          paused: false,
          breakdown: {
            inputTokens: 400,
            outputTokens: 150,
            cacheReadTokens: 9000,
            cacheWriteTokens: 250,
          },
        },
      ]);
    } finally {
      automations.dispose();
    }
  });

  it("2. attributes child and grandchild subagent usage to parent automation run via AgentService", async () => {
    const childParentMap = new Map<string, string>();
    let releasePrompt: (() => void) | undefined;
    const runtime = createControlledStubRuntime({
      onPrompt: async ({ finish }) => {
        await new Promise<void>((r) => {
          releasePrompt = r;
        });
        finish("done");
      },
    });

    const { kernel, sessions, router, automations } = setupHarness({ runtime });
    vi.spyOn(router.agents, "getByChildSessionId").mockImplementation((childSessionId) => {
      const parentSessionId = childParentMap.get(childSessionId);
      return parentSessionId
        ? ({ parentSessionId } as ReturnType<typeof router.agents.getByChildSessionId>)
        : undefined;
    });

    try {
      const created = (await router.dispatch("automation.create", {
        name: "Team Subagent Attribution",
        manual: true,
        prompt: "Delegate work",
        model: "stub/stub-model",
      })) as AutomationRecord;

      const runPromise = automations.runNow(created.id, { wait: true });

      // Wait until the root session has entered prompt()
      let rootSessionId: string | undefined;
      for (let i = 0; i < 60 && (!rootSessionId || !releasePrompt); i++) {
        const active = sessions.listSessions()[0];
        if (active) rootSessionId = active.id;
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(rootSessionId).toBeDefined();
      expect(releasePrompt).toBeDefined();

      // Wire child -> root and grandchild -> child, plus an unrelated session
      childParentMap.set("sess_child_1", rootSessionId!);
      childParentMap.set("sess_grandchild_1", "sess_child_1");

      // Root usage: 300
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: rootSessionId!,
        event: {
          type: "usage",
          tokens: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 1000 },
        },
      });
      // Child usage: 500
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "sess_child_1",
        event: {
          type: "usage",
          tokens: { inputTokens: 300, outputTokens: 200, cacheReadTokens: 2000 },
        },
      });
      // Grandchild usage: 700
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "sess_grandchild_1",
        event: {
          type: "usage",
          tokens: { inputTokens: 400, reasoningTokens: 300, cacheReadTokens: 500 },
        },
      });
      // Unrelated session usage: ignored
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "sess_unrelated",
        event: {
          type: "usage",
          tokens: { inputTokens: 9999, outputTokens: 9999 },
        },
      });

      releasePrompt?.();
      const finishedRun = await runPromise;

      expect(finishedRun.status).toBe("ok");
      // Root: 200+100+100=400, Child: 300+200+200=700, Grandchild: 400+50=450 (reasoning not added) => 1550
      expect(finishedRun.tokens).toBe(1550);
      expect(finishedRun.cacheReadTokens).toBe(3500);

      const budget = await automations.getBudget(created.id);
      expect(budget.automations[0]?.used).toBe(1550);
      expect(budget.global.used).toBe(1550);
    } finally {
      automations.dispose();
    }
  });

  it("3. aborts sessions on per-run token budget exceeded once, sets budget_run_exceeded, and increments failures", async () => {
    const abortedRtSessions: string[] = [];
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit }) => {
        // Two usage events that both cross maxTokensPerRun=1000 to verify single-trigger guard
        emit({
          type: "usage",
          tokens: { inputTokens: 800, outputTokens: 400 },
        });
        emit({
          type: "usage",
          tokens: { inputTokens: 500, outputTokens: 200 },
        });
      },
      onAbort: (rtId) => {
        abortedRtSessions.push(rtId);
      },
    });

    const { router, automations, notifySpy } = setupHarness({ runtime });
    try {
      const created = (await router.dispatch("automation.create", {
        name: "Run Cap Guard",
        manual: true,
        prompt: "Long loop",
        model: "stub/stub-model",
        policy: { maxTokensPerRun: 1000, maxConsecutiveFailures: 3 },
      })) as AutomationRecord;

      const run = (await router.dispatch("automation.run", {
        id: created.id,
      })) as AutomationRunRecord;

      expect(run.status).toBe("error");
      expect(run.error).toBe("budget_run_exceeded");
      expect(abortedRtSessions).toHaveLength(1);

      const afterAuto = automations.get(created.id)!;
      expect(afterAuto.state.consecutiveFailures).toBe(1);
      // Notification fired exactly once for this run
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      automations.dispose();
    }
  });

  it("4. enforces daily token limit on both schedule (skipped: budget_exceeded) and manual (AppError), setting pausedReason=budget while allowing in-flight run to finish", async () => {
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit, finish }) => {
        // Exceeds daily limit of 1000 in a single run, but has no per-run cap -> allowed to finish!
        emit({
          type: "usage",
          tokens: { inputTokens: 900, outputTokens: 300 },
        });
        emit({ type: "text.delta", text: "completed cleanly" });
        finish("done");
      },
    });

    const { clock, router, automations } = setupHarness({ runtime });
    try {
      const created = (await router.dispatch("automation.create", {
        name: "Daily Cap Task",
        every: "10m",
        prompt: "Work",
        model: "stub/stub-model",
        policy: { maxTokensPerDay: 1000 },
      })) as AutomationRecord;

      // In-flight run crosses daily budget (1200 >= 1000) and is allowed to complete with status=ok
      const firstRun = await automations.runNow(created.id, { wait: true });
      expect(firstRun.status).toBe("ok");
      expect(firstRun.tokens).toBe(1200);

      // Scheduled tick: recorded as skipped with skipReason = "budget_exceeded", pausedReason = "budget"
      clock.setNow(clock.now() + 10 * 60_000 + 1000);
      await automations.tick();
      await new Promise((r) => setTimeout(r, 15));

      const runs = await automations.listRuns(created.id, { limit: 5 });
      expect(runs[0]?.status).toBe("skipped");
      expect(runs[0]?.skipReason).toBe("budget_exceeded");
      expect(automations.get(created.id)?.state.pausedReason).toBe("budget");

      // Manual run: throws AppError with reason = "budget_exceeded"
      let caught: unknown;
      try {
        await router.dispatch("automation.run", { id: created.id });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      const appErr = caught as AppError;
      expect(appErr.code).toBe("AUTOMATION_BUDGET_EXCEEDED");
      expect(appErr.data?.reason).toBe("budget_exceeded");
    } finally {
      automations.dispose();
    }
  });

  it("5. enforces global automations.maxTokensPerDay across multiple automations", async () => {
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit, finish }) => {
        emit({
          type: "usage",
          tokens: { inputTokens: 500, outputTokens: 200 },
        });
        finish("done");
      },
    });

    const { clock, router, automations } = setupHarness({
      runtime,
      globalMaxTokensPerDay: 1200,
    });
    try {
      const autoA = (await router.dispatch("automation.create", {
        name: "Auto A",
        every: "10m",
        prompt: "Task A",
        model: "stub/stub-model",
      })) as AutomationRecord;
      const autoB = (await router.dispatch("automation.create", {
        name: "Auto B",
        every: "10m",
        prompt: "Task B",
        model: "stub/stub-model",
      })) as AutomationRecord;

      // A uses 700, B uses 700 -> global total = 1400 >= 1200
      const runA1 = await automations.runNow(autoA.id, { wait: true });
      const runB1 = await automations.runNow(autoB.id, { wait: true });
      expect(runA1.status).toBe("ok");
      expect(runB1.status).toBe("ok");

      const budget = await automations.getBudget();
      expect(budget.global).toMatchObject({ used: 1400, limit: 1200 });

      // Both A and B are now blocked by global cap
      await expect(router.dispatch("automation.run", { id: autoA.id })).rejects.toMatchObject({
        code: "AUTOMATION_BUDGET_EXCEEDED",
        data: { reason: "budget_exceeded", scope: "global" },
      });
      await expect(router.dispatch("automation.run", { id: autoB.id })).rejects.toMatchObject({
        code: "AUTOMATION_BUDGET_EXCEEDED",
        data: { reason: "budget_exceeded", scope: "global" },
      });

      // Scheduled tick also skips both with budget_exceeded
      clock.setNow(clock.now() + 10 * 60_000 + 1000);
      await automations.tick();
      await new Promise((r) => setTimeout(r, 15));
      const runsA = await automations.listRuns(autoA.id, { limit: 2 });
      const runsB = await automations.listRuns(autoB.id, { limit: 2 });
      expect(runsA[0]?.skipReason).toBe("budget_exceeded");
      expect(runsB[0]?.skipReason).toBe("budget_exceeded");
    } finally {
      automations.dispose();
    }
  });

  it("6. auto-recovers pausedReason=budget after local midnight while preserving manual and failures pauses", async () => {
    let shouldFail = false;
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit, finish }) => {
        if (shouldFail) {
          throw new Error("boom");
        }
        emit({ type: "usage", tokens: { inputTokens: 1200, outputTokens: 0 } });
        finish("done");
      },
    });

    const { clock, store, router, automations } = setupHarness({
      initialTimeIso: "2026-12-06T23:50:00",
      runtime,
    });
    try {
      const budgetAuto = (await router.dispatch("automation.create", {
        name: "Budget Paused",
        every: "15m",
        prompt: "Run",
        model: "stub/stub-model",
        policy: { maxTokensPerDay: 1000 },
      })) as AutomationRecord;

      const manualAuto = (await router.dispatch("automation.create", {
        name: "Manual Disabled",
        every: "15m",
        prompt: "Run",
        model: "stub/stub-model",
      })) as AutomationRecord;
      await router.dispatch("automation.disable", { id: manualAuto.id });

      const failureAuto = (await router.dispatch("automation.create", {
        name: "Failure Paused",
        every: "15m",
        prompt: "Run",
        model: "stub/stub-model",
        policy: { maxConsecutiveFailures: 1 },
      })) as AutomationRecord;

      // Trigger budget pause on budgetAuto on 2026-12-06
      await store.automations.addDailyTokens(budgetAuto.id, "2026-12-06", 1500);
      await store.automations.addDailyTokens(GLOBAL_AUTOMATION_BUDGET_ID, "2026-12-06", 1500);
      await expect(router.dispatch("automation.run", { id: budgetAuto.id })).rejects.toThrow();

      // Trigger failure pause on failureAuto
      shouldFail = true;
      const failedRun = await automations.runNow(failureAuto.id, { wait: true });
      expect(failedRun.status).toBe("error");
      shouldFail = false;

      expect(automations.get(budgetAuto.id)?.state.pausedReason).toBe("budget");
      expect(automations.get(manualAuto.id)?.state.pausedReason).toBe("manual");
      expect(automations.get(failureAuto.id)?.state.pausedReason).toBe("failures");

      // Advance clock past local midnight into 2026-12-07 00:06:00 and run scheduler tick
      clock.setNow(new Date("2026-12-07T00:06:00").getTime());
      await automations.tick();

      // Budget pause is cleared; manual and failures remain untouched
      expect(automations.get(budgetAuto.id)?.state.pausedReason).toBeUndefined();
      expect(
        automations.get(budgetAuto.id)?.state.enabledChanges?.map((c) => [c.enabled, c.source]),
      ).toEqual([
        [true, "budget"],
        [false, "budget"],
      ]);
      expect(automations.get(manualAuto.id)?.state.pausedReason).toBe("manual");
      expect(automations.get(manualAuto.id)?.enabled).toBe(false);
      expect(automations.get(failureAuto.id)?.state.pausedReason).toBe("failures");
      expect(automations.get(failureAuto.id)?.enabled).toBe(false);
    } finally {
      automations.dispose();
    }
  });

  it("7. emits 80% warning notification at most once per day and does not repeat on further usage", async () => {
    let step = 0;
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit, finish }) => {
        step += 1;
        if (step === 1) {
          // 500 / 1000 = 50% (< 80%): no warning
          emit({ type: "usage", tokens: { inputTokens: 500, outputTokens: 0 } });
          // +350 => 850 / 1000 = 85% (>= 80%): warning #1
          emit({ type: "usage", tokens: { inputTokens: 350, outputTokens: 0 } });
          // +100 => 950 / 1000 = 95%: must NOT warn again
          emit({ type: "usage", tokens: { inputTokens: 100, outputTokens: 0 } });
        } else {
          emit({ type: "usage", tokens: { inputTokens: 20, outputTokens: 0 } });
        }
        finish("done");
      },
    });

    const { router, automations, notifySpy } = setupHarness({ runtime });
    try {
      const created = (await router.dispatch("automation.create", {
        name: "Warn Once Task",
        manual: true,
        prompt: "Work",
        model: "stub/stub-model",
        policy: { maxTokensPerDay: 1000 },
      })) as AutomationRecord;

      const budgetWarnings = () =>
        notifySpy.mock.calls.filter(
          ([input]) =>
            (input as { readonly source?: string } | undefined)?.source ===
            "automation",
        );

      await automations.runNow(created.id, { wait: true });
      expect(budgetWarnings()).toHaveLength(1);

      // Another run still under 1000 (950 + 20 = 970) does not warn again
      await automations.runNow(created.id, { wait: true });
      expect(budgetWarnings()).toHaveLength(1);
    } finally {
      automations.dispose();
    }
  });

  it("9. warns and ignores invalid config/policy values, and supports policy-only automation.update", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const parsedCfg = parseMiraConfig("automations:\n  maxTokensPerDay: -50\n");
    expect(parsedCfg.automations).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("automations.maxTokensPerDay"),
    );

    warnSpy.mockClear();
    const policy = normalizeAutomationPolicy({
      maxTokensPerRun: 0,
      maxTokensPerDay: Number.NaN,
      budgetWarnRatio: 1.5,
    });
    expect(policy.maxTokensPerRun).toBeUndefined();
    expect(policy.maxTokensPerDay).toBeUndefined();
    expect(policy.budgetWarnRatio).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(3);

    const { router, automations } = setupHarness();
    try {
      const created = (await router.dispatch("automation.create", {
        name: "Policy Update Target",
        manual: true,
        command: "automation.status",
        args: {},
        policy: { maxTokensPerRun: 2500.9, budgetWarnRatio: 0.75 },
      })) as AutomationRecord;
      expect(created.policy.maxTokensPerRun).toBe(2500);
      expect(created.policy.budgetWarnRatio).toBe(0.75);

      // Update policy alone without passing --command
      const updated = (await router.dispatch("automation.update", {
        id: created.id,
        policy: { maxTokensPerDay: 9000, maxTokensPerRun: null },
      })) as AutomationRecord;
      expect(updated.policy.maxTokensPerRun).toBeUndefined();
      expect(updated.policy.maxTokensPerDay).toBe(9000);
      expect(updated.policy.budgetWarnRatio).toBe(0.75);
    } finally {
      automations.dispose();
    }
  });

  it("9. triggers per-run abort when weighted cacheReadTokens pushes total over maxTokensPerRun", async () => {
    const abortedRtSessions: string[] = [];
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit }) => {
        // 100 + 100 + 20_000 * 0.1 = 2200 >= 1000
        emit({
          type: "usage",
          tokens: { inputTokens: 100, outputTokens: 100, cacheReadTokens: 20_000 },
        });
      },
      onAbort: (rtId) => abortedRtSessions.push(rtId),
    });
    const { router, automations } = setupHarness({ runtime });
    try {
      const created = (await router.dispatch("automation.create", {
        name: "CacheRead Per-Run Cap",
        manual: true,
        cwd: os.tmpdir(),
        prompt: "Heavy cache read",
        model: "stub/stub-model",
        policy: { maxTokensPerRun: 1000 },
      })) as AutomationRecord;

      const run = await automations.runNow(created.id, { wait: true });
      expect(run.status).toBe("error");
      expect(run.error).toBe("budget_run_exceeded");
      expect(run.tokens).toBe(2200);
      expect(abortedRtSessions.length).toBe(1);
    } finally {
      automations.dispose();
    }
  });

  it("10. does not double-count reasoningTokens and accumulates daily limit using weighted tokens", async () => {
    const runtime = createControlledStubRuntime({
      onPrompt: ({ emit, finish }) => {
        // 100 + 500 (includes 300 reasoning) + 400*1.25 + 1000*0.1 = 1200
        emit({
          type: "usage",
          tokens: {
            inputTokens: 100,
            outputTokens: 500,
            reasoningTokens: 300,
            cacheWriteTokens: 400,
            cacheReadTokens: 1000,
          },
        });
        finish("done");
      },
    });
    const { router, automations } = setupHarness({ runtime });
    try {
      const created = (await router.dispatch("automation.create", {
        name: "Reasoning & Daily Weighted Cap",
        manual: true,
        cwd: os.tmpdir(),
        prompt: "Run once",
        model: "stub/stub-model",
        policy: { maxTokensPerDay: 1200 },
      })) as AutomationRecord;

      const run = await automations.runNow(created.id, { wait: true });
      expect(run.status).toBe("ok");
      expect(run.tokens).toBe(1200);

      // Daily limit (1200) is now reached via weighted tokens
      await expect(router.dispatch("automation.run", { id: created.id })).rejects.toMatchObject({
        code: "AUTOMATION_BUDGET_EXCEEDED",
        data: { reason: "budget_exceeded", scope: "automation" },
      });
    } finally {
      automations.dispose();
    }
  });

  it("11. warns and falls back to defaults for invalid automations.budgetWeights fields", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cfg = parseMiraConfig(`
automations:
  budgetWeights:
    cacheRead: -0.5
    cacheWrite: invalid
`);
      expect(cfg.automations?.budgetWeights).toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();

      const partial = parseMiraConfig(`
automations:
  budgetWeights:
    cacheRead: 0.2
    cacheWrite: .nan
`);
      expect(partial.automations?.budgetWeights).toEqual({
        cacheRead: 0.2,
      });

      // Consumer (AutomationService) fills missing/partial budgetWeights with defaults (0.1 / 1.25)
      const runtime = createControlledStubRuntime({
        onPrompt: ({ emit, finish }) => {
          // 1000 * 0.2 + 400 * 1.25 = 200 + 500 = 700
          emit({
            type: "usage",
            tokens: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 1000,
              cacheWriteTokens: 400,
            },
          });
          finish("done");
        },
      });
      const { router, automations } = setupHarness({
        runtime,
        budgetWeights: partial.automations?.budgetWeights,
      });
      try {
        const created = (await router.dispatch("automation.create", {
          name: "Partial Weights Check",
          manual: true,
          cwd: os.tmpdir(),
          prompt: "Check weights",
          model: "stub/stub-model",
        })) as AutomationRecord;
        await automations.runNow(created.id, { wait: true });
        const budget = (await router.dispatch("automation.budget", {
          id: created.id,
        })) as AutomationBudgetSnapshot;
        expect(budget.weights).toEqual({ cacheRead: 0.2, cacheWrite: 1.25 });
        expect(budget.global.used).toBe(700);
      } finally {
        automations.dispose();
      }
    } finally {
      warnSpy.mockRestore();
    }
  });
});
