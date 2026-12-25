import { copyText } from "../../lib/clipboard.ts";
import type {
  NotificationChannelDelivery,
  NotificationLogEntry,
  PluginNavigateTarget,
} from "@mira/ui-api";
import {
  Check,
  CheckCheck,
  ChevronRight,
  Copy,
  ExternalLink,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { nativeBridge } from "../../lib/native-bridge.ts";
import { useAttentionStore } from "../../store/attention-store.ts";
import { usePluginAppsStore } from "../../store/plugin-apps-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { DisclosurePresence } from "../ui/disclosure.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";

type LogFilterKind = "all" | "alerts" | "delivered" | "runtime";

function formatCompactTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  if (sameDay) return `${hh}:${min}:${ss}`;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}:${ss}`;
}

function formatExactTimestamp(ts: number): string {
  const d = new Date(ts);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}.${ms}`;
}

function formatChannelName(channelId: string): string {
  const map: Record<string, string> = {
    feishu: "飞书",
    slack: "Slack",
    discord: "Discord",
    webhook: "Webhook",
  };
  return map[channelId.toLowerCase()] ?? channelId;
}

function resolveLevelTag(entry: NotificationLogEntry): {
  readonly tag: "ERR" | "WRN" | "OK" | "INF";
  readonly className: string;
} {
  if (entry.level === "error" || entry.tone === "danger") {
    return {
      tag: "ERR",
      className:
        "bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] text-[var(--danger)]",
    };
  }
  if (
    entry.level === "needs-user" ||
    entry.level === "stalled" ||
    entry.level === "budget" ||
    entry.tone === "warning" ||
    entry.deliveries?.some((d) => !d.ok)
  ) {
    return {
      tag: "WRN",
      className:
        "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]",
    };
  }
  if (entry.tone === "success") {
    return {
      tag: "OK",
      className:
        "bg-[color-mix(in_srgb,var(--success)_14%,transparent)] text-[var(--success)]",
    };
  }
  return {
    tag: "INF",
    className: "bg-[var(--hover)] text-[var(--fg-subtle)]",
  };
}

/**
 * Standalone compact server-style activity & runtime log dialog.
 * Kept separate from `InboxPanel` so operational logs are scannable at high density
 * without cluttering actionable pending approvals/asks.
 */
