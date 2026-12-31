import { describe, expect, it, vi } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type {
  EventAppendInput,
  EventQuery,
  InboxInsertInput,
  InboxRecord,
  Store,
  StoredEvent,
} from "@mira/store-api";
import {
  formatInboxDelivery,
  isInboxDelivery,
  SessionInboxService,
  SessionService,
  SESSION_EVENT_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  type SessionUserPromptPayload,
} from "../src/index.ts";

function createTestStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  const inboxRows: InboxRecord[] = [];
  let seq = 0;
  let inboxSeq = 0;
  return {
    kv: {
      async get<T>(k: string) {
        return kvMap.get(k) as T | undefined;
      },
      async set<T>(k: string, v: T) {
        kvMap.set(k, v);
      },
      async delete(k: string) {
        return kvMap.delete(k);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      },
    },
    events: {
      async append<T>(input: EventAppendInput<T>): Promise<StoredEvent<T>> {
        const rec: StoredEvent<T> = {
          seq: ++seq,
          id: input.id ?? `ev_${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        events.push(rec);
        return rec;
      },
      async read<T>(query?: EventQuery): Promise<readonly StoredEvent<T>[]> {
        return events.filter((e) => {
          if (query?.streamId && e.streamId !== query.streamId) return false;
          if (query?.type && e.type !== query.type) return false;
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as StoredEvent<T>[];
      },
      async deleteFromSeq(streamId: string, fromSeqInclusive: number) {
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeqInclusive) {
            events.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
    },
    inbox: {
      async insert(item: InboxInsertInput): Promise<InboxRecord> {
        const rec: InboxRecord = {
          id: item.id ?? `inb_${++inboxSeq}`,
          sessionId: item.sessionId,
          kind: item.kind,
          sourceId: item.sourceId,
          payload: item.payload,
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxRows.push(rec);
        return rec;
      },
      async list(sessionId: string, options?: { readonly includeDelivered?: boolean }) {
        return inboxRows.filter(
          (r) =>
            r.sessionId === sessionId &&
            (options?.includeDelivered || r.deliveredAt === undefined),
        );
      },
      async listAllPending() {
        return inboxRows.filter((r) => r.deliveredAt === undefined);
      },
      async markDelivered(ids: readonly string[], deliveredAt = Date.now()) {
        const set = new Set(ids);
        let n = 0;
        for (let i = 0; i < inboxRows.length; i++) {
          const r = inboxRows[i]!;
          if (set.has(r.id) && r.deliveredAt === undefined) {
            inboxRows[i] = { ...r, deliveredAt };
            n++;
          }
        }
        return n;
      },
      async incrementAttempt(ids: readonly string[]) {
        const set = new Set(ids);
        for (let i = 0; i < inboxRows.length; i++) {
          const r = inboxRows[i]!;
          if (set.has(r.id)) {
            inboxRows[i] = { ...r, attempt: r.attempt + 1 };
          }
        }
      },
      async clear(sessionId: string, options?: { readonly includeDelivered?: boolean }) {
        let n = 0;
        for (let i = inboxRows.length - 1; i >= 0; i--) {
          const r = inboxRows[i]!;
          if (
            r.sessionId === sessionId &&
            (options?.includeDelivered || r.deliveredAt === undefined)
          ) {
            inboxRows.splice(i, 1);
            n++;
          }
        }
        return n;
      },
    },
    async close() {},
  };
}

function makeFakeRuntime(options: {
  readonly delayMs?: number;
  readonly onPrompt?: (
    sessionId: string,
    input: UserInput,
    abortSignal: { aborted: boolean },
  ) => Promise<void> | void;
} = {}): {
  runtime: AgentRuntime;
  prompts: Array<{ sessionId: string; text: string; turnContext?: UserInput["turnContext"] }>;
  releaseTurn: (sessionId: string) => void;
} {
  const prompts: Array<{ sessionId: string; text: string; turnContext?: UserInput["turnContext"] }> = [];
  const gates = new Map<string, () => void>();

  const capabilities: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
    thinkingStream: true,
    approvalCallback: true,
    mcp: true,
    modelSwitching: true,
    modelProviders: true,
    costTracking: false,
    rewind: "in-place",
    steer: true,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
  };

  let seq = 0;

  const makeSession = (ref: SessionRef): RuntimeSession => {
    const abortState = { aborted: false };
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        abortState.aborted = false;
        prompts.push({
          sessionId: ref.sessionId,
          text: input.text,
          ...(input.turnContext ? { turnContext: input.turnContext } : {}),
        });
        if (options.onPrompt) {
          await options.onPrompt(ref.sessionId, input, abortState);
        } else if (options.delayMs !== undefined && options.delayMs < 0) {
          await new Promise<void>((resolve) => {
            gates.set(ref.sessionId, resolve);
          });
        } else if (options.delayMs && options.delayMs > 0) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
        if (abortState.aborted) {
          yield { type: "turn.end", reason: "aborted" };
          return;
        }
        yield { type: "text.delta", text: "ack" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort(): Promise<void> {
        abortState.aborted = true;
        gates.get(ref.sessionId)?.();
        gates.delete(ref.sessionId);
      },
      async setModel(): Promise<void> {},
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  };

  const runtime: AgentRuntime = {
    id: "fake",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const ref: SessionRef = {
        runtimeId: "fake",
        sessionId: `rt_${++seq}`,
        cwd: opts.cwd,
      };
      return makeSession(ref);
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  return {
    runtime,
    prompts,
    releaseTurn: (sessionId: string) => {
      gates.get(sessionId)?.();
      gates.delete(sessionId);
    },
  };
}

describe("SessionInboxService (T1)", () => {
  it("formats Markdown without pseudo-XML and truncates over maxItemChars with refUrl", () => {
    const longBody = "A".repeat(1200);
    const formatted = formatInboxDelivery(
      [
        {
          id: "inb_1",
          sessionId: "s1",
          kind: "agent.result",
          sourceId: "coder-1",
          payload: {
            title: "Coder finished",
            role: "coder",
            status: "idle",
            body: longBody,
            refUrl: "agent://coder-1",
            continuable: true,
          },
          createdAt: 1000,
          attempt: 0,
        },
      ],
      300,
    );

    expect(formatted.text).toContain("## Report: Coder finished");
    expect(formatted.text).toContain("agent://coder-1");
    expect(formatted.text).toContain("Truncated to 300 chars");
    expect(formatted.text).not.toMatch(/<(task-result|system-notice|subagent)/i);
    expect(formatted.meta.mergedCount).toBe(1);
    expect(formatted.meta.items[0]?.truncated).toBe(true);
    expect(isInboxDelivery(formatted.text)).toBe(true);
  });

  it("passes the command and exit code of a job report on, even when its body is cut", () => {
    const command = `echo ${"x".repeat(400)}`;
    const { meta } = formatInboxDelivery(
      [
        {
          id: "inb_1",
          sessionId: "s1",
          kind: "job.finished",
          sourceId: "bg_1",
          payload: { command, exitCode: 2, durationMs: 1500, body: `Command: \`${command}\`\n\nout` },
          createdAt: 1000,
          attempt: 0,
        },
      ],
      300,
    );
    expect(meta.items[0]).toMatchObject({
      truncated: true,
      durationMs: 1500,
      job: { command, exitCode: 2 },
    });
  });

  it("recognizes merged and CC-only deliveries, but not what a user writes", () => {
    const item = (id: string, payload: Record<string, unknown>) => ({
      id,
      sessionId: "s1",
      kind: "agent.result" as const,
      sourceId: id,
      payload: { title: id, body: "done", ...payload },
      createdAt: 1000,
      attempt: 0,
    });
    const merged = formatInboxDelivery([item("a", {}), item("b", {})], 300, "## Background Delivery");
    expect(isInboxDelivery(merged.text)).toBe(true);
    expect(isInboxDelivery("## CC Summary (2)\n\n- a\n- b")).toBe(true);
    expect(isInboxDelivery("## Report: the build\n\nPlease fix it\n- Kind: bug")).toBe(false);
  });

  it("merges 3 concurrent results arriving while parent session is busy and delivers them on idle", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);

    let releaseFirst!: () => void;
    let callIdx = 0;
    const { runtime, prompts } = makeFakeRuntime({
      onPrompt: async () => {
        callIdx++;
        if (callIdx === 1) {
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
      },
    });
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 15,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const deliveredPayloads: SessionUserPromptPayload[] = [];
    kernel.events.on(SESSION_USER_PROMPT_TOPIC, (raw) => {
      deliveredPayloads.push(raw as SessionUserPromptPayload);
    });

    const session = await sessions.createSession({ cwd: "/tmp" });

    // Start a long-running parent turn
    const turn1 = sessions.beginPrompt(session.id, { text: "spawn 3 tasks" });
    const deadline = Date.now() + 2000;
    while (typeof releaseFirst !== "function" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Enqueue 3 results while parent is busy
    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "a1",
      payload: { title: "Worker 1", body: "Result 1" },
    });
    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "a2",
      payload: { title: "Worker 2", body: "Result 2" },
    });
    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "a3",
      payload: { title: "Worker 3", body: "Result 3" },
    });

    // While busy, none should be delivered yet
    expect((await inbox.list(session.id)).length).toBe(3);

    // Finish parent turn
    releaseFirst();
    await turn1;

    // Wait for auto-delivery after idle
    for (let i = 0; i < 100 && prompts.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect((await inbox.list(session.id)).length).toBe(0);
    expect(prompts.length).toBe(2);
    expect(prompts[1]!.text).toContain("Incoming Reports (3)");
    expect(prompts[1]!.text).toContain("Result 1");
    expect(prompts[1]!.text).toContain("Result 2");
    expect(prompts[1]!.text).toContain("Result 3");

    const inboxPrompt = deliveredPayloads.find((p) => p.source === "inbox");
    expect(inboxPrompt?.inboxMeta?.mergedCount).toBe(3);

    inbox.dispose();
    await store.close();
  });

  it("does not steer into a running user turn; delivers after it ends", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    let releaseUser!: () => void;
    const userGate = new Promise<void>((r) => {
      releaseUser = r;
    });
    let markUserStarted!: () => void;
    const userStarted = new Promise<void>((r) => {
      markUserStarted = r;
    });
    let userAborted = false;
    const { runtime, prompts } = makeFakeRuntime({
      onPrompt: async (_sid, input, abortState) => {
        if (input.text === "user question") {
          markUserStarted();
          await userGate;
          userAborted = abortState.aborted;
        }
      },
    });
    kernel.services.register("runtime", runtime);
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 60_000,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const session = await sessions.createSession({ cwd: "/tmp" });
    const userTurn = sessions.beginPrompt(session.id, { text: "user question" });
    await userStarted;

    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "a1",
      payload: { title: "Worker 1", body: "Late report" },
    });
    expect((await inbox.deliver(session.id)).reason).toBe("busy");
    expect(prompts.length).toBe(1);

    releaseUser();
    await userTurn;
    expect(userAborted).toBe(false);
    expect((await inbox.deliver(session.id)).delivered).toBe(true);
    expect(prompts[1]!.text).toContain("Late report");

    inbox.dispose();
    await store.close();
  });

  it("persists undelivered items in SQLite and delivers them after Core restart", async () => {
    const store = createTestStore();

    // Core instance 1: enqueue while session is archived (not delivered)
    const kernel1 = createKernel();
    kernel1.services.register("store", store);
    const rt1 = makeFakeRuntime();
    kernel1.services.register("runtime", rt1.runtime);
    const sessions1 = new SessionService(kernel1);
    const inbox1 = new SessionInboxService(kernel1, sessions1, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const s = await sessions1.createSession({ cwd: "/tmp" });
    await sessions1.updateSession(s.id, { archived: true });
    await inbox1.enqueue({
      sessionId: s.id,
      kind: "job.finished",
      sourceId: "job_1",
      payload: { title: "Build job", body: "Build green" },
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(rt1.prompts.length).toBe(0);
    expect((await inbox1.list(s.id)).length).toBe(1);
    inbox1.dispose();

    // Core instance 2: hydrate sessions & inbox from same SQLite store
    const kernel2 = createKernel();
    kernel2.services.register("store", store);
    const rt2 = makeFakeRuntime();
    kernel2.services.register("runtime", rt2.runtime);
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();
    const inbox2 = new SessionInboxService(kernel2, sessions2, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    await inbox2.hydratePending();

    // Still archived -> retained
    await new Promise((r) => setTimeout(r, 40));
    expect(rt2.prompts.length).toBe(0);

    // Unarchive -> automatically delivered
    await sessions2.updateSession(s.id, { archived: false });
    for (let i = 0; i < 100 && rt2.prompts.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(rt2.prompts.length).toBe(1);
    expect(rt2.prompts[0]!.text).toContain("Build green");
    expect((await inbox2.list(s.id)).length).toBe(0);

    inbox2.dispose();
    await store.close();
  });

  it("pauses auto-delivery after user manual abort until manual deliver or next user prompt", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);

    let releaseTurn: (() => void) | undefined;
    let resolveStarted!: () => void;
    const turnStarted = new Promise<void>((r) => {
      resolveStarted = r;
    });
    const { runtime, prompts } = makeFakeRuntime({
      onPrompt: async (_sid, _input, abortState) => {
        if (prompts.length === 1) {
          await new Promise<void>((r) => {
            releaseTurn = r;
            resolveStarted();
          });
        }
        void abortState;
      },
    });
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const session = await sessions.createSession({ cwd: "/tmp" });
    const p1 = sessions.beginPrompt(session.id, { text: "long task" });
    await turnStarted;

    // User manually aborts
    await sessions.abort(session.id);
    releaseTurn?.();
    await p1.catch(() => {});

    expect(inbox.isPaused(session.id)).toBe(true);

    // New inbox item arrives -> must NOT auto-deliver
    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "a_paused",
      payload: { title: "Worker done", body: "Paused payload" },
    });
    await new Promise((r) => setTimeout(r, 60));

    expect(prompts.length).toBe(1);
    expect((await inbox.list(session.id)).length).toBe(1);

    // Manual deliver unpauses and delivers
    const res = await inbox.deliver(session.id, { force: true });
    expect(res.delivered).toBe(true);
    expect(res.count).toBe(1);
    expect(inbox.isPaused(session.id)).toBe(false);
    expect(prompts.length).toBe(2);
    expect(prompts[1]!.text).toContain("Paused payload");

    inbox.dispose();
    await store.close();
  });

  it("never interrupts an in-flight delivery turn: later reports merge into one follow-up delivery", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);

    // Target lib predates Promise.withResolvers.
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const { runtime } = makeFakeRuntime({
      onPrompt: async (_sid, input) => {
        if (input.text.includes("First report")) {
          markFirstStarted();
          await firstReleased;
        }
      },
    });
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        // Auto-delivery is driven explicitly via deliver() below.
        mergeWindowMs: 60_000,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const delivered: SessionUserPromptPayload[] = [];
    let markSecondDelivered!: () => void;
    const secondDelivered = new Promise<void>((r) => {
      markSecondDelivered = r;
    });
    kernel.events.on(SESSION_USER_PROMPT_TOPIC, (raw) => {
      const p = raw as SessionUserPromptPayload;
      if (p.source !== "inbox") return;
      delivered.push(p);
      if (delivered.length === 2) markSecondDelivered();
    });

    const session = await sessions.createSession({ cwd: "/tmp" });
    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "a1",
      payload: { title: "Worker 1", body: "First report" },
    });
    const firstDelivery = inbox.deliver(session.id);
    await firstStarted;

    // Two more reports land while the parent is digesting the first delivery:
    // they must not steer into (and abort) that turn.
    for (const n of [2, 3]) {
      await inbox.enqueue({
        sessionId: session.id,
        kind: "agent.result",
        sourceId: `a${n}`,
        payload: { title: `Worker ${n}`, body: `Report ${n}` },
      });
      expect((await inbox.deliver(session.id)).reason).toBe("busy");
    }
    expect(delivered.length).toBe(1);

    releaseFirst();
    await firstDelivery;
    await secondDelivered;

    expect(delivered[1]!.inboxMeta?.mergedCount).toBe(2);
    expect(delivered[1]!.inboxMeta?.items.map((i) => i.sourceId)).toEqual(["a2", "a3"]);

    inbox.dispose();
    await store.close();
  });

  it("extends coalescing window while sibling subagents are still running and flushes promptly once all settle", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    kernel.services.register("mira.config.store", {
      read: () => ({ session: { inbox: { mergeWindowMs: 120 } } }),
    });
    const { runtime, prompts } = makeFakeRuntime();
    kernel.services.register("runtime", runtime);

    let siblingBStatus: "running" | "completed" = "running";
    kernel.services.register("agents", {
      listAgents: () => [
        { status: "completed", blocking: false },
        { status: siblingBStatus, blocking: false },
      ],
    });

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    const lead = await sessions.createSession({ cwd: "/tmp" });

    // Sibling A finishes while Sibling B is still running -> extended coalescing (4 * 120ms = 480ms)
    await inbox.enqueue({
      sessionId: lead.id,
      kind: "agent.result",
      sourceId: "agent-a",
      payload: { title: "Scout A", body: "Part A done", status: "completed" },
    });

    // After 220ms (> 120ms default mergeWindowMs), lead has NOT been woken prematurely
    await new Promise((r) => setTimeout(r, 220));
    expect(prompts).toHaveLength(0);

    // Sibling B finishes at 220ms -> all siblings settled -> flushes promptly in one merged turn
    siblingBStatus = "completed";
    await inbox.enqueue({
      sessionId: lead.id,
      kind: "agent.result",
      sourceId: "agent-b",
      payload: { title: "Scout B", body: "Part B done", status: "completed" },
    });

    for (let i = 0; i < 20; i++) {
      if (prompts.length > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.text).toContain("Part A done");
    expect(prompts[0]!.text).toContain("Part B done");

    inbox.dispose();
    await store.close();
  });
});

