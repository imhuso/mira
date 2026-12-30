import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel, RUNTIME_POINT } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  PLUGIN_NOTIFICATION_TOPIC,
  type PluginNotificationPayload,
} from "@mira/ui-api";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import type {
  AutomationDailyTokenUsage,
  AutomationQuery,
  AutomationRecord,
  AutomationRunRecord,
  AutomationRunStatus,
  AutomationSeenRecord,
  AutomationStore,
  Store,
} from "@mira/store-api";
import { describe, expect, it, vi } from "vitest";
import {
  AppError,
  AUTOMATION_RUN_FINISHED_TOPIC,
  type AutomationClock,
  AutomationService,
  ChannelService,
  COMPLETED_ONCE_RETENTION_MS,
  CoreRpcRouter,
  computeNextRuns,
  isCompletedOnceAutomation,
  MiraConfigStore,
  ModelService,
  NOTIFICATION_SERVICE_NAME,
  NotificationService,
  parseDurationToSeconds,
  SESSION_UPDATED_TOPIC,
  SessionService,
} from "../src/index.ts";
import { createCoreAutomationToolProvider } from "../src/tools/automation-tool.ts";

describe("automation launch options", () => {
  async function withRouter(
    capabilities: Partial<RuntimeCapabilities>,
    run: (h: {
      readonly kernel: Kernel;
      readonly router: CoreRpcRouter;
      readonly sessions: SessionService;
      readonly cwd: string;
    }) => Promise<void>,
  ): Promise<void> {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-launch-"));
    const store = createMemoryStore();
    const kernel = createKernel();
    const stub = createStubRuntime({ capabilities });
    kernel.services.register("store", store);
    kernel.contributions.add(RUNTIME_POINT, stub, "stub");
    kernel.services.register("runtime", stub);
    const configStore = new MiraConfigStore(path.join(cwd, "config.yml"));
    configStore.write({ runtime: "stub" });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, new ModelService(kernel, { configStore }));
    try {
      await run({ kernel, router, sessions, cwd });
    } finally {
      router.automations.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
      await store.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }

  const base = { name: "Launch", manual: true, prompt: "go", model: "stub/stub-model" };

  it("stores, merges and passes launch options to the new session", async () => {
    await withRouter({}, async ({ router, sessions, cwd }) => {
      const { id } = (await router.dispatch("automation.create", {
        ...base,
        cwd,
        teamMode: true,
      })) as { id: string };
      await router.dispatch("automation.update", { id, shape: "delegate" });
      expect(router.automations.get(id)?.action).toMatchObject({
        prompt: "go",
        launch: { teamMode: true, shape: "delegate" },
      });

      const createSession = vi.spyOn(sessions, "createSession");
      const run = await router.automations.runNow(id, { wait: true });
      expect(run.status).toBe("ok");
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({ teamMode: true, shape: "delegate" }),
      );

      // Without launch options nothing is passed, so the project default applies.
      const plain = (await router.dispatch("automation.create", { ...base, cwd })) as {
        id: string;
      };
      await router.automations.runNow(plain.id, { wait: true });
      expect(createSession.mock.lastCall?.[0]).not.toHaveProperty("teamMode");
    });
  });

  it("rejects invalid launch options and launch options on a reused session", async () => {
    await withRouter({}, async ({ router, cwd }) => {
      const cases: readonly (readonly [Record<string, unknown>, RegExp])[] = [
        [{ teamMode: "yes" }, /teamMode/],
        [{ rigor: "low" }, /rigor/],
        [{ shape: "crowd" }, /shape/],
        [{ teamMode: true, reuseSession: "s1" }, /only apply to a new session/],
        [{ action: { kind: "prompt", prompt: "go", launch: { shape: "crowd" } } }, /shape/],
      ];
      for (const [bad, message] of cases) {
        await expect(
          router.dispatch("automation.create", { ...base, cwd, ...bad }),
        ).rejects.toThrow(message);
      }
      expect(router.automations.list()).toHaveLength(0);
    });
  });

  it("fails the run instead of dropping team mode when the runtime cannot lead a team", async () => {
    await withRouter({ inProcessTools: false, mcp: false }, async ({ router, sessions, cwd }) => {
      const { id } = (await router.dispatch("automation.create", {
        ...base,
        cwd,
        teamMode: true,
      })) as { id: string };
      const run = await router.automations.runNow(id, { wait: true });
      expect(run.status).toBe("error");
      expect(run.error).toContain("cannot run team mode");
      expect(sessions.listSessions()).toHaveLength(0);
    });
  });

  it("shows launch options on the approval card for the model tool", async () => {
    await withRouter({}, async ({ kernel, router, sessions, cwd }) => {
      const session = await sessions.createSession({ cwd });
      const approve = vi
        .spyOn(sessions, "requestInteractiveApproval")
        .mockResolvedValue({ kind: "allow" });
      const { id } = (await router.dispatch("automation.create", { ...base, cwd })) as {
        id: string;
      };
      const result = await createCoreAutomationToolProvider(kernel).callTool(
        { id: "call", name: "automation", arguments: { action: "update", id, teamMode: true } },
        { metadata: { sessionId: session.id } },
      );
      expect(result.isError).toBeFalsy();
      expect(approve.mock.lastCall?.[1].detail).toMatchObject({ teamMode: "on" });
      expect(router.automations.get(id)?.action).toMatchObject({
        prompt: "go",
        launch: { teamMode: true },
      });
    });
  });
});

