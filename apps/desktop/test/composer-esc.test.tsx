// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { Composer } from "../src/components/Composer.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { requestComposerDraft } from "../src/lib/composer-focus.ts";
import { onRewindPickerRequest } from "../src/lib/rewind-picker.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const initial = useSessionStore.getState();
const stop = vi.fn(async () => {});
const openPicker = vi.fn();
let unsubscribe: () => void;
let now = 0;

function setStatus(status: "running" | "idle") {
  const session = { id: "s1", runtimeId: "pi", cwd: "/repo", status, createdAt: 1 };
  useSessionStore.setState({
    connectionState: "connected",
    activeSessionId: "s1",
    sessions: [session],
    sessionsById: { s1: session },
    messagesBySession: {
      s1: [{ id: "u1", role: "user", text: "hi", thinking: "", toolCalls: [], timestamp: 1 }],
    },
    abortOrRetract: stop,
    abortActive: stop,
  } as never);
}

function show(status: "running" | "idle") {
  setStatus(status);
  render(
    <TooltipProvider>
      <Composer />
    </TooltipProvider>,
  );
}

const editor = () => document.querySelector<HTMLElement>(".cm-content")!;

async function esc(init: Record<string, unknown> = {}) {
  fireEvent.keyDown(editor(), { key: "Escape", code: "Escape", ...init });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

// jsdom has no layout, which the editor measures after a change.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

beforeEach(() => {
  localStorage.clear();
  stop.mockClear();
  openPicker.mockClear();
  unsubscribe = onRewindPickerRequest(openPicker);
  now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(getCoreClient(), "query").mockRejectedValue(new Error("offline"));
  vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
});

afterEach(() => {
  cleanup();
  unsubscribe();
  vi.restoreAllMocks();
  useSessionStore.setState(initial, true);
});

describe("Esc in the composer", () => {
  it("shows a hint first and stops the turn on the second press", async () => {
    show("running");
    await esc();
    expect(stop).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Press Esc again to stop");
    now += 1000;
    await esc();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("does not stop on a held key, a late second press or while composing text", async () => {
    show("running");
    await esc();
    await esc({ repeat: true });
    now += 1600;
    await esc();
    expect(stop).not.toHaveBeenCalled();
    await esc({ isComposing: true, keyCode: 229 });
    expect(stop).not.toHaveBeenCalled();
  });

  it("does not open the rewind picker with a press meant to stop", async () => {
    show("running");
    await esc();
    await esc();
    act(() => setStatus("idle"));
    await esc();
    expect(openPicker).not.toHaveBeenCalled();
    await esc();
    expect(openPicker).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("puts returned messages ahead of what is being typed", async () => {
    show("running");
    act(() => requestComposerDraft("typed"));
    act(() => requestComposerDraft("queued", [], { prepend: true }));
    const text = editor().textContent ?? "";
    expect(text.indexOf("queued")).toBe(0);
    expect(text).toContain("typed");
  });
});
