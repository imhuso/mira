import os from "node:os";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  SESSION_QUEUE_UPDATED_TOPIC,
  SESSION_UPDATED_TOPIC,
  SessionService,
} from "../src/index.ts";

function createControlledRuntime() {
  const prompts: string[] = [];
  const gates: Array<{
    readonly finish: (reason?: "done" | "aborted") => void;
    readonly aborted: () => boolean;
  }> = [];

  const runtime: AgentRuntime = {
    id: "controlled",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: false,
      mcp: false,
      modelSwitching: false,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: true,
      listModels: false,
      modelSwitchInTurn: false,
      permissionModes: ["default"],
    }),
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      let currentFinish: ((reason?: "done" | "aborted") => void) | null = null;
      return {
        ref: { runtimeId: "controlled", sessionId: "rt-1", cwd: opts.cwd },
        async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
          prompts.push(input.text);
          let isAborted = false;
          const done = new Promise<"done" | "aborted">((resolve) => {
            currentFinish = (reason = "done") => {
              if (reason === "aborted") isAborted = true;
              resolve(reason);
            };
          });
          gates.push({
            finish: (reason) => currentFinish?.(reason),
            aborted: () => isAborted,
          });
          yield { type: "text.delta", text: `reply:${input.text}` };
          const reason = await done;
          yield { type: "turn.end", reason };
        },
        async abort() {
          currentFinish?.("aborted");
        },
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  return { runtime, prompts, gates };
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

function createHarness(runtime: AgentRuntime) {
  const kernel = createKernel();
  kernel.services.register("runtime", runtime);
  const sessions = new SessionService(kernel);
  return { kernel, sessions };
}

