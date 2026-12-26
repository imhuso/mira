import { beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { CoreWsClient } from "../src/lib/core-client.ts";
import { extractBashProgress } from "../src/lib/tool-display.ts";
import {
  buildAgentIndexes,
  upsertAgentInState,
  type AgentRecordView,
  type TeamAlertView,
} from "../src/store/agent-hub-store.ts";
import {
  resetSessionStore,
  useSessionStore,
} from "../src/store/session-store.ts";
import { useStatusStore } from "../src/store/status-store.ts";

class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = FakeWebSocket.OPEN;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

describe("Wave 3 desktop & WS 100x optimizations", () => {
  beforeEach(() => {
    resetSessionStore();
  });

  it("CoreWsClient routes topic subscriptions in O(1) and syncs deduplicated events.setFocus across reconnects", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CoreWsClient({
      autoReconnect: false,
      heartbeatIntervalMs: 60_000,
      webSocketFactory: () => {
        const sock = new FakeWebSocket();
        sockets.push(sock);
        queueMicrotask(() => sock.onopen?.());
        return sock as unknown as WebSocket;
      },
    });

    client.setFocusedSessions(["s-2", "s-1", "s-2"]);
    await client.connect("ws://127.0.0.1:4318/ws", "tok");
    expect(sockets).toHaveLength(1);

    const focusFrames = sockets[0]!.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.method === "events.setFocus");
    expect(focusFrames).toHaveLength(1);
    expect(focusFrames[0]!.params).toEqual({ sessionIds: ["s-1", "s-2"] });

    // Identical set (even in different order) does not send duplicate RPC
    client.setFocusedSessions(["s-1", "s-2"]);
    expect(
      sockets[0]!.sent
        .map((s) => JSON.parse(s))
        .filter((m) => m.method === "events.setFocus"),
    ).toHaveLength(1);

    // O(1) topic bucket dispatches only matching topic listeners + wildcard
    const agentHandler = vi.fn();
    const otherHandler = vi.fn();
    const wildcardHandler = vi.fn();
    const unsubAgent = client.subscribe("agent.updated", agentHandler);
    client.subscribe("team.updated", otherHandler);
    client.subscribe("*", wildcardHandler);

    sockets[0]!.onmessage?.({
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { topic: "agent.updated", seq: 1, timestamp: 1, payload: { id: "a-1" } },
      }),
    });

    expect(agentHandler).toHaveBeenCalledTimes(1);
    expect(otherHandler).not.toHaveBeenCalled();
    expect(wildcardHandler).toHaveBeenCalledTimes(1);

    unsubAgent();
    sockets[0]!.onmessage?.({
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { topic: "agent.updated", seq: 2, timestamp: 2, payload: { id: "a-1" } },
      }),
    });
    expect(agentHandler).toHaveBeenCalledTimes(1);
    client.disconnect();
  });

  it("isolates per-session pending delta flushes so background structural events do not shatter active rAF batching", () => {
    const callbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    try {
      const store = useSessionStore.getState();
      store.handleUiEvent({
        topic: "session.updated",
        timestamp: 1,
        payload: { id: "s-active", runtimeId: "pi", cwd: "/repo", status: "running", createdAt: 1 },
      });
      store.handleUiEvent({
        topic: "session.updated",
        timestamp: 1,
        payload: { id: "s-bg", runtimeId: "pi", cwd: "/repo", status: "running", createdAt: 1 },
      });
      useSessionStore.setState({ activeSessionId: "s-active" });

      // Active session buffers text.delta waiting for next 32ms rAF
      store.handleUiEvent({
        topic: "session.event",
        timestamp: 2,
        payload: { sessionId: "s-active", event: { type: "text.delta", text: "Hello " } },
      });
      expect(useSessionStore.getState().messagesBySession["s-active"]).toBeUndefined();

      // Background session receives tool.start — must NOT flush s-active's pending delta!
      store.handleUiEvent({
        topic: "session.event",
        timestamp: 3,
        payload: {
          sessionId: "s-bg",
          event: { type: "tool.start", id: "t-bg", name: "bash", input: {} },
        },
      });
      expect(useSessionStore.getState().messagesBySession["s-active"]).toBeUndefined();

      // Second delta on s-active still coalesces into the same rAF frame
      store.handleUiEvent({
        topic: "session.event",
        timestamp: 4,
        payload: { sessionId: "s-active", event: { type: "text.delta", text: "world!" } },
      });
      for (const cb of callbacks) cb(16);
      expect(
        useSessionStore.getState().messagesBySession["s-active"]?.[0]?.text,
      ).toBe("Hello world!");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it("handles unfocused background control events without creating stub messages and purges all caches on disposed", () => {
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: { id: "s-1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1 },
    });
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: { id: "s-2", runtimeId: "pi", cwd: "/repo", status: "running", createdAt: 1, title: "BG" },
    });
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: "s-2-child",
        parentSessionId: "s-2",
        runtimeId: "pi",
        cwd: "/repo",
        status: "running",
        createdAt: 1,
      },
    });
    useSessionStore.setState({ activeSessionId: "s-1" });

    // Out-of-focus approval.request & turn.end update approvalsBySession["s-2"] without polluting messagesBySession["s-2"]
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 2,
      payload: {
        sessionId: "s-2",
        event: {
          type: "approval.request",
          id: "ap-1",
          action: "bash",
          detail: { command: "rm -rf build" },
        },
      },
    });
    expect(useSessionStore.getState().approvalsBySession["s-2"]).toHaveLength(1);
    expect(useSessionStore.getState().messagesBySession["s-2"]).toBeUndefined();

    // Populate caches for s-2 and s-2-child, then dispose s-2 and verify cascade cleanup
    useSessionStore.setState((s) => ({
      messagesBySession: {
        ...s.messagesBySession,
        "s-2": [
          {
            id: "m-1",
            role: "user",
            text: "hi",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1,
          },
        ],
        "s-2-child": [
          {
            id: "m-2",
            role: "assistant",
            text: "child",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1,
          },
        ],
      },
      historyCursorBySession: {
        "s-2": { hasMore: false, earliestSeq: 1 },
      },
    }));
    useStatusStore.getState().applySnapshot({
      sessionId: "s-2",
      enabled: true,
      preset: "default",
      hidden: ["session.time"],
      items: [],
      updatedAt: 10,
    });

    // Also verify status-store array reference reuse across snapshots
    const firstLeftOrder = useStatusStore.getState().leftOrder;
    useStatusStore.getState().applySnapshot({
      sessionId: "s-1",
      enabled: true,
      preset: "default",
      hidden: ["session.time"],
      items: [],
      updatedAt: 11,
    });
    expect(useStatusStore.getState().leftOrder).toBe(firstLeftOrder);

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 20,
      payload: { id: "s-2", runtimeId: "pi", cwd: "/repo", status: "disposed", createdAt: 1 },
    });

    const after = useSessionStore.getState();
    expect(after.messagesBySession["s-2"]).toBeUndefined();
    expect(after.messagesBySession["s-2-child"]).toBeUndefined();
    expect(after.hasMessagesBySession["s-2"]).toBeUndefined();
    expect(after.sessionTitles["s-2"]).toBeUndefined();
    expect(after.approvalsBySession["s-2"]).toBeUndefined();
    expect(after.historyCursorBySession["s-2"]).toBeUndefined();
    expect(useStatusStore.getState().snapshotsBySession["s-2"]).toBeUndefined();
    expect(useStatusStore.getState().snapshotsBySession["s-1"]).toBeDefined();
  });

  it("maintains pre-computed attentionCountByRootSession with stable reference across non-attention progress ticks", () => {
    const rootAgent: AgentRecordView = {
      id: "ag-1",
      name: "worker-1",
      role: "coder",
      status: "running",
      parentSessionId: "root-1",
      childSessionId: "child-1",
      assignment: "implement",
      requestCount: 1,
      tokens: 100,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 1,
      lastActivityAt: 1,
      depth: 1,
    };
    const nestedApprovalAgent: AgentRecordView = {
      id: "ag-2",
      name: "sub-worker",
      role: "reviewer",
      // Approval always belongs to the user even while parent teammate `rootAgent` is running.
      status: "waiting_approval",
      parentSessionId: "child-1",
      childSessionId: "grandchild-1",
      assignment: "verify",
      requestCount: 1,
      tokens: 50,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: 2,
      lastActivityAt: 2,
      depth: 2,
    };
    const alerts: TeamAlertView[] = [];
    const idx = buildAgentIndexes([rootAgent, nestedApprovalAgent], alerts);
    expect(idx.attentionCountByRootSession["root-1"]).toBe(1);

    // Pure progress tick on running agent preserves exact attentionCountByRootSession & attentionByAgentId references
    const state0 = {
      agents: [rootAgent, nestedApprovalAgent],
      alerts,
      ...idx,
    };
    const progressed: AgentRecordView = {
      ...rootAgent,
      requestCount: 5,
      tokens: 4200,
      lastActivityAt: 3,
    };
    const state1 = upsertAgentInState(state0, progressed);
    expect(state1.attentionCountByRootSession).toBe(
      state0.attentionCountByRootSession,
    );
    expect(state1.attentionByAgentId).toBe(state0.attentionByAgentId);
    expect(state1.agentByChildSession["child-1"]).toBe(progressed);
  });

  it("extractBashProgress scans large outputs without full split distortion", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line-${i + 1}`);
    lines[4999] = "";
    const bigText = lines.join("\n");
    const progress = extractBashProgress(bigText, 3);
    expect(progress).not.toBeNull();
    // extractToolOutput trims trailing empty line, leaving 4999 lines
    expect(progress!.lineCount).toBe(4999);
    expect(progress!.lastLine).toBe("line-4999");
    expect(progress!.lastLineNumber).toBe(4999);
    expect(progress!.tailLines).toEqual([
      { lineNumber: 4997, content: "line-4997" },
      { lineNumber: 4998, content: "line-4998" },
      { lineNumber: 4999, content: "line-4999" },
    ]);
  });
});
