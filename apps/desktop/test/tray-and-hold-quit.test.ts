import { describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import {
  HoldToQuitController,
  isQuitShortcutKeyDown,
  isQuitShortcutReleaseKey,
} from "../src/lib/hold-to-quit.ts";
import {
  buildTraySyncPayload,
  resolveCloseWindowAction,
} from "../src/lib/tray-bridge.ts";
import type { ApprovalItem, SessionSummary } from "../src/store/session-store.ts";

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    runtimeId: "pi",
    cwd: "/tmp/demo",
    status: "idle",
    createdAt: 1_000,
    ...overrides,
  };
}

describe("HoldToQuitController", () => {
  it("advances circular progress smoothly while held and fires onComplete once at duration", () => {
    const onComplete = vi.fn();
    const snapshots: Array<{ phase: string; progress: number }> = [];
    const ctrl = new HoldToQuitController({
      durationMs: 1000,
      onComplete,
      onChange: (s) => snapshots.push({ phase: s.phase, progress: s.progress }),
    });

    ctrl.pressStart(100);
    expect(ctrl.snapshot()).toEqual({
      phase: "holding",
      progress: 0,
      visible: true,
    });

    // Repeated keydown during OS auto-repeat must not reset start timestamp
    ctrl.pressStart(350);
    ctrl.tick(600);
    expect(ctrl.snapshot().phase).toBe("holding");
    expect(ctrl.snapshot().progress).toBeCloseTo(0.5, 5);
    expect(onComplete).not.toHaveBeenCalled();

    ctrl.tick(1100);
    expect(ctrl.snapshot()).toEqual({
      phase: "completed",
      progress: 1,
      visible: false,
    });
    expect(onComplete).toHaveBeenCalledTimes(1);

    // Extra ticks after completion do not re-fire onComplete
    ctrl.tick(1500);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(snapshots.length).toBeGreaterThan(2);
  });

  it("hides immediately upon releasing early without quitting", () => {
    const onComplete = vi.fn();
    const ctrl = new HoldToQuitController({
      durationMs: 1000,
      onComplete,
    });

    ctrl.pressStart(0);
    ctrl.tick(400);
    expect(ctrl.snapshot().progress).toBeCloseTo(0.4, 5);

    ctrl.release();
    expect(ctrl.snapshot()).toEqual({
      phase: "hidden",
      progress: 0,
      visible: false,
    });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("restarts holding cleanly from 0 if pressed again after releasing", () => {
    const onComplete = vi.fn();
    const ctrl = new HoldToQuitController({
      durationMs: 1000,
      onComplete,
    });

    ctrl.pressStart(0);
    ctrl.tick(500);
    ctrl.release();
    expect(ctrl.snapshot().visible).toBe(false);

    ctrl.pressStart(600);
    expect(ctrl.snapshot()).toEqual({
      phase: "holding",
      progress: 0,
      visible: true,
    });
    ctrl.tick(1100);
    expect(ctrl.snapshot().progress).toBeCloseTo(0.5, 5);
    ctrl.tick(1600);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("cancels immediately on Escape or window blur without quitting", () => {
    const onComplete = vi.fn();
    const ctrl = new HoldToQuitController({
      durationMs: 1000,
      onComplete,
    });

    ctrl.pressStart(0);
    ctrl.tick(750);
    ctrl.cancel();
    expect(ctrl.snapshot()).toEqual({
      phase: "hidden",
      progress: 0,
      visible: false,
    });
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe("Quit shortcut matchers", () => {
  it("matches ⌘Q on macOS and rejects extra modifiers", () => {
    expect(
      isQuitShortcutKeyDown(
        { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, code: "KeyQ", key: "q" },
        true,
      ),
    ).toBe(true);
    expect(
      isQuitShortcutKeyDown(
        { metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, code: "KeyQ", key: "Q" },
        true,
      ),
    ).toBe(false);
    expect(
      isQuitShortcutReleaseKey({ code: "MetaLeft", key: "Meta" }, true),
    ).toBe(true);
    expect(isQuitShortcutReleaseKey({ code: "KeyQ", key: "q" }, true)).toBe(true);
  });

  it("matches Ctrl+Q on Windows/Linux", () => {
    expect(
      isQuitShortcutKeyDown(
        { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, code: "KeyQ", key: "q" },
        false,
      ),
    ).toBe(true);
    expect(
      isQuitShortcutReleaseKey({ code: "ControlLeft", key: "Control" }, false),
    ).toBe(true);
  });
});

describe("buildTraySyncPayload", () => {
  it("prioritizes pending approvals ahead of running sessions and skips archived/disposed", async () => {
    await i18n.changeLanguage("zh-CN");
    const sessions: SessionSummary[] = [
      makeSession({ id: "s-run", status: "running", title: "重构侧栏组件" }),
      makeSession({ id: "s-gate", status: "running", title: "修复数据库迁移脚本" }),
      makeSession({ id: "s-arch", status: "running", archived: true, title: "旧会话" }),
      makeSession({ id: "s-disp", status: "disposed", title: "已销毁" }),
    ];
    const approvals: Record<string, ApprovalItem[]> = {
      "s-gate": [
        {
          id: "ap-1",
          sessionId: "s-gate",
          action: "bash",
          detail: {},
          status: "pending",
          timestamp: 2_000,
        },
      ],
    };

    const payload = buildTraySyncPayload({
      sessions,
      sessionTitles: {},
      approvalsBySession: approvals,
      t: i18n.t.bind(i18n),
    });

    expect(payload.labels.statusLine).toBe("Mira · 1 个待审批 · 1 个运行中");
    expect(payload.activeItems).toEqual([
      { id: "s-gate", label: "● 待审批：修复数据库迁移脚本" },
      { id: "s-run", label: "● 运行中：重构侧栏组件" },
    ]);
    expect(payload.labels.closeWindow).toBe("关闭窗口");
    expect(payload.labels.quit).toBe("退出 Mira");
  });

  it("formats idle state in English when language is en", async () => {
    await i18n.changeLanguage("en");
    const payload = buildTraySyncPayload({
      sessions: [makeSession({ id: "s-idle", status: "idle" })],
      sessionTitles: {},
      approvalsBySession: {},
      t: i18n.t.bind(i18n),
    });

    expect(payload.labels.statusLine).toBe("Mira · Ready");
    expect(payload.labels.tooltip).toBe("Mira");
    expect(payload.activeItems).toEqual([]);
    expect(payload.labels.closeWindow).toBe("Close Window");
    expect(payload.labels.quit).toBe("Quit Mira");
  });
});

describe("resolveCloseWindowAction", () => {
  it("returns to the new-session page when viewing a session with messages", () => {
    expect(
      resolveCloseWindowAction({
        activeSessionId: "s-1",
        loadingHistory: false,
        isChildSession: false,
        hasMessages: true,
        hasActiveAgent: false,
      }),
    ).toBe("return-to-new-session");
  });

  it("returns to the new-session page while session history is loading or in a child/agent session", () => {
    expect(
      resolveCloseWindowAction({
        activeSessionId: "s-1",
        loadingHistory: true,
        isChildSession: false,
        hasMessages: false,
        hasActiveAgent: false,
      }),
    ).toBe("return-to-new-session");

    expect(
      resolveCloseWindowAction({
        activeSessionId: "s-child",
        loadingHistory: false,
        isChildSession: true,
        hasMessages: false,
        hasActiveAgent: false,
      }),
    ).toBe("return-to-new-session");

    expect(
      resolveCloseWindowAction({
        activeSessionId: "s-agent",
        loadingHistory: false,
        isChildSession: false,
        hasMessages: false,
        hasActiveAgent: true,
      }),
    ).toBe("return-to-new-session");
  });

  it("closes the app window when already on the new-session page", () => {
    expect(
      resolveCloseWindowAction({
        activeSessionId: null,
        loadingHistory: false,
        isChildSession: false,
        hasMessages: false,
        hasActiveAgent: false,
      }),
    ).toBe("close-window");

    expect(
      resolveCloseWindowAction({
        activeSessionId: "draft-1",
        loadingHistory: false,
        isChildSession: false,
        hasMessages: false,
        hasActiveAgent: false,
      }),
    ).toBe("close-window");
  });
});
