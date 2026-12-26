import {
  Check,
  ChevronRight,
  CircleHelp,
  FileText,
  RefreshCw,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import {
  continueSessionDelivery,
  getSessionDelivery,
} from "../lib/delivery-actions.ts";
import { deliveryFacts, type DeliveryFactStatus } from "../lib/delivery.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import { getLocalizedRoleLabel } from "../lib/role-display.ts";
import { sessionStatusBadge } from "../lib/session-status.ts";
import { selectScopeAgents } from "../store/agent-hub-scope.ts";
import {
  type AgentRecordView,
  useAgentAttentionMap,
  useAgentHubStore,
} from "../store/agent-hub-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { AgentQueueTrigger } from "./agent-hub/AgentQueueDetails.tsx";
import { HeavyWaitTrigger } from "./agent-hub/HeavyWaitDetails.tsx";
import { formatHeavyWait } from "../lib/heavy-wait.ts";
import {
  countAgentPhases,
  displayAgentStatus,
  formatAgentCounts,
} from "../lib/agent-queue.ts";
import { useStatusStore } from "../store/status-store.ts";
import { toast } from "../store/toast-store.ts";
import { formatAgentStatus, resolveAgentTone } from "./agent-hub/agent-hub-format.ts";
import { useBackgroundJobs } from "./status-line/background-jobs.ts";
import { BackgroundJobsList } from "./status-line/BackgroundJobsList.tsx";
import { AdaptivePanel } from "./ui/adaptive-panel.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

const TONE_CAPSULE: Record<string, string> = {
  running: "text-[var(--info)] bg-[color-mix(in_srgb,var(--info)_9%,transparent)]",
  waiting:
    "text-[var(--warning)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)]",
  done: "text-[var(--success)] bg-[color-mix(in_srgb,var(--success)_9%,transparent)]",
  idle: "text-[var(--fg-muted)] bg-[var(--control-bg)]",
};

const EMPTY_AGENTS: readonly AgentRecordView[] = [];

function RunningTeammates({
  agents,
  onOpen,
  onNavigate,
}: {
  readonly agents: readonly AgentRecordView[];
  readonly onOpen: (childSessionId: string) => void;
  readonly onNavigate: () => void;
}) {
  const { t, i18n } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const activity = useAgentHubStore((s) => s.activityByAgentId);
  const attentionById = useAgentAttentionMap();
  return (
    <ul>
      {agents.map((agent) => {
        const current = activity[agent.id]?.text ?? agent.lastActivity;
        const attention = attentionById.get(agent.id);
        const childSessionId = agent.childSessionId;
        return (
          <li key={agent.id} className="flex items-start gap-1">
            <button
              type="button"
              disabled={!childSessionId}
              onClick={() => childSessionId && onOpen(childSessionId)}
              className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 rounded-[6px] px-1.5 py-1.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] disabled:cursor-default"
            >
              <StatusDot
                tone={resolveAgentTone(agent, null, attention)}
                size="sm"
                className="mt-0.5"
              />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                    {agent.name}
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                    {getLocalizedRoleLabel(agent.role, t, roleLabels, i18n.language)} ·{" "}
                    {formatAgentStatus(t, displayAgentStatus(agent), { attention })}
                  </span>
                </span>
                {(agent.heavyWait || current) && (
                  <span className="block truncate text-[11px] text-[var(--fg-subtle)]">
                    {agent.heavyWait ? formatHeavyWait(t, agent.heavyWait) : current}
                  </span>
                )}
              </span>
            </button>
            {agent.queue && (
              <AgentQueueTrigger queue={agent.queue} name={agent.name} onNavigate={onNavigate} />
            )}
            {agent.heavyWait && (
              <HeavyWaitTrigger wait={agent.heavyWait} name={agent.name} onNavigate={onNavigate} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function FactIcon({ status }: { readonly status: DeliveryFactStatus }) {
  const cls = "mt-[1px] size-3.5 shrink-0";
  if (status === "met") {
    return <Check className={cn(cls, "text-[var(--success)]")} aria-hidden />;
  }
  if (status === "unmet") {
    return <X className={cn(cls, "text-[var(--warning)]")} aria-hidden />;
  }
  return <CircleHelp className={cn(cls, "text-[var(--fg-subtle)]")} aria-hidden />;
}

function FileList({ files }: { readonly files: readonly string[] }) {
  return (
    <ul className="mt-1 space-y-0.5">
      {files.map((f) => (
        <li
          key={f}
          className="flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--fg-muted)]"
        >
          <FileText className="size-3 shrink-0 text-[var(--fg-subtle)]" aria-hidden />
          <span className="min-w-0 break-all font-mono text-[11.5px]">
            {f}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Unified session status: one capsule in the session header that merges
 * the reported outcome with delivery facts for the files this session wrote.
 * Popover on wide/medium layouts, bottom sheet on compact.
 */
export function SessionStatusControl({ sessionId }: { readonly sessionId: string }) {
  const { t } = useTranslation();
  const layout = useLayoutMode();
  const session = useSessionStore(
    (s) => s.sessionsById[sessionId] ?? s.sessions.find((x) => x.id === sessionId),
  );
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [foreignOpen, setForeignOpen] = useState(false);

  // Running content: fetched only while the panel is open, independent of the capsule label.
  const jobsStatusText = useStatusStore(
    (s) => s.snapshotsBySession[sessionId]?.items.find((it) => it.id === "bash.jobs")?.text,
  );
  const { jobs, maxBackgroundJobMs, loaded, hasRunning, now, killingId, stop } = useBackgroundJobs(
    sessionId,
    open,
    jobsStatusText,
  );
  const agents = useAgentHubStore((s) => (open ? s.agents : EMPTY_AGENTS));
  const teammates = useMemo(
    () =>
      selectScopeAgents(agents, sessionId).filter(
        (a) => a.status === "running" || a.status === "queued" || a.status === "waiting_approval",
      ),
    [agents, sessionId],
  );
  const showRunning = hasRunning || teammates.length > 0;
  // Until the first response, widen from the status-line hint so the panel doesn't resize.
  const wide = showRunning || (!loaded && /\b(jobs?|svcs?)\b/i.test(jobsStatusText ?? ""));

  const badge = session ? sessionStatusBadge(session) : null;
  if (!session || !badge) return null;
  const delivery = session.delivery;
  const outcome = session.outcome;
  const label = t(badge.labelKey);
  const wroteFiles = delivery !== undefined && delivery.state !== "none";

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const next = await getSessionDelivery(sessionId);
      useSessionStore.setState((s) => ({
        sessions: s.sessions.map((x) =>
          x.id === sessionId ? { ...x, delivery: next } : x,
        ),
      }));
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setRefreshing(false);
    }
  };

  const fix = async () => {
    if (fixing) return;
    setFixing(true);
    try {
      await continueSessionDelivery(sessionId);
      setOpen(false);
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setFixing(false);
    }
  };

  const tooltip = outcome?.summary
    ? `${label} · ${outcome.summary}`
    : wroteFiles
      ? t("sessionStatus.tooltipDelivery", { state: label })
      : label;

  const capsule = (
    <button
      type="button"
      aria-label={t("sessionStatus.ariaLabel", { state: label })}
      data-testid="session-status-capsule"
      data-status-kind={badge.kind}
      onClick={layout === "compact" ? () => setOpen(true) : undefined}
      className={cn(
        "inline-flex h-6 max-w-[160px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium tracking-[-0.005em] transition-[background-color,box-shadow] duration-[120ms] ease-[var(--ease)] hover:shadow-[inset_0_0_0_1px_var(--border-strong)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
        TONE_CAPSULE[badge.tone] ?? TONE_CAPSULE.idle,
      )}
    >
      <StatusDot tone={badge.tone} variant="dot" />
      <span className="truncate">{label}</span>
    </button>
  );

  const facts = wroteFiles ? deliveryFacts(t, delivery) : [];
  const foreign = delivery?.foreignChanges;
  const summary = outcome?.summary?.trim();
  const longSummary = summary !== undefined && summary.length > 90;

  const body = (
    <div className="flex flex-col gap-3 text-[12.5px]">
      <div className="flex items-center gap-2">
        <StatusDot tone={badge.tone} variant="dot" />
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--fg)]">
          {label}
        </span>
        {wroteFiles && (
          <IconButton
            label={t("delivery.refresh")}
            small
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
          </IconButton>
        )}
      </div>

      {showRunning && (
        <div data-testid="session-status-running">
          <div className="mb-1 text-[11.5px] text-[var(--fg-subtle)]">
            {t("sessionStatus.runningNow")}
            {teammates.length > 0 &&
              ` · ${formatAgentCounts(t, countAgentPhases(teammates))}`}
          </div>
          <div className="-mx-1.5">
            {hasRunning && (
              <BackgroundJobsList
                key={sessionId}
                jobs={jobs}
                maxBackgroundJobMs={maxBackgroundJobMs}
                now={now}
                killingId={killingId}
                onStop={(id) => void stop(id)}
              />
            )}
            {teammates.length > 0 && (
              <RunningTeammates
                agents={teammates}
                onNavigate={() => setOpen(false)}
                onOpen={(childSessionId) => {
                  setOpen(false);
                  void useSessionStore.getState().selectSession(childSessionId);
                }}
              />
            )}
          </div>
        </div>
      )}

      {summary ? (
        <button
          type="button"
          disabled={!longSummary}
          onClick={() => setSummaryOpen((v) => !v)}
          className="w-full cursor-pointer rounded-[8px] bg-[var(--control-bg)] px-2.5 py-2 text-left leading-[18px] text-[var(--fg-muted)] disabled:cursor-default"
        >
          <span className={cn(!summaryOpen && "line-clamp-2")}>{summary}</span>
        </button>
      ) : (
        !wroteFiles && (
          <p className="text-[var(--fg-subtle)]">{t("sessionStatus.noSummary")}</p>
        )
      )}

      {outcome?.userTodo && outcome.userTodo.length > 0 && (
        <div>
          <div className="mb-1 text-[11.5px] text-[var(--fg-subtle)]">
            {t("sessionStatus.userTodo")}
          </div>
          <ul className="space-y-1">
            {outcome.userTodo.map((todo) => (
              <li key={todo} className="flex gap-2 text-[var(--fg-muted)]">
                <span className="mt-[7px] size-1 shrink-0 rounded-full bg-[var(--warning)]" />
                <span className="min-w-0">{todo}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {wroteFiles && (
        <div>
          <div className="mb-1.5 text-[11.5px] text-[var(--fg-subtle)]">
            {t("delivery.headerLabel")}
          </div>
          <ul className="space-y-2">
            {facts.map((f) => (
              <li key={f.id} className="flex items-start gap-2">
                <FactIcon status={f.status} />
                <div className="min-w-0 flex-1 text-[var(--fg-muted)]">
                  {f.label}
                  {f.id === "commit" &&
                    delivery.uncommittedFiles &&
                    delivery.uncommittedFiles.length > 0 && (
                      <FileList files={delivery.uncommittedFiles} />
                    )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {wroteFiles && foreign && foreign.count > 0 && (
        <div className="border-t border-[var(--border)] pt-2">
          <button
            type="button"
            aria-expanded={foreignOpen}
            onClick={() => setForeignOpen((v) => !v)}
            className="flex w-full cursor-pointer items-center gap-1.5 text-left text-[12px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg-muted)]"
          >
            <ChevronRight
              className={cn(
                "size-3 shrink-0 transition-transform duration-[120ms] ease-[var(--ease)]",
                foreignOpen && "rotate-90",
              )}
              aria-hidden
            />
            <span className="min-w-0 flex-1">
              {t("sessionStatus.foreignChanges", { count: foreign.count })}
            </span>
          </button>
          <div
            className="ui-disclosure"
            data-open={foreignOpen ? "true" : "false"}
            inert={!foreignOpen || undefined}
          >
            <div className="ui-disclosure-inner pl-[18px]">
              <FileList files={foreign.files} />
              {foreign.count > foreign.files.length && (
                <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                  {t("sessionStatus.moreFiles", {
                    count: foreign.count - foreign.files.length,
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {badge.needsWrapUp && (
        <Button
          variant="primary"
          size="sm"
          className="w-full"
          disabled={fixing}
          onClick={() => void fix()}
        >
          {t("delivery.fix")}
        </Button>
      )}
    </div>
  );

  if (layout === "compact") {
    return (
      <>
        {capsule}
        <AdaptivePanel
          open={open}
          onOpenChange={setOpen}
          ariaLabel={t("sessionStatus.title")}
          title={t("sessionStatus.title")}
          detent="medium"
        >
          <div className="overflow-y-auto px-4 pb-6 pt-3">{body}</div>
        </AdaptivePanel>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={tooltip}>
        <PopoverTrigger asChild>{capsule}</PopoverTrigger>
      </Tooltip>
      <PopoverContent
        align="end"
        data-testid="session-status-popover"
        className={cn(
          "max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-3",
          wide ? "w-[min(460px,calc(100vw-24px))]" : "w-[320px]",
        )}
      >
        {body}
      </PopoverContent>
    </Popover>
  );
}
