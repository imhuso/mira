// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { AutopilotCockpitAura } from "../src/components/autopilot/AutopilotCockpitAura.tsx";
import { AutopilotSessionBanner } from "../src/components/autopilot/AutopilotSessionBanner.tsx";
import { HostingControl } from "../src/components/hosting/entry/HostingControl.tsx";
import { useHostingEntryStore } from "../src/components/hosting/entry/hosting-entry-store.ts";
import { HostingStartDialog } from "../src/components/hosting/entry/HostingStartDialog.tsx";
import {
  type AutopilotItemView,
  type AutopilotStatusView,
  findRunningAutopilotForSession,
  resolveAutopilotProgress,
  useAutopilotStore,
} from "../src/store/autopilot-store.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { useSecretaryStore } from "../src/store/secretary-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";
import { toast } from "../src/store/toast-store.ts";

const CWD = "/w/mira";

function item(n: number, state: AutopilotItemView["state"], extra: Partial<AutopilotItemView> = {}) {
  return {
    issueId: `local:${n}`,
    title: `Issue ${n}`,
    state,
    retries: 0,
    ...extra,
  } as AutopilotItemView;
}

function status(extra: Partial<AutopilotStatusView> = {}): AutopilotStatusView {
  return {
    cwd: CWD,
    enabled: true,
    mode: "batch",
    batchSize: 4,
    batch: 2,
    items: [item(1, "running"), item(2, "merged")],
    pausedAutomationIds: [],
    ...extra,
  } as AutopilotStatusView;
}

function openStartDialog() {
  act(() => useHostingEntryStore.getState().open({ mode: "full", projectPath: CWD }));
  return render(<HostingStartDialog />);
}

function selectTab(name: RegExp) {
  fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });
}

