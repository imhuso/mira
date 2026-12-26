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
import type {
  EventAppendInput,
  EventQuery,
  Store,
  StoredEvent,
} from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOTIFICATION_SERVICE_NAME,
  SESSION_UPDATED_TOPIC,
  SessionInboxService,
  SessionService,
} from "../src/index.ts";

interface RecordedSession {
  readonly id: string;
  readonly systemPrompt?: string;
  readonly prompts: string[];
  activePromptCount: number;
  disposedWhileTurnActive: boolean;
  disposed: boolean;
  abortedCount: number;
}

interface CompactGate {
  started: Promise<void>;
  resolve: (result: { summary?: string }) => void;
  reject: (err: Error) => void;
}

interface HandoffTestRuntime {
  readonly runtime: AgentRuntime;
  readonly sessions: RecordedSession[];
  readonly control: {
    hold: boolean;
    compactSummary?: string;
    compactError?: Error;
    compactGate?: CompactGate;
    steerCapable: boolean;
    abortUnblocksPrompt: boolean;
    promptEndReason: "done" | "aborted" | "interrupted";
  };
  createCompactGate(): CompactGate;
  release(): void;
}

function createMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;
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
        return [...kvMap.keys()]
          .filter((k) => !prefix || k.startsWith(prefix))
          .sort();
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
      async read<TPayload = unknown>(q?: EventQuery) {
        let out = events.filter((e) => {
          if (q?.streamId && e.streamId !== q.streamId) return false;
          if (q?.afterSeq !== undefined && e.seq <= q.afterSeq) return false;
          if (q?.type && e.type !== q.type) return false;
          return true;
        });
        if (q?.order === "desc") {
          out = [...out].reverse();
        }
        if (q?.limit !== undefined) {
          out = out.slice(0, q.limit);
        }
        return out as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number) {
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          const ev = events[i]!;
          if (ev.streamId === streamId && ev.seq >= fromSeq) {
            events.splice(i, 1);
            removed += 1;
          }
        }
        return removed;
      },
    },
    async close() {},
  };
}

