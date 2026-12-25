import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreWsClient } from "../src/lib/core-client.ts";
import { createTurnActions } from "../src/store/session/turn-actions.ts";
import { useSessionStore } from "../src/store/session-store.ts";

const original = useSessionStore.getState();

function setup() {
  const calls: { name: string; payload: Record<string, unknown> }[] = [];
  const client = {
    dispatch: vi.fn(async (cmd: { name: string; payload: Record<string, unknown> }) => {
      calls.push(cmd);
    }),
  } as unknown as CoreWsClient;
  const actions = createTurnActions(client, useSessionStore.setState, useSessionStore.getState);
  const attachments = [{ type: "file", path: "/tmp/a.txt" }] as never;
  const base = { thinking: "", toolCalls: [], changedFiles: [], timestamp: 1 };
  useSessionStore.setState({
    ...actions,
    activeSessionId: "s1",
    submitting: false,
    sessions: [],
    messagesBySession: {
      s1: [
        { ...base, id: "u1", role: "user", text: "go", attachments, status: "done" },
        { ...base, id: "a1", role: "assistant", text: "", status: "streaming" },
      ],
    },
  });
  return { calls, actions, attachments };
}

describe("retryUnresponsiveTurn", () => {
  afterEach(() => useSessionStore.setState(original, true));

  it("aborts only the lead, rewinds and resends once without duplicating the message", async () => {
    const { calls, actions, attachments } = setup();
    await Promise.all([
      actions.retryUnresponsiveTurn("s1", "a1"),
      actions.retryUnresponsiveTurn("s1", "a1"),
    ]);
    expect(calls.map((c) => c.name)).toEqual([
      "session.abort",
      "session.rollback",
      "session.prompt",
    ]);
    expect(calls[0]!.payload).toEqual({ sessionId: "s1" });
    expect(calls[2]!.payload).toEqual({
      sessionId: "s1",
      text: "go",
      attachments,
      retryTurnIndex: 0,
    });
    const list = useSessionStore.getState().messagesBySession.s1!;
    expect(list.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(list[1]!.status).toBe("streaming");
  });
});
