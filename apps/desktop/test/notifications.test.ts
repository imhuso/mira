import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import {
  distillNotificationBody,
  formatSystemNotification,
  measureVisualUnits,
  splitTitleAndSource,
} from "../src/lib/notification-format.ts";
import {
  NotificationDispatcher,
  type NotificationDeliveryPayload,
} from "../src/lib/notifications.ts";

describe("NotificationDispatcher (E3)", () => {
  it("suppresses notification when window is focused on the same session and forwards subtitle + threadId", async () => {
    const delivered: NotificationDeliveryPayload[] = [];
    const dispatcher = new NotificationDispatcher({
      now: () => 10_000,
      isWindowFocused: () => true,
      getActiveSessionId: () => "s1",
      deliver: (req) => {
        delivered.push(req);
      },
    });

    const sentSame = await dispatcher.notify({
      sessionId: "s1",
      eventType: "done",
      title: "Session 1",
      subtitle: "已完成 · mira",
      body: "Finished",
      threadId: "mira:mira",
    });
    expect(sentSame).toBe(false);
    expect(delivered).toHaveLength(0);

    const sentOther = await dispatcher.notify({
      sessionId: "s2",
      eventType: "done",
      title: "Session 2",
      subtitle: "已完成 · mira",
      body: "Finished",
      threadId: "mira:mira",
    });
    expect(sentOther).toBe(true);
    expect(delivered).toEqual([
      {
        sessionId: "s2",
        title: "Session 2",
        subtitle: "已完成 · mira",
        body: "Finished",
        threadId: "mira:mira",
        sound: false,
      },
    ]);
  });

  it("stops popups while the desktop channel is off and resumes them after", async () => {
    let delivered = 0;
    const dispatcher = new NotificationDispatcher({
      isWindowFocused: () => false,
      deliver: () => {
        delivered += 1;
      },
    });
    const req = { sessionId: "s1", eventType: "done", title: "S1", body: "Done" } as const;
    dispatcher.patchKey("notifications.desktop", false);
    expect(await dispatcher.notify(req)).toBe(false);
    dispatcher.setConfig({ ...dispatcher.getConfig(), desktop: false });
    expect(await dispatcher.notify(req)).toBe(false);
    dispatcher.patchKey("notifications.desktop", true);
    expect(await dispatcher.notify(req)).toBe(true);
    expect(delivered).toBe(1);
  });

  it("merges notifications for the same session within mergeWindowSec", async () => {
    let clock = 100_000;
    const delivered: string[] = [];
    const dispatcher = new NotificationDispatcher({
      now: () => clock,
      isWindowFocused: () => false,
      getActiveSessionId: () => null,
      deliver: (req) => {
        delivered.push(req.body);
      },
    });

    expect(
      await dispatcher.notify({
        sessionId: "s1",
        eventType: "needsInput",
        title: "S1",
        body: "First",
      }),
    ).toBe(true);

    // Within 30s default merge window -> suppressed
    clock += 10_000;
    expect(
      await dispatcher.notify({
        sessionId: "s1",
        eventType: "stalled",
        title: "S1",
        body: "Second",
      }),
    ).toBe(false);

    // After 30s window -> delivered
    clock += 25_000;
    expect(
      await dispatcher.notify({
        sessionId: "s1",
        eventType: "done",
        title: "S1",
        body: "Third",
      }),
    ).toBe(true);
    expect(delivered).toEqual(["First", "Third"]);
  });

  it("respects notifications.enabled and per-event toggles via patchKey", async () => {
    const delivered: string[] = [];
    const dispatcher = new NotificationDispatcher({
      isWindowFocused: () => false,
      deliver: (req) => {
        delivered.push(req.body);
      },
    });

    dispatcher.patchKey("notifications.events.done", false);
    expect(
      await dispatcher.notify({
        sessionId: "s1",
        eventType: "done",
        title: "S1",
        body: "Done",
      }),
    ).toBe(false);

    expect(
      await dispatcher.notify({
        sessionId: "s1",
        eventType: "error",
        title: "S1",
        body: "Boom",
      }),
    ).toBe(true);

    dispatcher.patchKey("notifications.enabled", false);
    expect(
      await dispatcher.notify({
        sessionId: "s2",
        eventType: "error",
        title: "S2",
        body: "Boom 2",
      }),
    ).toBe(false);

    expect(delivered).toEqual(["Boom"]);
  });
});

