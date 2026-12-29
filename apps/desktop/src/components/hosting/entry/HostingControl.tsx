import type { TFunction } from "i18next";
import { ArrowUpRight, Bot, Inbox, Moon, Settings } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { navigateToTarget } from "../../../lib/app-navigator.ts";
import { cn } from "../../../lib/cn.ts";
import { formatUserError } from "../../../lib/humanize-error.ts";
import { useLayoutMode } from "../../../lib/layout-mode.ts";
import { useAttentionStore } from "../../../store/attention-store.ts";
import {
  type AutopilotStatusView,
  autopilotDoneCount,
  autopilotKey,
  resolveAutopilotProgress,
  useAutopilotStore,
  useAutopilotSync,
} from "../../../store/autopilot-store.ts";
import { usePluginAppsStore } from "../../../store/plugin-apps-store.ts";
import { useProjectsStore } from "../../../store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../../../store/session-store.ts";
import { useSettingsStore } from "../../../store/settings-store.ts";
import { toast } from "../../../store/toast-store.ts";
import {
  type BriefingView,
  type PresenceModeView,
  useUnattendedStore,
} from "../../../store/unattended-store.ts";
import { AutopilotBatchApproval } from "../../autopilot/AutopilotBatchApproval.tsx";
import { useAutopilotDriverUnavailable } from "../../autopilot/AutopilotDriverField.tsx";
import { AutopilotPanelHeader } from "../../autopilot/AutopilotPanelHeader.tsx";
import { AutopilotPanelTabs } from "../../autopilot/AutopilotPanelTabs.tsx";
import { AutopilotSwitchDriverDialog } from "../../autopilot/AutopilotSwitchDriverDialog.tsx";
import { AutopilotWheelIcon } from "../../autopilot/AutopilotWheelIcon.tsx";
import { formatAutopilotProgress } from "../../autopilot/autopilot-helpers.ts";
import { AdaptivePanel, AdaptivePanelTrigger } from "../../ui/adaptive-panel.tsx";
import { IconButton } from "../../ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover.tsx";
import { SegmentedControl } from "../../ui/segmented-control.tsx";
import { StatusDot } from "../../ui/status-dot.tsx";
import { Switch } from "../../ui/switch.tsx";
import {
  jumpToUnattendedSession,
  UNATTENDED_LEDGER_PAGE_ID,
} from "../../unattended/unattended-helpers.ts";
import { HostingDecisions } from "../panel/HostingDecisions.tsx";
import { type HostingMode, openHostingFlow, useAllowedHostingModes } from "./hosting-entry-store.ts";

function fullChipLabel(status: AutopilotStatusView, t: TFunction): string {
  const progress = resolveAutopilotProgress(status);
  const { target } = progress;
  if (!status.enabled) {
    if (status.stoppedReason === "target_reached") return t("autopilot.chip.reached");
    if (status.stoppedReason === "drained") return t("autopilot.chip.drained");
    return target !== undefined || progress.done > 0
      ? t("autopilot.chip.stoppedProgress", {
          progress: target !== undefined ? `${progress.done}/${target}` : progress.done,
        })
      : t("autopilot.chip.stopped");
  }
  if (status.awaitingBatchApproval && !status.draining) {
    return t("autopilot.chip.labelAwaitingApproval", {
      batch: status.awaitingBatchApproval.nextBatch,
    });
  }
  // Ahead of the progress so it survives truncation on narrow screens.
  if (progress.awaitingUser > 0) {
    const pool = status.mode === "rolling" || target !== undefined;
    return t("autopilot.chip.labelWaiting", {
      count: progress.awaitingUser,
      progress: status.draining
        ? t("autopilot.progress.draining", { left: status.draining.remaining })
        : pool
          ? formatAutopilotProgress(progress, t)
          : `${autopilotDoneCount(status.items)}/${status.items.length}`,
    });
  }
  if (status.draining) {
    return t("autopilot.chip.labelRolling", {
      progress: t("autopilot.progress.draining", { left: status.draining.remaining }),
    });
  }
  if (status.queueHold) {
    return t("autopilot.chip.labelQueueHold", { queued: status.queueHold.queued });
  }
  if (status.standby) return t("autopilot.chip.labelRollingIdle");
  if (status.mode === "rolling" || target !== undefined) {
    if (progress.total > 0) {
      return t("autopilot.chip.labelRolling", { progress: formatAutopilotProgress(progress, t) });
    }
    return t(
      status.dispatching
        ? "autopilot.chip.labelRollingDispatching"
        : "autopilot.chip.labelRollingIdle",
    );
  }
  const { batch, items } = status;
  if (items.length > 0) {
    return t("autopilot.chip.label", {
      batch,
      done: autopilotDoneCount(items),
      total: items.length,
    });
  }
  return t(status.dispatching ? "autopilot.chip.labelDispatching" : "autopilot.chip.labelIdle", {
    batch,
  });
}

