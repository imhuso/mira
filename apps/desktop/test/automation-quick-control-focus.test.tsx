// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { AutomationQuickControl } from "../src/components/AutomationQuickControl.tsx";
import { type AutomationView, useAutomationsStore } from "../src/store/automations-store.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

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
  });

  it("moves focus into the popover, tabs through segments and switches, and returns on Escape", async () => {
    // jsdom treats every focus as :focus-visible; a pointer-opened popover in a browser does not.
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" ? false : matches.call(this, selector);
    });
    render(<AutomationQuickControl />);
    const trigger = screen.getByRole("button", { name: "Automations" });

    await act(async () => {
      fireEvent.click(trigger);
    });

    const scope = screen.getByRole("group", { name: "Automation scope" });
    const segments = [...scope.querySelectorAll<HTMLElement>("button")];
    expect(segments).toHaveLength(3);
    const active = document.activeElement as HTMLElement;
    expect(active).toBe(segments[0]);
    expect(active.getAttribute("aria-pressed")).toBe("true");
    // Programmatic focus must not pop the segment tooltip over the scope row.
    expect(active.getAttribute("data-state")).toBe("closed");

    const popover = scope.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
    expect(popover).not.toBeNull();
    const order = tabOrder(popover!);
    const fromFocus = order.slice(order.indexOf(active));
    expect(fromFocus.slice(0, 3)).toEqual(segments);
    const switches = fromFocus.filter((el) => el.getAttribute("role") === "switch");
    expect(switches).toHaveLength(1);
    expect(fromFocus.indexOf(switches[0]!)).toBeGreaterThan(2);

    await act(async () => {
      fireEvent.keyDown(active, { key: "Escape" });
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    // Radix restores focus to the trigger on the next tick after the content unmounts.
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
