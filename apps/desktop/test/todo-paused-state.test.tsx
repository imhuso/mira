// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { Composer } from "../src/components/Composer.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const initial = useSessionStore.getState();
const items = [
  { id: "1", text: "Read", status: "done" },
  { id: "2", text: "Build", status: "active" },
  { id: "3", text: "Test", status: "pending" },
] as const;

function setSession(status: "running" | "idle", activity?: { state: string }) {
  const session = { id: "s1", runtimeId: "pi", cwd: "/repo", status, activity, createdAt: 1 };
  useSessionStore.setState({
    connectionState: "connected",
    activeSessionId: "s1",
    sessions: [session],
    sessionsById: { s1: session },
    messagesBySession: {
      s1: [{ id: "u1", role: "user", text: "hi", thinking: "", toolCalls: [], timestamp: 1 }],
    },
  } as never);
}

async function show(status: "running" | "idle", activity?: { state: string }) {
  setSession(status, activity);
  render(
    <TooltipProvider>
      <Composer />
    </TooltipProvider>,
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

const bar = () => document.querySelector<HTMLElement>('[data-testid="session-todo-bar"]')!;
const header = () => bar().querySelector<HTMLElement>("button[aria-expanded]")!;
const row = () => bar().querySelector<HTMLElement>('li[data-todo-id="2"]')!;
const segment = () => bar().querySelector<HTMLElement>('[data-todo-seg="active"]')!;

function expectWorking() {
  expect(header().querySelector(".status-arc-spin")).not.toBeNull();
  expect(row().querySelector(".status-arc-spin")).not.toBeNull();
  expect(segment().classList.contains("todo-seg-active")).toBe(true);
  expect(bar().querySelector('[aria-label="Paused"]')).toBeNull();
}

function expectPaused() {
  expect(bar().querySelector(".status-arc-spin, .todo-seg-active")).toBeNull();
  for (const button of [header(), row().querySelector("button")!]) {
    expect(button.querySelector('[aria-label="Paused"]')).not.toBeNull();
    const describedBy = button.getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)?.textContent).toBe("Paused");
  }
  const pending = bar().querySelector<HTMLElement>('[data-todo-seg="pending"]')!;
  expect(segment().className).not.toBe(pending.className);
  expect(row().dataset.todoStatus).toBe("active");
}

// jsdom has no layout, which the editor measures after a change.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(getCoreClient(), "query").mockImplementation((async ({ name }: { name: string }) => {
    if (name === "session.todo") return { items };
    throw new Error("offline");
  }) as never);
  vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSessionStore.setState(initial, true);
});

describe("to-do in progress when the session stops", () => {
  it("shows paused instead of moving, and spins again when the session resumes", async () => {
    await show("idle");
    expectPaused();
    act(() => setSession("running"));
    expectWorking();
    act(() => setSession("idle"));
    expectPaused();
    expect(getCoreClient().dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "session.todo.update" }),
    );
  });

  it("keeps spinning while the session waits for its subagents", async () => {
    await show("idle", { state: "waiting_agents" });
    expectWorking();
  });
});
