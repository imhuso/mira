import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { humanizeError } from "../src/lib/humanize-error.ts";
import { getCoreClient, resetSessionStore, useSessionStore } from "../src/store/session-store.ts";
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

  it("humanizes addToTurn capability errors in English and Chinese and excludes addedToTurn from rollback turn counting", async () => {
    await i18n.changeLanguage("en");
    const enUnsupported = humanizeError({
      code: "CAPABILITY_UNSUPPORTED",
      data: { capability: "addToTurn" },
      message: "raw message",
    });
    expect(enUnsupported.category).toBe("addToTurnUnsupported");
    expect(enUnsupported.title).not.toBe("raw message");
    expect(enUnsupported.title).toMatch(/cannot add messages/i);

    const enAtt = humanizeError({
      code: -32004,
      data: { code: "CAPABILITY_UNSUPPORTED", capability: "addToTurnAttachments" },
      message: "raw att",
    });
    expect(enAtt.category).toBe("addToTurnAttachmentsUnsupported");
    expect(enAtt.title).toMatch(/attachments/i);

    await i18n.changeLanguage("zh-CN");
    const zhUnsupported = humanizeError({
      data: { code: "CAPABILITY_UNSUPPORTED", capability: "addToTurn" },
      message: "raw zh",
    });
    expect(zhUnsupported.category).toBe("addToTurnUnsupported");
    expect(zhUnsupported.title).toContain("补充消息");
    const zhAtt = humanizeError({
      data: { code: "CAPABILITY_UNSUPPORTED", capability: "addToTurnAttachments" },
      message: "raw zh att",
    });
    expect(zhAtt.category).toBe("addToTurnAttachmentsUnsupported");
    expect(zhAtt.title).toContain("附件");
    await i18n.changeLanguage("en");

    // Verify rollbackToMessage ignores addedToTurn messages when computing turnIndex / droppedTurns.
    const sid = "sess-rb-add";
    const dispatchSpy = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue({
        turnIndex: 1,
        promptText: "second",
        filesRestored: false,
        droppedTurns: 1,
      } as never);
    useSessionStore.setState({
      activeSessionId: sid,
      sessions: [
        {
          id: sid,
          runtimeId: "pi",
          cwd: "/tmp/repo",
          status: "idle",
          createdAt: 1,
        },
      ],
      messagesBySession: {
        [sid]: [
          { id: "u0", role: "user", text: "first", thinking: "", toolCalls: [], changedFiles: [], status: "done", timestamp: 1 },
          { id: "u-add", role: "user", addedToTurn: true, messageId: "m1", text: "mid", thinking: "", toolCalls: [], changedFiles: [], status: "done", timestamp: 2 },
          { id: "u1", role: "user", text: "second", thinking: "", toolCalls: [], changedFiles: [], status: "done", timestamp: 3 },
        ],
      },
    });
    await useSessionStore.getState().rollbackToMessage(sid, "u1", { restoreFiles: false });
    expect(dispatchSpy).toHaveBeenCalledWith({
      name: "session.rollback",
      payload: { sessionId: sid, turnIndex: 1, restoreFiles: false },
    });
    dispatchSpy.mockRestore();
  });
});
