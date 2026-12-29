import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent } from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPiRuntime,
  type PiPromptImage,
  type PiSessionLike,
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
});
