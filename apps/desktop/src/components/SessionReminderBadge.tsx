import type { TFunction } from "i18next";
import { AlarmClock, Loader2, Play, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import { useCommandAllowed } from "../lib/use-command-allowed.ts";
import { type AutomationView, useAutomationsStore } from "../store/automations-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { toast } from "../store/toast-store.ts";
import { describeTrigger, formatRelativeFuture } from "./automations/automation-helpers.ts";
import { AdaptivePanel, AdaptivePanelTrigger } from "./ui/adaptive-panel.tsx";
import { Badge } from "./ui/badge.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

export interface ResolvedReminderContent {
  readonly title: string | null;
  readonly body: string;
}

/**
 * Deduplicates `name` against `action.prompt`. When `remind_me` auto-generates
 * a label from the first 60 characters of the prompt, show the full prompt once
 * instead of repeating a truncated title above it.
 */
export function resolveReminderContent(
  item: Pick<AutomationView, "name" | "action">,
): ResolvedReminderContent {
  const name = item.name.trim();
  const fullPrompt = item.action.kind === "prompt" ? item.action.prompt.trim() : "";
  if (!fullPrompt) {
    return { title: null, body: name };
  }
  if (fullPrompt === name || (name.length > 0 && fullPrompt.startsWith(name))) {
    return { title: null, body: fullPrompt };
  }
  return { title: name || null, body: fullPrompt };
}

export function isSessionReminderRunning(
  item: AutomationView,
  runningIds: readonly string[],
): boolean {
  return runningIds.includes(item.id) || item.lastRun?.status === "running";
}

export function formatReminderTriggerMeta(
  item: AutomationView,
  isRunningNow: boolean,
  t: TFunction,
): string {
  if (isRunningNow) {
    return t("automations.reminder.firing");
  }
  const at = item.state.nextRunAt;
  const base = at
    ? t("automations.reminder.when", {
        relative: formatRelativeFuture(at, t),
        time: new Date(at).toLocaleString(undefined, {
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }),
      })
    : t("automations.reminder.done");
  if (item.trigger.kind === "cron") {
    const schedule = describeTrigger(item.trigger, t);
    const tz = item.trigger.timezone?.trim();
    return tz ? `${base} · ${schedule} (${tz})` : `${base} · ${schedule}`;
  }
  return base;
}

/**
 * Top-bar chip: the active session has pending or running reminders (it set itself a wake-up).
 * Clicking opens a popover (desktop) or bottom sheet (compact) showing the full prompt,
 * schedule details, and quick actions to trigger now or cancel.
 */
export function SessionReminderBadge() {
  const { t } = useTranslation();
  const compact = useLayoutMode() === "compact";
  const [open, setOpen] = useState(false);
  const [, setClockTick] = useState(0);
  const [triggeringId, setTriggeringId] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<AutomationView | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const connectionState = useSessionStore((s) => s.connectionState);
  const automations = useAutomationsStore((s) => s.automations);
  const runningIds = useAutomationsStore((s) => s.runningIds);
  const refresh = useAutomationsStore((s) => s.refresh);
  const runNow = useAutomationsStore((s) => s.runNow);
  const removeAutomation = useAutomationsStore((s) => s.removeAutomation);

  const canRun = useCommandAllowed("automation.run");
  const canRemove = useCommandAllowed("automation.remove");

  const reminders = useMemo(() => {
    if (!activeSessionId) return [];
    return automations
      .filter((a) => {
        if (a.metadata?.ownerSessionId !== activeSessionId) return false;
        const isRunning = isSessionReminderRunning(a, runningIds);
        return (a.enabled && a.state.nextRunAt !== undefined) || isRunning;
      })
      .sort((a, b) => {
        const aRunning = isSessionReminderRunning(a, runningIds);
        const bRunning = isSessionReminderRunning(b, runningIds);
        if (aRunning !== bRunning) return aRunning ? -1 : 1;
        return (
          (a.state.nextRunAt ?? Number.MAX_SAFE_INTEGER) -
          (b.state.nextRunAt ?? Number.MAX_SAFE_INTEGER)
        );
      });
  }, [automations, activeSessionId, runningIds]);

  useEffect(() => {
    if (reminders.length === 0 && open) {
      setOpen(false);
    }
  }, [reminders.length, open]);

  useEffect(() => {
    if (!open || connectionState !== "connected") return;
    void refresh();
  }, [open, connectionState, refresh]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      setClockTick((n) => n + 1);
    }, 30_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [open]);

  const handleConfirmCancel = () => {
    if (!cancelTarget || cancelling) return;
    const target = cancelTarget;
    setCancelling(true);
    void removeAutomation(target.id)
      .then(() => {
        toast.success(t("sessionReminder.cancelledToast", { name: target.name }));
      })
      .catch((err) => {
        toast.error(
          t("sessionReminder.cancelFailedToast", {
            name: target.name,
            error: formatUserError(err, t),
          }),
        );
      })
      .finally(() => {
        setCancelling(false);
        setCancelTarget(null);
      });
  };

  const confirmDialog = (
    <ConfirmDialog
      open={Boolean(cancelTarget)}
      title={t("automations.reminder.cancelConfirmTitle")}
      description={t("automations.reminder.cancelConfirmDesc", {
        name: cancelTarget?.name ?? "",
      })}
      confirmLabel={t("automations.reminder.cancel")}
      cancelLabel={t("common.cancel")}
      busy={cancelling}
      onConfirm={handleConfirmCancel}
      onCancel={() => {
        if (!cancelling) setCancelTarget(null);
      }}
    />
  );

  const next = reminders[0];
  if (!next) {
    return confirmDialog;
  }

  const nextIsRunning = isSessionReminderRunning(next, runningIds);
  const chipText =
    reminders.length > 1
      ? t("sessionReminder.badgeCount", { count: reminders.length })
      : nextIsRunning
        ? t("automations.reminder.firing")
        : formatRelativeFuture(next.state.nextRunAt, t);
  const tooltipText = nextIsRunning
    ? t("sessionReminder.tooltipFiring", { count: reminders.length })
    : t("sessionReminder.tooltip", {
        count: reminders.length,
        when: formatRelativeFuture(next.state.nextRunAt, t),
      });

  const handleTriggerNow = async (item: AutomationView) => {
    if (triggeringId === item.id || isSessionReminderRunning(item, runningIds)) return;
    setTriggeringId(item.id);
    try {
      const run = await runNow(item.id);
      if (run.status === "skipped") {
        const reason = run.skipReason
          ? t(`automations.skipReason.${run.skipReason}`, { defaultValue: run.skipReason })
          : "";
        toast.warning(t("automations.toast.skipped", { name: item.name, reason }));
      } else if (run.status === "error" || run.status === "timeout") {
        toast.error(
          t("sessionReminder.triggerFailedToast", {
            name: item.name,
            error: run.error
              ? formatUserError(run.error, t)
              : t(`automations.runStatus.${run.status}`),
          }),
        );
      } else {
        toast.success(t("sessionReminder.triggeredToast", { name: item.name }));
      }
    } catch (err) {
      toast.error(
        t("sessionReminder.triggerFailedToast", {
          name: item.name,
          error: formatUserError(err, t),
        }),
      );
    } finally {
      setTriggeringId((prev) => (prev === item.id ? null : prev));
    }
  };

  const chip = (
    <button
      type="button"
      data-testid="topbar-session-reminder"
      aria-label={t("sessionReminder.aria", { count: reminders.length })}
      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-[color-mix(in_srgb,var(--brand)_11%,transparent)] px-2.5 text-[11.5px] font-medium tabular-nums text-[var(--brand)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[color-mix(in_srgb,var(--brand)_16%,transparent)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)] data-[state=open]:bg-[color-mix(in_srgb,var(--brand)_18%,transparent)]"
    >
      {nextIsRunning ? (
        <Loader2 className="size-3.5 shrink-0 status-arc-spin" strokeWidth={1.5} />
      ) : (
        <AlarmClock className="size-3.5 shrink-0" strokeWidth={1.5} />
      )}
      <span className="whitespace-nowrap">{chipText}</span>
    </button>
  );

  const listContent = (
    <ul
      className={cn(
        "divide-y divide-[var(--border)] overflow-y-auto",
        compact ? "flex-1" : "max-h-[min(60vh,420px)]",
      )}
    >
      {reminders.map((item) => {
        const isRunning = isSessionReminderRunning(item, runningIds);
        const isTriggering = triggeringId === item.id;
        const content = resolveReminderContent(item);
        const meta = formatReminderTriggerMeta(item, isRunning, t);
        return (
          <li
            key={item.id}
            data-testid="session-reminder-item"
            className="flex items-start gap-2 px-3.5 py-3"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div
                className={cn(
                  "text-[11.5px] tabular-nums",
                  isRunning ? "font-medium text-[var(--brand)]" : "text-[var(--fg-subtle)]",
                )}
              >
                {meta}
              </div>
              {content.title && (
                <div className="break-words text-[13px] font-medium tracking-[-0.008em] text-[var(--fg)]">
                  {content.title}
                </div>
              )}
              <div
                className={cn(
                  "max-h-[160px] overflow-y-auto whitespace-pre-wrap break-words select-text leading-[18px]",
                  content.title
                    ? "text-[12.5px] text-[var(--fg-muted)]"
                    : "text-[13px] font-medium tracking-[-0.008em] text-[var(--fg)]",
                )}
              >
                {content.body}
              </div>
            </div>
            {(canRun || canRemove) && (
              <div className="flex shrink-0 items-center gap-1 pt-0.5">
                {canRun && (
                  <IconButton
                    small
                    label={t("sessionReminder.triggerNow")}
                    disabled={isRunning || isTriggering}
                    onClick={() => {
                      void handleTriggerNow(item);
                    }}
                  >
                    {isTriggering ? (
                      <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.5} />
                    ) : (
                      <Play className="size-3.5" strokeWidth={1.5} />
                    )}
                  </IconButton>
                )}
                {canRemove && (
                  <IconButton
                    small
                    label={t("automations.reminder.cancel")}
                    onClick={() => {
                      setOpen(false);
                      setCancelTarget(item);
                    }}
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );

  if (compact) {
    return (
      <>
        <AdaptivePanelTrigger open={open} onOpenChange={setOpen}>
          {chip}
        </AdaptivePanelTrigger>
        <AdaptivePanel
          open={open}
          onOpenChange={setOpen}
          detent="medium"
          testId="session-reminder-panel"
          ariaLabel={t("sessionReminder.panelTitle")}
          title={
            <span className="inline-flex items-center gap-1.5">
              <AlarmClock className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
              <span>{t("sessionReminder.panelTitle")}</span>
              <Badge variant="brand" className="tabular-nums">
                {reminders.length}
              </Badge>
            </span>
          }
        >
          <div className="flex min-h-0 flex-1 flex-col">{listContent}</div>
        </AdaptivePanel>
        {confirmDialog}
      </>
    );
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip content={tooltipText} side="bottom">
          <PopoverTrigger asChild>{chip}</PopoverTrigger>
        </Tooltip>
        <PopoverContent
          side="bottom"
          align="end"
          sideOffset={8}
          data-testid="session-reminder-panel"
          aria-label={t("sessionReminder.panelTitle")}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          className="w-[min(420px,calc(100vw-24px))] p-0 select-none"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
              <AlarmClock className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
              <span className="truncate">{t("sessionReminder.panelTitle")}</span>
              <Badge variant="brand" className="tabular-nums">
                {reminders.length}
              </Badge>
            </div>
          </div>
          {listContent}
        </PopoverContent>
      </Popover>
      {confirmDialog}
    </>
  );
}