export function ActivityLogPanel() {
  const { t } = useTranslation();
  const open = useAttentionStore((s) => s.logOpen);
  const setLogOpen = useAttentionStore((s) => s.setLogOpen);
  const logItems = useAttentionStore((s) => s.logItems);
  const logUnreadCount = useAttentionStore((s) => s.logUnreadCount);
  const logLoaded = useAttentionStore((s) => s.logLoaded);
  const refreshLog = useAttentionStore((s) => s.refreshLog);
  const markLogRead = useAttentionStore((s) => s.markLogRead);
  const clearLog = useAttentionStore((s) => s.clearLog);
  const deniedCommands = useSessionStore((s) => s.deniedCommands);
  const selectSession = useSessionStore((s) => s.selectSession);
  const openPluginPage = usePluginAppsStore((s) => s.openPage);
  const closePluginPage = usePluginAppsStore((s) => s.closePage);

  const [filter, setFilter] = useState<LogFilterKind>("all");
  const [search, setSearch] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);

  const close = useCallback(() => setLogOpen(false), [setLogOpen]);

  useEffect(() => {
    if (!open) return;
    setConfirmClear(false);
    void refreshLog();
  }, [open, refreshLog]);

  const canMarkRead = !deniedCommands["notification.markRead"];
  const canClear = !deniedCommands["notification.clearLog"];

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logItems.filter((entry) => {
      if (filter === "alerts") {
        const isAlert =
          entry.level === "error" ||
          entry.level === "needs-user" ||
          entry.level === "stalled" ||
          entry.level === "budget" ||
          entry.tone === "danger" ||
          entry.tone === "warning" ||
          Boolean(entry.deliveries?.some((d) => !d.ok));
        if (!isAlert) return false;
      } else if (filter === "delivered") {
        if (!entry.deliveries || entry.deliveries.length === 0) return false;
      } else if (filter === "runtime") {
        if (
          entry.category !== "runtime" &&
          entry.category !== "session" &&
          entry.category !== "automation" &&
          entry.category !== "autopilot"
        ) {
          return false;
        }
      }
      if (!q) return true;
      const haystacks: string[] = [
        entry.source,
        entry.title ?? "",
        entry.message,
        entry.code ?? "",
        entry.level,
        entry.category,
        ...(entry.deliveries ?? []).flatMap((d) => [d.channelId, d.error ?? ""]),
      ];
      if (entry.details) {
        try {
          haystacks.push(JSON.stringify(entry.details));
        } catch {
          // ignore
        }
      }
      return haystacks.some((h) => h.toLowerCase().includes(q));
    });
  }, [filter, logItems, search]);

  const handleNavigate = useCallback(
    (entry: NotificationLogEntry, target: PluginNavigateTarget) => {
      if (!entry.read && canMarkRead) {
        void markLogRead({ id: entry.id });
      }
      if (target.kind === "session") {
        closePluginPage();
        selectSession(target.sessionId);
        close();
      } else if (target.kind === "url") {
        nativeBridge.openExternal(target.url);
      } else if (target.kind === "page") {
        openPluginPage(target.pageId);
        close();
      }
    },
    [canMarkRead, close, closePluginPage, markLogRead, openPluginPage, selectSession],
  );

  const handleMarkAllRead = useCallback(async () => {
    setBusy(true);
    try {
      await markLogRead({ all: true });
      nativeBridge.haptic("success");
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  }, [markLogRead, t]);

  const handleClear = useCallback(async () => {
    setBusy(true);
    try {
      await clearLog();
      setConfirmClear(false);
      nativeBridge.haptic("success");
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  }, [clearLog, t]);

  return (
    <Dialog
      open={open}
      onClose={close}
      ariaLabel={t("inbox.logTab")}
      testId="activity-log-panel"
      className="h-[min(86vh,720px)] w-[min(880px,calc(100vw-32px))]"
    >
      <DialogHeader
        leading={
          <div className="flex min-w-0 items-center gap-2">
            <ScrollText className="size-4 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
            <span className="truncate text-[13.5px] font-medium tracking-[-0.005em] text-[var(--fg)]">
              {t("inbox.logTab")}
            </span>
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {t("inbox.logCount", { count: filteredItems.length })}
            </span>
          </div>
        }
        actions={
          <IconButton
            label={t("inbox.refresh")}
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              void refreshLog().finally(() => setRefreshing(false));
            }}
          >
            <RefreshCw strokeWidth={1.5} />
          </IconButton>
        }
        onClose={close}
      />

      {/* Compact single-bar filter & search toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border)] px-3 py-2">
        <div className="relative basis-full sm:min-w-[220px] sm:flex-1 sm:basis-auto">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("inbox.logSearchPlaceholder")}
            className="h-7 w-full pl-8 pr-2.5 font-mono text-[11.5px]"
            aria-label={t("inbox.logSearchPlaceholder")}
          />
        </div>

        <SegmentedControl<LogFilterKind>
          size="sm"
          value={filter}
          onValueChange={setFilter}
          ariaLabel={t("inbox.logFilterLabel")}
          options={[
            { value: "all", label: t("inbox.logFilter.all") },
            { value: "alerts", label: t("inbox.logFilter.alerts") },
            { value: "delivered", label: t("inbox.logFilter.delivered") },
            { value: "runtime", label: t("inbox.logFilter.runtime") },
          ]}
        />

        <div className="flex shrink-0 items-center gap-1">
          {canMarkRead && logUnreadCount > 0 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void handleMarkAllRead()}
              className="h-7 px-2 text-[11.5px]"
            >
              <CheckCheck className="size-3.5" strokeWidth={1.5} />
              <span className="hidden sm:inline">{t("inbox.logMarkAllRead")}</span>
            </Button>
          )}
          {canClear && logItems.length > 0 && (
            confirmClear ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void handleClear()}
                  className="h-7 px-2 text-[11.5px] text-[var(--danger)]"
                >
                  {t("inbox.logConfirmClear")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmClear(false)}
                  className="h-7 px-2 text-[11.5px]"
                >
                  {t("common.cancel")}
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirmClear(true)}
                className="h-7 px-2 text-[11.5px] text-[var(--fg-muted)]"
                aria-label={t("inbox.logClear")}
              >
                <Trash2 className="size-3.5" strokeWidth={1.5} />
              </Button>
            )
          )}
        </div>
      </div>

      {/* Dense server-style log stream */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[max(8px,var(--safe-bottom))]">
        {logLoaded && filteredItems.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-20 text-center">
            <ScrollText className="size-6 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <p className="text-[12.5px] text-[var(--fg-muted)]">
              {search.trim() || filter !== "all"
                ? t("inbox.logEmptyFiltered")
                : t("inbox.logEmpty")}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {filteredItems.map((entry) => (
              <li key={entry.id}>
                <CompactLogRow
                  entry={entry}
                  canMarkRead={canMarkRead}
                  onMarkRead={(id) => void markLogRead({ id })}
                  onNavigate={handleNavigate}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

const CompactLogRow = memo(function CompactLogRow({
  entry,
  canMarkRead,
  onMarkRead,
  onNavigate,
}: {
  readonly entry: NotificationLogEntry;
  readonly canMarkRead: boolean;
  readonly onMarkRead: (id: string) => void;
  readonly onNavigate: (entry: NotificationLogEntry, target: PluginNavigateTarget) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const level = resolveLevelTag(entry);
  const sourceTag = entry.source === "github-issues" ? "github" : entry.source;
  const titleText = entry.title?.trim() ?? "";
  const bodyText = entry.message.trim().replace(/\s+/g, " ");
  const hasDistinctBody = Boolean(titleText) && bodyText !== titleText;
  // The row already shows title + one-line body; repeat the message only when it is multi-line or long.
  const fullMessageHidden = /\n/.test(entry.message.trim()) || bodyText.length > 80;
  const failedDeliveries = entry.deliveries?.filter((d) => !d.ok) ?? [];
  // Scalar details only (ids, counts, states); nested payloads stay in "copy diagnostics".
  const detailPairs = Object.entries(entry.details ?? {})
    .filter(
      ([k, v]) =>
        k !== "sessionId" &&
        !k.endsWith("At") &&
        (typeof v === "string" || typeof v === "number" || typeof v === "boolean"),
    )
    .slice(0, 4);

  const toggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !entry.read && canMarkRead) {
      onMarkRead(entry.id);
    }
  };

  const handleCopyDiagnostics = async () => {
    const payload = {
      id: entry.id,
      timestamp: formatExactTimestamp(entry.createdAt),
      source: entry.source,
      category: entry.category,
      level: entry.level,
      ...(entry.tone ? { tone: entry.tone } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      message: entry.message,
      ...(entry.code ? { code: entry.code } : {}),
      ...(entry.params ? { params: entry.params } : {}),
      ...(entry.desktop !== undefined ? { desktop: entry.desktop } : {}),
      ...(entry.deliveries ? { deliveries: entry.deliveries } : {}),
      ...(entry.filteredByLevel ? { filteredByLevel: true } : {}),
      ...(entry.coalesced ? { coalesced: true } : {}),
      ...(entry.navigate ? { navigate: entry.navigate } : {}),
      ...(entry.details ? { details: entry.details } : {}),
    };
    try {
      await copyText(JSON.stringify(payload, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error(t("inbox.logCopyFailed"));
    }
  };

  return (
    <div className={cn("transition-colors duration-[120ms]", expanded && "bg-[var(--hover)]")}>
      {/* Single dense log line */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={toggleExpand}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleExpand();
          }
        }}
        className={cn(
          "flex min-h-[32px] cursor-pointer items-center gap-2 px-3 py-1.5 text-left coarse:min-h-[44px] transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)]",
          !expanded && "hover:bg-[var(--hover)]",
        )}
      >
        {/* Fixed-width unread dot slot (zero layout shift) */}
        <span className="flex w-1.5 shrink-0 items-center justify-center">
          {!entry.read && (
            <span
              aria-label={t("inbox.logUnread")}
              className="inline-block size-1.5 rounded-full bg-[var(--accent)]"
            />
          )}
        </span>

        {/* Monospace timestamp */}
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
          {formatCompactTime(entry.createdAt)}
        </span>

        {/* Fixed-width level badge */}
        <span
          className={cn(
            "inline-flex w-[32px] shrink-0 items-center justify-center rounded-[4px] py-[1px] font-mono text-[10.5px] font-medium leading-[1.3]",
            level.className,
          )}
        >
          {level.tag}
        </span>

        {/* Compact source tag */}
        <span className="hidden shrink-0 font-mono text-[11px] text-[var(--fg-muted)] sm:inline">
          [{sourceTag}]
        </span>

        {/* Single-line message */}
        <span className="min-w-0 flex-1 truncate text-[12px] leading-[1.35]">
          {titleText ? (
            <>
              <span
                className={cn(
                  !entry.read ? "font-medium text-[var(--fg)]" : "text-[var(--fg)]",
                )}
              >
                {titleText}
              </span>
              {hasDistinctBody && (
                <span className="text-[var(--fg-muted)]"> — {bodyText}</span>
              )}
            </>
          ) : (
            <span
              className={cn(
                !entry.read ? "font-medium text-[var(--fg)]" : "text-[var(--fg-muted)]",
              )}
            >
              {bodyText}
            </span>
          )}
        </span>

        {/* External channel delivery compact pills */}
        {entry.deliveries && entry.deliveries.length > 0 && (
          <CompactDeliveryTags deliveries={entry.deliveries} />
        )}

        {entry.coalesced && (
          <span className="hidden shrink-0 rounded-[4px] bg-[var(--hover)] px-1.5 py-[1px] font-mono text-[10.5px] text-[var(--fg-subtle)] sm:inline">
            {t("inbox.logCoalesced")}
          </span>
        )}

        {/* Quick jump button without triggering row expand (the expanded footer carries it instead) */}
        {entry.navigate && !expanded && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onNavigate(entry, entry.navigate!);
            }}
            aria-label={
              entry.navigate.kind === "url"
                ? t("inbox.logOpenLink")
                : t("inbox.openSession")
            }
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--surface-raised)] hover:text-[var(--accent)]"
          >
            {entry.navigate.kind === "url" ? (
              <ExternalLink className="size-3" strokeWidth={1.5} />
            ) : (
              <ChevronRight className="size-3.5" strokeWidth={1.5} />
            )}
          </button>
        )}
      </div>

      {/* Expandable structured diagnostics drawer (shared disclosure motion) */}
      <div className="ui-disclosure" data-open={expanded}>
        <div className="ui-disclosure-inner">
          <DisclosurePresence open={expanded}>
        {/* Indented under the timestamp column; only what the one-line row could not show. */}
        <div className="space-y-1 pb-2 pl-[26px] pr-3 pt-0.5 text-[12px] leading-[1.5]">
          {fullMessageHidden && (
            <p className="whitespace-pre-wrap break-words text-[var(--fg-muted)]">
              {entry.message.trim()}
            </p>
          )}
          {failedDeliveries.map((d, idx) => (
            <p key={`${d.channelId}-${idx}`} className="break-words text-[var(--danger)]">
              {t("inbox.logDeliveryFailed", { channel: formatChannelName(d.channelId) })}
              {d.error ? `：${d.error}` : ""}
            </p>
          ))}
          <div className="flex items-center gap-3 text-[11.5px] text-[var(--fg-subtle)]">
            <span className="min-w-0 truncate tabular-nums">
              {[
                formatExactTimestamp(entry.createdAt),
                entry.source,
                ...detailPairs.map(([k, v]) => `${k}=${v}`),
              ].join(" · ")}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-0.5">
              {entry.navigate && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onNavigate(entry, entry.navigate!)}
                  className="h-6 px-1.5 text-[11.5px] text-[var(--accent)]"
                >
                  {entry.navigate.kind === "url"
                    ? t("inbox.logOpenLink")
                    : t("inbox.openSession")}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void handleCopyDiagnostics()}
                className="h-6 px-1.5 text-[11.5px]"
              >
                {copied ? (
                  <Check className="size-3 text-[var(--success)]" strokeWidth={1.5} />
                ) : (
                  <Copy className="size-3" strokeWidth={1.5} />
                )}
                <span>{copied ? t("inbox.logCopied") : t("inbox.logCopyDetails")}</span>
              </Button>
            </span>
          </div>
        </div>
          </DisclosurePresence>
        </div>
      </div>
    </div>
  );
});

function CompactDeliveryTags({
  deliveries,
}: {
  readonly deliveries: readonly NotificationChannelDelivery[];
}) {
  return (
    <span className="hidden shrink-0 items-center gap-1 sm:inline-flex">
      {deliveries.map((d, idx) => {
        const name = formatChannelName(d.channelId);
        return (
          <span
            key={`${d.channelId}-${idx}`}
            className={cn(
              "inline-flex items-center rounded-[4px] px-1.5 py-[1px] font-mono text-[10.5px] leading-[1.3]",
              d.ok
                ? "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]"
                : "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]",
            )}
          >
            {d.ok ? `→ ${name}` : `✕ ${name}`}
          </span>
        );
      })}
    </span>
  );
}
