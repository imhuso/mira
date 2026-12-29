import {
  DEFAULT_NOTIFICATION_LEVELS,
  NOTIFICATION_LEVELS,
  type NotificationEventType,
  type NotificationLevel,
  type NotificationLogCategory,
  type PluginTone,
} from "@mira/ui-api";
import { optionalBoolean, optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function optionalNumber(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const raw = obj[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new RpcParamError(`Parameter "${key}" must be a finite number`);
}

const VALID_LEVELS = new Set<string>(NOTIFICATION_LEVELS);

function parseNotificationLevelsInput(raw: unknown): NotificationLevel[] {
  let tokens: string[];
  if (Array.isArray(raw)) {
    tokens = raw.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "" || trimmed === "none") return [];
    if (trimmed === "all") return [...NOTIFICATION_LEVELS];
    if (trimmed === "default") return [...DEFAULT_NOTIFICATION_LEVELS];
    tokens = trimmed
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  } else {
    throw new RpcParamError(
      `Parameter "levels" must be an array or comma-separated string of: ${NOTIFICATION_LEVELS.join(", ")} (or "all" / "default" / "none")`,
    );
  }
  const out: NotificationLevel[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!VALID_LEVELS.has(token)) {
      throw new RpcParamError(
        `Invalid notification level "${token}": expected one of ${NOTIFICATION_LEVELS.join(", ")}`,
      );
    }
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token as NotificationLevel);
    }
  }
  return out;
}

const VALID_TONES = new Set<PluginTone>([
  "default",
  "brand",
  "success",
  "warning",
  "danger",
]);

const VALID_SYSTEM_EVENTS = new Set<NotificationEventType>([
  "needsInput",
  "done",
  "error",
  "stalled",
  "teamAlert",
]);

const VALID_LOG_CATEGORIES = new Set<NotificationLogCategory>([
  "notification",
  "runtime",
  "channel",
  "automation",
  "session",
  "autopilot",
]);

/** Popups on the computer, switched like a channel although no plugin provides it. */
const DESKTOP_CHANNEL_ID = "desktop";

