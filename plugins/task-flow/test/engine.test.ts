import * as fs from "node:fs";
import * as path from "node:path";
import {
  FLOW_CONDITION_POINT,
  FLOW_TRIGGER_POINT,
  type FlowChangedEvent,
  type FlowConditionContribution,
  type FlowConditionResult,
  type FlowOccurrence,
  type FlowTriggerContribution,
} from "@mira/flow-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FlowEngine,
  type EngineCommandMetadata,
  type EngineNotice,
  type EngineStorage,
  type PersistedFlowRule,
} from "../src/engine/index.ts";
import { formatEngineNotice } from "../src/locales.ts";

class MemoryStorage implements EngineStorage {
  readonly data = new Map<string, unknown>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const val = this.data.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }
  async set<T = unknown>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
  async list(prefix = ""): Promise<readonly string[]> {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix));
  }
}

interface HarnessOptions {
  readonly storage?: MemoryStorage;
  readonly headless?: boolean;
  readonly retryBackoffMs?: readonly number[];
  readonly maxFinishedRules?: number;
  readonly maxHandledKeys?: number;
  readonly maxLogEntries?: number;
  readonly maxPending?: number;
  readonly evaluationTimeoutMs?: number;
  readonly drainRetryMs?: number;
  readonly isDraining?: () => boolean;
  readonly onError?: (err: unknown) => void;
  readonly dispatch?: (id: string, input: Record<string, unknown>) => Promise<unknown>;
  readonly extractProducedRefs?: (result: unknown) => readonly string[];
}

function createHarness(opts: HarnessOptions = {}) {
  const storage = opts.storage ?? new MemoryStorage();
  const triggers: FlowTriggerContribution[] = [];
  const conditions: FlowConditionContribution[] = [];
  const commands: EngineCommandMetadata[] = [];
  const notices: EngineNotice[] = [];
  const changes: FlowChangedEvent[] = [];
  const dispatched: Array<{ id: string; input: Record<string, unknown> }> = [];
  const contribListeners = new Set<(point: string) => void>();
  let periodicActive = 0;
  let periodicFn: (() => void | Promise<void>) | undefined;

  const engine = new FlowEngine({
    storage,
    getTriggers: () => triggers,
    getConditions: () => conditions,
    listCommands: () => commands,
    dispatchCommand: async (id, input) => {
      dispatched.push({ id, input });
      if (opts.dispatch) return opts.dispatch(id, input);
      return { ok: true };
    },
    extractProducedRefs: opts.extractProducedRefs,
    onChange: (ev) => changes.push(ev),
    onNotify: (n) => notices.push(n),
    schedulePeriodic: (fn) => {
      periodicActive += 1;
      periodicFn = fn;
      return () => {
        periodicActive -= 1;
        if (periodicActive <= 0) periodicFn = undefined;
      };
    },
    onContributionsChange: (fn) => {
      contribListeners.add(fn);
      return () => contribListeners.delete(fn);
    },
    headless: opts.headless,
    isDraining: opts.isDraining,
    onError: opts.onError,
    retryBackoffMs: opts.retryBackoffMs ?? [100, 200],
    maxFinishedRules: opts.maxFinishedRules,
    maxHandledKeys: opts.maxHandledKeys,
    maxLogEntries: opts.maxLogEntries,
    maxPending: opts.maxPending,
    evaluationTimeoutMs: opts.evaluationTimeoutMs ?? 200,
    drainRetryMs: opts.drainRetryMs,
    clock: { now: () => Date.now() },
  });

  const emitContribChange = (point: string) => {
    for (const fn of contribListeners) fn(point);
  };

  return {
    storage,
    triggers,
    conditions,
    commands,
    notices,
    changes,
    dispatched,
    engine,
    emitContribChange,
    get periodicActive() {
      return periodicActive;
    },
    tickPeriodic: async () => {
      await periodicFn?.();
    },
  };
}

function makeTrigger(
  id: string,
  extra: Partial<FlowTriggerContribution> = {},
): FlowTriggerContribution & { emit: (o: FlowOccurrence) => void } {
  const listeners = new Set<(o: FlowOccurrence) => void>();
  return {
    id,
    title: id,
    description: `Trigger ${id}`,
    paramsSchema: {
      type: "object",
      properties: { channel: { type: "string" } },
      additionalProperties: false,
    },
    subscribe({ emit }) {
      listeners.add(emit);
      return () => listeners.delete(emit);
    },
    ...extra,
    emit(o: FlowOccurrence) {
      for (const fn of listeners) fn(o);
    },
  };
}

const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

afterEach(() => {
  vi.useRealTimers();
});

