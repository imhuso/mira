import { describe, expect, it } from "vitest";
import type { CoreWsClient } from "../src/lib/core-client.ts";
import { fetchSessionHistoryIfMissing } from "../src/store/session/hydration.ts";
import type { ChatMessage, SessionStoreState } from "../src/store/session/types.ts";

const SID = "s-race";

function makeStore(initial: Partial<SessionStoreState>) {
  let state = {
    connectionState: "connected",
    sessions: [],
    messagesBySession: {},
    historyCursorBySession: {},
    approvalsBySession: {},
    usageBySession: {},
    loadingHistoryBySession: {},
    ...initial,
  } as unknown as SessionStoreState;
  const get = () => state;
  const set = (
    p: Partial<SessionStoreState> | ((s: SessionStoreState) => Partial<SessionStoreState>),
  ) => {
    state = { ...state, ...(typeof p === "function" ? p(state) : p) };
  };
  return { get, set };
}

function userMsg(text: string, timestamp: number): ChatMessage {
  return {
    id: `live-${timestamp}`,
    role: "user",
    text,
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    timestamp,
  };
}

describe("fetchSessionHistoryIfMissing race with live messages", () => {
  it("keeps fetched history and appends a user prompt that arrived mid-flight", async () => {
    const store = makeStore({});
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => {
      resolve = r;
    });
    const client = { query: () => promise } as unknown as CoreWsClient;

    const run = fetchSessionHistoryIfMissing(client, SID, store.set, store.get);
    // Live prompt lands while history is in flight.
    store.set((s) => ({
      messagesBySession: { ...s.messagesBySession, [SID]: [userMsg("new", 3000)] },
    }));
    resolve({
      sessionId: SID,
      hasMore: false,
      events: [
        { seq: 1, type: "session.user_prompt", timestamp: 1000, payload: { text: "old" } },
      ],
    });
    await run;

    const msgs = store.get().messagesBySession[SID]!;
    expect(msgs.map((m) => m.text)).toEqual(["old", "new"]);
    expect(SID in store.get().historyCursorBySession).toBe(true);
  });

  it("drops live messages already covered by the fetched history", async () => {
    const store = makeStore({});
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => {
      resolve = r;
    });
    const client = { query: () => promise } as unknown as CoreWsClient;

    const run = fetchSessionHistoryIfMissing(client, SID, store.set, store.get);
    store.set((s) => ({
      messagesBySession: { ...s.messagesBySession, [SID]: [userMsg("old", 1000)] },
    }));
    resolve({
      sessionId: SID,
      events: [
        { seq: 1, type: "session.user_prompt", timestamp: 1000, payload: { text: "old" } },
      ],
    });
    await run;

    expect(store.get().messagesBySession[SID]!.map((m) => m.text)).toEqual(["old"]);
  });
});