/** Keeps unattended state current and announces the return briefing, even while hidden. */
function useUnattendedSync(connected: boolean): void {
  const { t } = useTranslation();
  const refreshAll = useUnattendedStore((s) => s.refreshAll);
  useEffect(() => {
    if (!connected) return;
    const client = getCoreClient();
    void refreshAll();
    const refresh = () => {
      void refreshAll();
    };
    const unsubscribers = [
      client.subscribe("unattended.changed", refresh),
      client.subscribe("unattended.ledger.updated", refresh),
      client.subscribe("presence.changed", refresh),
      // One summary on return instead of per-item notifications while away.
      client.subscribe<BriefingView>("briefing.ready", ({ payload: briefing }) => {
        if (!briefing) return;
        const completed =
          briefing.completed.length + briefing.merged.length + briefing.prOpen.length;
        const pending = briefing.pending.length;
        if (completed === 0 && pending === 0 && briefing.decisions.length === 0) return;
        toast.message(t("unattended.quick.briefingReadyToast", { completed, pending }));
      }),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [connected, refreshAll, t]);
}

const LINK_CLASS =
  "touch-target inline-flex cursor-pointer items-center gap-1 rounded-[5px] px-1.5 py-1 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]";

function StandardHostingPanel({ onClose }: { readonly onClose: () => void }) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const allowed = useAllowedHostingModes().standard;
  const cwd = useSessionStore((s) =>
    s.activeSessionId
      ? (s.sessionsById[s.activeSessionId] ?? s.sessions.find((x) => x.id === s.activeSessionId))
          ?.cwd
      : undefined,
  );
  const openSettings = useSettingsStore((s) => s.openSettings);
  const openPage = usePluginAppsStore((s) => s.openPage);
  const setInboxOpen = useAttentionStore((s) => s.setInboxOpen);
  const globalOn = useUnattendedStore((s) => s.status.globalOn);
  const empty = useUnattendedStore((s) => s.blockers.length === 0 && s.decisions.length === 0);
  const busy = useUnattendedStore((s) => s.busy);
  const setGlobal = useUnattendedStore((s) => s.setGlobal);
  const presence = useUnattendedStore((s) => s.presence);
  const setPresence = useUnattendedStore((s) => s.setPresence);
  const away = presence.state === "away";

  const toggle = async (on: boolean) => {
    try {
      const report = await setGlobal(on, { cwd });
      if (on || !report) return;
      if (report.unresolvedBlockers.length > 0) {
        toast.message(
          t("unattended.quick.offWithBlockersToast", { count: report.unresolvedBlockers.length }),
        );
      } else if (report.decisions.length > 0) {
        toast.success(
          t("unattended.quick.offCleanWithDecisionsToast", { count: report.decisions.length }),
        );
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px] font-medium text-[var(--fg)]">
            {t("hosting.entry.standard")}
          </div>
          <div className="text-[11px] leading-[16px] text-[var(--fg-muted)]">
            {t("hosting.entry.standardHint")}
          </div>
        </div>
        {allowed && (
          <Switch
            size="sm"
            checked={globalOn}
            disabled={busy || !connected}
            onCheckedChange={(checked) => {
              void toggle(checked);
            }}
            aria-label={t("hosting.entry.standard")}
          />
        )}
      </div>

      {/* Presence: present / away indicator and mode */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-3.5 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[12px]">
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                away ? "bg-[var(--brand)]" : "bg-[var(--success)]",
              )}
            />
            <span className="font-medium text-[var(--fg)]">
              {t("unattended.quick.presenceLabel")} ·{" "}
              {away ? t("unattended.quick.presenceAway") : t("unattended.quick.presencePresent")}
            </span>
            <span className="truncate text-[11px] text-[var(--fg-subtle)]">
              {presence.source === "manual"
                ? t("unattended.quick.presenceSourceManual")
                : presence.source === "system"
                  ? t("unattended.quick.presenceSourceSystem")
                  : t("unattended.quick.presenceSourceDefault")}
            </span>
          </div>
          <div className="mt-0.5 text-[11px] leading-[15px] text-[var(--fg-muted)]">
            {t("unattended.quick.presenceModeHint")}
          </div>
        </div>
        <SegmentedControl<PresenceModeView>
          size="sm"
          ariaLabel={t("unattended.quick.presenceLabel")}
          value={presence.manualOverride ?? "auto"}
          disabled={busy || !connected}
          onValueChange={(mode) => {
            void setPresence(mode);
          }}
          options={[
            { value: "present", label: t("unattended.quick.presenceModePresent") },
            { value: "away", label: t("unattended.quick.presenceModeAway") },
            { value: "auto", label: t("unattended.quick.presenceModeAuto") },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {empty && (
          <div className="px-3.5 py-3 text-[12px] leading-[18px] text-[var(--fg-muted)]">
            {t("hosting.entry.noDecisions")}
          </div>
        )}
        <HostingDecisions onJumped={onClose} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-3.5 py-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            className={LINK_CLASS}
            onClick={() => {
              setInboxOpen(true);
              onClose();
            }}
          >
            <Inbox className="size-3" strokeWidth={1.5} />
            <span>{t("unattended.quick.viewInInbox")}</span>
          </button>
          <button
            type="button"
            className={LINK_CLASS}
            onClick={() => {
              openPage(UNATTENDED_LEDGER_PAGE_ID);
              onClose();
            }}
          >
            <span>{t("unattended.quick.openLedger")}</span>
            <ArrowUpRight className="size-3" strokeWidth={1.5} />
          </button>
        </div>
        <button
          type="button"
          className={LINK_CLASS}
          onClick={() => {
            openSettings("unattended");
            onClose();
          }}
        >
          <Settings className="size-3" strokeWidth={1.5} />
          <span>{t("unattended.quick.openSettings")}</span>
        </button>
      </div>
    </div>
  );
}

/**
 * The one top-bar hosting chip. While neither kind has anything to show it renders nothing,
 * or with `showWhenIdle` a button that starts hosting.
 */
export function HostingControl({ showWhenIdle = false }: { readonly showWhenIdle?: boolean } = {}) {
  const { t } = useTranslation();
  useAutopilotSync();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<HostingMode>("full");
  // Kept outside the panel, which closes while the dialog is open.
  const [switchCwd, setSwitchCwd] = useState<string | null>(null);
  const compact = useLayoutMode() === "compact";
  const allowed = useAllowedHostingModes();

  const connected = useSessionStore((s) => s.connectionState === "connected");
  useUnattendedSync(connected);
  const refreshAll = useUnattendedStore((s) => s.refreshAll);
  useEffect(() => {
    if (open && connected) void refreshAll();
  }, [open, connected, refreshAll]);

  const projectPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path ?? null,
  );
  const key = projectPath ? autopilotKey(projectPath) : null;
  const status = useAutopilotStore((s) => (key ? s.byCwd[key] : undefined));
  const busy = useAutopilotStore((s) => (key ? s.busyCwd.includes(key) : false));
  const driverUnavailable = useAutopilotDriverUnavailable(
    status?.enabled ? status.driver?.id : undefined,
  );
  const standardOn = useUnattendedStore((s) => s.status.globalOn);
  const alert = useUnattendedStore((s) => s.status.alert);
  const blockerCount = useUnattendedStore((s) => s.status.unresolvedBlockerCount);

  const full =
    projectPath && status && (status.enabled || status.stoppedReason) ? status : undefined;
  const standard = standardOn || alert === "stalled" || blockerCount > 0;
  if (!full && !standard && !open) {
    if (!showWhenIdle || !(allowed.standard || allowed.full)) return null;
    return (
      <IconButton
        label={t("hosting.entry.menuStart")}
        disabled={!connected}
        onClick={openHostingFlow}
      >
        <Moon strokeWidth={1.5} />
      </IconButton>
    );
  }

  const shown: HostingMode = !full ? "standard" : !standard ? "full" : view;
  const progress = full ? resolveAutopilotProgress(full) : undefined;
  const awaitingUser = full?.enabled ? progress!.awaitingUser : 0;
  const onlyWaiting = awaitingUser > 0 && progress!.running === 0 && !full!.dispatching;

  const standardLabel =
    alert === "stalled"
      ? t("unattended.quick.alertStalled")
      : blockerCount > 0
        ? t("hosting.entry.chipWaiting", { count: blockerCount })
        : t("hosting.entry.chipStandard");
  const chipAriaLabel = !full
    ? alert === "stalled"
      ? t("unattended.quick.tooltipStalled")
      : t("hosting.entry.chipAria")
    : driverUnavailable
      ? t("autopilot.driverUnavailable.title")
      : awaitingUser > 0
        ? t("autopilot.chip.waitingAria", { count: awaitingUser })
        : full.enabled && !full.draining && full.queueHold
          ? t("autopilot.chip.queueHoldTooltip", {
              queued: full.queueHold.queued,
              resumeAt: full.queueHold.resumeAt,
            })
          : t("autopilot.chip.aria");

  const jump = (sessionId: string) => {
    if (!full || !projectPath) return;
    const raisedByChild = full.items.some(
      (item) => item.userWait?.sessionId === sessionId && item.sessionId !== sessionId,
    );
    if (raisedByChild) {
      // Child sessions may not be loaded yet; this fetches them and keeps the current project.
      void navigateToTarget({ kind: "session", sessionId, cwd: projectPath });
    } else {
      jumpToUnattendedSession(sessionId);
    }
    setOpen(false);
  };

  const chip = (
    <button
      type="button"
      disabled={!connected}
      aria-label={chipAriaLabel}
      data-testid="topbar-hosting-control"
      className={cn(
        "inline-flex h-7 min-w-0 max-w-[min(260px,45vw)] shrink cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium tabular-nums transition-all duration-[160ms] ease-[var(--ease)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:cursor-not-allowed disabled:opacity-45",
        full?.enabled
          ? "mira-ap-chip"
          : alert
            ? "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]"
            : standardOn
              ? "bg-[color-mix(in_srgb,var(--brand)_10%,transparent)] text-[var(--brand)]"
              : "bg-[var(--surface)] text-[var(--fg-muted)] hover:bg-[var(--hover)]",
      )}
    >
      {onlyWaiting || driverUnavailable ? (
        <StatusDot tone="waiting" />
      ) : full?.enabled ? (
        <AutopilotWheelIcon active className="size-3.5" />
      ) : full ? (
        <Bot className="size-3.5 shrink-0" strokeWidth={1.5} />
      ) : (
        <Moon className="size-3.5 shrink-0" strokeWidth={1.5} />
      )}
      <span className="truncate">{full ? fullChipLabel(full, t) : standardLabel}</span>
      {full && (alert === "stalled" || blockerCount > 0) && <StatusDot tone="waiting" />}
    </button>
  );

  const panel = (
    <div
      data-testid="hosting-panel"
      // Fixed height: switching tabs or live updates must not resize the surface.
      className={cn(
        "flex flex-col select-none",
        compact
          ? "h-full"
          : full
            ? "h-[min(640px,var(--radix-popover-content-available-height,80vh))]"
            : "h-[min(70vh,480px)]",
      )}
    >
      {full && standard && (
        <div className="border-b border-[var(--border)] px-3.5 py-2">
          <SegmentedControl<HostingMode>
            size="sm"
            fullWidth
            ariaLabel={t("hosting.entry.title")}
            value={shown}
            onValueChange={setView}
            options={[
              { value: "full", label: t("hosting.entry.full") },
              { value: "standard", label: t("hosting.entry.standard") },
            ]}
          />
        </div>
      )}
      {shown === "full" && full && projectPath ? (
        <>
          <AutopilotPanelHeader
            status={full}
            projectPath={projectPath}
            busy={busy}
            onStopped={() => setOpen(false)}
            onChangeDriver={() => {
              setOpen(false);
              setSwitchCwd(projectPath);
            }}
          />
          {full.enabled && full.awaitingBatchApproval && (
            <AutopilotBatchApproval
              approval={full.awaitingBatchApproval}
              projectPath={projectPath}
              busy={busy}
            />
          )}
          <AutopilotPanelTabs
            key={`${key}:${full.mode}`}
            status={full}
            projectPath={projectPath}
            busy={busy}
            onJump={jump}
          />
        </>
      ) : (
        <StandardHostingPanel onClose={() => setOpen(false)} />
      )}
    </div>
  );

  const switchDialog = projectPath && (
    <AutopilotSwitchDriverDialog
      open={switchCwd !== null}
      cwd={switchCwd ?? projectPath}
      onClose={() => setSwitchCwd(null)}
    />
  );

  if (compact) {
    return (
      <>
        <AdaptivePanelTrigger open={open} onOpenChange={setOpen}>
          {chip}
        </AdaptivePanelTrigger>
        <AdaptivePanel open={open} onOpenChange={setOpen} ariaLabel={t("hosting.entry.title")}>
          {panel}
        </AdaptivePanel>
        {switchDialog}
      </>
    );
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{chip}</PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="end"
          sideOffset={8}
          aria-label={t("hosting.entry.title")}
          // Land on the panel, not on its first control (stop).
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          className="w-[min(480px,calc(100vw-24px))] p-0"
        >
          {panel}
        </PopoverContent>
      </Popover>
      {switchDialog}
    </>
  );
}
