// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { AutomationsPanel } from "../src/components/automations/AutomationsPanel.tsx";
import { AutomationQuickControl } from "../src/components/AutomationQuickControl.tsx";
import { TopbarOverflowMenu } from "../src/components/topbar/TopbarOverflowMenu.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useAutomationQuickStore } from "../src/store/automation-quick-store.ts";
import { type AutomationView, useAutomationsStore } from "../src/store/automations-store.ts";
import { useProjectSettingsStore } from "../src/store/project-settings-store.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

function automation(id: string, name: string, scope: AutomationView["scope"]): AutomationView {
  return {
    id,
    name,
    scope,
    enabled: true,
    trigger: { kind: "manual" },
    action: { kind: "prompt", prompt: "hi", session: "new" },
    policy: {
      overlap: "skip",
      catchUp: "once",
      jitterSeconds: 0,
      maxItemsPerRun: 1,
      maxActiveSessions: 1,
      runTimeoutMinutes: 120,
      maxConsecutiveFailures: 3,
      notify: { on: ["failed"] },
    },
    createdAt: 1,
    updatedAt: 1,
    state: { consecutiveFailures: 0, baselineDone: true },
    activeSessions: 0,
    maxActiveSessions: 1,
  } as AutomationView;
}

/** jsdom treats every focus as :focus-visible; a pointer-opened popover in a browser does not. */
function ignoreFocusVisible(): void {
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
    return selector === ":focus-visible" ? false : matches.call(this, selector);
  });
}

/** Sequential keyboard order inside `root`, the order a browser's Tab follows. */
function tabOrder(root: HTMLElement): HTMLElement[] {
  return [
    ...root.querySelectorAll<HTMLElement>(
      "button:not([disabled]), a[href], input:not([disabled]), [tabindex]",
    ),
  ].filter((el) => el.tabIndex >= 0);
}

