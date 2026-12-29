import { beforeEach, describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { resetSessionStore, useSessionStore } from "../src/store/session-store.ts";
import {
  reconstructFromHistoryEvents,
  resetMsgCounter,
  type PersistedHistoryEvent,
} from "../src/store/session/stream-reducers.ts";

describe("addedToTurn live events and restart replay", () => {
  beforeEach(() => {
    resetMsgCounter();
    resetSessionStore();
  });

  it("renders the added message once in identical order live and after replay without shifting turn indices", () => {
    const sid = "sess-add-1";
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: sid,
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "running",
        createdAt: 1,
      },
    });
    useSessionStore.setState({ activeSessionId: sid });

    const events: Array<{ topic: string; timestamp: number; payload: unknown }> = [
      {
        topic: "session.user_prompt",
        timestamp: 10,
        payload: {
          sessionId: sid,
          text: "first task",
          checkpoint: { turnIndex: 0, canRestoreFiles: false },
        },
      },
      {
        topic: "session.event",
        timestamp: 11,
        payload: {
          sessionId: sid,
          event: { type: "tool.start", id: "t1", name: "read", input: { path: "a.ts" } },
        },
      },
      {
        topic: "session.event",
        timestamp: 12,
        payload: {
          sessionId: sid,
          event: { type: "tool.end", id: "t1", output: "contents" },
        },
      },
      {
        topic: "session.user_prompt",
        timestamp: 13,
        payload: {
          sessionId: sid,
          text: "extra detail",
          addedToTurn: true,
          messageId: "add-1",
        },
      },
      // Duplicate delivery of the same messageId must be ignored.
      {
        topic: "session.user_prompt",
        timestamp: 14,
        payload: {
          sessionId: sid,
          text: "extra detail",
          addedToTurn: true,
          messageId: "add-1",
        },
      },
      {
        topic: "session.event",
        timestamp: 15,
        payload: {
          sessionId: sid,
          event: { type: "text.delta", text: "used extra detail" },
        },
      },
      {
        topic: "session.event",
        timestamp: 16,
        payload: {
          sessionId: sid,
          event: { type: "turn.end", reason: "done" },
        },
      },
      {
        topic: "session.user_prompt",
        timestamp: 20,
        payload: {
          sessionId: sid,
          text: "second turn",
          checkpoint: { turnIndex: 1, canRestoreFiles: false },
        },
      },
    ];

    for (const ev of events) {
      useSessionStore.getState().handleUiEvent(ev);
    }

    const liveMsgs = useSessionStore.getState().messagesBySession[sid] ?? [];
    const liveSummary = liveMsgs.map((m) => ({
      role: m.role,
      text: m.text,
      addedToTurn: Boolean(m.addedToTurn),
      turnIndex: m.checkpoint?.turnIndex,
      tools: m.toolCalls.map((tc) => `${tc.id}:${tc.status}`),
    }));

    const persisted: PersistedHistoryEvent[] = events.map((ev, idx) => ({
      seq: idx + 1,
      type: ev.topic,
      timestamp: ev.timestamp,
      payload: ev.payload,
    }));
    const replayed = reconstructFromHistoryEvents(sid, persisted);
    const replaySummary = replayed.messages.map((m) => ({
      role: m.role,
      text: m.text,
      addedToTurn: Boolean(m.addedToTurn),
      turnIndex: m.checkpoint?.turnIndex,
      tools: m.toolCalls.map((tc) => `${tc.id}:${tc.status}`),
    }));

    const expected = [
      { role: "user", text: "first task", addedToTurn: false, turnIndex: 0, tools: [] },
      { role: "assistant", text: "", addedToTurn: false, turnIndex: undefined, tools: ["t1:done"] },
      { role: "user", text: "extra detail", addedToTurn: true, turnIndex: undefined, tools: [] },
      { role: "assistant", text: "used extra detail", addedToTurn: false, turnIndex: undefined, tools: [] },
      { role: "user", text: "second turn", addedToTurn: false, turnIndex: 1, tools: [] },
    ];
    expect(liveSummary.slice(0, 5)).toEqual(expected);
    expect(replaySummary).toEqual(expected);
  });
});
