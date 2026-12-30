import { copyText } from "../../lib/clipboard.ts";
import { Bot, ChevronDown, Copy, Minus, MoreHorizontal, Plus, SlidersHorizontal } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed, useCommandAvailable } from "../../lib/use-command-allowed.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import {
  AUTOPILOT_BATCH_SIZE_WARN_ABOVE,
  AUTOPILOT_MAX_TARGET,
  autopilotUserWait,
  resolveAutopilotProgress,
  type AutopilotStatusView,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import {
  appendAwaitingUser,
  buildExternalNextCommand,
  formatAutopilotDriverLabel,
  formatAutopilotProgress,
} from "./autopilot-helpers.ts";
import { useHostingEntryStore } from "../hosting/entry/hosting-entry-store.ts";
import { HostingDeliveryCounts } from "../hosting/panel/HostingDeliveryCounts.tsx";
import {
  AutopilotBatchSizeInput,
  AutopilotBatchSizeWarning,
  parseBatchSize,
} from "./AutopilotBatchSize.tsx";
import { AutopilotDriverStatus } from "./AutopilotDriverStatus.tsx";
import {
  AutopilotDriverUnavailableNotice,
  useAutopilotDriverUnavailable,
} from "./AutopilotDriverField.tsx";
import { AutopilotStopControl } from "./AutopilotStopControl.tsx";
import { AutopilotWheelIcon } from "./AutopilotWheelIcon.tsx";
import { formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";

function AutopilotProgressBar({
  status,
  action,
}: {
  readonly status: AutopilotStatusView;
  /** Control at the end of the summary line. */
  readonly action?: ReactNode;
}) {
  const { t } = useTranslation();
  const progress = resolveAutopilotProgress(status);
  const pool = status.mode === "rolling" || progress.target !== undefined;
  const count = (state: string) => status.items.filter((item) => item.state === state).length;
  // Pool totals exclude failures (they are replaced); a plain batch counts every item.
  const failed = pool ? 0 : count("failed");
  const waiting = pool
    ? progress.awaitingUser
    : status.items.filter((item) => autopilotUserWait(item)).length;
  const running = pool ? progress.running : count("running") - waiting;
  const total = pool ? progress.total : status.items.length;
  const done = pool ? progress.done : total - failed - running - waiting - count("skipped");
  if (total === 0 || (!status.enabled && progress.target === undefined)) {
    return (
      <div className="mt-1.5 flex items-center gap-3">
        <HostingDeliveryCounts status={status} />
        {action}
      </div>
    );
  }

  const segments = [
    { key: "done", value: done, className: "bg-[var(--success)]" },
    { key: "failed", value: failed, className: "bg-[var(--danger)]" },
    { key: "running", value: running, className: "bg-[var(--info)]" },
    { key: "waiting", value: waiting, className: "bg-[var(--warning)]" },
    {
      key: "rest",
      value: Math.max(0, total - done - failed - running - waiting),
      className: "bg-[var(--selected)]",
    },
  ].filter((segment) => segment.value > 0);
  const summary = status.draining
    ? t("autopilot.progress.draining", { left: status.draining.remaining })
    : pool
      ? formatAutopilotProgress(progress, t)
      : `${t("autopilot.panel.current", { batch: status.batch })} · ${total - running - waiting}/${total}`;
  const text = appendAwaitingUser(summary, status.enabled ? waiting : 0, t);

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        <span
          data-testid="autopilot-progress"
          className="min-w-0 text-[12px] font-medium leading-4 tabular-nums text-[var(--fg)]"
        >
          {text}
        </span>
        {/* Otherwise the summary already gives the same number. */}
        {(status.draining || !!progress.takenOver) && <HostingDeliveryCounts status={status} />}
        {action}
      </div>
      <div aria-hidden className="mt-1 flex h-1 gap-0.5 overflow-hidden rounded-full">
        {segments.map((segment) => (
          <span
            key={segment.key}
            className={cn(
              "min-w-1 basis-0 rounded-full transition-[flex-grow] duration-[240ms] ease-[var(--ease)]",
              segment.className,
            )}
            style={{ flexGrow: segment.value }}
          />
        ))}
      </div>
    </div>
  );
}

