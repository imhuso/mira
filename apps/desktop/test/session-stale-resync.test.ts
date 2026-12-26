import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreWsClient } from "../src/lib/core-client.ts";
import {
  fetchSessionHistoryIfMissing,
  hydrateFromCore,
} from "../src/store/session/hydration.ts";
import {
  markSessionHistoryStale,
  streamingMessageIdBySession,
} from "../src/store/session/stream-reducers.ts";
import type { ChatMessage, SessionStoreState } from "../src/store/session/types.ts";
import { resetSessionStore, useSessionStore } from "../src/store/session-store.ts";

function makePrompt(text: string, timestamp: number): ChatMessage {
  return {
    id: `u-${timestamp}`,
    role: "user",
    text,
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    timestamp,
  };
}

function makeAssistant(
  partial: Partial<ChatMessage> & { id: string; timestamp: number },
): ChatMessage {
  return {
    role: "assistant",
    text: "",
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    ...partial,
  };
}

function makeFakeStore(initial: Partial<SessionStoreState>) {
  let state = {
    connectionState: "connected",
    activeSessionId: null,
    sessions: [],
    sessionsById: {},
    sessionTitles: {},
    messagesBySession: {},
    historyCursorBySession: {},
    staleHistoryBySession: {},
    approvalsBySession: {},
    usageBySession: {},
    loadingHistoryBySession: {},
    refreshRuntimes: async () => {},
    refreshModels: async () => {},
    ...initial,
  } as unknown as SessionStoreState;
  const get = () => state;
  const set = (
    p:
      | Partial<SessionStoreState>
      | ((s: SessionStoreState) => Partial<SessionStoreState>),
  ) => {
    state = { ...state, ...(typeof p === "function" ? p(state) : p) };
  };
  return { get, set };
}

