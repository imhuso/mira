import os from "node:os";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeAddToTurnOptions,
  RuntimeAddToTurnResult,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import type { Store, StoredEvent } from "@mira/store-api";
import { describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  executeReadTool,
  SESSION_EVENT_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  SessionService,
  registerCoreAskTool,
  type SessionUserPromptPayload,
} from "../src/index.ts";

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createInMemoryStore(): Store & {
  readonly allEvents: StoredEvent[];
  readonly kvMap: Map<string, unknown>;
} {
  let seq = 0;
  const allEvents: StoredEvent[] = [];
  const kvMap = new Map<string, unknown>();

  return {
    allEvents,
    kvMap,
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
      async append<TPayload = unknown>(input: {
        readonly type: string;
        readonly streamId?: string;
        readonly payload: TPayload;
      }): Promise<StoredEvent<TPayload>> {
        const row: StoredEvent<TPayload> = {
          id: `ev-${++seq}`,
          seq,
          type: input.type,
          streamId: input.streamId,
          payload: input.payload,
          timestamp: Date.now(),
        };
        allEvents.push(row as StoredEvent);
        return row;
      },
      async appendBatch<TPayload = unknown>(
        inputs: readonly {
          readonly type: string;
          readonly streamId?: string;
          readonly payload: TPayload;
        }[],
      ): Promise<readonly StoredEvent<TPayload>[]> {
        const rows: StoredEvent<TPayload>[] = [];
        for (const input of inputs) {
          const row: StoredEvent<TPayload> = {
            id: `ev-${++seq}`,
            seq,
            type: input.type,
            streamId: input.streamId,
            payload: input.payload,
            timestamp: Date.now(),
          };
          allEvents.push(row as StoredEvent);
          rows.push(row);
        }
        return rows;
      },
      async read<TPayload = unknown>(opts?: {
        readonly streamId?: string;
        readonly type?: string;
        readonly afterSeq?: number;
        readonly beforeSeq?: number;
        readonly limit?: number;
        readonly order?: "asc" | "desc";
      }): Promise<readonly StoredEvent<TPayload>[]> {
        let rows = allEvents.filter((row) => {
          if (opts?.streamId && row.streamId !== opts.streamId) return false;
          if (opts?.type && row.type !== opts.type) return false;
          if (opts?.afterSeq !== undefined && row.seq <= opts.afterSeq) return false;
          if (opts?.beforeSeq !== undefined && row.seq >= opts.beforeSeq) return false;
          return true;
        });
        if (opts?.order === "desc") {
          rows = [...rows].reverse();
        }
        if (opts?.limit !== undefined) {
          rows = rows.slice(0, opts.limit);
        }
        return rows as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId, fromSeq) {
        let removed = 0;
        for (let i = allEvents.length - 1; i >= 0; i--) {
          if (allEvents[i]!.streamId === streamId && allEvents[i]!.seq >= fromSeq) {
            allEvents.splice(i, 1);
            removed += 1;
          }
        }
        return removed;
      },
    },
    async close() {},
  };
}

interface TurnController {
  readonly input: UserInput;
  push(ev: RuntimeEvent): void;
  finish(reason?: "done" | "aborted" | "error"): void;
  readonly aborted: () => boolean;
}