function AutopilotTargetControl({
  status,
  projectPath,
  busy,
}: {
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy: boolean;
}) {
  const { t } = useTranslation();
  const setTarget = useAutopilotStore((s) => s.setTarget);
  const progress = resolveAutopilotProgress(status);
  const { target } = progress;
  // Started work is never cancelled by lowering the target.
  const minTarget = Math.max(1, progress.done + progress.running + progress.awaitingUser);

  const change = async (next: number | null) => {
    if (busy) return;
    try {
      await setTarget(projectPath, next);
    } catch (err) {
      toast.error(`${t("autopilot.panel.targetFailed")}: ${formatUserError(err, t)}`);
    }
  };

  return (
    <div
      data-testid="autopilot-target-bar"
      className="flex items-center justify-between gap-3"
    >
      <span className="min-w-0 truncate text-[12px] text-[var(--fg)]">
        {t("autopilot.start.target")}
      </span>
      <div className="flex shrink-0 items-center gap-3">
        {/* Always laid out so switching modes never moves the segmented control. */}
        <div className={cn("flex items-center", target === undefined && "invisible")}>
          <IconButton
            label={t("autopilot.panel.targetDecrease")}
            size="icon-sm"
            className="touch-target"
            disabled={busy || target === undefined || target <= minTarget}
            onClick={() => target !== undefined && void change(target - 1)}
          >
            <Minus strokeWidth={1.5} />
          </IconButton>
          <span className="w-8 text-center text-[12.5px] font-medium tabular-nums text-[var(--fg)]">
            {target}
          </span>
          <IconButton
            label={t("autopilot.panel.targetIncrease")}
            size="icon-sm"
            className="touch-target"
            disabled={busy || target === undefined || target >= AUTOPILOT_MAX_TARGET}
            onClick={() => target !== undefined && void change(target + 1)}
          >
            <Plus strokeWidth={1.5} />
          </IconButton>
        </div>
        <SegmentedControl
          size="sm"
          ariaLabel={t("autopilot.start.target")}
          className="[@media(pointer:coarse)]:[&_button]:h-10"
          value={target === undefined ? "all" : "count"}
          options={[
            { value: "all", label: t("autopilot.start.targetAll") },
            { value: "count", label: t("autopilot.start.targetCount") },
          ]}
          onValueChange={(next) => {
            if (next === "all" && target !== undefined) void change(null);
            if (next === "count" && target === undefined) {
              const dispatchFloor = status.dispatching
                ? progress.done + status.batchSize
                : status.batchSize;
              const defaultCountTarget = Math.min(
                AUTOPILOT_MAX_TARGET,
                Math.max(minTarget, progress.total, dispatchFloor),
              );
              void change(defaultCountTarget);
            }
          }}
        />
      </div>
    </div>
  );
}

function AutopilotBatchSizeControl({
  status,
  projectPath,
  busy,
}: {
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy: boolean;
}) {
  const { t } = useTranslation();
  const setBatchSize = useAutopilotStore((s) => s.setBatchSize);
  /** Text being edited; `null` shows the live value. */
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState<number | null>(null);

  const apply = async (next: number) => {
    setPending(null);
    try {
      await setBatchSize(projectPath, next);
    } catch (err) {
      toast.error(`${t("autopilot.panel.batchSizeFailed")}: ${formatUserError(err, t)}`);
    } finally {
      setDraft(null);
    }
  };

  const request = (next: number | undefined) => {
    if (busy || pending !== null) return;
    if (next === undefined || next === status.batchSize) {
      setDraft(null);
      return;
    }
    setDraft(String(next));
    if (next > AUTOPILOT_BATCH_SIZE_WARN_ABOVE && next > status.batchSize) setPending(next);
    else void apply(next);
  };

  return (
    <div
      data-testid="autopilot-batch-size-bar"
      className="flex items-center justify-between gap-3"
    >
      <span className="min-w-0">
        <span className="block truncate text-[12px] text-[var(--fg)]">
          {t("autopilot.start.batchSize")}
        </span>
        <span className="block truncate text-[11px] leading-4 text-[var(--fg-muted)]">
          {t(
            status.mode === "rolling"
              ? "autopilot.panel.batchSizeRollingHint"
              : "autopilot.panel.batchSizeBatchHint",
          )}
        </span>
      </span>
      <AutopilotBatchSizeInput
        text={draft ?? String(status.batchSize)}
        disabled={busy}
        onTextChange={setDraft}
        onStep={request}
        onCommit={() => {
          if (draft !== null) request(parseBatchSize(draft));
        }}
      />
      <AutopilotBatchSizeWarning
        size={pending}
        onConfirm={() => pending !== null && void apply(pending)}
        onCancel={() => {
          setPending(null);
          setDraft(null);
        }}
      />
    </div>
  );
}