describe("stale session history tracking & silent resync", () => {
  beforeEach(() => {
    resetSessionStore();
  });

  it("marks running session stale when switching away and prevents unfocused turn.end from corrupting cached bubbles", () => {
    const store = useSessionStore.getState();

    // Register two sessions and focus s-a
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 100,
      payload: {
        id: "s-a",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "running",
        createdAt: 100,
      },
    });
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 101,
      payload: {
        id: "s-b",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "idle",
        createdAt: 101,
      },
    });
    store.selectSession("s-a");

    // Partial streaming progress lands while s-a is focused
    store.handleUiEvent({
      topic: "session.user_prompt",
      timestamp: 200,
      payload: { sessionId: "s-a", text: "继续" },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 210,
      payload: {
        sessionId: "s-a",
        event: {
          type: "tool.start",
          id: "t-1",
          name: "bash",
          input: { command: "echo hi" },
        },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 220,
      payload: {
        sessionId: "s-a",
        event: { type: "tool.end", id: "t-1", output: "hi" },
      },
    });

    // User switches away to s-b while s-a is still running
    store.selectSession("s-b");
    const afterLeave = useSessionStore.getState();
    expect(afterLeave.staleHistoryBySession["s-a"]).toBeDefined();
    const staleVersionOnLeave = afterLeave.staleHistoryBySession["s-a"]!;
    const cachedAssistantBeforeEnd = afterLeave.messagesBySession["s-a"]?.find(
      (m) => m.role === "assistant",
    );
    expect(cachedAssistantBeforeEnd?.status).toBe("streaming");

    // While unfocused, WS suppresses text.delta & inbox turn, forwarding only turn.end + session.updated
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 900,
      payload: {
        sessionId: "s-a",
        event: { type: "turn.end", reason: "done" },
      },
    });
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 901,
      payload: {
        id: "s-a",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "idle",
        createdAt: 100,
        lastActiveAt: 901,
        outcome: {
          state: "done",
          summary: "#3031 未开工，已释放认领锁",
          source: "reported",
          updatedAt: 900,
        },
      },
    });

    const afterBgFinish = useSessionStore.getState();
    // Stale version bumped and cached partial assistant bubble was NOT overwritten with bogus cross-turn endedAt
    expect(afterBgFinish.staleHistoryBySession["s-a"]).toBeGreaterThan(
      staleVersionOnLeave,
    );
    const cachedAssistantAfterEnd = afterBgFinish.messagesBySession["s-a"]?.find(
      (m) => m.role === "assistant",
    );
    expect(cachedAssistantAfterEnd?.turnMetrics?.endedAt).toBeUndefined();
    expect(streamingMessageIdBySession.has("s-a")).toBe(false);
  });

  it("marks an idle unfocused cached session stale when background activity updates it", () => {
    const store = useSessionStore.getState();

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 100,
      payload: {
        id: "s-idle",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "idle",
        createdAt: 100,
        lastActiveAt: 100,
      },
    });
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 101,
      payload: {
        id: "s-other",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "idle",
        createdAt: 101,
        lastActiveAt: 101,
      },
    });
    store.selectSession("s-idle");
    useSessionStore.setState((s) => ({
      messagesBySession: {
        ...s.messagesBySession,
        "s-idle": [makePrompt("hi", 100), makeAssistant({ id: "a-1", text: "ok", timestamp: 110 })],
      },
    }));

    // Leaving an idle session does not mark it stale yet
    store.selectSession("s-other");
    expect(useSessionStore.getState().staleHistoryBySession["s-idle"]).toBeUndefined();

    // Background inbox/CLI wakes s-idle while unfocused
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 500,
      payload: {
        id: "s-idle",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "running",
        createdAt: 100,
        lastActiveAt: 500,
      },
    });
    expect(useSessionStore.getState().staleHistoryBySession["s-idle"]).toBeDefined();
  });

  it("silently replaces stale cached history without skeleton flash and clears stale flag", async () => {
    const SID = "s-stale";
    const staleMap = markSessionHistoryStale({}, SID);
    const store = makeFakeStore({
      sessions: [
        {
          id: SID,
          runtimeId: "pi",
          cwd: "/tmp/repo",
          status: "idle",
          createdAt: 100,
        },
      ],
      messagesBySession: {
        [SID]: [
          makePrompt("继续", 100),
          makeAssistant({ id: "old-a", text: "", timestamp: 110 }),
        ],
      },
      historyCursorBySession: {
        [SID]: { hasMore: false, earliestSeq: 1 },
      },
      staleHistoryBySession: staleMap,
    });

    const querySpy = vi.fn(async () => ({
      sessionId: SID,
      hasMore: false,
      events: [
        { seq: 1, type: "session.user_prompt", timestamp: 100, payload: { text: "继续" } },
        {
          seq: 2,
          type: "session.event",
          timestamp: 150,
          payload: { sessionId: SID, event: { type: "text.delta", text: "完整中文总结" } },
        },
        {
          seq: 3,
          type: "session.event",
          timestamp: 160,
          payload: { sessionId: SID, event: { type: "turn.end", reason: "done" } },
        },
        {
          seq: 4,
          type: "session.user_prompt",
          timestamp: 200,
          payload: { text: "## Background Delivery", source: "inbox" },
        },
        {
          seq: 5,
          type: "session.event",
          timestamp: 250,
          payload: { sessionId: SID, event: { type: "text.delta", text: "已释放认领锁" } },
        },
        {
          seq: 6,
          type: "session.event",
          timestamp: 260,
          payload: { sessionId: SID, event: { type: "turn.end", reason: "done" } },
        },
      ],
    }));

    const loadingStates: boolean[] = [];
    const wrappedSet: typeof store.set = (p) => {
      store.set(p);
      loadingStates.push(Boolean(store.get().loadingHistoryBySession[SID]));
    };

    const client = { query: querySpy } as unknown as CoreWsClient;
    await fetchSessionHistoryIfMissing(client, SID, wrappedSet, store.get);

    expect(querySpy).toHaveBeenCalledTimes(1);
    // Silent replace: never flashed loadingHistoryBySession skeleton
    expect(loadingStates.every((v) => v === false)).toBe(true);
    const msgs = store.get().messagesBySession[SID]!;
    expect(msgs.map((m) => `${m.role}:${m.text}`)).toEqual([
      "user:继续",
      "assistant:完整中文总结",
      "user:## Background Delivery",
      "assistant:已释放认领锁",
    ]);
    expect(store.get().staleHistoryBySession[SID]).toBeUndefined();
  });

  it("preserves a newer stale version bumped while a resync fetch is still in flight", async () => {
    const SID = "s-race-stale";
    const store = makeFakeStore({
      sessions: [
        {
          id: SID,
          runtimeId: "pi",
          cwd: "/tmp/repo",
          status: "running",
          createdAt: 100,
        },
      ],
      messagesBySession: {
        [SID]: [makePrompt("hi", 100), makeAssistant({ id: "old", timestamp: 110 })],
      },
      historyCursorBySession: { [SID]: { hasMore: false, earliestSeq: 1 } },
      staleHistoryBySession: markSessionHistoryStale({}, SID),
    });

    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => {
      resolve = r;
    });
    const client = { query: () => promise } as unknown as CoreWsClient;

    const run = fetchSessionHistoryIfMissing(client, SID, store.set, store.get);
    // While fetch is in flight, session becomes stale again (e.g. user left again)
    const newerStale = markSessionHistoryStale(store.get().staleHistoryBySession, SID);
    store.set({ staleHistoryBySession: newerStale });

    resolve({
      sessionId: SID,
      events: [
        { seq: 1, type: "session.user_prompt", timestamp: 100, payload: { text: "hi" } },
        {
          seq: 2,
          type: "session.event",
          timestamp: 120,
          payload: { sessionId: SID, event: { type: "text.delta", text: "partial" } },
        },
      ],
    });
    await run;

    // Must NOT wipe the newer stale mark
    expect(store.get().staleHistoryBySession[SID]).toBe(newerStale[SID]);
    // Running session reconstructed as streaming updates streamingMessageIdBySession
    const lastMsg = store.get().messagesBySession[SID]?.at(-1);
    expect(lastMsg?.status).toBe("streaming");
    expect(streamingMessageIdBySession.get(SID)).toBe(lastMsg?.id);
  });

  it("marks all cached sessions stale on reconnect and immediately resyncs the active session", async () => {
    const queriedHistoryIds: string[] = [];
    const store = makeFakeStore({
      activeSessionId: "s-active",
      messagesBySession: {
        "s-active": [makePrompt("go", 100), makeAssistant({ id: "a-old", text: "", timestamp: 110 })],
        "s-bg": [makePrompt("bg", 100), makeAssistant({ id: "b-old", text: "old", timestamp: 110 })],
      },
      historyCursorBySession: {
        "s-active": { hasMore: false, earliestSeq: 1 },
        "s-bg": { hasMore: false, earliestSeq: 1 },
      },
    });

    const client = {
      refreshCommands: async () => [],
      query: async (req: { name: string; params?: { sessionId?: string } }) => {
        if (req.name === "core.info") {
          return { apiVersion: "1.0.0", runtimeId: "pi", capabilities: null, plugins: [] };
        }
        if (req.name === "session.list") {
          return [
            { id: "s-active", runtimeId: "pi", cwd: "/tmp/repo", status: "idle", createdAt: 100 },
            { id: "s-bg", runtimeId: "pi", cwd: "/tmp/repo", status: "idle", createdAt: 101 },
          ];
        }
        if (req.name === "session.history" && req.params?.sessionId) {
          queriedHistoryIds.push(req.params.sessionId);
          return {
            sessionId: req.params.sessionId,
            events: [
              { seq: 1, type: "session.user_prompt", timestamp: 100, payload: { text: "go" } },
              {
                seq: 2,
                type: "session.event",
                timestamp: 200,
                payload: {
                  sessionId: req.params.sessionId,
                  event: { type: "text.delta", text: "重连后同步的完整结果" },
                },
              },
              {
                seq: 3,
                type: "session.event",
                timestamp: 210,
                payload: {
                  sessionId: req.params.sessionId,
                  event: { type: "turn.end", reason: "done" },
                },
              },
            ],
          };
        }
        return [];
      },
    } as unknown as CoreWsClient;

    await hydrateFromCore(client, store.set, store.get, undefined, {
      isReconnect: true,
    });
    // Flush microtask for background fetchSessionHistoryIfMissing triggered by hydrateFromCore
    await new Promise((r) => setTimeout(r, 10));

    expect(queriedHistoryIds).toEqual(["s-active"]);
    expect(store.get().messagesBySession["s-active"]?.at(-1)?.text).toBe(
      "重连后同步的完整结果",
    );
    expect(store.get().staleHistoryBySession["s-active"]).toBeUndefined();
    expect(store.get().staleHistoryBySession["s-bg"]).toBeDefined();
  });
});