describe("SessionService prompt queue & steer", () => {
  it("queues follow-up prompts while running and drains them FIFO on completion", async () => {
    const { runtime, prompts, gates } = createControlledRuntime();
    const { kernel, sessions } = createHarness(runtime);
    try {
      const queueUpdates: number[] = [];
      kernel.events.on(SESSION_QUEUE_UPDATED_TOPIC, (payload) => {
        const p = payload as { queue: unknown[] };
        queueUpdates.push(p.queue.length);
      });

      const session = await sessions.createSession({ cwd: os.tmpdir() });

      const first = sessions.beginPrompt(session.id, { text: "first" });
      await waitFor(() => prompts.length === 1);
      expect(prompts).toEqual(["first"]);

      const q1 = sessions.enqueuePrompt(session.id, { text: "second" });
      const q2 = sessions.enqueuePrompt(session.id, { text: "third" });
      expect(q1.queued).toBe(true);
      expect(q2.queued).toBe(true);
      expect(sessions.getQueue(session.id).map((x) => x.text)).toEqual(["second", "third"]);

      gates[0]!.finish("done");
      await first;
      await waitFor(() => prompts.length === 2);
      expect(prompts).toEqual(["first", "second"]);
      expect(sessions.getQueue(session.id).map((x) => x.text)).toEqual(["third"]);

      gates[1]!.finish("done");
      await waitFor(() => prompts.length === 3);
      expect(prompts).toEqual(["first", "second", "third"]);
      expect(sessions.getQueue(session.id)).toEqual([]);

      gates[2]!.finish("done");
      await waitFor(() => queueUpdates.length === 4);
      expect(queueUpdates).toEqual([1, 2, 1, 0]);
    } finally {
      await kernel.dispose();
    }
  });

  it("holds prompts during an upgrade drain", async () => {
    const { runtime, prompts, gates } = createControlledRuntime();
    const { kernel, sessions } = createHarness(runtime);
    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const first = sessions.beginPrompt(session.id, { text: "first" });
      await waitFor(() => prompts.length === 1);
      sessions.enqueuePrompt(session.id, { text: "queued-before-drain" });

      sessions.setDraining(true);
      expect(sessions.hasRunningTurns()).toBe(true);
      gates[0]!.finish("done");
      await first;
      // The finished turn must not dequeue while draining.
      await new Promise((r) => setTimeout(r, 30));
      expect(prompts).toEqual(["first"]);
      expect(sessions.hasRunningTurns()).toBe(false);

      // Idle session: a new prompt is queued instead of started.
      const held = sessions.enqueuePrompt(session.id, { text: "during-drain" });
      expect(held.queued).toBe(true);
      expect(prompts).toEqual(["first"]);
      expect(sessions.getQueue(session.id).map((q) => q.text)).toEqual([
        "queued-before-drain",
        "during-drain",
      ]);
    } finally {
      await kernel.dispose();
    }
  });

  it("steers immediately by aborting active turn and starting the steered prompt", async () => {
    const { runtime, prompts, gates } = createControlledRuntime();
    const { kernel, sessions } = createHarness(runtime);
    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });

      const first = sessions.beginPrompt(session.id, { text: "slow-turn" });
      await waitFor(() => prompts.length === 1);
      const q = sessions.enqueuePrompt(session.id, { text: "queued-later" });
      expect(q.queued).toBe(true);

      const observedInterrupted: boolean[] = [];
      kernel.events.on(SESSION_UPDATED_TOPIC, (payload) => {
        observedInterrupted.push(Boolean((payload as { interrupted?: boolean }).interrupted));
      });

      const { turn: steerTurn } = await sessions.steerSession(session.id, {
        input: { text: "urgent-steer" },
      });
      await first.catch(() => {});
      await waitFor(() => prompts.length === 2);

      expect(gates[0]!.aborted()).toBe(true);
      expect(prompts).toEqual(["slow-turn", "urgent-steer"]);
      // The preempted turn is replaced, not interrupted: observers (e.g. automations) must not
      // see an interrupted session and settle early.
      expect(observedInterrupted).not.toContain(true);
      expect(sessions.getSession(session.id)?.interrupted).toBeFalsy();
      expect(sessions.getQueue(session.id).map((x) => x.text)).toEqual(["queued-later"]);

      gates[1]!.finish("done");
      await steerTurn;
      await waitFor(() => prompts.length === 3);
      expect(prompts).toEqual(["slow-turn", "urgent-steer", "queued-later"]);

      gates[2]!.finish("done");
    } finally {
      await kernel.dispose();
    }
  });

  it("keeps the steered prompt when a system continuation reacts to the aborted turn's idle edge", async () => {
    const { runtime, prompts, gates } = createControlledRuntime();
    const { kernel, sessions } = createHarness(runtime);
    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const first = sessions.beginPrompt(session.id, { text: "slow-turn" });
      await waitFor(() => prompts.length === 1);

      // Mimics the unattended auto-continue: on the running → idle edge it asynchronously
      // starts a system turn unless a steer is replacing the active turn.
      let prev: string | undefined = "running";
      const continuationErrors: unknown[] = [];
      let resolveChecked!: (steering: boolean) => void;
      const checked = { promise: new Promise<boolean>((r) => (resolveChecked = r)), resolve: (v: boolean) => resolveChecked(v) };
      kernel.events.on(SESSION_UPDATED_TOPIC, (payload) => {
        const s = payload as { id: string; status: string };
        if (s.id !== session.id) return;
        const wasRunning = prev === "running";
        prev = s.status;
        if (!wasRunning || s.status !== "idle") return;
        queueMicrotask(() => {
          const steering = sessions.isSteering(session.id);
          if (!steering) {
            try {
              void sessions
                .beginPrompt(session.id, { text: "auto-continue" }, { source: "system" })
                .catch(() => {});
            } catch (err) {
              continuationErrors.push(err);
            }
          }
          checked.resolve(steering);
        });
      });

      const { turn } = await sessions.steerSession(session.id, {
        input: { text: "user-steer" },
      });
      await first.catch(() => {});
      expect(await checked.promise).toBe(true);
      await waitFor(() => prompts.length === 2);

      expect(prompts).toEqual(["slow-turn", "user-steer"]);
      expect(sessions.isSteering(session.id)).toBe(false);

      gates[1]!.finish("done");
      await turn;
      expect(continuationErrors).toEqual([]);
    } finally {
      await kernel.dispose();
    }
  });

  it("supports dequeuing and promoting a queued item via steerSession({ queueId })", async () => {
    const { runtime, prompts, gates } = createControlledRuntime();
    const { kernel, sessions } = createHarness(runtime);
    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const first = sessions.beginPrompt(session.id, { text: "turn-1" });
      await waitFor(() => prompts.length === 1);

      const q1 = sessions.enqueuePrompt(session.id, { text: "q-one" });
      const q2 = sessions.enqueuePrompt(session.id, { text: "q-two" });
      expect(q1.queued && q2.queued).toBe(true);
      if (!q1.queued || !q2.queued) return;

      const deq = sessions.dequeuePrompt(session.id);
      expect(deq.removed?.text).toBe("q-two");
      expect(deq.queue.map((x) => x.text)).toEqual(["q-one"]);

      const { turn: promoted } = await sessions.steerSession(session.id, {
        queueId: q1.item.id,
      });
      await first.catch(() => {});
      await waitFor(() => prompts.length === 2);

      expect(prompts).toEqual(["turn-1", "q-one"]);
      expect(sessions.getQueue(session.id)).toEqual([]);

      gates[1]!.finish("done");
      await promoted;
    } finally {
      await kernel.dispose();
    }
  });
});