/** Shown while autopilot holds off starting new issues because the teammate queue is long. */
function AutopilotQueueHoldNotice({ status }: { readonly status: AutopilotStatusView }) {
  const { t } = useTranslation();
  const hold = status.queueHold;
  if (!status.enabled || status.draining || !hold) return null;
  const occupancy = hold.limit !== null ? `${hold.inUse}/${hold.limit}` : String(hold.inUse);
  const detail = t("autopilot.panel.queueHoldDetail", {
    queued: hold.queued,
    inUse: hold.inUse,
    occupancy,
    resumeAt: hold.resumeAt,
  });

  return (
    <div
      data-testid="autopilot-queue-hold-notice"
      role="status"
      className="ui-fade-up mt-2.5 flex items-start gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--warning)_24%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_6%,transparent)] px-2.5 py-2"
    >
      <span className="flex h-[18px] shrink-0 items-center">
        <StatusDot tone="waiting" size="sm" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-medium leading-[18px] text-[var(--fg)]">
          {t("autopilot.panel.queueHoldTitle")}
        </div>
        <div className="mt-0.5 text-[11px] leading-4 tabular-nums text-[var(--fg-muted)]">
          {detail}
        </div>
      </div>
    </div>
  );
}

/** Off: finish current work, then stop. On again before that: keep picking up issues. */
function AutopilotIntakeRow({
  status,
  projectPath,
  busy,
}: {
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy: boolean;
}) {
  const { t } = useTranslation();
  const stop = useAutopilotStore((s) => s.stop);
  const resume = useAutopilotStore((s) => s.resume);
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const accepting = status.draining === undefined;

  const change = async (next: boolean) => {
    try {
      await (next ? resume(projectPath) : stop(projectPath, { afterCurrent: true }));
    } catch (err) {
      const title = t(next ? "autopilot.panel.resumeFailed" : "autopilot.panel.pauseFailed");
      toast.error(`${title}: ${formatUserError(err, t)}`);
    }
  };

  return (
    <label
      data-testid="autopilot-intake-bar"
      className="flex cursor-pointer items-center justify-between gap-3 [@media(pointer:coarse)]:min-h-11"
    >
      <span className="min-w-0">
        <span className="block truncate text-[12px] text-[var(--fg)]">
          {t("autopilot.panel.intake")}
        </span>
        <span className="block truncate text-[11px] leading-4 text-[var(--fg-muted)]">
          {t(accepting ? "autopilot.panel.intakeOnHint" : "autopilot.panel.intakeOffHint")}
        </span>
      </span>
      <Switch
        aria-label={t("autopilot.panel.intake")}
        checked={accepting}
        disabled={busy || !connected}
        onCheckedChange={(next) => void change(next)}
      />
    </label>
  );
}

/** Shown while the run only works on the issues it was started with. */
function AutopilotScopeRow({
  status,
  projectPath,
  busy,
}: {
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy: boolean;
}) {
  const { t } = useTranslation();
  const clearScope = useAutopilotStore((s) => s.clearScope);
  const connected = useSessionStore((s) => s.connectionState === "connected");
  // Nothing new is started while finishing up, so widening would have no visible effect.
  if (!status.issueScope || status.draining) return null;
  const { outsideReady } = status.issueScope;

  const widen = async () => {
    try {
      await clearScope(projectPath);
    } catch (err) {
      toast.error(`${t("autopilot.panel.scopeFailed")}: ${formatUserError(err, t)}`);
    }
  };

  return (
    <div
      data-testid="autopilot-scope-bar"
      className="flex items-center justify-between gap-3"
    >
      <span className="min-w-0">
        <span className="block text-[12px] text-[var(--fg)]">
          {t("autopilot.panel.scopeLimited")}
        </span>
        <span className="block text-[11px] leading-4 tabular-nums text-[var(--fg-muted)]">
          {outsideReady === undefined
            ? t("autopilot.panel.scopeOutsideUnknown")
            : outsideReady === 0
              ? t("autopilot.panel.scopeOutsideNone")
              : t("autopilot.panel.scopeOutsideReady", { count: outsideReady })}
        </span>
      </span>
      <Button
        size="sm"
        variant="secondary"
        className="touch-target shrink-0"
        disabled={busy || !connected}
        onClick={() => void widen()}
      >
        {t("autopilot.panel.scopeWiden")}
      </Button>
    </div>
  );
}

