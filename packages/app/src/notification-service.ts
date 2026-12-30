import type { Kernel } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import {
  DEFAULT_NOTIFICATION_LEVELS,
  NOTIFICATION_LOG_CHANGED_TOPIC,
  PLUGIN_NOTIFICATION_TOPIC,
  type AttentionKind,
  type NotificationChannelDelivery,
  type NotificationChannelEntry,
  type NotificationDispatchResult,
  type NotificationEventType,
  type NotificationLevel,
  type NotificationLogCategory,
  type NotificationLogChangedPayload,
  type NotificationLogEntry,
  type NotificationLogQueryResult,
  type NotificationsConfig,
  type PluginNavigateTarget,
  type PluginNotificationPayload,
  type PluginTone,
} from "@mira/ui-api";
import type { ChannelService } from "./channel-service.ts";
import { buildDeepLinkUri } from "./deeplink-service.ts";
import { createCoreTranslator } from "./i18n/index.ts";
import type { MiraConfigStore } from "./mira-config.ts";
import {
  registerRuntimeEventLoggers,
  type RecordActivityEventInput,
} from "./runtime-event-loggers.ts";

export type { RecordActivityEventInput };

export const NOTIFICATION_SERVICE_NAME = "notifications";
const ALERTS_KV_KEY = "notifications:alerts_v1";
const LOG_KV_KEY = "notifications:log_v1";
const MAX_PERSISTED_ALERTS = 30;
const ALERT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LOG_ENTRIES = 1000;
const LOG_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Coalesces bursts of log mutations into one KV write (the whole list is rewritten each time). */
const LOG_PERSIST_DEBOUNCE_MS = 500;

export interface NotificationLogQuery {
  readonly limit?: number;
  readonly offset?: number;
  readonly source?: string;
  readonly level?: NotificationLevel;
  readonly category?: NotificationLogCategory;
  readonly unreadOnly?: boolean;
  readonly deliveredOnly?: boolean;
  readonly search?: string;
}

export interface PersistedNotificationAlert {
  readonly id: string;
  readonly source: string;
  readonly code?: string;
  readonly title: string;
  readonly message: string;
  readonly level: "warning" | "error";
  readonly sessionId?: string;
  readonly navigate?: PluginNavigateTarget;
  readonly resolveOnSessionDone?: boolean;
  readonly createdAt: number;
}

export interface NotificationInput {
  /** Logical producer ID (e.g. plugin ID, "automation", "core", "cli"). */
  readonly source: string;
  readonly title?: string;
  readonly message: string;
  readonly tone?: PluginTone;
  readonly navigate?: PluginNavigateTarget;
  /**
   * Optional plain-text body formatted for external notification channels
   * (e.g. including links). Defaults to `[title] message` or `message`.
   */
  readonly channelText?: string;
  /**
   * Optional explicit external channel override (e.g. backward-compatible
   * per-rule automation override). When omitted, routes to globally enabled
   * `notifications.channels`.
   */
  readonly overrideChannels?: readonly string[];
  /** Optional severity/routing level for external channel filtering. */
  readonly level?: NotificationLevel;
  /** Skip desktop in-app notification event emission (default false). */
  readonly externalOnly?: boolean;
  /**
   * Skip persisting this warning/error notification as an Attention Inbox `alert`
   * (e.g. when a dedicated interactive approval card owns user action).
   */
  readonly skipInboxAlert?: boolean;
  /** Identity of the inbox `alert` within `source`; defaults to the title. */
  readonly alertKey?: string;
  /** Remove the inbox `alert` once the session in `navigate` reports completion. */
  readonly resolveOnSessionDone?: boolean;
  /** Stable reason code + params so the desktop renders localized copy (see `PluginNotificationPayload.code`). */
  readonly code?: string;
  readonly params?: Readonly<Record<string, string | number>>;
  /** Also raise one OS system notification of this event type on the desktop. */
  readonly systemEvent?: NotificationEventType;
  /**
   * Optional attention-card correlation hint so NotificationService skips
   * redundant text/Markdown delivery to channels already covered by an
   * actionable remote-control card for the same pending item.
   */
  readonly attentionKind?: AttentionKind;
  readonly attentionId?: string;
  /** Optional structured diagnostics persisted in the activity log for troubleshooting. */
  readonly details?: Readonly<Record<string, unknown>>;
  /** Optional activity log category override. */
  readonly category?: NotificationLogCategory;
}

interface RemoteControlCardCoverage {
  hydrate?(): Promise<void>;
  getCardCoveredChannels(
    kind: AttentionKind,
    attentionId?: string,
  ): Promise<ReadonlySet<string>>;
  getHeldChannels?(): ReadonlySet<string>;
}

export interface NotificationServiceOptions {
  readonly kernel: Kernel;
  readonly channels: ChannelService;
  readonly getNotificationsConfig?: () => NotificationsConfig;
}