describe("AutomationQuickControl keyboard focus", () => {
  beforeAll(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  beforeEach(() => {
    useSessionStore.setState({ connectionState: "disconnected", activeSessionId: null, sessions: [] });
    useProjectsStore.setState({
      projects: [
        { id: "p1", name: "mira", path: "/w/mira", collapsed: false, addedAt: 1, openedAt: 1 },
      ],
      activeProjectId: "p1",
    });
    useAutomationsStore.setState({
      automations: [
        automation("a1", "Project patrol", { kind: "project", projectId: "p1", cwd: "/w/mira" }),
        automation("a2", "Daily digest", { kind: "global" }),
      ],
      pausedAll: false,
      runningIds: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useProjectsStore.setState({ projects: [], activeProjectId: null });
    useAutomationsStore.setState({ automations: [], runningIds: [] });
    useAutomationQuickStore.setState({ open: false, returnFocus: null, panelRequest: null });
  });

  it("moves focus into the popover, tabs through segments and switches, and returns on Escape", async () => {
    ignoreFocusVisible();
    render(<AutomationQuickControl />);
    const trigger = screen.getByRole("button", { name: "Automations" });

    await act(async () => {
      fireEvent.click(trigger);
    });

    const scope = screen.getByRole("group", { name: "Automation scope" });
    const segments = [...scope.querySelectorAll<HTMLElement>("button")];
    expect(segments).toHaveLength(2);
    const active = document.activeElement as HTMLElement;
    expect(active).toBe(segments[0]);
    expect(active.getAttribute("aria-pressed")).toBe("true");
    // Programmatic focus must not pop the segment tooltip over the scope row.
    expect(active.getAttribute("data-state")).toBe("closed");

    const popover = scope.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
    expect(popover).not.toBeNull();
    const order = tabOrder(popover!);
    const fromFocus = order.slice(order.indexOf(active));
    expect(fromFocus.slice(0, 2)).toEqual(segments);
    const switches = fromFocus.filter((el) => el.getAttribute("role") === "switch");
    expect(switches).toHaveLength(1);
    expect(fromFocus.indexOf(switches[0]!)).toBeGreaterThan(1);

    await act(async () => {
      fireEvent.keyDown(active, { key: "Escape" });
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    // Radix restores focus to the trigger on the next tick after the content unmounts.
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("opens from the overflow menu on the current project every time, not in settings", async () => {
    ignoreFocusVisible();
    render(
      <TooltipProvider>
        <AutomationQuickControl hideWhenIdle />
        <TopbarOverflowMenu
          isSecretarySession={false}
          sessionId={null}
          streamSessionId={null}
          noteEditing={false}
          onNoteEditingChange={() => {}}
          openInTarget={null}
          issuesAvailable={false}
          controlIds={["automations"]}
          issuesActive={false}
          onIssuesAction={() => {}}
          pluginPages={[]}
          activePluginPageId={null}
          inspectorOpen={false}
          onPluginPageAction={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByRole("button", { name: "Automations" })).toBeNull();
    const menu = screen.getByTestId("topbar-overflow-menu");

    for (let round = 0; round < 2; round += 1) {
      fireEvent.keyDown(menu, { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Automations" }));
      const scope = await screen.findByRole("group", { name: "Automation scope" });
      const segments = [...scope.querySelectorAll<HTMLElement>("button")];
      expect(segments[0]!.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByText("Project patrol")).toBeTruthy();
      expect(useSettingsStore.getState().settingsOpen).toBe(false);

      fireEvent.click(segments[1]!);
      expect(await screen.findByText("Daily digest")).toBeTruthy();
      expect(screen.queryByText("Project patrol")).toBeNull();

      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(document.activeElement).toBe(menu));
      expect(screen.queryByRole("group", { name: "Automation scope" })).toBeNull();
    }
  });

  it.each([
    ["Project patrol", { kind: "detail", automationId: "a1" }],
    ["New Automation", { kind: "create" }],
  ])("hands %s over to that page of the project's settings", async (name, view) => {
    render(<AutomationQuickControl />);
    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));

    expect(useAutomationQuickStore.getState()).toMatchObject({
      open: false,
      panelRequest: { projectPath: "/w/mira", view },
    });
    expect(useProjectSettingsStore.getState()).toMatchObject({
      open: true,
      activeTab: "automation",
      landOnTab: true,
      target: { projectName: "mira", projectPath: "/w/mira" },
    });
    cleanup();

    const onSubViewChange = vi.fn();
    render(
      <TooltipProvider>
        <AutomationsPanel
          mode="project"
          projectPath="/w/mira"
          projectName="mira"
          onJumpToSession={() => {}}
          onSubViewChange={onSubViewChange}
        />
      </TooltipProvider>,
    );
    expect(await screen.findByRole("button", { name: /All Automations/ })).toBeTruthy();
    expect(onSubViewChange).toHaveBeenLastCalledWith(true);
    expect(useAutomationQuickStore.getState().panelRequest).toBeNull();
  });

  it("offers Resume instead of a switch for an automation stopped by failures", async () => {
    const failed = automation("a3", "Broken job", { kind: "global" });
    useAutomationsStore.setState({
      automations: [
        automation("a2", "Daily digest", { kind: "global" }),
        {
          ...failed,
          enabled: false,
          state: { ...failed.state, pausedReason: "failures", consecutiveFailures: 3 },
        },
      ],
    });
    const toggleEnabled = vi
      .spyOn(useAutomationsStore.getState(), "toggleEnabled")
      .mockResolvedValue();
    useAutomationsStore.setState({ toggleEnabled });
    render(<AutomationQuickControl hideWhenIdle />);
    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Global/ }));

    const rows = screen
      .getByTestId("automation-quick-panel-global")
      .querySelectorAll("[data-flip-id]");
    expect([...rows].map((row) => row.getAttribute("data-flip-id"))).toEqual(["a3", "a2"]);
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(toggleEnabled).toHaveBeenCalledWith("a3", true);
  });

  it("offers creation when the project has no automations", async () => {
    useAutomationsStore.setState({ automations: [] });
    render(<AutomationQuickControl />);
    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    fireEvent.click(await screen.findByRole("button", { name: "New Automation" }));
    expect(useAutomationQuickStore.getState().panelRequest?.view).toEqual({ kind: "create" });
  });

  it("lists a run once: in its own scope, or on top when another scope is open", async () => {
    const running = {
      ...automation("a1", "Project patrol", { kind: "project", projectId: "p1", cwd: "/w/mira" }),
      lastRun: { id: "r1", status: "running", startedAt: Date.now(), items: [], sessionIds: [] },
    } as unknown as AutomationView;
    const cancelRun = vi.fn().mockResolvedValue(undefined);
    useAutomationsStore.setState({
      automations: [running, automation("a2", "Daily digest", { kind: "global" })],
      cancelRun,
    });
    render(<AutomationQuickControl hideWhenIdle />);
    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    expect(await screen.findAllByText("Project patrol")).toHaveLength(1);
    expect(screen.queryByText("Running · 1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    expect(cancelRun).toHaveBeenCalledWith("r1");

    fireEvent.click(screen.getByRole("button", { name: /^Global/ }));
    expect(screen.getAllByText("Project patrol")).toHaveLength(1);
    expect(screen.getByText("Running · 1")).toBeTruthy();
  });
});