/** Starts a stopped run again over the whole board, as it was set up or after adjusting. */
function AutopilotContinueBar({
  status,
  projectPath,
  busy,
  onAdjust,
}: {
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy: boolean;
  readonly onAdjust: () => void;
}) {
  const { t } = useTranslation();
  const start = useAutopilotStore((s) => s.start);
  const openStart = useHostingEntryStore((s) => s.open);
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const allowed = useCommandAllowed("autopilot.start");
  const canStartIssue = useCommandAvailable("issue.start");
  const driverUnavailable = useAutopilotDriverUnavailable(status.driver?.id);
  if (!allowed) return null;
  const { batchSize, mode, driver } = status;

  const resume = async () => {
    try {
      await start(projectPath, {
        batchSize,
        mode,
        async: true,
        ...(driver ? { driver: driver.id, driverLabel: driver.label } : {}),
        ...(status.confirmBatches ? { confirmBatches: true } : {}),
      });
    } catch (err) {
      toast.error(`${t("hosting.entry.startFailed")}: ${formatUserError(err, t)}`);
    }
  };

  return (
    <div
      data-testid="autopilot-continue-bar"
      className="mt-2.5 rounded-[8px] bg-[var(--surface)] px-3 py-2.5"
    >
      <p className="text-[11px] leading-4 text-[var(--fg-muted)]">
        {t(canStartIssue ? "autopilot.panel.continueHint" : "autopilot.start.unavailable", {
          size: batchSize,
        })}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="primary"
          className="touch-target"
          disabled={busy || !connected || !canStartIssue}
          onClick={() => void resume()}
        >
          {t("autopilot.panel.continueIntake")}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          className="touch-target"
          disabled={busy || !connected || !canStartIssue}
          onClick={() => {
            openStart({
              mode: "full",
              projectPath,
              initial: {
                batchSize,
                mode,
                confirmBatches: status.confirmBatches,
                driver: driverUnavailable ? undefined : driver?.id,
              },
            });
            onAdjust();
          }}
        >
          {t("autopilot.panel.continueAdjust")}
        </Button>
      </div>
    </div>
  );
}