function createControlledRuntime(options?: {
  readonly capabilities?: Partial<RuntimeCapabilities>;
  readonly onAddToTurn?: (
    input: UserInput,
    opts?: RuntimeAddToTurnOptions,
  ) => Promise<RuntimeAddToTurnResult>;
}) {
  const turns: TurnController[] = [];
  const addCalls: Array<{ input: UserInput; opts?: RuntimeAddToTurnOptions }> = [];
  let abortCount = 0;
  let approvalDecisions: Array<{ id: string; decision: unknown }> = [];

  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: true,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: true,
    addToTurn: true,
    addToTurnAttachments: true,
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["default"],
    ...(options?.capabilities ?? {}),
  };

  const runtime: AgentRuntime = {
    id: "controlled",
    capabilities: () => caps,
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      let currentFinish: ((reason?: "done" | "aborted" | "error") => void) | null = null;
      return {
        ref: { runtimeId: "controlled", sessionId: "rt-1", cwd: opts.cwd },
        async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
          const queue: RuntimeEvent[] = [];
          let notify: (() => void) | null = null;
          let closed = false;
          let isAborted = false;
          const wake = () => {
            const fn = notify;
            notify = null;
            fn?.();
          };
          const finish = (reason: "done" | "aborted" | "error" = "done") => {
            if (closed) return;
            if (reason === "aborted") isAborted = true;
            closed = true;
            queue.push({ type: "turn.end", reason });
            wake();
          };
          currentFinish = finish;
          turns.push({
            input,
            push(ev) {
              if (closed) return;
              queue.push(ev);
              wake();
            },
            finish,
            aborted: () => isAborted,
          });
          while (!closed || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                notify = resolve;
              });
              continue;
            }
            yield queue.shift()!;
          }
        },
        async addToTurn(input, opts) {
          addCalls.push({ input, opts });
          if (options?.onAddToTurn) {
            return options.onAddToTurn(input, opts);
          }
          return {
            status: "queued",
            messageId: opts?.messageId ?? `add-${addCalls.length}`,
            emitsConsumedEvent: true,
          };
        },
        async abort() {
          abortCount += 1;
          currentFinish?.("aborted");
        },
        async setModel() {},
        async respond(id, decision) {
          approvalDecisions.push({ id, decision });
        },
        async dispose() {
          currentFinish?.("aborted");
        },
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "m1", name: "M1", provider: "demo" }];
    },
    supportedApis: () => [],
  };

  return {
    runtime,
    turns,
    addCalls,
    getAbortCount: () => abortCount,
    getApprovalDecisions: () => approvalDecisions,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("SessionService addToTurn & race handling", () => {
  it("adds a message without aborting the turn or tool call, preserves approval and ask, and records once in order", async () => {
    const ctrl = createControlledRuntime();
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const asks = registerCoreAskTool(kernel);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "initial task" });
      await waitFor(() => ctrl.turns.length === 1);

      const t1 = ctrl.turns[0]!;
      t1.push({ type: "tool.start", id: "tool-1", name: "bash", input: { cmd: "sleep 1" } });
      t1.push({ type: "approval.request", id: "appr-1", action: "bash", detail: {} });
      await waitFor(() => store.allEvents.some((e) => e.type === SESSION_EVENT_TOPIC));

      const askPromise = asks.execute(
        { title: "Continue?", fields: [] },
        { metadata: { sessionId: session.id } },
      );

      const res = await sessions.addToTurn(session.id, {
        input: { text: "extra context" },
        requestId: "req-1",
      });
      expect(res).toMatchObject({ accepted: true, status: "added" });
      expect(ctrl.getAbortCount()).toBe(0);
      expect(t1.aborted()).toBe(false);
      // Pending approval and pending ask remain alive.
      expect(sessions.listPendingApprovals(session.id).map((a) => a.id)).toEqual(["appr-1"]);
      expect(asks.listPending(session.id)).toHaveLength(1);
      // Not yet persisted before input.consumed arrives.
      expect(
        store.allEvents.filter(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).text === "extra context",
        ),
      ).toHaveLength(0);

      // Even if runtime emits input.consumed while tool-1 is still in flight,
      // Core waits until tool.end so tool.start and tool.end stay together.
      t1.push({ type: "input.consumed", messageId: res.messageId! });
      await new Promise((r) => setTimeout(r, 20));
      expect(
        store.allEvents.filter(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).addedToTurn === true,
        ),
      ).toHaveLength(0);

      // Resolve approval and finish tool-1 -> added message persists right after tool.end.
      await sessions.respond(session.id, "appr-1", { kind: "allow" });
      expect(ctrl.getApprovalDecisions()).toHaveLength(1);
      t1.push({ type: "tool.end", id: "tool-1", output: "ok" });
      await waitFor(() =>
        store.allEvents.some(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).addedToTurn === true,
        ),
      );
      t1.push({ type: "text.delta", text: "got extra context" });
      t1.finish("done");
      await turn1;

      const askCancel = asks.cancelForSession(session.id);
      expect(askCancel).toBe(1);
      await askPromise;

      const summarySeq = store.allEvents.map((e) => {
        if (e.type === SESSION_USER_PROMPT_TOPIC) {
          const p = e.payload as SessionUserPromptPayload;
          return p.addedToTurn ? `user:added:${p.text}` : `user:${p.text}`;
        }
        const ev = (e.payload as { event: RuntimeEvent }).event;
        return ev.type === "text.delta" ? `text:${ev.text}` : ev.type;
      });
      const idxToolStart = summarySeq.indexOf("tool.start");
      const idxToolEnd = summarySeq.indexOf("tool.end");
      const idxAdded = summarySeq.indexOf("user:added:extra context");
      const idxReply = summarySeq.indexOf("text:got extra context");
      expect(idxToolStart).toBeGreaterThanOrEqual(0);
      expect(idxToolEnd).toBeGreaterThan(idxToolStart);
      expect(idxAdded).toBeGreaterThan(idxToolEnd);
      expect(idxReply).toBeGreaterThan(idxAdded);
      expect(
        store.allEvents.filter(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).text === "extra context",
        ),
      ).toHaveLength(1);

      // Next normal prompt still gets turnIndex 1 (addedToTurn does not shift checkpoints).
      const turn2 = sessions.beginPrompt(session.id, { text: "second turn" });
      await waitFor(() => ctrl.turns.length === 2);
      ctrl.turns[1]!.finish("done");
      await turn2;
      const resolved = await sessions.resolveRetryTurn(session.id, 1);
      expect(resolved?.promptText).toBe("second turn");
    } finally {
      await kernel.dispose();
    }
  });

  it("sends an unconsumed addition as the next turn when the running turn ends first, ahead of queued prompts", async () => {
    const ctrl = createControlledRuntime();
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "first" });
      await waitFor(() => ctrl.turns.length === 1);

      sessions.enqueuePrompt(session.id, { text: "queued-later" });
      const added = await sessions.addToTurn(session.id, {
        input: { text: "missed-turn-1" },
      });
      expect(added.status).toBe("added");

      // Turn finishes BEFORE input.consumed is emitted.
      ctrl.turns[0]!.finish("done");
      await turn1;

      await waitFor(() => ctrl.turns.length === 2);
      expect(ctrl.turns[1]!.input.text).toBe("missed-turn-1");
      ctrl.turns[1]!.finish("done");

      await waitFor(() => ctrl.turns.length === 3);
      expect(ctrl.turns[2]!.input.text).toBe("queued-later");
      ctrl.turns[2]!.finish("done");

      // Each message appears exactly once in stored events.
      const prompts = store.allEvents
        .filter((e) => e.type === SESSION_USER_PROMPT_TOPIC)
        .map((e) => (e.payload as SessionUserPromptPayload).text);
      expect(prompts).toEqual(["first", "missed-turn-1", "queued-later"]);
      expect(ctrl.getAbortCount()).toBe(0);
    } finally {
      await kernel.dispose();
    }
  });

  it("handles suspended addToTurn returning not_running right as the turn ends", async () => {
    const entered = deferred();
    const release = deferred<RuntimeAddToTurnResult>();
    const ctrl = createControlledRuntime({
      onAddToTurn: async () => {
        entered.resolve();
        return release.promise;
      },
    });
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "first" });
      await waitFor(() => ctrl.turns.length === 1);

      const addPromise = sessions.addToTurn(session.id, {
        input: { text: "race-not-running" },
      });
      await entered.promise;

      ctrl.turns[0]!.finish("done");
      await turn1;

      release.resolve({ status: "not_running" });
      const res = await addPromise;
      expect(res.accepted).toBe(true);
      expect(["started", "queued"]).toContain(res.status);

      await waitFor(() => ctrl.turns.length === 2);
      expect(ctrl.turns[1]!.input.text).toBe("race-not-running");
      ctrl.turns[1]!.finish("done");

      const prompts = store.allEvents
        .filter((e) => e.type === SESSION_USER_PROMPT_TOPIC)
        .map((e) => (e.payload as SessionUserPromptPayload).text);
      expect(prompts).toEqual(["first", "race-not-running"]);
    } finally {
      await kernel.dispose();
    }
  });

  it("preserves an unconsumed addition in queue without restarting when the session is stopped", async () => {
    const ctrl = createControlledRuntime();
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "first" });
      await waitFor(() => ctrl.turns.length === 1);

      await sessions.addToTurn(session.id, { input: { text: "keep-me" } });
      await sessions.abort(session.id, { wait: true });
      await turn1.catch(() => {});

      expect(ctrl.turns).toHaveLength(1);
      expect(sessions.getQueue(session.id).map((q) => q.text)).toEqual(["keep-me"]);
      // Not falsely recorded in transcript as read.
      expect(
        store.allEvents
          .filter((e) => e.type === SESSION_USER_PROMPT_TOPIC)
          .map((e) => (e.payload as SessionUserPromptPayload).text),
      ).toEqual(["first"]);
    } finally {
      await kernel.dispose();
    }
  });

  it("deduplicates concurrent and repeated submissions sharing requestId and allows retry after failure", async () => {
    const entered = deferred();
    const release = deferred<RuntimeAddToTurnResult>();
    let shouldFail = true;
    const ctrl = createControlledRuntime({
      onAddToTurn: async (_input, opts) => {
        if (shouldFail) {
          throw new Error("delivery failed");
        }
        entered.resolve();
        await release.promise;
        return {
          status: "queued",
          messageId: opts!.messageId!,
          emitsConsumedEvent: true,
        };
      },
    });
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "first" });
      await waitFor(() => ctrl.turns.length === 1);

      // Delivery failure throws, does not abort, writes nothing, and frees requestId for retry.
      await expect(
        sessions.addToTurn(session.id, {
          input: { text: "retryable" },
          requestId: "dup-key",
        }),
      ).rejects.toThrow("delivery failed");
      expect(ctrl.getAbortCount()).toBe(0);
      expect(sessions.getQueue(session.id)).toEqual([]);

      shouldFail = false;
      const p1 = sessions.addToTurn(session.id, {
        input: { text: "retryable" },
        requestId: "dup-key",
      });
      await entered.promise;
      const p2 = sessions.addToTurn(session.id, {
        input: { text: "retryable" },
        requestId: "dup-key",
      });
      release.resolve({ status: "handled" });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.accepted).toBe(true);
      expect(r2.deduped).toBe(true);
      expect(ctrl.addCalls).toHaveLength(2); // 1 failed + 1 succeeded

      // Repeat call after completion is also deduplicated.
      const r3 = await sessions.addToTurn(session.id, {
        input: { text: "retryable" },
        requestId: "dup-key",
      });
      expect(r3.deduped).toBe(true);
      expect(ctrl.addCalls).toHaveLength(2);

      ctrl.turns[0]!.push({ type: "input.consumed", messageId: r1.messageId! });
      ctrl.turns[0]!.finish("done");
      await turn1;

      expect(
        store.allEvents.filter(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).text === "retryable",
        ),
      ).toHaveLength(1);
    } finally {
      await kernel.dispose();
    }
  });

  it("defers persisting immediate-commit additions (no emitsConsumedEvent) until tool.end", async () => {
    const ctrl = createControlledRuntime({
      onAddToTurn: async (_input, opts) => ({
        status: "queued",
        messageId: opts!.messageId!,
        emitsConsumedEvent: false,
      }),
    });
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "dim-first" });
      await waitFor(() => ctrl.turns.length === 1);

      const t1 = ctrl.turns[0]!;
      t1.push({ type: "tool.start", id: "dim-t1", name: "bash", input: {} });
      await waitFor(() =>
        store.allEvents.some(
          (e) =>
            e.type === SESSION_EVENT_TOPIC &&
            (e.payload as { event: RuntimeEvent }).event.type === "tool.start",
        ),
      );

      await sessions.addToTurn(session.id, { input: { text: "dim-added" } });
      expect(
        store.allEvents.some(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).text === "dim-added",
        ),
      ).toBe(false);

      t1.push({ type: "tool.end", id: "dim-t1", output: "done" });
      t1.finish("done");
      await turn1;

      const seq = store.allEvents.map((e) => {
        if (e.type === SESSION_USER_PROMPT_TOPIC) {
          return (e.payload as SessionUserPromptPayload).text;
        }
        return (e.payload as { event: RuntimeEvent }).event.type;
      });
      expect(seq.indexOf("tool.end")).toBeGreaterThan(seq.indexOf("tool.start"));
      expect(seq.indexOf("dim-added")).toBeGreaterThan(seq.indexOf("tool.end"));
    } finally {
      await kernel.dispose();
    }
  });

  it("rejects unsupported runtimes and unsupported attachments via RPC without aborting", async () => {
    const unsupported = createControlledRuntime({
      capabilities: { addToTurn: false, addToTurnAttachments: false },
    });
    const kernel = createKernel();
    kernel.services.register("runtime", unsupported.runtime);
    const router = new CoreRpcRouter(kernel);

    try {
      const cmdIds = router.commands.list().map((c) => c.id);
      expect(cmdIds).toContain("session.addToTurn");

      const session = await router.sessions.createSession({
        cwd: os.tmpdir(),
        model: { provider: "demo", id: "m1" },
      });
      const turn1 = router.sessions.beginPrompt(session.id, { text: "running" });
      await waitFor(() => unsupported.turns.length === 1);

      await expect(
        router.dispatch("session.addToTurn", {
          sessionId: session.id,
          text: "nope",
        }),
      ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED", rpcCode: -32004 });
      expect(unsupported.getAbortCount()).toBe(0);
      expect(unsupported.addCalls).toHaveLength(0);

      unsupported.turns[0]!.finish("done");
      await turn1;
    } finally {
      await kernel.dispose();
    }

    const noAttachments = createControlledRuntime({
      capabilities: { addToTurn: true, addToTurnAttachments: false },
    });
    const kernel2 = createKernel();
    kernel2.services.register("runtime", noAttachments.runtime);
    const router2 = new CoreRpcRouter(kernel2);
    try {
      const session = await router2.sessions.createSession({
        cwd: os.tmpdir(),
        model: { provider: "demo", id: "m1" },
      });
      const turn1 = router2.sessions.beginPrompt(session.id, { text: "running" });
      await waitFor(() => noAttachments.turns.length === 1);

      await expect(
        router2.dispatch("session.addToTurn", {
          sessionId: session.id,
          text: "with image",
          attachments: [{ type: "image", name: "x.png", content: "AAAA" }],
        }),
      ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED", rpcCode: -32004 });
      expect(noAttachments.getAbortCount()).toBe(0);
      expect(noAttachments.addCalls).toHaveLength(0);

      noAttachments.turns[0]!.finish("done");
      await turn1;
    } finally {
      await kernel2.dispose();
    }
  });

  it("queues instead of aborting during context handoff and preserves persisted pendingTurnAdditions across restart", async () => {
    const ctrl = createControlledRuntime();
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      // Simulate an active context handoff compaction phase.
      const internal = (sessions as unknown as {
        sessions: Map<string, { status: string; contextHandoffInProgress?: Promise<void> }>;
      }).sessions.get(session.id)!;
      const handoffGate = deferred();
      internal.status = "running";
      internal.contextHandoffInProgress = handoffGate.promise;

      const res = await sessions.addToTurn(session.id, {
        input: { text: "during-compaction" },
      });
      expect(res.accepted).toBe(true);
      expect(res.status).toBe("queued");
      expect(ctrl.getAbortCount()).toBe(0);
      expect(ctrl.addCalls).toHaveLength(0);
      expect(sessions.getQueue(session.id).map((q) => q.text)).toEqual([
        "during-compaction",
      ]);
      handoffGate.resolve();
      internal.contextHandoffInProgress = undefined;
      internal.status = "idle";

      // Simulate restart with an accepted-but-unconsumed pendingTurnAdditions record.
      await store.kv.set("session:sess-restarted", {
        id: "sess-restarted",
        runtimeId: "controlled",
        cwd: os.tmpdir(),
        status: "running",
        createdAt: Date.now(),
        pendingTurnAdditions: [
          { id: "add-survive", text: "from-before-crash", createdAt: Date.now() },
        ],
        queuedPrompts: [
          { id: "q-existing", text: "already-queued", createdAt: Date.now() },
        ],
      });
      const kernelRestart = createKernel();
      kernelRestart.services.register("runtime", ctrl.runtime);
      kernelRestart.services.register("store", store);
      const restarted = new SessionService(kernelRestart);
      await restarted.hydrateFromStore();
      expect(restarted.getQueue("sess-restarted").map((q) => q.text)).toEqual([
        "from-before-crash",
        "already-queued",
      ]);
      await kernelRestart.dispose();
    } finally {
      await kernel.dispose();
    }
  });

  it("handles turn ending while emitsConsumedEvent=true addToTurn is suspended (done -> next turn, aborted -> queued)", async () => {
    const entered = deferred();
    const release = deferred<RuntimeAddToTurnResult>();
    let callIdx = 0;
    const ctrl = createControlledRuntime({
      onAddToTurn: async (_input, opts) => {
        callIdx += 1;
        entered.resolve();
        await release.promise;
        return {
          status: "queued",
          messageId: opts!.messageId!,
          emitsConsumedEvent: true,
        };
      },
    });
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "t1" });
      await waitFor(() => ctrl.turns.length === 1);

      const addPromise = sessions.addToTurn(session.id, {
        input: { text: "late-consumed-true" },
      });
      await entered.promise;

      ctrl.turns[0]!.finish("done");
      await turn1;

      release.resolve({ status: "handled" });
      const res = await addPromise;
      expect(res.accepted).toBe(true);
      expect(["started", "queued"]).toContain(res.status);
      expect(callIdx).toBe(1);

      await waitFor(() => ctrl.turns.length === 2);
      expect(ctrl.turns[1]!.input.text).toBe("late-consumed-true");
      ctrl.turns[1]!.finish("done");

      expect(
        store.allEvents
          .filter((e) => e.type === SESSION_USER_PROMPT_TOPIC)
          .map((e) => (e.payload as SessionUserPromptPayload).text),
      ).toEqual(["t1", "late-consumed-true"]);
      expect(ctrl.getAbortCount()).toBe(0);
    } finally {
      await kernel.dispose();
    }

    // Same suspended race when turn ends by abort: message must stay queued, not restart or drop.
    const entered2 = deferred();
    const release2 = deferred<RuntimeAddToTurnResult>();
    const ctrl2 = createControlledRuntime({
      onAddToTurn: async (_input, opts) => {
        entered2.resolve();
        await release2.promise;
        return {
          status: "queued",
          messageId: opts!.messageId!,
          emitsConsumedEvent: true,
        };
      },
    });
    const kernel2 = createKernel();
    const store2 = createInMemoryStore();
    kernel2.services.register("runtime", ctrl2.runtime);
    kernel2.services.register("store", store2);
    const sessions2 = new SessionService(kernel2);

    try {
      const session = await sessions2.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions2.beginPrompt(session.id, { text: "t1" });
      await waitFor(() => ctrl2.turns.length === 1);

      const addPromise = sessions2.addToTurn(session.id, {
        input: { text: "preserve-after-abort" },
      });
      await entered2.promise;

      await sessions2.abort(session.id, { wait: true });
      await turn1.catch(() => {});

      release2.resolve({ status: "handled" });
      const res = await addPromise;
      expect(res.status).toBe("queued");
      expect(ctrl2.turns).toHaveLength(1);
      expect(sessions2.getQueue(session.id).map((q) => q.text)).toEqual([
        "preserve-after-abort",
      ]);
      expect(
        store2.allEvents
          .filter((e) => e.type === SESSION_USER_PROMPT_TOPIC)
          .map((e) => (e.payload as SessionUserPromptPayload).text),
      ).toEqual(["t1"]);
    } finally {
      await kernel2.dispose();
    }
  });

  it("handles turn ending while immediate-commit (emitsConsumedEvent=false) addToTurn is suspended (success -> persist once, failure -> no queue/turn2)", async () => {
    const enteredOk = deferred();
    const releaseOk = deferred<RuntimeAddToTurnResult>();
    const ctrlOk = createControlledRuntime({
      onAddToTurn: async (_input, opts) => {
        enteredOk.resolve();
        await releaseOk.promise;
        return {
          status: "queued",
          messageId: opts!.messageId!,
          emitsConsumedEvent: false,
        };
      },
    });
    const kernelOk = createKernel();
    const storeOk = createInMemoryStore();
    kernelOk.services.register("runtime", ctrlOk.runtime);
    kernelOk.services.register("store", storeOk);
    const sessionsOk = new SessionService(kernelOk);

    try {
      const session = await sessionsOk.createSession({ cwd: os.tmpdir() });
      const turn1 = sessionsOk.beginPrompt(session.id, { text: "dim-1" });
      await waitFor(() => ctrlOk.turns.length === 1);

      const addPromise = sessionsOk.addToTurn(session.id, {
        input: { text: "dim-committed-at-end" },
      });
      await enteredOk.promise;

      ctrlOk.turns[0]!.finish("done");
      await turn1;

      releaseOk.resolve({ status: "handled" });
      const res = await addPromise;
      expect(res.status).toBe("added");
      // Must NOT re-send as a second turn or enqueue a duplicate.
      await new Promise((r) => setTimeout(r, 20));
      expect(ctrlOk.turns).toHaveLength(1);
      expect(sessionsOk.getQueue(session.id)).toEqual([]);
      expect(
        storeOk.allEvents
          .filter((e) => e.type === SESSION_USER_PROMPT_TOPIC)
          .map((e) => {
            const p = e.payload as SessionUserPromptPayload;
            return `${p.addedToTurn ? "added:" : ""}${p.text}`;
          }),
      ).toEqual(["dim-1", "added:dim-committed-at-end"]);
    } finally {
      await kernelOk.dispose();
    }

    // Failure case: must throw cleanly without queueing, persisting, or starting turn 2.
    const enteredFail = deferred();
    const releaseFail = deferred();
    const ctrlFail = createControlledRuntime({
      onAddToTurn: async () => {
        enteredFail.resolve();
        await releaseFail.promise;
        throw new Error("dim rpc failed");
      },
    });
    const kernelFail = createKernel();
    const storeFail = createInMemoryStore();
    kernelFail.services.register("runtime", ctrlFail.runtime);
    kernelFail.services.register("store", storeFail);
    const sessionsFail = new SessionService(kernelFail);

    try {
      const session = await sessionsFail.createSession({ cwd: os.tmpdir() });
      const turn1 = sessionsFail.beginPrompt(session.id, { text: "dim-1" });
      await waitFor(() => ctrlFail.turns.length === 1);

      const addPromise = sessionsFail.addToTurn(session.id, {
        input: { text: "dim-failed-at-end" },
      });
      await enteredFail.promise;

      ctrlFail.turns[0]!.finish("done");
      await turn1;

      releaseFail.resolve();
      await expect(addPromise).rejects.toThrow("dim rpc failed");
      await new Promise((r) => setTimeout(r, 20));
      expect(ctrlFail.turns).toHaveLength(1);
      expect(sessionsFail.getQueue(session.id)).toEqual([]);
      expect(
        storeFail.allEvents
          .filter((e) => e.type === SESSION_USER_PROMPT_TOPIC)
          .map((e) => (e.payload as SessionUserPromptPayload).text),
      ).toEqual(["dim-1"]);
    } finally {
      await kernelFail.dispose();
    }
  });

  it("queues during runtime compaction without aborting and deduplicates concurrent calls without requestId", async () => {
    const entered = deferred();
    const release = deferred<RuntimeAddToTurnResult>();
    const ctrl = createControlledRuntime({
      onAddToTurn: async (_input, opts) => {
        entered.resolve();
        await release.promise;
        return {
          status: "queued",
          messageId: opts!.messageId!,
          emitsConsumedEvent: true,
        };
      },
    });
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn1 = sessions.beginPrompt(session.id, { text: "turn-1" });
      await waitFor(() => ctrl.turns.length === 1);
      const t1 = ctrl.turns[0]!;

      // Concurrent identical calls without requestId are deduplicated while in flight.
      const p1 = sessions.addToTurn(session.id, { input: { text: "same-no-id" } });
      await entered.promise;
      const p2 = sessions.addToTurn(session.id, { input: { text: "same-no-id" } });
      release.resolve({ status: "handled" });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.accepted).toBe(true);
      expect(r2.deduped).toBe(true);
      expect(ctrl.addCalls).toHaveLength(1);

      // Buffer a text delta, then consume the added message -> delta must flush strictly before addedToTurn.
      t1.push({ type: "text.delta", text: "before-added" });
      t1.push({ type: "input.consumed", messageId: r1.messageId! });
      await waitFor(() =>
        store.allEvents.some(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).addedToTurn === true,
        ),
      );
      const order = store.allEvents.map((e) => {
        if (e.type === SESSION_USER_PROMPT_TOPIC) {
          const p = e.payload as SessionUserPromptPayload;
          return p.addedToTurn ? `added:${p.text}` : `user:${p.text}`;
        }
        const ev = (e.payload as { event: RuntimeEvent }).event;
        return ev.type === "text.delta" ? `text:${ev.text}` : ev.type;
      });
      expect(order.indexOf("added:same-no-id")).toBeGreaterThan(
        order.indexOf("text:before-added"),
      );

      // Runtime compaction active -> addToTurn queues without aborting or calling runtimeSession.addToTurn.
      t1.push({ type: "compaction.start", automatic: true });
      await waitFor(() =>
        Boolean(
          (sessions as unknown as {
            sessions: Map<string, { runtimeCompacting?: boolean }>;
          }).sessions.get(session.id)?.runtimeCompacting,
        ),
      );
      const compactedAdd = await sessions.addToTurn(session.id, {
        input: { text: "during-runtime-compact" },
      });
      expect(compactedAdd.status).toBe("queued");
      expect(ctrl.addCalls).toHaveLength(1);
      expect(ctrl.getAbortCount()).toBe(0);

      t1.push({ type: "compaction.end", automatic: true });
      t1.finish("done");
      await turn1;

      await waitFor(() => ctrl.turns.length === 2);
      expect(ctrl.turns[1]!.input.text).toBe("during-runtime-compact");
      ctrl.turns[1]!.finish("done");
    } finally {
      await kernel.dispose();
    }
  });

  it("merges addedToTurn messages into the current turn when reading session history by ?turn= and preserves open approvals across restart recovery", async () => {
    const ctrl = createControlledRuntime();
    const kernel = createKernel();
    const store = createInMemoryStore();
    kernel.services.register("runtime", ctrl.runtime);
    kernel.services.register("store", store);
    const sessions = new SessionService(kernel);

    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const turn0 = sessions.beginPrompt(session.id, { text: "turn-zero-start" });
      await waitFor(() => ctrl.turns.length === 1);
      const t0 = ctrl.turns[0]!;

      const added = await sessions.addToTurn(session.id, {
        input: { text: "turn-zero-added" },
      });
      t0.push({ type: "input.consumed", messageId: added.messageId! });
      await waitFor(() =>
        store.allEvents.some(
          (e) =>
            e.type === SESSION_USER_PROMPT_TOPIC &&
            (e.payload as SessionUserPromptPayload).addedToTurn === true,
        ),
      );
      t0.push({ type: "text.delta", text: "reply-zero" });
      t0.finish("done");
      await turn0;

      const turn1 = sessions.beginPrompt(session.id, { text: "turn-one-start" });
      await waitFor(() => ctrl.turns.length === 2);
      ctrl.turns[1]!.push({ type: "text.delta", text: "reply-one" });
      ctrl.turns[1]!.finish("done");
      await turn1;

      const readTurn0 = await executeReadTool(
        { path: `mira://session/${session.id}?turn=0` },
        { cwd: os.tmpdir() },
        kernel,
      );
      expect(readTurn0.isError).toBeFalsy();
      const text0 = readTurn0.content[0]?.type === "text" ? readTurn0.content[0].text : "";
      expect(text0).toContain("### Turn 0");
      expect(text0).toContain("turn-zero-start");
      expect(text0).toContain("turn-zero-added");
      expect(text0).toContain("reply-zero");
      expect(text0).not.toContain("turn-one-start");

      const readTurn1 = await executeReadTool(
        { path: `mira://session/${session.id}?turn=1` },
        { cwd: os.tmpdir() },
        kernel,
      );
      expect(readTurn1.isError).toBeFalsy();
      const text1 = readTurn1.content[0]?.type === "text" ? readTurn1.content[0].text : "";
      expect(text1).toContain("### Turn 1");
      expect(text1).toContain("turn-one-start");
      expect(text1).toContain("reply-one");
      expect(text1).not.toContain("turn-zero-added");

      // Restart recovery must still detect an open tool/approval even if an addedToTurn row appears later.
      const crashSessionId = "sess-crash-added";
      await store.events.append({
        type: SESSION_USER_PROMPT_TOPIC,
        streamId: crashSessionId,
        payload: { sessionId: crashSessionId, text: "crash-turn" },
      });
      await store.events.append({
        type: SESSION_EVENT_TOPIC,
        streamId: crashSessionId,
        payload: {
          sessionId: crashSessionId,
          event: { type: "tool.start", id: "open-t1", name: "ask", input: {} },
        },
      });
      await store.events.append({
        type: SESSION_EVENT_TOPIC,
        streamId: crashSessionId,
        payload: {
          sessionId: crashSessionId,
          event: { type: "approval.request", id: "open-a1", action: "ask", detail: {} },
        },
      });
      await store.events.append({
        type: SESSION_USER_PROMPT_TOPIC,
        streamId: crashSessionId,
        payload: {
          sessionId: crashSessionId,
          text: "added-before-crash",
          addedToTurn: true,
          messageId: "m-crash",
        },
      });
      const rec = await (
        sessions as unknown as {
          reconcileInterruptedSessionEvents(
            s: Store,
            id: string,
          ): Promise<{ readonly wasWaitingForUser: boolean }>;
        }
      ).reconcileInterruptedSessionEvents(store, crashSessionId);
      expect(rec.wasWaitingForUser).toBe(true);
      expect(
        store.allEvents.some(
          (e) =>
            e.streamId === crashSessionId &&
            e.type === SESSION_EVENT_TOPIC &&
            (e.payload as { event: RuntimeEvent }).event.type === "tool.end",
        ),
      ).toBe(true);
    } finally {
      await kernel.dispose();
    }
  });
});
