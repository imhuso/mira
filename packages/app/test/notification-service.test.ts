import { createKernel, definePlugin } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  PLUGIN_NOTIFICATION_TOPIC,
  type ChannelOutboundMessage,
  type ChannelProvider,
  type NotificationsConfig,
  type PluginNotificationPayload,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  APP_SERVICE_NAME,
  AppPluginHost,
  ChannelService,
  NOTIFICATION_SERVICE_NAME,
  NotificationService,
} from "../src/index.ts";

function makeConfig(overrides: Partial<NotificationsConfig> = {}): NotificationsConfig {
  return {
    enabled: true,
    events: {
      needsInput: true,
      done: true,
      error: true,
      stalled: true,
      teamAlert: true,
    },
    suppressWhenFocused: true,
    mergeWindowSec: 30,
    sound: false,
    channels: [],
    ...overrides,
  };
}

describe("NotificationService (unified notification channels)", () => {
  it("fans out notifications from business plugins to all globally enabled channel plugins without coupling", async () => {
    const kernel = createKernel();
    const channels = new ChannelService(kernel);
    let currentConfig = makeConfig({ channels: ["mock-tg", "mock-feishu"] });
    const notifications = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () => currentConfig,
    });

    const delivered: Array<{ channelId: string; msg: ChannelOutboundMessage }> = [];
    const desktopEvents: PluginNotificationPayload[] = [];
    kernel.events.on<PluginNotificationPayload>(PLUGIN_NOTIFICATION_TOPIC, (ev) => {
      desktopEvents.push(ev);
    });

    const tgPlugin = definePlugin({
      id: "mock-tg",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const provider: ChannelProvider = {
          id: "mock-tg",
          name: "Mock Telegram",
          status: () => ({ state: "connected", updatedAt: Date.now() }),
          async send(msg) {
            delivered.push({ channelId: "mock-tg", msg });
            return { ok: true, messageId: "tg-1" };
          },
        };
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);
      },
    });

    const feishuPlugin = definePlugin({
      id: "mock-feishu",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const provider: ChannelProvider = {
          id: "mock-feishu",
          name: "Mock Feishu",
          status: () => ({ state: "connected", updatedAt: Date.now() }),
          async send(msg) {
            delivered.push({ channelId: "mock-feishu", msg });
            return { ok: true, messageId: "fs-1" };
          },
        };
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);
      },
    });

    const unusedSlackPlugin = definePlugin({
      id: "mock-slack",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const provider: ChannelProvider = {
          id: "mock-slack",
          name: "Mock Slack",
          status: () => ({ state: "disconnected" }),
          async send(msg) {
            delivered.push({ channelId: "mock-slack", msg });
            return { ok: true };
          },
        };
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);
      },
    });

    kernel.registerAll([tgPlugin, feishuPlugin, unusedSlackPlugin]);
    await kernel.reconcile();

    // listChannels reports enabled flag from global notifications.channels
    const listed = notifications.listChannels();
    expect(listed.map((c) => ({ id: c.id, enabled: c.enabled }))).toEqual([
      { id: "mock-feishu", enabled: true },
      { id: "mock-slack", enabled: false },
      { id: "mock-tg", enabled: true },
    ]);

    // Unified dispatch hits desktop + enabled channels only
    currentConfig = makeConfig({
      channels: ["mock-tg", "mock-feishu"],
      levels: ["needs-user", "error", "stalled", "budget", "info"],
    });
    const result = await notifications.notify({
      source: "github-issues",
      title: "PR 已合并",
      message: "#42 已自动标记完成",
      tone: "success",
      channelText: "[GitHub] PR #99 已合并，#42 已自动标记完成",
    });

    expect(result.desktop).toBe(true);
    expect(desktopEvents).toHaveLength(1);
    expect(desktopEvents[0]?.pluginId).toBe("github-issues");
    expect(result.channels).toHaveLength(2);
    expect(result.channels.every((c) => c.ok)).toBe(true);
    expect(delivered.map((d) => d.channelId).sort()).toEqual([
      "mock-feishu",
      "mock-tg",
    ]);
    expect(delivered[0]?.msg.format).toBe("markdown");
    expect(delivered[0]?.msg.text).toBe(
      "[GitHub] PR #99 已合并，#42 已自动标记完成",
    );

    // Default levels filter suppresses info on external channels while keeping desktop notice
    delivered.length = 0;
    currentConfig = makeConfig({ channels: ["mock-tg"] });
    const filteredInfo = await notifications.notify({
      source: "github-issues",
      title: "常规进度",
      message: "已完成步骤",
      level: "info",
    });
    expect(filteredInfo.desktop).toBe(true);
    expect(filteredInfo.filteredByLevel).toBe(true);
    expect(filteredInfo.channels).toHaveLength(0);
    expect(delivered).toHaveLength(0);

    // Error level passes default filter, formats as Markdown card, and truncates long errors to <= 300 chars
    const longErr = "E".repeat(420);
    const errRes = await notifications.notify({
      source: "core",
      title: "任务出错",
      message: longErr,
      level: "error",
      navigate: { kind: "session", sessionId: "sess-1" },
    });
    expect(errRes.channels).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.msg.format).toBe("markdown");
    expect(delivered[0]?.msg.text).toContain("**任务出错**");
    expect(delivered[0]?.msg.text).toContain("mira://session/sess-1");
    expect(delivered[0]?.msg.text.length).toBeLessThan(380);

    // Master switch off suppresses external channel fan-out
    delivered.length = 0;
    currentConfig = makeConfig({ enabled: false, channels: ["mock-tg"] });
    const disabledRes = await notifications.notify({
      source: "github-issues",
      message: "muted",
    });
    expect(disabledRes.channels).toHaveLength(0);
    expect(delivered).toHaveLength(0);

    await kernel.dispose();
  });

  it("isolates failing or missing channels and integrates with AppPluginHost.notify", async () => {
    const kernel = createKernel();
    const channels = new ChannelService(kernel);
    const notifications = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () =>
        makeConfig({ channels: ["missing-chan", "flaky-chan", "healthy-chan"] }),
    });
    kernel.services.register(NOTIFICATION_SERVICE_NAME, notifications, "core");

    const received: string[] = [];
    const flaky = definePlugin({
      id: "flaky-chan",
      builtin: true,
      api: "^1",
      apply(ctx) {
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, {
          id: "flaky-chan",
          name: "Flaky",
          status: () => ({ state: "error", error: "network down" }),
          async send() {
            throw new Error("boom");
          },
        } satisfies ChannelProvider);
      },
    });
    const healthy = definePlugin({
      id: "healthy-chan",
      builtin: true,
      api: "^1",
      apply(ctx) {
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, {
          id: "healthy-chan",
          name: "Healthy",
          status: () => ({ state: "connected" }),
          async send(msg) {
            received.push(msg.text);
            return { ok: true, messageId: "ok-1" };
          },
        } satisfies ChannelProvider);
      },
    });
    kernel.registerAll([flaky, healthy]);
    await kernel.reconcile();

    const res = await notifications.notify({
      source: "cli",
      title: "Build",
      message: "Green",
      level: "needs-user",
    });
    expect(res.desktop).toBe(true);
    expect(res.channels).toEqual([
      {
        channelId: "missing-chan",
        ok: false,
        error: 'Channel "missing-chan" is not registered',
      },
      { channelId: "flaky-chan", ok: false, error: "boom" },
      { channelId: "healthy-chan", ok: true, messageId: "ok-1" },
    ]);
    expect(received).toEqual(["**Build**\nGreen"]);

    // Verify AppPluginHost.forPlugin(...).notify routes through NotificationService
    const host = new AppPluginHost({
      kernel,
      sessions: {} as never,
      channels,
      notifications,
      commands: {} as never,
      listWorkspaces: async () => [],
      getSecrets: () => ({}) as never,
    });
    kernel.services.register(APP_SERVICE_NAME, host, "core");
    const scoped = host.forPlugin("demo-biz-plugin");
    scoped.notify({ title: "Job", message: "Needs input", level: "needs-user" });
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toEqual(["**Build**\nGreen", "**Job**\nNeeds input"]);

    await kernel.dispose();
  });

  it("skips channels already covered by a remote-control action card when attentionKind is provided", async () => {
    const kernel = createKernel();
    const channels = new ChannelService(kernel);
    const currentConfig = makeConfig({ channels: ["mock-tg", "mock-feishu"] });
    const notifications = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () => currentConfig,
    });

    const delivered: Array<{ channelId: string; text: string }> = [];
    const desktopEvents: PluginNotificationPayload[] = [];
    kernel.events.on<PluginNotificationPayload>(PLUGIN_NOTIFICATION_TOPIC, (ev) => {
      desktopEvents.push(ev);
    });

    kernel.registerAll([
      definePlugin({
        id: "mock-tg",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute(CHANNEL_CONTRIBUTION_POINT, {
            id: "mock-tg",
            name: "Mock Telegram",
            status: () => ({ state: "connected" }),
            async send(msg) {
              delivered.push({ channelId: "mock-tg", text: msg.text });
              return { ok: true, messageId: "tg-1" };
            },
          } satisfies ChannelProvider);
        },
      }),
      definePlugin({
        id: "mock-feishu",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute(CHANNEL_CONTRIBUTION_POINT, {
            id: "mock-feishu",
            name: "Mock Feishu",
            status: () => ({ state: "connected" }),
            async send(msg) {
              delivered.push({ channelId: "mock-feishu", text: msg.text });
              return { ok: true, messageId: "fs-1" };
            },
          } satisfies ChannelProvider);
        },
      }),
    ]);
    await kernel.reconcile();

    // Register a mock remoteControl service that covers "mock-tg" for approval cards.
    kernel.services.register(
      "remoteControl",
      {
        async getCardCoveredChannels(kind: string) {
          return kind === "approval" ? new Set(["mock-tg"]) : new Set<string>();
        },
      },
      "core",
    );

    const approvalRes = await notifications.notify({
      source: "session",
      title: "等待操作审批",
      message: "会话「test」请求审批：bash",
      tone: "warning",
      level: "needs-user",
      externalOnly: true,
      attentionKind: "approval",
      attentionId: "approval:ap_1",
    });

    // Desktop skipped due to externalOnly; mock-tg skipped due to card coverage; mock-feishu receives it.
    expect(approvalRes.desktop).toBe(false);
    expect(approvalRes.channels).toEqual([
      { channelId: "mock-feishu", ok: true, messageId: "fs-1" },
    ]);
    expect(delivered.map((d) => d.channelId)).toEqual(["mock-feishu"]);

    // Non-card notifications (no attentionKind) still deliver to both channels.
    delivered.length = 0;
    const regularRes = await notifications.notify({
      source: "session",
      title: "会话可能已停滞",
      message: "No progress",
      tone: "warning",
      level: "stalled",
    });
    expect(regularRes.desktop).toBe(true);
    expect(delivered.map((d) => d.channelId)).toEqual(["mock-tg", "mock-feishu"]);

    await kernel.dispose();
  });
});
