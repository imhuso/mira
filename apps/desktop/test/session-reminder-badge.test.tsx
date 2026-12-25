// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import {
  resolveReminderContent,
  SessionReminderBadge,
} from "../src/components/SessionReminderBadge.tsx";
import { AutomationsPanel } from "../src/components/automations/AutomationsPanel.tsx";
import {
  type AutomationRunView,
  type AutomationView,
  useAutomationsStore,
} from "../src/store/automations-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

function makeReminder(overrides: Partial<AutomationView> & { id: string; name: string }): AutomationView {
  const now = Date.now();
  return {
    scope: { kind: "project", projectId: "p1", cwd: "/w/mira" },
    enabled: true,
    trigger: { kind: "once", at: now + 22 * 60_000 },
    action: { kind: "prompt", prompt: overrides.name, session: { reuse: "s1" } },
    policy: {
      overlap: "queue",
      catchUp: "once",
      jitterSeconds: 0,
      maxItemsPerRun: 1,
      maxActiveSessions: 1,
      runTimeoutMinutes: 120,
      maxConsecutiveFailures: 3,
      notify: { on: ["failed"] },
    },
    createdAt: now,
    updatedAt: now,
    metadata: { ownerSessionId: "s1" },
    state: {
      nextRunAt: now + 22 * 60_000,
      consecutiveFailures: 0,
      baselineDone: true,
    },
    activeSessions: 0,
    maxActiveSessions: 1,
    ...overrides,
  } as AutomationView;
}

describe("resolveReminderContent", () => {
  it("hides auto-truncated prefix name so the full prompt is not duplicated", () => {
    const prompt = "复查 #3423 是否已合并并通过 CI，如果仍未完成则检查最新日志\n并汇总阻塞原因。";
    const autoName = prompt.split(/\r?\n/)[0]!.slice(0, 60);
    expect(
      resolveReminderContent({
        name: autoName,
        action: { kind: "prompt", prompt, session: { reuse: "s1" } },
      }),
    ).toEqual({ title: null, body: prompt });
  });

  it("keeps custom label alongside the full prompt", () => {
    const prompt = "检查 GitHub Actions 状态，如果全绿就通知维护者确认合并。";
    expect(
      resolveReminderContent({
        name: "PR 复查提醒",
        action: { kind: "prompt", prompt, session: { reuse: "s1" } },
      }),
    ).toEqual({ title: "PR 复查提醒", body: prompt });
  });
});