function createHandoffRuntime(): HandoffTestRuntime {
  const sessions: RecordedSession[] = [];
  const turnWaiters: Array<() => void> = [];
  let compactStartedResolve: (() => void) | undefined;

  const control: HandoffTestRuntime["control"] = {
    hold: false,
    steerCapable: false,
    abortUnblocksPrompt: true,
    promptEndReason: "done",
  };

  const makeCaps = (): RuntimeCapabilities => ({
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: control.steerCapable,
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  });

  const releaseAllTurnWaiters = () => {
    for (const fn of turnWaiters.splice(0)) fn();
  };

  let n = 0;
  const runtime: AgentRuntime = {
    id: "stub",
    capabilities: () => makeCaps(),
    supportedApis: () => [],
    async listModels() {
      return [
        { id: "stub-model", name: "Stub", provider: "stub", contextWindow: 8192 },
      ];
    },
    async createSession(opts): Promise<RuntimeSession> {
      const id = `stub-${++n}`;
      const rec: RecordedSession = {
        id,
        systemPrompt: opts?.systemPrompt,
        prompts: [],
        activePromptCount: 0,
        disposedWhileTurnActive: false,
        disposed: false,
        abortedCount: 0,
      };
      sessions.push(rec);
      let currentTurnAborted = false;
      let currentTurnRelease: (() => void) | undefined;
      const hasCompact =
        control.compactSummary !== undefined ||
        control.compactError !== undefined ||
        control.compactGate !== undefined;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
          rec.prompts.push(input.text);
          rec.activePromptCount += 1;
          currentTurnAborted = false;
          try {
            if (control.hold) {
              await new Promise<void>((resolve) => {
                currentTurnRelease = resolve;
                turnWaiters.push(resolve);
              });
              currentTurnRelease = undefined;
            }
            yield { type: "text.delta", text: "ok" };
            const reason = currentTurnAborted
              ? "aborted"
              : control.promptEndReason;
            yield { type: "turn.end", reason };
          } finally {
            rec.activePromptCount -= 1;
          }
        },
        async abort() {
          rec.abortedCount += 1;
          currentTurnAborted = true;
          if (control.abortUnblocksPrompt) {
            currentTurnRelease?.();
          }
        },
        async respond() {},
        async setModel() {},
        ...(hasCompact
          ? {
              async compact() {
                if (control.compactGate) {
                  const gate = control.compactGate;
                  compactStartedResolve?.();
                  return await new Promise<{ summary?: string }>(
                    (resolve, reject) => {
                      gate.resolve = resolve;
                      gate.reject = reject;
                    },
                  );
                }
                if (control.compactError) {
                  throw control.compactError;
                }
                return { summary: control.compactSummary! };
              },
            }
          : {}),
        async dispose() {
          if (rec.activePromptCount > 0) {
            rec.disposedWhileTurnActive = true;
            currentTurnAborted = true;
            currentTurnRelease?.();
          }
          rec.disposed = true;
          releaseAllTurnWaiters();
        },
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };

  return {
    runtime,
    sessions,
    control,
    createCompactGate(): CompactGate {
      let resolveStarted!: () => void;
      const started = new Promise<void>((r) => {
        resolveStarted = r;
      });
      compactStartedResolve = resolveStarted;
      const gate: CompactGate = {
        started,
        resolve: () => {},
        reject: () => {},
      };
      control.compactGate = gate;
      return gate;
    },
    release: () => {
      control.hold = false;
      releaseAllTurnWaiters();
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("SessionService.requestContextHandoff", () => {
  const cleanup: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
  });

  function setup(options?: {
    readonly store?: Store;
    readonly withInbox?: boolean;
    readonly steerWhileRunning?: boolean;
  }) {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-handoff-repo-"));
    const kernel: Kernel = createKernel();
    const rt = createHandoffRuntime();
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "stub");
    kernel.services.register("runtime", rt.runtime);
    if (options?.store) {
      kernel.services.register("store", options.store, "test");
    }
    const sessions = new SessionService(kernel);
    let inbox: SessionInboxService | undefined;
    if (options?.withInbox) {
      inbox = new SessionInboxService(kernel, sessions, {
        getConfig: () => ({
          enabled: true,
          debounceMs: 0,
          mergeWindowMs: 0,
          maxCoalesceWaitMs: 0,
          siblingCoalesceWaitMs: 0,
          steerWhileRunning: options.steerWhileRunning === true,
          userPromptFirst: true,
          pauseAfterUserAbort: true,
          maxItemChars: 4000,
        }),
        sweepIntervalMs: 0,
      });
      kernel.services.register("inbox", inbox, "test");
    }
    cleanup.push(() => {
      inbox?.dispose();
      rt.release();
      fs.rmSync(repoDir, { recursive: true, force: true });
    });
    return { kernel, rt, sessions, inbox, repoDir };
  }

  it("returns false for unknown, child, and disposed sessions", async () => {
    const { sessions, repoDir } = setup();

    expect(sessions.requestContextHandoff("nonexistent")).toBe(false);

    const parent = await sessions.createSession({ cwd: repoDir });
    const child = await sessions.createSession({ cwd: repoDir });
    (
      sessions as unknown as {
        sessions: Map<string, { parentSessionId?: string }>;
      }
    ).sessions.get(child.id)!.parentSessionId = parent.id;
    expect(sessions.requestContextHandoff(child.id)).toBe(false);

    await sessions.disposeSession(parent.id);
    expect(sessions.requestContextHandoff(parent.id)).toBe(false);
  });

  it("hands off to a fresh runtime session with summary and sends exactly one continue prompt when no messages arrive", async () => {
    const { rt, sessions, repoDir } = setup();
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({ cwd: repoDir });

    // Start an active turn and hold it open.
    rt.control.hold = true;
    const turnPromise = sessions.beginPrompt(sess.id, { text: "do work" });
    await waitFor(
      () => rt.sessions.length === 1 && rt.sessions[0]!.prompts.length === 1,
    );

    // Scheduling handoff while turn is active returns true, and a second call is idempotent (false).
    expect(sessions.requestContextHandoff(sess.id, "context limit")).toBe(true);
    expect(sessions.requestContextHandoff(sess.id, "duplicate")).toBe(false);

    // Release the active turn; compaction should start and hold exclusive running status.
    rt.release();
    await turnPromise;
    await gate.started;

    expect(sessions.getSession(sess.id)?.status).toBe("running");
    expect(sessions.isContextHandoffInProgress(sess.id)).toBe(true);

    gate.resolve({ summary: "Goal: finish task X. Next: run tests." });

    await waitFor(
      () => rt.sessions.length === 2 && rt.sessions[1]!.prompts.length === 1,
    );
    await waitFor(() => sessions.getSession(sess.id)?.status === "idle");

    expect(rt.sessions[0]!.disposed).toBe(true);
    expect(rt.sessions[0]!.disposedWhileTurnActive).toBe(false);
    expect(rt.sessions[1]!.systemPrompt).toContain("## Context Handoff Summary");
    expect(rt.sessions[1]!.systemPrompt).toContain(
      "Goal: finish task X. Next: run tests.",
    );
    expect(rt.sessions[1]!.prompts).toHaveLength(1);
    expect(rt.sessions[1]!.prompts[0]).toContain(
      "Context was handed off to a fresh window",
    );

    // Once settled, a subsequent handoff can be scheduled again.
    const gate2 = rt.createCompactGate();
    expect(sessions.requestContextHandoff(sess.id)).toBe(true);
    await gate2.started;
    gate2.resolve({ summary: "Follow-up summary" });
    await waitFor(
      () =>
        rt.sessions.length === 3 &&
        rt.sessions[2]!.prompts.length === 1 &&
        sessions.getSession(sess.id)?.status === "idle",
    );
  });

  it("queues enqueuePrompt messages arriving during compaction and runs them in order without losing, duplicating, or disposing an active turn", async () => {
    const { rt, sessions, repoDir } = setup();
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({ cwd: repoDir });
    await sessions.beginPrompt(sess.id, { text: "initial turn" });

    // Start handoff compaction and hold it open.
    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);
    await gate.started;

    // Session MUST be running/busy during compaction so messages queue instead of starting a racing turn.
    expect(sessions.getSession(sess.id)?.status).toBe("running");
    const first = sessions.enqueuePrompt(sess.id, { text: "msg-1-during-compact" });
    const second = sessions.enqueuePrompt(sess.id, { text: "msg-2-during-compact" });
    expect(first.queued).toBe(true);
    expect(second.queued).toBe(true);
    expect(rt.sessions[0]!.prompts).toEqual(["initial turn"]);

    // Direct beginPrompt during compaction must fail with SESSION_BUSY rather than racing.
    expect(() =>
      sessions.beginPrompt(sess.id, { text: "direct-during-compact" }),
    ).toThrow(/already has an active turn/i);

    // Finish compaction.
    gate.resolve({ summary: "Carry over state A" });

    await waitFor(
      () =>
        rt.sessions.length === 2 &&
        rt.sessions[1]!.prompts.length === 2 &&
        sessions.getSession(sess.id)?.status === "idle",
    );

    expect(rt.sessions[0]!.disposed).toBe(true);
    expect(rt.sessions[0]!.disposedWhileTurnActive).toBe(false);
    expect(rt.sessions[1]!.disposedWhileTurnActive).toBe(false);
    // Ordered, no loss, no duplicate, and NO continue prompt when queued messages exist.
    expect(rt.sessions[1]!.prompts).toEqual([
      "msg-1-during-compact",
      "msg-2-during-compact",
    ]);
    expect(sessions.getSession(sess.id)?.interrupted).toBeUndefined();
    expect(sessions.getSession(sess.id)?.interruptReason).toBeUndefined();
  });

  it("defers inbox/system delivery during compaction (even with steerWhileRunning) and delivers it on the fresh runtime without sending a duplicate continue prompt", async () => {
    const { rt, sessions, inbox, repoDir } = setup({
      withInbox: true,
      steerWhileRunning: true,
    });
    rt.control.steerCapable = true;
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({ cwd: repoDir });
    await sessions.beginPrompt(sess.id, { text: "lead turn 1" });

    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);
    await gate.started;

    // Enqueue a background inbox report while compaction is held open.
    await inbox!.enqueue({
      sessionId: sess.id,
      kind: "agent.result",
      sourceId: "agent-1",
      payload: { agentName: "coder", summary: "Finished patch" },
    });
    const earlyDeliver = await inbox!.deliver(sess.id);
    expect(earlyDeliver.delivered).toBe(false);
    expect(earlyDeliver.reason).toBe("busy");
    // Must not have started a racing turn on the old runtime or aborted compaction.
    expect(rt.sessions[0]!.prompts).toEqual(["lead turn 1"]);
    expect(rt.sessions[0]!.abortedCount).toBe(0);

    gate.resolve({ summary: "Carry over team roster" });

    await waitFor(
      () =>
        rt.sessions.length === 2 &&
        rt.sessions[1]!.prompts.length === 1 &&
        sessions.getSession(sess.id)?.status === "idle",
    );
    // Give any stray microtask/timer a chance to fire; there must be NO second prompt.
    await new Promise((r) => setTimeout(r, 40));

    expect(rt.sessions[0]!.disposed).toBe(true);
    expect(rt.sessions[0]!.disposedWhileTurnActive).toBe(false);
    expect(rt.sessions[1]!.prompts).toHaveLength(1);
    expect(rt.sessions[1]!.prompts[0]).toContain("Finished patch");
    expect(rt.sessions[1]!.prompts[0]).not.toContain(
      "Context was handed off to a fresh window",
    );
    expect(await inbox!.pendingCount(sess.id)).toBe(0);
    expect(sessions.getSession(sess.id)?.interrupted).toBeUndefined();
  });

  it("keeps queued prompts from the turn's finally block until handoff completes", async () => {
    const { rt, sessions, repoDir } = setup();
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({ cwd: repoDir });

    rt.control.hold = true;
    const turn1 = sessions.beginPrompt(sess.id, { text: "turn-1" });
    await waitFor(
      () => rt.sessions.length === 1 && rt.sessions[0]!.prompts.length === 1,
    );

    // Queue a prompt AND request handoff while turn 1 is still active.
    const queued = sessions.enqueuePrompt(sess.id, { text: "queued-during-turn-1" });
    expect(queued.queued).toBe(true);
    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);

    // Finish turn 1: turn finally must NOT drain queuedPrompts before handoff runs.
    rt.release();
    await turn1;
    await gate.started;

    expect(rt.sessions[0]!.prompts).toEqual(["turn-1"]);
    expect(sessions.getQueue(sess.id).map((q) => q.text)).toEqual([
      "queued-during-turn-1",
    ]);

    gate.resolve({ summary: "Handed off after turn-1" });

    await waitFor(
      () =>
        rt.sessions.length === 2 &&
        rt.sessions[1]!.prompts.length === 1 &&
        sessions.getSession(sess.id)?.status === "idle",
    );

    expect(rt.sessions[0]!.disposed).toBe(true);
    expect(rt.sessions[0]!.disposedWhileTurnActive).toBe(false);
    expect(rt.sessions[1]!.prompts).toEqual(["queued-during-turn-1"]);
  });

  it("clears pending flag, keeps old runtime usable, and skips continue prompt when handoff compaction fails with empty queue", async () => {
    const { rt, sessions, repoDir } = setup();
    // No compactSummary and no stored events -> compactSessionByOrder fails with no summary.
    const sess = await sessions.createSession({ cwd: repoDir });

    expect(sessions.requestContextHandoff(sess.id)).toBe(true);

    // Wait for async handoff to fail and return to idle.
    await waitFor(
      () =>
        !sessions.isContextHandoffInProgress(sess.id) &&
        sessions.getSession(sess.id)?.status === "idle",
    );
    expect(rt.sessions.length).toBe(1);
    expect(rt.sessions[0]!.disposed).toBe(false);
    expect(rt.sessions[0]!.prompts.length).toBe(0);

    // Old runtime remains usable for a subsequent turn.
    await sessions.beginPrompt(sess.id, { text: "still works" });
    expect(rt.sessions.length).toBe(1);
    expect(rt.sessions[0]!.prompts).toEqual(["still works"]);
    expect(sessions.requestContextHandoff(sess.id)).toBe(true);
  });

  it("keeps old runtime usable and processes queued messages in order when compaction fails", async () => {
    const { rt, sessions, repoDir } = setup();
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({ cwd: repoDir });
    await sessions.beginPrompt(sess.id, { text: "initial" });

    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);
    await gate.started;

    const q1 = sessions.enqueuePrompt(sess.id, { text: "after-fail-1" });
    const q2 = sessions.enqueuePrompt(sess.id, { text: "after-fail-2" });
    expect(q1.queued).toBe(true);
    expect(q2.queued).toBe(true);

    // Compaction fails -> old runtime stays alive and runs queued messages in order.
    gate.reject(new Error("compact upstream error"));

    await waitFor(
      () =>
        rt.sessions[0]!.prompts.length === 3 &&
        sessions.getSession(sess.id)?.status === "idle",
    );

    expect(rt.sessions.length).toBe(1);
    expect(rt.sessions[0]!.disposed).toBe(false);
    expect(rt.sessions[0]!.prompts).toEqual([
      "initial",
      "after-fail-1",
      "after-fail-2",
    ]);
  });

  it("handles user abort during compaction: interruptReason='user', no continue prompt, queued messages kept, settles to idle", async () => {
    const { rt, sessions, repoDir } = setup();
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({ cwd: repoDir });
    await sessions.beginPrompt(sess.id, { text: "initial" });

    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);
    await gate.started;

    const q = sessions.enqueuePrompt(sess.id, { text: "stay-queued-on-abort" });
    expect(q.queued).toBe(true);

    // User aborts while compaction is running.
    await sessions.abort(sess.id);

    // Even if compact() resolves late after abort, handoff must NOT dispose runtime or continue.
    gate.resolve({ summary: "Late summary after abort" });

    await waitFor(
      () =>
        !sessions.isContextHandoffInProgress(sess.id) &&
        sessions.getSession(sess.id)?.status === "idle",
    );
    await new Promise((r) => setTimeout(r, 30));

    const summary = sessions.getSession(sess.id);
    expect(summary?.status).toBe("idle");
    expect(summary?.interrupted).toBe(true);
    expect(summary?.interruptReason).toBe("user");
    expect(summary?.activity?.state).toBe("interrupted");
    expect(summary?.activity?.detail).toBe("user");
    // Runtime was NOT disposed, no continue prompt was sent, queued prompt was preserved.
    expect(rt.sessions.length).toBe(1);
    expect(rt.sessions[0]!.disposed).toBe(false);
    expect(rt.sessions[0]!.prompts).toEqual(["initial"]);
    expect(sessions.getQueue(sess.id).map((item) => item.text)).toEqual([
      "stay-queued-on-abort",
    ]);
  });

  it("waits for compaction on steerSession (queueId & input) without losing messages or aborting compaction", async () => {
    const { rt, sessions, repoDir } = setup();
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({ cwd: repoDir });
    await sessions.beginPrompt(sess.id, { text: "initial" });

    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);
    await gate.started;

    const q = sessions.enqueuePrompt(sess.id, { text: "steered-from-queue" });
    expect(q.queued).toBe(true);
    if (!q.queued) {
      throw new Error("Expected prompt to be queued during compaction");
    }

    // Steer the queued item while compaction is still running.
    const steerPromise = sessions.steerSession(sess.id, { queueId: q.item.id });

    // Compaction must NOT be aborted by steer.
    await new Promise((r) => setTimeout(r, 20));
    expect(rt.sessions[0]!.abortedCount).toBe(0);

    gate.resolve({ summary: "Summary before steer" });

    const { turn } = await steerPromise;
    await turn;

    await waitFor(() => sessions.getSession(sess.id)?.status === "idle");
    await new Promise((r) => setTimeout(r, 30));

    expect(rt.sessions.length).toBe(2);
    expect(rt.sessions[0]!.disposed).toBe(true);
    expect(rt.sessions[0]!.disposedWhileTurnActive).toBe(false);
    expect(rt.sessions[1]!.prompts).toEqual(["steered-from-queue"]);
    expect(sessions.getQueue(sess.id)).toEqual([]);
  });

  it("never disposes a runtime that is actively streaming a turn via compactSessionByOrder", async () => {
    const { rt, sessions, repoDir } = setup();
    rt.control.compactSummary = "Should not dispose live turn";

    const sess = await sessions.createSession({ cwd: repoDir });

    rt.control.hold = true;
    const turn = sessions.beginPrompt(sess.id, { text: "live turn" });
    await waitFor(
      () => rt.sessions.length === 1 && rt.sessions[0]!.prompts.length === 1,
    );

    // Manual call must fail with SESSION_BUSY without disposing the active runtime.
    await expect(
      sessions.compactSessionByOrder(sess.id, undefined, { methods: ["handoff"] }),
    ).rejects.toThrow(/active turn/i);
    expect(rt.sessions[0]!.disposed).toBe(false);
    expect(rt.sessions[0]!.disposedWhileTurnActive).toBe(false);

    // Even with allowDuringActiveTurn: true, disposing an actively streaming runtime is rejected.
    await expect(
      sessions.compactSessionByOrder(sess.id, undefined, {
        methods: ["handoff"],
        allowDuringActiveTurn: true,
      }),
    ).rejects.toThrow(/active turn/i);
    expect(rt.sessions[0]!.disposed).toBe(false);
    expect(rt.sessions[0]!.disposedWhileTurnActive).toBe(false);

    rt.release();
    await turn;
  });

  it("marks non-user runtime abort and interrupted turn ends as interruptReason='system' rather than 'restart'", async () => {
    const { rt, sessions, repoDir } = setup();
    const sess = await sessions.createSession({ cwd: repoDir });

    // 1. Non-user abort (manualAbort === false)
    rt.control.promptEndReason = "aborted";
    await sessions.beginPrompt(sess.id, { text: "aborted externally" });
    let summary = sessions.getSession(sess.id);
    expect(summary?.interrupted).toBe(true);
    expect(summary?.interruptReason).toBe("system");
    expect(summary?.activity?.state).toBe("interrupted");
    expect(summary?.activity?.detail).toBe("system");

    // 2. Runtime emits turn.end { reason: "interrupted" } while Core is running
    rt.control.promptEndReason = "interrupted";
    await sessions.beginPrompt(sess.id, { text: "interrupted by runtime" });
    summary = sessions.getSession(sess.id);
    expect(summary?.interrupted).toBe(true);
    expect(summary?.interruptReason).toBe("system");
    expect(summary?.activity?.state).toBe("interrupted");
    expect(summary?.activity?.detail).toBe("system");
  });

  it("still records interruptReason='restart' and auto-resumes after a real Core shutdown + restart recovery", async () => {
    const sharedStore = createMemoryStore();
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-restart-repo-"));
    cleanup.push(() => fs.rmSync(repoDir, { recursive: true, force: true }));

    // Boot 1: live turn is running when Core gracefully shuts down via disposeAll().
    const k1 = createKernel();
    const rt1 = createHandoffRuntime();
    k1.contributions.add(RUNTIME_POINT, rt1.runtime, "stub");
    k1.services.register("runtime", rt1.runtime);
    k1.services.register("store", sharedStore, "test");
    const sessions1 = new SessionService(k1);

    const s1 = await sessions1.createSession({ cwd: repoDir });
    rt1.control.hold = true;
    const turn1 = sessions1.beginPrompt(s1.id, { text: "in-flight before restart" });
    await waitFor(
      () => rt1.sessions.length === 1 && rt1.sessions[0]!.prompts.length === 1,
    );

    await sessions1.disposeAll();
    await turn1.catch(() => {});

    // Boot 2: hydrate from the same store -> must be recognized as restart and auto-resumed.
    const k2 = createKernel();
    const rt2 = createHandoffRuntime();
    k2.contributions.add(RUNTIME_POINT, rt2.runtime, "stub");
    k2.services.register("runtime", rt2.runtime);
    k2.services.register("store", sharedStore, "test");
    const sessions2 = new SessionService(k2);
    cleanup.push(() => {
      rt2.release();
      void sessions2.disposeAll();
    });

    await sessions2.hydrateFromStore();
    const hydrated = sessions2.getSession(s1.id);
    expect(hydrated?.status).toBe("idle");
    expect(hydrated?.interrupted).toBe(true);
    expect(hydrated?.interruptReason).toBe("restart");
    expect(hydrated?.activity?.state).toBe("interrupted");
    expect(hydrated?.activity?.detail).toBe("restart");
    expect(sessions2.willAutoResume(s1.id)).toBe(true);

    const resumed = sessions2.triggerAutoResume();
    expect(resumed).toContain(s1.id);
    await waitFor(
      () =>
        rt2.sessions.length === 1 &&
        rt2.sessions[0]!.prompts.length === 1 &&
        sessions2.getSession(s1.id)?.status === "idle",
    );
  });

  it("settles skipped fallback outcome and missing-outcome notification once when handoff compaction fails with empty queue", async () => {
    const { kernel, rt, sessions, repoDir } = setup();
    const sent: string[] = [];
    kernel.services.register(NOTIFICATION_SERVICE_NAME, {
      async notify(input: { readonly code?: string }) {
        if (input.code) sent.push(input.code);
      },
    });
    const updatedSummaries: Array<{ status?: string; outcomeState?: string }> = [];
    kernel.events.on<{ status?: string; outcome?: { state?: string } }>(
      SESSION_UPDATED_TOPIC,
      (summary) => {
        updatedSummaries.push({
          status: summary?.status,
          outcomeState: summary?.outcome?.state,
        });
      },
    );
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({
      cwd: repoDir,
      metadata: { automationId: "auto_handoff_fail" },
    });

    rt.control.hold = true;
    const turnPromise = sessions.beginPrompt(
      sess.id,
      { text: "scheduled work" },
      { source: "user", programmatic: true },
    );
    await waitFor(
      () => rt.sessions.length === 1 && rt.sessions[0]!.prompts.length === 1,
    );

    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);

    // Finish the turn without reporting an outcome; compaction holds the exclusive phase.
    rt.release();
    await turnPromise;
    await gate.started;
    expect(sessions.isContextHandoffInProgress(sess.id)).toBe(true);
    expect(sent.filter((c) => c === "session.missing_outcome")).toHaveLength(0);

    // Compaction fails with an empty queue -> handoff settles to idle and must replay turn-end settlement once.
    gate.reject(new Error("compact upstream error"));

    await waitFor(
      () =>
        !sessions.isContextHandoffInProgress(sess.id) &&
        sessions.getSession(sess.id)?.status === "idle",
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(rt.sessions).toHaveLength(1);
    expect(rt.sessions[0]!.disposed).toBe(false);
    // Asked once to report; the user is alerted only because that went unanswered too.
    expect(rt.sessions[0]!.prompts).toEqual([
      "scheduled work",
      expect.stringContaining("report_outcome"),
    ]);
    const summary = sessions.getSession(sess.id);
    expect(summary?.outcome?.state).toBe("needs_user");
    expect(summary?.outcome?.source).toBe("fallback");
    expect(sent.filter((c) => c === "session.missing_outcome")).toHaveLength(1);
    expect(updatedSummaries.at(-1)).toEqual({
      status: "idle",
      outcomeState: "needs_user",
    });
  });

  it("does not emit pre-handoff missing-outcome notification when compaction succeeds", async () => {
    const { kernel, rt, sessions, repoDir } = setup();
    const sent: string[] = [];
    kernel.services.register(NOTIFICATION_SERVICE_NAME, {
      async notify(input: { readonly code?: string }) {
        if (input.code) sent.push(input.code);
      },
    });
    const gate = rt.createCompactGate();

    const sess = await sessions.createSession({
      cwd: repoDir,
      metadata: { automationId: "auto_handoff_ok" },
    });

    rt.control.hold = true;
    const turnPromise = sessions.beginPrompt(
      sess.id,
      { text: "scheduled work" },
      { source: "user", programmatic: true },
    );
    await waitFor(
      () => rt.sessions.length === 1 && rt.sessions[0]!.prompts.length === 1,
    );

    expect(sessions.requestContextHandoff(sess.id, "contextGate")).toBe(true);

    rt.release();
    await turnPromise;
    await gate.started;

    // Keep the follow-up continue turn held so we only observe the pre-handoff boundary.
    rt.control.hold = true;
    gate.resolve({ summary: "Handed off cleanly" });

    await waitFor(
      () => rt.sessions.length === 2 && rt.sessions[1]!.prompts.length === 1,
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(sent.filter((c) => c === "session.missing_outcome")).toHaveLength(0);
    expect(sessions.getSession(sess.id)?.outcome).toBeUndefined();

    rt.release();
    await waitFor(() => sessions.getSession(sess.id)?.status === "idle");
  });
});
