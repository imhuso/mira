// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AutopilotPanelHeader } from "../src/components/autopilot/AutopilotPanelHeader.tsx";
import { AutopilotPanelTabs } from "../src/components/autopilot/AutopilotPanelTabs.tsx";
import { AutopilotSwitchDriverDialog } from "../src/components/autopilot/AutopilotSwitchDriverDialog.tsx";
import { DefaultModelsSettingsTab } from "../src/components/DefaultModelsSettingsTab.tsx";
import { HostingDecisions } from "../src/components/hosting/panel/HostingDecisions.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { UNATTENDED_LEDGER_PAGE_ID } from "../src/components/unattended/unattended-helpers.ts";
import { UnattendedLedgerWorkbench } from "../src/components/unattended/UnattendedLedgerWorkbench.tsx";
import { i18n } from "../src/i18n/index.ts";
import { usePluginAppsStore } from "../src/store/plugin-apps-store.ts";
import {
  type AutopilotItemView,
  type AutopilotStatusView,
  useAutopilotStore,
} from "../src/store/autopilot-store.ts";
import { useSecretaryStore } from "../src/store/secretary-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";
import { useUnattendedStore } from "../src/store/unattended-store.ts";

const CWD = "/w/mira";
const MINUTE = 60_000;
const initialSession = useSessionStore.getState();
const initialSecretary = useSecretaryStore.getState();
const initialUnattended = useUnattendedStore.getState();

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  await i18n.changeLanguage("zh-CN");
});

beforeEach(() => {
  Object.assign(window, { miraShell: { kind: "electron", invoke: async () => undefined, listen: () => () => {} }, innerWidth: 390, innerHeight: 844 });
  useSessionStore.setState({ connectionState: "connected" });
  vi.spyOn(getCoreClient(), "subscribe").mockReturnValue(() => {});
  vi.spyOn(getCoreClient(), "query").mockResolvedValue([] as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "miraShell");
  useSessionStore.setState(initialSession, true);
  useSecretaryStore.setState(initialSecretary, true);
  useUnattendedStore.setState(initialUnattended, true);
  useAutopilotStore.setState({ byCwd: {}, busyCwd: [], drivers: [] });
});

function item(n: number, state: AutopilotItemView["state"], extra: Partial<AutopilotItemView> = {}) {
  return { issueId: `local:${n}`, title: `Issue ${n}`, state, retries: 0, ...extra };
}

function status(extra: Partial<AutopilotStatusView> = {}): AutopilotStatusView {
  return {
    cwd: CWD,
    enabled: true,
    mode: "batch",
    batchSize: 4,
    batch: 1,
    items: [],
    pausedAutomationIds: [],
    ...extra,
  } as AutopilotStatusView;
}

function panel(live: AutopilotStatusView, onJump = vi.fn()) {
  render(
    <TooltipProvider>
      <AutopilotPanelTabs
        status={live}
        projectPath={CWD}
        busy={false}
        onJump={onJump}
      />
    </TooltipProvider>,
  );
  return onJump;
}

const selectTab = (name: RegExp) =>
  fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });

