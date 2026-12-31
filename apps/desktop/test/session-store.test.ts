import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { MessageBody } from "../src/components/MessageStream.tsx";
import {
  getCoreClient,
  isVisibleThreadSession,
  resetSessionStore,
  useSessionStore,
} from "../src/store/session-store.ts";
import {
  DEFAULT_KEYBINDINGS,
  formatKeybindingDisplay,
} from "../src/lib/keybindings.ts";
import { useToastStore } from "../src/store/toast-store.ts";
import {
  startNewSession,
  startThreadInProject,
} from "../src/lib/project-actions.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { isStaleApprovalError } from "../src/store/session/turn-actions.ts";
import { applyResolvedModel } from "../src/store/session/stream-reducers.ts";
import type { ChatMessage } from "../src/store/session/types.ts";

describe("@mira/desktop session store", () => {
  beforeEach(() => {
    resetSessionStore();
  });

  it("accumulates streaming text, thinking, tool calls, file changes, usage, and turn.end", () => {
    const store = useSessionStore.getState();

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: "s-1",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "running",
        createdAt: 1,
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 2,
      payload: {
        sessionId: "s-1",
        event: { type: "thinking.delta", text: "analyzing..." },
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 3,
      payload: {
        sessionId: "s-1",
        event: {
          type: "tool.start",
          id: "t-1",
          name: "edit",
          input: { path: "src/index.ts" },
        },
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 4,
      payload: {
        sessionId: "s-1",
        event: { type: "tool.end", id: "t-1", output: { ok: true } },
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 5,
      payload: {
        sessionId: "s-1",
        event: { type: "file.changed", path: "src/index.ts" },
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 6,
      payload: {
        sessionId: "s-1",
        event: { type: "text.delta", text: "All done." },
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 7,
      payload: {
        sessionId: "s-1",
        event: {
          type: "usage",
          tokens: { inputTokens: 100, outputTokens: 25 },
          cost: 0.002,
        },
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 8,
      payload: {
        sessionId: "s-1",
        event: { type: "turn.end", reason: "done" },
      },
    });

    const state = useSessionStore.getState();
    const msgs = state.messagesBySession["s-1"] ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.thinking).toBe("analyzing...");
    expect(msgs[0]?.text).toBe("All done.");
    expect(msgs[0]?.toolCalls).toHaveLength(1);
    expect(msgs[0]?.toolCalls[0]?.status).toBe("done");
    expect(msgs[0]?.changedFiles).toEqual(["src/index.ts"]);
    expect(msgs[0]?.status).toBe("done");
    expect(state.usage.inputTokens).toBe(100);
    expect(state.usage.outputTokens).toBe(25);
    expect(state.usage.cost).toBeCloseTo(0.002);
  });

  it("batches multiple text.delta events into a single store update per animation frame", () => {
    const callbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;

    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    try {
      const listener = vi.fn();
      const unsub = useSessionStore.subscribe(listener);
      const store = useSessionStore.getState();

      for (const chunk of ["He", "ll", "o ", "wo", "rld"]) {
        store.handleUiEvent({
          topic: "session.event",
          timestamp: Date.now(),
          payload: {
            sessionId: "s-raf",
            event: { type: "text.delta", text: chunk },
          },
        });
      }

      // No store update before rAF fires
      expect(listener).toHaveBeenCalledTimes(0);
      expect(callbacks).toHaveLength(1);

      // Flush animation frame -> single batched store update
      callbacks[0]!(16);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useSessionStore.getState().messagesBySession["s-raf"]?.[0]?.text).toBe(
        "Hello world",
      );

      unsub();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it("handles kernel:plugin.state events and clears activeSessionId when disposed", () => {
    const store = useSessionStore.getState();

    store.handleUiEvent({
      topic: "kernel:plugin.state",
      timestamp: 1,
      payload: { id: "team", from: "pending", to: "active" },
    });
    expect(useSessionStore.getState().plugins).toEqual([
      { id: "team", state: "active" },
    ]);

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 2,
      payload: {
        id: "s-disp",
        runtimeId: "pi",
        cwd: "/tmp",
        status: "idle",
        createdAt: 2,
      },
    });
    store.selectSession("s-disp");
    expect(useSessionStore.getState().activeSessionId).toBe("s-disp");

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 3,
      payload: {
        id: "s-disp",
        runtimeId: "pi",
        cwd: "/tmp",
        status: "disposed",
        createdAt: 2,
      },
    });
    expect(useSessionStore.getState().activeSessionId).toBeNull();
    expect(useSessionStore.getState().sessions).toEqual([]);
  });

  it("sendPrompt without an active thread only creates one inside the given project", async () => {
    const original = useSessionStore.getState().createSession;
    const createSession = vi.fn(async () => null);
    useSessionStore.setState({ createSession });
    try {
      await useSessionStore.getState().sendPrompt("hello", undefined, undefined);
      expect(createSession).not.toHaveBeenCalled();
      expect(useSessionStore.getState().messagesBySession).toEqual({});

      await useSessionStore.getState().sendPrompt("hello", "be brief", "/Users/me/mira");
      expect(createSession).toHaveBeenCalledWith("/Users/me/mira", "be brief");
      expect(useSessionStore.getState().submitting).toBe(false);
    } finally {
      useSessionStore.setState({ createSession: original });
    }
  });

  it("defers worktree creation until sendPrompt creates the session with worktree: true", async () => {
    const original = useSessionStore.getState().createSession;
    const createSession = vi.fn(async () => null);
    useSessionStore.setState({ createSession });
    try {
      await useSessionStore.getState().setWorktreeMode(true);
      expect(useSessionStore.getState().pendingWorktreeMode).toBe(true);
      expect(createSession).not.toHaveBeenCalled();

      await useSessionStore
        .getState()
        .sendPrompt("implement feature", "sys", "/Users/me/mira");
      expect(createSession).toHaveBeenCalledWith("/Users/me/mira", "sys", {
        worktree: true,
      });
    } finally {
      useSessionStore.setState({ createSession: original });
    }
  });

  it("starts new chats from the project's last worktree choice and keeps other projects unaffected", async () => {
    const original = useSessionStore.getState().createSession;
    const createSession = vi.fn(async () => null);
    useSessionStore.setState({ createSession });
    try {
      await useSessionStore.getState().setWorktreeMode(true, "/Users/me/a");
      useSessionStore.getState().startNewThread("/Users/me/a");
      await useSessionStore.getState().sendPrompt("one", "sys", "/Users/me/a");
      expect(createSession).toHaveBeenLastCalledWith("/Users/me/a", "sys", {
        worktree: true,
      });

      useSessionStore.getState().startNewThread("/Users/me/b");
      await useSessionStore.getState().sendPrompt("two", "sys", "/Users/me/b");
      expect(createSession).toHaveBeenLastCalledWith("/Users/me/b", "sys");

      useSessionStore.getState().startNewThread("/Users/me/a");
      await useSessionStore.getState().setWorktreeMode(false, "/Users/me/a");
      useSessionStore.getState().startNewThread("/Users/me/a");
      await useSessionStore.getState().sendPrompt("three", "sys", "/Users/me/a");
      expect(createSession).toHaveBeenLastCalledWith("/Users/me/a", "sys", {
        worktree: false,
      });
    } finally {
      useSessionStore.setState({ createSession: original });
    }
  });

  it("optimistically inserts user and streaming assistant messages before createSession resolves, and keeps user message with error when createSession fails", async () => {
    const original = useSessionStore.getState().createSession;
    let resolveCreate!: (val: null) => void;
    const createSession = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    useSessionStore.setState({ createSession });

    try {
      const sendPromise = useSessionStore
        .getState()
        .sendPrompt("hello world", undefined, "/Users/me/mira");

      // Immediately after calling sendPrompt (before createSession resolves):
      const midState = useSessionStore.getState();
      expect(midState.activeSessionId).toBeTruthy();
      const midMessages =
        midState.messagesBySession[midState.activeSessionId!] ?? [];
      expect(midMessages).toHaveLength(2);
      expect(midMessages[0]?.role).toBe("user");
      expect(midMessages[0]?.text).toBe("hello world");
      expect(midMessages[1]?.role).toBe("assistant");
      expect(midMessages[1]?.status).toBe("streaming");

      // Simulate createSession failure with a connectionError reason
      useSessionStore.setState({ connectionError: "Core unreachable" });
      resolveCreate(null);
      await sendPromise;

      const finalState = useSessionStore.getState();
      expect(finalState.submitting).toBe(false);
      expect(finalState.activeSessionId).toBe(midState.activeSessionId);
      const finalMessages =
        finalState.messagesBySession[finalState.activeSessionId!] ?? [];
      expect(finalMessages).toHaveLength(2);
      expect(finalMessages[0]?.role).toBe("user");
      expect(finalMessages[0]?.text).toBe("hello world");
      expect(finalMessages[1]?.role).toBe("assistant");
      expect(finalMessages[1]?.status).toBe("error");
      expect(finalMessages[1]?.error).toBe("Core unreachable");
    } finally {
      useSessionStore.setState({ createSession: original });
    }
  });

  it("retryMessage reuses existing user message without duplicating it", async () => {
    const original = useSessionStore.getState().createSession;
    const createSession = vi.fn(async () => {
      useSessionStore.setState({ connectionError: "create failed" });
      return null;
    });
    useSessionStore.setState({ createSession });

    try {
      await useSessionStore
        .getState()
        .sendPrompt("fix bug", undefined, "/Users/me/mira");

      const sessionId = useSessionStore.getState().activeSessionId!;
      const initialMsgs =
        useSessionStore.getState().messagesBySession[sessionId] ?? [];
      expect(initialMsgs).toHaveLength(2);
      const assistantId = initialMsgs[1]!.id;

      // Retry when createSession still fails -> still only 1 user message + 1 assistant message
      await useSessionStore.getState().retryMessage(sessionId, assistantId);

      const afterRetryMsgs =
        useSessionStore.getState().messagesBySession[sessionId] ?? [];
      expect(afterRetryMsgs).toHaveLength(2);
      expect(afterRetryMsgs.filter((m) => m.role === "user")).toHaveLength(1);
      expect(afterRetryMsgs[1]?.status).toBe("error");

      // Also verify retry on an existing session after turn.end error does not duplicate user message
      const store = useSessionStore.getState();
      store.handleUiEvent({
        topic: "session.updated",
        timestamp: 10,
        payload: {
          id: "s-err",
          runtimeId: "pi",
          cwd: "/tmp/repo",
          status: "idle",
          createdAt: 10,
        },
      });
      store.selectSession("s-err");
      await store.sendPrompt("explain code");
      store.handleUiEvent({
        topic: "session.event",
        timestamp: 11,
        payload: {
          sessionId: "s-err",
          event: {
            type: "turn.end",
            reason: "error",
            error: "No available model configured",
          },
        },
      });

      const beforeSessionRetry =
        useSessionStore.getState().messagesBySession["s-err"] ?? [];
      expect(beforeSessionRetry).toHaveLength(2);
      expect(beforeSessionRetry[1]?.status).toBe("error");

      await useSessionStore
        .getState()
        .retryMessage("s-err", beforeSessionRetry[1]!.id);

      const afterSessionRetry =
        useSessionStore.getState().messagesBySession["s-err"] ?? [];
      expect(afterSessionRetry).toHaveLength(2);
      expect(afterSessionRetry.filter((m) => m.role === "user")).toHaveLength(
        1,
      );
      expect(afterSessionRetry[0]?.text).toBe("explain code");
    } finally {
      useSessionStore.setState({ createSession: original });
    }
  });

  it("renders turn.end error card with retry and add-model link when no model is available", () => {
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: "s-render",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "running",
        createdAt: 1,
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 2,
      payload: {
        sessionId: "s-render",
        event: {
          type: "turn.end",
          reason: "error",
          error: "No available model, please add one in Settings -> Models",
        },
      },
    });

    const msg = useSessionStore.getState().messagesBySession["s-render"]?.[0];
    expect(msg).toBeDefined();
    expect(msg?.status).toBe("error");

    const html = renderToStaticMarkup(
      createElement(MessageBody, {
        message: msg!,
        textSizeClass: "text-[14.5px]",
        hasAvailableModel: false,
        onRetry: () => {},
        onOpenModels: () => {},
      }),
    );

    expect(html).toContain("No model is available yet. Add a model first");
    expect(html).not.toContain("Settings -&gt; Models");
    expect(html).toContain("Retry");
    expect(html).toContain("Add a model");
  });

  it("syncs selectedModel on selectSession and active session.updated, and tracks usage per session", () => {
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: "s-a",
        runtimeId: "pi",
        cwd: "/tmp/a",
        status: "idle",
        model: { provider: "openai", id: "gpt-4o" },
        createdAt: 1,
      },
    });
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 2,
      payload: {
        id: "s-b",
        runtimeId: "pi",
        cwd: "/tmp/b",
        status: "idle",
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        createdAt: 2,
      },
    });

    store.selectSession("s-a");
    expect(useSessionStore.getState().selectedModel).toEqual({
      provider: "openai",
      id: "gpt-4o",
    });

    store.selectSession("s-b");
    expect(useSessionStore.getState().selectedModel).toEqual({
      provider: "anthropic",
      id: "claude-sonnet-4",
    });

    // Backend updates active session model -> syncs selectedModel
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 3,
      payload: {
        id: "s-b",
        runtimeId: "pi",
        cwd: "/tmp/b",
        status: "running",
        model: { provider: "openai", id: "o3" },
        createdAt: 2,
      },
    });
    expect(useSessionStore.getState().selectedModel).toEqual({
      provider: "openai",
      id: "o3",
    });

    // Regression: auto-sourced session whose model was switched
    // mid-turn must still surface the concrete model when re-selected.
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 3.5 as unknown as number,
      payload: {
        id: "s-auto",
        runtimeId: "pi",
        cwd: "/tmp/c",
        status: "idle",
        model: { provider: "magpie", id: "group/claude-opus-5-5" },
        modelSource: "auto",
        createdAt: 3,
      },
    });
    store.selectSession("s-auto");
    expect(useSessionStore.getState().selectedModel).toEqual({
      provider: "magpie",
      id: "group/claude-opus-5-5",
    });
    // Session without a model yet (fresh auto session) resets to null.
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 3.6 as unknown as number,
      payload: {
        id: "s-fresh",
        runtimeId: "pi",
        cwd: "/tmp/d",
        status: "idle",
        modelSource: "auto",
        createdAt: 4,
      },
    });
    store.selectSession("s-fresh");
    expect(useSessionStore.getState().selectedModel).toBeNull();

    // Per-session usage isolation
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 4,
      payload: {
        sessionId: "s-a",
        event: {
          type: "usage",
          tokens: { inputTokens: 50, outputTokens: 10 },
          cost: 0.001,
        },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 5,
      payload: {
        sessionId: "s-b",
        event: {
          type: "usage",
          tokens: { inputTokens: 200, outputTokens: 40 },
          cost: 0.005,
        },
      },
    });
    expect(useSessionStore.getState().usageBySession["s-a"]).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      cost: 0.001,
    });
    expect(useSessionStore.getState().usageBySession["s-b"]).toEqual({
      inputTokens: 200,
      outputTokens: 40,
      cost: 0.005,
    });
  });

  it("cancels pending draft creation on abortActive and ignores late deltas after abort", async () => {
    const originalCreate = useSessionStore.getState().createSession;
    const originalDispose = useSessionStore.getState().disposeSession;
    let resolveCreate!: (val: {
      id: string;
      runtimeId: string;
      cwd: string;
      status: "idle";
      createdAt: number;
    }) => void;
    const createSession = vi.fn(
      () =>
        new Promise<{
          id: string;
          runtimeId: string;
          cwd: string;
          status: "idle";
          createdAt: number;
        }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const disposeSession = vi.fn(async () => {});
    useSessionStore.setState({ createSession, disposeSession });

    try {
      const sendPromise = useSessionStore
        .getState()
        .sendPrompt("cancel me", undefined, "/tmp/repo");

      // User hits Stop while createSession is still in-flight
      await useSessionStore.getState().abortActive();
      const draftId = useSessionStore.getState().activeSessionId!;
      expect(
        useSessionStore.getState().messagesBySession[draftId]?.[1]?.status,
      ).toBe("aborted");

      // createSession finishes late -> should dispose orphan session and NOT send prompt
      resolveCreate({
        id: "s-late",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "idle",
        createdAt: 100,
      });
      await sendPromise;
      expect(disposeSession).toHaveBeenCalledWith("s-late");
    } finally {
      useSessionStore.setState({
        createSession: originalCreate,
        disposeSession: originalDispose,
      });
    }

    // Also verify late deltas & turn.end(done) do not overwrite an aborted message
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: "s-abort",
        runtimeId: "pi",
        cwd: "/tmp",
        status: "running",
        createdAt: 1,
      },
    });
    store.selectSession("s-abort");
    useSessionStore.setState((s) => ({
      messagesBySession: {
        ...s.messagesBySession,
        "s-abort": [
          {
            id: "u1",
            role: "user",
            text: "hi",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1,
          },
          {
            id: "a1",
            role: "assistant",
            text: "partial",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "streaming",
            timestamp: 2,
          },
        ],
      },
    }));

    await store.abortActive();
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 3,
      payload: {
        sessionId: "s-abort",
        event: { type: "text.delta", text: " SHOULD_NOT_APPEND" },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 4,
      payload: {
        sessionId: "s-abort",
        event: { type: "turn.end", reason: "done" },
      },
    });

    const msg = useSessionStore.getState().messagesBySession["s-abort"]?.[1];
    expect(msg?.text).toBe("partial");
    expect(msg?.status).toBe("aborted");
  });

  it("routes streaming events to the retried non-final assistant message instead of clobbering the last one", async () => {
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: "s-retry-mid",
        runtimeId: "pi",
        cwd: "/tmp",
        status: "idle",
        createdAt: 1,
      },
    });
    useSessionStore.setState((s) => ({
      activeSessionId: "s-retry-mid",
      messagesBySession: {
        ...s.messagesBySession,
        "s-retry-mid": [
          {
            id: "u1",
            role: "user",
            text: "first question",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1,
          },
          {
            id: "a1",
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "error",
            error: "timeout",
            timestamp: 2,
          },
          {
            id: "u2",
            role: "user",
            text: "second question",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 3,
          },
          {
            id: "a2",
            role: "assistant",
            text: "second answer",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 4,
          },
        ],
      },
    }));

    // Kick off retry on a1 (dispatch fails because test client isn't connected, so we also test tracking directly)
    await store.retryMessage("s-retry-mid", "a1");
    // Simulate a1 being actively retried and receiving events:
    // Re-trigger via setting a1 back to streaming isn't needed if dispatch succeeded;
    // verify the last message a2 was untouched.
    const msgsAfter = useSessionStore.getState().messagesBySession["s-retry-mid"] ?? [];
    expect(msgsAfter[3]?.text).toBe("second answer");
    expect(msgsAfter[3]?.status).toBe("done");
  });

  it("keeps the user on the active session when it is archived remotely via session.updated", () => {
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 1,
      payload: {
        id: "s-1",
        runtimeId: "pi",
        cwd: "/tmp/a",
        status: "idle",
        createdAt: 1,
      },
    });
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 2,
      payload: {
        id: "s-2",
        runtimeId: "pi",
        cwd: "/tmp/a",
        status: "idle",
        createdAt: 2,
      },
    });
    store.selectSession("s-1");
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 3,
      payload: {
        sessionId: "s-1",
        event: { type: "text.delta", text: "keep my transcript" },
      },
    });

    // Archive s-1 -> activeSessionId moves to s-2, transcript of s-1 is preserved
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 4,
      payload: {
        id: "s-1",
        runtimeId: "pi",
        cwd: "/tmp/a",
        status: "idle",
        createdAt: 1,
        archived: true,
        archivedAt: 4,
      },
    });
    expect(useSessionStore.getState().activeSessionId).toBe("s-1");
    expect(useSessionStore.getState().messagesBySession["s-1"]?.[0]?.text).toBe(
      "keep my transcript",
    );
    expect(
      useSessionStore.getState().sessions.find((s) => s.id === "s-1")?.archived,
    ).toBe(true);
  });

  it("repeatedly starting a new thread never creates empty 'New thread' sessions until first sendPrompt", async () => {
    const originalCreate = useSessionStore.getState().createSession;
    const createSession = vi.fn(async () => ({
      id: "s-materialized",
      runtimeId: "pi",
      cwd: "/Users/me/mira",
      status: "idle" as const,
      createdAt: 1000,
    }));
    useSessionStore.setState({ createSession });

    try {
      const proj = useProjectsStore.getState().addProject("/Users/me/mira");

      // Trigger "New thread" 5 times in a row (simulating clicking + or pressing Cmd+N repeatedly)
      for (let i = 0; i < 5; i++) {
        await startThreadInProject(proj);
      }

      expect(createSession).not.toHaveBeenCalled();
      expect(useSessionStore.getState().activeSessionId).toBeNull();
      expect(useSessionStore.getState().cwd).toBe("/Users/me/mira");
      expect(useSessionStore.getState().sessions).toHaveLength(0);

      // Even if an empty unannotated idle session arrives via session.updated (e.g. CLI session.create),
      // isVisibleThreadSession hides it from Sidebar / Command Palette until it has a title or activity.
      const emptySummary = {
        id: "s-empty-cli",
        runtimeId: "pi",
        cwd: "/Users/me/mira",
        status: "idle" as const,
        createdAt: 500,
      };
      expect(
        isVisibleThreadSession(emptySummary, {
          sessionTitles: {},
          messagesBySession: {},
        }),
      ).toBe(false);
      expect(
        isVisibleThreadSession(
          { ...emptySummary, title: "Fix sidebar" },
          { sessionTitles: {}, messagesBySession: {} },
        ),
      ).toBe(true);

      // Pending permission mode chosen in empty draft is forwarded to createSession on first prompt
      useSessionStore.getState().setPendingPermissionMode("turbo");
      await useSessionStore
        .getState()
        .sendPrompt("build feature", "sys", "/Users/me/mira");
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledWith("/Users/me/mira", "sys", {
        permissionMode: "turbo",
      });

      // Starting a new thread enters empty draft; pending overrides reset on subsequent startThreadInProject
      await startThreadInProject(proj);
      expect(useSessionStore.getState().activeSessionId).toBeNull();
      useSessionStore.getState().setPendingPermissionMode("review");
      await useSessionStore.getState().setWorktreeMode(true);
      expect(useSessionStore.getState().pendingPermissionMode).toBe("review");
      expect(useSessionStore.getState().pendingWorktreeMode).toBe(true);

      await startThreadInProject(proj);
      expect(useSessionStore.getState().activeSessionId).toBeNull();
      expect(useSessionStore.getState().pendingPermissionMode).toBeNull();
      expect(useSessionStore.getState().pendingWorktreeMode).toBeNull();
      expect(createSession).toHaveBeenCalledTimes(1);

      // Primary startNewSession reuses last-used project even if activeProjectId was cleared, and closes plugin modal
      const { usePluginAppsStore } = await import(
        "../src/store/plugin-apps-store.ts"
      );
      const projRecent = useProjectsStore
        .getState()
        .addProject("/Users/me/recent-repo");
      useProjectsStore.setState({ activeProjectId: null });
      usePluginAppsStore.setState({ activePageId: "github.issues" });

      await startNewSession();
      expect(useProjectsStore.getState().activeProjectId).toBe(projRecent.id);
      expect(useSessionStore.getState().cwd).toBe("/Users/me/recent-repo");
      expect(useSessionStore.getState().activeSessionId).toBeNull();
      expect(usePluginAppsStore.getState().activePageId).toBeNull();
    } finally {
      useSessionStore.setState({ createSession: originalCreate });
    }
  });

  it("applies live config.updated and workspace.updated events from CLI to desktop stores", async () => {
    const { useSettingsStore } = await import("../src/store/settings-store.ts");
    useProjectsStore.setState({
      projects: [],
      activeProjectId: null,
      sortOrder: "manual",
      syncedPaths: [],
    });

    useSessionStore.getState().handleUiEvent({
      topic: "config.updated",
      timestamp: Date.now(),
      payload: { key: "systemPrompt", value: "CLI configured prompt" },
    });
    useSessionStore.getState().handleUiEvent({
      topic: "config.updated",
      timestamp: Date.now(),
      payload: { key: "defaultCwd", value: "/Users/me/cli-default" },
    });

    expect(useSettingsStore.getState().systemPrompt).toBe(
      "CLI configured prompt",
    );
    expect(useSettingsStore.getState().defaultCwd).toBe(
      "/Users/me/cli-default",
    );
    expect(useSessionStore.getState().cwd).toBe("/Users/me/cli-default");

    useSessionStore.getState().handleUiEvent({
      topic: "workspace.updated",
      timestamp: Date.now(),
      payload: {
        workspaces: [
          {
            id: "ws-1",
            name: "Mira CLI Repo",
            path: "/Users/me/mira-cli",
            addedAt: 1234,
          },
        ],
      },
    });
    expect(useProjectsStore.getState().projects.map((p) => p.name)).toEqual([
      "Mira CLI Repo",
    ]);
  });

  it("reconstructs interrupted turns and unclosed tool calls as interrupted rather than done", async () => {
    const { reconstructFromHistoryEvents } = await import(
      "../src/store/session/stream-reducers.ts"
    );

    // Case 1: Reconciled events with SESSION_INTERRUPTED tool.end + turn.end(interrupted)
    const reconciled = reconstructFromHistoryEvents("s-int-1", [
      {
        seq: 1,
        type: "session.user_prompt",
        timestamp: 100,
        payload: {
          text: "Run full build",
          checkpoint: { turnIndex: 0, canRestoreFiles: true },
        },
      },
      {
        seq: 2,
        type: "session.event",
        timestamp: 110,
        payload: {
          sessionId: "s-int-1",
          event: { type: "text.delta", text: "Starting build..." },
        },
      },
      {
        seq: 3,
        type: "session.event",
        timestamp: 120,
        payload: {
          sessionId: "s-int-1",
          event: { type: "tool.start", id: "t1", name: "bash", input: { command: "bun run build" } },
        },
      },
      {
        seq: 4,
        type: "session.event",
        timestamp: 130,
        payload: {
          sessionId: "s-int-1",
          event: { type: "tool.end", id: "t1", output: null, error: "SESSION_INTERRUPTED" },
        },
      },
      {
        seq: 5,
        type: "session.event",
        timestamp: 140,
        payload: {
          sessionId: "s-int-1",
          event: { type: "turn.end", reason: "interrupted" },
        },
      },
    ]);

    expect(reconciled.messages).toHaveLength(2);
    expect(reconciled.messages[1]?.status).toBe("interrupted");
    expect(reconciled.messages[1]?.toolCalls[0]?.status).toBe("interrupted");
    expect(reconciled.messages[1]?.toolCalls[0]?.error).toBeUndefined();

    // Case 2: Unclosed trailing turn without turn.end when session is no longer running
    const dangling = reconstructFromHistoryEvents(
      "s-int-2",
      [
        {
          seq: 1,
          type: "session.user_prompt",
          timestamp: 200,
          payload: { text: "Edit file" },
        },
        {
          seq: 2,
          type: "session.event",
          timestamp: 210,
          payload: {
            sessionId: "s-int-2",
            event: { type: "tool.start", id: "t2", name: "edit", input: { path: "a.ts" } },
          },
        },
      ],
      { sessionRunning: false },
    );

    expect(dangling.messages[1]?.status).toBe("interrupted");
    expect(dangling.messages[1]?.toolCalls[0]?.status).toBe("interrupted");
  });

  it("preserves unclosed approval.request as pending when hydrating a running session", async () => {
    const { reconstructFromHistoryEvents } = await import(
      "../src/store/session/stream-reducers.ts"
    );

    const events = [
      {
        seq: 1,
        type: "session.user_prompt",
        timestamp: 100,
        payload: { text: "Inspect project" },
      },
      {
        seq: 2,
        type: "session.event",
        timestamp: 110,
        payload: {
          sessionId: "s-appr-1",
          event: {
            type: "tool.start",
            id: "tc-done",
            name: "eval",
            input: { lang: "python", code: "print(1)" },
          },
        },
      },
      {
        seq: 3,
        type: "session.event",
        timestamp: 111,
        payload: {
          sessionId: "s-appr-1",
          event: {
            type: "approval.request",
            id: "tc-done",
            action: "eval",
            detail: { toolCallId: "tc-done", toolName: "eval" },
          },
        },
      },
      {
        seq: 4,
        type: "session.event",
        timestamp: 120,
        payload: {
          sessionId: "s-appr-1",
          event: { type: "tool.end", id: "tc-done", output: "1" },
        },
      },
      {
        seq: 5,
        type: "session.event",
        timestamp: 130,
        payload: {
          sessionId: "s-appr-1",
          event: {
            type: "tool.start",
            id: "tc-wait",
            name: "eval",
            input: { lang: "python", code: 'sh("head -60 README.md")' },
          },
        },
      },
      {
        seq: 6,
        type: "session.event",
        timestamp: 131,
        payload: {
          sessionId: "s-appr-1",
          event: {
            type: "approval.request",
            id: "tc-wait",
            action: "eval",
            detail: { toolCallId: "tc-wait", toolName: "eval" },
          },
        },
      },
    ];

    const runningHydrated = reconstructFromHistoryEvents("s-appr-1", events, {
      sessionRunning: true,
    });
    expect(runningHydrated.approvals).toHaveLength(2);
    expect(runningHydrated.approvals[0]?.status).toBe("allowed");
    expect(runningHydrated.approvals[1]?.id).toBe("tc-wait");
    expect(runningHydrated.approvals[1]?.status).toBe("pending");

    const idleHydrated = reconstructFromHistoryEvents("s-appr-1", events, {
      sessionRunning: false,
    });
    expect(idleHydrated.approvals[1]?.status).toBe("expired");
  });

  it("restores persisted tool.end steps (status and elapsedMs) on history replay", async () => {
    const { reconstructFromHistoryEvents } = await import(
      "../src/store/session/stream-reducers.ts"
    );

    const replayed = reconstructFromHistoryEvents("s-steps-replay", [
      {
        seq: 1,
        type: "session.user_prompt",
        timestamp: 100,
        payload: { text: "Run checks" },
      },
      {
        seq: 2,
        type: "session.event",
        timestamp: 110,
        payload: {
          sessionId: "s-steps-replay",
          event: {
            type: "tool.start",
            id: "tc-bash-1",
            name: "bash",
            input: { command: "echo ok && false && echo skip" },
          },
        },
      },
      {
        seq: 3,
        type: "session.event",
        timestamp: 250,
        payload: {
          sessionId: "s-steps-replay",
          event: {
            type: "tool.end",
            id: "tc-bash-1",
            output: "ok\n(exit code 1)",
            error: "Command failed",
            steps: [
              { id: "l1", label: "echo ok", status: "ok", elapsedMs: 12 },
              { id: "l2", label: "false", status: "error", elapsedMs: 5 },
              { id: "l3", label: "echo skip", status: "skipped" },
            ],
          },
        },
      },
    ]);

    const tc = replayed.messages[1]?.toolCalls[0];
    expect(tc?.steps).toEqual([
      { id: "l1", label: "echo ok", status: "ok", elapsedMs: 12 },
      { id: "l2", label: "false", status: "error", elapsedMs: 5 },
      { id: "l3", label: "echo skip", status: "skipped" },
    ]);
  });

  it("does not duplicate user or assistant messages when session.user_prompt arrives during retryMessage", async () => {
    const store = useSessionStore.getState();
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 10,
      payload: {
        id: "s-retry-dup",
        runtimeId: "pi",
        status: "idle",
        cwd: "/Users/me/mira",
      },
    });
    useSessionStore.setState((s) => ({
      activeSessionId: "s-retry-dup",
      messagesBySession: {
        ...s.messagesBySession,
        "s-retry-dup": [
          {
            id: "u-dup-1",
            role: "user",
            text: "继续检查下?",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            checkpoint: { turnIndex: 0, canRestoreFiles: false },
            status: "done",
            timestamp: 100,
          },
          {
            id: "a-dup-1",
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "interrupted",
            timestamp: 101,
          },
        ],
      },
    }));

    // Simulate retryMessage resetting a-dup-1 to streaming while Core broadcasts
    // session.user_prompt with turnIndex=1 (e.g. when rollback is unavailable).
    const { streamingMessageIdBySession } = await import(
      "../src/store/session/stream-reducers.ts"
    );
    streamingMessageIdBySession.set("s-retry-dup", "a-dup-1");
    useSessionStore.setState((s) => ({
      submitting: true,
      messagesBySession: {
        ...s.messagesBySession,
        "s-retry-dup": (s.messagesBySession["s-retry-dup"] ?? []).map((m) =>
          m.id === "a-dup-1" ? { ...m, status: "streaming" as const } : m,
        ),
      },
    }));

    store.handleUiEvent({
      topic: "session.user_prompt",
      timestamp: 200,
      payload: {
        sessionId: "s-retry-dup",
        text: "继续检查下?",
        checkpoint: { turnIndex: 1, canRestoreFiles: false },
        model: { provider: "antigravity", id: "gemini-4-carbon" },
      },
    });

    const msgs = useSessionStore.getState().messagesBySession["s-retry-dup"] ?? [];
    expect(msgs[1]?.model).toEqual({ provider: "antigravity", id: "gemini-4-carbon" });
    expect(msgs).toHaveLength(2);
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);
    expect(msgs[1]?.id).toBe("a-dup-1");
    expect(msgs[1]?.status).toBe("streaming");

    streamingMessageIdBySession.delete("s-retry-dup");
    useSessionStore.setState({ submitting: false });
  });

  it("never shows an empty session while a new one takes over the first message", async () => {
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (command: {
      readonly name: string;
    }) =>
      command.name === "session.create"
        ? { id: "s-real", runtimeId: "pi", cwd: "/tmp/repo", status: "idle", createdAt: 1 }
        : {}) as never);
    const shown: number[] = [];
    const unsubscribe = useSessionStore.subscribe((s) => {
      if (s.activeSessionId) shown.push(s.messagesBySession[s.activeSessionId]?.length ?? 0);
    });
    try {
      await useSessionStore.getState().sendPrompt("hi", undefined, "/tmp/repo");
      expect(useSessionStore.getState().activeSessionId).toBe("s-real");
      expect(shown).not.toContain(0);
    } finally {
      unsubscribe();
      dispatch.mockRestore();
    }
  });

  it("passes retryTurnIndex on session.prompt when retrying a non-draft inbox turn and omits it for draft sessions", async () => {
    const client = getCoreClient();
    const dispatched: Array<{ name: string; payload: unknown }> = [];
    const dispatchSpy = vi
      .spyOn(client, "dispatch")
      .mockImplementation(async (cmd) => {
        dispatched.push({ name: cmd.name, payload: cmd.payload });
        return { ok: true } as never;
      });
    const originalCreate = useSessionStore.getState().createSession;

    try {
      const store = useSessionStore.getState();
      // 1. Non-draft session retrying an inbox user message (turnIndex = 1)
      store.handleUiEvent({
        topic: "session.updated",
        timestamp: 10,
        payload: {
          id: "s-retry-inbox",
          runtimeId: "pi",
          status: "idle",
          cwd: "/Users/me/mira",
          createdAt: 10,
        },
      });
      useSessionStore.setState((s) => ({
        activeSessionId: "s-retry-inbox",
        messagesBySession: {
          ...s.messagesBySession,
          "s-retry-inbox": [
            {
              id: "u-0",
              role: "user",
              text: "first prompt",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              checkpoint: { turnIndex: 0, canRestoreFiles: false },
              status: "done",
              timestamp: 100,
            },
            {
              id: "a-0",
              role: "assistant",
              text: "first reply",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              status: "done",
              timestamp: 101,
            },
            {
              id: "u-1",
              role: "user",
              source: "inbox",
              inboxMeta: {
                mergedCount: 1,
                items: [
                  {
                    id: "in-1",
                    kind: "subagent_done",
                    sourceId: "agent-1",
                    title: "Subagent finished",
                  },
                ],
              },
              text: "Subagent finished",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              checkpoint: { turnIndex: 1, canRestoreFiles: false },
              status: "done",
              timestamp: 200,
            },
            {
              id: "a-1",
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              status: "error",
              error: "timeout",
              timestamp: 201,
            },
          ],
        },
      }));

      await useSessionStore.getState().retryMessage("s-retry-inbox", "a-1");

      const rollbackCall = dispatched.find((c) => c.name === "session.rollback");
      const promptCall = dispatched.find((c) => c.name === "session.prompt");
      expect(rollbackCall?.payload).toMatchObject({
        sessionId: "s-retry-inbox",
        turnIndex: 1,
        restoreFiles: false,
      });
      expect(promptCall?.payload).toMatchObject({
        sessionId: "s-retry-inbox",
        text: "Subagent finished",
        retryTurnIndex: 1,
      });

      // 2. Draft session retry omits retryTurnIndex
      dispatched.length = 0;
      const createSession = vi.fn(async () => ({
        id: "s-created-from-draft",
        runtimeId: "pi",
        cwd: "/Users/me/mira",
        status: "idle" as const,
        createdAt: 300,
      }));
      useSessionStore.setState({
        createSession,
        activeSessionId: "draft-1",
        messagesBySession: {
          ...useSessionStore.getState().messagesBySession,
          "draft-1": [
            {
              id: "u-draft",
              role: "user",
              text: "draft hello",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              checkpoint: { turnIndex: 0, canRestoreFiles: false },
              status: "done",
              timestamp: 300,
            },
            {
              id: "a-draft",
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              status: "error",
              error: "network error",
              timestamp: 301,
            },
          ],
        },
      });

      await useSessionStore.getState().retryMessage("draft-1", "a-draft");

      const draftPromptCall = dispatched.find((c) => c.name === "session.prompt");
      expect(draftPromptCall).toBeDefined();
      expect(draftPromptCall?.payload).toMatchObject({
        sessionId: "s-created-from-draft",
        text: "draft hello",
      });
      const draftPayload = (draftPromptCall?.payload ?? {}) as Record<
        string,
        unknown
      >;
      expect("retryTurnIndex" in draftPayload).toBe(false);
    } finally {
      dispatchSpy.mockRestore();
      useSessionStore.setState({ createSession: originalCreate, submitting: false });
    }
  });

  it("does not duplicate user or assistant messages and attaches model when inbox session.user_prompt arrives during retryMessage", async () => {
    const store = useSessionStore.getState();
    const inboxMeta = {
      mergedCount: 1,
      items: [
        {
          id: "in-dup-1",
          kind: "subagent_done",
          sourceId: "agent-dup-1",
          title: "Task done",
        },
      ],
    };
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 10,
      payload: {
        id: "s-retry-inbox-dup",
        runtimeId: "pi",
        status: "idle",
        cwd: "/Users/me/mira",
      },
    });
    useSessionStore.setState((s) => ({
      activeSessionId: "s-retry-inbox-dup",
      messagesBySession: {
        ...s.messagesBySession,
        "s-retry-inbox-dup": [
          {
            id: "u-inbox-1",
            role: "user",
            source: "inbox",
            inboxMeta,
            text: "Task done",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            checkpoint: { turnIndex: 0, canRestoreFiles: false },
            status: "done",
            timestamp: 100,
          },
          {
            id: "a-inbox-1",
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "interrupted",
            timestamp: 101,
          },
        ],
      },
    }));

    const { streamingMessageIdBySession } = await import(
      "../src/store/session/stream-reducers.ts"
    );
    streamingMessageIdBySession.set("s-retry-inbox-dup", "a-inbox-1");
    useSessionStore.setState((s) => ({
      submitting: true,
      messagesBySession: {
        ...s.messagesBySession,
        "s-retry-inbox-dup": (s.messagesBySession["s-retry-inbox-dup"] ?? []).map((m) =>
          m.id === "a-inbox-1" ? { ...m, status: "streaming" as const } : m,
        ),
      },
    }));

    store.handleUiEvent({
      topic: "session.user_prompt",
      timestamp: 200,
      payload: {
        sessionId: "s-retry-inbox-dup",
        source: "inbox",
        inboxMeta,
        text: "Task done",
        checkpoint: { turnIndex: 0, canRestoreFiles: false },
        model: { provider: "antigravity", id: "gemini-4-carbon" },
      },
    });

    const msgs = useSessionStore.getState().messagesBySession["s-retry-inbox-dup"] ?? [];
    expect(msgs).toHaveLength(2);
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);
    expect(msgs[0]?.source).toBe("inbox");
    expect(msgs[0]?.inboxMeta).toEqual(inboxMeta);
    expect(msgs[1]?.id).toBe("a-inbox-1");
    expect(msgs[1]?.status).toBe("streaming");
    expect(msgs[1]?.model).toEqual({ provider: "antigravity", id: "gemini-4-carbon" });

    streamingMessageIdBySession.delete("s-retry-inbox-dup");
    useSessionStore.setState({ submitting: false });
  });

  it("classifies absent/already-resolved/not-pending approval errors as stale so cards auto-expire", () => {
    expect(isStaleApprovalError("Approval is absent or already resolved")).toBe(
      true,
    );
    expect(
      isStaleApprovalError(
        'Approval request "dv_123" is not pending in session "01020304-5678-7abc-8def-111122223334"',
      ),
    ).toBe(true);
    expect(
      isStaleApprovalError('Session "s1" has no active runtime approval pending'),
    ).toBe(true);
    expect(isStaleApprovalError("Session is disposed")).toBe(true);
    expect(isStaleApprovalError("Request timeout while contacting server")).toBe(
      false,
    );
  });

  it("syncs forwarded approvals across parent and child sessions on session.approval.resolved and tool.end", () => {
    const reqId = "dv_sync_test_1";
    useSessionStore.setState({
      approvalsBySession: {
        "parent-sync": [
          {
            id: reqId,
            sessionId: "parent-sync",
            action: "bash",
            detail: { toolCallId: reqId, childSessionId: "child-sync" },
            status: "pending",
            timestamp: 1000,
          },
        ],
        "child-sync": [
          {
            id: reqId,
            sessionId: "child-sync",
            action: "bash",
            detail: { toolCallId: reqId },
            status: "pending",
            timestamp: 1000,
          },
        ],
      },
    });

    useSessionStore.getState().handleUiEvent({
      topic: "session.approval.resolved",
      payload: {
        requestId: reqId,
        sessionId: "child-sync",
        parentSessionId: "parent-sync",
        childSessionId: "child-sync",
        status: "allowed",
        decision: { kind: "allow", scope: "once" },
      },
      timestamp: 2000,
    });

    const state = useSessionStore.getState();
    expect(state.approvalsBySession["parent-sync"]?.[0]?.status).toBe("allowed");
    expect(state.approvalsBySession["child-sync"]?.[0]?.status).toBe("allowed");

    // Also verify tool.end converges a pending approval across sessions
    const reqId2 = "dv_sync_test_2";
    useSessionStore.setState({
      approvalsBySession: {
        "parent-sync": [
          {
            id: reqId2,
            sessionId: "parent-sync",
            action: "bash",
            detail: { toolCallId: reqId2, childSessionId: "child-sync" },
            status: "pending",
            timestamp: 3000,
          },
        ],
        "child-sync": [
          {
            id: reqId2,
            sessionId: "child-sync",
            action: "bash",
            detail: { toolCallId: reqId2 },
            status: "pending",
            timestamp: 3000,
          },
        ],
      },
    });

    useSessionStore.getState().handleUiEvent({
      topic: "session.event",
      payload: {
        sessionId: "child-sync",
        event: {
          type: "tool.end",
          id: reqId2,
          output: { ok: true },
        },
      },
      timestamp: 4000,
    });

    const state2 = useSessionStore.getState();
    expect(state2.approvalsBySession["parent-sync"]?.[0]?.status).toBe("allowed");
    expect(state2.approvalsBySession["child-sync"]?.[0]?.status).toBe("allowed");
  });

  it("keeps the current view when a parent is archived remotely, cascading archive to children", () => {
    const store = useSessionStore.getState();
    useSessionStore.setState({
      sessions: [
        {
          id: "child-1",
          runtimeId: "pi",
          status: "idle",
          cwd: "/repo/a",
          projectCwd: "/repo/a",
          parentSessionId: "parent-1",
          title: "Subagent",
          createdAt: 102,
        },
        {
          id: "parent-1",
          runtimeId: "pi",
          status: "idle",
          cwd: "/repo/a",
          projectCwd: "/repo/a",
          title: "Main thread A1",
          createdAt: 101,
        },
        {
          id: "other-proj",
          runtimeId: "pi",
          status: "idle",
          cwd: "/repo/b",
          projectCwd: "/repo/b",
          title: "Other project thread",
          createdAt: 100,
        },
      ],
      activeSessionId: "child-1",
      cwd: "/repo/a",
      sessionTitles: {
        "parent-1": "Main thread A1",
        "other-proj": "Other project thread",
      },
      hasMessagesBySession: {
        "parent-1": true,
        "other-proj": true,
      },
    });

    // Archiving parent-1 while viewing child-1 must close the thread to null
    // (no other non-archived root session in /repo/a; must not jump to child-1 or /repo/b).
    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 5000,
      payload: {
        id: "parent-1",
        runtimeId: "pi",
        status: "idle",
        cwd: "/repo/a",
        projectCwd: "/repo/a",
        title: "Main thread A1",
        archived: true,
        archivedAt: 5000,
      },
    });

    const afterChildArchive = useSessionStore.getState();
    expect(afterChildArchive.activeSessionId).toBe("child-1");
    expect(
      afterChildArchive.sessions.find((s) => s.id === "child-1")?.archived,
    ).toBe(true);

    // When another visible root session exists in the same project, archiving
    // the active parent falls back to that sibling root session (skipping its own child).
    useSessionStore.setState({
      sessions: [
        {
          id: "child-2",
          runtimeId: "pi",
          status: "idle",
          cwd: "/repo/a",
          projectCwd: "/repo/a",
          parentSessionId: "parent-2",
          title: "Subagent 2",
          createdAt: 202,
        },
        {
          id: "parent-2",
          runtimeId: "pi",
          status: "idle",
          cwd: "/repo/a",
          projectCwd: "/repo/a",
          title: "Main thread A2",
          createdAt: 201,
        },
        {
          id: "parent-3",
          runtimeId: "pi",
          status: "idle",
          cwd: "/repo/a/wt",
          projectCwd: "/repo/a",
          title: "Main thread A3",
          createdAt: 200,
        },
      ],
      activeSessionId: "parent-2",
      cwd: "/repo/a",
      sessionTitles: {
        "parent-2": "Main thread A2",
        "parent-3": "Main thread A3",
      },
      hasMessagesBySession: {
        "parent-2": true,
        "parent-3": true,
      },
    });

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 6000,
      payload: {
        id: "parent-2",
        runtimeId: "pi",
        status: "idle",
        cwd: "/repo/a",
        projectCwd: "/repo/a",
        title: "Main thread A2",
        archived: true,
        archivedAt: 6000,
      },
    });

    const afterParentArchive = useSessionStore.getState();
    expect(afterParentArchive.activeSessionId).toBe("parent-2");
    expect(afterParentArchive.cwd).toBe("/repo/a");
    expect(
      afterParentArchive.sessions.find((s) => s.id === "child-2")?.archived,
    ).toBe(true);
  });

  it("isolates providerLoginById across providers and extracts authorizationUrl and deviceCode from UI events", () => {
    const store = useSessionStore.getState();

    store.handleUiEvent({
      topic: "model.provider.loginUrl",
      timestamp: 7000,
      payload: {
        providerId: "google-ai-ultra",
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
      },
    });
    store.handleUiEvent({
      topic: "model.provider.loginProgress",
      timestamp: 7001,
      payload: {
        providerId: "google-ai-ultra",
        message:
          "Open https://www.google.com/device and enter the code ABCD-EFGH",
      },
    });
    store.handleUiEvent({
      topic: "model.provider.loginUrl",
      timestamp: 7002,
      payload: {
        providerId: "other-sub",
        url: "https://auth.other.example/authorize",
      },
    });

    const afterEvents = useSessionStore.getState();
    expect(afterEvents.providerLoginById["google-ai-ultra"]).toMatchObject({
      busy: true,
      url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
      progress:
        "Open https://www.google.com/device and enter the code ABCD-EFGH",
      deviceCode: "ABCD-EFGH",
    });
    expect(afterEvents.providerLoginById["other-sub"]).toMatchObject({
      busy: true,
      url: "https://auth.other.example/authorize",
    });
  });

  it("keeps targetIdx valid and never leaves a malformed message when compaction.end errors after compaction.start", () => {
    const store = useSessionStore.getState();

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 8000,
      payload: {
        id: "s-compact-err",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "running",
        createdAt: 8000,
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 8001,
      payload: {
        sessionId: "s-compact-err",
        event: { type: "compaction.start", automatic: true },
      },
    });

    let msgs = useSessionStore.getState().messagesBySession["s-compact-err"] ?? [];
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.compaction?.automatic).toBe(true);
    expect(msgs[0]?.status).toBe("streaming");
    expect(msgs[1]?.role).toBe("assistant");
    expect(msgs[1]?.hasEvent).toBe(true);

    // When compaction fails, the streaming compaction card is removed before the target
    // assistant message; targetIdx must shift down rather than writing `{ hasEvent: true }`
    // at an out-of-bounds index (which previously lacked `changedFiles` and crashed rendering).
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 8002,
      payload: {
        sessionId: "s-compact-err",
        event: {
          type: "compaction.end",
          automatic: true,
          error: "context compaction failed",
        },
      },
    });

    msgs = useSessionStore.getState().messagesBySession["s-compact-err"] ?? [];
    expect(msgs).toHaveLength(1);
    for (const m of msgs) {
      expect(typeof m.id).toBe("string");
      expect(m.role).toBe("assistant");
      expect(Array.isArray(m.changedFiles)).toBe(true);
      expect(Array.isArray(m.toolCalls)).toBe(true);
    }
    expect(msgs[0]?.hasEvent).toBe(true);
  });

  it("shifts targetIdx when splicing model.fallback or compaction.end without a prior start card", () => {
    const store = useSessionStore.getState();

    store.handleUiEvent({
      topic: "session.updated",
      timestamp: 8100,
      payload: {
        id: "s-splice-shift",
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "running",
        createdAt: 8100,
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 8101,
      payload: {
        sessionId: "s-splice-shift",
        event: {
          type: "model.fallback",
          from: "model-a",
          to: "model-b",
          reason: "rate_limit",
        },
      },
    });

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 8102,
      payload: {
        sessionId: "s-splice-shift",
        event: {
          type: "compaction.end",
          automatic: true,
          tokensBefore: 120000,
          tokensAfter: 30000,
        },
      },
    });

    // Same from → to fallback again: merge into the original notice count instead of inserting a new card
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 8103,
      payload: {
        sessionId: "s-splice-shift",
        event: {
          type: "model.fallback",
          from: "model-a",
          to: "model-b",
          reason: "quota exhausted",
        },
      },
    });

    const msgs = useSessionStore.getState().messagesBySession["s-splice-shift"] ?? [];
    expect(msgs).toHaveLength(3);
    expect(msgs[0]?.modelFallback?.to).toBe("model-b");
    expect(msgs[0]?.modelFallback?.count).toBe(2);
    expect(msgs[0]?.modelFallback?.reason).toBe("quota exhausted");
    expect(msgs[0]?.modelFallback?.direction).toBeUndefined();
    expect(msgs[1]?.compaction?.tokensAfter).toBe(30000);
    expect(msgs[2]?.role).toBe("assistant");
    expect(msgs[2]?.hasEvent).toBe(true);
    for (const m of msgs) {
      expect(Array.isArray(m.changedFiles)).toBe(true);
      expect(Array.isArray(m.toolCalls)).toBe(true);
    }

    // Primary model switches back after cooldown: keep direction: "revert"
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 8104,
      payload: {
        sessionId: "s-splice-shift",
        event: {
          type: "model.fallback",
          from: "model-b",
          to: "model-a",
          reason: "primary model cooldown expired; reverted to primary model",
          direction: "revert",
        },
      },
    });
    const msgsAfterRevert = useSessionStore.getState().messagesBySession["s-splice-shift"] ?? [];
    const revertCard = msgsAfterRevert.find((m) => m.modelFallback?.direction === "revert");
    expect(revertCard?.modelFallback).toMatchObject({
      from: "model-b",
      to: "model-a",
      direction: "revert",
      count: 1,
    });
  });

  it("inserts one group-switch notice when a routing group changes its serving member", () => {
    const g = "magpie/group/team-coder-high";
    const asst = (id: string, servedModel: string) => ({
      id,
      role: "assistant" as const,
      text: "",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "done" as const,
      timestamp: 0,
      servedModel,
      servedModelVia: g,
    });
    const list: (ChatMessage | null)[] = [asst("a1", "native-agy/gemini-4-carbon")];

    // Same member: no notice
    expect(applyResolvedModel(list, g, "native-agy/gemini-4-carbon", 1)).toBeNull();

    // A quota exhausted → B: insert a routed-group switch notice
    const notice = applyResolvedModel(list, g, "devin/gemini-4-carbon", 2);
    expect(notice?.modelFallback).toMatchObject({
      scope: "group",
      group: g,
      from: "native-agy/gemini-4-carbon",
      to: "devin/gemini-4-carbon",
      count: 1,
    });

    // Same switch again: merge the count instead of inserting another notice
    list.push(notice!, asst("a2", "native-agy/gemini-4-carbon"));
    expect(applyResolvedModel(list, g, "devin/gemini-4-carbon", 3)).toBeNull();
    expect(list[1]?.modelFallback?.count).toBe(2);
  });

  it("defaults archiveSession shortcut to Mod+Shift+D", () => {
    expect(DEFAULT_KEYBINDINGS.archiveSession).toBe("Mod+Shift+D");
    expect(formatKeybindingDisplay(DEFAULT_KEYBINDINGS.archiveSession, true)).toBe(
      "⇧⌘D",
    );
    expect(formatKeybindingDisplay(DEFAULT_KEYBINDINGS.archiveSession, false)).toBe(
      "Ctrl+Shift+D",
    );
  });

  it("shows an undoable toast when archiving a session and restores active state accurately", async () => {
    useToastStore.setState({ items: [] });
    const client = getCoreClient();
    const querySpy = vi
      .spyOn(client, "query")
      .mockResolvedValue({ events: [] } as never);
    const dispatchSpy = vi
      .spyOn(client, "dispatch")
      .mockImplementation(async (cmd) => {
        if (cmd.name === "session.archive") {
          const id = (cmd.payload as { sessionId: string }).sessionId;
          const cur = useSessionStore
            .getState()
            .sessions.find((s) => s.id === id)!;
          return { ...cur, archived: true, archivedAt: 9000 } as never;
        }
        if (cmd.name === "session.unarchive") {
          const id = (cmd.payload as { sessionId: string }).sessionId;
          const cur = useSessionStore
            .getState()
            .sessions.find((s) => s.id === id)!;
          return { ...cur, archived: false, archivedAt: undefined } as never;
        }
        return undefined as never;
      });

    try {
      useSessionStore.setState({
        sessions: [
          {
            id: "s-active",
            runtimeId: "pi",
            status: "idle",
            cwd: "/repo/a",
            projectCwd: "/repo/a",
            title: "Active task",
            createdAt: 100,
          },
          {
            id: "s-other",
            runtimeId: "pi",
            status: "idle",
            cwd: "/repo/a",
            projectCwd: "/repo/a",
            title: "Other task",
            createdAt: 90,
          },
        ],
        activeSessionId: "s-active",
        cwd: "/repo/a",
        sessionTitles: {
          "s-active": "Active task",
          "s-other": "Other task",
        },
        hasMessagesBySession: {
          "s-active": true,
          "s-other": true,
        },
      });

      // 1. Archive active session -> switches to fallback & pushes undo toast
      await useSessionStore.getState().archiveSession("s-active");
      expect(useSessionStore.getState().activeSessionId).toBe("s-other");
      const activeToast = useToastStore
        .getState()
        .items.find((t) => t.id === "archive:s-active");
      expect(activeToast).toBeDefined();
      expect(activeToast?.durationMs).toBe(6000);
      expect(activeToast?.message).toContain("Active task");
      expect(activeToast?.action).toBeDefined();

      // Clicking Undo restores and re-activates the previously active session
      activeToast?.action?.onClick();
      await vi.waitFor(() => {
        expect(useSessionStore.getState().activeSessionId).toBe("s-active");
      });
      expect(
        useSessionStore.getState().sessions.find((s) => s.id === "s-active")
          ?.archived,
      ).toBe(false);

      // 2. Archive non-active session -> undo restores it without switching away from s-active
      useToastStore.setState({ items: [] });
      await useSessionStore.getState().archiveSession("s-other");
      expect(useSessionStore.getState().activeSessionId).toBe("s-active");
      const otherToast = useToastStore
        .getState()
        .items.find((t) => t.id === "archive:s-other");
      expect(otherToast?.action).toBeDefined();
      otherToast?.action?.onClick();
      await vi.waitFor(() => {
        expect(
          useSessionStore.getState().sessions.find((s) => s.id === "s-other")
            ?.archived,
        ).toBe(false);
      });
      expect(useSessionStore.getState().activeSessionId).toBe("s-active");
    } finally {
      dispatchSpy.mockRestore();
      querySpy.mockRestore();
      useToastStore.setState({ items: [] });
    }
  });

  it("supports pressing the archive shortcut again during the undo toast to restore, and expires on switch or dismissal", async () => {
    useToastStore.setState({ items: [] });
    const client = getCoreClient();
    const querySpy = vi
      .spyOn(client, "query")
      .mockResolvedValue({ events: [] } as never);
    const dispatchSpy = vi
      .spyOn(client, "dispatch")
      .mockImplementation(async (cmd) => {
        if (cmd.name === "session.archive") {
          const id = (cmd.payload as { sessionId: string }).sessionId;
          const cur = useSessionStore
            .getState()
            .sessions.find((s) => s.id === id)!;
          return { ...cur, archived: true, archivedAt: 9100 } as never;
        }
        if (cmd.name === "session.unarchive") {
          const id = (cmd.payload as { sessionId: string }).sessionId;
          const cur = useSessionStore
            .getState()
            .sessions.find((s) => s.id === id)!;
          return { ...cur, archived: false, archivedAt: undefined } as never;
        }
        return undefined as never;
      });

    try {
      useSessionStore.setState({
        sessions: [
          {
            id: "s-a",
            runtimeId: "pi",
            status: "idle",
            cwd: "/repo/a",
            projectCwd: "/repo/a",
            title: "Task A",
            createdAt: 300,
          },
          {
            id: "s-b",
            runtimeId: "pi",
            status: "idle",
            cwd: "/repo/a",
            projectCwd: "/repo/a",
            title: "Task B",
            createdAt: 200,
          },
          {
            id: "s-c",
            runtimeId: "pi",
            status: "idle",
            cwd: "/repo/a",
            projectCwd: "/repo/a",
            title: "Task C",
            createdAt: 100,
          },
        ],
        activeSessionId: "s-a",
        cwd: "/repo/a",
        sessionTitles: { "s-a": "Task A", "s-b": "Task B", "s-c": "Task C" },
        hasMessagesBySession: { "s-a": true, "s-b": true, "s-c": true },
      });

      // 1. Archive active session A -> switches to B, shortcut undo is available while toast is open
      await useSessionStore.getState().archiveSession("s-a");
      expect(useSessionStore.getState().activeSessionId).toBe("s-b");
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        true,
      );

      // Pressing archive shortcut again restores A, activates A, and clears shortcut undo
      const undone = await useSessionStore
        .getState()
        .undoRecentArchiveByShortcut();
      expect(undone).toBe(true);
      expect(useSessionStore.getState().activeSessionId).toBe("s-a");
      expect(
        useSessionStore.getState().sessions.find((s) => s.id === "s-a")
          ?.archived,
      ).toBe(false);
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        false,
      );

      // 2. Switching away manually to C invalidates shortcut undo for A
      useToastStore.setState({ items: [] });
      await useSessionStore.getState().archiveSession("s-a");
      expect(useSessionStore.getState().activeSessionId).toBe("s-b");
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        true,
      );
      useSessionStore.getState().selectSession("s-c");
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        false,
      );

      // 3. Dismissing/expiring the undo toast invalidates shortcut undo
      useToastStore.setState({ items: [] });
      await useSessionStore.getState().archiveSession("s-c");
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        true,
      );
      useToastStore.getState().removeImmediate("archive:s-c");
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        false,
      );

      // 4. Archiving the last remaining session (activeSessionId -> null) still supports shortcut undo
      useToastStore.setState({ items: [] });
      await useSessionStore.getState().archiveSession("s-b");
      expect(useSessionStore.getState().activeSessionId).toBeNull();
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        true,
      );
      expect(
        await useSessionStore.getState().undoRecentArchiveByShortcut(),
      ).toBe(true);
      expect(useSessionStore.getState().activeSessionId).toBe("s-b");

      // 5. Archiving a non-active session from the sidebar does not hijack shortcut undo
      useToastStore.setState({ items: [] });
      await useSessionStore.getState().unarchiveSession("s-a", {
        activate: false,
      });
      await useSessionStore.getState().archiveSession("s-a");
      expect(useSessionStore.getState().activeSessionId).toBe("s-b");
      expect(useSessionStore.getState().canUndoRecentArchiveByShortcut()).toBe(
        false,
      );
    } finally {
      dispatchSpy.mockRestore();
      querySpy.mockRestore();
      useToastStore.setState({ items: [] });
    }
  });

  it("ignores standalone legacy and background usage events during history replay without creating interrupted turns", async () => {
    const { reconstructFromHistoryEvents } = await import(
      "../src/store/session/stream-reducers.ts"
    );

    const baseTurn = (sessionId: string) => [
      {
        seq: 1,
        type: "session.user_prompt",
        timestamp: 100,
        payload: { text: "Check status" },
      },
      {
        seq: 2,
        type: "session.event",
        timestamp: 110,
        payload: {
          sessionId,
          event: { type: "text.delta", text: "Waiting on teammate." },
        },
      },
      {
        seq: 3,
        type: "session.event",
        timestamp: 120,
        payload: {
          sessionId,
          event: {
            type: "usage",
            tokens: { inputTokens: 100, outputTokens: 20 },
            cost: 0.01,
          },
        },
      },
      {
        seq: 4,
        type: "session.event",
        timestamp: 130,
        payload: {
          sessionId,
          event: { type: "turn.end", reason: "done" },
        },
      },
    ];

    // 1. Legacy untagged idle usage after a completed turn
    const legacy = reconstructFromHistoryEvents(
      "s-bg-legacy",
      [
        ...baseTurn("s-bg-legacy"),
        {
          seq: 5,
          type: "session.event",
          timestamp: 5000,
          payload: {
            sessionId: "s-bg-legacy",
            event: {
              type: "usage",
              tokens: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 130_757 },
              cost: 0.026,
            },
          },
        },
      ],
      { sessionRunning: false },
    );

    expect(legacy.messages).toHaveLength(2);
    expect(legacy.messages[0]?.role).toBe("user");
    expect(legacy.messages[1]?.role).toBe("assistant");
    expect(legacy.messages[1]?.status).toBe("done");
    expect(legacy.usage.inputTokens).toBe(102);
    expect(legacy.usage.outputTokens).toBe(21);
    expect(legacy.usage.cost).toBeCloseTo(0.036);
    expect(legacy.messages[1]?.turnMetrics?.inputTokens).toBe(100);
    expect(legacy.messages[1]?.turnMetrics?.outputTokens).toBe(20);

    // 2. Tagged background usage after a completed turn
    const taggedIdle = reconstructFromHistoryEvents(
      "s-bg-idle",
      [
        ...baseTurn("s-bg-idle"),
        {
          seq: 5,
          type: "session.event",
          timestamp: 5000,
          payload: {
            sessionId: "s-bg-idle",
            event: {
              type: "usage",
              tokens: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 48_000 },
              cost: 0.015,
              background: true,
            },
          },
        },
      ],
      { sessionRunning: false },
    );

    expect(taggedIdle.messages).toHaveLength(2);
    expect(taggedIdle.messages[1]?.status).toBe("done");
    expect(taggedIdle.usage.inputTokens).toBe(103);
    expect(taggedIdle.usage.outputTokens).toBe(21);
    expect(taggedIdle.usage.cost).toBeCloseTo(0.025);
    expect(taggedIdle.messages[1]?.turnMetrics?.inputTokens).toBe(100);
    expect(taggedIdle.messages[1]?.turnMetrics?.outputTokens).toBe(20);

    // 3. Mid-turn background usage adds to session totals without inflating turnMetrics
    const midTurn = reconstructFromHistoryEvents("s-bg-mid", [
      {
        seq: 1,
        type: "session.user_prompt",
        timestamp: 100,
        payload: { text: "Run command" },
      },
      {
        seq: 2,
        type: "session.event",
        timestamp: 110,
        payload: {
          sessionId: "s-bg-mid",
          event: { type: "tool.start", id: "t1", name: "bash", input: { command: "sleep 10" } },
        },
      },
      {
        seq: 3,
        type: "session.event",
        timestamp: 120,
        payload: {
          sessionId: "s-bg-mid",
          event: {
            type: "usage",
            tokens: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 60_000 },
            cost: 0.012,
            background: true,
          },
        },
      },
      {
        seq: 4,
        type: "session.event",
        timestamp: 130,
        payload: {
          sessionId: "s-bg-mid",
          event: { type: "tool.end", id: "t1", output: "ok" },
        },
      },
      {
        seq: 5,
        type: "session.event",
        timestamp: 140,
        payload: {
          sessionId: "s-bg-mid",
          event: {
            type: "usage",
            tokens: { inputTokens: 200, outputTokens: 40 },
            cost: 0.02,
          },
        },
      },
      {
        seq: 6,
        type: "session.event",
        timestamp: 150,
        payload: {
          sessionId: "s-bg-mid",
          event: { type: "turn.end", reason: "done" },
        },
      },
    ]);

    expect(midTurn.messages).toHaveLength(2);
    expect(midTurn.messages[1]?.status).toBe("done");
    expect(midTurn.usage.inputTokens).toBe(205);
    expect(midTurn.usage.outputTokens).toBe(41);
    expect(midTurn.usage.cost).toBeCloseTo(0.032);
    expect(midTurn.messages[1]?.turnMetrics?.inputTokens).toBe(200);
    expect(midTurn.messages[1]?.turnMetrics?.outputTokens).toBe(40);
    expect(midTurn.messages[1]?.turnMetrics?.stepUsages).toHaveLength(1);
    expect(midTurn.messages[1]?.turnMetrics?.stepUsages?.[0]?.inputTokens).toBe(200);
  });

  it("handles background and idle untagged live usage events without mutating turns, spawning bubbles, or marking history stale", () => {
    const store = useSessionStore.getState();

    // Seed a focused idle session with a finished assistant message
    useSessionStore.setState({
      activeSessionId: "s-live-idle",
      connectionState: "connected",
      sessions: [
        {
          id: "s-live-idle",
          runtimeId: "pi",
          cwd: "/tmp/idle",
          status: "idle",
          modelSource: "auto",
          createdAt: 1,
        },
        {
          id: "s-live-run",
          runtimeId: "pi",
          cwd: "/tmp/run",
          status: "running",
          modelSource: "auto",
          createdAt: 2,
        },
        {
          id: "s-live-unfocused",
          runtimeId: "pi",
          cwd: "/tmp/bg",
          status: "idle",
          modelSource: "auto",
          createdAt: 3,
        },
      ],
      sessionsById: {
        "s-live-idle": {
          id: "s-live-idle",
          runtimeId: "pi",
          cwd: "/tmp/idle",
          status: "idle",
          modelSource: "auto",
          createdAt: 1,
        },
        "s-live-run": {
          id: "s-live-run",
          runtimeId: "pi",
          cwd: "/tmp/run",
          status: "running",
          modelSource: "auto",
          createdAt: 2,
        },
        "s-live-unfocused": {
          id: "s-live-unfocused",
          runtimeId: "pi",
          cwd: "/tmp/bg",
          status: "idle",
          modelSource: "auto",
          createdAt: 3,
        },
      },
      messagesBySession: {
        "s-live-idle": [
          {
            id: "u1",
            role: "user",
            text: "hi",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 10,
          },
          {
            id: "a1",
            role: "assistant",
            text: "done",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            turnMetrics: {
              startedAt: 10,
              inputTokens: 100,
              outputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              cost: 0.01,
              steps: 1,
            },
            timestamp: 20,
          },
        ],
        "s-live-run": [
          {
            id: "a-run",
            role: "assistant",
            text: "working...",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "streaming",
            turnMetrics: {
              startedAt: 30,
              inputTokens: 50,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              cost: 0.005,
              steps: 1,
            },
            timestamp: 30,
          },
        ],
        "s-live-unfocused": [
          {
            id: "a-bg",
            role: "assistant",
            text: "cached",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 40,
          },
        ],
      },
      usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      usageBySession: {},
      staleHistoryBySession: {},
    });

    // 1. Focused idle session receives background: true and legacy untagged usage
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 100,
      payload: {
        sessionId: "s-live-idle",
        event: {
          type: "usage",
          tokens: { inputTokens: 2, outputTokens: 1 },
          cost: 0.002,
          background: true,
        },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 101,
      payload: {
        sessionId: "s-live-idle",
        event: {
          type: "usage",
          tokens: { inputTokens: 4, outputTokens: 2 },
          cost: 0.004,
        },
      },
    });

    const idleMsgs = useSessionStore.getState().messagesBySession["s-live-idle"] ?? [];
    expect(idleMsgs).toHaveLength(2);
    expect(idleMsgs[1]?.turnMetrics?.inputTokens).toBe(100);
    expect(idleMsgs[1]?.turnMetrics?.outputTokens).toBe(20);
    expect(useSessionStore.getState().usageBySession["s-live-idle"]).toEqual({
      inputTokens: 6,
      outputTokens: 3,
      cost: 0.006,
    });

    // 2. Active streaming turn receives background: true usage
    useSessionStore.setState({ activeSessionId: "s-live-run" });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 102,
      payload: {
        sessionId: "s-live-run",
        event: {
          type: "usage",
          tokens: { inputTokens: 3, outputTokens: 1 },
          cost: 0.003,
          background: true,
        },
      },
    });

    const runMsgs = useSessionStore.getState().messagesBySession["s-live-run"] ?? [];
    expect(runMsgs).toHaveLength(1);
    expect(runMsgs[0]?.turnMetrics?.inputTokens).toBe(50);
    expect(runMsgs[0]?.turnMetrics?.outputTokens).toBe(10);
    expect(useSessionStore.getState().usageBySession["s-live-run"]).toEqual({
      inputTokens: 3,
      outputTokens: 1,
      cost: 0.003,
    });

    // 3. Unfocused session with cached messages receives background: true usage
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 103,
      payload: {
        sessionId: "s-live-unfocused",
        event: {
          type: "usage",
          tokens: { inputTokens: 5, outputTokens: 2 },
          cost: 0.005,
          background: true,
        },
      },
    });

    expect(
      useSessionStore.getState().staleHistoryBySession["s-live-unfocused"],
    ).toBeUndefined();
    expect(useSessionStore.getState().usageBySession["s-live-unfocused"]).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      cost: 0.005,
    });
    expect(useSessionStore.getState().usage.inputTokens).toBe(14);
    expect(useSessionStore.getState().usage.outputTokens).toBe(6);
    expect(useSessionStore.getState().usage.cost).toBeCloseTo(0.014);
  });
});
