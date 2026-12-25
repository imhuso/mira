import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  UserInput,
} from "@mira/runtime-api";
import type { AutomationRecord, AutomationRunRecord, AutomationStore, Store } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTOMATION_RUN_FINISHED_TOPIC,
  type AutomationClock,
  AutomationService,
  MiraConfigStore,
  SessionInboxService,
  SessionService,
} from "../src/index.ts";

/** Manual clock: `now()` only moves when the test says so; timers never fire on their own. */
class FakeClock implements AutomationClock {
  constructor(private current: number) {}
  now(): number {
    return this.current;
  }
  setTimeout(): ReturnType<typeof setTimeout> {
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }
  clearTimeout(): void {}
  set(ms: number): void {
    this.current = ms;
  }
}

interface RecordingRuntime {
  readonly runtime: AgentRuntime;
  readonly prompts: string[];
  readonly control: { hold: boolean };
  waitForPromptCount(count: number): Promise<void>;
  release(): void;
}

/** Runtime whose turns record their prompt and, while `hold` is set, stay open until released. */
function createRecordingRuntime(): RecordingRuntime {
  const prompts: string[] = [];
  const promptListeners = new Set<() => void>();
  let release: (() => void) | undefined;
  const control = { hold: false };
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
  };
  let n = 0;
  const runtime: AgentRuntime = {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels() {
      return [{ id: "stub-model", name: "Stub", provider: "stub", contextWindow: 8192 }];
    },
    async createSession(): Promise<RuntimeSession> {
      const id = `stub-${++n}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
          prompts.push(input.text);
          for (const fn of [...promptListeners]) fn();
          if (control.hold) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {
          release?.();
        },
        async respond() {},
        async setModel() {},
        async dispose() {
          release?.();
        },
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
  return {
    runtime,
    prompts,
    control,
    waitForPromptCount(count: number): Promise<void> {
      if (prompts.length >= count) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = () => {
          if (prompts.length >= count) {
            promptListeners.delete(check);
            resolve();
          }
        };
        promptListeners.add(check);
      });
    },
    release: () => {
      control.hold = false;
      release?.();
    },
  };
}

/** Shared in-memory store so a second "Core" can hydrate what the first one persisted. */
function createSharedStore(): Store & {
  readonly automations: AutomationStore;
  onAutomationChange(fn: () => void): () => void;
} {
  const kv = new Map<string, unknown>();
  const autos = new Map<string, AutomationRecord>();
  const autoListeners = new Set<() => void>();
  const runs = new Map<string, AutomationRunRecord>();
  const automations = {
    async upsert(r: AutomationRecord) {
      autos.set(r.id, r);
      for (const fn of [...autoListeners]) fn();
    },
    async get(id: string) {
      return autos.get(id);
    },
    async list() {
      return [...autos.values()];
    },
    async delete(id: string) {
      const removed = autos.delete(id);
      if (removed) {
        for (const fn of [...autoListeners]) fn();
      }
      return removed;
    },
    async upsertRun(r: AutomationRunRecord) {
      runs.set(r.id, r);
    },
    async getRun(id: string) {
      return runs.get(id);
    },
    async listRuns(automationId: string) {
      return [...runs.values()].filter((r) => r.automationId === automationId);
    },
    async pruneRuns() {
      return 0;
    },
    async countRunsSince() {
      return 0;
    },
    async hasSeen() {
      return false;
    },
    async listSeen() {
      return [];
    },
    async markSeen() {},
    async deleteSeen() {
      return 0;
    },
    async addDailyTokens() {
      return 0;
    },
    async getDailyTokens() {
      return 0;
    },
    async listDailyTokens() {
      return {};
    },
    async getDailyTokenUsage() {
      return {
        tokens: 0,
        breakdown: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
    async listDailyTokenUsage() {
      return {};
    },
  } satisfies AutomationStore;
  return {
    kv: {
      async get<T>(key: string) {
        return kv.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T) {
        kv.set(key, value);
      },
      async delete(key: string) {
        return kv.delete(key);
      },
      async list(prefix?: string) {
        return [...kv.keys()].filter((k) => (prefix ? k.startsWith(prefix) : true));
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
    onAutomationChange(fn: () => void) {
      autoListeners.add(fn);
      return () => {
        autoListeners.delete(fn);
      };
    },
    async close() {},
  };
}

const T0 = Date.parse("2026-12-08T09:00:00Z");
const MIN = 60_000;
const tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Core {
  readonly kernel: Kernel;
  readonly sessions: SessionService;
  readonly inbox: SessionInboxService;
  readonly automations: AutomationService;
  readonly rt: RecordingRuntime;
  readonly clock: FakeClock;
  stop(): Promise<void>;
}

async function bootCore(store: Store, cwd: string, now: number): Promise<Core> {
  const kernel = createKernel();
  const rt = createRecordingRuntime();
  kernel.services.register("store", store);
  kernel.contributions.add(RUNTIME_POINT, rt.runtime, "stub");
  kernel.services.register("runtime", rt.runtime);
  const configStore = new MiraConfigStore(path.join(cwd, "config.yml"));
  configStore.write({ runtime: "stub" });
  const sessions = new SessionService(kernel);
  const inbox = new SessionInboxService(kernel, sessions, {
    getConfig: () => ({
      userPromptFirst: true,
      steerWhileRunning: false,
      mergeWindowMs: 0,
      maxItemChars: 6000,
      pauseAfterUserAbort: true,
    }),
  });
  kernel.services.register("inbox", inbox);
  const clock = new FakeClock(now);
  const automations = new AutomationService(kernel, sessions, { clock, configStore });
  kernel.services.register("automations", automations);
  await sessions.hydrateFromStore();
  await automations.hydrateFromStore();
  automations.start();
  return {
    kernel,
    sessions,
    inbox,
    automations,
    rt,
    clock,
    async stop() {
      automations.dispose();
      inbox.dispose();
      await sessions.disposeAll();
      await kernel.dispose();
    },
  };
}

async function newSession(core: Core, cwd: string): Promise<string> {
  const s = await core.sessions.createSession({ cwd });
  await core.sessions.updateSession(s.id, { title: "Waiting on CI" });
  return s.id;
}

function waitForRun(core: Core, automationId: string): Promise<AutomationRunRecord> {
  return new Promise<AutomationRunRecord>((resolve) => {
    const off = core.kernel.events.on(AUTOMATION_RUN_FINISHED_TOPIC, (p) => {
      const run = p as AutomationRunRecord;
      if (run.automationId === automationId) {
        off();
        resolve(run);
      }
    });
  });
}

function waitForSessionIdle(core: Core, sessionId: string): Promise<void> {
  if (core.sessions.getSession(sessionId)?.status === "idle") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = core.kernel.events.on("session.updated", () => {
      if (core.sessions.getSession(sessionId)?.status === "idle") {
        off();
        resolve();
      }
    });
    if (core.sessions.getSession(sessionId)?.status === "idle") {
      off();
      resolve();
    }
  });
}

function makeTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mira-remind-"));
  tmpDirs.push(d);
  return d;
}

describe("session reminders (remind_me as automations)", () => {
  it("fires once at the due time as a reminder system turn, then disappears", async () => {
    const cwd = makeTmp();
    const core = await bootCore(createSharedStore(), cwd, T0);
    try {
      const sid = await newSession(core, cwd);
      const rem = await core.automations.createReminder({
        sessionId: sid,
        after: "10m",
        prompt: "Check CI of PR #12; merge if green",
      });
      expect(rem.metadata?.ownerSessionId).toBe(sid);
      expect(rem.action).toMatchObject({ kind: "prompt", session: { reuse: sid } });
      expect(core.automations.hasPendingReminder(sid)).toBe(true);
      expect(core.automations.listDueReminders({ from: T0, to: T0 + 24 * 60 * MIN })).toHaveLength(1);
      expect(core.automations.listDueReminders({ from: T0 + 11 * MIN, to: T0 + 60 * MIN })).toHaveLength(0);

      core.clock.set(T0 + 9 * MIN);
      await core.automations.tick(core.clock.now());
      expect(await core.automations.listRuns(rem.id)).toHaveLength(0);

      const done = waitForRun(core, rem.id);
      core.clock.set(T0 + 10 * MIN);
      await core.automations.tick(core.clock.now());
      expect((await done).status).toBe("ok");

      await core.rt.waitForPromptCount(1);
      expect(core.rt.prompts[0]).toContain("Check CI of PR #12; merge if green");
      expect(core.rt.prompts[0]).toContain("Reminder you set at");
      await waitForSessionIdle(core, sid);
      expect(core.automations.get(rem.id)).toBeUndefined();
      expect(core.automations.hasPendingReminder(sid)).toBe(false);

      core.clock.set(T0 + 30 * MIN);
      await core.automations.tick(core.clock.now());
      expect(core.rt.prompts).toHaveLength(1);
    } finally {
      await core.stop();
    }
  });

  it("queues while the session is mid-turn and delivers once the turn ends", async () => {
    const cwd = makeTmp();
    const core = await bootCore(createSharedStore(), cwd, T0);
    try {
      const sid = await newSession(core, cwd);
      const rem = await core.automations.createReminder({ sessionId: sid, after: "5m", prompt: "Wake up" });
      core.rt.control.hold = true;
      const userTurn = core.sessions.beginPrompt(sid, { text: "long user task" });
      await core.rt.waitForPromptCount(1);
      expect(core.rt.prompts).toEqual(["long user task"]);

      const done = waitForRun(core, rem.id);
      core.clock.set(T0 + 5 * MIN);
      await core.automations.tick(core.clock.now());
      await done;
      expect(await core.inbox.deliver(sid)).toMatchObject({ delivered: false, reason: "busy" });
      expect(core.rt.prompts).toHaveLength(1);

      core.rt.release();
      await userTurn;
      await core.rt.waitForPromptCount(2);
      expect(core.rt.prompts[1]).toContain("Wake up");
      await waitForSessionIdle(core, sid);
      expect(core.rt.prompts).toHaveLength(2);
    } finally {
      await core.stop();
    }
  });

  it("missed during a restart fires exactly once after the next Core boots", async () => {
    const cwd = makeTmp();
    const store = createSharedStore();
    const first = await bootCore(store, cwd, T0);
    const sid = await newSession(first, cwd);
    const rem = await first.automations.createReminder({ sessionId: sid, after: "15m", prompt: "Resume deploy check" });
    await first.stop();

    const second = await bootCore(store, cwd, T0 + 2 * 60 * MIN);
    try {
      expect(second.automations.listReminders(sid).map((r) => r.id)).toEqual([rem.id]);
      const done = waitForRun(second, rem.id);
      await second.automations.tick(second.clock.now());
      const run = await done;
      expect(run.trigger).toBe("catchup");
      await second.rt.waitForPromptCount(1);
      await waitForSessionIdle(second, sid);
      await second.automations.tick(second.clock.now() + MIN);
      expect(second.rt.prompts).toHaveLength(1);
      expect(second.automations.listReminders(sid)).toHaveLength(0);
    } finally {
      await second.stop();
    }

    const third = await bootCore(store, cwd, T0 + 3 * 60 * MIN);
    try {
      await third.automations.tick(third.clock.now());
      expect(third.rt.prompts).toHaveLength(0);
    } finally {
      await third.stop();
    }
  });

  it("archiving the owning session cancels its reminders", async () => {
    const cwd = makeTmp();
    const store = createSharedStore();
    const core = await bootCore(store, cwd, T0);
    try {
      const sid = await newSession(core, cwd);
      const other = await newSession(core, cwd);
      await core.automations.createReminder({ sessionId: sid, after: "1h", prompt: "a" });
      await core.automations.createReminder({ sessionId: sid, cron: "0 9 * * *", prompt: "b" });
      const keep = await core.automations.createReminder({ sessionId: other, after: "1h", prompt: "c" });
      expect(core.automations.listReminders(sid)).toHaveLength(2);

      const cleared = new Promise<void>((resolve) => {
        const offStore = store.onAutomationChange(() => {
          if (core.automations.listReminders(sid).length === 0) {
            offStore();
            resolve();
          }
        });
        if (core.automations.listReminders(sid).length === 0) {
          offStore();
          resolve();
        }
      });
      await core.sessions.archiveSession(sid, { force: true });
      await cleared;
      expect(core.automations.listReminders(sid)).toHaveLength(0);
      expect(core.automations.hasPendingReminder(sid)).toBe(false);
      expect(core.automations.listReminders(other).map((r) => r.id)).toEqual([keep.id]);
      await expect(
        core.automations.createReminder({ sessionId: sid, after: "1h", prompt: "x" }),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    } finally {
      await core.stop();
    }
  });

  it("cron reminders repeat and stay pending", async () => {
    const cwd = makeTmp();
    const core = await bootCore(createSharedStore(), cwd, T0);
    try {
      const sid = await newSession(core, cwd);
      const rem = await core.automations.createReminder({
        sessionId: sid,
        cron: "*/5 * * * *",
        timezone: "UTC",
        prompt: "Poll the release queue",
      });
      expect(rem.state.nextRunAt).toBe(T0 + 5 * MIN);

      for (const [i, at] of [T0 + 5 * MIN, T0 + 10 * MIN].entries()) {
        const done = waitForRun(core, rem.id);
        core.clock.set(at);
        await core.automations.tick(at);
        expect((await done).trigger).toBe("schedule");
        await core.rt.waitForPromptCount(i + 1);
        await waitForSessionIdle(core, sid);
      }
      expect(core.rt.prompts[1]).toContain("repeats `*/5 * * * *`");
      const latest = core.automations.get(rem.id);
      expect(latest?.enabled).toBe(true);
      expect(latest?.state.nextRunAt).toBe(T0 + 15 * MIN);
      expect(core.automations.hasPendingReminder(sid)).toBe(true);
    } finally {
      await core.stop();
    }
  });

  it("manually triggering a one-shot reminder delivers once and retires it", async () => {
    const cwd = makeTmp();
    const core = await bootCore(createSharedStore(), cwd, T0);
    try {
      const sid = await newSession(core, cwd);
      const rem = await core.automations.createReminder({
        sessionId: sid,
        after: "10m",
        prompt: "Check CI manually right now",
      });

      const run = await core.automations.runNow(rem.id);
      expect(run.status).toBe("ok");
      expect(run.trigger).toBe("manual");

      await core.rt.waitForPromptCount(1);
      expect(core.rt.prompts[0]).toContain("Check CI manually right now");
      await waitForSessionIdle(core, sid);
      expect(core.automations.get(rem.id)).toBeUndefined();
      expect(core.automations.hasPendingReminder(sid)).toBe(false);

      core.clock.set(T0 + 20 * MIN);
      await core.automations.tick(core.clock.now());
      expect(core.rt.prompts).toHaveLength(1);
    } finally {
      await core.stop();
    }
  });

  it("manually triggering a cron reminder delivers once and keeps future schedule active", async () => {
    const cwd = makeTmp();
    const core = await bootCore(createSharedStore(), cwd, T0);
    try {
      const sid = await newSession(core, cwd);
      const rem = await core.automations.createReminder({
        sessionId: sid,
        cron: "*/5 * * * *",
        timezone: "UTC",
        prompt: "Poll queue on demand",
      });

      const manualRun = await core.automations.runNow(rem.id);
      expect(manualRun.status).toBe("ok");
      expect(manualRun.trigger).toBe("manual");
      await core.rt.waitForPromptCount(1);
      expect(core.rt.prompts[0]).toContain("Poll queue on demand");
      await waitForSessionIdle(core, sid);

      const afterManual = core.automations.get(rem.id);
      expect(afterManual?.enabled).toBe(true);
      expect(afterManual?.state.nextRunAt).toBe(T0 + 5 * MIN);

      const scheduledDone = waitForRun(core, rem.id);
      core.clock.set(T0 + 5 * MIN);
      await core.automations.tick(core.clock.now());
      expect((await scheduledDone).trigger).toBe("schedule");
      await core.rt.waitForPromptCount(2);
      await waitForSessionIdle(core, sid);
      expect(core.automations.get(rem.id)?.enabled).toBe(true);
    } finally {
      await core.stop();
    }
  });

  it("rejects ambiguous or past schedules", async () => {
    const cwd = makeTmp();
    const core = await bootCore(createSharedStore(), cwd, T0);
    try {
      const sid = await newSession(core, cwd);
      await expect(
        core.automations.createReminder({ sessionId: sid, after: "5m", cron: "* * * * *", prompt: "x" }),
      ).rejects.toMatchObject({ code: "REMINDER_INVALID" });
      await expect(
        core.automations.createReminder({ sessionId: sid, at: T0 - 60 * MIN, prompt: "x" }),
      ).rejects.toMatchObject({ code: "REMINDER_INVALID" });
      expect(core.automations.listReminders(sid)).toHaveLength(0);
    } finally {
      await core.stop();
    }
  });
});