describe("hosting panel", () => {
  it("shows start, end, duration and result of finished tasks grouped by day", () => {
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const day = today.getTime();
    panel(
      status({
        items: [
          item(1, "merged", {
            startedAt: day,
            finishedAt: day + 28 * MINUTE,
            resultSummary: "Login fixed",
          }),
          item(2, "merged", { finishedAt: day - 24 * 60 * MINUTE }),
        ],
      }),
    );
    selectTab(/已结束/);
    const groups = screen.getAllByTestId("hosting-day");
    expect(groups.map((g) => g.querySelector("h3")?.textContent)).toEqual(["今天", "昨天"]);
    const ranges = screen.getAllByTestId("hosting-time-range").map((r) => r.textContent);
    expect(ranges).toEqual(["12:00 → 12:28 · 28 分钟", "开始时间未知 → 12:00"]);
    expect(screen.getByTestId("hosting-result-summary").textContent).toBe("Login fixed");
  });

  it("shows running time and current activity, and keeps the time current", () => {
    vi.useFakeTimers();
    const now = Date.now();
    panel(
      status({
        items: [
          item(1, "running", {
            startedAt: now - 5 * MINUTE,
            currentActivity: "Running tests",
            lastActivityAt: now - MINUTE,
          }),
        ],
      }),
    );
    const row = screen.getByTestId("hosting-running");
    expect(row.textContent).toContain("已进行 5 分钟");
    expect(row.textContent).toContain("Running tests");
    expect(row.textContent).toContain("最后活动");
    act(() => {
      vi.advanceTimersByTime(2 * MINUTE);
    });
    expect(row.textContent).toContain("已进行 7 分钟");
  });

  it("pins waiting tasks above every tab with a way to act", () => {
    const onJump = panel(
      status({
        items: [
          item(1, "running", { sessionId: "s-1" }),
          item(2, "running", {
            sessionId: "s-2",
            userWait: {
              reason: "ask",
              title: "Pick one",
              since: Date.now() - 5 * MINUTE,
              sessionId: "s-2-child",
              requestId: "ask-1",
              count: 1,
            },
          }),
        ],
      }),
    );
    selectTab(/已结束/);
    const pinned = screen.getByTestId("hosting-waiting");
    expect(pinned.textContent).toContain("已等待 5m");
    fireEvent.click(within(pinned).getByRole("button", { name: "去处理" }));
    expect(onJump).toHaveBeenCalledWith("s-2-child");
  });

  it("explains every free slot", () => {
    panel(
      status({
        emptySlots: [
          { reason: "dependency", issueId: "local:7", blockedBy: ["local:6"] },
          { reason: "no_candidates" },
          { reason: "scope_exhausted" },
        ],
      }),
    );
    const slots = within(screen.getByTestId("hosting-empty-slots")).getAllByRole("listitem");
    expect(slots.map((s) => s.textContent)).toEqual([
      "空闲：#7 等待 #6 完成",
      "空闲：没有可开工的任务",
      "空闲：限定范围内已没有可开工的任务",
    ]);
  });

  it("shows the timeline and model reason only after expanding", () => {
    panel(
      status({
        items: [
          item(1, "running", {
            modelReason: "small change",
            timeline: [{ kind: "started", at: Date.now() - MINUTE }],
          }),
        ],
      }),
    );
    expect(screen.queryByTestId("hosting-item-details")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    const details = screen.getByTestId("hosting-item-details");
    expect(details.textContent).toContain("开始");
    expect(details.textContent).toContain("small change");
  });

  it("counts delivered and taken-over tasks separately", () => {
    render(
      <TooltipProvider>
        <AutopilotPanelHeader
          status={status({ items: [item(1, "merged"), item(2, "taken_over")] })}
          projectPath={CWD}
          busy={false}
          onStopped={() => {}}
          onChangeDriver={() => {}}
        />
      </TooltipProvider>,
    );
    const counts = screen.getByTestId("hosting-delivery-counts");
    expect(counts.textContent).toContain("已交付 1");
    expect(counts.textContent).toContain("你接手 1");
  });

  it("lists what waits for the user before what was decided, and reverses in place", async () => {
    const reverseDecision = vi.fn().mockResolvedValue({ delivered: true });
    const entry = {
      repoRoot: CWD,
      sessionId: "s-1",
      createdAt: Date.now(),
      summary: "Chose SQLite",
      choice: "SQLite",
    };
    useUnattendedStore.setState({
      blockers: [{ ...entry, id: "b1", kind: "blocker", summary: "Need a key" }],
      decisions: [{ ...entry, id: "d1", kind: "decision" }],
      refreshAll: async () => {},
      reverseDecision,
    } as never);
    render(
      <TooltipProvider>
        <HostingDecisions cwd={CWD} />
      </TooltipProvider>,
    );
    const root = screen.getByTestId("hosting-decisions");
    expect(root.firstElementChild?.getAttribute("data-testid")).toBe("hosting-decisions-waiting");
    const made = screen.getByTestId("hosting-decisions-made");
    expect(made.querySelector("h3")?.textContent).toBe("已替你决定");
    fireEvent.click(within(made).getByRole("button", { name: i18n.t("unattended.ledger.reverseBtn") }));
    fireEvent.click(
      within(made).getByRole("button", { name: i18n.t("unattended.ledger.withdrawBtn") }),
    );
    await waitFor(() => expect(reverseDecision).toHaveBeenCalledWith("d1", { withdraw: true }));
  });
});

describe("driver in the panel", () => {
  it("shows the current driver and automatic takeovers, and changes the driver", async () => {
    const external = { id: "external", label: "Claude Code" };
    const acme = { id: "acme", label: "Acme Pilot", description: "", builtin: false };
    const takeover = (at: number, fromDriverLabel: string) => ({
      at,
      fromDriverLabel,
      idleMs: 10 * MINUTE,
      pendingCount: 2,
    });
    const live = status({
      driver: external,
      driverLastActivityAt: Date.now() - 5 * MINUTE,
      driverTakeovers: [
        takeover(Date.now() - 60 * MINUTE, "Old driver"),
        takeover(Date.now() - MINUTE, "Claude Code"),
      ],
    } as Partial<AutopilotStatusView>);
    useAutopilotStore.setState({ byCwd: { [CWD]: live }, drivers: [acme] });
    vi.spyOn(getCoreClient(), "query").mockResolvedValue([acme] as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({
      ok: true,
      succeeded: 1,
      results: [{ ok: true, cwd: CWD, status: { ...live, driver: acme } }],
    } as never);
    const header = (open: boolean, onChangeDriver: () => void) => (
      <TooltipProvider>
        <AutopilotPanelHeader
          status={live}
          projectPath={CWD}
          busy={false}
          onStopped={() => {}}
          onChangeDriver={onChangeDriver}
        />
        <AutopilotSwitchDriverDialog open={open} cwd={CWD} onClose={() => {}} />
      </TooltipProvider>
    );
    const onChangeDriver = vi.fn();
    const view = render(header(false, onChangeDriver));

    const takeovers = screen.getByTestId("autopilot-driver-status");
    expect(takeovers.textContent).toContain("Claude Code");
    expect(takeovers.textContent).not.toContain("Old driver");
    fireEvent.click(within(takeovers).getByRole("button", { expanded: false }));
    expect(takeovers.textContent).toContain("Old driver");

    expect(screen.getByTestId("autopilot-driver-activity").textContent).toContain("上次活动");
    const entry = screen.getByTestId("autopilot-change-driver");
    expect(entry.textContent).toContain("Claude Code");
    fireEvent.click(entry);
    expect(onChangeDriver).toHaveBeenCalled();
    view.rerender(header(true, onChangeDriver));

    fireEvent.keyDown(await screen.findByRole("button", { name: "决策方" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Acme Pilot/ }));
    fireEvent.click(screen.getByRole("button", { name: "更换" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({
        name: "autopilot.switch-driver",
        payload: { driver: "acme", cwd: CWD },
      }),
    );
  });
});

describe("decision ledger on a phone", () => {
  const entry = (id: string, summary: string) => ({
    id,
    kind: "decision" as const,
    repoRoot: CWD,
    sessionId: "s-1",
    source: "lead",
    resolved: false,
    createdAt: Date.now() - (id === "d1" ? MINUTE : 2 * MINUTE),
    summary,
  });
  const reverseDecision = vi.fn();

  beforeEach(() => {
    reverseDecision.mockReset().mockResolvedValue({ delivered: true });
    useUnattendedStore.setState({
      blockers: [],
      resolvedBlockers: [],
      incidents: [],
      decisions: [entry("d1", "Chose SQLite"), entry("d2", "Chose Bun")],
      refreshAll: async () => {},
      reverseDecision,
    } as never);
  });
  afterEach(() => usePluginAppsStore.setState({ requestedItemTarget: null }));

  const workbench = () =>
    render(
      <TooltipProvider>
        <UnattendedLedgerWorkbench onClose={() => {}} />
      </TooltipProvider>,
    );
  const list = () => screen.getByTestId("unattended-entry-list");
  const detail = () => screen.getByTestId("unattended-entry-detail");
  // jsdom applies no CSS, so the visible pane is read from the class that hides it.
  const shown = (element: HTMLElement) => !element.classList.contains("hidden");

  it("opens an entry, returns to it, and reverses it from the detail", async () => {
    workbench();
    expect([shown(list()), shown(detail())]).toEqual([true, false]);
    fireEvent.click(within(list()).getByRole("button", { name: /Chose Bun/ }));
    expect([shown(list()), shown(detail())]).toEqual([false, true]);
    expect(detail().textContent).toContain("Chose Bun");

    fireEvent.click(within(detail()).getByRole("button", { name: i18n.t("hosting.panel.back") }));
    expect([shown(list()), shown(detail())]).toEqual([true, false]);
    const current = list().querySelector('[aria-current="true"]');
    expect(current?.textContent).toContain("Chose Bun");

    fireEvent.click(current as HTMLElement);
    fireEvent.click(
      within(detail()).getByRole("button", { name: i18n.t("unattended.ledger.reverseBtn") }),
    );
    fireEvent.change(
      screen.getByPlaceholderText(i18n.t("unattended.ledger.reverseChoicePlaceholder")),
      { target: { value: "Node" } },
    );
    fireEvent.click(
      within(detail()).getByRole("button", {
        name: i18n.t("unattended.ledger.reverseSubmitBtn"),
      }),
    );
    await waitFor(() => expect(reverseDecision).toHaveBeenCalledWith("d2", { choice: "Node" }));
  });

  it("opens the detail directly when asked for one entry", async () => {
    usePluginAppsStore.setState({
      requestedItemTarget: { pageId: UNATTENDED_LEDGER_PAGE_ID, itemId: "d2" },
    } as never);
    workbench();
    await waitFor(() => expect(shown(detail())).toBe(true));
    expect(detail().textContent).toContain("Chose Bun");
  });
});

describe("secretary driver model setting", () => {
  it("is hidden until the secretary is enabled", () => {
    vi.spyOn(getCoreClient(), "query").mockImplementation((async () => ({})) as never);
    vi.spyOn(getCoreClient(), "onEvent").mockReturnValue(() => {});
    useSessionStore.setState({ connectionState: "disconnected", refreshModels: async () => {} });
    const row = () => document.querySelector('[data-setting-id="defaultModels.driverModel"]');
    useSecretaryStore.setState({ enabled: false, board: { config: {} } } as never);
    render(
      <TooltipProvider>
        <DefaultModelsSettingsTab />
      </TooltipProvider>,
    );
    expect(row()).toBeNull();
    act(() => useSecretaryStore.setState({ enabled: true }));
    expect(row()).not.toBeNull();
  });
});