export function registerNotificationRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "notification.channels",
    domain: "notification",
    action: "channels",
    kind: "query",
    description:
      "List registered external notification channels, their connection status, and whether they are enabled in notifications.channels",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.notifications.listChannels(),
  });

  ctx.commands.register({
    id: "notification.channel.set",
    domain: "notification",
    action: "channel.set",
    kind: "command",
    description:
      "Turn one notification channel on or off without touching the others: desktop (popups on the computer) or an external channel ID such as telegram / 单独开关一个通知渠道：desktop 为电脑弹窗，其余为外部渠道 ID",
    positionalArgs: ["channel", "enabled"],
    inputSchema: {
      type: "object",
      required: ["channel", "enabled"],
      properties: {
        channel: {
          type: "string",
          description: "desktop, or a channel ID from `mira notification channels`",
        },
        enabled: { type: "boolean", description: "true to turn on, false to turn off" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const channel = requireString(p, "channel").trim();
      const enabled = p.enabled === true || p.enabled === "true";
      if (!enabled && p.enabled !== false && p.enabled !== "false") {
        throw new RpcParamError('Parameter "enabled" must be true or false');
      }
      const current = ctx.notifications.getConfig().channels ?? [];
      if (channel !== DESKTOP_CHANNEL_ID && !current.includes(channel)) {
        const known = ctx.notifications.listChannels().map((item) => item.id);
        if (!known.includes(channel)) {
          throw new RpcParamError(
            `Unknown notification channel "${channel}"; available: ${[DESKTOP_CHANNEL_ID, ...known].join(", ")}`,
          );
        }
      }
      const others = current.filter((id) => id !== channel);
      const [key, value] =
        channel === DESKTOP_CHANNEL_ID
          ? ["notifications.desktop", enabled]
          : ["notifications.channels", enabled ? [...others, channel] : others];
      const result = ctx.configService.set(key, value, { scope: "global" });
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: result.key,
        value: result.value,
        scope: result.scope,
      });
      return { channel, enabled };
    },
  });

  ctx.commands.register({
    id: "notification.send",
    domain: "notification",
    action: "send",
    kind: "command",
    description:
      "Send a notification through the unified notification dispatcher (desktop + enabled external channels)",
    positionalArgs: ["message"],
    inputSchema: {
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string", description: "Notification body text" },
        title: { type: "string", description: "Optional notification title" },
        tone: {
          type: "string",
          enum: ["default", "brand", "success", "warning", "danger"],
          description: "Optional notification tone",
        },
        source: {
          type: "string",
          description: "Optional source identifier (defaults to 'cli')",
        },
        level: {
          type: "string",
          enum: ["needs-user", "error", "stalled", "budget", "info"],
          description: "Optional notification level for external filter routing",
        },
        systemEvent: {
          type: "string",
          enum: ["needsInput", "done", "error", "stalled", "teamAlert"],
          description:
            "Optional OS system notification event type to raise on the desktop",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const message = requireString(p, "message");
      const title = optionalString(p, "title");
      const rawTone = optionalString(p, "tone");
      if (rawTone !== undefined && !VALID_TONES.has(rawTone as PluginTone)) {
        throw new RpcParamError(
          'Parameter "tone" must be one of "default", "brand", "success", "warning", "danger"',
        );
      }
      const rawSystemEvent = optionalString(p, "systemEvent");
      if (
        rawSystemEvent !== undefined &&
        !VALID_SYSTEM_EVENTS.has(rawSystemEvent as NotificationEventType)
      ) {
        throw new RpcParamError(
          'Parameter "systemEvent" must be one of "needsInput", "done", "error", "stalled", "teamAlert"',
        );
      }
      const rawLevel = optionalString(p, "level");
      if (rawLevel !== undefined && !VALID_LEVELS.has(rawLevel)) {
        throw new RpcParamError(
          `Parameter "level" must be one of ${NOTIFICATION_LEVELS.join(", ")}`,
        );
      }
      const source = optionalString(p, "source") ?? "cli";
      return ctx.notifications.notify({
        source,
        message,
        ...(title !== undefined ? { title } : {}),
        ...(rawTone !== undefined ? { tone: rawTone as PluginTone } : {}),
        ...(rawLevel !== undefined ? { level: rawLevel as NotificationLevel } : {}),
        ...(rawSystemEvent !== undefined
          ? { systemEvent: rawSystemEvent as NotificationEventType }
          : {}),
      });
    },
  });

  ctx.commands.register({
    id: "notify.filter.get",
    domain: "notify",
    action: "filter.get",
    kind: "query",
    description:
      "Get the allowed external notification levels (notifications.levels)",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => {
      const cfg = ctx.notifications.getConfig();
      const levels = cfg.levels ?? [...DEFAULT_NOTIFICATION_LEVELS];
      return {
        levels,
        defaultLevels: [...DEFAULT_NOTIFICATION_LEVELS],
        allLevels: [...NOTIFICATION_LEVELS],
      };
    },
  });

  ctx.commands.register({
    id: "notify.filter.set",
    domain: "notify",
    action: "filter.set",
    kind: "command",
    description:
      "Set allowed external notification levels (needs-user, error, stalled, budget, info; or 'default' / 'all' / 'none')",
    positionalArgs: ["levels"],
    inputSchema: {
      type: "object",
      required: ["levels"],
      properties: {
        levels: {
          description:
            "Array or comma-separated list of levels (needs-user,error,stalled,budget,info), or 'default' / 'all' / 'none'",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const levels = parseNotificationLevelsInput(p.levels);
      ctx.getConfigStore().update((cur) => ({
        ...cur,
        notifications: {
          ...cur.notifications,
          levels,
        },
      }));
      const payload = {
        ok: true,
        key: "notifications.levels",
        value: levels,
        levels,
      };
      ctx.kernel.events.emit("config.updated", payload);
      return { ok: true, levels };
    },
  });

  ctx.commands.register({
    id: "notification.log",
    domain: "notification",
    action: "log",
    kind: "query",
    description:
      "Query persisted important event & runtime activity log (notifications, external channel deliveries, autopilot, session, automation and runtime events)",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max entries to return (default 100, max 1000)" },
        offset: { type: "number", description: "Pagination offset (default 0)" },
        source: { type: "string", description: "Filter by source ID (e.g. autopilot, github-issues, automation, session, core)" },
        level: {
          type: "string",
          enum: ["needs-user", "error", "stalled", "budget", "info"],
          description: "Filter by notification level",
        },
        category: {
          type: "string",
          enum: ["notification", "runtime", "channel", "automation", "session", "autopilot"],
          description: "Filter by log category",
        },
        unreadOnly: { type: "boolean", description: "Only return unread entries" },
        deliveredOnly: { type: "boolean", description: "Only return entries with external channel deliveries" },
        search: { type: "string", description: "Case-insensitive substring search across title, message, source, deliveries, and details" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const limit = optionalNumber(p, "limit");
      const offset = optionalNumber(p, "offset");
      const source = optionalString(p, "source");
      const rawLevel = optionalString(p, "level");
      if (rawLevel !== undefined && !VALID_LEVELS.has(rawLevel)) {
        throw new RpcParamError(
          `Parameter "level" must be one of ${NOTIFICATION_LEVELS.join(", ")}`,
        );
      }
      const rawCategory = optionalString(p, "category");
      if (
        rawCategory !== undefined &&
        !VALID_LOG_CATEGORIES.has(rawCategory as NotificationLogCategory)
      ) {
        throw new RpcParamError(
          'Parameter "category" must be one of "notification", "runtime", "channel", "automation", "session", "autopilot"',
        );
      }
      const unreadOnly = optionalBoolean(p, "unreadOnly");
      const deliveredOnly = optionalBoolean(p, "deliveredOnly");
      const search = optionalString(p, "search");
      return ctx.notifications.listLog({
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(source !== undefined ? { source } : {}),
        ...(rawLevel !== undefined ? { level: rawLevel as NotificationLevel } : {}),
        ...(rawCategory !== undefined
          ? { category: rawCategory as NotificationLogCategory }
          : {}),
        ...(unreadOnly !== undefined ? { unreadOnly } : {}),
        ...(deliveredOnly !== undefined ? { deliveredOnly } : {}),
        ...(search !== undefined ? { search } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "notification.markRead",
    domain: "notification",
    action: "markRead",
    kind: "command",
    description: "Mark one or all activity log entries as read",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Specific log entry ID to mark as read" },
        all: { type: "boolean", description: "Mark all log entries as read" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = optionalString(p, "id");
      const all = optionalBoolean(p, "all");
      if (!all && !id) {
        throw new RpcParamError('Either "id" or "all: true" must be provided');
      }
      return ctx.notifications.markLogRead({
        ...(id ? { id } : {}),
        ...(all ? { all } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "notification.clearLog",
    domain: "notification",
    action: "clearLog",
    kind: "command",
    destructive: true,
    description: "Clear all persisted activity log entries",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.notifications.clearLog(),
  });
}
