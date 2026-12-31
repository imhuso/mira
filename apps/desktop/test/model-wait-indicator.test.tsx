// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { i18n } from "../src/i18n/index.ts";
import { resolveToolPresentation } from "../src/lib/tool-presentation.ts";
import { reconstructFromHistoryEvents } from "../src/store/session/stream-reducers.ts";
import type { ChatMessage } from "../src/store/session/types.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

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

  describe("after the turn already produced output", () => {
    const waiting = () => screen.queryByText(i18n.t("stream.noNewOutput"), { exact: false });
    const tool = (patch: object = {}) => ({
      id: "t",
      name: "bash",
      input: {},
      status: "done" as const,
      startedAt: START - 5_000,
      endedAt: START,
      ...patch,
    });
    const afterTool = (patch: Partial<ChatMessage> = {}) =>
      turn({
        toolCalls: [tool()],
        segments: [{ kind: "tools", id: "g", toolIds: ["t"] }],
        ...patch,
      });

    it("shows how long nothing new arrived, without a retry that would drop the work", () => {
      const { rerender } = render(view(afterTool()));
      advance(14_000);
      expect(waiting()).toBeNull();
      advance(1_000);
      expect(waiting()).not.toBeNull();
      advance(89_000);
      expect(screen.queryByText("1:44")).not.toBeNull();
      expect(screen.queryByRole("button", { name: i18n.t("stream.retry") })).toBeNull();

      // Usage or model events are not output and must not restart the clock.
      rerender(view(afterTool({ servedModel: "x/y" })));
      expect(screen.queryByText("1:44")).not.toBeNull();

      rerender(view(afterTool({ thinking: "next" })));
      expect(waiting()).toBeNull();
      advance(15_000);
      expect(screen.queryByText("0:15")).not.toBeNull();
    });

    it("measures from the last finished step when the session is opened later", () => {
      vi.setSystemTime(START + 67_000);
      render(view(afterTool()));
      expect(screen.queryByText("1:07")).not.toBeNull();
    });

    it("also covers text or thinking that stops midway", () => {
      render(view(turn({ text: "hi", segments: [{ kind: "text", id: "x", text: "hi" }] })));
      advance(15_000);
      expect(waiting()).not.toBeNull();
    });

    it("stays hidden while a tool, an approval, a retry or agents hold the turn", () => {
      const running = render(
        view(afterTool({ toolCalls: [tool({ status: "running", endedAt: undefined })] })),
      );
      advance(60_000);
      expect(waiting()).toBeNull();
      // The wait for the model starts only once the tool is done.
      running.rerender(view(afterTool({ toolCalls: [tool({ endedAt: START + 60_000 })] })));
      expect(waiting()).toBeNull();
      advance(15_000);
      expect(waiting()).not.toBeNull();
      running.rerender(view(afterTool({ status: "done" })));
      expect(waiting()).toBeNull();
      running.unmount();

      const approval = render(view(afterTool(), true));
      expect(waiting()).toBeNull();
      approval.unmount();

      useSessionStore.setState({ retryBySession: { s1: { attempt: 1, startedAt: START } } });
      const retry = render(view(afterTool()));
      expect(waiting()).toBeNull();
      retry.unmount();

      useSessionStore.setState({
        retryBySession: {},
        sessionsById: {
          s1: { id: "s1", activity: { state: "waiting_agents", since: 1, lastEventAt: 1 } },
        } as never,
      });
      render(view(afterTool()));
      expect(waiting()).toBeNull();
    });
  });

  describe("stop all", () => {
    const stopOptions = { cascade: true, jobs: true, throwOnError: true };
    const agent = (id: string, parentSessionId: string, status: string) => ({
      id,
      parentSessionId,
      childSessionId: `child-${id}`,
      status,
    });
    const job = (id: string, sessionId: string, patch: object = {}) => ({
      id,
      sessionId,
      kind: "job",
      status: "running",
      ...patch,
    });

    async function clickStopAll(query: (name: string) => Promise<unknown>) {
      const abortSession = vi.fn(async () => []);
      vi.spyOn(getCoreClient(), "query").mockImplementation(((q: { name: string }) =>
        query(q.name)) as never);
      useSessionStore.setState({ abortSession });
      vi.setSystemTime(START + 20_000);
      render(view(turn()));
      await act(async () => {
        fireEvent.click(notice()!);
      });
      return abortSession;
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("stops at once when nothing else is running", async () => {
      const abortSession = await clickStopAll(async (name) =>
        name === "session.jobs" ? { jobs: [job("j1", "other")] } : [agent("a", "s1", "idle")],
      );
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(abortSession).toHaveBeenCalledWith("s1", stopOptions);
    });

    it("lists the subagents and jobs of the session tree and stops only after confirming", async () => {
      const abortSession = await clickStopAll(async (name) =>
        name === "session.jobs"
          ? {
              jobs: [
                job("j1", "s1"),
                job("j2", "child-a"),
                job("j3", "child-b"),
                job("finished", "s1", { status: "done" }),
                job("service", "s1", { kind: "service", status: "ready" }),
                job("elsewhere", "other"),
              ],
            }
          : [
              agent("a", "s1", "running"),
              agent("b", "child-a", "queued"),
              agent("c", "s1", "idle"),
              agent("d", "other", "running"),
            ],
      );
      const dialog = within(screen.getByRole("alertdialog"));
      expect(dialog.getByText(i18n.t("stream.stopAllAgents", { count: 2 }))).toBeTruthy();
      expect(dialog.getByText(i18n.t("stream.stopAllJobs", { count: 3 }))).toBeTruthy();
      expect(abortSession).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(dialog.getByRole("button", { name: i18n.t("stream.stopAll") }));
      });
      expect(abortSession).toHaveBeenCalledTimes(1);
      expect(abortSession).toHaveBeenCalledWith("s1", stopOptions);
    });

    it("still asks when Core does not report the numbers in time", async () => {
      const abortSession = await clickStopAll(() => new Promise(() => {}));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByRole("alertdialog").textContent).toContain(
        i18n.t("stream.stopAllConfirmUnknown"),
      );
      expect(abortSession).not.toHaveBeenCalled();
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
