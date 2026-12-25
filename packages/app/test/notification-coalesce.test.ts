import { describe, expect, it, vi } from "vitest";
import { definePlugin, Kernel } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  DEFAULT_NOTIFICATION_LEVELS,
  type ChannelProvider,
  type NotificationsConfig,
} from "@mira/ui-api";
import { ChannelService } from "../src/channel-service.js";
import { NotificationService } from "../src/notification-service.js";
import { buildRemoteActionCard } from "../src/remote-control/risk-tier.js";
import { UnattendedService } from "../src/unattended-service.js";
import type { SessionService } from "../src/session-service.js";
import type {
  UnattendedLedgerEntry,
  UnattendedStateRecord,
  UnattendedStore,
} from "@mira/store-api";

describe("notification mergeWindowSec coalescing, persistent reminders, and deeplink unification", () => {
  it("coalesces burst notifications within mergeWindowSec into a single bilingual digest and deduplicates identical entries", async () => {
    const kernel = new Kernel();
    const sent: Array<{ text: string; metadata?: Record<string, unknown> }> = [];
    const channels = new ChannelService(kernel);
    const tgPlugin = definePlugin({
      id: "test-tg",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const provider: ChannelProvider = {
          id: "telegram",
          name: "Telegram",
          status: () => ({ state: "connected", updatedAt: Date.now() }),
          send: async (msg) => {
            sent.push({ text: msg.text, metadata: msg.metadata as Record<string, unknown> });
            return { ok: true, messageId: `m_${sent.length}` };
          },
        };
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);
      },
    });
    kernel.registerAll([tgPlugin]);
    await kernel.reconcile();

    let language: "zh-CN" | "en" = "zh-CN";
    kernel.services.register("mira.config.store", {
      read: () => ({ language }),
    });

    const cfg: NotificationsConfig = {
      enabled: true,
      events: { needsInput: true, done: true, error: true, stalled: true, teamAlert: true },
      suppressWhenFocused: true,
      mergeWindowSec: 60,
      sound: false,
      channels: ["telegram"],
      levels: [...DEFAULT_NOTIFICATION_LEVELS, "info"],
    };

    const svc = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () => cfg,
    });

    // 1st sends immediately (leading edge)
    const r1 = await svc.notify({
      source: "github-issues",
      level: "error",
      title: "PR #1 失败",
      message: "构建失败",
    });
    expect(r1.coalesced).toBeUndefined();
    expect(sent).toHaveLength(1);

    // 2nd & 3rd (duplicate) & 4th within merge window are coalesced
    const r2 = await svc.notify({
      source: "github-issues",
      level: "error",
      title: "PR #2 失败",
      message: "测试失败",
    });
    const r3 = await svc.notify({
      source: "github-issues",
      level: "error",
      title: "PR #2 失败",
      message: "测试失败",
    });
    expect(r2.coalesced).toBe(true);
    expect(r3.coalesced).toBe(true);
    expect(sent).toHaveLength(1);

    // Flushing emits ONE digest message summarizing the 2 coalesced events with (×2)
    await svc.flushPending();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("汇总通知（共 2 条）");
    expect(sent[1]!.text).toContain("×2");

    // Verify English digest copy when UI language is "en"
    language = "en";
    await svc.notify({ source: "automation", level: "error", title: "Job A", message: "failed 1" });
    await svc.notify({ source: "automation", level: "error", title: "Job B", message: "failed 2" });
    await svc.flushPending();
    expect(sent.at(-1)!.text).toContain("Summary (1 updates)");
    svc.dispose();
  });

  it("persists checkProjectReminder state in store.kv so Core restarts do not re-send reminders", async () => {
    const kvData = new Map<string, unknown>();
    const ledger = new Map<string, UnattendedLedgerEntry>();
    const states = new Map<string, UnattendedStateRecord>();

    const unattendedStore: UnattendedStore = {
      async upsertState(r) { states.set(r.scope, r); },
      async getState(s) { return states.get(s); },
      async listStates() { return [...states.values()]; },
      async deleteState(s) { return states.delete(s); },
      async insertLedger(e) { ledger.set(e.id, e); return e; },
      async getLedger(id) { return ledger.get(id); },
      async listLedger(q) {
        return [...ledger.values()].filter(
          (e) => (!q?.kind || e.kind === q.kind) && (q?.includeResolved || !e.resolved),
        );
      },
      async resolveLedger() { return false; },
      async clearLedgerForRepo() { return 0; },
    };
    const kv = {
      async get<T>(key: string): Promise<T | undefined> { return kvData.get(key) as T | undefined; },
      async set(key: string, value: unknown): Promise<void> { kvData.set(key, value); },
    };

    const makeCore = () => {
      const kernel = new Kernel();
      const notifySpy = vi.fn(async () => ({ desktop: true, channels: [] }));
      kernel.services.register("store", { unattended: unattendedStore, kv });
      kernel.services.register("notifications", { notify: notifySpy });
      const sessions = {
        getSession: () => undefined,
        listSessions: () => [],
      } as unknown as SessionService;
      const svc = new UnattendedService(kernel, sessions);
      return { svc, notifySpy };
    };

    const first = makeCore();
    await first.svc.logEntry({
      sessionId: "s-106",
      repoRoot: "/tmp/repo-106",
      kind: "blocker",
      summary: "待确认事项",
      source: "system",
    });
    await first.svc.checkProjectReminder("/tmp/repo-106");
    expect(first.notifySpy).toHaveBeenCalledTimes(1);

    // Simulate Core restart: hydrate fresh UnattendedService from same store
    const second = makeCore();
    await second.svc.hydrateFromStore();
    await second.svc.checkProjectReminder("/tmp/repo-106");
    expect(second.notifySpy).not.toHaveBeenCalled();
  });

  it("uses buildDeepLinkUri in risk-tier remote action cards (no hardcoded mira://)", () => {
    const { card } = buildRemoteActionCard(
      "card-1",
      {
        id: "appr:1",
        kind: "approval",
        sessionId: "sess-106",
        cwd: "/tmp/repo-106",
        title: "Approval needed",
        summary: "Run command",
        createdAt: 1000,
        actions: [],
      },
      "off",
    );
    expect(card.deepLink).toContain("session/sess-106");
    expect(card.deepLink).toContain("cwd=");
  });

  it("coalesces overrideChannels notifications and preserves per-item deepLink / channelText links in digest", async () => {
    const kernel = new Kernel();
    const sent: Array<{ channelId: string; text: string }> = [];
    const channels = {
      getProvider: (id: string) => ({ id }),
      send: async (channelId: string, msg: { text: string }) => {
        sent.push({ channelId, text: msg.text });
        return { ok: true };
      },
    } as unknown as ChannelService;
    const svc = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () => ({
        enabled: true,
        events: { needsInput: true, done: true, error: true, stalled: true, teamAlert: true },
        suppressWhenFocused: true,
        sound: false,
        channels: ["telegram"],
        levels: ["info", "needs-user", "error", "stalled"],
        mergeWindowSec: 30,
      }),
    });

    // Leading-edge with explicit overrideChannels
    await svc.notify({
      source: "github-issues",
      level: "info",
      title: "PR #1",
      message: "PR #1 opened",
      overrideChannels: ["telegram"],
    });
    // Second & third within mergeWindowSec with overrideChannels MUST still coalesce
    const r2 = await svc.notify({
      source: "github-issues",
      level: "info",
      title: "PR #2",
      message: "PR #2 opened",
      overrideChannels: ["telegram"],
      navigate: { kind: "session", sessionId: "sess-pr2" },
    });
    const r3 = await svc.notify({
      source: "github-issues",
      level: "info",
      title: "PR #3",
      message: "PR #3 opened",
      overrideChannels: ["telegram"],
      channelText: "View PR: https://github.com/acme/demo/pull/3",
    });
    expect(r2.coalesced).toBe(true);
    expect(r3.coalesced).toBe(true);
    expect(sent).toHaveLength(1);

    await svc.flushPending();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("session/sess-pr2");
    expect(sent[1]!.text).toContain("https://github.com/acme/demo/pull/3");
    svc.dispose();
  });
});
