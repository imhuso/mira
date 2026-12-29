// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { RecentSessionSwitcher } from "../src/components/RecentSessionSwitcher.tsx";
import { DEFAULT_KEYBINDINGS, matchesKeybindingEvent } from "../src/lib/keybindings.ts";
import { useKeybindingsStore } from "../src/store/keybindings-store.ts";
import {
  getCoreClient,
  useSessionStore,
  type SessionSummary,
} from "../src/store/session-store.ts";

const thread = (id: string, extra: Partial<SessionSummary> = {}) =>
  ({
    id,
    title: `Thread ${id}`,
    cwd: `/tmp/${id}`,
    status: "idle",
    createdAt: Date.now(),
    ...extra,
  }) as SessionSummary;

const active = () => useSessionStore.getState().activeSessionId;
const open = (id: string) => act(() => useSessionStore.setState({ activeSessionId: id }));
/** Views the threads in order, so the last one is the current thread. */
const view = (...ids: string[]) => ids.forEach(open);

const tab = (init: KeyboardEventInit = {}, target: Element = document.body) => {
  const event = new KeyboardEvent("keydown", {
    key: "e",
    code: "KeyE",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => void target.dispatchEvent(event));
  return event;
};
const release = () => fireEvent.keyUp(document.body, { key: "Control" });
const press = (init: KeyboardEventInit = {}) => {
  tab(init);
  release();
};
/** The selected row's title; the rest of its text is time and project. */
const selected = () =>
  screen.getByRole("option", { selected: true }).textContent?.match(/^Thread \w/)?.[0];
const showList = () => act(() => vi.advanceTimersByTime(200));

let query: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  query = vi.spyOn(getCoreClient(), "query").mockResolvedValue({ messages: [] } as never);
  vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
  useKeybindingsStore.setState({ bindings: { ...DEFAULT_KEYBINDINGS } });
  useSessionStore.setState({
    activeSessionId: null,
    sessions: [thread("a"), thread("b"), thread("c")],
    sessionTitles: {},
  });
  render(<RecentSessionSwitcher />);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("switching to recent threads", () => {
  it("toggles between the current and the previously viewed thread", () => {
    view("c", "a", "b");
    press();
    expect(active()).toBe("a");
    expect(useSessionStore.getState().cwd).toBe("/tmp/a");
    press();
    expect(active()).toBe("b");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("steps while the modifier is held, reverses with Shift, and switches on release only", () => {
    view("a", "b", "c");
    query.mockClear();
    tab();
    showList();
    expect(selected()).toBe("Thread b");
    tab();
    expect(selected()).toBe("Thread a");
    tab({ shiftKey: true });
    expect(selected()).toBe("Thread b");
    tab();
    expect(active()).toBe("c");
    expect(query).not.toHaveBeenCalled();
    release();
    expect(active()).toBe("a");
    expect(screen.queryByRole("listbox")).toBeNull();
    // The thread passed over on the way keeps its place behind the one left.
    press();
    expect(active()).toBe("c");
  });

  it("switches when the release was never delivered but the modifier is up", () => {
    view("a", "b");
    tab();
    fireEvent.mouseMove(document.body, { ctrlKey: false });
    expect(active()).toBe("a");
  });

  it.each([
    ["Escape", () => fireEvent.keyDown(document.body, { key: "Escape", ctrlKey: true })],
    ["window blur", () => fireEvent.blur(window)],
  ])("cancels on %s", (_, cancel) => {
    view("a", "b");
    tab();
    showList();
    act(() => void cancel());
    release();
    expect(active()).toBe("b");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("skips archived, deleted, closed, child and empty draft threads", () => {
    useSessionStore.setState({
      sessions: [
        thread("a"),
        thread("archived"),
        thread("closed"),
        thread("child"),
        thread("empty"),
        thread("deleted"),
        thread("b"),
      ],
    });
    view("a", "archived", "closed", "child", "empty", "deleted", "pending-1", "b");
    act(() =>
      useSessionStore.setState({
        sessions: [
          thread("a"),
          thread("archived", { archived: true }),
          thread("closed", { status: "disposed" }),
          thread("child", { parentSessionId: "a" }),
          thread("empty", { title: undefined }),
          thread("b"),
        ],
      }),
    );
    press();
    expect(active()).toBe("a");
  });

  it("does nothing with a single thread", () => {
    useSessionStore.setState({ sessions: [thread("a")] });
    view("a");
    tab();
    showList();
    expect(screen.queryByRole("listbox")).toBeNull();
    release();
    expect(active()).toBe("a");
  });

  it("ignores composition, the key without the modifier, and open dialogs", () => {
    view("a", "b");
    const composing = tab({ isComposing: true });
    const plain = tab({ ctrlKey: false });
    const effort = tab({ ctrlKey: false, shiftKey: true });
    const dialog = document.body.appendChild(document.createElement("div"));
    dialog.setAttribute("aria-modal", "true");
    const inDialog = tab({}, dialog);
    release();
    dialog.remove();
    expect([composing, plain, effort, inDialog].map((e) => e.defaultPrevented)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(active()).toBe("b");
  });

  it("works from a text field before the field sees the key", () => {
    view("a", "b");
    const input = document.body.appendChild(document.createElement("textarea"));
    const seen = vi.fn();
    input.addEventListener("keydown", seen);
    tab({}, input);
    release();
    input.remove();
    expect(seen).not.toHaveBeenCalled();
    expect(active()).toBe("a");
  });

  it("takes Shift+E and the arrows while the list is open, and only then", () => {
    view("a", "b", "c");
    const reverse = { shiftKey: true };
    const toggled = vi.fn();
    const listener = (e: KeyboardEvent) => {
      if (matchesKeybindingEvent(e, DEFAULT_KEYBINDINGS.toggleStreamDetail)) toggled();
    };
    window.addEventListener("keydown", listener);
    expect(tab(reverse).defaultPrevented).toBe(false);
    expect(toggled).toHaveBeenCalledTimes(1);
    tab();
    showList();
    tab(reverse);
    expect(selected()).toContain("Thread c");
    tab({ key: "ArrowDown", code: "ArrowDown" });
    expect(selected()).toContain("Thread b");
    tab({ key: "ArrowUp", code: "ArrowUp" });
    expect(selected()).toContain("Thread c");
    expect(toggled).toHaveBeenCalledTimes(1);
    window.removeEventListener("keydown", listener);
  });

  it("selects on pointer movement only and switches once on click", () => {
    view("a", "b", "c");
    tab();
    showList();
    const row = screen.getByRole("option", { name: /Thread a/ });
    // The list appearing under a resting pointer is not a choice.
    fireEvent.mouseEnter(row, { ctrlKey: true });
    fireEvent.mouseOver(row, { ctrlKey: true });
    expect(selected()).toContain("Thread b");
    fireEvent.mouseMove(row, { ctrlKey: true });
    expect(selected()).toContain("Thread a");
    const select = vi.spyOn(useSessionStore.getState(), "selectSession");
    useSessionStore.setState({ selectSession: select as never });
    fireEvent.click(row, { ctrlKey: true });
    release();
    expect(select.mock.calls).toEqual([["a"]]);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("cancels on a click outside the list", () => {
    view("a", "b");
    tab();
    showList();
    fireEvent.mouseDown(screen.getByRole("dialog"), { ctrlKey: true });
    release();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(active()).toBe("b");
  });

  it("follows a rebound shortcut and its modifier", () => {
    view("a", "b", "c");
    useKeybindingsStore.setState({ bindings: { ...DEFAULT_KEYBINDINGS, recentSession: "Alt+J" } });
    press();
    expect(active()).toBe("c");
    fireEvent.keyDown(document.body, { key: "j", code: "KeyJ", altKey: true });
    fireEvent.keyDown(document.body, { key: "j", code: "KeyJ", altKey: true });
    expect(active()).toBe("c");
    fireEvent.keyUp(document.body, { key: "Alt" });
    expect(active()).toBe("a");
  });
});
