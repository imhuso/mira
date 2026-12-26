import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { UiEvent } from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreRpcRouter, MiraConfigStore, ModelService } from "../src/index.ts";

describe("CoreRpcRouter subscribeEvents per-session delta coalescing", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createTestRouter() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-coalesce-"));
    tempDirs.push(dir);
    const kernel = createKernel();
    const configStore = new MiraConfigStore(path.join(dir, "config.yml"));
    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    return { kernel, router };
  }

  it("does not flush active session text deltas when unrelated global or other-session topics fire", () => {
    vi.useFakeTimers();
    const { kernel, router } = createTestRouter();
    const received: UiEvent[] = [];
    const unsub = router.subscribeEvents(
      (ev) => received.push(ev),
      undefined,
      { coalesceDeltaMs: 12 },
    );

    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: { type: "text.delta", text: "Hello " },
    });
    // Unrelated topics & another session's non-delta event must not flush sess-a early.
    kernel.events.emit("attention.updated", { count: 1 });
    kernel.events.emit("status.updated", { sessionId: "sess-a" });
    kernel.events.emit("session.event", {
      sessionId: "sess-b",
      event: { type: "turn.end" },
    });
    kernel.events.emit("session.updated", { id: "sess-a", status: "running" });
    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: { type: "text.delta", text: "world!" },
    });

    const earlySessADeltas = received.filter(
      (e) =>
        e.topic === "session.event" &&
        (e.payload as { sessionId?: string })?.sessionId === "sess-a",
    );
    expect(earlySessADeltas).toHaveLength(0);

    vi.advanceTimersByTime(15);

    const flushedSessADeltas = received.filter(
      (e) =>
        e.topic === "session.event" &&
        (e.payload as { sessionId?: string })?.sessionId === "sess-a",
    );
    expect(flushedSessADeltas).toHaveLength(1);
    expect(flushedSessADeltas[0]?.payload).toEqual({
      sessionId: "sess-a",
      event: { type: "text.delta", text: "Hello world!" },
    });

    unsub();
  });

  it("coalesces consecutive tool.update chunks per toolCallId and flushes causally before tool.end / idle session.updated", () => {
    vi.useFakeTimers();
    const { kernel, router } = createTestRouter();
    const received: UiEvent[] = [];
    const unsub = router.subscribeEvents(
      (ev) => received.push(ev),
      undefined,
      { coalesceDeltaMs: 12 },
    );

    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: {
        type: "tool.update",
        toolCallId: "tc-1",
        delta: "line 1\n",
        output: "line 1\n",
      },
    });
    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: {
        type: "tool.update",
        toolCallId: "tc-1",
        delta: "line 2\n",
        output: "line 1\nline 2\n",
      },
    });
    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: {
        type: "tool.end",
        toolCallId: "tc-1",
        output: "line 1\nline 2\n",
      },
    });

    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: { type: "text.delta", text: "Done." },
    });
    kernel.events.emit("session.updated", { id: "sess-a", status: "idle" });

    expect(received.map((e) => e.topic)).toEqual([
      "session.event",
      "session.event",
      "session.event",
      "session.updated",
    ]);
    expect(received[0]?.payload).toEqual({
      sessionId: "sess-a",
      event: {
        type: "tool.update",
        toolCallId: "tc-1",
        delta: "line 1\nline 2\n",
        output: "line 1\nline 2\n",
      },
    });
    expect(
      (received[1]?.payload as { event?: { type?: string } } | undefined)?.event
        ?.type,
    ).toBe("tool.end");
    expect(received[2]?.payload).toEqual({
      sessionId: "sess-a",
      event: { type: "text.delta", text: "Done." },
    });

    unsub();
  });

  it("coalesces real runtime tool.update events keyed by `id` and merges stream progress chunks", () => {
    vi.useFakeTimers();
    const { kernel, router } = createTestRouter();
    const received: UiEvent[] = [];
    const unsub = router.subscribeEvents(
      (ev) => received.push(ev),
      undefined,
      { coalesceDeltaMs: 24 },
    );

    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: {
        type: "tool.update",
        id: "call_1",
        output: "part 1",
        progress: { kind: "stream", stream: "stdout", chunk: "a\n" },
      },
    });
    kernel.events.emit("session.event", {
      sessionId: "sess-a",
      event: {
        type: "tool.update",
        id: "call_1",
        output: "part 1 + part 2",
        progress: { kind: "stream", stream: "stdout", chunk: "b\n" },
      },
    });

    expect(received).toHaveLength(0);
    vi.advanceTimersByTime(30);

    expect(received).toHaveLength(1);
    expect(received[0]?.payload).toEqual({
      sessionId: "sess-a",
      event: {
        type: "tool.update",
        id: "call_1",
        output: "part 1 + part 2",
        progress: { kind: "stream", stream: "stdout", chunk: "a\nb\n" },
      },
    });
    unsub();
  });
});
