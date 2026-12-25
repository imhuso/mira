// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import type { ChatMessage } from "../src/store/session/types.ts";
import {
  StreamDisclosureProvider,
  useStreamDisclosureItem,
} from "../src/components/stream/stream-disclosure-context.tsx";
import { summarizeWork } from "../src/components/stream/tool-group-helpers.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";
import {
  toggleSessionDetailed,
  useStreamDetailStore,
} from "../src/store/stream-detail-store.ts";

function Block({ id }: { readonly id: string }) {
  const { open, toggle } = useStreamDisclosureItem(id);
  return (
    <button type="button" onClick={toggle}>
      {`${id}:${open ? "open" : "closed"}`}
    </button>
  );
}

function renderSession(sessionKey: string) {
  return render(
    <StreamDisclosureProvider sessionKey={sessionKey}>
      <Block id="a" />
      <Block id="b" />
    </StreamDisclosureProvider>,
  );
}

const states = () => screen.getAllByRole("button").map((el) => el.textContent);

beforeEach(() => {
  useStreamDetailStore.setState({ sessions: {} });
  useSettingsStore.setState({ compactStream: true });
});
afterEach(cleanup);

describe("message stream detail mode", () => {
  it("opens or closes one block without touching the others", () => {
    renderSession("s1");
    fireEvent.click(screen.getByText("a:closed"));
    expect(states()).toEqual(["a:open", "b:closed"]);
    act(() => toggleSessionDetailed("s1"));
    fireEvent.click(screen.getByText("b:open"));
    expect(states()).toEqual(["a:open", "b:closed"]);
  });

  it("applies a bulk toggle to every block, including individually changed ones", () => {
    renderSession("s1");
    act(() => toggleSessionDetailed("s1"));
    fireEvent.click(screen.getByText("a:open"));
    act(() => toggleSessionDetailed("s1"));
    expect(states()).toEqual(["a:closed", "b:closed"]);
    act(() => toggleSessionDetailed("s1"));
    expect(states()).toEqual(["a:open", "b:open"]);
  });

  it("keeps state across unmounts and leaves other sessions on the default", () => {
    renderSession("s1");
    fireEvent.click(screen.getByText("b:closed"));
    cleanup();
    renderSession("s1");
    expect(states()).toEqual(["a:closed", "b:open"]);
    cleanup();
    act(() => toggleSessionDetailed("s1"));
    renderSession("s2");
    expect(states()).toEqual(["a:closed", "b:closed"]);
  });

  it("follows the default setting until the session is toggled", () => {
    renderSession("s1");
    act(() => useSettingsStore.setState({ compactStream: false }));
    expect(states()).toEqual(["a:open", "b:open"]);
  });
});

describe("bulk toggle on message blocks", () => {
  const base = { timestamp: 1, toolCalls: [], changedFiles: [], thinking: "", status: "done" };
  const item = (id: string) => ({
    id, kind: "agent.result", title: id, name: id, agentId: id, sourceId: id, status: "completed", body: `body ${id}`,
  });
  const cases: readonly [string, object, boolean][] = [
    ["compaction", { role: "assistant", text: "", compaction: { automatic: false, summary: "sum" } }, true],
    ["model fallback", { role: "assistant", text: "", modelFallback: { from: "a/x", to: "b/y", reason: "503", count: 1 } }, true],
    ["single report", { role: "user", text: "r", source: "inbox", inboxMeta: { mergedCount: 1, items: [item("one")] } }, true],
    ["merged report", { role: "user", text: "r", source: "inbox", inboxMeta: { mergedCount: 2, items: [item("one"), item("two")] } }, true],
    ["error details", { role: "assistant", text: "", status: "error", error: "503 upstream overloaded" }, false],
  ];

  it.each(cases)("%s", (_name, fields, opensInDetailed) => {
    const message = { ...base, id: "m1", ...fields } as unknown as ChatMessage;
    const { container } = render(
      <TooltipProvider>
        <StreamDisclosureProvider sessionKey="s1">
          <MessageBody message={message} hasAvailableModel textSizeClass="" />
        </StreamDisclosureProvider>
      </TooltipProvider>,
    );
    const open = () =>
      [...container.querySelectorAll("button[aria-expanded]")].map(
        (el) => el.getAttribute("aria-expanded") === "true",
      );
    expect(open().length).toBeGreaterThan(0);
    expect(open()).not.toContain(true);

    fireEvent.click(container.querySelector("button[aria-expanded]")!);
    expect(open()[0]).toBe(true);
    act(() => toggleSessionDetailed("s1"));
    expect(open()[0]).toBe(true);
    if (opensInDetailed) expect(open()).not.toContain(false);

    act(() => toggleSessionDetailed("s1"));
    expect(open()).not.toContain(true);
    act(() => toggleSessionDetailed("s1"));
    expect(open()[0]).toBe(opensInDetailed);
  });
});

it("keeps a merged report with a failed member open so its recovery actions stay reachable", () => {
  const item = (id: string, status: string) => ({
    id, kind: "agent.result", title: id, name: id, agentId: id, sourceId: id, status, body: id,
  });
  const message = {
    id: "m1", role: "user", source: "inbox", text: "r", timestamp: 1, toolCalls: [], changedFiles: [],
    thinking: "", status: "done",
    inboxMeta: { mergedCount: 2, items: [item("one", "completed"), item("two", "failed")] },
  } as unknown as ChatMessage;
  const { container } = render(
    <TooltipProvider>
      <StreamDisclosureProvider sessionKey="s1">
        <MessageBody message={message} hasAvailableModel textSizeClass="" />
      </StreamDisclosureProvider>
    </TooltipProvider>,
  );
  const header = container.querySelector("button[aria-expanded]")!;
  expect(header.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(header);
  expect(header.getAttribute("aria-expanded")).toBe("false");
});

describe("summarizeWork", () => {
  const tool = (id: string, name: string, input: unknown) =>
    ({ id, name, input, status: "done" }) as const;

  it("counts distinct files, folds the tail into other steps, and skips subagents", () => {
    const edit = { path: "/r/a.ts", oldText: "1", newText: "2" };
    expect(
      summarizeWork(
        [
          tool("1", "edit", edit),
          tool("2", "edit", edit),
          tool("3", "bash", { command: "ls" }),
          tool("4", "web_search", { query: "x" }),
          tool("5", "grep", { pattern: "x" }),
          tool("6", "read", { path: "/r/b.ts" }),
          tool("7", "task", { tasks: [] }),
        ],
        "/r",
      ),
    ).toEqual([
      { kind: "edit", count: 1 },
      { kind: "bash", count: 1 },
      { kind: "web", count: 1 },
      { kind: "other", count: 2 },
    ]);
  });
});