describe("turnContext", () => {
  it("attaches presence/permission/team/hard gates per turn without persisting them", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    let away = false;
    kernel.services.register("presence", { isAway: () => away });
    let language: string | undefined = "zh-CN";
    kernel.services.register("mira.config.store", { read: () => ({ language }) });
    const { runtime, prompts } = makeFakeRuntime();
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const session = await sessions.createSession({ cwd: "/tmp" });

    await sessions.prompt(session.id, { text: "first" });
    away = true;
    // Settings language changed mid-session: the very next turn follows it.
    language = "en";
    await sessions.prompt(session.id, { text: "second" });

    expect(prompts.map((p) => p.text)).toEqual(["first", "second"]);
    expect(prompts[0]!.turnContext?.presence).toBe("present");
    expect(prompts[0]!.turnContext?.away_policy).toBeUndefined();
    expect(prompts[0]!.turnContext?.hard_gates).toContain("protected-branch");
    expect(prompts[0]!.turnContext?.reply_language).toBe("zh-CN");
    expect(prompts[1]!.turnContext?.presence).toBe("away");
    expect(prompts[1]!.turnContext?.reply_language).toBe("en");
    expect(prompts[1]!.turnContext?.permission_mode).toBe("turbo");
    expect(typeof prompts[1]!.turnContext?.away_policy).toBe("string");

    const serialized = JSON.stringify(await store.events.read({ streamId: session.id }));
    expect(serialized).not.toContain("turnContext");
    expect(serialized).not.toContain("hard_gates");
    expect(serialized).not.toContain("away_policy");

    await store.close();
  });

  it("warns once per runtime that does not declare turnContext support", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    const { runtime, prompts } = makeFakeRuntime();
    kernel.services.register("runtime", runtime);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sessions = new SessionService(kernel);
      const session = await sessions.createSession({ cwd: "/tmp" });
      await sessions.prompt(session.id, { text: "one" });
      await sessions.prompt(session.id, { text: "two" });
      // Context is still sent (the runtime may start supporting it); the gap is only logged.
      expect(prompts.every((p) => p.turnContext !== undefined)).toBe(true);
      const gapWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("per-turn context"));
      expect(gapWarnings).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await store.close();
    }
  });
});

