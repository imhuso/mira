import { formatTokenCount } from "@mira/ui-api";
import {
  ChevronRight,
  ExternalLink,
  History,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import type { AutomationRunView, AutomationView } from "../../store/automations-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  describeSkipReason,
  extractRawAutomationRunError,
  formatAutomationRunError,
  formatDurationMs,
} from "./automation-helpers.ts";

function runStatusToDot(status?: AutomationRunView["status"]): StatusTone {
  if (status === "running") return "running";
  if (status === "ok") return "ok";
  if (status === "error" || status === "timeout") return "error";
  return "idle";
}

/** Items that came from the automation's source, as opposed to its own action. */
function isSourceItemKey(key: string): boolean {
  return key !== "prompt" && key !== "command" && key !== "inbox";
}

export interface AutomationRunHistoryViewProps {
  readonly automation: AutomationView;
  readonly runs: readonly AutomationRunView[];
  readonly isRunningNow: boolean;
  readonly onRefresh: () => void;
  readonly onRunNow: () => void;
  readonly onCancelRun: (runId: string) => void;
  /** Resolves with how many deduplication entries were cleared. */
  readonly onResetSeen: (key?: string) => Promise<number>;
  readonly onJumpToSession: (sessionId: string) => void;
}

export function AutomationRunHistoryView({
  automation,
  runs,
  isRunningNow,
  onRefresh,
  onRunNow,
  onCancelRun,
  onResetSeen,
  onJumpToSession,
}: AutomationRunHistoryViewProps) {
  const { t } = useTranslation();
  const enabledChanges = automation.state.enabledChanges ?? [];
  const [expandedErrorRunIds, setExpandedErrorRunIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  /** Item key being reset, or `"*"` for all of them. */
  const [resetting, setResetting] = useState<string | null>(null);
  const recentItemCount = new Set(
    runs.flatMap((run) => run.items.map((item) => item.key).filter(isSourceItemKey)),
  ).size;

  const resetSeen = async (key?: string) => {
    if (resetting !== null) return;
    setResetting(key ?? "*");
    try {
      const removed = await onResetSeen(key);
      if (key === undefined) setConfirmResetAll(false);
      toast.success(
        key === undefined
          ? t("automations.history.resetAllDone", { count: removed })
          : t("automations.history.reprocessDone", { key }),
      );
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setResetting(null);
    }
  };

  const toggleRunErrorDetails = (runId: string) => {
    setExpandedErrorRunIds((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
      }
      return next;
    });
  };

  return (
    <div className="ui-fade-in space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="text-[12px] text-[var(--fg-muted)]">
          {t("automations.history.summaryCount", { count: runs.length })}
        </div>
        <div className="flex items-center gap-1.5">
          {automation.source && (
            <Button
              variant="ghost"
              size="sm"
              disabled={resetting !== null}
              onClick={() => setConfirmResetAll(true)}
            >
              <RotateCcw className="size-3.5" strokeWidth={1.5} />
              <span>{t("automations.history.resetAllSeen")}</span>
            </Button>
          )}
          <IconButton small label={t("common.refresh")} onClick={onRefresh}>
            <RefreshCw className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>
      </div>

      <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        {runs.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 px-6 py-10 text-center">
            <History className="size-[18px] text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <p className="text-[12.5px] text-[var(--fg-subtle)]">
              {t("automations.history.empty")}
            </p>
            <Button variant="secondary" size="sm" disabled={isRunningNow} onClick={onRunNow}>
              <Play className="size-3.5" strokeWidth={1.5} />
              <span>{t("automations.runNow")}</span>
            </Button>
          </div>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {runs.map((run) => (
              <li key={run.id} className="flex flex-col gap-2 px-4 py-3 text-[12px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <StatusDot tone={runStatusToDot(run.status)} />
                    <span className="font-medium text-[var(--fg)]">
                      {t(`automations.runStatus.${run.status}`)}
                    </span>
                    <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                      {t(`automations.runTrigger.${run.trigger}`)}
                    </span>
                    {run.skipReason && (
                      <span className="truncate text-[11.5px] text-[var(--fg-subtle)]">
                        {describeSkipReason(
                          run.skipReason,
                          t,
                          run.items.find((it) => it.blockers && it.blockers.length > 0)?.blockers,
                        )}
                        {run.skipCount && run.skipCount > 1 ? ` ×${run.skipCount}` : ""}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2.5 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                    {(typeof run.tokens === "number" && run.tokens > 0) ||
                    (typeof run.cacheReadTokens === "number" && run.cacheReadTokens > 0) ? (
                      <>
                        <span className="text-[var(--fg-muted)]">
                          {t("automations.history.runTokens", {
                            tokens: formatTokenCount(run.tokens ?? 0),
                          })}
                          {typeof run.cacheReadTokens === "number" && run.cacheReadTokens > 0
                            ? ` ${t("automations.history.runCacheRead", {
                                tokens: formatTokenCount(run.cacheReadTokens),
                              })}`
                            : ""}
                        </span>
                        <span>·</span>
                      </>
                    ) : null}
                    <span>{new Date(run.startedAt).toLocaleString()}</span>
                    <span>·</span>
                    <span>{formatDurationMs(run.startedAt, run.finishedAt)}</span>
                    {run.status === "running" && (
                      <Button variant="secondary" size="sm" onClick={() => onCancelRun(run.id)}>
                        <Square className="size-3" strokeWidth={1.5} />
                        <span>{t("automations.quick.cancelRun")}</span>
                      </Button>
                    )}
                  </div>
                </div>

                {run.error && (() => {
                  const humanized =
                    formatAutomationRunError(run, t) ??
                    (run.error === "budget_run_exceeded"
                      ? t("automations.runError.budget_run_exceeded")
                      : run.error);
                  const rawDetail = extractRawAutomationRunError(run, humanized);
                  const isExpanded = expandedErrorRunIds.has(run.id);
                  return (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <p className="min-w-0 flex-1 break-words text-[11.5px] leading-snug text-[var(--danger)]">
                          {humanized}
                        </p>
                        {rawDetail && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 shrink-0 px-1.5 text-[11px] text-[var(--fg-muted)]"
                            aria-expanded={isExpanded}
                            onClick={() => toggleRunErrorDetails(run.id)}
                          >
                            <ChevronRight
                              className={cn(
                                "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                                isExpanded && "rotate-90",
                              )}
                              strokeWidth={1.5}
                            />
                            <span>
                              {isExpanded ? t("humanError.hideDetails") : t("humanError.details")}
                            </span>
                          </Button>
                        )}
                      </div>
                      {rawDetail && (
                        <div
                          aria-hidden={!isExpanded}
                          className={cn(
                            "grid transition-[grid-template-rows,opacity] duration-[160ms] ease-[var(--ease)]",
                            isExpanded
                              ? "grid-rows-[1fr] opacity-100"
                              : "pointer-events-none grid-rows-[0fr] opacity-0 invisible",
                          )}
                        >
                          <div className="overflow-hidden">
                            <pre className="max-h-40 overflow-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-2 font-mono text-[11px] leading-[1.5] whitespace-pre-wrap break-all text-[var(--fg-muted)]">
                              {rawDetail}
                            </pre>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {run.items.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {run.items.map((item) => {
                      const isSourceItem = isSourceItemKey(item.key);
                      return (
                        <div
                          key={`${run.id}-${item.key}`}
                          className="inline-flex items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[11.5px] text-[var(--fg-muted)]"
                        >
                          {item.sessionId ? (
                            <Tooltip content={t("automations.history.openSession")} side="top">
                              <button
                                type="button"
                                onClick={() => onJumpToSession(item.sessionId!)}
                                className="inline-flex cursor-pointer items-center gap-1 text-[var(--fg)] transition-colors duration-[120ms] hover:text-[var(--brand)]"
                              >
                                <ExternalLink className="size-3 shrink-0" strokeWidth={1.5} />
                                <span className="max-w-[280px] truncate">{item.title}</span>
                              </button>
                            </Tooltip>
                          ) : (
                            <span className="max-w-[280px] truncate text-[var(--fg)]">
                              {item.title}
                            </span>
                          )}

                          {item.skipReason && (
                            <span className="text-[10.5px] text-[var(--fg-subtle)]">
                              · {describeSkipReason(item.skipReason, t, item.blockers)}
                            </span>
                          )}

                          {item.outcome && (
                            <span className="text-[10.5px] text-[var(--fg-subtle)]">
                              ·{" "}
                              {t(`automations.itemOutcome.${item.outcome}`, {
                                defaultValue: item.outcome,
                              })}
                            </span>
                          )}

                          {isSourceItem && (
                            <IconButton
                              small
                              label={t("automations.history.reprocessItem")}
                              className="-mr-1"
                              disabled={resetting !== null}
                              onClick={() => void resetSeen(item.key)}
                            >
                              <RotateCcw strokeWidth={1.5} />
                            </IconButton>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {enabledChanges.length > 0 && (
        <section className="space-y-2">
          <h3 className="px-0.5 text-[12px] text-[var(--fg-muted)]">
            {t("automations.history.changesTitle")}
          </h3>
          <ul className="divide-y divide-[var(--border)] overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
            {enabledChanges.map((change, index) => (
              <li
                key={`${change.at}-${enabledChanges.length - index}`}
                className="flex flex-col gap-1 px-4 py-2.5 text-[12px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <StatusDot tone={change.enabled ? "ok" : "idle"} />
                    <span className="font-medium text-[var(--fg)]">
                      {change.enabled
                        ? t("automations.history.changeEnabled")
                        : t("automations.history.changeDisabled")}
                    </span>
                    <span className="truncate text-[var(--fg-muted)]">
                      {t(`automations.changeSource.${change.source}`, {
                        defaultValue: change.source,
                      })}
                      {change.actor ? ` · ${change.actor}` : ""}
                    </span>
                    {change.sessionId && (
                      <IconButton
                        small
                        label={t("automations.history.openSession")}
                        onClick={() => onJumpToSession(change.sessionId!)}
                      >
                        <ExternalLink className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                    )}
                  </div>
                  <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                    {new Date(change.at).toLocaleString()}
                  </span>
                </div>
                {change.reason && (
                  <p className="break-words text-[11.5px] leading-snug text-[var(--fg-subtle)]">
                    {change.reason}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={confirmResetAll}
        title={t("automations.history.resetAllConfirmTitle")}
        description={t(
          recentItemCount > 0
            ? "automations.history.resetAllConfirmDescItems"
            : "automations.history.resetAllConfirmDesc",
          {
            name: automation.name,
            items: recentItemCount,
            max: automation.policy.maxItemsPerRun,
          },
        )}
        confirmLabel={t("automations.history.resetAllSeen")}
        cancelLabel={t("common.cancel")}
        busy={resetting !== null}
        onConfirm={() => void resetSeen()}
        onCancel={() => setConfirmResetAll(false)}
      />
    </div>
  );
}