describe("SessionReminderBadge", () => {
  beforeAll(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    useSessionStore.setState({
      connectionState: "disconnected",
      activeSessionId: "s1",
      sessions: [{ id: "s1", cwd: "/w/mira", title: "测试会话" } as never],
    });
    useAutomationsStore.setState({
      automations: [],
      runningIds: [],
      sources: [],
      actions: [],
      runsByAutomation: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useSessionStore.setState({ activeSessionId: null, sessions: [] });
    useAutomationsStore.setState({ automations: [], runningIds: [] });
  });

  it("opens popover on click with full multi-line prompt, ordering, dedup, and cron details", async () => {
    const now = Date.now();
    const longPrompt =
      "复查 #3423 是否已经通过 CI 并且没有新的冲突记录，同时核对部署日志输出是否完全正常。\n如果仍然有失败项请拉取详细堆栈并汇报。";
    const autoName = longPrompt.split("\n")[0]!.slice(0, 60);

    useAutomationsStore.setState({
      automations: [
        makeReminder({
          id: "rem-cron",
          name: "队列巡检",
          trigger: { kind: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
          action: { kind: "prompt", prompt: "巡检发布队列与未处理告警", session: { reuse: "s1" } },
          state: { nextRunAt: now + 90 * 60_000, consecutiveFailures: 0, baselineDone: true },
        }),
        makeReminder({
          id: "rem-once",
          name: autoName,
          trigger: { kind: "once", at: now + 22 * 60_000 },
          action: { kind: "prompt", prompt: longPrompt, session: { reuse: "s1" } },
          state: { nextRunAt: now + 22 * 60_000, consecutiveFailures: 0, baselineDone: true },
        }),
      ],
    });

    render(<SessionReminderBadge />);
    const trigger = screen.getByTestId("topbar-session-reminder");
    await act(async () => {
      fireEvent.click(trigger);
    });

    const panel = await screen.findByTestId("session-reminder-panel");
    const items = within(panel).getAllByTestId("session-reminder-item");
    expect(items).toHaveLength(2);

    // Soonest reminder appears first and does not duplicate its truncated auto-name.
    expect(items[0]!.textContent).toContain(longPrompt);
    expect(items[0]!.textContent?.split(autoName)).toHaveLength(2);

    // Custom-labeled cron reminder shows title, full prompt, schedule description, and timezone.
    expect(items[1]!.textContent).toContain("队列巡检");
    expect(items[1]!.textContent).toContain("巡检发布队列与未处理告警");
    expect(items[1]!.textContent).toContain("Asia/Shanghai");
    expect(items[1]!.textContent).toContain("09:00");
  });

  it("triggers a reminder now and cancels via confirmation dialog", async () => {
    const runNowSpy = vi.fn(async () => ({
      id: "run_1",
      automationId: "rem-1",
      trigger: "manual",
      status: "ok",
      startedAt: Date.now(),
      items: [],
      sessionIds: ["s1"],
    }) as AutomationRunView);
    const removeSpy = vi.fn(async () => {});

    useAutomationsStore.setState({
      automations: [
        makeReminder({
          id: "rem-1",
          name: "复查 #3423",
          action: { kind: "prompt", prompt: "检查 #3423 的 CI 状态", session: { reuse: "s1" } },
        }),
      ],
      runNow: runNowSpy,
      removeAutomation: removeSpy,
    });

    render(<SessionReminderBadge />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("topbar-session-reminder"));
    });

    const panel = await screen.findByTestId("session-reminder-panel");
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "立即触发" }));
    });
    expect(runNowSpy).toHaveBeenCalledWith("rem-1");

    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "取消提醒" }));
    });

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("取消这条提醒？");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "取消提醒" }));
    });
    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith("rem-1"));
  });
});

describe("AutomationsPanel reminder row expansion", () => {
  beforeAll(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    useSessionStore.setState({
      connectionState: "disconnected",
      sessions: [{ id: "s1", cwd: "/w/mira", title: "测试会话" } as never],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("expands full reminder prompt and supports triggering now", async () => {
    const runNowSpy = vi.fn(async () => ({
      id: "run_2",
      automationId: "rem-panel-1",
      trigger: "manual",
      status: "ok",
      startedAt: Date.now(),
      items: [],
      sessionIds: ["s1"],
    }) as AutomationRunView);
    const fullPrompt = "请复查 #3423 并在合并后清理分支。\n补充：确认没有遗留报警。";

    useAutomationsStore.setState({
      automations: [
        makeReminder({
          id: "rem-panel-1",
          name: "PR 跟进提醒",
          trigger: { kind: "cron", expr: "0 10 * * 1-5", timezone: "UTC" },
          action: { kind: "prompt", prompt: fullPrompt, session: { reuse: "s1" } },
        }),
      ],
      runningIds: [],
      sources: [],
      actions: [],
      runsByAutomation: {},
      runNow: runNowSpy,
    });

    const onJumpToSession = vi.fn();
    render(
      <AutomationsPanel
        mode="project"
        projectPath="/w/mira"
        projectName="mira"
        onJumpToSession={onJumpToSession}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /提醒/ }));
    });

    const row = screen.getByTestId("automation-reminder-row");
    const expandBtn = within(row).getByRole("button", { name: "展开提醒详情" });
    await act(async () => {
      fireEvent.click(expandBtn);
    });

    expect(onJumpToSession).not.toHaveBeenCalled();
    expect(within(row).getByTestId("automation-reminder-prompt").textContent).toBe(fullPrompt);
    expect(row.textContent).toContain("UTC");

    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "立即触发" }));
    });
    expect(runNowSpy).toHaveBeenCalledWith("rem-panel-1", undefined);
  });
});
