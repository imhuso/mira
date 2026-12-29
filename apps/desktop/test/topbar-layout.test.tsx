// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { TopbarControls } from "../src/components/topbar/TopbarControls.tsx";
import type { TopbarControlsProps } from "../src/components/topbar/topbar-types.ts";
import { TopbarCustomizeDialog } from "../src/components/topbar/TopbarCustomizeDialog.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { type AutomationView, useAutomationsStore } from "../src/store/automations-store.ts";
import { usePluginAppsStore } from "../src/store/plugin-apps-store.ts";
import { usePowerStore } from "../src/store/power-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import {
  moveTopbarControl,
  registerCoreTopbarBridge,
  resolveTopbarLayout,
  type TopbarLayout,
  useTopbarStore,
} from "../src/store/topbar-store.ts";

const PAGE = { id: "demo.board", title: "Demo board", scope: "project" };

function props(patch: Partial<TopbarControlsProps> = {}): TopbarControlsProps {
  return {
    isSecretarySession: false,
    sessionId: null,
    streamSessionId: "s1",
    noteEditing: false,
    onNoteEditingChange: () => {},
    openInTarget: null,
    issuesAvailable: true,
    issuesActive: false,
    onIssuesAction: () => {},
    pluginPages: [PAGE],
    activePluginPageId: null,
    inspectorOpen: false,
    onPluginPageAction: () => {},
    ...patch,
  };
}

function renderBar(patch?: Partial<TopbarControlsProps>) {
  return render(
    <TooltipProvider>
      <TopbarControls {...props(patch)} />
      <TopbarCustomizeDialog />
    </TooltipProvider>,
  );
}

const barButtons = () =>
  screen.getAllByRole("button").map((el) => el.getAttribute("aria-label") ?? "");

async function openMenu(): Promise<string[]> {
  fireEvent.keyDown(screen.getByTestId("topbar-overflow-menu"), { key: "Enter" });
  const menu = await screen.findByRole("menu");
  return within(menu)
    .getAllByRole("menuitem")
    .map((el) => el.textContent ?? "");
}

const rows = (zone: string) =>
  [...screen.getByRole("group", { name: zone }).querySelectorAll("[data-sort-row]")].map((el) =>
    el.getAttribute("data-sort-row"),
  );

describe("top bar layout rules", () => {
  it("adds controls the user never placed at the end and keeps ids it does not know", () => {
    const stored = { bar: ["page:gone", "power"], menu: ["issues"] };
    const { bar, menu } = resolveTopbarLayout(stored, ["new"], true);
    expect(bar.slice(0, 2)).toEqual(["page:gone", "power"]);
    expect(bar).toContain("automations");
    expect(bar).not.toContain("issues");
    expect(menu[0]).toBe("issues");
    expect(menu.at(-1)).toBe("page:new");
  });

  it("moves relative to what is on screen, leaving hidden ids where they are", () => {
    const layout = { bar: ["a", "gone", "b", "c"], menu: ["m"] };
    const visible = new Set(["a", "b", "c", "m"]);
    expect(moveTopbarControl(layout, visible, "c", "bar", 1).bar).toEqual(["a", "gone", "c", "b"]);
    expect(moveTopbarControl(layout, visible, "a", "menu", 0)).toEqual({
      bar: ["gone", "b", "c"],
      menu: ["a", "m"],
    });
    expect(moveTopbarControl(layout, visible, "m", "bar", Number.POSITIVE_INFINITY)).toEqual({
      bar: ["a", "gone", "b", "c", "m"],
      menu: [],
    });
  });
});

