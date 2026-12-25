// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { i18n } from "../src/i18n/index.ts";
import { resolveToolPresentation } from "../src/lib/tool-presentation.ts";
import { reconstructFromHistoryEvents } from "../src/store/session/stream-reducers.ts";
import type { ChatMessage } from "../src/store/session/types.ts";
import { useSessionStore } from "../src/store/session-store.ts";

const original = useSessionStore.getState();
const START = 1_000_000;

function turn(patch: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "a1",
    role: "assistant",
    text: "",
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "streaming",
    // Status-like events already arrived: they are not model output.
    hasEvent: true,
    timestamp: START,
    ...patch,
  };
}

const view = (message: ChatMessage, hasPendingApproval = false) => (
  <MessageBody
    message={message}
    textSizeClass=""
    cwd="/tmp"
    hasPendingApproval={hasPendingApproval}
  />
);

const notice = () => screen.queryByRole("button", { name: i18n.t("stream.stopAll") });
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe("model wait indicator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    useSessionStore.setState({ activeSessionId: "s1", messagesBySession: {} });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useSessionStore.setState(original, true);
  });

  it("shows the live wait and both actions past the threshold, until first output", () => {
    const { rerender } = render(view(turn()));
    expect(notice()).toBeNull();
    advance(15_000);
    expect(notice()).not.toBeNull();
    expect(screen.queryByRole("button", { name: i18n.t("stream.retry") })).not.toBeNull();
    expect(screen.queryByText("0:15")).not.toBeNull();
    advance(1_000);
    expect(screen.queryByText("0:16")).not.toBeNull();
    rerender(view(turn({ thinking: "  \n" })));
    expect(notice()).not.toBeNull();
    rerender(view(turn({ text: "hi" })));
    expect(notice()).toBeNull();
  });

  it("measures from the turn timestamp, not from mount", () => {
    vi.setSystemTime(START + 67_000);
    render(view(turn()));
    expect(screen.queryByText("1:07")).not.toBeNull();
  });

  it("stays hidden while an approval, a tool or compaction is in progress", () => {
    vi.setSystemTime(START + 60_000);
    const approval = render(view(turn(), true));
    expect(notice()).toBeNull();
    approval.unmount();

    const tool = render(
      view(turn({ toolCalls: [{ id: "t", name: "bash", input: {}, status: "running" }] })),
    );
    expect(notice()).toBeNull();
    tool.unmount();

    useSessionStore.setState({
      messagesBySession: { s1: [turn({ id: "c1", compaction: {} })] },
    });
    render(view(turn()));
    expect(notice()).toBeNull();
  });

  it("stop all dispatches a cascading abort including background jobs", async () => {
    const abortSession = vi.fn(async () => {});
    useSessionStore.setState({ abortSession });
    vi.setSystemTime(START + 20_000);
    render(view(turn()));
    await act(async () => {
      fireEvent.click(notice()!);
    });
    expect(abortSession).toHaveBeenCalledWith("s1", {
      cascade: true,
      jobs: true,
      throwOnError: true,
    });
  });

  it("is restored for a running turn that only has the user message in history", () => {
    const { messages } = reconstructFromHistoryEvents(
      "s1",
      [{ type: "session.user_prompt", timestamp: START, payload: { text: "hi" } }] as never,
      { sessionRunning: true },
    );
    expect(messages).toHaveLength(2);
    vi.setSystemTime(START + 20_000);
    render(view(messages[1]!));
    expect(screen.queryByText("0:20")).not.toBeNull();
  });

  it("summarizes stop_work calls", () => {
    const summary = (input: unknown) =>
      resolveToolPresentation("stop_work", input, { locale: i18n.language, t: i18n.t })
        ?.summary;
    expect(summary({ all: true })).toBe(i18n.t("stream.stopWorkAll"));
    expect(summary({ targets: ["a", "b"] })).toBe(
      i18n.t("stream.stopWorkTargets", { count: 2 }),
    );
  });
});