const FALLBACK_NOTIFICATIONS_CONFIG: NotificationsConfig = {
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
  levels: DEFAULT_NOTIFICATION_LEVELS,
};

const EXTERNAL_SUMMARY_MAX_CHARS = 300;
const EXTERNAL_SUMMARY_MAX_LINES = 3;

export function inferNotificationLevel(
  input: Pick<NotificationInput, "level" | "systemEvent" | "tone">,
): NotificationLevel {
  if (input.level) return input.level;
  if (input.systemEvent === "needsInput") return "needs-user";
  if (input.systemEvent === "error" || input.tone === "danger") return "error";
  if (input.systemEvent === "stalled") return "stalled";
  return "info";
}

export function truncateExternalSummary(
  text: string,
  maxChars = EXTERNAL_SUMMARY_MAX_CHARS,
  maxLines = EXTERNAL_SUMMARY_MAX_LINES,
): string {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const sliced = lines.slice(0, maxLines);
  let joined = sliced.join("\n");
  const hadMoreLines = lines.length > maxLines;
  if (joined.length > maxChars) {
    return `${joined.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  if (hadMoreLines && joined.length > 0 && !joined.endsWith("…")) {
    joined = `${joined}…`;
  }
  return joined;
}

function dedupeChannelIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Unified L4 notification hub (`ctx.service<NotificationService>("notifications")`).
 *
 * Enforces separation of concerns:
 * - Business plugins & Core use cases emit notifications via `app.notify(...)`
 *   or `NotificationService.notify(...)` without knowing which external channels exist.
 * - External channel plugins (e.g. Telegram, Feishu, Slack, Webhook) only
 *   register themselves under the `channel` contribution point.
 * - `NotificationService` fans out notifications to the desktop UI and all
 *   globally enabled `notifications.channels` providers (best-effort, isolated).
 */
interface CoalescedItem {
  readonly title?: string;
  readonly message: string;
  readonly deepLink?: string;
  count: number;
}

interface CoalesceWindowState {
  readonly key: string;
  readonly source: string;
  readonly level: NotificationLevel;
  readonly targetChannels: readonly string[];
  readonly seenFingerprints: Map<string, CoalescedItem>;
  readonly pending: CoalescedItem[];
  timer: ReturnType<typeof setTimeout> | null;
}

const VALID_LOG_CATEGORIES = new Set<NotificationLogCategory>([
  "notification",
  "runtime",
  "channel",
  "automation",
  "session",
  "autopilot",
]);

function inferLogCategory(
  source: string,
  explicit?: NotificationLogCategory,
): NotificationLogCategory {
  if (explicit && VALID_LOG_CATEGORIES.has(explicit)) return explicit;
  const lower = source.toLowerCase();
  if (lower === "autopilot" || lower.startsWith("autopilot")) return "autopilot";
  if (lower === "automation" || lower.startsWith("automation")) return "automation";
  if (lower === "session" || lower.startsWith("session")) return "session";
  if (lower === "core" || lower === "daemon" || lower === "runtime") return "runtime";
  return "notification";
}

function sanitizeNavigate(raw: unknown): PluginNavigateTarget | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "session" && typeof obj.sessionId === "string" && obj.sessionId) {
    return { kind: "session", sessionId: obj.sessionId };
  }
  if (obj.kind === "url" && typeof obj.url === "string" && obj.url) {
    return { kind: "url", url: obj.url };
  }
  if (obj.kind === "page" && typeof obj.pageId === "string" && obj.pageId) {
    return {
      kind: "page",
      pageId: obj.pageId,
      ...(typeof obj.itemId === "string" ? { itemId: obj.itemId } : {}),
    };
  }
  return undefined;
}

function sanitizeDeliveries(raw: unknown): NotificationChannelDelivery[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: NotificationChannelDelivery[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.channelId !== "string" || typeof rec.ok !== "boolean") continue;
    out.push({
      channelId: rec.channelId,
      ok: rec.ok,
      ...(typeof rec.messageId === "string" ? { messageId: rec.messageId } : {}),
      ...(typeof rec.error === "string" ? { error: rec.error } : {}),
    });
  }
  return out;
}

export class NotificationService {
  private readonly kernel: Kernel;
  private readonly channels: ChannelService;
  private readonly getNotificationsConfigFn?: () => NotificationsConfig;
  private readonly coalesceWindows = new Map<string, CoalesceWindowState>();
  private readonly alerts = new Map<string, PersistedNotificationAlert>();
  private readonly logs: NotificationLogEntry[] = [];
  private readonly unsubs: Array<() => void> = [];
  private hydratedAlerts = false;
  /**
   * Pending `hydrateFromStore()`: log writes wait for it so an event recorded during
   * startup never overwrites the persisted history with only the new entries.
   */
  private hydration: Promise<void> | null = null;
  private logPersistTimer: ReturnType<typeof setTimeout> | null = null;
  private logPersistDirty = false;
  private runtimeLoggersAttached = false;

  constructor(options: NotificationServiceOptions) {
    this.kernel = options.kernel;
    this.channels = options.channels;
    this.getNotificationsConfigFn = options.getNotificationsConfig;
  }

  hydrateFromStore(): Promise<void> {
    if (this.hydratedAlerts) return this.hydration ?? Promise.resolve();
    this.hydratedAlerts = true;
    this.hydration = this.hydrate();
    return this.hydration;
  }

  private async hydrate(): Promise<void> {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    try {
      const saved = await store.kv.get<unknown>(ALERTS_KV_KEY);
      if (Array.isArray(saved)) {
        const cutoff = Date.now() - ALERT_TTL_MS;
        for (const raw of saved) {
          if (!raw || typeof raw !== "object") continue;
          const rec = raw as Record<string, unknown>;
          if (
            typeof rec.id !== "string" ||
            typeof rec.source !== "string" ||
            typeof rec.title !== "string" ||
            typeof rec.message !== "string" ||
            (rec.level !== "warning" && rec.level !== "error") ||
            typeof rec.createdAt !== "number" ||
            rec.createdAt < cutoff
          ) {
            continue;
          }
          const existing = this.alerts.get(rec.id);
          if (!existing || rec.createdAt > existing.createdAt) {
            const navigate = sanitizeNavigate(rec.navigate);
            this.alerts.set(rec.id, {
              id: rec.id,
              source: rec.source,
              ...(typeof rec.code === "string" ? { code: rec.code } : {}),
              title: rec.title,
              message: rec.message,
              level: rec.level,
              ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : {}),
              ...(navigate ? { navigate } : {}),
              ...(rec.resolveOnSessionDone === true ? { resolveOnSessionDone: true } : {}),
              createdAt: rec.createdAt,
            });
          }
        }
      }
    } catch {
      // Best-effort hydration; ignore corrupt KV payloads.
    }
    try {
      const savedLogs = await store.kv.get<unknown>(LOG_KV_KEY);
      if (Array.isArray(savedLogs)) {
        const cutoff = Date.now() - LOG_TTL_MS;
        const existingIds = new Set(this.logs.map((e) => e.id));
        const restored: NotificationLogEntry[] = [];
        for (const raw of savedLogs) {
          if (!raw || typeof raw !== "object") continue;
          const rec = raw as Record<string, unknown>;
          if (
            typeof rec.id !== "string" ||
            existingIds.has(rec.id) ||
            typeof rec.source !== "string" ||
            typeof rec.message !== "string" ||
            typeof rec.createdAt !== "number" ||
            rec.createdAt < cutoff
          ) {
            continue;
          }
          const level =
            rec.level === "needs-user" ||
            rec.level === "error" ||
            rec.level === "stalled" ||
            rec.level === "budget" ||
            rec.level === "info"
              ? rec.level
              : "info";
          const category: NotificationLogCategory =
            typeof rec.category === "string" &&
            VALID_LOG_CATEGORIES.has(rec.category as NotificationLogCategory)
              ? (rec.category as NotificationLogCategory)
              : inferLogCategory(rec.source);
          const tone =
            rec.tone === "default" ||
            rec.tone === "brand" ||
            rec.tone === "success" ||
            rec.tone === "warning" ||
            rec.tone === "danger"
              ? rec.tone
              : undefined;
          const navigate = sanitizeNavigate(rec.navigate);
          const deliveries = sanitizeDeliveries(rec.deliveries);
          restored.push({
            id: rec.id,
            source: rec.source,
            category,
            level,
            ...(tone ? { tone } : {}),
            ...(typeof rec.title === "string" ? { title: rec.title } : {}),
            message: rec.message,
            ...(typeof rec.code === "string" ? { code: rec.code } : {}),
            ...(rec.params && typeof rec.params === "object" && !Array.isArray(rec.params)
              ? { params: rec.params as Readonly<Record<string, string | number>> }
              : {}),
            ...(navigate ? { navigate } : {}),
            ...(typeof rec.desktop === "boolean" ? { desktop: rec.desktop } : {}),
            ...(deliveries && deliveries.length > 0 ? { deliveries } : {}),
            ...(rec.filteredByLevel === true ? { filteredByLevel: true } : {}),
            ...(rec.coalesced === true ? { coalesced: true } : {}),
            ...(rec.details && typeof rec.details === "object" && !Array.isArray(rec.details)
              ? { details: rec.details as Readonly<Record<string, unknown>> }
              : {}),
            createdAt: rec.createdAt,
            read: rec.read === true,
          });
        }
        if (restored.length > 0) {
          this.logs.push(...restored);
          this.logs.sort((a, b) => b.createdAt - a.createdAt);
          if (this.logs.length > MAX_LOG_ENTRIES) {
            this.logs.length = MAX_LOG_ENTRIES;
          }
        }
      }
    } catch {
      // Best-effort hydration; ignore corrupt KV payloads.
    }
  }

  listAlerts(now: number = Date.now()): readonly PersistedNotificationAlert[] {
    const cutoff = now - ALERT_TTL_MS;
    const out: PersistedNotificationAlert[] = [];
    for (const [id, alert] of this.alerts.entries()) {
      if (alert.createdAt < cutoff) {
        this.alerts.delete(id);
        continue;
      }
      out.push(alert);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  private persistAlerts(): void {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    const list = this.listAlerts().slice(0, MAX_PERSISTED_ALERTS);
    void store.kv.set(ALERTS_KV_KEY, list).catch(() => {});
  }

  private pruneLogs(now: number = Date.now()): void {
    const cutoff = now - LOG_TTL_MS;
    let writeIdx = 0;
    for (let i = 0; i < this.logs.length; i++) {
      const entry = this.logs[i]!;
      if (entry.createdAt >= cutoff) {
        this.logs[writeIdx++] = entry;
      }
    }
    this.logs.length = Math.min(writeIdx, MAX_LOG_ENTRIES);
  }

  private persistLogs(): void {
    this.logPersistDirty = true;
    if (this.logPersistTimer) return;
    this.logPersistTimer = setTimeout(() => {
      this.logPersistTimer = null;
      void this.flushLogs();
    }, LOG_PERSIST_DEBOUNCE_MS);
  }

  private async flushLogs(): Promise<void> {
    if (this.logPersistTimer) {
      clearTimeout(this.logPersistTimer);
      this.logPersistTimer = null;
    }
    if (this.hydration) await this.hydration;
    if (!this.logPersistDirty) return;
    this.logPersistDirty = false;
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    this.pruneLogs();
    await store.kv.set(LOG_KV_KEY, this.logs.slice()).catch(() => {});
  }

  private countUnreadLogs(): number {
    let unread = 0;
    for (const entry of this.logs) {
      if (!entry.read) unread += 1;
    }
    return unread;
  }

  private emitLogChanged(latest?: NotificationLogEntry): void {
    const payload: NotificationLogChangedPayload = {
      unreadCount: this.countUnreadLogs(),
      total: this.logs.length,
      ...(latest ? { latest } : {}),
    };
    this.kernel.events.emit(NOTIFICATION_LOG_CHANGED_TOPIC, payload);
  }

  /** Unique across Core restarts: hydration de-duplicates restored entries by id. */
  private nextLogId(timestamp: number): string {
    return `log_${timestamp}_${crypto.randomUUID().slice(0, 8)}`;
  }

  private appendLogEntry(entry: NotificationLogEntry): NotificationLogEntry {
    this.logs.unshift(entry);
    this.pruneLogs(entry.createdAt);
    this.persistLogs();
    this.emitLogChanged(entry);
    return entry;
  }

  private updateLogEntry(
    id: string,
    patch: Partial<
      Pick<
        NotificationLogEntry,
        "deliveries" | "filteredByLevel" | "coalesced" | "details"
      >
    >,
  ): void {
    const idx = this.logs.findIndex((e) => e.id === id);
    if (idx === -1) return;
    const prev = this.logs[idx]!;
    const updated: NotificationLogEntry = {
      ...prev,
      ...patch,
      ...(patch.details
        ? { details: { ...(prev.details ?? {}), ...patch.details } }
        : {}),
    };
    this.logs[idx] = updated;
    this.persistLogs();
    this.emitLogChanged(updated);
  }

  /**
   * Records a persistent runtime/operational event into the unified activity log
   * without raising a desktop toast or fanning out to external channels.
   */
  recordEvent(input: RecordActivityEventInput): NotificationLogEntry {
    const timestamp = Date.now();
    const level = inferNotificationLevel({
      level: input.level,
      tone: input.tone,
    });
    const entry: NotificationLogEntry = {
      id: this.nextLogId(timestamp),
      source: input.source,
      category: inferLogCategory(input.source, input.category),
      level,
      ...(input.tone ? { tone: input.tone } : {}),
      ...(input.title ? { title: input.title } : {}),
      message: input.message,
      ...(input.code ? { code: input.code } : {}),
      ...(input.params ? { params: input.params } : {}),
      ...(input.navigate ? { navigate: input.navigate } : {}),
      ...(input.deliveries && input.deliveries.length > 0
        ? { deliveries: input.deliveries }
        : {}),
      ...(input.details ? { details: input.details } : {}),
      createdAt: timestamp,
      read: input.read === true,
    };
    return this.appendLogEntry(entry);
  }

  listLog(query: NotificationLogQuery = {}): NotificationLogQueryResult {
    this.pruneLogs();
    const searchLower = query.search?.trim().toLowerCase() ?? "";
    const filtered = this.logs.filter((entry) => {
      if (query.unreadOnly && entry.read) return false;
      if (query.source && entry.source !== query.source) return false;
      if (query.level && entry.level !== query.level) return false;
      if (query.category && entry.category !== query.category) return false;
      if (
        query.deliveredOnly &&
        (!entry.deliveries || entry.deliveries.length === 0)
      ) {
        return false;
      }
      if (searchLower) {
        const haystacks: string[] = [
          entry.source,
          entry.title ?? "",
          entry.message,
          entry.code ?? "",
          ...(entry.deliveries ?? []).flatMap((d) => [d.channelId, d.error ?? ""]),
        ];
        if (entry.details) {
          try {
            haystacks.push(JSON.stringify(entry.details));
          } catch {
            // ignore non-serializable details
          }
        }
        if (!haystacks.some((h) => h.toLowerCase().includes(searchLower))) {
          return false;
        }
      }
      return true;
    });
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const limit = Math.min(MAX_LOG_ENTRIES, Math.max(1, Math.floor(query.limit ?? 100)));
    return {
      items: filtered.slice(offset, offset + limit),
      unreadCount: this.countUnreadLogs(),
      total: filtered.length,
    };
  }

  markLogRead(options: { readonly id?: string; readonly all?: boolean }): {
    readonly unreadCount: number;
  } {
    let changed = false;
    if (options.all) {
      for (let i = 0; i < this.logs.length; i++) {
        const entry = this.logs[i]!;
        if (!entry.read) {
          this.logs[i] = { ...entry, read: true };
          changed = true;
        }
      }
    } else if (options.id) {
      const idx = this.logs.findIndex((e) => e.id === options.id);
      if (idx !== -1 && !this.logs[idx]!.read) {
        const updated = { ...this.logs[idx]!, read: true };
        this.logs[idx] = updated;
        this.persistLogs();
        // Carry the entry so other clients update the row, not just the counter.
        this.emitLogChanged(updated);
      }
      return { unreadCount: this.countUnreadLogs() };
    }
    if (changed) {
      this.persistLogs();
      this.emitLogChanged();
    }
    return { unreadCount: this.countUnreadLogs() };
  }

  clearLog(): { readonly cleared: number } {
    const cleared = this.logs.length;
    if (cleared > 0) {
      this.logs.length = 0;
      this.persistLogs();
      this.emitLogChanged();
    }
    return { cleared };
  }

  private recordInboxAlert(
    input: NotificationInput,
    level: NotificationLevel,
    timestamp: number,
  ): void {
    if (
      input.externalOnly ||
      input.skipInboxAlert ||
      input.attentionKind ||
      input.attentionId ||
      input.systemEvent
    ) {
      return;
    }
    const isError = level === "error" || input.tone === "danger";
    const isWarning = input.tone === "warning";
    if (!isError && !isWarning) return;
    const alertLevel: "warning" | "error" = isError ? "error" : "warning";
    const title = input.title?.trim() || input.message.trim();
    const message = input.message.trim();
    if (!title && !message) return;
    const alertKey = input.alertKey?.trim() || title;
    const dedupeKey = `${input.code?.trim() || input.source}:${alertKey}`;
    const id = `alert:${dedupeKey}`;
    const sessionId =
      input.navigate?.kind === "session" ? input.navigate.sessionId : undefined;
    this.alerts.set(id, {
      id,
      source: input.source,
      ...(input.code ? { code: input.code } : {}),
      title,
      message,
      level: alertLevel,
      ...(sessionId ? { sessionId } : {}),
      ...(input.navigate ? { navigate: input.navigate } : {}),
      ...(input.resolveOnSessionDone ? { resolveOnSessionDone: true } : {}),
      createdAt: timestamp,
    });
    if (this.alerts.size > MAX_PERSISTED_ALERTS) {
      const oldest = [...this.alerts.values()]
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, this.alerts.size - MAX_PERSISTED_ALERTS);
      for (const item of oldest) {
        this.alerts.delete(item.id);
      }
    }
    this.persistAlerts();
    this.notifyAttentionChanged();
  }

  private notifyAttentionChanged(): void {
    const attention = this.kernel.services.tryGet<{
      notifyChanged?: () => Promise<void> | void;
    }>("attention");
    void attention?.notifyChanged?.();
  }

  private async resolveSessionAlerts(sessionId: string): Promise<void> {
    const completedAt = Date.now();
    // Alerts persisted before a restart must be loaded first, or they would survive.
    await this.hydrateFromStore();
    let changed = false;
    for (const [id, alert] of this.alerts) {
      if (
        alert.resolveOnSessionDone &&
        alert.sessionId === sessionId &&
        alert.createdAt <= completedAt
      ) {
        this.alerts.delete(id);
        changed = true;
      }
    }
    if (!changed) return;
    this.persistAlerts();
    this.notifyAttentionChanged();
  }

  getConfig(): NotificationsConfig {
    try {
      return this.getNotificationsConfigFn?.() ?? FALLBACK_NOTIFICATIONS_CONFIG;
    } catch {
      return FALLBACK_NOTIFICATIONS_CONFIG;
    }
  }

  /**
   * Lists all registered external `channel` providers along with whether each
   * is currently enabled in global `notifications.channels`.
   */
  listChannels(): readonly NotificationChannelEntry[] {
    const cfg = this.getConfig();
    const enabledSet = new Set(dedupeChannelIds(cfg.channels));
    return this.channels.list().map((ch) => ({
      id: ch.id,
      name: ch.name,
      ...(ch.description !== undefined ? { description: ch.description } : {}),
      ...(ch.icon !== undefined ? { icon: ch.icon } : {}),
      enabled: enabledSet.has(ch.id),
      status: ch.status,
    }));
  }

  private getLanguage(): unknown {
    const store = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return store?.read().language;
  }

  private formatExternalText(
    input: NotificationInput,
    deepLink?: string,
  ): string {
    const custom = input.channelText?.trim();
    const linkTarget =
      deepLink ??
      (input.navigate?.kind === "url" ? input.navigate.url : undefined);
    const openLabel = createCoreTranslator(this.getLanguage())("notification.openInMira");

    if (custom) {
      const trimmed = truncateExternalSummary(custom, EXTERNAL_SUMMARY_MAX_CHARS, 4);
      if (linkTarget && !trimmed.includes(linkTarget)) {
        return `${trimmed}\n[${openLabel}](${linkTarget})`;
      }
      return trimmed;
    }

    const parts: string[] = [];
    const title = input.title?.trim();
    if (title) {
      parts.push(`**${title}**`);
    }
    const summary = truncateExternalSummary(input.message);
    if (summary) {
      parts.push(summary);
    }
    if (linkTarget) {
      parts.push(`[${openLabel}](${linkTarget})`);
    }
    return parts.join("\n");
  }

  async notify(input: NotificationInput): Promise<NotificationDispatchResult> {
    let desktop = false;
    const timestamp = Date.now();
    const level = inferNotificationLevel(input);
    if (!input.externalOnly) {
      const payload: PluginNotificationPayload = {
        pluginId: input.source,
        ...(input.title ? { title: input.title } : {}),
        message: input.message,
        ...(input.tone ? { tone: input.tone } : {}),
        ...(input.navigate ? { navigate: input.navigate } : {}),
        ...(input.code ? { code: input.code } : {}),
        ...(input.params ? { params: input.params } : {}),
        ...(input.systemEvent ? { systemEvent: input.systemEvent } : {}),
        timestamp,
      };
      this.kernel.events.emit(PLUGIN_NOTIFICATION_TOPIC, payload);
      desktop = true;
      this.recordInboxAlert(input, level, timestamp);
    }

    const logEntry = this.appendLogEntry({
      id: this.nextLogId(timestamp),
      source: input.source,
      category: inferLogCategory(input.source, input.category),
      level,
      ...(input.tone ? { tone: input.tone } : {}),
      ...(input.title ? { title: input.title } : {}),
      message: input.message,
      ...(input.code ? { code: input.code } : {}),
      ...(input.params ? { params: input.params } : {}),
      ...(input.navigate ? { navigate: input.navigate } : {}),
      desktop,
      ...(input.details || input.systemEvent || input.attentionKind
        ? {
            details: {
              ...(input.details ?? {}),
              ...(input.systemEvent ? { systemEvent: input.systemEvent } : {}),
              ...(input.attentionKind ? { attentionKind: input.attentionKind } : {}),
              ...(input.attentionId ? { attentionId: input.attentionId } : {}),
            },
          }
        : {}),
      createdAt: timestamp,
      read: false,
    });

    const cfg = this.getConfig();
    const explicit = dedupeChannelIds(input.overrideChannels);
    const rawTargetChannels =
      explicit.length > 0
        ? explicit
        : cfg.enabled !== false
          ? dedupeChannelIds(cfg.channels)
          : [];

    if (rawTargetChannels.length === 0) {
      return { desktop, channels: [] };
    }

    if (explicit.length === 0) {
      const allowedLevels = cfg.levels ?? DEFAULT_NOTIFICATION_LEVELS;
      if (!allowedLevels.includes(level)) {
        this.updateLogEntry(logEntry.id, {
          filteredByLevel: true,
          details: { targetChannels: rawTargetChannels, allowedLevels },
        });
        return { desktop, channels: [], filteredByLevel: true };
      }
    }

    let targetChannels = await this.filterOutHeldChannels(rawTargetChannels);
    if (targetChannels.length === 0) {
      return { desktop, channels: [] };
    }
    if (input.attentionKind) {
      const remoteControl = this.kernel.services.tryGet<RemoteControlCardCoverage>(
        "remoteControl",
      );
      if (
        remoteControl &&
        typeof remoteControl.getCardCoveredChannels === "function"
      ) {
        try {
          const covered = await remoteControl.getCardCoveredChannels(
            input.attentionKind,
            input.attentionId,
          );
          if (covered.size > 0) {
            targetChannels = targetChannels.filter((ch) => !covered.has(ch));
          }
        } catch {
          // Best-effort dedupe: never block notification delivery on lookup failure.
        }
      }
    }

    if (targetChannels.length === 0) {
      return { desktop, channels: [] };
    }

    let deepLink: string | undefined;
    if (input.navigate && input.navigate.kind !== "url") {
      try {
        deepLink = buildDeepLinkUri(input.navigate);
      } catch {
        deepLink = undefined;
      }
    }
    const rawText = this.formatExternalText(input, deepLink);
    const mergeWindowSec = Math.max(0, Number(cfg.mergeWindowSec ?? 0));
    // Only exempt `needs-user` from coalescing (do NOT skip coalescing just because overrideChannels is set).
    const canCoalesce = mergeWindowSec > 0 && level !== "needs-user";

    if (canCoalesce) {
      const groupKey = `${input.source}:${level}:${targetChannels.join(",")}`;
      const fingerprint = `${input.title?.trim() ?? ""}\n${input.message.trim()}`;
      const channelLink =
        !deepLink && input.channelText
          ? /https?:\/\/[^\s)>"'`]+/.exec(input.channelText)?.[0]
          : undefined;
      const itemLink = deepLink ?? channelLink;
      const existingWindow = this.coalesceWindows.get(groupKey);
      if (existingWindow) {
        const prevItem = existingWindow.seenFingerprints.get(fingerprint);
        if (prevItem) {
          prevItem.count += 1;
          if (!existingWindow.pending.includes(prevItem)) {
            existingWindow.pending.push(prevItem);
          }
        } else {
          const nextItem: CoalescedItem = {
            ...(input.title ? { title: input.title } : {}),
            message: input.message,
            ...(itemLink ? { deepLink: itemLink } : {}),
            count: 1,
          };
          existingWindow.seenFingerprints.set(fingerprint, nextItem);
          existingWindow.pending.push(nextItem);
        }
        this.updateLogEntry(logEntry.id, {
          coalesced: true,
          details: { targetChannels, mergeWindowSec },
        });
        return { desktop, channels: [], coalesced: true };
      }

      // Leading-edge: send the first notification immediately, then open the merge window
      // so rapid bursts of same-source/level notifications coalesce into a single digest.
      const windowState: CoalesceWindowState = {
        key: groupKey,
        source: input.source,
        level,
        targetChannels,
        seenFingerprints: new Map([
          [
            fingerprint,
            {
              ...(input.title ? { title: input.title } : {}),
              message: input.message,
              ...(itemLink ? { deepLink: itemLink } : {}),
              count: 0,
            },
          ],
        ]),
        pending: [],
        timer: null,
      };
      windowState.timer = setTimeout(() => {
        void this.flushCoalesceWindow(groupKey);
      }, mergeWindowSec * 1000);
      if (typeof windowState.timer.unref === "function") {
        windowState.timer.unref();
      }
      this.coalesceWindows.set(groupKey, windowState);
    }

    const deliveries = await this.deliverToChannels(
      targetChannels,
      rawText,
      input.message,
      {
        source: input.source,
        level,
        ...(input.title ? { title: input.title } : {}),
        ...(input.tone ? { tone: input.tone } : {}),
        ...(input.navigate ? { navigate: input.navigate } : {}),
        ...(deepLink ? { deepLink } : {}),
        ...(input.systemEvent ? { systemEvent: input.systemEvent } : {}),
      },
    );

    if (deliveries.length > 0) {
      this.updateLogEntry(logEntry.id, { deliveries });
    }

    return { desktop, channels: deliveries };
  }

  /** Sends pending coalesced digests, then writes buffered log changes (shutdown and tests). */
  async flushPending(): Promise<void> {
    const keys = [...this.coalesceWindows.keys()];
    await Promise.all(keys.map((k) => this.flushCoalesceWindow(k)));
    await this.flushLogs();
  }

  /**
   * Subscribes to key Core lifecycle events (autopilot, automations, sessions,
   * unattended mode, gates, model health, remote/daemon/plugins, config updates)
   * so operational history is automatically persisted for troubleshooting
   * without raising toasts or external pushes. Also clears alerts marked
   * `resolveOnSessionDone` when their session completes.
   */
  attachRuntimeEventLoggers(): void {
    if (this.runtimeLoggersAttached) return;
    this.runtimeLoggersAttached = true;

    this.unsubs.push(
      ...registerRuntimeEventLoggers({
        kernel: this.kernel,
        getLanguage: () => this.getLanguage(),
        recordEvent: (input) => {
          this.recordEvent(input);
        },
      }),
      this.kernel.events.on<{
        readonly sessionId?: string;
        readonly outcome?: { readonly state?: string } | null;
      }>("session.outcome.changed", (payload) => {
        const state = payload?.outcome?.state;
        if (payload?.sessionId && (state === "done" || state === "can_close")) {
          void this.resolveSessionAlerts(payload.sessionId);
        }
      }),
    );
  }

  dispose(): void {
    for (const unsub of this.unsubs) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors on shutdown
      }
    }
    this.unsubs.length = 0;
    if (this.logPersistTimer) {
      clearTimeout(this.logPersistTimer);
      this.logPersistTimer = null;
    }
    for (const win of this.coalesceWindows.values()) {
      if (win.timer) clearTimeout(win.timer);
    }
    this.coalesceWindows.clear();
  }

  private async flushCoalesceWindow(groupKey: string): Promise<void> {
    const win = this.coalesceWindows.get(groupKey);
    if (!win) return;
    if (win.timer) {
      clearTimeout(win.timer);
      win.timer = null;
    }
    this.coalesceWindows.delete(groupKey);

    const items = win.pending.filter((item) => item.count > 0);
    if (items.length === 0) return;

    const totalCount = items.reduce((sum, item) => sum + item.count, 0);
    const t = createCoreTranslator(this.getLanguage());
    const header = t("notification.summaryHeader", { count: totalCount });
    const lines: string[] = [`**${header}**`];
    for (const item of items.slice(0, 6)) {
      const label = item.title ? `${item.title}: ${item.message}` : item.message;
      const summary = truncateExternalSummary(label, 120, 1);
      const countSuffix = item.count > 1 ? ` (×${item.count})` : "";
      const linkSuffix = item.deepLink ? ` · ${item.deepLink}` : "";
      lines.push(`• ${summary}${countSuffix}${linkSuffix}`);
    }
    if (items.length > 6) {
      lines.push(t("notification.summaryMore", { count: items.length - 6 }));
    }
    const digestText = lines.join("\n");
    const deliveries = await this.deliverToChannels(win.targetChannels, digestText, digestText, {
      source: win.source,
      level: win.level,
      title: header,
      coalescedCount: totalCount,
    });
    if (deliveries.length > 0) {
      this.recordEvent({
        source: win.source,
        category: "channel",
        level: win.level,
        tone: deliveries.every((d) => d.ok) ? "default" : "warning",
        title: header,
        message: lines.slice(1).join("\n") || header,
        deliveries,
        details: {
          coalescedCount: totalCount,
          targetChannels: win.targetChannels,
          items: items.map((i) => ({
            ...(i.title ? { title: i.title } : {}),
            message: i.message,
            count: i.count,
            ...(i.deepLink ? { deepLink: i.deepLink } : {}),
          })),
        },
        read: deliveries.every((d) => d.ok),
      });
    }
  }

  private async filterOutHeldChannels(channels: readonly string[]): Promise<string[]> {
    const remoteControl = this.kernel.services.tryGet<RemoteControlCardCoverage>(
      "remoteControl",
    );
    if (remoteControl && typeof remoteControl.hydrate === "function") {
      try {
        await remoteControl.hydrate();
      } catch {
        // Best-effort: continue with whatever state is already in memory.
      }
    }
    const heldChannels = remoteControl?.getHeldChannels?.();
    if (!heldChannels || heldChannels.size === 0) {
      return [...channels];
    }
    return channels.filter((ch) => !heldChannels.has(ch));
  }

  private async deliverToChannels(
    targetChannels: readonly string[],
    rawText: string,
    rawBody: string,
    metadata: Readonly<Record<string, unknown>>,
  ): Promise<NotificationChannelDelivery[]> {
    const allowedTargets = await this.filterOutHeldChannels(targetChannels);
    if (allowedTargets.length === 0) {
      return [];
    }
    const gate = this.kernel.services.tryGet<{
      redactOutboundText(text: string, channel: string): Promise<{ readonly text: string }>;
    }>("secretary");
    const text = gate ? (await gate.redactOutboundText(rawText, "notification")).text : rawText;
    const body = gate
      ? (await gate.redactOutboundText(rawBody, "notification")).text
      : rawBody;
    return Promise.all(
      allowedTargets.map(async (channelId): Promise<NotificationChannelDelivery> => {
        const provider = this.channels.getProvider(channelId);
        if (!provider) {
          return {
            channelId,
            ok: false,
            error: `Channel "${channelId}" is not registered`,
          };
        }
        try {
          const result = await this.channels.send(channelId, {
            text,
            format: "markdown",
            lane: "activity",
            metadata: {
              ...metadata,
              body,
            },
          });
          return {
            channelId,
            ok: result.ok,
            ...(result.messageId ? { messageId: result.messageId } : {}),
            ...(result.error ? { error: result.error } : {}),
          };
        } catch (err) {
          return {
            channelId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
  }
}