describe("FlowEngine", () => {
  it("keeps src/engine free of domain-specific words", () => {
    const engineDir = path.resolve(import.meta.dirname, "../src/engine");
    const files = fs.readdirSync(engineDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);

    const forbidden = [
      { name: "issue", re: /issue/i },
      { name: "github", re: /github/i },
      { name: "pull request", re: /pull\s*request/i },
      { name: "pr", re: /\bpr\b/i },
      { name: "session", re: /session/i },
    ];

    const hits: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(path.join(engineDir, file), "utf8");
      for (const rule of forbidden) {
        if (rule.re.test(content)) {
          hits.push(`${file} matched ${rule.name}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it("validates trigger, condition, action, schema, and safeguardOverrides on create", async () => {
    const h = createHarness();
    h.triggers.push(makeTrigger("evt.done"));
    h.conditions.push({
      id: "cond.ready",
      title: "Ready",
      description: "Ready check",
      paramsSchema: {
        type: "object",
        required: ["target"],
        properties: { target: { type: "string" } },
        additionalProperties: false,
      },
      evaluate: async () => ({ status: "met", reason: "ok" }),
    });
    h.commands.push(
      {
        id: "work.start",
        automationAction: true,
        safeguardOverrides: ["skipCheck"],
        inputSchema: {
          type: "object",
          required: ["target"],
          properties: {
            target: { type: "string" },
            count: { type: "number" },
            skipCheck: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
      {
        id: "plain.cmd",
        inputSchema: { type: "object", properties: {} },
      },
    );

    await expect(
      h.engine.create({ on: "missing.trigger", do: [{ command: "work.start", args: { target: "a" } }] }),
    ).rejects.toThrow(/Unknown trigger/i);

    await expect(
      h.engine.create({
        on: "evt.done",
        onParams: { channel: 123 },
        do: [{ command: "work.start", args: { target: "a" } }],
      }),
    ).rejects.toThrow(/Invalid trigger params/i);

    await expect(
      h.engine.create({
        on: "evt.done",
        when: [{ type: "missing.cond" }],
        do: [{ command: "work.start", args: { target: "a" } }],
      }),
    ).rejects.toThrow(/Unknown condition/i);

    await expect(
      h.engine.create({
        on: "evt.done",
        when: [{ type: "cond.ready" }],
        do: [{ command: "work.start", args: { target: "a" } }],
      }),
    ).rejects.toThrow(/target is required/i);

    await expect(
      h.engine.create({
        on: "evt.done",
        do: [{ command: "plain.cmd" }],
      }),
    ).rejects.toThrow(/automationAction/i);

    await expect(
      h.engine.create({
        on: "evt.done",
        do: [{ command: "work.start", args: { target: "a", skipCheck: true } }],
      }),
    ).rejects.toThrow(/safeguard override/i);

    await expect(
      h.engine.create({
        on: "evt.done",
        do: [{ command: "work.start", args: { target: "a", unknownField: 1 } }],
      }),
    ).rejects.toThrow(/unknown argument/i);

    // Placeholders are allowed at create time even for non-string fields.
    const created = await h.engine.create({
      on: "evt.done",
      when: [{ type: "cond.ready", target: "b" }],
      do: [{ command: "work.start", args: { target: "{{data.name}}", count: "{{data.n}}" } }],
    });
    expect(created.status).toBe("waiting");
    h.engine.dispose();
  });

  it("treats missing contributions as waiting and re-checks when they return", async () => {
    const h = createHarness();
    const trigger = makeTrigger("evt.done");
    h.triggers.push(trigger);
    h.commands.push({
      id: "act.run",
      automationAction: true,
      inputSchema: { type: "object", properties: { label: { type: "string" } } },
    });

    const rule = await h.engine.create({
      on: "evt.done",
      do: [{ command: "act.run", args: { label: "go" } }],
    });

    // Remove the command before the occurrence fires.
    h.commands.length = 0;
    trigger.emit({ key: "k1", at: Date.now() + 10, data: {} });
    await flush();

    const waiting = await h.engine.get(rule.id);
    expect(waiting?.rule.status).toBe("waiting");
    expect(waiting?.rule.reason).toMatch(/Waiting for action command "act.run"/);

    // Restore command and notify contribution change.
    h.commands.push({
      id: "act.run",
      automationAction: true,
      inputSchema: { type: "object", properties: { label: { type: "string" } } },
    });
    h.emitContribChange("command");
    await new Promise((r) => setTimeout(r, 15));
    await flush();

    const done = await h.engine.get(rule.id);
    expect(done?.rule.status).toBe("done");
    expect(h.dispatched).toEqual([{ id: "act.run", input: { label: "go" } }]);
    h.engine.dispose();
  });

  it("records baseline on create, supports checkNow, and preserves template types", async () => {
    const h = createHarness();
    const now = Date.now();
    const trigger = makeTrigger("evt.done", {
      scan: async () => [{ key: "old-1", at: now - 5000, data: { n: 1 } }],
    });
    h.triggers.push(trigger);
    h.commands.push({
      id: "act.typed",
      automationAction: true,
      inputSchema: {
        type: "object",
        properties: {
          n: { type: "number" },
          flag: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          text: { type: "string" },
        },
      },
    });

    const baselineRule = await h.engine.create({
      on: "evt.done",
      do: [{ command: "act.typed", args: { n: "{{data.n}}", flag: "{{data.flag}}", tags: "{{data.tags}}", text: "hi {{data.name}}" } }],
    });
    await h.engine.check(baselineRule.id);
    expect(h.dispatched).toHaveLength(0);

    trigger.emit({
      key: "new-1",
      at: now + 5,
      data: { n: 42, flag: true, tags: ["a", "b"], name: "world" },
    });
    await flush();
    expect(h.dispatched).toEqual([
      {
        id: "act.typed",
        input: { n: 42, flag: true, tags: ["a", "b"], text: "hi world" },
      },
    ]);

    const checkNowRule = await h.engine.create({
      on: "evt.done",
      checkNow: true,
      do: [{ command: "act.typed", args: { text: "immediate" } }],
    });
    expect(checkNowRule.status).toBe("done");
    expect(h.dispatched).toHaveLength(2);
    h.engine.dispose();
  });

  it("deduplicates duplicate events, concurrent checks, and refuses second flow.run on running/done rules", async () => {
    const trigger = makeTrigger("evt.done");
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const h2 = createHarness({
      dispatch: async () => {
        markStarted();
        await gate;
        return { ok: true };
      },
    });
    h2.triggers.push(trigger);
    h2.commands.push({
      id: "act.once",
      automationAction: true,
      inputSchema: { type: "object", properties: {} },
    });

    const rule = await h2.engine.create({
      on: "evt.done",
      do: [{ command: "act.once" }],
    });

    const occ: FlowOccurrence = { key: "dup-1", at: Date.now() + 10, data: {} };
    trigger.emit(occ);
    trigger.emit(occ);
    const checks = Promise.all([h2.engine.check(rule.id), h2.engine.check(rule.id)]);

    await started;
    expect((await h2.engine.get(rule.id))?.rule.status).toBe("running");
    await expect(h2.engine.run(rule.id)).rejects.toThrow(/already running/i);

    release();
    await checks;
    await flush();
    expect((await h2.engine.get(rule.id))?.rule.status).toBe("done");
    expect(h2.dispatched).toHaveLength(1);
    await expect(h2.engine.run(rule.id)).rejects.toThrow(/already completed/i);

    h2.engine.dispose();
  });

  it("marks a crashed running rule as interrupted on restart and resumes from nextActionIndex on flow.run", async () => {
    const storage = new MemoryStorage();
    const h1 = createHarness({ storage });
    h1.triggers.push(makeTrigger("evt.done"));
    h1.commands.push(
      { id: "act.one", automationAction: true, inputSchema: { type: "object", properties: {} } },
      { id: "act.two", automationAction: true, inputSchema: { type: "object", properties: {} } },
    );

    const created = await h1.engine.create({
      on: "evt.done",
      do: [{ command: "act.one" }, { command: "act.two" }],
    });
    h1.engine.dispose();

    // Simulate crash right after act.one finished and act.two was persisted as dispatching.
    const saved = (await storage.get<PersistedFlowRule>(`rule:${created.id}`))!;
    await storage.set(`rule:${created.id}`, {
      ...saved,
      status: "running",
      activeRun: {
        runId: "run_crash",
        occurrence: { key: "occ-1", at: Date.now() + 10, data: {} },
        userTriggered: false,
        startedAt: Date.now(),
        nextActionIndex: 1,
        attempt: 1,
        producedRefs: [],
        causalChain: [],
        state: "dispatching",
      },
    });

    const h2 = createHarness({ storage });
    h2.triggers.push(makeTrigger("evt.done"));
    h2.commands.push(
      { id: "act.one", automationAction: true, inputSchema: { type: "object", properties: {} } },
      { id: "act.two", automationAction: true, inputSchema: { type: "object", properties: {} } },
    );
    await h2.engine.start();

    const recovered = await h2.engine.get(created.id);
    expect(recovered?.rule.status).toBe("failed");
    expect(recovered?.rule.reason).toMatch(/interrupted/i);
    expect(h2.dispatched).toHaveLength(0);
    expect(h2.notices.some((n) => n.kind === "interrupted")).toBe(true);

    // Explicit user retry resumes at act.two without repeating act.one.
    const retried = await h2.engine.run(created.id);
    expect(retried.status).toBe("done");
    expect(h2.dispatched.map((d) => d.id)).toEqual(["act.two"]);
    h2.engine.dispose();
  });

  it("retries ok:false/skip/throw with backoff across restarts, re-evaluates conditions before retry, and keeps repeating rules active", async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    let condState: FlowConditionResult["status"] = "met";
    let calls = 0;

    const make = () => {
      const h = createHarness({
        storage,
        retryBackoffMs: [1000, 2000],
        dispatch: async (id) => {
          if (id === "act.one") return { ok: true };
          calls += 1;
          if (calls === 1) return { ok: false, skipped: true, skipReason: "busy", message: "try later" };
          if (calls === 2) return { ok: false, message: "hard fail" };
          throw new Error("boom");
        },
      });
      h.triggers.push(makeTrigger("evt.done"));
      h.conditions.push({
        id: "cond.gate",
        title: "Gate",
        description: "Gate",
        paramsSchema: { type: "object", properties: {} },
        evaluate: async () => ({ status: condState, reason: `state:${condState}` }),
      });
      h.commands.push(
        { id: "act.one", automationAction: true, inputSchema: { type: "object", properties: {} } },
        { id: "act.two", automationAction: true, inputSchema: { type: "object", properties: {} } },
      );
      return h;
    };

    const h1 = make();
    const rule = await h1.engine.create({
      on: "evt.done",
      when: [{ type: "cond.gate" }],
      do: [{ command: "act.one" }, { command: "act.two" }],
      checkNow: true,
    });
    expect(rule.status).toBe("waiting");
    // Raw action message without "Skipped (busy):" prefix or attempt counts.
    expect(rule.reasonDetail).toBe("try later");
    expect(h1.dispatched.map((d) => d.id)).toEqual(["act.one", "act.two"]);

    // Restart while in retry_wait preserves attempt & nextActionIndex.
    h1.engine.dispose();
    const h2 = make();
    await h2.engine.start();

    // Before retry fires, condition becomes waiting -> should hold without burning attempts.
    condState = "waiting";
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(1);
    const heldDuringRetry = await h2.engine.get(rule.id);
    expect(heldDuringRetry?.rule.status).toBe("waiting");
    expect(heldDuringRetry?.rule.reasonDetail).toBeUndefined();

    // Condition becomes met again -> attempt 2 runs (act.one NOT repeated).
    condState = "met";
    await h2.engine.check(rule.id);
    expect(calls).toBe(2);
    expect((await h2.engine.get(rule.id))?.rule.reasonDetail).toBe("hard fail");
    expect(h2.dispatched.map((d) => d.id)).toEqual(["act.two"]);

    // Attempt 3 exhausts retries -> marks failed, sets reasonCode and raw reasonDetail, and notifies.
    await vi.advanceTimersByTimeAsync(2100);
    expect(calls).toBe(3);
    const exhausted = await h2.engine.get(rule.id);
    expect(exhausted?.rule.status).toBe("failed");
    expect(exhausted?.rule.reasonCode).toBe("attempts_exhausted");
    expect(exhausted?.rule.reasonDetail).toBe("boom");
    expect(h2.notices.some((n) => n.kind === "failed")).toBe(true);

    // Repeating rule stays active after one failed occurrence.
    calls = 0;
    const repeat = await h2.engine.create({
      on: "evt.done",
      once: false,
      do: [{ command: "act.two" }],
      checkNow: true,
    });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.advanceTimersByTimeAsync(2100);
    expect((await h2.engine.get(repeat.id))?.rule.status).toBe("waiting");
    h2.engine.dispose();
  });

  it("handles scan/condition errors and timeouts as waiting without advancing lastScanAt", async () => {
    let shouldFail = true;
    const seenSince: number[] = [];
    const h = createHarness({ evaluationTimeoutMs: 50 });
    h.triggers.push(
      makeTrigger("evt.scan", {
        scan: async ({ since }) => {
          seenSince.push(since);
          if (shouldFail) throw new Error("network down");
          return [];
        },
      }),
    );
    h.conditions.push({
      id: "cond.slow",
      title: "Slow",
      description: "Slow",
      paramsSchema: { type: "object", properties: {} },
      evaluate: () => new Promise(() => {}),
    });
    h.commands.push({ id: "act.ok", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const r1 = await h.engine.create({
      on: "evt.scan",
      do: [{ command: "act.ok" }],
    });
    await h.engine.check(r1.id);
    const failedScanSince = seenSince[1]!;
    const afterErr = await h.engine.get(r1.id);
    expect(afterErr?.rule.status).toBe("waiting");
    expect(afterErr?.rule.reason).toMatch(/network down/);
    expect(h.dispatched).toHaveLength(0);

    shouldFail = false;
    await h.engine.check(r1.id);
    expect(seenSince[2]).toBe(failedScanSince);

    const r2 = await h.engine.create({
      on: "evt.scan",
      when: [{ type: "cond.slow" }],
      checkNow: true,
      do: [{ command: "act.ok" }],
    });
    expect(r2.status).toBe("waiting");
    expect(r2.reason).toMatch(/timed out/);
    expect(h.dispatched).toHaveLength(0);
    h.engine.dispose();
  });

  it("notifies blocked once per distinct reason, drops unmet, and manages periodic timer only while active", async () => {
    let status: FlowConditionResult["status"] = "blocked";
    let reason = "dep closed";
    const h = createHarness();
    const trigger = makeTrigger("evt.done");
    h.triggers.push(trigger);
    h.conditions.push({
      id: "cond.check",
      title: "Check",
      description: "Check",
      paramsSchema: { type: "object", properties: {} },
      evaluate: async () => ({ status, reason }),
    });
    h.commands.push({ id: "act.ok", automationAction: true, inputSchema: { type: "object", properties: {} } });

    expect(h.periodicActive).toBe(0);
    const rule = await h.engine.create({
      on: "evt.done",
      when: [{ type: "cond.check" }],
      checkNow: true,
      do: [{ command: "act.ok" }],
    });
    expect(h.periodicActive).toBe(1);
    expect(rule.status).toBe("blocked");
    expect(h.notices.filter((n) => n.kind === "blocked")).toHaveLength(1);

    // Same reason should not notify again, and consecutive logs should merge.
    await h.engine.check(rule.id);
    expect(h.notices.filter((n) => n.kind === "blocked")).toHaveLength(1);
    const detail = await h.engine.get(rule.id);
    const blockedLog = detail?.log.find((e) => e.outcome === "blocked");
    expect(blockedLog?.count).toBe(2);
    expect(blockedLog?.lastAt).toBeGreaterThanOrEqual(blockedLog?.at ?? 0);

    // New reason notifies again.
    reason = "different blocker";
    await h.engine.check(rule.id);
    expect(h.notices.filter((n) => n.kind === "blocked")).toHaveLength(2);

    // Unmet drops occurrence without failing or notifying.
    status = "unmet";
    reason = "not relevant";
    await h.engine.check(rule.id);
    expect((await h.engine.get(rule.id))?.rule.status).toBe("waiting");

    await h.engine.cancel(rule.id);
    expect(h.periodicActive).toBe(0);
    h.engine.dispose();
  });

  it("detects causal cycles (AsyncLocalStorage and refs) and enforces the rate breaker", async () => {
    const trigger = makeTrigger("evt.loop");
    const h = createHarness({
      extractProducedRefs: (res) =>
        res && typeof res === "object" && Array.isArray((res as { refs?: unknown }).refs)
          ? ((res as { refs: string[] }).refs)
          : [],
      dispatch: async (_id, input) => {
        if (input.emitSelf === true) {
          trigger.emit({ key: `self-${Date.now()}-${Math.random()}`, at: Date.now() + 10, data: {} });
        }
        return { ok: true, refs: input.produce ? [String(input.produce)] : [] };
      },
    });
    h.triggers.push(trigger);
    h.commands.push({
      id: "act.loop",
      automationAction: true,
      inputSchema: {
        type: "object",
        properties: {
          emitSelf: { type: "boolean" },
          produce: { type: "string" },
        },
      },
    });

    // ALS cycle: rule emits an occurrence synchronously while executing.
    const alsRule = await h.engine.create({
      on: "evt.loop",
      once: false,
      do: [{ command: "act.loop", args: { emitSelf: true } }],
    });
    trigger.emit({ key: "start-als", at: Date.now() + 5, data: {} });
    await flush();
    expect((await h.engine.get(alsRule.id))?.rule.status).toBe("failed");
    expect(h.notices.some((n) => n.kind === "cycle")).toBe(true);

    // Ref-intersection cycle: rule produces ref "r-1" and later receives occurrence with ref "r-1".
    const refRule = await h.engine.create({
      on: "evt.loop",
      once: false,
      do: [{ command: "act.loop", args: { produce: "r-1" } }],
    });
    trigger.emit({ key: "ref-1", at: Date.now() + 10, data: {} });
    await flush();
    trigger.emit({ key: "ref-2", at: Date.now() + 20, data: {}, refs: ["r-1"] });
    await flush();
    expect((await h.engine.get(refRule.id))?.rule.status).toBe("failed");

    // Rate breaker: > 10 runs in 10 minutes stops the rule.
    const rateRule = await h.engine.create({
      on: "evt.loop",
      once: false,
      do: [{ command: "act.loop", args: {} }],
    });
    const base = Date.now() + 100;
    for (let i = 1; i <= 11; i++) {
      trigger.emit({ key: `rate-${i}`, at: base + i, data: {} });
      await flush();
    }
    expect((await h.engine.get(rateRule.id))?.rule.status).toBe("failed");
    expect(h.notices.some((n) => n.kind === "rate_limited")).toBe(true);
    h.engine.dispose();
  });

  it("caps logs, finished rules, and handled keys without re-firing evicted occurrences", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      maxLogEntries: 5,
      maxFinishedRules: 2,
      maxHandledKeys: 3,
    });
    const trigger = makeTrigger("evt.done");
    h.triggers.push(trigger);
    h.commands.push({ id: "act.ok", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const r1 = await h.engine.create({ on: "evt.done", checkNow: true, do: [{ command: "act.ok" }] });
    vi.advanceTimersByTime(10);
    const r2 = await h.engine.create({ on: "evt.done", checkNow: true, do: [{ command: "act.ok" }] });
    vi.advanceTimersByTime(10);
    const r3 = await h.engine.create({ on: "evt.done", checkNow: true, do: [{ command: "act.ok" }] });
    vi.useRealTimers();

    const finishedList = await h.engine.list({ includeFinished: true });
    expect(finishedList).toHaveLength(2);
    expect(await h.engine.get(r1.id)).toBeUndefined();
    expect(await h.engine.get(r2.id)).toBeDefined();
    expect(await h.engine.get(r3.id)).toBeDefined();

    // Handled key cap + floorAt prevents old evicted occurrence from re-firing.
    const r4 = await h.engine.create({ on: "evt.done", once: false, do: [{ command: "act.ok" }] });
    const t0 = Date.now() + 100;
    for (let i = 0; i < 6; i++) {
      trigger.emit({ key: `evict-${i}`, at: t0 + i * 10, data: {} });
      await flush();
    }
    const callsBefore = h.dispatched.length;
    trigger.emit({ key: "evict-0", at: t0, data: {} });
    await flush();
    expect(h.dispatched.length).toBe(callsBefore);

    const detail = await h.engine.get(r4.id);
    expect((detail?.log.length ?? 0)).toBeLessThanOrEqual(5);
    h.engine.dispose();
  });

  it("never evaluates, subscribes, scans, or starts timers in headless mode", async () => {
    const storage = new MemoryStorage();
    let subscribed = 0;
    let scanned = 0;
    const h = createHarness({ storage, headless: true });
    h.triggers.push(
      makeTrigger("evt.done", {
        subscribe: () => {
          subscribed += 1;
          return () => {};
        },
        scan: async () => {
          scanned += 1;
          return [];
        },
      }),
    );
    h.commands.push({ id: "act.ok", automationAction: true, inputSchema: { type: "object", properties: {} } });

    await h.engine.start();
    const rule = await h.engine.create({
      on: "evt.done",
      checkNow: true,
      do: [{ command: "act.ok" }],
    });
    await h.engine.check();
    expect(rule.status).toBe("waiting");
    expect(subscribed).toBe(0);
    expect(scanned).toBe(0);
    expect(h.periodicActive).toBe(0);
    expect(h.dispatched).toHaveLength(0);
    h.engine.dispose();
  });

  it("evaluates all pending occurrences without head-of-line blocking, prefers blocked over waiting, and bounds pending", async () => {
    const h = createHarness({ maxPending: 2 });
    const trigger = makeTrigger("evt.multi");
    h.triggers.push(trigger);
    h.conditions.push({
      id: "cond.byKey",
      title: "ByKey",
      description: "ByKey",
      paramsSchema: { type: "object", properties: {} },
      evaluate: async ({ occurrence }) => {
        const mode = occurrence.data.mode as FlowConditionResult["status"];
        return { status: mode, reason: `mode:${String(mode)}` };
      },
    });
    h.commands.push({
      id: "act.multi",
      automationAction: true,
      inputSchema: { type: "object", properties: { name: { type: "string" } } },
    });

    const rule = await h.engine.create({
      on: "evt.multi",
      once: false,
      when: [{ type: "cond.byKey" }],
      do: [{ command: "act.multi", args: { name: "{{data.name}}" } }],
    });

    const base = Date.now() + 10;
    trigger.emit({ key: "wait-1", at: base, data: { mode: "waiting", name: "w" } });
    await flush();
    trigger.emit({ key: "block-1", at: base + 1, data: { mode: "blocked", name: "b" } });
    await flush();
    // Third occurrence is met and must NOT be blocked by wait-1 / block-1 ahead of it!
    trigger.emit({ key: "met-1", at: base + 2, data: { mode: "met", name: "m" } });
    await flush();

    expect(h.dispatched).toEqual([{ id: "act.multi", input: { name: "m" } }]);
    const detail = await h.engine.get(rule.id);
    // Blocked wins over waiting for rule status.
    expect(detail?.rule.status).toBe("blocked");
    expect(detail?.rule.reason).toBe("mode:blocked");

    // Adding a third held occurrence exceeds maxPending=2 -> drops oldest non-synthetic.
    trigger.emit({ key: "wait-2", at: base + 3, data: { mode: "waiting", name: "w2" } });
    await flush();
    const afterCap = await h.engine.get(rule.id);
    expect(afterCap?.log.some((e) => e.outcome === "dropped" && e.occurrenceKey === "wait-1")).toBe(true);
    h.engine.dispose();
  });

  it("retains causal run refs for 30 days and uses 24h scan overlap bounded by baselineAt", async () => {
    vi.useFakeTimers();
    const startTime = Date.now();
    const trigger = makeTrigger("evt.long");
    const seenSince: number[] = [];
    let scanItems: FlowOccurrence[] = [];

    const h = createHarness({
      extractProducedRefs: (res) =>
        res && typeof res === "object" && Array.isArray((res as { refs?: unknown }).refs)
          ? (res as { refs: string[] }).refs
          : [],
      dispatch: async () => ({ ok: true, refs: ["long-ref-1"] }),
    });
    h.triggers.push(
      makeTrigger("evt.long", {
        subscribe: trigger.subscribe,
        scan: async ({ since }) => {
          seenSince.push(since);
          return scanItems;
        },
      }),
    );
    h.commands.push({ id: "act.long", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await h.engine.create({
      on: "evt.long",
      once: false,
      do: [{ command: "act.long" }],
    });

    // Run once producing "long-ref-1".
    trigger.emit({ key: "start-long", at: startTime + 100, data: {} });
    await vi.advanceTimersByTimeAsync(1);
    expect(h.dispatched).toHaveLength(1);

    // Advance 20 days: causal memory (30d) must still catch the cycle!
    const twentyDaysMs = 20 * 24 * 60 * 60 * 1000;
    vi.advanceTimersByTime(twentyDaysMs);
    const lateAt = startTime + twentyDaysMs - 12 * 60 * 60 * 1000; // 12h before now
    scanItems = [{ key: "late-1", at: lateAt, data: {}, refs: ["long-ref-1"] }];
    await h.engine.check(rule.id);
    // Scan since must use 24h overlap (still >= baselineAt) so late-1 (12h ago) is found.
    expect(seenSince[seenSince.length - 1]).toBe(startTime);
    const afterCycle = await h.engine.get(rule.id);
    expect(afterCycle?.rule.status).toBe("failed");
    expect(afterCycle?.rule.reasonCode).toBe("cycle");
    expect(h.dispatched).toHaveLength(1);
    h.engine.dispose();
  });

  it("keeps repeating rules active when interrupted on restart (only dropping that occurrence)", async () => {
    const storage = new MemoryStorage();
    const h1 = createHarness({ storage });
    const t1 = makeTrigger("evt.rep");
    h1.triggers.push(t1);
    h1.commands.push({ id: "act.rep", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await h1.engine.create({
      on: "evt.rep",
      once: false,
      do: [{ command: "act.rep" }],
    });
    h1.engine.dispose();

    const saved = (await storage.get<PersistedFlowRule>(`rule:${rule.id}`))!;
    await storage.set(`rule:${rule.id}`, {
      ...saved,
      status: "running",
      activeRun: {
        runId: "run_rep_crash",
        occurrence: { key: "rep-1", at: Date.now() + 5, data: {} },
        userTriggered: false,
        startedAt: Date.now(),
        nextActionIndex: 0,
        attempt: 1,
        producedRefs: [],
        causalChain: [],
        state: "dispatching",
      },
    });

    const h2 = createHarness({ storage });
    const t2 = makeTrigger("evt.rep");
    h2.triggers.push(t2);
    h2.commands.push({ id: "act.rep", automationAction: true, inputSchema: { type: "object", properties: {} } });
    await h2.engine.start();

    const recovered = await h2.engine.get(rule.id);
    expect(recovered?.rule.status).toBe("waiting");
    expect(recovered?.rule.reasonCode).toBe("interrupted");
    expect(h2.notices.some((n) => n.kind === "interrupted" && n.reasonCode === "interrupted")).toBe(true);
    expect(h2.dispatched).toHaveLength(0);

    // Repeating rule continues handling later occurrences.
    t2.emit({ key: "rep-2", at: Date.now() + 100, data: {} });
    await flush();
    expect(h2.dispatched).toHaveLength(1);
    h2.engine.dispose();
  });

  it("makes start retryable, isolates failing rules in check(), and coalesces contribution bursts", async () => {
    const errors: unknown[] = [];
    const storage = new MemoryStorage();
    let failList = true;
    const origList = storage.list.bind(storage);
    storage.list = async (prefix) => {
      if (failList) throw new Error("storage offline");
      return origList(prefix);
    };

    const h = createHarness({ storage, onError: (e) => errors.push(e) });
    let scanCount = 0;
    h.triggers.push(
      makeTrigger("evt.burst", {
        scan: async () => {
          scanCount += 1;
          return [];
        },
      }),
    );
    h.commands.push({ id: "act.ok", automationAction: true, inputSchema: { type: "object", properties: {} } });

    await expect(h.engine.start()).rejects.toThrow(/storage offline/);
    failList = false;
    await h.engine.start();

    await h.engine.create({ on: "evt.burst", do: [{ command: "act.ok" }] });
    const beforeBurst = scanCount;
    // Emit 5 contribution changes synchronously -> coalesced into 1 check scan.
    h.emitContribChange(FLOW_TRIGGER_POINT);
    h.emitContribChange(FLOW_CONDITION_POINT);
    h.emitContribChange("command");
    h.emitContribChange(FLOW_TRIGGER_POINT);
    h.emitContribChange("command");
    await new Promise((r) => setTimeout(r, 20));
    expect(scanCount - beforeBurst).toBe(1);

    // Rule isolation: corrupt one rule's get so it throws, verify another rule still runs.
    const rBad = await h.engine.create({ on: "evt.burst", do: [{ command: "act.ok" }] });
    const rGood = await h.engine.create({ on: "evt.burst", do: [{ command: "act.ok" }] });
    const origGet = storage.get.bind(storage);
    storage.get = async <T = unknown>(key: string): Promise<T | undefined> => {
      if (key === `rule:${rBad.id}`) throw new Error("corrupt row");
      return origGet<T>(key);
    };
    const beforeIsolated = scanCount;
    await h.engine.check();
    expect(scanCount).toBeGreaterThan(beforeIsolated);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(rGood.id).not.toBe(rBad.id);
    h.engine.dispose();
  });

  it("localizes engine notices in zh/en without leaking English engine sentences or raw rule ids", () => {
    const zhInterrupted = formatEngineNotice(
      { kind: "interrupted", reasonCode: "interrupted", ruleId: "flow_abc123", reason: "Interrupted while running" },
      "zh",
    );
    expect(zhInterrupted.message).not.toMatch(/flow_abc123|Interrupted/);

    const zhRate = formatEngineNotice(
      {
        kind: "rate_limited",
        reasonCode: "rate_limited",
        ruleId: "flow_abc123",
        ruleName: "构建后通知",
        reason: "Rate limit exceeded",
        detail: { maxRuns: 10, windowMinutes: 10 },
      },
      "zh",
    );
    expect(zhRate.message).toContain("构建后通知");
    expect(zhRate.message).not.toMatch(/flow_abc123|Rate limit/);

    const zhBlocked = formatEngineNotice(
      { kind: "blocked", ruleId: "flow_abc123", reason: "Dependency #4 closed as not planned" },
      "zh",
    );
    // Condition-returned reason is shown as given.
    expect(zhBlocked.message).toContain("Dependency #4 closed as not planned");
    expect(zhBlocked.message).not.toContain("flow_abc123");
  });

  it("does not re-notify blocked across transient scan or condition errors, but re-arms on genuine waiting", async () => {
    let scanFail = false;
    let condMode: "blocked" | "waiting" | "error" = "blocked";
    const h = createHarness();
    h.triggers.push(
      makeTrigger("evt.blk", {
        scan: async () => {
          if (scanFail) throw new Error("temp network");
          return [];
        },
      }),
    );
    h.conditions.push({
      id: "cond.blk",
      title: "Blk",
      description: "Blk",
      paramsSchema: { type: "object", properties: {} },
      evaluate: async () => {
        if (condMode === "error") throw new Error("temp timeout");
        return { status: condMode, reason: condMode === "blocked" ? "dep closed" : "reopened" };
      },
    });
    h.commands.push({ id: "act.blk", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await h.engine.create({
      on: "evt.blk",
      when: [{ type: "cond.blk" }],
      checkNow: true,
      do: [{ command: "act.blk" }],
    });
    expect(h.notices.filter((n) => n.kind === "blocked")).toHaveLength(1);

    // Transient scan error -> same blocked must NOT notify again.
    scanFail = true;
    await h.engine.check(rule.id);
    expect((await h.engine.get(rule.id))?.rule.reasonCode).toBe("scan_error");
    scanFail = false;
    await h.engine.check(rule.id);
    expect(h.notices.filter((n) => n.kind === "blocked")).toHaveLength(1);

    // Transient condition error -> same blocked must NOT notify again.
    condMode = "error";
    await h.engine.check(rule.id);
    expect((await h.engine.get(rule.id))?.rule.reasonCode).toBe("condition_error");
    condMode = "blocked";
    await h.engine.check(rule.id);
    expect(h.notices.filter((n) => n.kind === "blocked")).toHaveLength(1);

    // Genuine waiting re-arms blocked notification.
    condMode = "waiting";
    await h.engine.check(rule.id);
    condMode = "blocked";
    await h.engine.check(rule.id);
    expect(h.notices.filter((n) => n.kind === "blocked")).toHaveLength(2);
    h.engine.dispose();
  });

  it("skips recovery, evaluation, live dispatch, and manual run while draining for upgrade", async () => {
    const storage = new MemoryStorage();
    let draining = true;
    const h1 = createHarness({ storage });
    h1.triggers.push(makeTrigger("evt.dr"));
    h1.commands.push({ id: "act.dr", automationAction: true, inputSchema: { type: "object", properties: {} } });
    const rule = await h1.engine.create({ on: "evt.dr", do: [{ command: "act.dr" }] });
    h1.engine.dispose();

    const saved = (await storage.get<PersistedFlowRule>(`rule:${rule.id}`))!;
    await storage.set(`rule:${rule.id}`, {
      ...saved,
      status: "running",
      activeRun: {
        runId: "run_drain",
        occurrence: { key: "dr-1", at: Date.now() + 10, data: {} },
        userTriggered: false,
        startedAt: Date.now(),
        nextActionIndex: 0,
        attempt: 1,
        producedRefs: [],
        causalChain: [],
        state: "dispatching",
      },
    });

    const h2 = createHarness({ storage, isDraining: () => draining });
    const t2 = makeTrigger("evt.dr");
    h2.triggers.push(t2);
    h2.commands.push({ id: "act.dr", automationAction: true, inputSchema: { type: "object", properties: {} } });
    await h2.engine.start();

    // Must NOT mark interrupted while draining!
    expect((await h2.engine.get(rule.id))?.rule.status).toBe("running");
    expect(h2.notices).toHaveLength(0);
    await h2.engine.check();
    await expect(h2.engine.run(rule.id)).rejects.toThrow(/draining/i);
    draining = false;
    h2.engine.dispose();
  });

  it("cancels a failed rule (clearing failedProgress, logging, emitting, blocking run) while done/cancelled stay no-ops", async () => {
    const storage = new MemoryStorage();
    const h = createHarness({ storage });
    h.triggers.push(makeTrigger("evt.cf"));
    h.commands.push({ id: "act.cf", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await h.engine.create({ on: "evt.cf", do: [{ command: "act.cf" }] });
    const saved = (await storage.get<PersistedFlowRule>(`rule:${rule.id}`))!;
    await storage.set(`rule:${rule.id}`, {
      ...saved,
      status: "failed",
      reason: "Interrupted",
      reasonCode: "interrupted",
      failedProgress: {
        occurrence: { key: "cf-1", at: Date.now(), data: {} },
        nextActionIndex: 0,
        producedRefs: [],
        interrupted: true,
        failedAt: Date.now(),
      },
    });

    const changesBefore = h.changes.length;
    const cancelled = await h.engine.cancel(rule.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.reasonCode).toBe("cancelled");
    expect(h.changes.slice(changesBefore).some((e) => e.action === "cancelled" && e.ruleId === rule.id)).toBe(true);

    const persistedAfter = await storage.get<PersistedFlowRule>(`rule:${rule.id}`);
    expect(persistedAfter?.failedProgress).toBeUndefined();
    const detail = await h.engine.get(rule.id);
    expect(detail?.log.some((e) => e.outcome === "cancelled")).toBe(true);

    await expect(h.engine.run(rule.id)).rejects.toThrow(/cancelled/i);

    // Repeating cancel on cancelled is a no-op.
    const changesAfterCancel = h.changes.length;
    const cancelledAgain = await h.engine.cancel(rule.id);
    expect(cancelledAgain.status).toBe("cancelled");
    expect(h.changes.length).toBe(changesAfterCancel);

    // Cancel on done is also a no-op.
    const doneRule = await h.engine.create({ on: "evt.cf", checkNow: true, do: [{ command: "act.cf" }] });
    expect(doneRule.status).toBe("done");
    const changesAfterDone = h.changes.length;
    const doneAgain = await h.engine.cancel(doneRule.id);
    expect(doneAgain.status).toBe("done");
    expect(h.changes.length).toBe(changesAfterDone);

    h.engine.dispose();
  });

  it("ends the rule as cancelled with no notification when unmet returns final: true, while plain unmet only drops the occurrence", async () => {
    const h = createHarness();
    const trigger = makeTrigger("evt.fin");
    let finalFlag = false;
    let reasonText = "Not applicable for this occurrence";

    h.triggers.push(trigger);
    h.conditions.push({
      id: "cond.fin",
      title: "Fin",
      description: "Fin",
      paramsSchema: { type: "object", properties: {} },
      evaluate: async () => ({
        status: "unmet",
        reason: reasonText,
        ...(finalFlag ? { final: true } : {}),
      }),
    });
    h.commands.push({ id: "act.fin", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await h.engine.create({
      on: "evt.fin",
      when: [{ type: "cond.fin" }],
      do: [{ command: "act.fin" }],
    });

    // Plain unmet drops only that occurrence and keeps rule waiting.
    trigger.emit({ key: "u-1", at: Date.now() + 10, data: {} });
    await flush();
    expect((await h.engine.get(rule.id))?.rule.status).toBe("waiting");
    expect(h.notices).toHaveLength(0);

    // final: true ends the rule as cancelled, keeps condition reason verbatim, logs, emits flow.changed, no notification.
    finalFlag = true;
    reasonText = "Target was already archived";
    const changesBefore = h.changes.length;
    trigger.emit({ key: "u-2", at: Date.now() + 20, data: {} });
    await flush();

    const ended = await h.engine.get(rule.id);
    expect(ended?.rule.status).toBe("cancelled");
    expect(ended?.rule.reason).toBe("Target was already archived");
    expect(ended?.rule.reasonCode).toBeUndefined();
    expect(ended?.log.some((e) => e.outcome === "unmet" && e.reason === "Target was already archived")).toBe(true);
    expect(h.changes.slice(changesBefore).some((e) => e.action === "cancelled" && e.ruleId === rule.id)).toBe(true);
    expect(h.notices).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
    h.engine.dispose();
  });

  it("persists checkNow occurrence in headless create() and runs once on next normal start", async () => {
    const storage = new MemoryStorage();
    const headless = createHarness({ storage, headless: true });
    headless.triggers.push({ id: "t.hl", title: "HL", description: "HL", paramsSchema: { type: "object", properties: {} } });
    headless.commands.push({ id: "act.hl", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await headless.engine.create({
      on: "t.hl",
      do: [{ command: "act.hl" }],
      checkNow: true,
    });
    expect(headless.dispatched).toHaveLength(0);
    expect(headless.periodicActive).toBe(0);
    headless.engine.dispose();

    const normal = createHarness({ storage });
    normal.triggers.push({ id: "t.hl", title: "HL", description: "HL", paramsSchema: { type: "object", properties: {} } });
    normal.commands.push({ id: "act.hl", automationAction: true, inputSchema: { type: "object", properties: {} } });
    await normal.engine.start();
    await flush();

    expect(normal.dispatched).toHaveLength(1);
    expect((await normal.engine.get(rule.id))?.rule.status).toBe("done");
    normal.engine.dispose();
  });

  it("rejects cancel() immediately while a rule is running", async () => {
    let releaseAction!: () => void;
    const actionGate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });
    const h = createHarness({
      dispatch: async () => {
        await actionGate;
        return { ok: true };
      },
    });
    const trigger = makeTrigger("t.cancel-run");
    h.triggers.push(trigger);
    h.commands.push({ id: "act.slow", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await h.engine.create({
      on: "t.cancel-run",
      do: [{ command: "act.slow" }],
    });
    trigger.emit({ key: "k1", at: Date.now() + 10, data: {} });
    await flush();

    // Rejects immediately without waiting for actionGate.
    await expect(h.engine.cancel(rule.id)).rejects.toThrow(/running/i);

    releaseAction();
    await flush();
    expect((await h.engine.get(rule.id))?.rule.status).toBe("done");
    h.engine.dispose();
  });

  it("runs deferred startup and contribution catch-up after draining ends, with no timer when no rules exist", async () => {
    let draining = true;
    const storage = new MemoryStorage();

    // Case A: no rules -> no periodic timer once catch-up finishes.
    const empty = createHarness({ storage, isDraining: () => draining, drainRetryMs: 30 });
    await empty.engine.start();
    expect(empty.periodicActive).toBe(0);
    draining = false;
    await new Promise((r) => setTimeout(r, 80));
    expect(empty.periodicActive).toBe(0);
    empty.engine.dispose();

    // Case B: pending checkNow rule created before start.
    draining = true;
    const h = createHarness({ storage, isDraining: () => draining, drainRetryMs: 30 });
    h.triggers.push({ id: "t.drain", title: "Drain", description: "Drain", paramsSchema: { type: "object", properties: {} } });
    h.commands.push({ id: "act.drain", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const hl = createHarness({ storage, headless: true });
    hl.triggers.push({ id: "t.drain", title: "Drain", description: "Drain", paramsSchema: { type: "object", properties: {} } });
    hl.commands.push({ id: "act.drain", automationAction: true, inputSchema: { type: "object", properties: {} } });
    const rule = await hl.engine.create({
      on: "t.drain",
      do: [{ command: "act.drain" }],
      checkNow: true,
    });
    hl.engine.dispose();

    await h.engine.start();
    expect(h.dispatched).toHaveLength(0);
    expect(h.periodicActive).toBe(0);

    // Contribution change during drain is also deferred until drain ends.
    h.emitContribChange(FLOW_TRIGGER_POINT);
    // Let the coalescing timer fire while still draining so catch-up must re-arm.
    await new Promise((r) => setTimeout(r, 80));
    expect(h.dispatched).toHaveLength(0);

    draining = false;
    await new Promise((r) => setTimeout(r, 150));
    expect(h.dispatched).toHaveLength(1);
    expect((await h.engine.get(rule.id))?.rule.status).toBe("done");
    h.engine.dispose();
  });

  it("schedules catch-up for a checkNow rule created while draining on an already-running engine", async () => {
    let draining = false;
    const h = createHarness({ isDraining: () => draining, drainRetryMs: 30 });
    h.triggers.push({ id: "t.drain-create", title: "Drain Create", description: "Drain Create", paramsSchema: { type: "object", properties: {} } });
    h.commands.push({ id: "act.drain-create", automationAction: true, inputSchema: { type: "object", properties: {} } });

    await h.engine.start();
    draining = true;
    const rule = await h.engine.create({
      on: "t.drain-create",
      do: [{ command: "act.drain-create" }],
      checkNow: true,
    });
    expect(h.dispatched).toHaveLength(0);

    draining = false;
    await new Promise((r) => setTimeout(r, 150));
    expect(h.dispatched).toHaveLength(1);
    expect((await h.engine.get(rule.id))?.rule.status).toBe("done");
    h.engine.dispose();
  });

  it("rejects prototype-inherited action args and prevents __proto__ pollution in template rendering", async () => {
    const { renderTemplateArgs } = await import("../src/engine/template.ts");
    const rendered = renderTemplateArgs(
      JSON.parse('{"__proto__":{"polluted":true},"ok":"{{name}}"}') as Record<string, unknown>,
      { name: "alice" },
    );
    expect(Object.getPrototypeOf(rendered)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(rendered.ok).toBe("alice");

    const h = createHarness();
    h.triggers.push({ id: "t.proto", title: "Proto", description: "Proto", paramsSchema: { type: "object", properties: {} } });
    h.commands.push({
      id: "act.proto",
      automationAction: true,
      inputSchema: { type: "object", properties: { msg: { type: "string" } } },
    });
    await expect(
      h.engine.create({
        on: "t.proto",
        do: [{ command: "act.proto", args: { toString: "bad" } }],
      }),
    ).rejects.toThrow(/unknown argument/i);

    h.conditions.push({
      id: "c.proto",
      title: "Proto Cond",
      description: "Proto Cond",
      paramsSchema: {
        type: "object",
        properties: { flag: { type: "boolean" } },
        additionalProperties: false,
      },
      evaluate: async () => ({ status: "met", reason: "ok" }),
    });
    const badCond = JSON.parse('{"type":"c.proto","__proto__":{"polluted":true}}') as {
      type: string;
    } & Record<string, unknown>;
    await expect(
      h.engine.create({
        on: "t.proto",
        when: [badCond],
        do: [{ command: "act.proto" }],
      }),
    ).rejects.toThrow(/unknown.*__proto__|__proto__/i);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    h.engine.dispose();
  });

  it("logs and merges empty periodic scans into one evaluation entry with count", async () => {
    const h = createHarness();
    h.triggers.push({
      id: "t.scan-empty",
      title: "Empty Scan",
      description: "Empty Scan",
      paramsSchema: { type: "object", properties: {} },
      scan: async () => [],
    });
    h.commands.push({ id: "act.scan-empty", automationAction: true, inputSchema: { type: "object", properties: {} } });

    const rule = await h.engine.create({
      on: "t.scan-empty",
      do: [{ command: "act.scan-empty" }],
    });
    await h.engine.check(rule.id);
    await h.engine.check(rule.id);
    await h.engine.check(rule.id);

    const detail = await h.engine.get(rule.id);
    const scanLogs = (detail?.log ?? []).filter((e) =>
      e.reason?.includes("found no new occurrences"),
    );
    expect(scanLogs).toHaveLength(1);
    expect(scanLogs[0]?.count).toBe(3);
    h.engine.dispose();
  });

  it("handles crash between recordHandledKeys and saveRule(claimed) with 1 run, and crash after claim with no rerun", async () => {
    // Fault 1: crash right after handled key is written (before claim is written).
    const storage1 = new MemoryStorage();
    const writeOrder1: string[] = [];
    let crashed1 = false;
    const origSet1 = storage1.set.bind(storage1);
    storage1.set = async <T>(key: string, value: T) => {
      if (key.startsWith("handled:")) {
        writeOrder1.push("handled");
      }
      if (key.startsWith("rule:") && (value as PersistedFlowRule).status === "running") {
        writeOrder1.push("running");
        if (!crashed1) {
          crashed1 = true;
          throw new Error("simulated crash before claim write");
        }
      }
      return origSet1(key, value);
    };

    const h1 = createHarness({ storage: storage1 });
    const trig1 = makeTrigger("t.crash1");
    h1.triggers.push(trig1);
    h1.commands.push({ id: "act.crash1", automationAction: true, inputSchema: { type: "object", properties: {} } });
    const rule1 = await h1.engine.create({ on: "t.crash1", do: [{ command: "act.crash1" }] });
    trig1.emit({ key: "ck-1", at: Date.now() + 10, data: {} });
    await flush();
    expect(crashed1).toBe(true);
    expect(writeOrder1).toEqual(["handled", "running"]);
    expect(h1.dispatched).toHaveLength(0);
    h1.engine.dispose();

    const h1After = createHarness({ storage: storage1 });
    h1After.triggers.push({ id: "t.crash1", title: "C1", description: "C1", paramsSchema: { type: "object", properties: {} } });
    h1After.commands.push({ id: "act.crash1", automationAction: true, inputSchema: { type: "object", properties: {} } });
    await h1After.engine.start();
    await flush();
    expect(h1After.dispatched).toHaveLength(1);
    expect((await h1After.engine.get(rule1.id))?.rule.status).toBe("done");
    h1After.engine.dispose();

    // Fault 2: crash right after claim is written (before dispatch completes).
    const storage2 = new MemoryStorage();
    let crashed2 = false;
    const h2 = createHarness({
      storage: storage2,
      dispatch: async () => {
        if (!crashed2) {
          crashed2 = true;
          throw new Error("simulated crash after claim write");
        }
        return { ok: true };
      },
    });
    const trig2 = makeTrigger("t.crash2");
    h2.triggers.push(trig2);
    h2.commands.push({ id: "act.crash2", automationAction: true, inputSchema: { type: "object", properties: {} } });
    const rule2 = await h2.engine.create({ on: "t.crash2", do: [{ command: "act.crash2" }] });
    trig2.emit({ key: "ck-2", at: Date.now() + 10, data: {} });
    await flush();
    expect(crashed2).toBe(true);
    h2.engine.dispose();

    // Simulate interrupted state persisted as running on restart.
    const raw = await storage2.get<PersistedFlowRule>(`rule:${rule2.id}`);
    if (raw) {
      await storage2.set(`rule:${rule2.id}`, {
        ...raw,
        status: "running",
        activeRun: {
          runId: "run_crash",
          occurrence: { key: "ck-2", at: Date.now(), data: {}, refs: [] },
          userTriggered: false,
          startedAt: Date.now(),
          nextActionIndex: 0,
          attempt: 1,
          producedRefs: [],
          causalChain: [],
          state: "dispatching",
        },
      });
    }

    const h2After = createHarness({ storage: storage2 });
    h2After.triggers.push({ id: "t.crash2", title: "C2", description: "C2", paramsSchema: { type: "object", properties: {} } });
    h2After.commands.push({ id: "act.crash2", automationAction: true, inputSchema: { type: "object", properties: {} } });
    await h2After.engine.start();
    await flush();
    expect(h2After.dispatched).toHaveLength(0);
    expect((await h2After.engine.get(rule2.id))?.rule.status).toBe("failed");
    expect((await h2After.engine.get(rule2.id))?.rule.reasonCode).toBe("interrupted");
    h2After.engine.dispose();
  });

  it("retries deferred drain catch-up after transient storage error with no unhandled rejection, and clears timer on dispose", async () => {
    const storage = new MemoryStorage();
    const hl = createHarness({ storage, headless: true });
    hl.triggers.push({ id: "t.drain-err", title: "DE", description: "DE", paramsSchema: { type: "object", properties: {} } });
    hl.commands.push({ id: "act.drain-err", automationAction: true, inputSchema: { type: "object", properties: {} } });
    const rule = await hl.engine.create({
      on: "t.drain-err",
      do: [{ command: "act.drain-err" }],
      checkNow: true,
    });
    hl.engine.dispose();

    let draining = true;
    let failListOnce = true;
    const errors: unknown[] = [];
    const origList = storage.list.bind(storage);
    storage.list = async (prefix?: string) => {
      if (!draining && failListOnce) {
        failListOnce = false;
        throw new Error("transient storage failure during catch-up");
      }
      return origList(prefix);
    };

    const h = createHarness({
      storage,
      isDraining: () => draining,
      drainRetryMs: 30,
      onError: (err) => errors.push(err),
    });
    h.triggers.push({ id: "t.drain-err", title: "DE", description: "DE", paramsSchema: { type: "object", properties: {} } });
    h.commands.push({ id: "act.drain-err", automationAction: true, inputSchema: { type: "object", properties: {} } });

    await h.engine.start();
    draining = false;
    await new Promise((r) => setTimeout(r, 150));

    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(h.dispatched).toHaveLength(1);
    expect((await h.engine.get(rule.id))?.rule.status).toBe("done");
    h.engine.dispose();

    // dispose() during a drain leaves no timer active and never dispatches later.
    const storage2 = new MemoryStorage();
    const hDispose = createHarness({
      storage: storage2,
      isDraining: () => true,
      drainRetryMs: 30,
    });
    await hDispose.engine.start();
    hDispose.engine.dispose();
    await new Promise((r) => setTimeout(r, 80));
    expect(hDispose.periodicActive).toBe(0);
    expect(hDispose.dispatched).toHaveLength(0);
  });

  it("normalizes trailing slashes in list() cwd filter without matching root to non-root paths", async () => {
    const h = createHarness();
    h.triggers.push({
      id: "t.cwd",
      title: "CWD",
      description: "CWD",
      paramsSchema: { type: "object", properties: {} },
    });
    h.commands.push({
      id: "act.cwd",
      automationAction: true,
      inputSchema: { type: "object", properties: {} },
    });

    const repoRule = await h.engine.create({
      on: "t.cwd",
      do: [{ command: "act.cwd" }],
      scope: { cwd: "/repo" },
    });
    const rootRule = await h.engine.create({
      on: "t.cwd",
      do: [{ command: "act.cwd" }],
      scope: { cwd: "/" },
    });

    const matchedRepo = await h.engine.list({ cwd: "/repo///" });
    expect(matchedRepo.map((r) => r.id)).toEqual([repoRule.id]);

    const matchedNotRoot = await h.engine.list({ cwd: "/repo" });
    expect(matchedNotRoot.map((r) => r.id)).not.toContain(rootRule.id);
    h.engine.dispose();
  });
});
