import { createKernel, definePlugin } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import {
  CHANNEL_CONTRIBUTION_POINT,
  NOTIFICATION_LOG_CHANGED_TOPIC,
  PLUGIN_NOTIFICATION_TOPIC,
  type ChannelProvider,
  type NotificationLogChangedPayload,
  type NotificationsConfig,
  type PluginNotificationPayload,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  AUTOPILOT_DRIVER_POINT,
  AUTOPILOT_EVENT_TOPIC,
  AutopilotService,
  ChannelService,
  NotificationService,
} from "../src/index.ts";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";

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
    mergeWindowSec: 0,
    sound: false,
    channels: [],
    ...overrides,
  };
}

function makeMemoryStore(): Store {
  const map = new Map<string, unknown>();
  return {
    kv: {
      async get<T>(key: string): Promise<T | undefined> {
        return map.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T): Promise<void> {
        map.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<void> {
        map.delete(key);
      },
    },
  } as unknown as Store;
}

describe("NotificationService activity & runtime log", () => {
  it("records notifications, external channel deliveries, and filtered status with persistence across restarts", async () => {
    const store = makeMemoryStore();
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    const channels = new ChannelService(kernel);
    const cfg = makeConfig({
      channels: ["telegram", "feishu"],
      levels: ["needs-user", "error", "stalled", "budget"],
    });
    const notifications = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () => cfg,
    });

    const tgPlugin = definePlugin({
      id: "telegram",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const provider: ChannelProvider = {
          id: "telegram",
          name: "Telegram",
          status: () => ({ state: "connected", updatedAt: Date.now() }),
          async send() {
            return { ok: true, messageId: "tg-42" };
          },
        };
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);
      },
    });
    const feishuPlugin = definePlugin({
      id: "feishu",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const provider: ChannelProvider = {
          id: "feishu",
          name: "Feishu",
          status: () => ({ state: "connected", updatedAt: Date.now() }),
          async send() {
            return { ok: false, error: "webhook timeout" };
          },
        };
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);
      },
    });
    kernel.registerAll([tgPlugin, feishuPlugin]);
    await kernel.reconcile();

    const changedEvents: NotificationLogChangedPayload[] = [];
    kernel.events.on<NotificationLogChangedPayload>(
      NOTIFICATION_LOG_CHANGED_TOPIC,
      (ev) => changedEvents.push(ev),
    );

    // 1. Info milestone (e.g. PR merged): filtered from external push by default, but persisted in log!
    await notifications.notify({
      source: "github-issues",
      title: "PR #551 已合并",
      message: "feat: 统一重要事件日志已合入 main",
      tone: "success",
      navigate: { kind: "url", url: "https://github.com/acme/demo/pull/551" },
    });

    // 2. Error notification: delivered to external channels with mixed success/failure receipt.
    await notifications.notify({
      source: "automation",
      title: "每日巡检失败",
      message: "API 速率受限",
      level: "error",
      tone: "danger",
      details: { ruleId: "rule-daily", retryCount: 2 },
    });

    const initial = notifications.listLog();
    expect(initial.total).toBe(2);
    expect(initial.unreadCount).toBe(2);

    const errEntry = initial.items[0]!;
    expect(errEntry.source).toBe("automation");
    expect(errEntry.category).toBe("automation");
    expect(errEntry.deliveries).toEqual([
      { channelId: "telegram", ok: true, messageId: "tg-42" },
      { channelId: "feishu", ok: false, error: "webhook timeout" },
    ]);
    expect(errEntry.details).toMatchObject({ ruleId: "rule-daily", retryCount: 2 });

    const prEntry = initial.items[1]!;
    expect(prEntry.source).toBe("github-issues");
    expect(prEntry.title).toBe("PR #551 已合并");
    expect(prEntry.filteredByLevel).toBe(true);
    expect(prEntry.navigate).toEqual({
      kind: "url",
      url: "https://github.com/acme/demo/pull/551",
    });

    // Search & filter checks
    expect(notifications.listLog({ deliveredOnly: true }).items).toHaveLength(1);
    expect(notifications.listLog({ search: "webhook timeout" }).items).toHaveLength(1);
    expect(notifications.listLog({ search: "PR #551" }).items).toHaveLength(1);

    // Mark single entry read, then mark all read
    const afterOne = notifications.markLogRead({ id: errEntry.id });
    expect(afterOne.unreadCount).toBe(1);
    expect(notifications.listLog({ unreadOnly: true }).items.map((e) => e.id)).toEqual([
      prEntry.id,
    ]);
    expect(notifications.markLogRead({ all: true }).unreadCount).toBe(0);
    expect(changedEvents.length).toBeGreaterThanOrEqual(4);

    // Persistence is debounced; flush (as on shutdown), then hydrate a fresh service instance
    await notifications.flushPending();
    const kernel2 = createKernel();
    kernel2.services.register("store", store, "test");
    const notifications2 = new NotificationService({
      kernel: kernel2,
      channels: new ChannelService(kernel2),
      getNotificationsConfig: () => cfg,
    });
    await notifications2.hydrateFromStore();
    const restored = notifications2.listLog();
    expect(restored.total).toBe(2);
    expect(restored.unreadCount).toBe(0);
    expect(restored.items[0]!.deliveries).toHaveLength(2);
    expect(restored.items[1]!.title).toBe("PR #551 已合并");
  });

  it("keeps persisted history when an event is recorded while hydration is still pending", async () => {
    const store = makeMemoryStore();
    const seed = (k: ReturnType<typeof createKernel>) =>
      new NotificationService({
        kernel: k,
        channels: new ChannelService(k),
        getNotificationsConfig: () => makeConfig(),
      });
    const k1 = createKernel();
    k1.services.register("store", store, "test");
    const first = seed(k1);
    first.recordEvent({ source: "core", category: "runtime", message: "old event" });
    await first.flushPending();

    const k2 = createKernel();
    k2.services.register("store", store, "test");
    const second = seed(k2);
    const hydrating = second.hydrateFromStore();
    second.recordEvent({ source: "core", category: "runtime", message: "new event" });
    await hydrating;
    await second.flushPending();

    const k3 = createKernel();
    k3.services.register("store", store, "test");
    const third = seed(k3);
    await third.hydrateFromStore();
    expect(third.listLog().items.map((e) => e.message)).toEqual(["new event", "old event"]);
  });

  it("keeps keyed alerts apart and clears them when their session completes, even after a restart", async () => {
    const store = makeMemoryStore();
    const boot = () => {
      const kernel = createKernel();
      kernel.services.register("store", store, "test");
      const service = new NotificationService({
        kernel,
        channels: new ChannelService(kernel),
        getNotificationsConfig: () => makeConfig(),
      });
      service.attachRuntimeEventLoggers();
      return { kernel, service };
    };
    const first = boot();
    await first.service.hydrateFromStore();
    const collide = (sessionId: string, issue: number) =>
      first.service.notify({
        source: "github-issues",
        title: "collision",
        message: `#${issue}`,
        tone: "warning",
        alertKey: `${sessionId}#${issue}`,
        resolveOnSessionDone: true,
        navigate: { kind: "session", sessionId },
      });
    await collide("s1", 1);
    await collide("s1", 2);
    await collide("s2", 1);
    await first.service.notify({
      source: "other",
      title: "unrelated",
      message: "stays",
      tone: "warning",
      navigate: { kind: "session", sessionId: "s1" },
    });
    expect(first.service.listAlerts()).toHaveLength(4);
    first.kernel.events.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "needs_user", summary: "paused" },
    });
    await first.service.flushPending();
    expect(first.service.listAlerts()).toHaveLength(4);
    first.service.dispose();

    const second = boot();
    second.kernel.events.emit("session.outcome.changed", {
      sessionId: "s1",
      outcome: { state: "done", summary: "finished" },
    });
    await expect
      .poll(() => second.service.listAlerts().map((a) => a.message).sort())
      .toEqual(["#1", "stays"]);
    expect(second.service.listAlerts().find((a) => a.message === "#1")?.sessionId).toBe("s2");
    second.service.dispose();
  });

  it("records runtime events via attachRuntimeEventLoggers without emitting desktop toasts", () => {
    const kernel = createKernel();
    const notifications = new NotificationService({
      kernel,
      channels: new ChannelService(kernel),
      getNotificationsConfig: () => makeConfig(),
    });
    const toasts: PluginNotificationPayload[] = [];
    kernel.events.on<PluginNotificationPayload>(PLUGIN_NOTIFICATION_TOPIC, (ev) => {
      toasts.push(ev);
    });

    notifications.attachRuntimeEventLoggers();

    kernel.events.emit("session.outcome.changed", {
      sessionId: "sess-123",
      outcome: {
        state: "done",
        summary: "已完成代码审查并推送修复",
        detail: "所有测试通过",
        source: "reported",
        updatedAt: Date.now(),
      },
    });
    kernel.events.emit("config.updated", { key: "notifications.levels" });

    expect(toasts).toHaveLength(0);
    const result = notifications.listLog();
    expect(result.total).toBe(2);
    // config.updated is marked read: true (routine runtime), session outcome is unread: false
    expect(result.unreadCount).toBe(1);
    const configLog = result.items[0]!;
    expect(configLog.category).toBe("runtime");
    expect(configLog.source).toBe("config");
    expect(configLog.read).toBe(true);

    const sessionLog = result.items[1]!;
    expect(sessionLog.category).toBe("session");
    expect(sessionLog.navigate).toEqual({ kind: "session", sessionId: "sess-123" });
    expect(sessionLog.read).toBe(false);

    const cleared = notifications.clearLog();
    expect(cleared.cleared).toBe(2);
    expect(notifications.listLog().total).toBe(0);

    notifications.dispose();
  });

  it("allows notification.log and notification.markRead under operate remote scope, but blocks clearLog", () => {
    const remoteCaller = { kind: "remote" as const, deviceId: "dev-1", scopes: "operate" as const };
    expect(isCommandAllowedForCaller("notification.log", remoteCaller, "operate")).toBe(true);
    expect(isCommandAllowedForCaller("notification.markRead", remoteCaller, "operate")).toBe(true);
    expect(isCommandAllowedForCaller("notification.clearLog", remoteCaller, "operate")).toBe(false);
    expect(isCommandAllowedForCaller("notification.clearLog", remoteCaller, "full")).toBe(true);
  });

  it("records autopilot events into category 'autopilot' and skips notify()-handled milestones", () => {
    const kernel = createKernel();
    const notifications = new NotificationService({
      kernel,
      channels: new ChannelService(kernel),
      getNotificationsConfig: () => makeConfig(),
    });
    const toasts: PluginNotificationPayload[] = [];
    kernel.events.on<PluginNotificationPayload>(PLUGIN_NOTIFICATION_TOPIC, (ev) => {
      toasts.push(ev);
    });
    notifications.attachRuntimeEventLoggers();

    // These 3 are already logged by AutopilotService.notify(), so the event listener must skip them.
    for (const kind of ["batch_started", "batch_completed", "autopilot_stopped"]) {
      kernel.events.emit(AUTOPILOT_EVENT_TOPIC, {
        seq: 1,
        cwd: "/repo/a",
        kind,
        actionable: false,
        batch: 1,
      });
    }
    expect(notifications.listLog().total).toBe(0);

    // Emit actionable & progress AP milestones
    kernel.events.emit(AUTOPILOT_EVENT_TOPIC, {
      seq: 2,
      cwd: "/repo/a",
      kind: "pr_open",
      actionable: true,
      batch: 1,
      issueId: "github:42",
      sessionId: "sess-42",
      title: "Fix crash",
      payload: { pr: { number: 101, url: "https://github.com/org/repo/pull/101" } },
    });
    kernel.events.emit(AUTOPILOT_EVENT_TOPIC, {
      seq: 3,
      cwd: "/repo/a",
      kind: "item_merged",
      actionable: false,
      batch: 1,
      issueId: "github:42",
      sessionId: "sess-42",
      title: "Fix crash",
    });
    kernel.events.emit(AUTOPILOT_EVENT_TOPIC, {
      seq: 4,
      cwd: "/repo/a",
      kind: "session_failed",
      actionable: true,
      batch: 1,
      issueId: "github:43",
      sessionId: "sess-43",
      title: "Flaky test",
      payload: { retries: 1, lastError: "exit code 1" },
    });
    kernel.events.emit(AUTOPILOT_EVENT_TOPIC, {
      seq: 5,
      cwd: "/repo/a",
      kind: "session_stalled",
      actionable: true,
      batch: 1,
      issueId: "github:44",
      sessionId: "sess-44",
      payload: { idleMs: 600_000 },
    });
    kernel.events.emit(AUTOPILOT_EVENT_TOPIC, {
      seq: 6,
      cwd: "/repo/a",
      kind: "approval_pending",
      actionable: true,
      batch: 1,
      issueId: "github:45",
      sessionId: "sess-45",
      payload: { requestId: "req-1", action: "git.push", userOnly: true },
    });
    kernel.events.emit(AUTOPILOT_EVENT_TOPIC, {
      seq: 7,
      cwd: "/repo/a",
      kind: "batch_approval_pending",
      actionable: true,
      batch: 2,
      payload: { nextBatch: 2, candidates: [{ issueId: "github:46" }, { issueId: "github:47" }] },
    });

    expect(toasts).toHaveLength(0);
    const apLogs = notifications.listLog({ category: "autopilot" });
    expect(apLogs.total).toBe(6);
    // 4 actionable/blocker events are unread; pr_open and item_merged are read
    expect(apLogs.unreadCount).toBe(4);
    const prEntry = apLogs.items.find((e) => e.details?.eventKind === "pr_open");
    expect(prEntry?.navigate).toEqual({
      kind: "url",
      url: "https://github.com/org/repo/pull/101",
    });
    const failedEntry = apLogs.items.find((e) => e.details?.eventKind === "session_failed");
    expect(failedEntry?.level).toBe("error");
    expect(failedEntry?.read).toBe(false);
    expect(failedEntry?.navigate).toEqual({ kind: "session", sessionId: "sess-43" });

    notifications.dispose();
  });

  it("records key runtime, automation, session, gate, model health, remote, daemon, and secretary milestones with deduplication", () => {
    const kernel = createKernel();
    const notifications = new NotificationService({
      kernel,
      channels: new ChannelService(kernel),
      getNotificationsConfig: () => makeConfig(),
    });
    notifications.attachRuntimeEventLoggers();

    // Automation: dryRun & repeated skip ignored; real run started & error recorded
    kernel.events.emit("automation.run.started", { id: "r0", automationId: "a1", trigger: "dryRun" });
    kernel.events.emit("automation.run.started", { id: "r1", automationId: "a1", trigger: "schedule" });
    kernel.events.emit("automation.run.finished", {
      id: "r1",
      automationId: "a1",
      status: "error",
      trigger: "schedule",
      startedAt: 1000,
      finishedAt: 2500,
      error: "boom",
      sessionIds: ["sess-auto"],
    });
    kernel.events.emit("automation.run.finished", {
      id: "r2",
      automationId: "a1",
      status: "skipped",
      trigger: "schedule",
      skipCount: 3,
    });

    // Unattended toggle deduplicates repeated identical on states
    kernel.events.emit("unattended.changed", { scope: "all", on: true, state: { batchId: "b1" } });
    kernel.events.emit("unattended.changed", { scope: "all", on: true, state: { batchId: "b1" } });
    kernel.events.emit("unattended.changed", { scope: "all", on: false, state: { batchId: "b1" } });

    // Session fallback, retry, delivery (deduped), approval
    kernel.events.emit("session.event", {
      sessionId: "sess-1",
      event: { type: "model.fallback", from: "p/a", to: "p/b", role: "coder", reason: "429" },
    });
    kernel.events.emit("session.event", {
      sessionId: "sess-1",
      event: { type: "retry.start", attempt: 1, maxAttempts: 3, delayMs: 2000, reason: "429" },
    });
    kernel.events.emit("session.event", {
      sessionId: "sess-1",
      event: { type: "retry.start", attempt: 2, maxAttempts: 3, delayMs: 4000, reason: "429" },
    });
    kernel.events.emit("session.delivery.changed", {
      sessionId: "sess-1",
      delivery: { state: "delivered", pr: { number: 88, state: "merged", url: "https://ex/88" } },
    });
    kernel.events.emit("session.delivery.changed", {
      sessionId: "sess-1",
      delivery: { state: "delivered", pr: { number: 88, state: "merged", url: "https://ex/88" } },
    });
    kernel.events.emit("session.approval.resolved", {
      sessionId: "sess-1",
      requestId: "apr-1",
      status: "allowed",
      decision: { kind: "allow" },
    });

    // Gates & guard audit
    kernel.events.emit("change.gate.updated", {
      key: "repo:main",
      revision: "abc",
      allowed: false,
      findings: [{ rule: "auth-change" }],
    });
    kernel.events.emit("team.gate.updated", {
      runId: "tr-1",
      stepId: "verify",
      status: "blocked",
      reason: "tests failed",
    });
    kernel.events.emit("team.guard.audit", {
      hookId: "lead-guard",
      outcome: "fail-open",
      sessionId: "sess-1",
      toolName: "edit",
      error: "timeout",
    });

    // Model health: quota-exhausted skipped (notified elsewhere), transient recorded, then recovery recorded
    kernel.events.emit("model.health.updated", {
      entries: [
        { key: "p/q", kind: "quota-exhausted", reason: "quota" },
        { key: "p/t", kind: "transient", reason: "503" },
      ],
    });
    kernel.events.emit("model.health.updated", { entries: [] });

    // Plugin reload, remote, devices, daemon, secretary
    kernel.events.emit("plugin.reloaded", { changedPaths: ["plugins/demo"] });
    kernel.events.emit("remote.changed", { enabled: false, listening: false });
    kernel.events.emit("remote.changed", {
      enabled: true,
      listening: true,
      host: "100.64.0.1",
      port: 43192,
    });
    kernel.events.emit("device.changed", {
      devices: [{ id: "d1", name: "iPhone" }],
    });
    kernel.events.emit("device.changed", {
      devices: [
        { id: "d1", name: "iPhone", revokedAt: Date.now() },
        { id: "d2", name: "iPad" },
      ],
    });
    kernel.events.emit("daemon.changed", { installed: false, running: false, version: "1.0.0" });
    kernel.events.emit("daemon.changed", {
      installed: true,
      running: true,
      mode: "launchd",
      version: "1.0.0",
      pendingUpgrade: { fromVersion: "1.0.0", toVersion: "1.0.1" },
    });
    kernel.events.emit("secretary.dispatch.created", { sessionId: "sess-sec" });

    const all = notifications.listLog({ limit: 100 });
    const sources = new Set(all.items.map((e) => e.source));
    expect(sources.has("automation")).toBe(true);
    expect(sources.has("unattended")).toBe(true);
    expect(sources.has("session")).toBe(true);
    expect(sources.has("change-gate")).toBe(true);
    expect(sources.has("team")).toBe(true);
    expect(sources.has("model")).toBe(true);
    expect(sources.has("plugin")).toBe(true);
    expect(sources.has("remote")).toBe(true);
    expect(sources.has("daemon")).toBe(true);
    expect(sources.has("secretary")).toBe(true);

    // Check deduplication worked:
    // - automation: 1 started + 1 error finished (dryRun & skipCount=3 ignored)
    expect(all.items.filter((e) => e.source === "automation")).toHaveLength(2);
    // - unattended: 1 enabled + 1 disabled
    expect(all.items.filter((e) => e.source === "unattended")).toHaveLength(2);
    // - session: 1 fallback + 1 retry(attempt=1) + 1 delivery + 1 approval resolved
    expect(all.items.filter((e) => e.source === "session")).toHaveLength(4);
    // - model: 1 transient cooldown + 2 recoveries (p/q and p/t)
    expect(all.items.filter((e) => e.source === "model")).toHaveLength(3);
    // - remote: 1 listening + 1 revoked(d1) + 1 paired(d2)
    expect(all.items.filter((e) => e.source === "remote")).toHaveLength(3);

    notifications.dispose();
  });

  it("writes AutopilotService start, dispatch failures, skips, and driver prompts into unified runtime log", async () => {
    const kernel = createKernel();
    kernel.registerAll([
      definePlugin({
        id: "test-external-driver",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute(AUTOPILOT_DRIVER_POINT, {
            id: "external",
            label: "External",
            description: "Test external driver",
          });
        },
      }),
    ]);
    await kernel.reconcile();
    const notifications = new NotificationService({
      kernel,
      channels: new ChannelService(kernel),
      getNotificationsConfig: () => makeConfig(),
    });
    kernel.services.register("notifications", notifications, "test");
    notifications.attachRuntimeEventLoggers();

    const sessionsMap = new Map<string, Record<string, unknown>>([
      [
        "sess-ok",
        {
          id: "sess-ok",
          cwd: "/tmp/mira-ap-log-test",
          status: "idle",
          metadata: {},
        },
      ],
      [
        "sess-keep",
        {
          id: "sess-keep",
          cwd: "/tmp/mira-ap-log-test",
          status: "running",
          metadata: {},
        },
      ],
    ]);

    const autopilot = new AutopilotService(kernel, {
      getLanguage: () => "zh-CN",
      sessions: {
        getSession: (id: string) => sessionsMap.get(id) as never,
        updateSession: async () => ({}) as never,
        archiveSession: async () => ({}) as never,
        prompt: async () => undefined,
      },
      unattended: {
        set: async () => ({
          state: { scope: "s", on: true, autoContinueCount: 0, noToolTurns: 0, updatedAt: Date.now() },
          status: {} as never,
          unblockedCount: 0,
        }),
      },
      automations: {
        list: () => [],
        setEnabled: async () => ({}) as never,
      },
      notifications,
      hasCommand: () => true,
      dispatchCommand: async (_cmd, args) => {
        const id = (args.ids as string[])[0];
        if (id === "local:1") throw new Error("worktree lock busy");
        if (id === "local:2") return { skipped: true, skipReason: "already_claimed" };
        if (id === "local:4") return { sessionIds: ["sess-keep"] };
        return { sessionIds: ["sess-ok"] };
      },
    });

    await autopilot.start({
      cwd: "/tmp/mira-ap-log-test",
      driver: "external",
      driverLabel: "Antigravity",
      ids: ["local:1", "local:2", "local:3", "local:4"],
    });
    await autopilot.promptSession({ sessionId: "sess-ok", text: "Please run tests" });
    kernel.events.emit("session.user_prompt", {
      sessionId: "sess-ok",
      source: "user",
      text: "secret user text must not leak",
    });
    await new Promise((r) => setTimeout(r, 20));
    await autopilot.takeoverSession({ sessionId: "sess-ok" });
    await autopilot.adoptSession({ sessionId: "sess-ok" });

    const apLogs = notifications.listLog({ category: "autopilot", limit: 50 });
    const events = apLogs.items.map((e) => e.details?.event ?? e.details?.eventKind);
    expect(events).toContain("started");
    expect(events).toContain("dispatch_failed");
    expect(events).toContain("item_skipped");
    expect(events).toContain("batch_started");
    expect(events).toContain("driver_prompt");
    expect(events).toContain("user_interjected");
    expect(events).toContain("item_taken_over");
    expect(events).toContain("item_reattached");

    const interjectEntry = apLogs.items.find((e) => e.details?.eventKind === "user_interjected");
    expect(interjectEntry?.message).not.toContain("secret user text");
    const takeoverEntry = apLogs.items.find((e) => e.details?.eventKind === "item_taken_over");
    expect(takeoverEntry?.details?.reason).toBe("user_command");
    expect(takeoverEntry?.message).toMatch(/manual takeover|手动接管/);
    // item_reattached is logged directly by adoptSession without double-logging via runtime-event-loggers
    expect(
      apLogs.items.filter(
        (e) => e.details?.event === "item_reattached" || e.details?.eventKind === "item_reattached",
      ),
    ).toHaveLength(1);

    const dispatchErr = apLogs.items.find((e) => e.details?.event === "dispatch_failed");
    expect(dispatchErr?.level).toBe("error");
    expect(dispatchErr?.read).toBe(false);
    expect(String(dispatchErr?.details?.error ?? "")).toContain("worktree lock busy");

    autopilot.dispose();
    notifications.dispose();
  });
});
