import { Clock } from "lucide-react";
import { memo, type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { cn } from "../../lib/cn.ts";
import {
  countAgentPhases,
  formatAgentCounts,
  formatQueueReason,
  isCapacityReason,
} from "../../lib/agent-queue.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import {
  type AgentQueueHolder,
  type AgentQueueInfo,
  useAgentHubStore,
} from "../../store/agent-hub-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { AdaptivePanel } from "../ui/adaptive-panel.tsx";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { formatDurationShort } from "./agent-hub-format.ts";

/** Summary of running / awaiting approval / queued teammates across all sessions. */
export function useAgentSummary(): string {
  const { t } = useTranslation();
  const counts = useAgentHubStore(useShallow((s) => countAgentPhases(s.agents)));
  return formatAgentCounts(t, counts);
}

/** Ticks on its own so a passing second never re-renders the surrounding list. */
export function QueueWaited({ queuedAt }: { readonly queuedAt: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [queuedAt]);
  return (
    <span className="tabular-nums">
      {t("agentQueue.waited", { duration: formatDurationShort(now - queuedAt) })}
    </span>
  );
}

/** Jumps to a teammate's own session, falling back to the session that dispatched it. */
export function openQueueHolder(holder: AgentQueueHolder): void {
  const hub = useAgentHubStore.getState();
  const target = hub.agentById[holder.agentId]?.childSessionId ?? holder.parentSessionId;
  hub.closeHub();
  void useSessionStore.getState().selectSession(target);
}

const HolderList = memo(function HolderList({
  holders,
  onNavigate,
}: {
  readonly holders: readonly AgentQueueHolder[];
  readonly onNavigate?: (() => void) | undefined;
}) {
  const { t, i18n } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  return (
    <ul
      data-testid="agent-queue-holders"
      className="max-h-48 overflow-y-auto overscroll-contain"
    >
      {holders.map((holder) => (
        <li key={holder.agentId}>
          <button
            type="button"
            data-holder-id={holder.agentId}
            onClick={() => {
              onNavigate?.();
              openQueueHolder(holder);
            }}
            className="touch-target flex h-10 w-full cursor-pointer flex-col justify-center rounded-[6px] px-1.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)]"
          >
            <span className="flex w-full min-w-0 items-center gap-1.5">
              <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                {holder.name}
              </span>
              <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                {getLocalizedRoleLabel(holder.role, t, roleLabels, i18n.language)}
              </span>
            </span>
            <span className="w-full truncate text-[11px] text-[var(--fg-subtle)]">
              {[holder.sessionTitle || t("agentQueue.untitledSession"), holder.projectName]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
});

function TuningHint({
  showAt,
  configKey,
  onNavigate,
}: {
  readonly showAt: number;
  readonly configKey: string;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const [due, setDue] = useState(() => Date.now() >= showAt);
  useEffect(() => {
    const remaining = showAt - Date.now();
    setDue(remaining <= 0);
    if (remaining <= 0) return;
    const id = window.setTimeout(() => setDue(true), remaining);
    return () => window.clearTimeout(id);
  }, [showAt]);
  if (!due) return null;
  return (
    <div
      data-testid="agent-queue-hint"
      className="ui-fade-in space-y-1.5 border-t border-[var(--border)] pt-2"
    >
      <p className="text-[12px] leading-[17px] text-[var(--fg-muted)]">
        {t("agentQueue.hint", {
          setting: t("settings.layered.team.fields.maxConcurrent.label"),
        })}
      </p>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          onNavigate?.();
          useAgentHubStore.getState().closeHub();
          useSettingsStore.getState().openSettingsItem(configKey);
        }}
      >
        {t("agentQueue.openSetting")}
      </Button>
    </div>
  );
}

/** The one queue details view; every surface renders this component. */
export function AgentQueueDetails({
  queue,
  onNavigate,
  className,
}: {
  readonly queue: AgentQueueInfo;
  readonly onNavigate?: (() => void) | undefined;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  const capacity = isCapacityReason(queue.reason);
  return (
    <div data-testid="agent-queue-details" className={cn("space-y-2 text-[12px]", className)}>
      <div>
        <p className="font-medium text-[var(--fg)]">{formatQueueReason(t, queue)}</p>
        <p className="mt-0.5 flex flex-wrap gap-x-2.5 text-[11.5px] text-[var(--fg-subtle)]">
          <QueueWaited queuedAt={queue.queuedAt} />
          {capacity && (
            <span data-testid="agent-queue-usage" className="tabular-nums">
              {typeof queue.limit === "number"
                ? t("agentQueue.usage", { inUse: queue.inUse, limit: queue.limit })
                : t("agentQueue.counts.running", { count: queue.inUse })}
            </span>
          )}
          {queue.ahead !== undefined && (
            <span data-testid="agent-queue-ahead" className="tabular-nums">
              {queue.ahead === 0
                ? t("agentQueue.next")
                : t("agentQueue.ahead", { count: queue.ahead })}
            </span>
          )}
          <span className="tabular-nums">
            {t("agentQueue.totalQueued", { count: queue.totalQueued })}
          </span>
        </p>
      </div>
      {capacity && queue.holders.length > 0 && (
        <div>
          <p className="mb-0.5 text-[11.5px] text-[var(--fg-subtle)]">
            {t("agentQueue.holders", { count: queue.holders.length })}
          </p>
          <div className="-mx-1.5">
            <HolderList holders={queue.holders} onNavigate={onNavigate} />
          </div>
        </div>
      )}
      {capacity && queue.tuning && (
        <TuningHint
          showAt={queue.tuning.showAt}
          configKey={queue.tuning.configKey}
          onNavigate={onNavigate}
        />
      )}
    </div>
  );
}

/** Tap target that opens queue details: popover, or bottom sheet on compact. */
export function DetailsTrigger({
  name,
  testId,
  onNavigate,
  children,
}: {
  readonly name: string;
  readonly testId: string;
  /** Closes the surface hosting the trigger when the user jumps elsewhere. */
  readonly onNavigate?: (() => void) | undefined;
  readonly children: (navigated: () => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const compact = useLayoutMode() === "compact";
  const [open, setOpen] = useState(false);
  const navigated = () => {
    setOpen(false);
    onNavigate?.();
  };
  const button = (
    <button
      type="button"
      data-testid={testId}
      aria-label={t("agentQueue.detailsFor", { name })}
      onClick={compact ? () => setOpen(true) : undefined}
      className="touch-target inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
    >
      <Clock className="size-3 shrink-0" strokeWidth={1.5} />
      <span>{t("agentQueue.why")}</span>
    </button>
  );
  if (compact) {
    return (
      <>
        {button}
        <AdaptivePanel
          open={open}
          onOpenChange={setOpen}
          ariaLabel={t("agentQueue.detailsFor", { name })}
          title={name}
          detent="medium"
        >
          <div className="overflow-y-auto px-4 pt-3 pb-6">
            {children(navigated)}
          </div>
        </AdaptivePanel>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent align="end" className="w-[320px] p-3">
        {children(navigated)}
      </PopoverContent>
    </Popover>
  );
}

export function AgentQueueTrigger({
  queue,
  name,
  onNavigate,
}: {
  readonly queue: AgentQueueInfo;
  readonly name: string;
  readonly onNavigate?: (() => void) | undefined;
}) {
  return (
    <DetailsTrigger name={name} testId="agent-queue-trigger" onNavigate={onNavigate}>
      {(navigated) => <AgentQueueDetails queue={queue} onNavigate={navigated} />}
    </DetailsTrigger>
  );
}