/** Current run settings in one line; opens {@link AutopilotRunSettings}. */
function AutopilotRunSettingsToggle({
  status,
  open,
  controls,
  onToggle,
}: {
  readonly status: AutopilotStatusView;
  readonly open: boolean;
  readonly controls: string;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation();
  const { target } = resolveAutopilotProgress(status);
  const label = t("autopilot.panel.settings");
  // Concurrency, goal and scope have no effect while finishing up.
  const summary = status.draining
    ? undefined
    : target !== undefined
      ? t("autopilot.panel.settingsSummaryTarget", { size: status.batchSize, target })
      : t(
          status.issueScope
            ? "autopilot.panel.settingsSummaryScoped"
            : "autopilot.panel.settingsSummaryAll",
          { size: status.batchSize },
        );

  return (
    <button
      type="button"
      data-testid="autopilot-run-settings"
      aria-label={summary ? `${label} · ${summary}` : label}
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className="touch-target -mr-1.5 ml-auto inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11px] tabular-nums text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
    >
      <SlidersHorizontal aria-hidden strokeWidth={1.5} className="size-3.5 shrink-0" />
      <span className="truncate">{summary ?? label}</span>
      <ChevronDown
        aria-hidden
        strokeWidth={1.5}
        className={cn(
          "size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)]",
          open && "rotate-180",
        )}
      />
    </button>
  );
}

/** Rarely changed settings, folded so the issue list keeps the space. */
function AutopilotRunSettings({
  id,
  open,
  status,
  projectPath,
  busy,
}: {
  readonly id: string;
  readonly open: boolean;
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy: boolean;
}) {
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const { mounted } = useDisclosurePresence(open);

  return (
    <div id={id} className="ui-disclosure" data-open={open ? "true" : "false"}>
      <div className="ui-disclosure-inner" inert={!open || undefined}>
        {mounted && (
          <div className="mt-2 space-y-2.5 rounded-[8px] bg-[var(--surface)] px-3 py-2.5">
            <AutopilotIntakeRow status={status} projectPath={projectPath} busy={busy} />
            <AutopilotScopeRow status={status} projectPath={projectPath} busy={busy} />
            {!status.draining && (
              <>
                <AutopilotBatchSizeControl
                  status={status}
                  projectPath={projectPath}
                  busy={busy || !connected}
                />
                <AutopilotTargetControl status={status} projectPath={projectPath} busy={busy} />
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function AutopilotPanelHeader({
  status,
  projectPath,
  busy,
  onStopped,
  onChangeDriver,
}: {
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy: boolean;
  readonly onStopped: () => void;
  readonly onChangeDriver: () => void;
}) {
  const { t, i18n } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsId = useId();
  const driverActivityAt =
    status.driver?.id === "external" ? status.driverLastActivityAt : undefined;
  const driverUnavailable = useAutopilotDriverUnavailable(
    status.enabled ? status.driver?.id : undefined,
  );

  const handleCopyCommand = async () => {
    try {
      await copyText(
        buildExternalNextCommand(status.cwd, status.cursor ?? 0),
      );
      toast.success(t("autopilot.panel.externalCommandCopied"));
    } catch (err) {
      toast.error(`${t("autopilot.panel.copyFailed")}: ${formatUserError(err, t)}`);
    }
  };

  const mode = t(
    status.mode === "rolling" ? "autopilot.panel.modeRolling" : "autopilot.panel.modeBatch",
  );
  const modeLine = t("autopilot.panel.modeLine", { mode, size: status.batchSize });
  const stopped =
    status.stoppedReason && !status.enabled
      ? t(`autopilot.stopped.${status.stoppedReason}`)
      : undefined;
  const driverLabel =
    !stopped && status.driver ? formatAutopilotDriverLabel(status.driver, t) : undefined;

  return (
    <div className="shrink-0 px-4 pt-3 pb-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--fg)]">
            {status.enabled ? (
              <AutopilotWheelIcon active className="size-4" />
            ) : (
              <Bot className="size-4 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
            )}
            <span className="truncate">{t("autopilot.panel.title")}</span>
          </div>
          {/* No clipping on the row itself, so the touch area of the driver entry stays whole. */}
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-4 text-[var(--fg-muted)]">
            {driverLabel && status.enabled ? (
              <>
                <button
                  type="button"
                  data-testid="autopilot-change-driver"
                  aria-label={t("autopilot.panel.changeDriver", { driver: driverLabel })}
                  disabled={busy || !connected}
                  onClick={onChangeDriver}
                  className="touch-target inline-flex min-w-0 cursor-pointer items-center gap-0.5 rounded-[4px] font-medium text-[var(--fg)] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span className="truncate">{driverLabel}</span>
                  <ChevronDown aria-hidden className="size-3 shrink-0" strokeWidth={1.5} />
                </button>
                <span className="shrink-0">· {mode}</span>
                {driverActivityAt !== undefined && (
                  <span data-testid="autopilot-driver-activity" className="min-w-0 flex-1 basis-0 truncate">
                    ·{" "}
                    {t("autopilot.driverStatus.lastActivity", {
                      time: formatRelativeTimestamp(driverActivityAt, i18n.language),
                    })}
                  </span>
                )}
              </>
            ) : (
              <span className="truncate">
                {stopped ?? (driverLabel ? `${driverLabel} · ${modeLine}` : modeLine)}
              </span>
            )}
          </div>
        </div>
        {status.enabled && (
          <div className="flex shrink-0 items-center gap-2">
            {status.driver?.id === "external" && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton label={t("autopilot.panel.more")} className="touch-target">
                    <MoreHorizontal strokeWidth={1.5} />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    className="[@media(pointer:coarse)]:h-11"
                    onSelect={() => void handleCopyCommand()}
                  >
                    <Copy strokeWidth={1.5} />
                    {t("autopilot.panel.copyExternalCommand")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <AutopilotStopControl
              status={status}
              variant="secondary"
              className="touch-target"
              onStopped={onStopped}
            />
          </div>
        )}
      </div>
      <AutopilotProgressBar
        status={status}
        action={
          status.enabled && (
            <AutopilotRunSettingsToggle
              status={status}
              open={settingsOpen}
              controls={settingsId}
              onToggle={() => setSettingsOpen((value) => !value)}
            />
          )
        }
      />
      {status.enabled && (
        <AutopilotRunSettings
          id={settingsId}
          open={settingsOpen}
          status={status}
          projectPath={projectPath}
          busy={busy}
        />
      )}
      {stopped && (
        <AutopilotContinueBar
          status={status}
          projectPath={projectPath}
          busy={busy}
          onAdjust={onStopped}
        />
      )}
      {driverUnavailable && <AutopilotDriverUnavailableNotice className="mt-2.5" />}
      {status.enabled && <AutopilotDriverStatus status={status} />}
      <AutopilotQueueHoldNotice status={status} />
    </div>
  );
}
