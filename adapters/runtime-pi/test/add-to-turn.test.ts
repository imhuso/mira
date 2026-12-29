import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent } from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPiRuntime,
  PI_ADDED_TO_TURN_CUSTOM_TYPE,
  shakePiSession,
  type PiPromptImage,
  type PiSessionLike,
  type PiShakeEntry,
} from "../src/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

function createFakePiSession(hooks?: {
  onSteer?: (
    text: string,
    images?: readonly PiPromptImage[],
    options?: { readonly source?: string },
  ) => Promise<"handled" | "queued">;
}) {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const steerCalls: Array<{
    text: string;
    images?: readonly PiPromptImage[];
  }> = [];
  const promptCalls: string[] = [];
  let abortCalls = 0;
  let clearQueueCalls = 0;
  let streaming = false;
  let followUps: string[] = [];
  let steering: string[] = [];
  let promptGate: Deferred | null = null;

  const emit = (ev: Record<string, unknown>) => {
    for (const fn of listeners) {
      fn(ev as unknown as AgentSessionEvent);
    }
  };

  const session: PiSessionLike = {
    sessionId: "pi-add-test",
    model: { id: "demo" },
    get isStreaming() {
      return streaming;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt(text) {
      promptCalls.push(text);
      streaming = true;
      promptGate = deferred();
      emit({
        type: "message_start",
        message: { role: "user", content: [{ type: "text", text }] },
      });
      await promptGate.promise;
      streaming = false;
      emit({ type: "agent_end", messages: [] });
    },
    async steer(text, images, options) {
      steerCalls.push({ text, images });
      if (hooks?.onSteer) {
        const res = await hooks.onSteer(text, images, options);
        if (res === "queued") steering.push(text);
        return res;
      }
      steering.push(text);
      return "queued";
    },
    clearQueue() {
      clearQueueCalls += 1;
      const out = { steering: [...steering], followUp: [...followUps] };
      steering = [];
      followUps = [];
      return out;
    },
    getFollowUpMessages() {
      return [...followUps];
    },
    async abort() {
      abortCalls += 1;
      streaming = false;
      promptGate?.resolve();
    },
    async setModel() {},
    async dispose() {
      streaming = false;
      promptGate?.resolve();
    },
  };

  return {
    session,
    emit,
    steerCalls,
    promptCalls,
    getAbortCalls: () => abortCalls,
    getClearQueueCalls: () => clearQueueCalls,
    getSteering: () => [...steering],
    finishPrompt: () => {
      streaming = false;
      promptGate?.resolve();
    },
    setStreaming: (next: boolean) => {
      streaming = next;
    },
  };
}

describe("@mira/runtime-pi addToTurn", () => {
  it("declares addToTurn and addToTurnAttachments capabilities", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-cap-"));
    tempDirs.push(dir);
    const rt = createPiRuntime({ agentDir: dir });
    const caps = rt.capabilities();
    expect(caps.addToTurn).toBe(true);
    expect(caps.addToTurnAttachments).toBe(true);
  });

  it("delivers text and image attachments via session.steer without aborting and emits input.consumed after initial prompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-add-"));
    tempDirs.push(dir);
    const fake = createFakePiSession();
    const rt = createPiRuntime({
      agentDir: dir,
      sessionFactory: async () => ({ session: fake.session }),
    });
    const session = await rt.createSession({ cwd: dir });

    // Idle call returns not_running and never invokes steer.
    expect(await session.addToTurn?.({ text: "too early" })).toEqual({
      status: "not_running",
    });
    expect(fake.steerCalls).toHaveLength(0);

    const events: RuntimeEvent[] = [];
    const drain = (async () => {
      for await (const ev of session.prompt({ text: "same text" })) {
        events.push(ev);
      }
    })();

    // Wait until prompt has entered streaming state (initial message_start already fired).
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.session.isStreaming).toBe(true);

    // 1x1 PNG pixel as base64 image attachment.
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW0cAAAAASUVORK5CYII=";
    const add1 = await session.addToTurn!({
      text: "same text",
      attachments: [
        { type: "image", name: "dot.png", mimeType: "image/png", content: pngBase64 },
      ],
    }, { messageId: "m-1" });
    const add2 = await session.addToTurn!({ text: "same text" }, { messageId: "m-2" });

    expect(add1).toEqual({ status: "queued", messageId: "m-1", emitsConsumedEvent: true });
    expect(add2).toEqual({ status: "queued", messageId: "m-2", emitsConsumedEvent: true });
    expect(fake.steerCalls).toHaveLength(2);
    expect(fake.steerCalls[0]?.images).toHaveLength(1);
    expect(fake.promptCalls).toEqual(["same text"]);
    expect(fake.getAbortCalls()).toBe(0);

    // Before PI consumes them, no input.consumed event is emitted.
    expect(events.filter((e) => e.type === "input.consumed")).toEqual([]);

    // Consume first steered message (FIFO match on identical text).
    fake.emit({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "same text" }] },
    });
    // End turn before second message is consumed -> clearQueue must purge steering queue.
    fake.finishPrompt();
    await drain;

    expect(events.filter((e) => e.type === "input.consumed")).toEqual([
      { type: "input.consumed", messageId: "m-1" },
    ]);
    expect(fake.getClearQueueCalls()).toBe(1);
    expect(fake.getSteering()).toEqual([]);
  });

  it("returns not_running and clears steering queue when turn ends while session.steer is suspended", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-race-"));
    tempDirs.push(dir);
    const steerEntered = deferred();
    const releaseSteer = deferred<"queued">();
    const fake = createFakePiSession({
      onSteer: async () => {
        steerEntered.resolve();
        return releaseSteer.promise;
      },
    });
    const rt = createPiRuntime({
      agentDir: dir,
      sessionFactory: async () => ({ session: fake.session }),
    });
    const session = await rt.createSession({ cwd: dir });

    const drain = (async () => {
      for await (const _ev of session.prompt({ text: "initial" })) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 10));

    const addPromise = session.addToTurn!({ text: "late addition" }, { messageId: "m-late" });
    await steerEntered.promise;

    // Turn ends while session.steer is still suspended.
    fake.finishPrompt();
    await drain;

    releaseSteer.resolve("queued");
    const result = await addPromise;

    expect(result).toEqual({ status: "not_running" });
    expect(fake.getClearQueueCalls()).toBeGreaterThanOrEqual(1);
    expect(fake.getSteering()).toEqual([]);
    expect(fake.getAbortCalls()).toBe(0);
  });

  it("returns not_running while PI compaction is active without calling steer or abort", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-compact-"));
    tempDirs.push(dir);
    let compacting = true;
    const fake = createFakePiSession();
    Object.defineProperty(fake.session, "isCompacting", {
      get: () => compacting,
      configurable: true,
    });
    const rt = createPiRuntime({
      agentDir: dir,
      sessionFactory: async () => ({ session: fake.session }),
    });
    const session = await rt.createSession({ cwd: dir });

    const drain = (async () => {
      for await (const _ev of session.prompt({ text: "running" })) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 10));

    expect(
      await session.addToTurn!({ text: "wait-for-compaction" }, { messageId: "m-c" }),
    ).toEqual({ status: "not_running" });
    expect(fake.steerCalls).toHaveLength(0);
    expect(fake.getAbortCalls()).toBe(0);

    compacting = false;
    fake.finishPrompt();
    await drain;
  });

  it("propagates steer failures without aborting and maps handled outcome", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-fail-"));
    tempDirs.push(dir);
    let mode: "fail" | "handled" = "fail";
    const fake = createFakePiSession({
      onSteer: async () => {
        if (mode === "fail") {
          throw new Error("steer rejected");
        }
        return "handled";
      },
    });
    const rt = createPiRuntime({
      agentDir: dir,
      sessionFactory: async () => ({ session: fake.session }),
    });
    const session = await rt.createSession({ cwd: dir });

    const drain = (async () => {
      for await (const _ev of session.prompt({ text: "running" })) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 10));

    await expect(
      session.addToTurn!({ text: "boom" }, { messageId: "m-err" }),
    ).rejects.toThrow("steer rejected");
    expect(fake.getAbortCalls()).toBe(0);

    mode = "handled";
    await expect(
      session.addToTurn!({ text: "/ext" }, { messageId: "m-handled" }),
    ).resolves.toEqual({ status: "handled" });
    expect(fake.getAbortCalls()).toBe(0);

    fake.finishPrompt();
    await drain;
  });

  it("persists non-text markers for added-to-turn messages so rewindToTurn and reopened sessions keep turn 0 intact even with identical text", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-rewind-add-"));
    tempDirs.push(dir);

    let entrySeq = 0;
    const makePersistentSession = (
      initialEntries: PiShakeEntry[],
      options?: { readonly includeSessionRewind?: boolean },
    ) => {
      const entries: PiShakeEntry[] = [...initialEntries];
      const listeners = new Set<(event: AgentSessionEvent) => void>();
      const navigateCalls: Array<{ targetId: string; summarize?: boolean }> = [];
      const sessionRewindCalls: number[] = [];
      let streaming = false;
      let promptGate: Deferred | null = null;
      const emit = (ev: Record<string, unknown>) => {
        for (const fn of listeners) {
          fn(ev as unknown as AgentSessionEvent);
        }
      };
      const session: PiSessionLike = {
        sessionId: "pi-persist-add",
        model: { id: "demo" },
        get isStreaming() {
          return streaming;
        },
        sessionManager: {
          getBranch: () => entries,
          appendCustomEntry(customType: string, data?: unknown) {
            const id = `entry-${++entrySeq}`;
            entries.push({ id, type: "custom", customType, data });
            return id;
          },
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt(text) {
          streaming = true;
          promptGate = deferred();
          const uMsg = { role: "user", content: [{ type: "text", text }] };
          emit({ type: "message_start", message: uMsg });
          emit({ type: "message_end", message: uMsg });
          // Real AgentSession appends synchronously right after `_emit("message_end")`.
          entries.push({ id: `entry-${++entrySeq}`, type: "message", message: uMsg });
          await promptGate.promise;
          streaming = false;
          emit({ type: "agent_end", messages: [] });
        },
        async steer() {
          return "queued";
        },
        async abort() {
          streaming = false;
          promptGate?.resolve();
        },
        async setModel() {},
        ...(options?.includeSessionRewind
          ? {
              async rewindToTurn(keepTurns: number) {
                sessionRewindCalls.push(keepTurns);
              },
            }
          : {}),
        async navigateTree(targetId, opts) {
          navigateCalls.push({ targetId, summarize: opts?.summarize });
          return { cancelled: false };
        },
        async dispose() {
          streaming = false;
          promptGate?.resolve();
        },
      };
      return {
        session,
        entries,
        emit,
        navigateCalls,
        sessionRewindCalls,
        appendMessageAfterEmit(msg: { role: string; content: unknown }) {
          emit({ type: "message_start", message: msg });
          emit({ type: "message_end", message: msg });
          const id = `entry-${++entrySeq}`;
          entries.push({ id, type: "message", message: msg });
          return id;
        },
        finishPrompt() {
          streaming = false;
          promptGate?.resolve();
        },
      };
    };

    const live = makePersistentSession([], { includeSessionRewind: true });
    const rt = createPiRuntime({
      agentDir: dir,
      sessionFactory: async () => ({ session: live.session }),
    });
    const session = await rt.createSession({ cwd: dir });

    // Turn 0 with identical text "same" + mid-turn addition also saying "same" + assistant continuation.
    const drain0 = (async () => {
      for await (const _ev of session.prompt({ text: "same" })) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 10));
    await session.addToTurn!({ text: "same" }, { messageId: "add-same-1" });
    const addedMsg = { role: "user", content: [{ type: "text", text: "same" }] };
    const addedEntryId = live.appendMessageAfterEmit(addedMsg);
    live.entries.push({
      id: `entry-${++entrySeq}`,
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "turn-0-cont" }] },
    });
    live.finishPrompt();
    await drain0;

    // Turn 1 also has identical text "same".
    const drain1 = (async () => {
      for await (const _ev of session.prompt({ text: "same" })) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 10));
    const turn1EntryId = [...live.entries]
      .reverse()
      .find((e) => e.type === "message" && (e.message as { role?: string })?.role === "user")!
      .id as string;
    live.finishPrompt();
    await drain1;

    // Persisted custom marker must target ONLY the added message entry ID.
    const markers = live.entries.filter(
      (e) => e.type === "custom" && e.customType === PI_ADDED_TO_TURN_CUSTOM_TYPE,
    );
    expect(markers).toHaveLength(1);
    expect((markers[0]!.data as { targetEntryId?: string }).targetEntryId).toBe(
      addedEntryId,
    );
    expect(turn1EntryId).not.toBe(addedEntryId);

    // Rewinding to turn 1 skips the added message and preserves all of turn 0,
    // even when `session.rewindToTurn` is defined alongside `navigateTree`.
    await session.rewindToTurn!(1);
    expect(live.sessionRewindCalls).toEqual([]);
    expect(live.navigateCalls).toEqual([{ targetId: turn1EntryId, summarize: false }]);

    // Simulate closing and reopening from serialized JSONL (zero shared memory / object identity).
    const serialized = JSON.parse(JSON.stringify(live.entries)) as PiShakeEntry[];
    await session.dispose();
    const reopened = makePersistentSession(serialized);
    const rt2 = createPiRuntime({
      agentDir: dir,
      sessionFactory: async () => ({ session: reopened.session }),
    });
    const resumed = await rt2.createSession({ cwd: dir });
    await resumed.rewindToTurn!(1);
    expect(reopened.navigateCalls).toEqual([{ targetId: turn1EntryId, summarize: false }]);
    await resumed.dispose();

    // Context shake counts real turns (turn 0 + turn 1) rather than treating the addition as a separate turn.
    const shakeEntries = [
      { id: "u0", type: "message", message: { role: "user", content: "u0" } },
      { id: "t0", type: "message", message: { role: "toolResult", toolName: "bash", content: "x".repeat(5000) } },
      { id: "a0", type: "message", message: { role: "user", content: "added" } },
      {
        id: "m0",
        type: "custom",
        customType: PI_ADDED_TO_TURN_CUSTOM_TYPE,
        data: { messageId: "add-1", targetEntryId: "a0" },
      },
      { id: "u1", type: "message", message: { role: "user", content: "u1" } },
    ];
    const shakeRes = await shakePiSession(
      { getBranch: () => shakeEntries },
      undefined,
      { keepRecentTurns: 2, minResultChars: 100, preview: true },
    );
    // Only 2 real turns exist, so keepRecentTurns=2 protects t0 completely.
    expect(shakeRes.shakenCount).toBe(0);
  });
});