async function chooseStop(name: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: "停止自动驾驶" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

const openRunSettings = () =>
  fireEvent.click(screen.getByRole("button", { name: /运行设置/ }));

describe("autopilot UI", () => {
  beforeAll(async () => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    await i18n.changeLanguage("zh-CN");
  });
  beforeEach(() => {
    useSessionStore.setState({
      connectionState: "connected",
      registeredCommands: { "issue.start": true },
      deniedCommands: {},
    } as never);
    useHostingEntryStore.setState({ request: null });
    useProjectsStore.setState({
      projects: [{ id: "p1", name: "mira", path: CWD, collapsed: false, addedAt: 1, openedAt: 1 }],
      activeProjectId: "p1",
    } as never);
    useAutopilotStore.setState({ byCwd: {}, busyCwd: [], drivers: [] });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [] : []) as never);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("start dialog dispatches defaults and edited values", async () => {
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue(status({ mode: "rolling" }) as never);
    openStartDialog();
    fireEvent.click(screen.getByRole("button", { name: "开启全托管" }));
    await waitFor(() => expect(useHostingEntryStore.getState().request).toBeNull());
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.start",
      payload: { cwd: CWD, batchSize: 4, mode: "rolling", async: true },
    });

    act(() => useHostingEntryStore.getState().open({ mode: "full", projectPath: CWD }));
    fireEvent.click(screen.getByRole("button", { name: "增加" }));
    fireEvent.click(screen.getByRole("button", { name: "增加" }));
    fireEvent.click(screen.getByText("整批"));
    fireEvent.click(screen.getByRole("button", { name: "开启全托管" }));
    await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.start",
      payload: { cwd: CWD, batchSize: 6, mode: "batch", async: true },
    });
  });

  it("warns about high concurrency before starting but lets the user continue", async () => {
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue(status({ mode: "rolling" }) as never);
    openStartDialog();
    const input = screen.getByRole("spinbutton", { name: "同时进行" });
    const start = screen.getByRole("button", { name: "开启全托管" }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "0" } });
    expect(start.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "50" } });
    fireEvent.click(start);
    expect((await screen.findByTestId("autopilot-batch-size-warning")).textContent).toContain("50");
    expect(dispatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "仍然使用" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.start",
        payload: { cwd: CWD, batchSize: 50, mode: "rolling", async: true },
      }),
    );
  });

  it("changes concurrency from the panel and warns only when it gets high", async () => {
    const live = status({ mode: "rolling" });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [live] : []) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(live as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    await screen.findByTestId("hosting-panel");
    // Folded by default, with the current values still readable.
    expect(screen.queryByTestId("autopilot-batch-size-bar")).toBeNull();
    expect(screen.getByTestId("autopilot-run-settings").textContent).toContain("同时 4 个 · 全部做完");
    openRunSettings();
    const setTo = (batchSize: number) => ({
      name: "autopilot.set-batch-size",
      payload: { cwd: CWD, batchSize },
    });

    fireEvent.click(screen.getByRole("button", { name: "增加" }));
    await waitFor(() => expect(dispatch).toHaveBeenLastCalledWith(setTo(5)));

    const input = () =>
      screen.getByRole("spinbutton", { name: "同时进行", hidden: true }) as HTMLInputElement;
    await waitFor(() => expect(input().disabled).toBe(false));
    fireEvent.change(input(), { target: { value: "20" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    await screen.findByTestId("autopilot-batch-size-warning");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(input().value).toBe("4");
    expect(screen.getByTestId("hosting-panel")).toBeTruthy();

    fireEvent.change(input(), { target: { value: "20" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "仍然使用" }));
    await waitFor(() => expect(dispatch).toHaveBeenLastCalledWith(setTo(20)));
  });

  it("start dialog explains when the issue board is unavailable", async () => {
    const dispatch = vi.spyOn(getCoreClient(), "dispatch");
    useSessionStore.setState({ registeredCommands: {} } as never);
    openStartDialog();
    expect(screen.getByTestId("hosting-start-unavailable").textContent).toContain("需求看板");
    const confirm = screen.getByRole("button", { name: "开启全托管" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("chip follows store updates and the panel lists states, reasons and history", async () => {
    const live = status({
      items: [
        item(1, "running", { model: "m1", modelReason: "small change" }),
        item(2, "merged"),
        item(3, "pr_open"),
        item(4, "failed"),
        item(5, "skipped", { skipReason: "path_overlap" }),
      ],
    });
    let snapshot: AutopilotStatusView[] = [];
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.batches"
        ? [{ batch: 1, items: [item(9, "taken_over")] }]
        : snapshot) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(
      status({ enabled: false, stoppedReason: "user" }) as never,
    );
    render(<HostingControl />);
    expect(screen.queryByTestId("topbar-hosting-control")).toBeNull();

    await act(async () => {
      await Promise.resolve();
    });
    snapshot = [live];
    act(() => {
      useAutopilotStore.getState().apply(live);
    });
    const chip = screen.getByTestId("topbar-hosting-control");
    expect(chip.textContent).toContain("AP · 第 2 批 · 4/5");
    expect(chip.className).toContain("mira-ap-chip");

    fireEvent.click(chip);
    await screen.findByTestId("hosting-panel");
    expect(screen.getByText("#1")).toBeTruthy();
    expect(screen.queryByText(/small change/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(screen.getByTestId("hosting-item-details").textContent).toContain("small change");
    expect(screen.queryByText("#4")).toBeNull();

    selectTab(/已结束/);
    for (const text of ["已合并", "PR 待合并", "失败", "已跳过"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(screen.getByText("与其他会话正在改的文件重叠")).toBeTruthy();
    expect(screen.getAllByTestId("autopilot-item")[0]?.dataset.state).toBe("failed");

    selectTab(/历史批次/);
    await screen.findByText("已由你接手");
    expect(screen.getByText("#9")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "立即停止" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({ name: "autopilot.stop", payload: { cwd: CWD } }),
    );
  });

  it("shows the issue limit and widens it from the panel", async () => {
    const live = status({ mode: "rolling", issueScope: { outsideReady: 12 } });
    const widened = status({ mode: "rolling" });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [live] : []) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(widened as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    await screen.findByTestId("hosting-panel");

    expect(screen.getByTestId("autopilot-run-settings").textContent).toContain("仅指定任务");
    openRunSettings();
    expect(screen.getByTestId("autopilot-scope-bar").textContent).toContain(
      "范围外还有 12 个可开工",
    );
    fireEvent.click(screen.getByRole("button", { name: "扩大到全部" }));
    await waitFor(() => expect(screen.queryByTestId("autopilot-scope-bar")).toBeNull());
    expect(dispatch).toHaveBeenCalledWith({
      name: "autopilot.clear-scope",
      payload: { cwd: CWD },
    });
  });

  it("switches taking new issues off and on again from the panel", async () => {
    const live = status({ mode: "rolling" });
    const draining = status({ mode: "rolling", draining: { remaining: 2 } });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [live] : []) as never);
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockImplementation((async (c: { name: string }) =>
        c.name === "autopilot.resume" ? live : draining) as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });
    render(<HostingControl />);
    const chip = screen.getByTestId("topbar-hosting-control");
    fireEvent.click(chip);
    await screen.findByTestId("hosting-panel");

    openRunSettings();
    const intake = screen.getByRole("switch", { name: "接新任务" });
    const settings = () => screen.queryByTestId("autopilot-batch-size-bar");
    expect(settings()).not.toBeNull();
    expect(intake.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(intake);
    await waitFor(() => expect(intake.getAttribute("aria-checked")).toBe("false"));
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.stop",
      payload: { cwd: CWD, afterCurrent: true },
    });
    expect(chip.textContent).toContain("AP · 收尾中 · 剩 2 个");
    // Settings without effect are gone, and the limit no longer suggests free slots.
    expect(settings()).toBeNull();
    expect(screen.getByRole("tab", { name: /进行中/ }).textContent).not.toContain("/");

    fireEvent.click(intake);
    await waitFor(() => expect(intake.getAttribute("aria-checked")).toBe("true"));
    expect(settings()).not.toBeNull();
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.resume",
      payload: { cwd: CWD },
    });

    act(() => useAutopilotStore.getState().apply(draining));
    fireEvent.click(screen.getByRole("button", { name: "立即停止" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.stop",
        payload: { cwd: CWD },
      }),
    );
  });

  it("explains each stop reason in plain language", () => {
    for (const [reason, text] of [
      ["user", "已由你停止。"],
      ["no_items", "已停止：没有可接手的 Issue 了。"],
      ["target_reached", "目标已达成，已自动停止。"],
      ["drained", "当前任务已做完，已自动停止。"],
      ["failure_rate", "已停止：最近几批失败的条目太多。"],
    ] as const) {
      useAutopilotStore.setState({
        byCwd: { [CWD]: status({ enabled: false, stoppedReason: reason }) },
      });
      const { unmount } = render(<HostingControl />);
      fireEvent.click(screen.getByTestId("topbar-hosting-control"));
      expect(screen.getByText(text)).toBeTruthy();
      unmount();
    }
  });

  it("continues a stopped run over the whole board, directly or after adjusting", async () => {
    const stopped = status({
      enabled: false,
      mode: "rolling",
      batchSize: 5,
      driver: { id: "secretary", label: "Mira 秘书" },
      stoppedReason: "target_reached",
      items: [item(1, "merged")],
    });
    const live = status({ mode: "rolling", batchSize: 5, items: [] });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [stopped] : []) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(live as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: stopped } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    await screen.findByTestId("hosting-panel");
    expect(screen.getByRole("tab", { name: /进行中/ }).textContent).not.toContain("/5");

    fireEvent.click(screen.getByRole("button", { name: "继续接新 Issue" }));
    await waitFor(() => expect(screen.queryByTestId("autopilot-continue-bar")).toBeNull());
    // No target or issue ids, so the run keeps picking up new issues.
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.start",
      payload: {
        cwd: CWD,
        batchSize: 5,
        mode: "rolling",
        driver: "secretary",
        driverLabel: "Mira 秘书",
        async: true,
      },
    });

    act(() => useAutopilotStore.getState().apply(stopped));
    fireEvent.click(screen.getByRole("button", { name: "调整后开启" }));
    expect(screen.queryByTestId("hosting-panel")).toBeNull();
    render(<HostingStartDialog />);
    const size = screen.getByRole("spinbutton", { name: "同时进行" }) as HTMLInputElement;
    expect(size.value).toBe("5");
  });

  it("keeps a stopped run stopped and reports why it could not continue", async () => {
    const stopped = status({ enabled: false, stoppedReason: "target_reached" });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [stopped] : []) as never);
    vi.spyOn(getCoreClient(), "dispatch").mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(toast, "error");
    useAutopilotStore.setState({ byCwd: { [CWD]: stopped } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    fireEvent.click(await screen.findByRole("button", { name: "继续接新 Issue" }));
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(screen.getByTestId("autopilot-continue-bar")).toBeTruthy();
  });

  it("renders session AP banner only while driven by Autopilot and hides on takeover", async () => {
    useSessionStore.setState({
      connectionState: "connected",
      activeSessionId: "sess-ap-1",
    } as never);
    useAutopilotStore.setState({
      byCwd: {
        [CWD]: status({
          items: [item(1, "running", { sessionId: "sess-ap-1" })],
        }),
      },
    });
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue(status({ enabled: false, stoppedReason: "user" }) as never);

    render(<AutopilotSessionBanner />);
    const banner = screen.getByTestId("autopilot-session-banner");
    expect(banner.textContent).toContain("AP");
    expect(banner.textContent).toContain("自动驾驶中");

    // Takeover hides the banner immediately.
    act(() => {
      useAutopilotStore.getState().apply(
        status({
          items: [item(1, "taken_over", { sessionId: "sess-ap-1" })],
        }),
      );
    });
    expect(screen.queryByTestId("autopilot-session-banner")).toBeNull();
    expect(
      findRunningAutopilotForSession(useAutopilotStore.getState().byCwd, "sess-ap-1"),
    ).toBeNull();

    // Restore running state and verify stop button dispatches autopilot.stop.
    act(() => {
      useAutopilotStore.getState().apply(
        status({
          items: [item(1, "running", { sessionId: "sess-ap-1" })],
        }),
      );
    });
    await chooseStop("立即停止");
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({ name: "autopilot.stop", payload: { cwd: CWD } }),
    );
  });

  it("formats model specs with ModelIdentityLabel + effort badge and hides empty history", async () => {
    useSessionStore.setState({
      connectionState: "connected",
      sessions: [
        {
          id: "sess-1",
          cwd: CWD,
          status: "running",
          servedModel: { id: "anthropic/claude-opus-5-5", via: "group/claude-opus-5-5" },
        },
      ],
      modelEntries: [],
      providers: [],
    } as never);
    const live = status({
      items: [
        item(1, "running", {
          sessionId: "sess-1",
          model: "magpie/group/claude-opus-5-5:medium",
          modelReason: "complex change",
        }),
      ],
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [live] : []) as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    const panel = await screen.findByTestId("hosting-panel");
    expect(panel.textContent).not.toContain("magpie/group/claude-opus-5-5:medium");
    expect(panel.textContent).toContain("· 标准");
    expect(panel.textContent).not.toContain("还没有历史批次");
  });

  it("shows the served upstream only for the model the item currently runs on", async () => {
    useSessionStore.setState({
      connectionState: "connected",
      sessions: [
        {
          id: "sess-1",
          cwd: CWD,
          status: "running",
          servedModel: { id: "sub2api/claude-opus-5-6", via: "group/claude-opus" },
        },
      ],
      modelEntries: [],
      providers: [],
    } as never);
    const withModel = (model: string) =>
      status({ items: [item(1, "running", { sessionId: "sess-1", model })] });
    const initial = withModel("magpie/group/claude-opus:medium");
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [initial] : []) as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: initial } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    const panel = await screen.findByTestId("hosting-panel");
    expect(panel.textContent).toContain("Claude Opus 5.6");

    act(() => {
      useAutopilotStore.getState().apply(withModel("antigravity/gemini-4-neon:max"));
    });
    expect(panel.textContent).toContain("Gemini 4 Neon");
    expect(panel.textContent).toContain("· 最大");
    expect(panel.textContent).not.toContain("claude-opus");
  });

  it("renders FSD cockpit aura only while the active session is driven by Autopilot", () => {
    useSessionStore.setState({
      connectionState: "connected",
      activeSessionId: "sess-ap-aura",
    } as never);
    useAutopilotStore.setState({
      byCwd: {
        [CWD]: status({
          items: [item(1, "running", { sessionId: "sess-ap-aura" })],
        }),
      },
    });
    render(<AutopilotCockpitAura />);
    expect(screen.getByTestId("autopilot-cockpit-aura")).toBeTruthy();

    act(() => {
      useAutopilotStore.getState().apply(
        status({
          items: [item(1, "taken_over", { sessionId: "sess-ap-aura" })],
        }),
      );
    });
    expect(screen.queryByTestId("autopilot-cockpit-aura")).toBeNull();
  });

  it("auto-discovers pluggable drivers in start dialog and displays external driver controls", async () => {
    const extStatus = status({
      driver: { id: "external", label: "Antigravity" },
      cursor: 12,
      items: [item(1, "running", { sessionId: "sess-ext-1" })],
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) => {
      if (q.name === "autopilot.drivers") {
        return [
          { id: "external", label: "外部 AI / 脚本", description: "ext", builtin: true },
          { id: "unattended", label: "Mira 无人值守", description: "unattended", builtin: true },
          { id: "acme-pilot", label: "Acme Pilot", description: "Plugin driver", builtin: false },
        ];
      }
      if (q.name === "autopilot.status") return [extStatus];
      return [];
    }) as never);

    openStartDialog();
    const driverField = await screen.findByTestId("autopilot-driver-field");
    expect(driverField.textContent).toContain("决策方");
    expect(driverField.textContent).toContain("Mira 无人值守");
    cleanup();

    // Panel shows custom external driver label + copyable next command
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    useSessionStore.setState({
      connectionState: "connected",
      activeSessionId: "sess-ext-1",
    } as never);
    useAutopilotStore.setState({
      byCwd: { [CWD]: extStatus },
    });

    render(
      <>
        <HostingControl />
        <AutopilotSessionBanner />
      </>,
    );
    const banner = screen.getByTestId("autopilot-session-banner");
    expect(banner.textContent).toContain("Antigravity");

    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    const panel = await screen.findByTestId("hosting-panel");
    expect(panel.textContent).toContain("Antigravity");
    fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "复制监听命令" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `mira autopilot next --cwd '${CWD}' --after 12 --actionableOnly --includeMilestones --timeoutMs 0 --json`,
      ),
    );
  });

  const showSession = (sessionId: string, value: AutopilotStatusView) => {
    useSessionStore.setState({ connectionState: "connected", activeSessionId: sessionId } as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: value } });
  };
  const managed = () => status({ items: [item(1, "running", { sessionId: "sess-h" })] });
  const held = () =>
    status({
      items: [item(1, "taken_over", { sessionId: "sess-h" })],
      takenOver: [item(1, "taken_over", { sessionId: "sess-h" })],
    });

  it("takes a managed session over and hands it back from the banner", async () => {
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockImplementation((async (c: { name: string }) =>
        c.name === "autopilot.takeover" ? held() : managed()) as never);
    showSession("sess-h", managed());
    render(<AutopilotSessionBanner />);
    expect(screen.getByTestId("autopilot-session-banner").textContent).toContain("发消息不会打断");

    fireEvent.click(screen.getByRole("button", { name: "接管" }));
    await screen.findByRole("button", { name: "交回自动驾驶" });
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.takeover",
      payload: { sessionId: "sess-h" },
    });
    const banner = screen.getByTestId("autopilot-session-banner");
    expect(banner.dataset.variant).toBe("taken-over");
    expect(banner.className).not.toContain("mira-ap-banner");
    expect(banner.textContent).toContain("已由你接手，自动驾驶不再跟进");
    expect(screen.queryByRole("button", { name: "停止自动驾驶" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "交回自动驾驶" }));
    await screen.findByRole("button", { name: "接管" });
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.adopt",
      payload: { sessionId: "sess-h" },
    });
  });

  it("disables session buttons while busy or disconnected", () => {
    showSession("sess-h", held());
    render(<AutopilotSessionBanner />);
    const adopt = screen.getByRole<HTMLButtonElement>("button", { name: "交回自动驾驶" });
    expect(adopt.disabled).toBe(false);
    act(() => useAutopilotStore.setState({ busyCwd: [CWD] }));
    expect(adopt.disabled).toBe(true);
    act(() => {
      useAutopilotStore.setState({ busyCwd: [] });
      useSessionStore.setState({ connectionState: "disconnected" } as never);
    });
    expect(adopt.disabled).toBe(true);
    act(() => useAutopilotStore.getState().apply(managed()));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "接管" }).disabled).toBe(true);
  });

  it("reports a failed hand back and offers nothing for a stopped run", async () => {
    vi.spyOn(getCoreClient(), "dispatch").mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(toast, "error");
    showSession("sess-h", held());
    render(<AutopilotSessionBanner />);
    fireEvent.click(screen.getByRole("button", { name: "交回自动驾驶" }));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(expect.stringContaining("无法交回自动驾驶")),
    );

    act(() => useAutopilotStore.getState().apply({ ...held(), enabled: false }));
    expect(screen.queryByTestId("autopilot-session-banner")).toBeNull();
  });

  it("hands back from the panel without jumping or listing a session twice", async () => {
    const earlier = item(9, "taken_over", { sessionId: "sess-old" });
    const current = item(2, "taken_over", { sessionId: "sess-cur" });
    const live = status({
      items: [item(1, "running", { sessionId: "sess-run" }), current],
      takenOver: [current, earlier],
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.batches"
        ? [{ batch: 1, items: [earlier, item(8, "merged", { sessionId: "sess-8" })] }]
        : [live]) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(live as never);
    const select = vi.fn();
    useSessionStore.setState({ selectSession: select } as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    await screen.findByTestId("hosting-panel");

    selectTab(/已结束/);
    expect(screen.getAllByText("#9")).toHaveLength(1);
    expect(screen.getAllByText("#2")).toHaveLength(1);
    const buttons = screen.getAllByRole("button", { name: "交回自动驾驶" });
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0] as HTMLElement);
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({
        name: "autopilot.adopt",
        payload: { sessionId: expect.stringMatching(/^sess-(old|cur)$/) },
      }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
    expect(screen.getByTestId("hosting-panel")).toBeTruthy();

    selectTab(/历史批次/);
    await screen.findByText("#8");
    expect(screen.queryByText("#9")).toBeNull();
  });

  it("supports confirmBatches toggle in start dialog and batch approval advance in panel", async () => {
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue(status({ confirmBatches: true }) as never);
    openStartDialog();

    const toggle = screen.getByRole("switch", { name: "批间确认下一批选单" }) as HTMLButtonElement;
    // Rolling is selected by default so batch-only confirm switch starts disabled without shifting layout
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(true);

    fireEvent.click(screen.getByText("整批"));
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    // Switching back to rolling disables the switch without removing it from layout
    fireEvent.click(screen.getByText("滚动"));
    expect(toggle.disabled).toBe(true);
    fireEvent.click(screen.getByText("整批"));
    expect(toggle.disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "开启全托管" }));
    await waitFor(() => expect(useHostingEntryStore.getState().request).toBeNull());
    expect(dispatch).toHaveBeenLastCalledWith({
      name: "autopilot.start",
      payload: { cwd: CWD, batchSize: 4, mode: "batch", confirmBatches: true, async: true },
    });
    cleanup();

    // Panel renders awaitingBatchApproval candidates and dispatches autopilot.advance
    const awaitingStatus = status({
      batch: 2,
      confirmBatches: true,
      awaitingBatchApproval: {
        nextBatch: 3,
        candidates: [
          { issueId: "github:acme/demo#901", title: "Next candidate 1" },
          { issueId: "github:acme/demo#902", title: "Next candidate 2" },
        ],
      },
    });
    dispatch.mockResolvedValueOnce(status({ batch: 3 }) as never);
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [awaitingStatus] : []) as never);
    useAutopilotStore.setState({
      byCwd: { [CWD]: awaitingStatus },
    });

    render(<HostingControl />);
    const chip = screen.getByTestId("topbar-hosting-control");
    expect(chip.textContent).toContain("AP · 待确认第 3 批");

    fireEvent.click(chip);
    const approvalBar = await screen.findByTestId("autopilot-batch-approval-bar");
    expect(approvalBar.textContent).toContain("第 3 批候选待确认");
    expect(approvalBar.textContent).toContain("#901");
    expect(approvalBar.textContent).toContain("Next candidate 1");

    fireEvent.click(screen.getByRole("button", { name: "放行第 3 批" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.advance",
        payload: { cwd: CWD, async: true },
      }),
    );
  });

  it("shows dispatching copy while async start is populating the first batch", async () => {
    const dispatchingStatus = status({
      batch: 1,
      items: [],
      dispatching: true,
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [dispatchingStatus] : []) as never);
    useAutopilotStore.setState({
      byCwd: {
        [CWD]: dispatchingStatus,
      },
    });

    render(<HostingControl />);
    const chip = screen.getByTestId("topbar-hosting-control");
    expect(chip.textContent).toContain("AP · 第 1 批 · 正在派发");
    fireEvent.click(chip);
    const panel = await screen.findByTestId("hosting-panel");
    expect(panel.textContent).toContain("正在后台派发本批 Issue…");
  });

  it("start dialog previews and sends a target", async () => {
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.plan" ? { available: 3, candidates: [] } : []) as never);
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue(status({ mode: "rolling" }) as never);
    openStartDialog();
    await screen.findByText("当前有 3 个可做");
    const input = screen.getByRole("spinbutton", { name: "目标数量" }) as HTMLInputElement;
    const confirm = screen.getByRole("button", { name: "开启全托管" }) as HTMLButtonElement;
    const hint = screen.getByTestId("autopilot-target-hint");
    expect(input.disabled).toBe(true);

    fireEvent.click(screen.getByText("指定数量"));
    expect(hint.textContent).toBe("目前只有 3 个可做，做完后等待新的。");
    fireEvent.change(input, { target: { value: "" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "2" } });
    expect(hint.textContent).toContain("完成 2 个后自动停止");
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.start",
        payload: { cwd: CWD, batchSize: 4, mode: "rolling", async: true, target: 2 },
      }),
    );
  });

  it("shows target progress, adjusts it live and keeps it after stopping", async () => {
    const live = status({
      mode: "rolling",
      items: [item(1, "merged"), item(2, "failed"), item(3, "running")],
      progress: {
        done: 1,
        failed: 1,
        running: 1,
        remaining: 1,
        outOfScope: 4,
        total: 3,
        target: 3,
      },
      queuedCandidates: [
        { issueId: "local:4", title: "In goal" },
        { issueId: "local:5", title: "Beyond goal" },
      ],
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [live] : []) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(live as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });
    render(<HostingControl />);
    const chip = screen.getByTestId("topbar-hosting-control");
    expect(chip.textContent).toContain("AP · 目标 1/3");
    fireEvent.click(chip);
    const panel = await screen.findByTestId("hosting-panel");
    expect(screen.getByTestId("autopilot-progress").textContent).toBe("目标 1/3");
    expect(screen.getByRole("tab", { name: /已结束/ }).textContent).toContain("失败 1");
    selectTab(/待排/);
    expect(panel.textContent).toContain("In goal");
    expect(panel.textContent).not.toContain("Beyond goal");
    expect(panel.textContent).toContain("另有 4 个不在本次目标内");

    openRunSettings();
    fireEvent.click(screen.getByRole("button", { name: "增加目标" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.set-target",
        payload: { cwd: CWD, target: 4 },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "全部做完" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.set-target",
        payload: { cwd: CWD, all: true },
      }),
    );
    act(() => {
      useAutopilotStore.getState().apply({ ...live, enabled: false, stoppedReason: "user" });
    });
    expect(chip.textContent).toContain("AP 已停止 · 完成 1/3");
  });

  it("opens as a bottom sheet on phones and turns an open-ended run into a counted one", async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      const live = status({
        mode: "rolling",
        items: [item(1, "running")],
        progress: { done: 2, running: 1, remaining: 3, total: 6 },
      });
      vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
        q.name === "autopilot.status" ? [live] : []) as never);
      const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(live as never);
      useAutopilotStore.setState({ byCwd: { [CWD]: live } });
      render(<HostingControl />);
      fireEvent.click(screen.getByTestId("topbar-hosting-control"));
      const panel = await screen.findByTestId("hosting-panel");
      expect(panel.closest("[data-layout-mode]")?.getAttribute("data-layout-mode")).toBe("compact");

      openRunSettings();
      fireEvent.click(screen.getByRole("button", { name: "指定数量" }));
      await waitFor(() =>
        expect(dispatch).toHaveBeenLastCalledWith({
          name: "autopilot.set-target",
          payload: { cwd: CWD, target: 6 },
        }),
      );
    } finally {
      cleanup();
      window.innerWidth = width;
    }
  });

  it("renders open-ended progress and grouped running/queued/finished sections in rolling mode", async () => {
    const rollingStatus = status({
      mode: "rolling",
      batchSize: 4,
      batch: 1,
      items: [
        item(1, "merged", { finishedAt: 100 }),
        item(2, "completed", { finishedAt: 200 }),
        item(3, "running", { sessionId: "s-3" }),
        item(4, "running", { sessionId: "s-4" }),
        item(5, "running", { sessionId: "s-5" }),
        item(6, "running", { sessionId: "s-6" }),
      ],
      progress: {
        done: 2,
        running: 4,
        remaining: 6,
        total: 12,
      },
      queuedCandidates: [
        { issueId: "github:acme/demo#7", title: "Queued issue 7", priority: "high" },
        { issueId: "github:acme/demo#8", title: "Queued issue 8" },
      ],
    });
    const querySpy = vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: {
      name: string;
    }) => (q.name === "autopilot.status" ? [rollingStatus] : [])) as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: rollingStatus } });
    useSessionStore.setState({ activeSessionId: "s-3" } as never);

    render(
      <>
        <HostingControl />
        <AutopilotSessionBanner />
      </>,
    );

    const chip = screen.getByTestId("topbar-hosting-control");
    expect(chip.textContent).toContain("AP · 已完成 2 · 剩余 10");
    expect(chip.textContent).not.toContain("第 1 批");

    const banner = screen.getByTestId("autopilot-session-banner");
    expect(banner.textContent).toContain("已完成 2 · 剩余 10");
    expect(banner.textContent).not.toContain("第 1 批");

    fireEvent.click(chip);
    const panel = await screen.findByTestId("hosting-panel");
    expect(screen.getByRole("tab", { name: /进行中/ }).textContent).toContain("4/4");
    expect(screen.getByRole("tab", { name: /待排/ }).textContent).toContain("6");
    expect(screen.getByRole("tab", { name: /已结束/ }).textContent).toContain("2");
    expect(screen.getAllByTestId("autopilot-item")).toHaveLength(4);
    selectTab(/待排/);
    expect(panel.textContent).toContain("#7");
    expect(panel.textContent).toContain("Queued issue 7");
    expect(screen.getAllByTestId("autopilot-priority").map((el) => el.textContent)).toEqual([
      "高优先级",
    ]);
    expect(panel.textContent).toContain("还有 4 个待排需求");
    selectTab(/已结束/);
    expect(screen.getAllByTestId("autopilot-item")).toHaveLength(2);
    expect(querySpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "autopilot.batches" }),
    );
  });

  it("shows a unified explanation, preview disclosure and quick action when goal is full", async () => {
    const live = status({
      mode: "rolling",
      batchSize: 4,
      items: [item(1, "running"), item(2, "running")],
      progress: {
        done: 0,
        running: 2,
        remaining: 0,
        outOfScope: 12,
        total: 2,
        target: 2,
      },
      queuedCandidates: [
        { issueId: "local:3", title: "Deferred issue 3" },
        { issueId: "local:4", title: "Deferred issue 4" },
      ],
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [live] : []) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(live as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });

    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    const panel = await screen.findByTestId("hosting-panel");
    selectTab(/待排/);

    expect(panel.textContent).not.toContain("没有待排的 Issue。");
    const emptyBlock = screen.getByTestId("autopilot-out-of-scope-empty");
    expect(emptyBlock.textContent).toContain("本次目标已排满");
    expect(emptyBlock.textContent).toContain("12");
    expect(panel.textContent).not.toContain("Deferred issue 3");

    fireEvent.click(screen.getByRole("button", { name: "查看未纳入项" }));
    expect(panel.textContent).toContain("Deferred issue 3");
    expect(panel.textContent).toContain("Deferred issue 4");
    expect(panel.textContent).toContain("其余 10 个未展开");

    fireEvent.click(screen.getByRole("button", { name: "切为全部做完" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.set-target",
        payload: { cwd: CWD, all: true },
      }),
    );
  });

  it("shows preview disclosure and quick action in the secondary banner when queued items also exist", async () => {
    const live = status({
      mode: "rolling",
      batchSize: 4,
      items: [item(1, "running")],
      progress: {
        done: 0,
        running: 1,
        remaining: 1,
        outOfScope: 3,
        total: 2,
        target: 2,
      },
      queuedCandidates: [
        { issueId: "local:2", title: "Queued in goal" },
        { issueId: "local:3", title: "Outside goal 3" },
      ],
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [live] : []) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(live as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });

    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    const panel = await screen.findByTestId("hosting-panel");
    selectTab(/待排/);

    const banner = screen.getByTestId("autopilot-out-of-scope-banner");
    expect(banner.textContent).toContain("另有 3 个不在本次目标内");
    expect(panel.textContent).toContain("Queued in goal");
    expect(panel.textContent).not.toContain("Outside goal 3");

    fireEvent.click(screen.getByRole("button", { name: "查看未纳入项" }));
    expect(panel.textContent).toContain("Outside goal 3");

    fireEvent.click(screen.getByRole("button", { name: "切为全部做完" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.set-target",
        payload: { cwd: CWD, all: true },
      }),
    );
  });

  it("uses batchSize floor when switching to a counted target while dispatching", async () => {
    const dispatching = status({
      mode: "rolling",
      batchSize: 4,
      dispatching: true,
      items: [],
      progress: { done: 0, running: 0, remaining: 0, total: 0 },
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [dispatching] : []) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue(dispatching as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: dispatching } });

    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    await screen.findByTestId("hosting-panel");

    openRunSettings();
    fireEvent.click(screen.getByRole("button", { name: "指定数量" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.set-target",
        payload: { cwd: CWD, target: 4 },
      }),
    );

    act(() => {
      useAutopilotStore.getState().apply(
        status({
          mode: "rolling",
          batchSize: 4,
          dispatching: true,
          items: [item(1, "merged"), item(2, "merged")],
          progress: { done: 2, running: 0, remaining: 0, total: 2 },
        }),
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "指定数量" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.set-target",
        payload: { cwd: CWD, target: 6 },
      }),
    );
  });

  async function openExcluded(remaining: number) {
    const live = status({
      mode: "rolling",
      items: [item(1, "running")],
      progress: { done: 0, running: 1, remaining, total: 1 + remaining },
      queuedCandidates: remaining ? [{ issueId: "local:2", title: "Queued one" }] : [],
      excludedCandidates: [
        {
          issueId: "local:8",
          title: "Held by claim",
          reason: "unreleased_claim",
          message: "认领已过期但未释放",
          action: {
            kind: "release_claim",
            command: "issue.release",
            params: { cwd: CWD, id: "local:8", force: true },
          },
        },
        {
          issueId: "local:9",
          title: "Has a branch",
          reason: "branch_or_pr_exists",
          message: "分支 issue-9 已存在",
        },
      ],
    });
    const query = vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: {
      name: string;
    }) => {
      if (q.name === "autopilot.status") return [live];
      if (q.name === "autopilot.plan") return { excluded: live.excludedCandidates?.slice(1) };
      return [];
    }) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: live } });
    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    const panel = await screen.findByTestId("hosting-panel");
    selectTab(/待排/);
    return { panel, query, dispatch };
  }

  it("expands held-back issues with reasons when nothing else is queued", async () => {
    const { panel } = await openExcluded(0);
    expect(panel.textContent).not.toContain("没有待排的 Issue。");
    expect(panel.textContent).toContain("有 2 个暂时被拦下");
    expect(screen.getAllByTestId("autopilot-excluded-item")).toHaveLength(2);
    expect(panel.textContent).toContain("认领未释放");
    expect(panel.textContent).toContain("已有分支或 PR");
    expect(panel.textContent).toContain("认领已过期但未释放");
    const toggle = screen.getByRole("button", { name: "暂不可排（2）" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps held-back issues collapsed while others are queued", async () => {
    const { panel } = await openExcluded(1);
    expect(panel.textContent).toContain("Queued one");
    expect(screen.queryByTestId("autopilot-excluded-item")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "暂不可排（2）" }));
    expect(screen.getAllByTestId("autopilot-excluded-item")).toHaveLength(2);
  });

  it("releases an expired claim and refreshes the held-back list", async () => {
    const { query, dispatch } = await openExcluded(0);
    fireEvent.click(screen.getByRole("button", { name: "释放过期锁" }));
    await waitFor(() => expect(screen.getAllByTestId("autopilot-excluded-item")).toHaveLength(1));
    expect(dispatch).toHaveBeenCalledWith({
      name: "issue.release",
      payload: { cwd: CWD, id: "local:8", force: true },
    });
    expect(query).toHaveBeenCalledWith({ name: "autopilot.plan", params: { cwd: CWD } });
  });

  it("cleans up leftover worktrees for an existing branch", async () => {
    const { dispatch } = await openExcluded(0);
    fireEvent.click(screen.getByRole("button", { name: "清理残留 Worktree" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({
        name: "git.worktree.prune",
        payload: { project: CWD, dryRun: false },
      }),
    );
  });

  it("renders teammate queue hold in top-bar chip and panel header, updating and clearing live", async () => {
    const held = status({
      mode: "rolling",
      batchSize: 4,
      items: [item(1, "running")],
      progress: { done: 0, running: 1, remaining: 3, total: 4 },
      queueHold: {
        since: 1_000,
        queued: 5,
        inUse: 6,
        limit: 6,
        resumeAt: 1,
      },
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [held] : []) as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: held } });

    render(<HostingControl />);
    const chip = screen.getByTestId("topbar-hosting-control");
    expect(chip.textContent).toContain("AP · 暂缓开工 · 排队 5 人");
    expect(chip.getAttribute("aria-label")).toContain("因队员排队暂缓开工");

    fireEvent.click(chip);
    await screen.findByTestId("hosting-panel");
    const notice = screen.getByTestId("autopilot-queue-hold-notice");
    expect(notice.textContent).toContain("因队员排队暂缓开工");
    expect(notice.textContent).toContain("排队 5 人（占用 6/6），降到 1 人后自动继续");

    // Live update with unlimited global cap omits "/null"
    act(() => {
      useAutopilotStore.getState().apply({
        ...held,
        queueHold: { since: 1_000, queued: 3, inUse: 2, limit: null, resumeAt: 1 },
      });
    });
    expect(chip.textContent).toContain("AP · 暂缓开工 · 排队 3 人");
    expect(screen.getByTestId("autopilot-queue-hold-notice").textContent).toContain(
      "排队 3 人（占用 2），降到 1 人后自动继续",
    );
    expect(screen.getByTestId("autopilot-queue-hold-notice").textContent).not.toContain("null");

    // English copy check
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    expect(chip.textContent).toContain("AP · Held · 3 queued");
    expect(screen.getByTestId("autopilot-queue-hold-notice").textContent).toContain(
      "Paused starting new issues — teammate queue is long",
    );
    expect(screen.getByTestId("autopilot-queue-hold-notice").textContent).toContain(
      "3 queued (2 in use); resumes automatically at 1 or fewer",
    );

    // Released: notice disappears and normal progress label returns
    act(() => {
      const { queueHold: _cleared, ...resumed } = held;
      useAutopilotStore.getState().apply(resumed);
    });
    expect(screen.queryByTestId("autopilot-queue-hold-notice")).toBeNull();
    expect(chip.textContent).not.toContain("Held");

    await act(async () => {
      await i18n.changeLanguage("zh-CN");
    });
  });

  it("coexists excluded candidates section in Queued tab with hand-back rows in Finished tab", async () => {
    const combined = status({
      mode: "rolling",
      batchSize: 2,
      batch: 2,
      items: [item(2, "running", { sessionId: "s-2" })],
      takenOver: [item(1, "taken_over", { sessionId: "s-1", finishedAt: 100 })],
      progress: { done: 1, running: 1, remaining: 0, total: 2 },
      excludedCandidates: [
        {
          issueId: "local:8",
          title: "Blocked by claim",
          reason: "unreleased_claim",
          message: "认领锁未释放",
          action: {
            kind: "release_claim",
            command: "issue.release",
            params: { cwd: CWD, id: "local:8", force: true },
          },
        },
      ],
    });
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "autopilot.status" ? [combined] : []) as never);
    useAutopilotStore.setState({ byCwd: { [CWD]: combined } });

    render(<HostingControl />);
    fireEvent.click(screen.getByTestId("topbar-hosting-control"));
    await screen.findByTestId("hosting-panel");

    // Queued tab shows excluded candidates section
    selectTab(/待排/);
    expect(await screen.findByTestId("autopilot-excluded")).toBeTruthy();
    expect(screen.getAllByTestId("autopilot-excluded-item")).toHaveLength(1);

    // Finished tab still shows the earlier-batch taken-over item with its hand-back button
    selectTab(/已结束/);
    expect(await screen.findByRole("button", { name: /交回/ })).toBeTruthy();
  });

  describe("items waiting for the user", () => {
    const MINUTE = 60_000;
    const waitingItem = (extra: Partial<NonNullable<AutopilotItemView["userWait"]>> = {}) =>
      item(2, "running", {
        sessionId: "s-2",
        userWait: {
          reason: "ask",
          title: "Which database should we use?",
          since: Date.now() - 5 * MINUTE,
          sessionId: "s-2-child",
          requestId: "ask-1",
          count: 1,
          ...extra,
        },
      });
    const show = async (live: AutopilotStatusView) => {
      vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) => {
        if (q.name === "autopilot.status") return [live];
        if (q.name === "session.get") {
          return { id: "s-2-child", cwd: CWD, status: "running", title: "Child" };
        }
        return [];
      }) as never);
      useAutopilotStore.setState({ byCwd: { [CWD]: live } });
      render(<HostingControl />);
      const chip = screen.getByTestId("topbar-hosting-control");
      fireEvent.click(chip);
      const panel = await screen.findByTestId("hosting-panel");
      return { chip, panel };
    };

    it("shows the label, reason, title and duration first, and leaves running rows unchanged", async () => {
      const { chip } = await show(
        status({
          mode: "rolling",
          items: [item(1, "running", { sessionId: "s-1" }), waitingItem({ count: 2 })],
          progress: { done: 1, running: 1, awaitingUser: 1, remaining: 2, total: 5 },
        }),
      );
      expect(chip.textContent).toBe("AP · 1 个等你处理 · 已完成 1 · 剩余 4");
      expect(chip.getAttribute("aria-label")).toContain("1 个等你处理");
      expect(screen.getByTestId("autopilot-progress").textContent).toBe(
        "已完成 1 · 剩余 4 · 1 个等你处理",
      );
      const tab = screen.getByRole("tab", { name: /进行中/ });
      expect(tab.textContent).toContain("1/4");
      expect(tab.textContent).toContain("等你处理 1");

      const [first, second] = screen.getAllByTestId("autopilot-item");
      expect(first?.dataset.waiting).toBe("ask");
      expect(first?.querySelector("[data-status-tone]")?.getAttribute("data-status-tone")).toBe(
        "waiting",
      );
      for (const text of ["等你处理", "提问", "共 2 项", "Which database should we use?", "已等待 5m"]) {
        expect(first?.textContent).toContain(text);
      }
      expect(second?.textContent).toBe("Issue 1#1开始时间未知");
      expect(second?.querySelector("[data-status-tone]")?.getAttribute("data-status-tone")).toBe(
        "running",
      );
    });

    it("opens the child session that raised the request, even when it is not loaded", async () => {
      const select = vi.fn();
      useSessionStore.setState({ sessions: [], selectSession: select } as never);
      await show(status({ items: [waitingItem({ reason: "approval" })] }));
      expect(screen.getByTestId("autopilot-user-wait").textContent).toContain("审批");
      fireEvent.click(screen.getByRole("button", { name: "Issue 2" }));
      await waitFor(() => expect(select).toHaveBeenCalledWith("s-2-child"));
      expect(select).toHaveBeenCalledTimes(1);
      expect(useSessionStore.getState().sessions.map((s) => s.id)).toContain("s-2-child");
    });

    it("does not look in progress or idle when everything waits for the user", async () => {
      const { chip } = await show(status({ items: [waitingItem(), item(3, "merged")] }));
      expect(chip.textContent).toBe("AP · 1 个等你处理 · 1/2");
      expect(chip.querySelector("[data-status-tone=waiting]")).toBeTruthy();
      expect(screen.getByTestId("autopilot-progress").textContent).toBe(
        "当前第 2 批 · 1/2 · 1 个等你处理",
      );
    });

    it("tells the user in the managed session what it is waiting for", () => {
      useSessionStore.setState({ connectionState: "connected", activeSessionId: "s-2" } as never);
      useAutopilotStore.setState({ byCwd: { [CWD]: status({ items: [waitingItem()] }) } });
      render(<AutopilotSessionBanner />);
      const banner = screen.getByTestId("autopilot-session-banner");
      expect(banner.textContent).toContain("等你回答提问");
      expect(banner.textContent).not.toContain("自动驾驶中");
    });

    it("counts waiting items with and without progress from Core", () => {
      const items = [item(1, "running"), waitingItem(), item(3, "merged")];
      expect(resolveAutopilotProgress(status({ items }))).toMatchObject({
        done: 1,
        running: 1,
        awaitingUser: 1,
        total: 3,
      });
      const progress = { done: 1, running: 2, remaining: 0, total: 3 };
      expect(resolveAutopilotProgress(status({ progress })).awaitingUser).toBe(0);
      // A leftover wait on a finished item does not count.
      const finished = { ...waitingItem(), state: "merged" as const };
      expect(resolveAutopilotProgress(status({ items: [finished] })).awaitingUser).toBe(0);
    });
  });

  describe("changing the driver", () => {
    const OTHER = "/w/other";
    const drivers = [
      { id: "external", label: "External", description: "ext", builtin: false },
      { id: "acme", label: "Acme Pilot", description: "Plugin driver", builtin: false },
    ];
    const current = (cwd = CWD, id = "external") =>
      status({ cwd, driver: { id, label: id === "acme" ? "Acme Pilot" : "External" } });

    async function openDialog(statuses: readonly AutopilotStatusView[]) {
      vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
        q.name === "autopilot.drivers"
          ? drivers
          : q.name === "autopilot.status"
            ? statuses
            : []) as never);
      useAutopilotStore.setState({ byCwd: Object.fromEntries(statuses.map((s) => [s.cwd, s])) });
      render(<HostingControl />);
      fireEvent.click(screen.getByTestId("topbar-hosting-control"));
      fireEvent.click(await screen.findByTestId("autopilot-change-driver"));
      await screen.findByTestId("autopilot-driver-field");
      return screen.getByRole<HTMLButtonElement>("button", { name: "更换" });
    }

    async function pickAcme() {
      fireEvent.keyDown(screen.getByRole("button", { name: "决策方" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: /Acme Pilot/ }));
    }

    it("hides the disabled secretary driver and warns on a project still driven by it", async () => {
      useSecretaryStore.setState({ enabled: false });
      const secretary = { id: "secretary", label: "Mira 秘书", description: "", builtin: true };
      vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
        q.name === "autopilot.drivers"
          ? [...drivers, secretary]
          : q.name === "autopilot.status"
            ? [current(CWD, "secretary")]
            : []) as never);
      useAutopilotStore.setState({ byCwd: { [CWD]: current(CWD, "secretary") } });
      render(<HostingControl />);
      fireEvent.click(screen.getByTestId("topbar-hosting-control"));
      expect(await screen.findByTestId("autopilot-driver-unavailable-notice")).toBeTruthy();
      fireEvent.click(screen.getByTestId("autopilot-change-driver"));
      await screen.findByTestId("autopilot-driver-field");
      // The current driver stays readable but cannot be confirmed again.
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "更换" }).disabled).toBe(true);

      cleanup();
      useAutopilotStore.setState({ byCwd: { [CWD]: current() } });
      render(<HostingControl />);
      fireEvent.click(screen.getByTestId("topbar-hosting-control"));
      fireEvent.click(await screen.findByTestId("autopilot-change-driver"));
      fireEvent.keyDown(await screen.findByRole("button", { name: "决策方" }), { key: "Enter" });
      expect(await screen.findByRole("menuitem", { name: /Acme Pilot/ })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: /秘书/ })).toBeNull();
      useSecretaryStore.setState({ enabled: null });
    });

    it("changes this project only, with confirm disabled until something differs", async () => {
      const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({
        ok: true,
        succeeded: 1,
        failed: 0,
        results: [{ cwd: CWD, ok: true, status: current(CWD, "acme") }],
      } as never);
      const success = vi.spyOn(toast, "success");
      const confirm = await openDialog([current()]);
      expect(confirm.disabled).toBe(true);
      expect(screen.queryByRole("button", { name: "仅本项目" })).toBeNull();

      await pickAcme();
      expect(confirm.disabled).toBe(false);
      fireEvent.click(confirm);
      await waitFor(() => expect(success).toHaveBeenCalledWith("已更换决策方"));
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.switch-driver",
        payload: { driver: "acme", cwd: CWD },
      });
      expect(useAutopilotStore.getState().byCwd[CWD]?.driver?.id).toBe("acme");
    });

    it("applies to all projects and lists the ones that were not switched", async () => {
      const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({
        ok: false,
        succeeded: 1,
        failed: 1,
        results: [
          { cwd: CWD, ok: true, status: current(CWD, "acme") },
          {
            cwd: OTHER,
            ok: false,
            error: { code: "AUTOPILOT_DRIVER_SWITCH_FAILED", message: "nope" },
          },
        ],
      } as never);
      const success = vi.spyOn(toast, "success");
      const confirm = await openDialog([current(), current(OTHER)]);
      await pickAcme();
      fireEvent.click(screen.getByRole("button", { name: "全部托管项目（2）" }));
      fireEvent.click(confirm);

      const failures = await screen.findByTestId("autopilot-switch-driver-failures");
      expect(failures.textContent).toContain("已更换 1 个项目，1 个未更换");
      expect(failures.textContent).toContain("other · 新的决策方未能接手");
      expect(success).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenLastCalledWith({
        name: "autopilot.switch-driver",
        payload: { driver: "acme", all: true },
      });
      expect(useAutopilotStore.getState().byCwd[CWD]?.driver?.id).toBe("acme");
      expect(useAutopilotStore.getState().byCwd[OTHER]?.driver?.id).toBe("external");
    });

    it("stays open and can be retried when nothing was switched", async () => {
      vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({
        ok: false,
        succeeded: 0,
        failed: 1,
        results: [{ cwd: CWD, ok: false, error: { code: "AUTOPILOT_NOT_RUNNING", message: "x" } }],
      } as never);
      const confirm = await openDialog([current()]);
      await pickAcme();
      fireEvent.click(confirm);
      const failures = await screen.findByTestId("autopilot-switch-driver-failures");
      expect(failures.textContent).toContain("无法更换决策方");
      expect(failures.textContent).toContain("这个项目已不在自动驾驶中");
      expect(confirm.disabled).toBe(false);
    });

    it("says the driver was not changed when start finds it already running", async () => {
      vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({
        ...current(),
        alreadyRunning: true,
        driverSwitched: false,
      } as never);
      const warning = vi.spyOn(toast, "warning");
      const success = vi.spyOn(toast, "success");
      openStartDialog();
      fireEvent.click(screen.getByRole("button", { name: "开启全托管" }));
      await waitFor(() => expect(warning).toHaveBeenCalled());
      expect(warning.mock.calls[0]?.[0]).toContain("决策方没有更换");
      expect(success).not.toHaveBeenCalled();
    });

    it("says the options were not applied when only those differ from the running ones", async () => {
      vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({
        ...current(),
        alreadyRunning: true,
      } as never);
      const warning = vi.spyOn(toast, "warning");
      const success = vi.spyOn(toast, "success");
      openStartDialog();
      fireEvent.click(screen.getByRole("button", { name: "开启全托管" }));
      await waitFor(() => expect(warning).toHaveBeenCalled());
      expect(warning.mock.calls[0]?.[0]).toBe(i18n.t("autopilot.start.optionsIgnored"));
      expect(warning.mock.calls[0]?.[0]).not.toContain("决策方没有更换");
      expect(success).not.toHaveBeenCalled();
    });

    it("shows when an item started, and nothing when that is unknown", async () => {
      const startedAt = new Date(2020, 0, 2, 9, 5).getTime();
      const live = status({ items: [item(1, "running", { startedAt }), item(2, "running")] });
      vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
        q.name === "autopilot.status" ? [live] : []) as never);
      useAutopilotStore.setState({ byCwd: { [CWD]: live } });
      render(<HostingControl />);
      fireEvent.click(screen.getByTestId("topbar-hosting-control"));
      await screen.findByTestId("hosting-panel");
      // Only the item with a known start has something to expand.
      fireEvent.click(screen.getByRole("button", { name: "详情" }));
      const started = screen.getAllByTestId("autopilot-item-started");
      expect(started).toHaveLength(1);
      expect(started[0]?.textContent).toMatch(/1\/2.*09:05 开始/);
    });
  });
});