describe("inbox & session lifecycle races", () => {
  it("treats SESSION_BUSY at beginPrompt time as busy without incrementing attempt, then delivers on idle", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    const { runtime, prompts } = makeFakeRuntime();
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      sweepIntervalMs: 0,
      getConfig: () => ({
        userPromptFirst: false,
        steerWhileRunning: false,
        mergeWindowMs: 60_000,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const session = await sessions.createSession({ cwd: "/tmp" });
    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "a_busy_race",
      payload: { title: "Worker", body: "Busy race report" },
    });

    let simulateBusyRace = true;
    const origBegin = sessions.beginPrompt.bind(sessions);
    sessions.beginPrompt = ((sid, input, opts) => {
      if (simulateBusyRace && opts?.source === "inbox") {
        simulateBusyRace = false;
        const busyErr = Object.assign(
          new Error(`Session "${sid}" already has an active turn`),
          { code: "SESSION_BUSY" },
        );
        throw busyErr;
      }
      return origBegin(sid, input, opts);
    }) as typeof sessions.beginPrompt;

    const first = await inbox.deliver(session.id);
    expect(first).toEqual({ delivered: false, count: 0, reason: "busy" });
    const pendingAfterBusy = await inbox.list(session.id);
    expect(pendingAfterBusy).toHaveLength(1);
    expect(pendingAfterBusy[0]!.attempt).toBe(0);

    const second = await inbox.deliver(session.id);
    expect(second.delivered).toBe(true);
    expect(prompts.some((p) => p.text.includes("Busy race report"))).toBe(true);
    expect(await inbox.list(session.id)).toHaveLength(0);

    inbox.dispose();
    await store.close();
  });

  it("defers child inbox delivery while AgentService reports isChildTurnPending", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    const { runtime, prompts } = makeFakeRuntime();
    kernel.services.register("runtime", runtime);

    let childTurnPending = true;
    kernel.services.register("agents", {
      isChildTurnPending: () => childTurnPending,
    });

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      sweepIntervalMs: 0,
      getConfig: () => ({
        userPromptFirst: false,
        steerWhileRunning: false,
        mergeWindowMs: 60_000,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const child = await sessions.createSession({ cwd: "/tmp" });
    await inbox.enqueue({
      sessionId: child.id,
      kind: "job.finished",
      sourceId: "job_child_1",
      payload: { title: "Job done", body: "Deferred until child turn settles" },
    });

    const deferred = await inbox.deliver(child.id);
    expect(deferred).toEqual({ delivered: false, count: 0, reason: "busy" });
    expect(prompts).toHaveLength(0);

    childTurnPending = false;
    for (let i = 0; i < 60 && prompts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.text).toContain("Deferred until child turn settles");

    inbox.dispose();
    await store.close();
  });

  it("reroutes secretary.update and agent.result away from disposed sessions and drops dead session-local items", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    // Resolves once the runtime has both prompts; they are recorded slightly earlier.
    let markDelivered = () => {};
    const bothDelivered = new Promise<void>((resolve) => {
      markDelivered = resolve;
    });
    let delivered = 0;
    const { runtime, prompts } = makeFakeRuntime({
      onPrompt: () => {
        if (++delivered === 2) markDelivered();
      },
    });
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      sweepIntervalMs: 0,
      getConfig: () => ({
        userPromptFirst: false,
        steerWhileRunning: false,
        mergeWindowMs: 0,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const secOld = await sessions.createSession({
      cwd: "/tmp",
      metadata: { role: "secretary" },
    });
    const secLive = await sessions.createSession({
      cwd: "/tmp",
      metadata: { role: "secretary" },
    });
    const lead = await sessions.createSession({ cwd: "/tmp" });
    const deadChild = await sessions.createSession({ cwd: "/tmp" });
    kernel.services.register("agents", {
      getByChildSessionId: (cid: string) =>
        cid === deadChild.id ? { parentSessionId: lead.id } : undefined,
    });

    await sessions.disposeSession(secOld.id);
    await sessions.disposeSession(deadChild.id);

    // Late secretary dispatch finishing after old secretary session was disposed
    await inbox.enqueue({
      sessionId: secOld.id,
      kind: "secretary.update",
      sourceId: "sec_dispatch_1",
      payload: { title: "Dispatch done", body: "Rerouted secretary result" },
    });
    // Late subagent result targeted at a disposed intermediate child session
    await inbox.enqueue({
      sessionId: deadChild.id,
      kind: "agent.result",
      sourceId: "sub_leaf_1",
      payload: { title: "Leaf done", body: "Rerouted child result" },
    });
    // Session-local bash job notice on a disposed session is dropped without leaving orphans
    await inbox.enqueue({
      sessionId: secOld.id,
      kind: "job.finished",
      sourceId: "job_dead_1",
      payload: { title: "Old job", body: "Should not persist" },
    });

    await bothDelivered;
    await inbox.deliver(secLive.id);
    await inbox.deliver(lead.id);

    expect(prompts.some((p) => p.text.includes("Rerouted secretary result"))).toBe(true);
    expect(prompts.some((p) => p.text.includes("Rerouted child result"))).toBe(true);
    expect(await store.inbox!.listAllPending()).toHaveLength(0);
    expect(await inbox.list(secLive.id)).toHaveLength(0);
    expect(await inbox.list(lead.id)).toHaveLength(0);

    inbox.dispose();
    await store.close();
  });

  it("bounds disposed-session bookkeeping and evicts parents in lockstep", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    const { runtime } = makeFakeRuntime();
    kernel.services.register("runtime", runtime);
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, { sweepIntervalMs: 0 });

    for (let i = 0; i <= 512; i++) {
      await inbox.handleDisposedSession(`dead_${i}`, `parent_${i}`);
    }
    // Re-disposing an existing id refreshes it instead of evicting another entry.
    await inbox.handleDisposedSession("dead_1", "parent_1");

    const state = inbox as unknown as {
      disposedSessions: Set<string>;
      disposedSessionParents: Map<string, string | undefined>;
    };
    expect(state.disposedSessions.size).toBe(512);
    expect(state.disposedSessionParents.size).toBe(512);
    expect(state.disposedSessions.has("dead_0")).toBe(false);
    expect(state.disposedSessionParents.has("dead_0")).toBe(false);
    expect(state.disposedSessionParents.get("dead_512")).toBe("parent_512");
    expect([...state.disposedSessions].at(-1)).toBe("dead_1");

    inbox.dispose();
    await store.close();
  });

  it("sweeps TTL-expired, max-attempt, and orphaned items while preserving persisted KV sessions and retrying stranded live items", async () => {
    const kernel = createKernel();
    const store = createTestStore();
    kernel.services.register("store", store);
    const { runtime, prompts } = makeFakeRuntime();
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      sweepIntervalMs: 0,
      maxItemAgeMs: 1_000,
      maxTotalAttempts: 3,
      getConfig: () => ({
        userPromptFirst: false,
        steerWhileRunning: false,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const live = await sessions.createSession({ cwd: "/tmp" });
    const now = 10_000_000_000;

    // 1. Expired by age
    await store.inbox!.insert({
      sessionId: live.id,
      kind: "job.finished",
      sourceId: "aged_1",
      payload: { title: "Aged", body: "Too old" },
      createdAt: now - 2_000,
    });
    // 2. Expired by total attempts
    const maxed = await store.inbox!.insert({
      sessionId: live.id,
      kind: "job.finished",
      sourceId: "maxed_1",
      payload: { title: "Maxed", body: "Too many retries" },
      createdAt: now - 100,
    });
    for (let i = 0; i < 3; i++) {
      await store.inbox!.incrementAttempt([maxed.id]);
    }
    // 3. Fresh stranded item on live idle session with no scheduled timer
    await store.inbox!.insert({
      sessionId: live.id,
      kind: "agent.result",
      sourceId: "stranded_1",
      payload: { title: "Stranded", body: "Recovered by sweep" },
      createdAt: now - 100,
    });
    // 4. Orphaned row for a deleted session (not in memory, not in KV)
    await store.inbox!.insert({
      sessionId: "deleted_session_id",
      kind: "job.finished",
      sourceId: "orphan_1",
      payload: { title: "Orphan", body: "Gone session" },
      createdAt: now - 120_000,
    });
    // 5. Persisted unloaded session in KV must NOT be wiped
    await store.kv.set("session:unloaded_kv_session", {
      id: "unloaded_kv_session",
      status: "idle",
      cwd: "/tmp",
    });
    await store.inbox!.insert({
      sessionId: "unloaded_kv_session",
      kind: "agent.result",
      sourceId: "persisted_1",
      payload: { title: "Persisted", body: "Keep for hydration" },
      createdAt: now - 120_000,
    });

    const sweepRes = await inbox.sweep(now);
    expect(sweepRes).toEqual({
      expired: 2,
      cleaned: 1,
      rerouted: 0,
      retried: 1,
    });

    for (let i = 0; i < 60 && prompts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.text).toContain("Recovered by sweep");
    expect(prompts[0]!.text).not.toContain("Too old");
    expect(prompts[0]!.text).not.toContain("Too many retries");

    const remainingAll = await store.inbox!.listAllPending();
    expect(remainingAll.map((r) => r.sourceId)).toEqual(["persisted_1"]);

    inbox.dispose();
    await store.close();
  });

  it("races turn end, a new inbox enqueue, and session dispose without loss, duplicates, or post-dispose delivery", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const kernel = createKernel();
      const baseStore = createTestStore();
      const originalInsert = baseStore.inbox!.insert.bind(baseStore.inbox!);
      let markBInserted!: () => void;
      const bInserted = new Promise<void>((resolve) => {
        markBInserted = resolve;
      });
      let releaseBInsert!: () => void;
      const bInsertGate = new Promise<void>((resolve) => {
        releaseBInsert = resolve;
      });
      let gatedChildId: string | undefined;
      let gatedLeadId: string | undefined;
      const store: Store = {
        ...baseStore,
        inbox: {
          ...baseStore.inbox!,
          async insert(item: InboxInsertInput): Promise<InboxRecord> {
            const rec = await originalInsert(item);
            if (item.sessionId === gatedChildId && item.sourceId === "race_b") {
              markBInserted();
              await bInsertGate;
            }
            return rec;
          },
        },
      };
      kernel.services.register("store", store);

      let markChildTurnStarted!: () => void;
      const childTurnStarted = new Promise<void>((resolve) => {
        markChildTurnStarted = resolve;
      });
      let releaseChildTurn!: () => void;
      const childTurnGate = new Promise<void>((resolve) => {
        releaseChildTurn = resolve;
      });
      let markLeadPromptStarted!: () => void;
      const leadPromptStarted = new Promise<void>((resolve) => {
        markLeadPromptStarted = resolve;
      });
      const { runtime, prompts } = makeFakeRuntime({
        onPrompt: async (sid, input) => {
          if (sid === gatedChildId && input.text.includes("First report")) {
            markChildTurnStarted();
            await childTurnGate;
          }
          if (sid === gatedLeadId && input.text.includes("Second report")) {
            markLeadPromptStarted();
          }
        },
      });
      kernel.services.register("runtime", runtime);

      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions, {
        sweepIntervalMs: 0,
        getConfig: () => ({
          userPromptFirst: false,
          steerWhileRunning: false,
          mergeWindowMs: 100,
          maxItemChars: 6000,
          pauseAfterUserAbort: false,
        }),
      });
      kernel.services.register("inbox", inbox);

      const lead = await sessions.createSession({ cwd: "/tmp" });
      const child = await sessions.createSession({ cwd: "/tmp" });
      gatedLeadId = lead.id;
      gatedChildId = child.id;
      kernel.services.register("agents", {
        getByChildSessionId: (cid: string) =>
          cid === child.id ? { parentSessionId: lead.id } : undefined,
      });

      let markTurnEnded!: () => void;
      const turnEnded = new Promise<void>((resolve) => {
        markTurnEnded = resolve;
      });
      const unsubTurnEnd = kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
        const payload = raw as { sessionId?: string; event?: { type?: string } };
        if (payload?.sessionId === child.id && payload.event?.type === "turn.end") {
          markTurnEnded();
        }
      });

      // First report starts an in-flight delivery turn on the child session.
      await inbox.enqueue({
        sessionId: child.id,
        kind: "agent.result",
        sourceId: "race_a",
        payload: { title: "Worker A", body: "First report" },
      });
      const firstDelivery = inbox.deliver(child.id);
      await childTurnStarted;

      // Second report passes the liveness check and is persisted, but pauses mid-insert.
      const secondEnqueue = inbox.enqueue({
        sessionId: child.id,
        kind: "agent.result",
        sourceId: "race_b",
        payload: { title: "Worker B", body: "Second report" },
      });
      await bInserted;

      // Interleave: the running turn ends, and the child session is disposed while the
      // second report is still inside enqueue. Disposal must reroute it to the live parent.
      releaseChildTurn();
      await turnEnded;
      const disposePromise = sessions.disposeSession(child.id);
      await disposePromise;
      releaseBInsert();
      await Promise.all([firstDelivery, secondEnqueue]);

      const childPromptsAfterDispose = prompts.filter((p) => p.sessionId === child.id).length;
      expect(childPromptsAfterDispose).toBe(1);

      // Let every pending delivery/retry timer fire; nothing may be delivered to the disposed
      // child anymore, and the rerouted report must reach the parent exactly once.
      await vi.advanceTimersByTimeAsync(500);
      await leadPromptStarted;
      for (let i = 0; i < 20; i++) {
        if ((await store.inbox!.list(lead.id, { includeDelivered: false })).length === 0) {
          break;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const leadPrompts = prompts.filter((p) => p.sessionId === lead.id);
      expect(leadPrompts).toHaveLength(1);
      expect(leadPrompts[0]!.text).toContain("Second report");
      const allText = prompts.map((p) => p.text).join("\n---\n");
      expect(allText.match(/First report/g)).toHaveLength(1);
      expect(allText.match(/Second report/g)).toHaveLength(1);
      expect(prompts.filter((p) => p.sessionId === child.id)).toHaveLength(1);
      expect(await store.inbox!.listAllPending()).toHaveLength(0);
      expect(await inbox.list(child.id, { includeDelivered: true })).toHaveLength(0);
      const leadRecords = await inbox.list(lead.id, { includeDelivered: true });
      expect(leadRecords).toHaveLength(1);
      expect(leadRecords[0]!.sourceId).toBe("race_b");

      unsubTurnEnd();
      inbox.dispose();
      await store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers high-priority items immediately by steering non-user turns and delivers first after user turns without merging normal reports", async () => {
    const store = createTestStore();
    const kernel = createKernel();
    kernel.services.register("store", store);

    const { runtime, prompts, releaseTurn } = makeFakeRuntime({ delayMs: -1 });
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 60_000,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });

    const session = await sessions.createSession({ cwd: "/tmp" });

    // 1. Running non-user turn: high-priority item steers immediately without merging normal report
    const bgTurn = sessions.beginPrompt(
      session.id,
      { text: "Background scheduled work" },
      { source: "system", programmatic: true },
    );
    for (let i = 0; i < 50 && prompts.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Enqueue a normal report first, then a high-priority autopilot notice
    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "normal-1",
      payload: { title: "Normal report", body: "Low priority background update" },
    });
    await inbox.enqueue({
      sessionId: session.id,
      kind: "schedule.result",
      sourceId: "autopilot:10",
      payload: {
        title: "Autopilot: ask_pending",
        body: "[Autopilot] kind=ask_pending issueId=local:1 sessionId=sess-1 seq=10 (use autopilot_status or autopilot_batches for details)",
        priority: "high",
      },
    });

    // High-priority item steers the running non-user turn immediately without merging normal-1
    for (let i = 0; i < 50 && !prompts.some((p) => p.text.includes("seq=10")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const steeredPrompt = prompts.find((p) => p.text.includes("seq=10"));
    expect(steeredPrompt).toBeDefined();
    expect(steeredPrompt!.text).not.toContain("Low priority background update");

    // Finish the steered turn and clear normal-1 before testing user turn
    await bgTurn.catch(() => {});
    await inbox.clear(session.id);
    releaseTurn(session.id);
    for (let i = 0; i < 50 && sessions.getSession(session.id)?.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // 2. Running user-initiated turn: high-priority item must NOT steer, and must deliver FIRST after user turn ends
    const userTurn = sessions.beginPrompt(
      session.id,
      { text: "User question" },
      { source: "user" },
    );
    for (let i = 0; i < 50 && !prompts.some((p) => p.text === "User question"); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }

    await inbox.enqueue({
      sessionId: session.id,
      kind: "agent.result",
      sourceId: "normal-2",
      payload: { title: "Normal report 2", body: "Deferred background summary" },
    });
    await inbox.enqueue({
      sessionId: session.id,
      kind: "schedule.result",
      sourceId: "autopilot:11",
      payload: {
        title: "Autopilot: approval_pending",
        body: "[Autopilot] kind=approval_pending issueId=local:2 sessionId=sess-2 seq=11 (use autopilot_status or autopilot_batches for details)",
        priority: "high",
      },
    });

    await new Promise((r) => setTimeout(r, 30));
    // Must not have steered the user turn
    expect(prompts.some((p) => p.text.includes("seq=11"))).toBe(false);

    // End the user turn -> high-priority item delivers FIRST without merging normal-2
    releaseTurn(session.id);
    await userTurn;

    for (let i = 0; i < 50 && !prompts.some((p) => p.text.includes("seq=11")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const afterUserPriorityIdx = prompts.findIndex((p) => p.text.includes("seq=11"));
    expect(afterUserPriorityIdx).toBeGreaterThan(-1);
    expect(prompts[afterUserPriorityIdx]!.text).not.toContain("Deferred background summary");

    // Clean up in-flight turn
    await inbox.clear(session.id);
    releaseTurn(session.id);
    inbox.dispose();
    await store.close();
  });
});