describe("customizable top bar", () => {
  const written: (TopbarLayout | null)[] = [];

  beforeAll(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  beforeEach(() => {
    written.length = 0;
    registerCoreTopbarBridge((layout) => written.push(layout));
    useSessionStore.setState({ connectionState: "disconnected", activeSessionId: null, sessions: [] });
    usePluginAppsStore.setState({ pages: [PAGE] } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    registerCoreTopbarBridge(null);
    useTopbarStore.setState({ stored: null, customizeOpen: false });
    useAutomationsStore.setState({ automations: [], runningIds: [] });
    usePowerStore.setState(usePowerStore.getInitialState());
    localStorage.clear();
  });

  it("keeps automations in the bar by default and everything else reachable in the menu", async () => {
    renderBar();
    await screen.findByRole("button", { name: "Automations" });
    expect(barButtons()).toEqual(["Expand all steps", "Issues", "Automations", "More actions"]);
    expect(await openMenu()).toEqual([
      "Hosting…",
      "Prevent computer sleep while tasks run",
      "Demo board",
      "Customize top bar…",
    ]);
  });

  it("shows each control in one place, in the user's order", async () => {
    useTopbarStore.setState({
      stored: { bar: ["page:demo.board", "power", "issues"], menu: ["automations", "streamDetail"] },
    });
    const onPluginPageAction = vi.fn();
    renderBar({ onPluginPageAction });
    expect(barButtons()).toEqual(["Demo board", "Running & Sleep", "Issues", "More actions"]);
    fireEvent.click(screen.getByRole("button", { name: "Demo board" }));
    expect(onPluginPageAction.mock.calls[0]![0]).toBe("demo.board");
    expect((await openMenu()).slice(0, 2)).toEqual(["Automations", "Expand all steps"]);
  });

  it("still shows a tucked-away control while it runs or needs the user", async () => {
    useTopbarStore.setState({ stored: { bar: [], menu: ["automations", "power"] } });
    renderBar();
    await act(async () => {
      await import("../src/components/AutomationQuickControl.tsx");
    });
    expect(screen.queryByRole("button", { name: "Automations" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Running & Sleep" })).toBeNull();

    act(() => {
      useAutomationsStore.setState({
        automations: [
          {
            id: "a1",
            name: "Patrol",
            enabled: true,
            scope: { kind: "global" },
            trigger: { kind: "manual" },
            action: { kind: "prompt", prompt: "hi" },
            state: { consecutiveFailures: 0 },
          } as AutomationView,
        ],
        runningIds: ["a1"],
      });
      usePowerStore.setState((s) => ({ snapshot: { ...s.snapshot, state: "holding" } }));
    });
    expect(await screen.findByRole("button", { name: "Automations" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Running & Sleep" })).toBeTruthy();
  });

  it("is arranged from the menu with the keyboard, applied at once, and can be reset", async () => {
    renderBar();
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Customize top bar…" }));
    await screen.findByRole("dialog");

    const row = (id: string) => document.querySelector<HTMLElement>(`[data-sort-row="${id}"]`)!;
    row("automations").focus();
    fireEvent.keyDown(row("automations"), { key: "ArrowUp" });
    expect(rows("In the top bar")).toEqual(["streamDetail", "automations", "issues", "team"]);
    expect(document.activeElement).toBe(row("automations"));

    const toggle = () => screen.getByRole("switch", { name: "Demo board: keep in the top bar" });
    toggle().focus();
    fireEvent.click(toggle());
    expect(rows("In the top bar").at(-1)).toBe("page:demo.board");
    expect(rows("Behind “⋯”")).toEqual(["hosting", "power", "note"]);
    expect(document.activeElement).toBe(toggle());
    expect(written.at(-1)).toEqual(useTopbarStore.getState().stored);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(written.at(-1)).toBeNull();
    expect(rows("Behind “⋯”")).toContain("page:demo.board");

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("topbar-overflow-menu")),
    );
  });

  it("moves a row to another zone by dragging, and a cancelled drag changes nothing", () => {
    useTopbarStore.setState({ customizeOpen: true });
    renderBar();
    const rect = (top: number, bottom: number) =>
      ({ left: 0, right: 300, top, bottom, height: bottom - top, width: 300 }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const zone = this.getAttribute("aria-label");
      if (zone === "In the top bar") return rect(0, 200);
      if (zone === "Behind “⋯”") return rect(220, 400);
      const at = rows("Behind “⋯”").indexOf(this.getAttribute("data-sort-row"));
      return at < 0 ? rect(0, 0) : rect(240 + at * 28, 268 + at * 28);
    });
    const drag = (end: "pointerup" | "pointercancel") => {
      const row = document.querySelector('[data-sort-row="issues"]')!;
      fireEvent(row, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 60 }));
      fireEvent(window, new MouseEvent("pointermove", { clientX: 10, clientY: 270 }));
      fireEvent(window, new MouseEvent(end, { clientX: 10, clientY: 270 }));
    };
    drag("pointercancel");
    expect(written).toEqual([]);
    drag("pointerup");
    expect(rows("Behind “⋯”")).toEqual(["hosting", "issues", "power", "note", "page:demo.board"]);
    expect(rows("In the top bar")).not.toContain("issues");
  });

  it("follows Core and survives a value it cannot read", () => {
    const { applyRemote } = useTopbarStore.getState();
    const layout = { bar: ["issues"], menu: ["power"] };
    applyRemote(layout);
    expect(useTopbarStore.getState().stored).toEqual(layout);
    applyRemote({ bar: "x" });
    expect(useTopbarStore.getState().stored).toBeNull();
    expect(written).toEqual([]);
  });
});