/** Registers a project-scoped automation source as a plugin would (no built-in id fallback). */
function registerProjectSource(
  kernel: ReturnType<typeof createKernel>,
  id: string,
  owner = "github-issues",
  items: readonly { key: string; title: string; data: Record<string, unknown> }[] = [],
): void {
  kernel.contributions.add(
    "automation.source",
    {
      id,
      title: id,
      description: id,
      scope: "project",
      configSchema: undefined,
      poll: async () => ({ items }),
    },
    owner,
  );
}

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

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.set(id, { dueAt: this.currentMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(id: ReturnType<typeof setTimeout>): void {
    this.timers.delete(id as unknown as number);
  }

  setNow(ms: number): void {
    this.currentMs = ms;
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
      // Flush microtasks so async handlers can settle
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

interface StubRuntimeOptions {
  readonly capabilities?: Partial<RuntimeCapabilities>;
  readonly mode?: "ok" | "fail" | "hang";
  readonly onAbort?: () => void;
  readonly onPrompt?: (text: string) => void;
}

function createStubRuntime(options: StubRuntimeOptions = {}): AgentRuntime {
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
    ...options.capabilities,
  };
  let n = 0;
  return {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [
        {
          id: "stub-model",
          name: "Stub Model",
          provider: "stub",
          contextWindow: 8192,
        },
      ];
    },
    async createSession(): Promise<RuntimeSession> {
      const id = `stub-${++n}`;
      let releaseHang: (() => void) | undefined;
      let isAborted = false;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(input): AsyncIterable<RuntimeEvent> {
          options.onPrompt?.(input.text);
          if (options.mode === "fail") {
            throw new Error("Simulated model failure");
          }
          if (options.mode === "hang") {
            if (!isAborted) {
              await new Promise<void>((resolve) => {
                releaseHang = resolve;
              });
            }
            yield { type: "turn.end", reason: "aborted" };
            return;
          }
          yield { type: "text.delta", text: "automation ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {
          isAborted = true;
          options.onAbort?.();
          releaseHang?.();
        },
        async respond() {},
        async setModel() {},
        async dispose() {
          isAborted = true;
          releaseHang?.();
        },
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
}

function createMemoryStore(): Store & { readonly automations: AutomationStore } {
  const kvMap = new Map<string, unknown>();
  const autos = new Map<string, AutomationRecord>();
  const runs = new Map<string, AutomationRunRecord>();
  const seen = new Map<string, AutomationSeenRecord>();
  const tokenDays = new Map<string, AutomationDailyTokenUsage>();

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
      const inputDelta = Math.max(0, Math.floor(breakdown?.inputTokens ?? 0));
      const outputDelta = Math.max(0, Math.floor(breakdown?.outputTokens ?? 0));
      const cacheReadDelta = Math.max(0, Math.floor(breakdown?.cacheReadTokens ?? 0));
      const cacheWriteDelta = Math.max(0, Math.floor(breakdown?.cacheWriteTokens ?? 0));
      const key = `${automationId}::${day}`;
      const prev = tokenDays.get(key) ?? {
        tokens: 0,
        breakdown: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
      tokenDays.set(key, {
        tokens: prev.tokens + delta,
        breakdown: {
          inputTokens: prev.breakdown.inputTokens + inputDelta,
          outputTokens: prev.breakdown.outputTokens + outputDelta,
          cacheReadTokens: prev.breakdown.cacheReadTokens + cacheReadDelta,
          cacheWriteTokens: prev.breakdown.cacheWriteTokens + cacheWriteDelta,
        },
      });
      return tokenDays.get(key)?.tokens ?? 0;
    },
    async getDailyTokens(automationId, day) {
      return tokenDays.get(`${automationId}::${day}`)?.tokens ?? 0;
    },
    async listDailyTokens(day) {
      const suffix = `::${day}`;
      const out: Record<string, number> = {};
      for (const [k, v] of tokenDays) {
        if (k.endsWith(suffix)) {
          out[k.slice(0, k.length - suffix.length)] = v.tokens;
        }
      }
      return out;
    },
    async getDailyTokenUsage(automationId, day) {
      return (
        tokenDays.get(`${automationId}::${day}`) ?? {
          tokens: 0,
          breakdown: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        }
      );
    },
    async listDailyTokenUsage(day) {
      const suffix = `::${day}`;
      const out: Record<string, AutomationDailyTokenUsage> = {};
      for (const [k, v] of tokenDays) {
        if (k.endsWith(suffix)) {
          out[k.slice(0, k.length - suffix.length)] = v;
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
      async set<T>(key: string, value: T) {
        kvMap.set(key, value);
      },
      async delete(key: string) {
        return kvMap.delete(key);
      },
      async list(prefix?: string) {
        return Array.from(kvMap.keys()).filter((k) => (prefix ? k.startsWith(prefix) : true));
      },
    },
    events: {
      async append(e) {
        return {
          seq: 1,
          id: e.id ?? "ev_1",
          type: e.type,
          timestamp: e.timestamp ?? Date.now(),
          ...(e.streamId ? { streamId: e.streamId } : {}),
          payload: e.payload,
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

describe("P1 AutomationService & AutomationStore", () => {
  it("computes cron next runs accurately with timezone and parses duration strings", () => {
    // 2026-01-05 is Monday, 08:00:00 UTC
    const baseMs = Date.UTC(2026, 0, 5, 8, 0, 0);
    const next3 = computeNextRuns(
      { kind: "cron", expr: "0 9 * * 1-5", timezone: "UTC" },
      3,
      baseMs,
    );
    expect(next3).toEqual([
      Date.UTC(2026, 0, 5, 9, 0, 0),
      Date.UTC(2026, 0, 6, 9, 0, 0),
      Date.UTC(2026, 0, 7, 9, 0, 0),
    ]);

    expect(parseDurationToSeconds("10m")).toBe(600);
    expect(parseDurationToSeconds("2h")).toBe(7200);
    expect(parseDurationToSeconds("1d")).toBe(86400);
    expect(parseDurationToSeconds("90s")).toBe(90);
    expect(parseDurationToSeconds(120)).toBe(120);
  });

  it("idempotently migrates legacy schedule:* KV entries to SQLite automations table", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-mig-"));
    const store = createMemoryStore();
    try {
      await store.kv.set("schedule:sched_legacy01", {
        id: "sched_legacy01",
        name: "Legacy nightly",
        cwd: tmpDir,
        prompt: "Check status",
        intervalSeconds: 1800,
        enabled: true,
        model: { provider: "stub", id: "stub-model" },
        createdAt: 1_700_000_000_000,
      });

      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const sessions = new SessionService(kernel);
      const clock = new FakeClock(1_700_000_100_000);
      const service = new AutomationService(kernel, sessions, { clock });

      await service.hydrateFromStore();
      // KV entry should be deleted after migration
      expect(await store.kv.list("schedule:")).toEqual([]);
      // Automation record should exist in SQLite
      const migrated = await store.automations.get("sched_legacy01");
      expect(migrated).toBeDefined();
      expect(migrated?.name).toBe("Legacy nightly");
      expect(migrated?.trigger).toEqual({ kind: "interval", everySeconds: 1800 });
      expect(migrated?.action).toMatchObject({
        kind: "prompt",
        prompt: "Check status",
        session: "new",
        model: "stub/stub-model",
      });

      // Re-running hydrateFromStore with a re-inserted duplicate KV is idempotent
      await store.kv.set("schedule:sched_legacy01", {
        id: "sched_legacy01",
        name: "Should not overwrite",
        cwd: tmpDir,
        prompt: "Different",
        intervalSeconds: 9999,
        enabled: false,
        createdAt: 1_700_000_000_000,
      });
      await service.hydrateFromStore();
      expect(await store.kv.list("schedule:")).toEqual([]);
      expect(service.get("sched_legacy01")?.name).toBe("Legacy nightly");

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles missed triggers with catchUp=once vs catchUp=skip using fake clock", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-catchup-"));
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const sessions = new SessionService(kernel);
      const clock = new FakeClock(1_000_000);
      const service = new AutomationService(kernel, sessions, {
        clock,
        configStore,
      });
      service.start();

      const autoOnce = await service.create({
        name: "Catchup Once",
        cwd: tmpDir,
        trigger: { kind: "interval", everySeconds: 60 },
        action: { kind: "prompt", prompt: "hi", session: "new", model: "stub/stub-model" },
        policy: { catchUp: "once" },
      });
      const autoSkip = await service.create({
        name: "Catchup Skip",
        cwd: tmpDir,
        trigger: { kind: "interval", everySeconds: 60 },
        action: { kind: "prompt", prompt: "hi", session: "new", model: "stub/stub-model" },
        policy: { catchUp: "skip" },
      });

      // Jump clock forward by 10 minutes (simulating sleep / downtime)
      const finishedPromise = new Promise<void>((resolve) => {
        const unsub = kernel.events.on(AUTOMATION_RUN_FINISHED_TOPIC, (payload) => {
          const run = payload as { automationId?: string } | undefined;
          if (run?.automationId === autoOnce.id) {
            unsub();
            resolve();
          }
        });
      });
      clock.setNow(1_000_000 + 10 * 60_000);
      await service.tick(clock.now());
      await finishedPromise;

      const runsOnce = await service.listRuns(autoOnce.id);
      expect(runsOnce).toHaveLength(1);
      expect(runsOnce[0]?.trigger).toBe("catchup");
      expect(runsOnce[0]?.status).toBe("ok");

      const runsSkip = await service.listRuns(autoSkip.id);
      expect(runsSkip).toHaveLength(0);
      // Both should have nextRunAt rescheduled into the future
      expect(service.get(autoSkip.id)?.state.nextRunAt).toBeGreaterThan(clock.now());

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts session and records timeout when runTimeoutMinutes elapses", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-timeout-"));
    const store = createMemoryStore();
    try {
      let aborted = false;
      const kernel = createKernel();
      const stub = createStubRuntime({
        mode: "hang",
        onAbort: () => {
          aborted = true;
        },
      });
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const sessions = new SessionService(kernel);
      const clock = new FakeClock(5_000_000);
      const service = new AutomationService(kernel, sessions, {
        clock,
        configStore,
      });

      const auto = await service.create({
        name: "Timeout Test",
        cwd: tmpDir,
        trigger: { kind: "manual" },
        action: {
          kind: "prompt",
          prompt: "hang forever",
          session: "new",
          model: "stub/stub-model",
        },
        policy: { runTimeoutMinutes: 1 },
      });

      const runningSessionPromise = new Promise<void>((resolve) => {
        const unsub = kernel.events.on(SESSION_UPDATED_TOPIC, (payload) => {
          const s = payload as { status?: string } | undefined;
          if (s?.status === "running") {
            unsub();
            resolve();
          }
        });
      });
      const runPromise = service.runNow(auto.id, { wait: true });
      await runningSessionPromise;
      // Advance fake clock past 1 minute timeout
      await clock.advanceBy(61_000);
      const run = await runPromise;

      expect(aborted).toBe(true);
      expect(run.status).toBe("timeout");
      expect(run.error).toContain("timeout");
      expect(service.get(auto.id)?.state.consecutiveFailures).toBe(1);

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("archives a session that finished with outcome done", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-archive-"));
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const sessions = new SessionService(kernel);
      const service = new AutomationService(kernel, sessions, {
        clock: new FakeClock(5_000_000),
        configStore,
      });
      // The model reports `done` mid-turn, as report_outcome would.
      const unsub = kernel.events.on(SESSION_UPDATED_TOPIC, (payload) => {
        const s = payload as { id: string; status?: string };
        if (s.status !== "running") return;
        unsub();
        sessions.setSessionOutcome(s.id, {
          state: "done",
          summary: "nothing to release",
          source: "reported",
          updatedAt: Date.now(),
        });
      });
      const auto = await service.create({
        name: "Release check",
        cwd: tmpDir,
        trigger: { kind: "manual" },
        action: { kind: "prompt", prompt: "check", session: "new", model: "stub/stub-model" },
      });

      const run = await service.runNow(auto.id, { wait: true });

      expect(run.status).toBe("ok");
      expect(sessions.getSession(run.sessionIds[0]!)?.archived).toBe(true);

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-pauses after maxConsecutiveFailures and resets failures on re-enable", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-fail-"));
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime({ mode: "fail" });
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const sessions = new SessionService(kernel);
      const clock = new FakeClock(2_000_000);
      const service = new AutomationService(kernel, sessions, {
        clock,
        configStore,
      });

      const auto = await service.create({
        name: "Failing Task",
        cwd: tmpDir,
        trigger: { kind: "interval", everySeconds: 300 },
        action: { kind: "prompt", prompt: "fail", session: "new", model: "stub/stub-model" },
        policy: { maxConsecutiveFailures: 2 },
      });

      const run1 = await service.runNow(auto.id, { wait: true });
      expect(run1.status).toBe("error");
      expect(service.get(auto.id)?.enabled).toBe(true);
      expect(service.get(auto.id)?.state.consecutiveFailures).toBe(1);

      const run2 = await service.runNow(auto.id, { wait: true });
      expect(run2.status).toBe("error");
      expect(service.get(auto.id)?.enabled).toBe(false);
      expect(service.get(auto.id)?.state.consecutiveFailures).toBe(2);
      expect(service.get(auto.id)?.state.pausedReason).toBe("failures");

      const reenabled = await service.setEnabled(auto.id, true);
      expect(reenabled.enabled).toBe(true);
      expect(reenabled.state.consecutiveFailures).toBe(0);
      expect(reenabled.state.pausedReason).toBeUndefined();

      // Project hosting pauses with its own reason, which must reach the store.
      await service.setEnabled(auto.id, false, { source: "autopilot" });
      const stored = (await store.automations.get(auto.id))?.state;
      expect(stored?.pausedReason).toBe("autopilot");
      expect(stored?.enabledChanges?.map((c) => [c.enabled, c.source])).toEqual([
        [false, "autopilot"],
        [true, "system"],
        [false, "failures"],
      ]);
      expect(stored?.enabledChanges?.[2]?.reason).toBeTruthy();

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("records who switched an automation on or off, newest first and capped", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-audit-"));
    const store = createMemoryStore();
    const kernel = createKernel();
    kernel.services.register("store", store);
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, new ModelService(kernel, { configStore }));
    try {
      const { id } = (await router.dispatch("automation.create", {
        name: "Audited",
        every: "10m",
        prompt: "ok",
        cwd: tmpDir,
      })) as { id: string };
      const changes = async () => {
        const auto = (await router.dispatch("automation.get", { id })) as AutomationRecord;
        return auto.state.enabledChanges;
      };
      expect(await changes()).toBeUndefined();

      const desktop = { kind: "local", surface: "desktop-ui" } as const;
      const cli = { kind: "local", surface: "cli" } as const;
      const phone = { kind: "remote", surface: "mobile-ui", deviceName: "Phone" } as const;
      await router.dispatch("automation.disable", { id }, desktop);
      await router.dispatch("automation.disable", { id }, desktop);
      await router.dispatch("automation.update", { id, name: "Renamed", enabled: false }, desktop);
      await router.dispatch("automation.enable", { id, origin: "attention" }, desktop);
      await router.dispatch("automation.disable", { id }, phone);
      await router.dispatch("automation.update", { id, enabled: true }, desktop);
      await router.dispatch("schedule.disable", { id }, cli);
      await router.dispatch("schedule.enable", { id }, cli);
      await router.dispatch("automation.disable", { id, invokerSessionId: "s1" }, cli);
      expect((await changes())?.map(({ at: _at, ...rest }) => rest)).toEqual([
        { enabled: false, source: "agent", sessionId: "s1" },
        { enabled: true, source: "cli" },
        { enabled: false, source: "cli" },
        { enabled: true, source: "desktop" },
        { enabled: false, source: "mobile", actor: "Phone" },
        { enabled: true, source: "attention" },
        { enabled: false, source: "desktop" },
      ]);

      for (let i = 0; i < 15; i++) {
        await router.dispatch("automation.enable", { id }, cli);
        await router.dispatch("automation.disable", { id }, desktop);
      }
      const capped = await changes();
      expect(capped).toHaveLength(20);
      expect(capped?.[0]).toMatchObject({ enabled: false, source: "desktop" });
      expect((await store.automations.get(id))?.state.enabledChanges).toEqual(capped);
    } finally {
      router.automations.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports global pauseAll / resumeAll and automation.* RPC commands", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-rpc-"));
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);

      const created = (await router.dispatch("automation.create", {
        name: "RPC Check",
        every: "10m",
        prompt: "Reply ok",
        cwd: tmpDir,
        model: "stub/stub-model",
      })) as { id: string; enabled: boolean };
      expect(created.id).toMatch(/^auto_/);
      expect(created.enabled).toBe(true);

      // Pause all globally -> scheduled triggers skip with reason=paused
      await router.dispatch("automation.pauseAll", {});
      expect(router.automations.isPausedAll()).toBe(true);
      const skipped = await router.automations.triggerRun(created.id, {
        trigger: "schedule",
        wait: true,
      });
      expect(skipped.status).toBe("skipped");
      expect(skipped.skipReason).toBe("paused");

      // Resume all -> manual run succeeds
      await router.dispatch("automation.resumeAll", {});
      expect(router.automations.isPausedAll()).toBe(false);

      const run = (await router.dispatch("automation.run", {
        id: created.id,
      })) as { id: string; status: string; sessionIds: string[] };
      expect(run.status).toBe("ok");
      expect(run.sessionIds).toHaveLength(1);

      const runs = (await router.dispatch("automation.runs", {
        id: created.id,
        limit: 10,
      })) as Array<{ id: string; status: string }>;
      expect(runs.some((r) => r.id === run.id && r.status === "ok")).toBe(true);

      const detail = (await router.dispatch("automation.get", {
        id: created.id,
      })) as { id: string; nextRuns: number[] };
      expect(detail.nextRuns).toHaveLength(3);

      await router.dispatch("automation.remove", { id: created.id });
      const list = (await router.dispatch("automation.list", {})) as unknown[];
      expect(list).toHaveLength(0);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reconciles persisted running runs on hydrateFromStore and cancels orphaned running runs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-reconcile-"));
    const store = createMemoryStore();
    try {
      const kernel1 = createKernel();
      const stub1 = createStubRuntime();
      kernel1.services.register("store", store);
      kernel1.contributions.add(RUNTIME_POINT, stub1, "stub");
      kernel1.services.register("runtime", stub1);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const sessions1 = new SessionService(kernel1);
      const clock1 = new FakeClock(3_000_000);
      const service1 = new AutomationService(kernel1, sessions1, {
        clock: clock1,
        configStore,
      });

      const auto = await service1.create({
        name: "Daily Briefing",
        cwd: tmpDir,
        trigger: { kind: "manual" },
        action: {
          kind: "prompt",
          prompt: "summarize",
          session: "new",
          model: "stub/stub-model",
        },
      });

      // Create a completed session (idle) and simulate a zombie persisted "running" run left by a Core restart
      const sess = await sessions1.createSession({
        cwd: tmpDir,
        model: { provider: "stub", id: "stub-model" },
      });
      await sessions1.prompt(sess.id, { text: "hi" });
      expect(sessions1.getSession(sess.id)?.status).toBe("idle");

      await store.automations.upsertRun({
        id: "run_zombie_done",
        automationId: auto.id,
        trigger: "manual",
        status: "running",
        startedAt: clock1.now() - 10_000,
        items: [{ key: "prompt", title: "Daily Briefing", sessionId: sess.id }],
        sessionIds: [sess.id],
      });

      // Also simulate an orphaned running run with no sessions created before crash
      await store.automations.upsertRun({
        id: "run_zombie_empty",
        automationId: auto.id,
        trigger: "manual",
        status: "running",
        startedAt: clock1.now() - 20_000,
        items: [],
        sessionIds: [],
      });

      service1.dispose();

      // Simulate Core restart with a fresh AutomationService reading from the same persisted store
      const clock2 = new FakeClock(3_050_000);
      const service2 = new AutomationService(kernel1, sessions1, {
        clock: clock2,
        configStore,
      });
      await service2.hydrateFromStore();

      const runs = await service2.listRuns(auto.id, { limit: 10 });
      const reconciledDone = runs.find((r) => r.id === "run_zombie_done");
      const reconciledEmpty = runs.find((r) => r.id === "run_zombie_empty");
      expect(reconciledDone?.status).toBe("ok");
      expect(reconciledDone?.finishedAt).toBeDefined();
      expect(reconciledEmpty?.status).toBe("cancelled");
      expect(reconciledEmpty?.finishedAt).toBeDefined();

      // Insert another orphaned running run directly into store and verify cancelRun handles it
      await store.automations.upsertRun({
        id: "run_orphan_cancel",
        automationId: auto.id,
        trigger: "manual",
        status: "running",
        startedAt: clock2.now(),
        items: [],
        sessionIds: [],
      });
      const cancelled = await service2.cancelRun("run_orphan_cancel");
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.finishedAt).toBeDefined();

      service2.dispose();
      await sessions1.disposeAll();
      await kernel1.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("orders enabled automations before disabled ones while preserving createdAt order within each group", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-order-"));
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const sessions = new SessionService(kernel);
      const clock = new FakeClock(1_000);
      const service = new AutomationService(kernel, sessions, { clock, configStore });

      const firstDisabled = await service.create({
        name: "First Disabled",
        scope: { kind: "global" },
        enabled: false,
        trigger: { kind: "manual" },
        action: { kind: "prompt", prompt: "a", session: "new" },
      });
      await clock.advanceBy(1_000);
      const secondEnabled = await service.create({
        name: "Second Enabled",
        scope: { kind: "global" },
        enabled: true,
        trigger: { kind: "manual" },
        action: { kind: "prompt", prompt: "b", session: "new" },
      });
      await clock.advanceBy(1_000);
      const thirdDisabled = await service.create({
        name: "Third Disabled",
        scope: { kind: "global" },
        enabled: false,
        trigger: { kind: "manual" },
        action: { kind: "prompt", prompt: "c", session: "new" },
      });
      await clock.advanceBy(1_000);
      const fourthEnabled = await service.create({
        name: "Fourth Enabled",
        scope: { kind: "global" },
        enabled: true,
        trigger: { kind: "manual" },
        action: { kind: "prompt", prompt: "d", session: "new" },
      });

      expect(service.list().map((a) => a.id)).toEqual([
        secondEnabled.id,
        fourthEnabled.id,
        firstDisabled.id,
        thirdDisabled.id,
      ]);

      await service.setEnabled(thirdDisabled.id, true);
      expect(service.list().map((a) => a.id)).toEqual([
        secondEnabled.id,
        thirdDisabled.id,
        fourthEnabled.id,
        firstDisabled.id,
      ]);

      await service.setEnabled(thirdDisabled.id, false);
      expect(service.list().map((a) => a.id)).toEqual([
        secondEnabled.id,
        fourthEnabled.id,
        firstDisabled.id,
        thirdDisabled.id,
      ]);

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects a repo-bound command action whose cwd differs from the project scope, on create and update", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-cwd-"));
    const repoA = path.join(tmpDir, "repo-a");
    const repoB = path.join(tmpDir, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);
      registerProjectSource(kernel, "github.issues.new");
      const source = { id: "github.issues.new", config: {} };

      const mismatch = await router
        .dispatch("automation.create", {
          name: "mismatch",
          manual: true,
          cwd: repoA,
          source,
          action: { kind: "command", command: "github.start", cwd: repoB },
        })
        .catch((e: unknown) => e);
      expect(mismatch).toBeInstanceOf(AppError);
      expect((mismatch as AppError).rpcCode).toBeLessThanOrEqual(-32000);
      expect((mismatch as AppError).data).toMatchObject({
        code: "automation.cwd_mismatch",
        scopeCwd: repoA,
        actionCwd: repoB,
      });

      const created = (await router.dispatch("automation.create", {
        name: "match",
        manual: true,
        cwd: repoA,
        source,
        action: { kind: "command", command: "github.start", cwd: repoA },
      })) as { id: string; warning?: unknown };
      expect(created.id).toMatch(/^auto_/);

      const updateErr = await router
        .dispatch("automation.update", {
          id: created.id,
          action: { kind: "command", command: "github.start", cwd: repoB },
        })
        .catch((e: unknown) => e);
      expect((updateErr as AppError).data).toMatchObject({ code: "automation.cwd_mismatch" });

      const detail = (await router.dispatch("automation.get", { id: created.id })) as {
        warning?: unknown;
      };
      expect(detail.warning).toBeUndefined();

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("surfaces a cwd mismatch warning for persisted automations without breaking load", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-cwd-legacy-"));
    const repoA = path.join(tmpDir, "repo-a");
    const repoB = path.join(tmpDir, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      registerProjectSource(kernel, "github.issues.new");
      const sessions = new SessionService(kernel);
      const service = new AutomationService(kernel, sessions, {
        clock: new FakeClock(1_700_000_100_000),
      });
      const legacy = service.create({
        name: "legacy",
        scope: { kind: "project", projectId: "p", cwd: repoA },
        trigger: { kind: "manual" },
        source: { id: "github.issues.new", config: {} },
        action: { kind: "command", command: "github.start", args: { cwd: repoA } },
      });
      const record = await legacy;
      const stale = {
        ...record,
        action: { kind: "command" as const, command: "github.start", args: { cwd: repoB } },
      };
      expect(service.getCwdMismatchWarning(stale)).toMatchObject({
        code: "automation.cwd_mismatch",
        scopeCwd: repoA,
        actionCwd: repoB,
      });
      expect(service.getCwdMismatchWarning(record)).toBeUndefined();

      service.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("marks a finished automation root session without an outcome and notifies once; notifies once on error", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-outcome-notify-"));
    const store = createMemoryStore();
    const run = async (mode: "ok" | "fail") => {
      const kernel = createKernel();
      const stub = createStubRuntime({ mode });
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const notifications = new NotificationService({ kernel, channels: new ChannelService(kernel) });
      const sent: string[] = [];
      const orig = notifications.notify.bind(notifications);
      notifications.notify = async (input) => {
        if (input.code) sent.push(input.code);
        return orig(input);
      };
      kernel.services.register(NOTIFICATION_SERVICE_NAME, notifications);
      const presence = { away: false, isAway: () => presence.away };
      kernel.services.register("presence", presence);
      const sessions = new SessionService(kernel);
      // Resolves once the session publishes the given terminal status after a prompt.
      const promptUntil = async (
        id: string,
        text: string,
        status: "idle" | "error",
        options?: Parameters<SessionService["prompt"]>[2],
      ) => {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        const unsub = kernel.events.on(SESSION_UPDATED_TOPIC, (payload) => {
          const s = payload as { id?: string; status?: string } | undefined;
          if (s?.id === id && s.status === status) {
            unsub();
            resolve();
          }
        });
        await sessions.prompt(id, { text }, options).catch(() => {});
        await promise;
      };
      return { kernel, sessions, sent, promptUntil, presence };
    };
    try {
      const ok = await run("ok");
      const auto = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: { automationId: "auto_1" },
      });
      // Non-user (inbox) turns of an automation session without an outcome still alert, once.
      await ok.promptUntil(auto.id, "work", "idle", { source: "inbox" });
      expect(ok.sessions.getSession(auto.id)!.outcome?.state).toBe("needs_user");
      await ok.promptUntil(auto.id, "again", "idle", { source: "inbox" });
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(1);

      // A later notice turn keeps the reported outcome. The report also re-arms the
      // reminder: the next real run that omits its report alerts once more.
      ok.sessions.setSessionOutcome(auto.id, {
        state: "done",
        summary: "ok",
        source: "reported",
        updatedAt: Date.now(),
      });
      await ok.promptUntil(auto.id, "notice", "idle", { source: "inbox" });
      expect(ok.sessions.getSession(auto.id)!.outcome?.state).toBe("done");
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(1);
      await ok.promptUntil(auto.id, "third", "idle", { programmatic: true });
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(2);

      // User present + direct answer in an automation session → no alert.
      const interactive = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: { automationId: "auto_2" },
      });
      await ok.promptUntil(interactive.id, "question", "idle");
      expect(ok.sessions.getSession(interactive.id)!.outcome).toBeUndefined();

      // Secretary session (even when wrongly tagged with automationId) → no alert.
      const secretary = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: { role: "secretary", automationId: "auto_3" },
      });
      await ok.promptUntil(secretary.id, "hi", "idle", { source: "inbox" });
      expect(ok.sessions.getSession(secretary.id)!.outcome).toBeUndefined();

      // Programmatic user-source turns (automation / GitHub Issue / secretary dispatch)
      // still alert when report_outcome is missing, even while the user is present.
      const autoProgrammatic = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: { automationId: "auto_prog" },
      });
      await ok.promptUntil(autoProgrammatic.id, "scheduled work", "idle", {
        source: "user",
        programmatic: true,
      });
      expect(ok.sessions.getSession(autoProgrammatic.id)!.outcome?.state).toBe("needs_user");
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(3);

      const issueSession = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: { source: { pluginId: "github-issues", itemId: "42" } },
      });
      await ok.promptUntil(issueSession.id, "solve issue #42", "idle", {
        source: "user",
        programmatic: true,
      });
      expect(ok.sessions.getSession(issueSession.id)!.outcome?.state).toBe("needs_user");
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(4);

      const unifiedIssueSession = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: {
          issueId: "github:acme/demo#43",
          issueProviderId: "github",
          issueKey: "acme/demo#43",
          source: {
            pluginId: "issue-board",
            pageId: "issue.board",
            itemId: "github:acme/demo#43",
            kind: "issue",
            label: "#acme/demo#43",
          },
        },
      });
      await ok.promptUntil(unifiedIssueSession.id, "solve unified issue #43", "idle", {
        source: "user",
        programmatic: true,
      });
      expect(ok.sessions.getSession(unifiedIssueSession.id)!.outcome?.state).toBe(
        "needs_user",
      );
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(5);

      // Session dispatched by the secretary: programmatic turn without outcome → alert.
      const dispatched = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: { dispatchedBySecretary: "default" },
      });
      await ok.promptUntil(dispatched.id, "task", "idle", {
        source: "user",
        programmatic: true,
      });
      expect(ok.sessions.getSession(dispatched.id)!.outcome?.state).toBe("needs_user");
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(6);

      // Interactive turn where user goes away before completion still alerts.
      const awayMidTurn = await ok.sessions.createSession({
        cwd: tmpDir,
        metadata: { automationId: "auto_away" },
      });
      ok.presence.away = true;
      await ok.promptUntil(awayMidTurn.id, "follow up", "idle");
      expect(ok.sessions.getSession(awayMidTurn.id)!.outcome?.state).toBe("needs_user");
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(7);
      ok.presence.away = false;

      // Plain session: user chat never alerts; unattended auto-resume while away does.
      const plain = await ok.sessions.createSession({ cwd: tmpDir });
      await ok.promptUntil(plain.id, "chat", "idle");
      expect(ok.sessions.getSession(plain.id)!.outcome).toBeUndefined();
      ok.presence.away = true;
      await ok.promptUntil(plain.id, "continue", "idle", {
        source: "system",
        noticeKind: "unattended-resume",
      });
      expect(ok.sessions.getSession(plain.id)!.outcome?.state).toBe("needs_user");
      expect(ok.sent.filter((c) => c === "session.missing_outcome")).toHaveLength(8);
      ok.presence.away = false;
      await ok.sessions.disposeAll();
      await ok.kernel.dispose();

      const bad = await run("fail");
      const errSession = await bad.sessions.createSession({ cwd: tmpDir });
      await bad.promptUntil(errSession.id, "boom", "error");
      await bad.promptUntil(errSession.id, "boom again", "error");
      expect(bad.sent.filter((c) => c === "session.error")).toHaveLength(1);
      await bad.sessions.disposeAll();
      await bad.kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("asks a finished session for its missing report without alerting the user or looking idle in between", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-outcome-reminder-"));
    const store = createMemoryStore();
    const kernel = createKernel();
    const prompts: string[] = [];
    let report = (): void => {};
    const stub = createStubRuntime({
      onPrompt: (text) => {
        prompts.push(text);
        if (text.includes("report_outcome")) report();
      },
    });
    kernel.services.register("store", store);
    kernel.contributions.add(RUNTIME_POINT, stub, "stub");
    kernel.services.register("runtime", stub);
    const notify = vi.fn(async () => {});
    kernel.services.register(NOTIFICATION_SERVICE_NAME, { notify });
    const sessions = new SessionService(kernel);
    try {
      const session = await sessions.createSession({
        cwd: tmpDir,
        metadata: { automationId: "auto_1" },
      });
      report = () =>
        sessions.setSessionOutcome(session.id, {
          state: "done",
          summary: "shipped",
          source: "reported",
          updatedAt: Date.now(),
        });
      const idleOutcomes: unknown[] = [];
      kernel.events.on(SESSION_UPDATED_TOPIC, () => {
        const summary = sessions.getSession(session.id);
        if (prompts.length > 0 && summary?.status === "idle") {
          idleOutcomes.push(summary.outcome?.state);
        }
      });
      await sessions.prompt(session.id, { text: "work" }, { programmatic: true });
      await vi.waitFor(() => expect(sessions.getSession(session.id)?.status).toBe("idle"));

      expect(prompts).toHaveLength(2);
      expect(new Set(idleOutcomes)).toEqual(new Set(["done"]));
      expect(notify).not.toHaveBeenCalledWith(
        expect.objectContaining({ code: "session.missing_outcome" }),
      );
    } finally {
      await sessions.disposeAll();
      await kernel.dispose();
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("dispatches command actions with a local caller even when triggered from a remote operate caller", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-remote-caller-"));
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);

      // "github.start" is NOT in the operate-scope allowlist: if the automation
      // command action inherited the remote operate caller, this dispatch would
      // be rejected by the remote scope gate before reaching the handler.
      const observedCallers: string[] = [];
      router.commands.register({
        id: "github.start",
        domain: "github",
        action: "start",
        kind: "command",
        description: "stub github.start probe",
        inputSchema: { type: "object", properties: {} },
        handler: async (_params, caller) => {
          observedCallers.push(caller?.kind ?? "none");
          return { started: true };
        },
      });

      const created = (await router.dispatch("automation.create", {
        name: "remote-caller-probe",
        manual: true,
        cwd: repoDir,
        action: { kind: "command", command: "github.start" },
      })) as { id: string };

      const remoteCaller = {
        kind: "remote" as const,
        deviceId: "dev-test",
        deviceName: "Test Phone",
        platform: "ios" as const,
        scopes: "operate" as const,
      };

      const run = (await router.dispatch(
        "automation.run",
        { id: created.id, wait: true },
        remoteCaller,
      )) as { id: string; status: string };

      expect(run.status, JSON.stringify(run)).toBe("ok");
      // The action must be dispatched as a local caller, not the inherited remote one.
      expect(observedCallers).toEqual(["local"]);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces maxActiveSessions across parallel command runs and releases slots when sessions finish", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-max-active-"));
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const store = createMemoryStore();
    const promptPromises = new Map<string, Promise<void>>();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime({ mode: "hang" });
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);

      const items = Array.from({ length: 10 }, (_, idx) => ({
        key: `item-${idx + 1}`,
        title: `Work item #${idx + 1}`,
        data: { number: idx + 1 },
      }));
      registerProjectSource(kernel, "test.queue", "test-source-plugin", items);

      const spawnedSessionIds: string[] = [];
      let peakActiveSessions = 0;
      router.commands.register({
        id: "test.claimWork",
        domain: "test",
        action: "claimWork",
        kind: "command",
        automationAction: true,
        description: "Spawn a hanging session for a queued item",
        inputSchema: { type: "object", properties: {} },
        handler: async () => {
          const sess = await sessions.createSession({
            cwd: repoDir,
            model: { provider: "stub", id: "stub-model" },
          });
          const p = sessions
            .prompt(sess.id, { text: "run item" })
            .then(() => undefined)
            .catch(() => undefined);
          promptPromises.set(sess.id, p);
          // Wait briefly until SessionService transitions the session to running
          for (let i = 0; i < 50; i++) {
            if (sessions.getSession(sess.id)?.status === "running") break;
            await new Promise((r) => setTimeout(r, 5));
          }
          spawnedSessionIds.push(sess.id);
          return { ok: true, sessionId: sess.id };
        },
      });

      const created = (await router.dispatch("automation.create", {
        name: "parallel-cap-5",
        manual: true,
        cwd: repoDir,
        source: { id: "test.queue" },
        action: { kind: "command", command: "test.claimWork" },
        policy: {
          overlap: "parallel",
          maxActiveSessions: 5,
          maxItemsPerRun: 5,
          baseline: "process-existing",
        },
      })) as { id: string };

      const finishSession = async (sid: string) => {
        await sessions.abort(sid);
        await promptPromises.get(sid);
        promptPromises.delete(sid);
      };

      const recordActive = () => {
        const count = router.automations.countActiveSessionsForAutomation(created.id);
        if (count > peakActiveSessions) peakActiveSessions = count;
        return count;
      };

      const waitForCount = async (target: number) => {
        for (let i = 0; i < 200; i++) {
          if (spawnedSessionIds.length >= target) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for ${target} spawned sessions (got ${spawnedSessionIds.length})`);
      };

      // Trigger 1: claims 5 of 10 items, filling all 5 active session slots.
      // Do not pass wait:true because the hanging sessions keep run1 active until finished.
      const run1 = (await router.dispatch("automation.run", {
        id: created.id,
        wait: false,
      })) as { id: string; status: string; skipReason?: string };
      expect(run1.status, JSON.stringify(run1)).toBe("running");
      await waitForCount(5);
      expect(spawnedSessionIds.length).toBe(5);
      expect(recordActive()).toBe(5);

      // RPC automation.get & automation.list expose activeSessions / maxActiveSessions.
      const detailFull = (await router.dispatch("automation.get", { id: created.id })) as {
        activeSessions: number;
        maxActiveSessions: number;
        sourcePluginId?: string;
        actionPluginId?: string;
      };
      expect(detailFull.activeSessions).toBe(5);
      expect(detailFull.maxActiveSessions).toBe(5);
      expect(detailFull.sourcePluginId).toBe("test-source-plugin");
      expect(detailFull.actionPluginId).toBe("core");

      const listFull = (await router.dispatch("automation.list", {})) as Array<{
        id: string;
        activeSessions: number;
        maxActiveSessions: number;
      }>;
      const listEntry = listFull.find((a) => a.id === created.id);
      expect(listEntry?.activeSessions).toBe(5);
      expect(listEntry?.maxActiveSessions).toBe(5);

      // Trigger 2 & 3: all 5 slots are full, so both runs are skipped with active_sessions_full.
      const run2 = (await router.dispatch("automation.run", {
        id: created.id,
        wait: true,
      })) as { id: string; status: string; skipReason?: string };
      expect(run2.status).toBe("skipped");
      expect(run2.skipReason).toBe("active_sessions_full");
      expect(recordActive()).toBe(5);

      const run3 = (await router.dispatch("automation.run", {
        id: created.id,
        wait: true,
      })) as { id: string; status: string; skipReason?: string };
      expect(run3.status).toBe("skipped");
      expect(run3.skipReason).toBe("active_sessions_full");
      expect(recordActive()).toBe(5);
      expect(spawnedSessionIds.length).toBe(5);

      // Finish 2 sessions -> 2 free slots become available.
      await finishSession(spawnedSessionIds[0]!);
      await finishSession(spawnedSessionIds[1]!);
      expect(recordActive()).toBe(3);

      // Trigger 4: only claims 2 more items (capped by remaining free slots, not maxItemsPerRun=5).
      const run4 = (await router.dispatch("automation.run", {
        id: created.id,
        wait: false,
      })) as { id: string; status: string };
      expect(run4.status, JSON.stringify(run4)).toBe("running");
      await waitForCount(7);
      expect(spawnedSessionIds.length).toBe(7);
      expect(recordActive()).toBe(5);

      // Finish all currently running sessions -> all 5 slots released.
      for (const sid of [...promptPromises.keys()]) {
        await finishSession(sid);
      }
      expect(recordActive()).toBe(0);

      // Trigger 5: claims the remaining 3 items (items 8..10).
      const run5 = (await router.dispatch("automation.run", {
        id: created.id,
        wait: false,
      })) as { id: string; status: string };
      expect(run5.status, JSON.stringify(run5)).toBe("running");
      await waitForCount(10);
      expect(spawnedSessionIds.length).toBe(10);
      expect(recordActive()).toBe(3);
      expect(peakActiveSessions).toBeLessThanOrEqual(5);

      for (const sid of [...promptPromises.keys()]) {
        await finishSession(sid);
      }
      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes pluginId on listSources/listActions and activeSessions/maxActiveSessions on automation.list/get", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-discovery-"));
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);

      registerProjectSource(kernel, "demo.items", "demo-plugin", []);
      kernel.contributions.add(
        COMMAND_CONTRIBUTION_POINT,
        {
          id: "demo.process",
          domain: "demo",
          action: "process",
          kind: "command",
          automationAction: true,
          description: "Process a demo item",
          inputSchema: {
            type: "object",
            properties: { model: { type: "string", format: "model-ref" } },
          },
          handler: async () => ({ ok: true }),
        },
        "demo-plugin",
      );
      kernel.contributions.add(
        COMMAND_CONTRIBUTION_POINT,
        {
          id: "demo.helper",
          domain: "demo",
          action: "helper",
          kind: "command",
          description: "Non-automation helper command",
          inputSchema: { type: "object", properties: {} },
          handler: async () => ({ ok: true }),
        },
        "demo-plugin",
      );

      const sources = router.automations.listSources();
      expect(sources.length).toBeGreaterThan(0);
      for (const s of sources) {
        expect(typeof s.pluginId).toBe("string");
        expect(s.pluginId.length).toBeGreaterThan(0);
      }
      expect(sources.find((s) => s.id === "demo.items")?.pluginId).toBe("demo-plugin");

      const rpcSources = (await router.dispatch("automation.sources", {})) as Array<{
        id: string;
        pluginId: string;
      }>;
      expect(rpcSources.find((s) => s.id === "demo.items")?.pluginId).toBe("demo-plugin");

      const actions = router.automations.listActions();
      expect(actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "prompt", id: "prompt", pluginId: "core" }),
          expect.objectContaining({ kind: "notify", id: "notify", pluginId: "core" }),
          expect.objectContaining({ kind: "command", id: "demo.process", pluginId: "demo-plugin" }),
        ]),
      );
      expect(actions.find((a) => a.id === "demo.process")?.inputSchema).toEqual({
        type: "object",
        properties: { model: { type: "string", format: "model-ref" } },
      });
      expect(actions.find((a) => a.id === "demo.helper")).toBeUndefined();

      const rpcActions = (await router.dispatch("automation.actions", {})) as Array<{
        kind: string;
        id: string;
        pluginId: string;
      }>;
      expect(rpcActions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "prompt", id: "prompt", pluginId: "core" }),
          expect.objectContaining({ kind: "notify", id: "notify", pluginId: "core" }),
          expect.objectContaining({ kind: "command", id: "demo.process", pluginId: "demo-plugin" }),
        ]),
      );

      const created = (await router.dispatch("automation.create", {
        name: "demo-ownership",
        manual: true,
        cwd: repoDir,
        source: { id: "demo.items" },
        action: { kind: "command", command: "demo.process" },
        policy: { maxActiveSessions: 3 },
      })) as { id: string };

      const detail = (await router.dispatch("automation.get", { id: created.id })) as {
        sourcePluginId?: string;
        actionPluginId?: string;
        activeSessions: number;
        maxActiveSessions: number;
      };
      expect(detail.sourcePluginId).toBe("demo-plugin");
      expect(detail.actionPluginId).toBe("demo-plugin");
      expect(detail.activeSessions).toBe(0);
      expect(detail.maxActiveSessions).toBe(3);

      const list = (await router.dispatch("automation.list", {})) as Array<{
        id: string;
        sourcePluginId?: string;
        actionPluginId?: string;
        activeSessions: number;
        maxActiveSessions: number;
      }>;
      const item = list.find((a) => a.id === created.id);
      expect(item?.sourcePluginId).toBe("demo-plugin");
      expect(item?.actionPluginId).toBe("demo-plugin");
      expect(item?.activeSessions).toBe(0);
      expect(item?.maxActiveSessions).toBe(3);

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not tag a secretary session with automationId when returned by an automation command action", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-sec-tag-"));
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const models = new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      const router = new CoreRpcRouter(kernel, sessions, models);

      const secretary = await sessions.createSession({
        cwd: tmpDir,
        metadata: { role: "secretary", secretaryId: "default" },
      });
      router.commands.register({
        id: "secretary.wakeTest",
        domain: "secretary",
        action: "wakeTest",
        kind: "command",
        automationAction: true,
        description: "Wake secretary session",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ ok: true, sessionId: secretary.id }),
      });

      const created = (await router.dispatch("automation.create", {
        name: "wake-secretary-daily",
        manual: true,
        cwd: tmpDir,
        action: { kind: "command", command: "secretary.wakeTest" },
      })) as { id: string };
      await router.dispatch("automation.run", { id: created.id });

      const refreshed = sessions.getSession(secretary.id);
      expect(refreshed?.metadata?.role).toBe("secretary");
      expect(refreshed?.metadata?.automationId).toBeUndefined();
      expect(refreshed?.metadata?.automationName).toBeUndefined();

      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("marks succeeded one-shot automations as completed, keeps failed ones, auto-prunes after 7 days, and supports automation.prune", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-once-cleanup-"));
    const store = createMemoryStore();
    try {
      const kernel = createKernel();
      const stub = createStubRuntime();
      kernel.services.register("store", store);
      kernel.contributions.add(RUNTIME_POINT, stub, "stub");
      kernel.services.register("runtime", stub);
      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      configStore.write({ runtime: "stub" });
      const sessions = new SessionService(kernel);
      const models = new ModelService(kernel, { configStore });
      const clock = new FakeClock(1_000_000);
      let routerRef: CoreRpcRouter | undefined;
      const automations = new AutomationService(kernel, sessions, {
        clock,
        configStore,
        dispatchCommand: (command, args) =>
          routerRef!.dispatch(command, args, { kind: "local" }),
      });
      kernel.services.register("automations", automations);
      const router = new CoreRpcRouter(kernel, sessions, models);
      routerRef = router;

      // Register a command that succeeds or fails based on args
      router.commands.register({
        id: "test.onceAction",
        domain: "test",
        action: "onceAction",
        kind: "command",
        automationAction: true,
        description: "Test one-shot command",
        inputSchema: { type: "object", properties: { fail: { type: "boolean" } } },
        handler: async (params: Record<string, unknown>) => {
          if (params.fail) {
            throw new Error("boom");
          }
          return { ok: true };
        },
      });

      await automations.start();

      const okGlobal = await automations.create({
        name: "Once OK Global",
        trigger: { kind: "once", at: clock.now() + 60_000 },
        action: { kind: "command", command: "test.onceAction", args: {} },
      });
      const okProject = await automations.create({
        name: "Once OK Project",
        cwd: tmpDir,
        trigger: { kind: "once", at: clock.now() + 60_000 },
        action: { kind: "command", command: "test.onceAction", args: {} },
      });
      const failOnce = await automations.create({
        name: "Once Fail",
        trigger: { kind: "once", at: clock.now() + 60_000 },
        action: { kind: "command", command: "test.onceAction", args: { fail: true } },
      });

      // Wait for all three scheduled runs to finish
      const finishedIds = new Set<string>();
      const allDone = new Promise<void>((resolve) => {
        const unsub = kernel.events.on(AUTOMATION_RUN_FINISHED_TOPIC, (payload) => {
          const run = payload as { automationId?: string } | undefined;
          if (run?.automationId) finishedIds.add(run.automationId);
          if (
            finishedIds.has(okGlobal.id) &&
            finishedIds.has(okProject.id) &&
            finishedIds.has(failOnce.id)
          ) {
            unsub();
            resolve();
          }
        });
      });

      clock.setNow(clock.now() + 60_000);
      await automations.tick(clock.now());
      await allDone;

      // Succeeded one-shots have completedAt and are disabled; failed one-shot has no completedAt
      const afterOkGlobal = automations.get(okGlobal.id)!;
      const afterOkProject = automations.get(okProject.id)!;
      const afterFail = automations.get(failOnce.id)!;
      expect(afterOkGlobal.enabled).toBe(false);
      expect(afterOkGlobal.state.completedAt).toBe(clock.now());
      expect(isCompletedOnceAutomation(afterOkGlobal)).toBe(true);
      expect(isCompletedOnceAutomation(afterOkProject)).toBe(true);
      expect(afterFail.enabled).toBe(false);
      expect(afterFail.state.completedAt).toBeUndefined();
      expect(isCompletedOnceAutomation(afterFail)).toBe(false);

      // automation.list with includeCompleted=false hides completed one-shots but keeps failed one
      const activeOnly = (await router.dispatch("automation.list", {
        includeCompleted: false,
      })) as Array<{ id: string }>;
      expect(activeOnly.map((a) => a.id)).toEqual([failOnce.id]);

      // Manual prune scoped to project removes only okProject
      const prunedProject = (await router.dispatch("automation.prune", {
        scope: "project",
        project: tmpDir,
      })) as { ok: boolean; count: number; removedIds: string[] };
      expect(prunedProject).toEqual({ ok: true, count: 1, removedIds: [okProject.id] });
      expect(automations.get(okProject.id)).toBeUndefined();
      expect(automations.get(okGlobal.id)).toBeDefined();

      // Re-enabling / rescheduling clears completedAt
      const rescheduled = await automations.update(okGlobal.id, {
        trigger: { kind: "once", at: clock.now() + 120_000 },
        enabled: true,
      });
      expect(rescheduled.state.completedAt).toBeUndefined();
      expect(rescheduled.enabled).toBe(true);

      // Run again to mark completed, then advance past 7-day retention TTL
      await automations.runNow(okGlobal.id);
      const completedAgain = automations.get(okGlobal.id)!;
      expect(isCompletedOnceAutomation(completedAgain)).toBe(true);

      // Before 7 days: still kept
      clock.setNow(completedAgain.state.completedAt! + COMPLETED_ONCE_RETENTION_MS - 1_000);
      await automations.tick(clock.now());
      expect(automations.get(okGlobal.id)).toBeDefined();

      // At 7 days: auto-pruned; failed one-shot still preserved
      clock.setNow(completedAgain.state.completedAt! + COMPLETED_ONCE_RETENTION_MS);
      await automations.tick(clock.now());
      expect(automations.get(okGlobal.id)).toBeUndefined();
      expect(automations.get(failOnce.id)).toBeDefined();

      automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("notifies once when a due one-shot is skipped, but not for recurring or manual skips", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-once-skip-"));
    const store = createMemoryStore();
    const kernel = createKernel();
    const stub = createStubRuntime({ mode: "ok" });
    kernel.services.register("store", store);
    kernel.contributions.add(RUNTIME_POINT, stub, "stub");
    kernel.services.register("runtime", stub);
    const notifications = new NotificationService({ kernel, channels: new ChannelService(kernel) });
    kernel.services.register(NOTIFICATION_SERVICE_NAME, notifications);
    const notices: PluginNotificationPayload[] = [];
    kernel.events.on(PLUGIN_NOTIFICATION_TOPIC, (payload) => {
      notices.push(payload as PluginNotificationPayload);
    });

    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    configStore.write({ runtime: "stub", language: "zh-CN" });
    const sessions = new SessionService(kernel);
    const clock = new FakeClock(new Date("2026-12-24T08:00:00Z").getTime());
    const automations = new AutomationService(kernel, sessions, {
      configStore,
      clock,
      dispatchCommand: async () => ({
        ok: false,
        skipped: true,
        skipReason: "blocking_label",
        message: "blocked",
      }),
    });
    try {
      automations.start();
      const action = { kind: "command" as const, command: "demo.start", args: {} };
      const once = await automations.create({
        name: "once",
        cwd: tmpDir,
        trigger: { kind: "once", at: clock.now() + 60_000 },
        action,
      });
      const recurring = await automations.create({
        name: "recurring",
        cwd: tmpDir,
        trigger: { kind: "interval", everySeconds: 60 },
        action,
      });

      await clock.advanceBy(61_000);
      await vi.waitFor(async () => {
        expect((await automations.listRuns(once.id))[0]?.status).toBe("skipped");
        expect((await automations.listRuns(recurring.id))[0]?.status).toBe("skipped");
        expect(notices).toHaveLength(1);
      });
      expect(notices[0]!.code).toBe("automation.onceSkipped");
      expect(notices[0]!.params).toEqual({ name: "once", reason: "该 Issue 带有暂缓处理的标签" });

      await automations.runNow(once.id, { wait: true });
      expect(notices).toHaveLength(1);

      // Skipped before launch rather than by the command.
      await automations.setPausedAll(true);
      await automations.triggerRun(once.id, { trigger: "schedule", wait: true });
      await vi.waitFor(() => expect(notices).toHaveLength(2));
      expect(notices[1]!.params?.reason).toBe("所有自动化已暂停");
    } finally {
      automations.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits desktop-visible failure and auto-pause notifications without duplicating inbox alerts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-auto-notify-desktop-"));
    const store = createMemoryStore();
    const kernel = createKernel();
    const stub = createStubRuntime({ mode: "ok" });
    kernel.services.register("store", store);
    kernel.contributions.add(RUNTIME_POINT, stub, "stub");
    kernel.services.register("runtime", stub);

    const channels = new ChannelService(kernel);
    const notifications = new NotificationService({ kernel, channels });
    kernel.services.register(NOTIFICATION_SERVICE_NAME, notifications);

    const desktopNotices: PluginNotificationPayload[] = [];
    kernel.events.on(PLUGIN_NOTIFICATION_TOPIC, (payload) => {
      desktopNotices.push(payload as PluginNotificationPayload);
    });

    kernel.contributions.add(
      COMMAND_CONTRIBUTION_POINT,
      {
        id: "demo.failCmd",
        handler: async () => {
          throw new Error(
            '单次指定主控模型（"magpie/group/deepseek-v4.1-flash"）默认关闭（session.leadModelOverride.enabled=false）。',
          );
        },
      },
      "demo-plugin",
    );

    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    configStore.write({ runtime: "stub" });
    const sessions = new SessionService(kernel);
    const automations = new AutomationService(kernel, sessions, {
      configStore,
      dispatchCommand: async (command) => {
        if (command === "demo.failCmd") {
          throw new Error(
            '单次指定主控模型（"magpie/group/deepseek-v4.1-flash"）默认关闭（session.leadModelOverride.enabled=false）。',
          );
        }
        return {};
      },
    });
    try {
      const auto = await automations.create({
        name: "反馈 Issue 自动复核",
        cwd: tmpDir,
        trigger: { kind: "manual" },
        action: { kind: "command", command: "demo.failCmd", args: {} },
        policy: { maxConsecutiveFailures: 2, notify: { on: ["failed"] } },
      });

      // First failure -> emits one desktop-visible runFailedWithError notice, no duplicate alert.
      const run1 = await automations.runNow(auto.id, { wait: true });
      expect(run1.status).toBe("error");
      expect(desktopNotices).toHaveLength(1);
      expect(desktopNotices[0]!.code).toBe("automation.runFailedWithError");
      expect(desktopNotices[0]!.tone).toBe("danger");
      expect(desktopNotices[0]!.params?.name).toBe("反馈 Issue 自动复核");
      expect(String(desktopNotices[0]!.params?.error)).toContain("session.leadModelOverride");
      expect(notifications.listAlerts()).toHaveLength(0);

      // Second consecutive failure hits maxConsecutiveFailures -> emits single autoPausedWithError
      // notice (supersedes generic runFailedWithError so desktop is not double-toasted).
      desktopNotices.length = 0;
      const run2 = await automations.runNow(auto.id, { wait: true });
      expect(run2.status).toBe("error");
      expect(automations.get(auto.id)?.state.pausedReason).toBe("failures");
      expect(desktopNotices).toHaveLength(1);
      expect(desktopNotices[0]!.code).toBe("automation.autoPausedWithError");
      expect(desktopNotices[0]!.tone).toBe("danger");
      expect(desktopNotices[0]!.params?.count).toBe(2);
      expect(notifications.listAlerts()).toHaveLength(0);
    } finally {
      automations.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

