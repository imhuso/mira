// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { CommandPalette } from "../src/components/CommandPalette.tsx";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";
import { offerPermissionUndo } from "../src/store/permission-switch-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

const COMMANDS = [
  {
    id: "notification.clearLog",
    domain: "notification",
    action: "clearLog",
    kind: "command",
    description: "Clear all persisted activity log entries",
    destructive: true,
    inputSchema: { type: "object", properties: {} },
  },
  {
    id: "perf.toggle",
    domain: "perf",
    action: "toggle",
    kind: "command",
    description: "Toggle the performance HUD",
    inputSchema: { type: "object", properties: {} },
  },
];

let dispatch: ReturnType<typeof vi.spyOn>;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  useToastStore.setState({ items: [] });
  useSessionStore.setState({ connectionState: "connected" });
  vi.spyOn(getCoreClient(), "query").mockResolvedValue(COMMANDS as never);
  dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function search(text: string, description: string) {
  render(<CommandPalette open onOpenChange={() => {}} onToggleInspector={() => {}} />);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: text } });
  return (await screen.findByText(description)).closest<HTMLElement>("[cmdk-item]")!;
}

describe("Core commands in the palette", () => {
  it("shows the description, keeps the CLI form as detail, and finds a command by either", async () => {
    const row = await search("mira notification clearLog", COMMANDS[0]!.description);
    expect(row.textContent).toContain("mira notification clearLog");
    cleanup();
    expect(await search("persisted activity", COMMANDS[0]!.description)).toBeTruthy();
  });

  it("asks before a destructive command and runs it only when confirmed", async () => {
    fireEvent.click(await search("clearLog", COMMANDS[0]!.description));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(COMMANDS[0]!.description);
    expect(dispatch).not.toHaveBeenCalled();
    fireEvent.click([...dialog.querySelectorAll("button")].at(-1)!);
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({ name: "notification.clearLog", payload: {} }),
    );
  });

  it("runs nothing when the confirmation is cancelled", async () => {
    fireEvent.click(await search("clearLog", COMMANDS[0]!.description));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(dialog.querySelector("button")!);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("runs other commands at once", async () => {
    fireEvent.click(await search("perf toggle", COMMANDS[1]!.description));
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ name: "perf.toggle", payload: {} }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("copies the CLI form with the button and with Mod+Enter, without running it", async () => {
    const row = await search("clearLog", COMMANDS[0]!.description);
    fireEvent.click(row.querySelector('button[aria-label="Copy CLI"]')!);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    cleanup();

    await search("clearLog", COMMANDS[0]!.description);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText).toHaveBeenLastCalledWith("mira notification clearLog");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("withdraws the Undo of an earlier permission switch when a mode is picked here", async () => {
    const session = { id: "s1", runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1 };
    useSessionStore.setState({
      activeSessionId: "s1",
      sessions: [session],
      sessionsById: { s1: session },
    } as never);
    const onUndo = vi.fn();
    offerPermissionUndo({ message: "Permission mode: Auto", undoLabel: "Undo", onUndo });
    const offer = useToastStore.getState().items[0]!;
    const row = await search("turbo", "Auto-allow all tools and commands (safety guard still applies).");
    fireEvent.click(row);
    expect(useToastStore.getState().items.filter((t) => t.action && !t.closing)).toEqual([]);
    offer.action!.onClick();
    expect(onUndo).not.toHaveBeenCalled();
    useSessionStore.setState({ activeSessionId: null, sessions: [], sessionsById: {} });
  });
});