describe("formatSystemNotification & distillNotificationBody", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("splits automation prefix into subtitle source and keeps title on a single line", async () => {
    await i18n.changeLanguage("zh-CN");
    const split = splitTitleAndSource(
      "运行洞察 · 每日检查: 重复出现的工具错误: eval",
      { automationName: "运行洞察 · 每日检查" },
    );
    expect(split).toEqual({
      subject: "重复出现的工具错误: eval",
      sourceLabel: "运行洞察",
    });

    const formatted = formatSystemNotification({
      statusKind: "done",
      session: {
        id: "s-insights",
        title: "运行洞察 · 每日检查: 重复出现的工具错误: eval",
        cwd: "/Users/alice/Workspace/github.com/acme/demo",
        metadata: { automationName: "运行洞察 · 每日检查" },
      },
      rawBody:
        "无重复 Issue，已新建 https://github.com/acme/demo/issues/3（标签 mira:insights），正文含证据、定位到 packages/app/src/tools/eval-tool.ts 的 spawn 逻辑及容错建议。",
    });

    expect(formatted.title).toBe("重复出现的工具错误: eval");
    expect(formatted.subtitle).toBe("已完成 · demo · 运行洞察");
    expect(formatted.body).toBe(
      "已新建 Issue #3，定位到 eval-tool.ts 的 spawn 逻辑及容错建议",
    );
    expect(formatted.threadId).toBe("mira:demo:运行洞察");
    expect(measureVisualUnits(formatted.title)).toBeLessThanOrEqual(36);
    expect(measureVisualUnits(formatted.body)).toBeLessThanOrEqual(92);
  });

  it("strips repeated Issue #N prefixes, commit hashes, and test/lock ceremony from GitHub issue outcomes", async () => {
    await i18n.changeLanguage("zh-CN");

    const case1 = formatSystemNotification({
      statusKind: "done",
      session: {
        id: "s-gh-2",
        title: "#2 重复出现的工具错误: bash",
        projectCwd: "/Users/alice/Workspace/github.com/acme/demo",
      },
      rawBody:
        "Issue #2 已修复并关闭：在 runtime-pi 注入 message_end 纠错指引扩展，Tool not found 错误附可用工具清单与相近名建议并写入 transcript，端到端集成测试验证通过，已推送。",
    });
    expect(case1.title).toBe("#2 重复出现的工具错误: bash");
    expect(case1.subtitle).toBe("已完成 · demo");
    expect(case1.body).toBe(
      "在 runtime-pi 注入 message_end 纠错指引扩展，Tool not found 错误附可用工具清单与相近名建议",
    );

    const case2 = formatSystemNotification({
      statusKind: "done",
      session: {
        id: "s-gh-3",
        title: "#3 重复出现的工具错误: eval",
        projectCwd: "/Users/alice/Workspace/github.com/acme/demo",
      },
      rawBody:
        "Issue #3 已修复：commit 791598b 推送至 main，eval 解释器缺失时给出可读错误，测试 6/6 通过，issue 已关闭并释放认领锁。",
    });
    expect(case2.title).toBe("#3 重复出现的工具错误: eval");
    expect(case2.subtitle).toBe("已完成 · demo");
    expect(case2.body).toBe("eval 解释器缺失时给出可读错误");

    const case3 = formatSystemNotification({
      statusKind: "done",
      session: {
        id: "s-gh-1",
        title: "#1 重复出现的工具错误: bash",
        projectCwd: "/Users/alice/Workspace/github.com/acme/demo",
      },
      rawBody:
        "Issue #1 已完成：sleep 轮询拦截文案改为可照抄的替代方案模板 + 重复犯错升级提示，测试通过，已推送 (1fed8ba) 并关闭 Issue。",
    });
    expect(case3.title).toBe("#1 重复出现的工具错误: bash");
    expect(case3.subtitle).toBe("已完成 · demo");
    expect(case3.body).toBe(
      "sleep 轮询拦截文案改为可照抄的替代方案模板 + 重复犯错升级提示",
    );
  });

  it("humanizes PR URLs without duplicating Issue/PR labels and renders English subtitles cleanly", async () => {
    await i18n.changeLanguage("en");

    expect(
      distillNotificationBody(
        "Opened PR https://github.com/acme/demo/pull/42 for `packages/kernel/src/event-bus.ts`.",
      ),
    ).toBe("Opened PR #42 for event-bus.ts");

    const approval = formatSystemNotification({
      statusKind: "waiting_approval",
      session: {
        id: "s-en",
        title: "Refactor notification pipeline",
        cwd: "/Users/alice/Workspace/github.com/acme/demo",
      },
      rawBody: "",
    });
    expect(approval.title).toBe("Refactor notification pipeline");
    expect(approval.subtitle).toBe("Awaiting approval · demo");
    expect(approval.body).toBe("Approve the pending action to continue");
  });
});
