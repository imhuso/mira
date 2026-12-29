// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadFind, type ThreadFindProps } from "../src/components/stream/ThreadFind.tsx";
import {
  findMatches,
  indexOfMatch,
  initialMatch,
  stepMatch,
} from "../src/components/stream/thread-find.ts";
import type { ChatMessage } from "../src/store/session-store.ts";
import { useStreamDetailStore } from "../src/store/stream-detail-store.ts";

function message(id: string, patch: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    role: "assistant",
    text: "",
    thinking: "",
    toolCalls: [],
    status: "done",
    ...patch,
  } as ChatMessage;
}

describe("findMatches", () => {
  it("finds text inside collapsed blocks and names what to open", () => {
    const reply = message("a", {
      segments: [
        { kind: "thinking", id: "th", text: "needle in thought" },
        { kind: "tools", id: "tg", toolIds: ["t1"] },
      ],
      toolCalls: [
        { id: "t1", name: "bash", input: { command: "grep needle" }, output: "ok", status: "done" },
      ],
    });
    expect(findMatches([reply], "needle").map((m) => [m.unitId, m.open])).toEqual([
      ["th", ["work:th", "th"]],
      ["t1", ["work:th", "tool:t1"]],
    ]);
  });

  it("matches literally and ignores case", () => {
    const user = message("u", { role: "user", text: "A.*B a.*b axxb (x) 中文[1]" });
    expect(findMatches([user], "a.*b")).toHaveLength(2);
    expect(findMatches([user], "(X)")).toHaveLength(1);
    expect(findMatches([user], "中文[1]")).toHaveLength(1);
    expect(findMatches([user], "   ")).toHaveLength(0);
  });

  it("does not match system notices or markdown link targets", () => {
    const notice = message("n", { role: "user", source: "system", text: "needle" });
    const reply = message("a", { text: "[docs](https://needle.test)" });
    expect(findMatches([notice, reply], "needle")).toEqual([]);
  });

  it("keeps the current match while text streams in and history is prepended", () => {
    const first = message("a", { text: "needle one needle", status: "streaming" });
    const current = findMatches([first], "needle")[1]!;
    const grown = { ...first, text: "needle one needle two needle" };
    const later = findMatches([message("old", { text: "needle" }), grown], "needle");
    expect(later).toHaveLength(4);
    expect(indexOfMatch(later, current)).toBe(2);
  });

  it("wraps at both ends and starts from the reading position", () => {
    expect(stepMatch(3, 2, 1)).toBe(0);
    expect(stepMatch(3, 0, -1)).toBe(2);
    expect(stepMatch(0, -1, 1)).toBe(-1);
    const messages = [message("a", { text: "x" }), message("b", { text: "x" }), message("c")];
    const matches = findMatches(messages, "x");
    expect(initialMatch(messages, matches, 1)?.messageId).toBe("b");
    expect(initialMatch(messages, matches, 2)?.messageId).toBe("b");
  });
});

describe("ThreadFind", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const props = (patch: Partial<ThreadFindProps> = {}): ThreadFindProps => ({
    sessionKey: "s",
    messages: [message("u", { role: "user", text: "needle" })],
    scrollerRef: createRef<HTMLDivElement>(),
    firstVisibleIndex: () => 0,
    onJump: () => {},
    hasOlder: false,
    loadingOlder: false,
    earliestSeq: undefined,
    onLoadOlder: () => {},
    ...patch,
  });

  const search = (query: string) => {
    fireEvent.keyDown(window, { key: "f", code: "KeyF", metaKey: true, ctrlKey: false });
    if (!screen.queryByRole("search")) {
      fireEvent.keyDown(window, { key: "f", code: "KeyF", ctrlKey: true });
    }
    fireEvent.change(screen.getByRole("textbox"), { target: { value: query } });
    act(() => void vi.advanceTimersByTime(200));
  };

  it("opens the collapsed block of the match and returns focus on Escape", () => {
    const before = document.body.appendChild(document.createElement("button"));
    before.focus();
    render(<ThreadFind {...props()} />);
    search("needle");
    expect(useStreamDetailStore.getState().sessions.s?.items["user:u"]).toBe(true);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(before);
    before.remove();
  });

  it("reads older pages one at a time and stops when a page fails", () => {
    const onLoadOlder = vi.fn();
    const paging = props({ hasOlder: true, earliestSeq: 50, onLoadOlder });
    const view = render(<ThreadFind {...paging} />);
    search("needle");
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    view.rerender(<ThreadFind {...paging} loadingOlder />);
    view.rerender(<ThreadFind {...paging} earliestSeq={20} />);
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    view.rerender(<ThreadFind {...paging} earliestSeq={20} loadingOlder />);
    view.rerender(<ThreadFind {...paging} earliestSeq={20} />);
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("status").querySelector("button")!);
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
  });

  it("leaves the shortcut to places that already handled it", () => {
    render(<ThreadFind {...props()} />);
    const event = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
      cancelable: true,
    });
    event.preventDefault();
    act(() => void window.dispatchEvent(event));
    expect(screen.queryByRole("search")).toBeNull();
  });
});
