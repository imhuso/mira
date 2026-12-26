import { formatTokenCount } from "@mira/ui-api";
import { ChevronDown, Clock3, Coins } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../../lib/role-display.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import type {
  OverviewStepPoint,
  OverviewToolMixItem,
  OverviewTurnPoint,
  OverviewUsageSummary,
} from "../../lib/session-overview.ts";
import type { TaskUsage } from "../../lib/task-usage.ts";
import type { ToolKind } from "../../lib/tool-display.ts";
import {
  formatTurnCost,
  formatTurnDuration,
} from "../../lib/turn-metrics.ts";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const TOOL_KIND_COLOR: Readonly<Record<ToolKind, string>> = {
  read: "var(--tone-read)",
  edit: "var(--tone-edit)",
  write: "var(--tone-edit)",
  delete: "var(--danger)",
  bash: "var(--tone-bash)",
  search: "var(--tone-search)",
  glob: "var(--tone-search)",
  web: "var(--tone-web)",
  subagent: "var(--tone-agent)",
  mcp: "var(--tone-mcp)",
  other: "var(--fg-subtle)",
};

export function toolKindColor(kind: ToolKind): string {
  return TOOL_KIND_COLOR[kind] ?? "var(--fg-subtle)";
}

const LiveOverviewDuration = memo(function LiveOverviewDuration({
  baseDurationMs,
  runningTurnStartedAt,
}: {
  readonly baseDurationMs: number;
  readonly runningTurnStartedAt?: number;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    if (runningTurnStartedAt === undefined) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [runningTurnStartedAt, baseDurationMs]);

  const liveMs =
    runningTurnStartedAt !== undefined
      ? Math.max(0, now - runningTurnStartedAt)
      : 0;
  const totalMs = Math.max(0, baseDurationMs + liveMs);
  if (totalMs <= 0 && runningTurnStartedAt === undefined) {
    return null;
  }

  return (
    <span
      data-testid="overview-live-duration"
      className="inline-flex items-center gap-1 text-[11px] text-[var(--fg-subtle)]"
    >
      <Clock3 className="size-3 shrink-0 opacity-75" strokeWidth={1.5} />
      {formatTurnDuration(totalMs)}
    </span>
  );
});

/**
 * Hero telemetry card combining a precision SVG radial ring gauge (with subtle
 * outer tick ring), a multi-segment token composition bar, and cost/duration figures.
 */
export function TelemetryVisualCard({
  usage,
  taskUsage = null,
  childSessionCount = 0,
  activeSessionId = null,
  onSelectSession,
}: {
  readonly usage: OverviewUsageSummary;
  readonly taskUsage?: TaskUsage | null;
  readonly childSessionCount?: number;
  readonly activeSessionId?: string | null;
  readonly onSelectSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();

  const segments = [
    {
      key: "cache",
      label: t("inspector.overviewCacheRead"),
      value: usage.cacheReadTokens,
      color: "var(--tone-bash)",
    },
    {
      key: "input",
      label: t("inspector.overviewInputTokens"),
      value: usage.inputTokens,
      color: "var(--tone-read)",
    },
    {
      key: "output",
      label: t("inspector.overviewOutputTokens"),
      value: usage.outputTokens,
      color: "var(--tone-search)",
    },
    {
      key: "reasoning",
      label: t("inspector.overviewReasoningTokens"),
      value: usage.reasoningTokens,
      color: "var(--tone-edit)",
    },
  ].filter((s) => s.value > 0);

  const totalMix = segments.reduce((sum, s) => sum + s.value, 0);

  // `inputTokens` excludes cached tokens, so this is the input-side hit rate.
  // Floored to one decimal so a partial hit never reads as 100%.
  const cacheDenom = usage.cacheReadTokens + usage.inputTokens;
  const cacheHitRate =
    cacheDenom > 0
      ? Math.floor((usage.cacheReadTokens * 1000) / cacheDenom) / 10
      : undefined;

  // A share of all tokens next to "cache read" reads as a hit rate; omit it.
  const segmentHint = (seg: (typeof segments)[number]): string => {
    const count = `${seg.label}: ${formatTokenCount(seg.value)}`;
    if (seg.key === "cache") return count;
    return `${count} (${Math.max(1, Math.round((seg.value / totalMix) * 100))}%)`;
  };

  const hasContext =
    usage.contextPercent !== undefined &&
    usage.contextTokens !== undefined &&
    usage.contextWindow !== undefined;

  const ringRadius = 25;
  const ringCirc = 2 * Math.PI * ringRadius;
  const ringStrokeColor =
    usage.contextPercent !== undefined
      ? usage.contextPercent >= 95
        ? "var(--danger)"
        : usage.contextPercent >= 80
          ? "var(--warning)"
          : "var(--brand)"
      : "var(--brand)";

  const mixArcs = (() => {
    if (hasContext || totalMix <= 0) return [];
    let acc = 0;
    return segments.map((seg) => {
      const frac = seg.value / totalMix;
      const len = Math.max(2, frac * ringCirc);
      const offset = -acc;
      acc += len;
      return {
        key: seg.key,
        color: seg.color,
        dashArray: `${Math.max(0, len - 2)} ${ringCirc}`,
        dashOffset: offset,
      };
    });
  })();

  const contextOffset = hasContext
    ? ringCirc *
      (1 - Math.min(100, Math.max(0, usage.contextPercent ?? 0)) / 100)
    : ringCirc;

  return (
    <section className="@container/telemetry shrink-0 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] p-3.5 shadow-[var(--shadow-control)]">
      <div className="flex flex-col items-stretch gap-3 @[300px]/telemetry:flex-row @[300px]/telemetry:items-center @[300px]/telemetry:gap-3.5">
        {/* Precision SVG Ring Gauge with outer tick track */}
        <div className="relative mx-auto flex size-[68px] shrink-0 items-center justify-center @[300px]/telemetry:mx-0">
          <svg
            aria-hidden="true"
            viewBox="0 0 68 68"
            className="size-full -rotate-90"
          >
            {/* Outer delicate dial ticks */}
            <circle
              cx="34"
              cy="34"
              r="31.5"
              fill="none"
              stroke="var(--border)"
              strokeWidth="1"
              strokeDasharray="1.5 3.5"
            />
            {/* Main track */}
            <circle
              cx="34"
              cy="34"
              r={ringRadius}
              fill="none"
              stroke="var(--surface)"
              strokeWidth="5"
            />
            {hasContext ? (
              <circle
                cx="34"
                cy="34"
                r={ringRadius}
                fill="none"
                stroke={ringStrokeColor}
                strokeWidth="5"
                strokeLinecap="round"
                strokeDasharray={ringCirc}
                strokeDashoffset={contextOffset}
                className="transition-[stroke-dashoffset] duration-[240ms] ease-[var(--ease)]"
              />
            ) : (
              mixArcs.map((arc) => (
                <circle
                  key={arc.key}
                  cx="34"
                  cy="34"
                  r={ringRadius}
                  fill="none"
                  stroke={arc.color}
                  strokeWidth="5"
                  strokeLinecap="round"
                  strokeDasharray={arc.dashArray}
                  strokeDashoffset={arc.dashOffset}
                />
              ))
            )}
          </svg>

          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center leading-none">
            {hasContext ? (
              <>
                <span className="font-mono text-[13.5px] font-medium tracking-[-0.02em] text-[var(--fg)] tabular-nums">
                  {usage.contextPercent}%
                </span>
                <span className="mt-0.5 text-[10.5px] font-medium tracking-[0.06em] text-[var(--fg-subtle)] uppercase">
                  {t("inspector.overviewCtxShort")}
                </span>
              </>
            ) : (
              <>
                <span className="font-mono text-[12px] font-medium tracking-[-0.02em] text-[var(--fg)] tabular-nums">
                  {formatTokenCount(usage.inputTokens + usage.outputTokens)}
                </span>
                <span className="mt-0.5 text-[10.5px] font-medium tracking-[0.06em] text-[var(--fg-subtle)] uppercase">
                  {t("inspector.overviewTokShort")}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Right: Cost / Duration Header + Token Composition Stacked Bar */}
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[11px] text-[var(--fg-subtle)]">
                {hasContext
                  ? t("inspector.overviewContext")
                  : t("inspector.tokens")}
              </div>
              <div className="mt-0.5 truncate font-mono text-[12.5px] font-medium tracking-[-0.01em] text-[var(--fg)] tabular-nums">
                {hasContext &&
                usage.contextTokens !== undefined &&
                usage.contextWindow !== undefined
                  ? `${formatTokenCount(usage.contextTokens)} / ${formatTokenCount(usage.contextWindow)}`
                  : `${formatTokenCount(usage.inputTokens)} ↑ · ${formatTokenCount(usage.outputTokens)} ↓`}
              </div>
            </div>

            <div className="flex shrink-0 flex-col items-end gap-0.5 font-mono leading-tight tabular-nums">
              {usage.costUsd > 0 && (
                <span className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--success)]">
                  <Coins className="size-3.5 shrink-0 opacity-80" strokeWidth={1.5} />
                  {formatTurnCost(usage.costUsd)}
                </span>
              )}
              {(usage.totalDurationMs > 0 ||
                usage.runningTurnStartedAt !== undefined) && (
                <LiveOverviewDuration
                  baseDurationMs={usage.totalDurationMs}
                  runningTurnStartedAt={usage.runningTurnStartedAt}
                />
              )}
            </div>
          </div>

          {/* Stacked Composition Bar */}
          {totalMix > 0 && (
            <div className="space-y-1.5">
              <div className="flex h-3 -my-0.5 w-full items-center gap-[1.5px]">
                <div className="flex h-1.5 w-full gap-[1.5px] overflow-hidden rounded-full bg-[var(--surface)]">
                  {segments.map((seg) => {
                    const pct = (seg.value / totalMix) * 100;
                    return (
                      <Tooltip
                        key={seg.key}
                        side="top"
                        content={segmentHint(seg)}
                      >
                        <div
                          style={{
                            width: `${Math.max(3, pct)}%`,
                            backgroundColor: seg.color,
                          }}
                          className="h-full cursor-default first:rounded-l-full last:rounded-r-full transition-[width,filter] duration-[160ms] ease-[var(--ease)] hover:brightness-110"
                        />
                      </Tooltip>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                {segments.map((seg) => (
                  <Tooltip key={seg.key} side="top" content={segmentHint(seg)}>
                    <span className="inline-flex cursor-default items-center gap-1 rounded-[4px] px-0.5 transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]">
                      <span
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: seg.color }}
                      />
                      <span>{seg.label}</span>
                      <span className="font-mono text-[var(--fg-muted)]">
                        {formatTokenCount(seg.value)}
                      </span>
                    </span>
                  </Tooltip>
                ))}
              </div>

              {cacheHitRate !== undefined && (
                <Tooltip side="top" content={t("inspector.overviewCacheHitHint")}>
                  <div
                    data-testid="overview-cache-hit"
                    className="flex w-fit cursor-default items-center gap-1 rounded-[4px] px-0.5 text-[10.5px] text-[var(--fg-subtle)] tabular-nums transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
                  >
                    <span>{t("inspector.overviewCacheHit")}</span>
                    <span className="font-mono text-[var(--fg-muted)]">
                      {cacheHitRate}%
                    </span>
                  </div>
                </Tooltip>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Whole-task total: lead session + every descendant subagent session. */}
      {childSessionCount > 0 && (
        <TaskCostBreakdown
          taskUsage={taskUsage}
          childSessionCount={childSessionCount}
          activeSessionId={activeSessionId}
          onSelectSession={onSelectSession}
        />
      )}
    </section>
  );
}

/**
 * Whole-task total with an expandable per-session split, so the user can see
 * which session (lead or each subagent) spent how much.
 */
function TaskCostBreakdown({
  taskUsage,
  childSessionCount,
  activeSessionId,
  onSelectSession,
}: {
  readonly taskUsage: TaskUsage | null;
  readonly childSessionCount: number;
  readonly activeSessionId: string | null;
  readonly onSelectSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const [open, setOpen] = useState(false);
  const entries = taskUsage?.sessions ?? [];
  const hasTotals = taskUsage !== null && taskUsage.total.totalTokens > 0;
  // Rank by cost when any session reports it, else by tokens.
  const byCost = (taskUsage?.total.costUsd ?? 0) > 0;
  const metricOf = (totals: TaskUsage["total"]) =>
    byCost ? totals.costUsd : totals.totalTokens;
  const ranked = [...entries].sort((a, b) => metricOf(b.totals) - metricOf(a.totals));
  const maxMetric = Math.max(1e-9, ...ranked.map((e) => metricOf(e.totals)));
  const totalMetric = taskUsage ? metricOf(taskUsage.total) : 0;
  const canExpand = hasTotals && entries.length > 0;

  return (
    <div
      data-testid="overview-task-total"
      className="mt-3 border-t border-[var(--border)] pt-2"
    >
      <button
        type="button"
        disabled={!canExpand}
        aria-expanded={canExpand ? open : undefined}
        onClick={() => setOpen((v) => !v)}
        className="-mx-1.5 flex h-7 w-[calc(100%+12px)] items-center justify-between gap-2 rounded-[6px] px-1.5 text-[11.5px] transition-colors duration-[120ms] enabled:cursor-pointer enabled:hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
      >
        <span className="flex min-w-0 items-center gap-1 text-[var(--fg-muted)]">
          {canExpand && (
            <ChevronDown
              className={cn(
                "size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                !open && "-rotate-90",
              )}
              strokeWidth={1.75}
            />
          )}
          <span className="truncate">
            {hasTotals
              ? t("inspector.overviewTaskTotal", { count: childSessionCount })
              : t("inspector.overviewTaskTotalPending", { count: childSessionCount })}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
          {hasTotals ? (
            <>
              <span className="text-[var(--fg-muted)]">
                {formatTokenCount(taskUsage.total.totalTokens)}
              </span>
              {taskUsage.total.costUsd > 0 && (
                <span className="inline-flex items-center gap-1 text-[var(--success)]">
                  <Coins className="size-3 shrink-0 opacity-80" strokeWidth={1.5} />
                  {formatTurnCost(taskUsage.total.costUsd)}
                </span>
              )}
            </>
          ) : (
            <span className="text-[var(--fg-subtle)] opacity-60">—</span>
          )}
        </span>
      </button>

      {canExpand && (
        <div
          className="ui-disclosure"
          data-open={open ? "true" : "false"}
          inert={!open || undefined}
        >
          <div className="ui-disclosure-inner">
            <ul className="mt-1 max-h-[40vh] space-y-0.5 overflow-y-auto">
              {ranked.map((entry) => {
                const isLead = entry.sessionId === taskUsage?.sessionId;
                const isCurrent = entry.sessionId === activeSessionId;
                const roleDisplay = entry.role
                  ? getLocalizedRoleLabel(entry.role, t, roleLabels)
                  : undefined;
                const badgeLabel = isLead
                  ? t("inspector.overviewLeadBadge")
                  : roleDisplay;
                const name = isLead
                  ? (entry.title ??
                    (isCurrent
                      ? t("inspector.overviewCurrentSession")
                      : t("inspector.overviewMainSession")))
                  : (entry.agentName && roleDisplay
                      ? stripRedundantRolePrefix(entry.agentName, roleDisplay)
                      : entry.agentName) ??
                    entry.title ??
                    entry.sessionId.slice(0, 8);
                const metric = metricOf(entry.totals);
                const sharePct =
                  totalMetric > 0 ? Math.round((metric / totalMetric) * 100) : 0;
                return (
                  <li key={entry.sessionId}>
                    <Tooltip side="left" content={entry.title ?? name}>
                      <button
                        type="button"
                        data-testid="overview-task-entry"
                        data-session-id={entry.sessionId}
                        data-current={isCurrent ? "true" : undefined}
                        disabled={isCurrent || !onSelectSession}
                        onClick={() => onSelectSession?.(entry.sessionId)}
                        className="relative -mx-1.5 flex h-7 w-[calc(100%+12px)] items-center gap-2 overflow-hidden rounded-[6px] px-1.5 text-left text-[11.5px] transition-colors duration-[120ms] enabled:cursor-pointer enabled:hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]"
                      >
                        {/* Share bar sits behind the row text. */}
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-y-[5px] left-1.5 rounded-[3px] bg-[color-mix(in_srgb,var(--brand)_10%,transparent)] transition-[width] duration-[240ms] ease-[var(--ease)]"
                          style={{
                            width: `calc((100% - 12px) * ${metric / maxMetric})`,
                          }}
                        />
                        <span className="relative flex min-w-0 flex-1 items-center gap-1.5">
                          {badgeLabel && (
                            <span className="inline-flex h-4 shrink-0 items-center rounded-[4px] border border-[var(--border)] bg-[var(--surface)] px-1 text-[10.5px] text-[var(--fg-muted)]">
                              {badgeLabel}
                            </span>
                          )}
                          <span
                            className={cn(
                              "truncate",
                              isCurrent
                                ? "font-medium text-[var(--fg)]"
                                : "text-[var(--fg-muted)]",
                            )}
                          >
                            {name}
                          </span>
                        </span>
                        <span className="relative flex shrink-0 items-center gap-2 font-mono tabular-nums">
                          <span className="hidden text-[var(--fg-subtle)] @[260px]/telemetry:inline">
                            {formatTokenCount(entry.totals.totalTokens)}
                          </span>
                          <span
                            className={cn(
                              "min-w-[52px] text-right",
                              byCost ? "text-[var(--fg)]" : "text-[var(--fg-muted)]",
                            )}
                          >
                            {byCost
                              ? formatTurnCost(entry.totals.costUsd)
                              : formatTokenCount(entry.totals.totalTokens)}
                          </span>
                          <span className="w-[30px] text-right text-[10.5px] text-[var(--fg-subtle)]">
                            {sharePct}%
                          </span>
                        </span>
                      </button>
                    </Tooltip>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

type SparkMetric = "tokens" | "duration" | "steps";

const CHART_WINDOW = 24;

/** Moves keyboard focus between sibling bar buttons inside one chart row. */
function focusSiblingBar(
  e: { readonly currentTarget: HTMLElement },
  index: number,
): void {
  const parent = e.currentTarget.parentElement;
  const btn = parent?.querySelectorAll("button")[index];
  btn?.focus();
}

/**
 * Interactive two-tone bar chart displaying per-turn token volume (input/cache
 * base + output cap) or duration, with an anchored floating tooltip per bar.
 * When per-step samples exist, a third view plots each model call's upstream
 * tokens so multi-step turns are not mistaken for a single huge request.
 */
export function TurnActivityChart({
  series,
  stepSeries = [],
}: {
  readonly series: readonly OverviewTurnPoint[];
  readonly stepSeries?: readonly OverviewStepPoint[];
}) {
  const { t } = useTranslation();
  const [selectedMetric, setMetric] = useState<SparkMetric>(() =>
    series.length < 2 && stepSeries.length >= 2 ? "steps" : "tokens",
  );
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const hasSteps = stepSeries.length >= 2;
  const hasTurnViews = series.length >= 2;
  if (!hasTurnViews && !hasSteps) return null;

  // Single-turn sessions with many steps only offer the per-step view.
  const metric: SparkMetric = !hasTurnViews
    ? "steps"
    : selectedMetric === "steps" && !hasSteps
      ? "tokens"
      : selectedMetric;

  const visible = series.length > CHART_WINDOW ? series.slice(-CHART_WINDOW) : series;
  const values = visible.map((pt) =>
    metric === "tokens" ? pt.totalTokens : pt.durationMs,
  );
  const maxVal = Math.max(1, ...values);
  const latestPoint = visible[visible.length - 1];

  const visibleSteps =
    stepSeries.length > CHART_WINDOW
      ? stepSeries.slice(-CHART_WINDOW)
      : stepSeries;
  const maxStepUpstream = Math.max(
    1,
    ...visibleSteps.map((pt) => pt.upstreamTokens),
  );
  const latestStep = visibleSteps[visibleSteps.length - 1];

  const metricOptions: { value: SparkMetric; label: string }[] = [];
  if (hasTurnViews) {
    metricOptions.push(
      { value: "tokens", label: t("inspector.tokens") },
      { value: "duration", label: t("inspector.overviewDurationShort") },
    );
  }
  if (hasSteps) {
    metricOptions.push({ value: "steps", label: t("inspector.overviewPerStep") });
  }

  const handleMetricChange = (next: SparkMetric) => {
    setHoveredIdx(null);
    setMetric(next);
  };

  return (
    <section className="shrink-0 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2 truncate">
          <span className="text-[12px] font-medium tracking-[-0.01em] text-[var(--fg-muted)]">
            {t("inspector.overviewTurnChart")}
          </span>
          {metric === "steps" && latestStep ? (
            <span
              data-testid="turn-chart-static-meta"
              className="truncate font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums"
            >
              {t("inspector.overviewStepChartMeta", { count: stepSeries.length })} ·{" "}
              {formatTokenCount(latestStep.upstreamTokens)}
            </span>
          ) : (
            latestPoint && (
              <span
                data-testid="turn-chart-static-meta"
                className="truncate font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums"
              >
                {t("inspector.overviewTurns", { count: series.length })} ·{" "}
                {metric === "tokens"
                  ? formatTokenCount(latestPoint.totalTokens)
                  : formatTurnDuration(latestPoint.durationMs)}
              </span>
            )
          )}
        </div>

        {/* A single option cannot be switched; render title + meta only. */}
        {metricOptions.length >= 2 && (
          <SegmentedControl<SparkMetric>
            size="sm"
            ariaLabel={t("inspector.overviewTurnChart")}
            value={metric}
            onValueChange={handleMetricChange}
            options={metricOptions}
          />
        )}
      </div>

      <div
        role="img"
        aria-label={t("inspector.overviewTurnChart")}
        className="relative h-[56px] w-full pt-1"
        onMouseLeave={() => setHoveredIdx(null)}
      >
        {/* Midpoint dashed reference hairline */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-[var(--border)]"
        />
        {/* Baseline hairline */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-[var(--border)]"
        />

        {metric === "steps" ? (
          <div className="relative flex h-full w-full items-end gap-1">
            {visibleSteps.map((pt, idx) => {
              const ratio = pt.upstreamTokens / maxStepUpstream;
              const barPct = Math.max(10, Math.round(ratio * 100));
              const isHovered = hoveredIdx === idx;
              const dimmed = hoveredIdx !== null && !isHovered;
              const cachePct =
                pt.upstreamTokens > 0
                  ? Math.round((pt.cacheReadTokens / pt.upstreamTokens) * 100)
                  : 0;
              const freshPct = 100 - cachePct;

              const tooltipCard = (
                <div className="min-w-[164px] max-w-[240px] space-y-1.5 text-[11px] tabular-nums">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-mono font-medium text-[var(--fg)]">
                      #{pt.index}
                    </span>
                    <span className="font-sans text-[var(--fg-muted)]">
                      {t("inspector.overviewStepTooltipPosition", {
                        turn: pt.turnIndex,
                        step: pt.step,
                      })}
                    </span>
                  </div>
                  <div className="space-y-1 border-t border-[var(--border)] pt-1.5 font-mono">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-sans text-[var(--fg-muted)]">
                        {t("inspector.overviewStepUpstream")}
                      </span>
                      <span className="font-medium text-[var(--fg)]">
                        {formatTokenCount(pt.upstreamTokens)}
                      </span>
                    </div>
                    {pt.cacheReadTokens > 0 && (
                      <div className="flex items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1 font-sans text-[var(--fg-muted)]">
                          <span
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: "var(--tone-bash)" }}
                          />
                          {t("inspector.overviewCacheRead")}
                        </span>
                        <span className="text-[var(--fg-muted)]">
                          {formatTokenCount(pt.cacheReadTokens)} ({cachePct}%)
                        </span>
                      </div>
                    )}
                    {pt.inputTokens > 0 && (
                      <div className="flex items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1 font-sans text-[var(--fg-muted)]">
                          <span
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: "var(--tone-read)" }}
                          />
                          {t("inspector.overviewInputTokens")}
                        </span>
                        <span className="text-[var(--fg-muted)]">
                          {formatTokenCount(pt.inputTokens)}
                        </span>
                      </div>
                    )}
                    {pt.cacheWriteTokens > 0 && (
                      <div className="flex items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1 font-sans text-[var(--fg-muted)]">
                          <span
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: "var(--tone-read)" }}
                          />
                          {t("inspector.overviewCacheWrite")}
                        </span>
                        <span className="text-[var(--fg-muted)]">
                          {formatTokenCount(pt.cacheWriteTokens)}
                        </span>
                      </div>
                    )}
                    {pt.outputTokens > 0 && (
                      <div className="flex items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1 font-sans text-[var(--fg-muted)]">
                          <span
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: "var(--tone-search)" }}
                          />
                          {t("inspector.overviewOutputTokens")}
                        </span>
                        <span className="text-[var(--fg-muted)]">
                          {formatTokenCount(pt.outputTokens)}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              );

              return (
                <Tooltip
                  key={pt.index}
                  side="top"
                  rich
                  content={tooltipCard}
                >
                  <button
                    type="button"
                    data-testid={`step-bar-${pt.index}`}
                    aria-label={`#${pt.index} ${formatTokenCount(pt.upstreamTokens)}`}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onFocus={() => setHoveredIdx(idx)}
                    onBlur={() => setHoveredIdx(null)}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                        e.preventDefault();
                        const next = Math.min(visibleSteps.length - 1, idx + 1);
                        setHoveredIdx(next);
                        focusSiblingBar(e, next);
                      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const prev = Math.max(0, idx - 1);
                        setHoveredIdx(prev);
                        focusSiblingBar(e, prev);
                      }
                    }}
                    className={cn(
                      "group/bar relative flex h-full max-w-[32px] min-w-[6px] flex-1 cursor-pointer items-end justify-center rounded-t-[4px] px-[1px] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                      dimmed && "opacity-45",
                    )}
                  >
                    <span
                      style={{ height: `${barPct}%` }}
                      className="relative flex w-full flex-col overflow-hidden rounded-t-[3.5px] transition-[height,opacity] duration-[160ms] ease-[var(--ease)]"
                    >
                      {freshPct > 0 && (
                        <span
                          style={{
                            height: `${freshPct}%`,
                            backgroundColor: isHovered
                              ? "var(--brand)"
                              : "var(--tone-read)",
                            opacity: 0.88,
                          }}
                          className="w-full shrink-0 transition-colors duration-[120ms]"
                        />
                      )}
                      <span
                        style={{
                          backgroundColor: "var(--tone-bash)",
                          opacity: 0.6,
                        }}
                        className="w-full flex-1"
                      />
                    </span>
                  </button>
                </Tooltip>
              );
            })}
          </div>
        ) : (
        <div className="relative flex h-full w-full items-end gap-1">
          {visible.map((pt, idx) => {
            const val = values[idx] ?? 0;
            const ratio = val / maxVal;
            const barPct = Math.max(10, Math.round(ratio * 100));
            const isHovered = hoveredIdx === idx;
            const dimmed = hoveredIdx !== null && !isHovered;

            const outputRatio =
              metric === "tokens" && pt.totalTokens > 0
                ? Math.min(0.65, pt.outputTokens / pt.totalTokens)
                : 0;
            const capPct =
              outputRatio > 0
                ? Math.max(14, Math.round(outputRatio * 100))
                : 0;

            const baseColor = pt.hasError
              ? "var(--danger)"
              : isHovered
                ? "var(--brand)"
                : metric === "tokens"
                  ? "var(--tone-read)"
                  : "var(--tone-search)";

            const cacheDenom = pt.inputTokens + pt.cacheReadTokens;
            const turnCachePct =
              pt.cacheReadTokens > 0 && cacheDenom > 0
                ? Math.round((pt.cacheReadTokens / cacheDenom) * 100)
                : undefined;

            const tooltipCard = (
              <div className="min-w-[164px] max-w-[240px] space-y-1.5 text-[11px] tabular-nums">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-mono font-medium text-[var(--fg)]">
                    #{pt.index}
                  </span>
                  <span className="flex items-center gap-1.5 font-mono text-[var(--fg-muted)]">
                    {pt.durationMs > 0 && (
                      <span>{formatTurnDuration(pt.durationMs)}</span>
                    )}
                    {pt.hasError && (
                      <span className="text-[var(--danger)]">
                        {t("status.error")}
                      </span>
                    )}
                  </span>
                </div>

                {pt.promptPreview && (
                  <div className="truncate font-sans text-[11px] text-[var(--fg-muted)]">
                    {pt.promptPreview}
                  </div>
                )}

                <div className="space-y-1 border-t border-[var(--border)] pt-1.5 font-mono">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-sans text-[var(--fg-muted)]">
                      {t("inspector.tokens")}
                    </span>
                    <span className="font-medium text-[var(--fg)]">
                      {formatTokenCount(pt.totalTokens)}
                    </span>
                  </div>
                  {pt.cacheReadTokens > 0 && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="inline-flex items-center gap-1 font-sans text-[var(--fg-muted)]">
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: "var(--tone-bash)" }}
                        />
                        {t("inspector.overviewCacheRead")}
                      </span>
                      <span className="text-[var(--fg-muted)]">
                        {formatTokenCount(pt.cacheReadTokens)}
                        {turnCachePct !== undefined ? ` (${turnCachePct}%)` : ""}
                      </span>
                    </div>
                  )}
                  {pt.inputTokens > 0 && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="inline-flex items-center gap-1 font-sans text-[var(--fg-muted)]">
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: "var(--tone-read)" }}
                        />
                        {t("inspector.overviewInputTokens")}
                      </span>
                      <span className="text-[var(--fg-muted)]">
                        {formatTokenCount(pt.inputTokens)}
                      </span>
                    </div>
                  )}
                  {pt.outputTokens > 0 && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="inline-flex items-center gap-1 font-sans text-[var(--fg-muted)]">
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: "var(--tone-search)" }}
                        />
                        {t("inspector.overviewOutputTokens")}
                      </span>
                      <span className="text-[var(--fg-muted)]">
                        {formatTokenCount(pt.outputTokens)}
                      </span>
                    </div>
                  )}
                  {pt.toolCount > 0 && (
                    <div className="flex items-center justify-between gap-3 pt-0.5 font-sans text-[var(--fg-muted)]">
                      <span>
                        {t("inspector.overviewTurnTools", {
                          count: pt.toolCount,
                        })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            );

            return (
              <Tooltip
                key={pt.index}
                side="top"
                rich
                content={tooltipCard}
              >
                <button
                  type="button"
                  data-testid={`turn-bar-${pt.index}`}
                  aria-label={`#${pt.index} ${
                    metric === "tokens"
                      ? formatTokenCount(pt.totalTokens)
                      : formatTurnDuration(pt.durationMs)
                  }`}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onFocus={() => setHoveredIdx(idx)}
                  onBlur={() => setHoveredIdx(null)}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                      e.preventDefault();
                      const next = Math.min(visible.length - 1, idx + 1);
                      setHoveredIdx(next);
                      const parent = e.currentTarget.parentElement;
                      const nextBtn = parent?.querySelectorAll("button")[next];
                      nextBtn?.focus();
                    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const prev = Math.max(0, idx - 1);
                      setHoveredIdx(prev);
                      const parent = e.currentTarget.parentElement;
                      const prevBtn = parent?.querySelectorAll("button")[prev];
                      prevBtn?.focus();
                    }
                  }}
                  className={cn(
                    "group/bar relative flex h-full max-w-[32px] min-w-[6px] flex-1 cursor-pointer items-end justify-center rounded-t-[4px] px-[1px] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                    dimmed && "opacity-45",
                  )}
                >
                  <span
                    style={{ height: `${barPct}%` }}
                    className="relative flex w-full flex-col overflow-hidden rounded-t-[3.5px] transition-[height,opacity] duration-[160ms] ease-[var(--ease)]"
                  >
                    {capPct > 0 && (
                      <span
                        style={{
                          height: `${capPct}%`,
                          backgroundColor: pt.hasError
                            ? "var(--danger)"
                            : "var(--tone-search)",
                        }}
                        className="w-full shrink-0"
                      />
                    )}
                    <span
                      style={{
                        backgroundColor: baseColor,
                        opacity:
                          metric === "tokens" && capPct > 0 ? 0.6 : 0.88,
                      }}
                      className="w-full flex-1 transition-colors duration-[120ms]"
                    />
                  </span>
                </button>
              </Tooltip>
            );
          })}
        </div>
        )}
      </div>
    </section>
  );
}

/**
 * Horizontal proportional bar + clickable category filter chips for tool distribution.
 */
export function ToolMixBar({
  mix,
  selectedKind,
  onSelectKind,
}: {
  readonly mix: readonly OverviewToolMixItem[];
  readonly selectedKind: ToolKind | null;
  readonly onSelectKind: (kind: ToolKind | null) => void;
}) {
  const { t } = useTranslation();
  const total = mix.reduce((sum, item) => sum + item.count, 0);
  if (total === 0) return null;

  const kindLabel = (kind: ToolKind): string => {
    switch (kind) {
      case "read":
        return t("inspector.overviewKindRead");
      case "edit":
      case "write":
        return t("inspector.overviewKindEdit");
      case "delete":
        return t("inspector.overviewKindDelete");
      case "bash":
        return t("inspector.overviewKindBash");
      case "search":
      case "glob":
        return t("inspector.overviewKindSearch");
      case "web":
        return t("inspector.overviewKindWeb");
      case "subagent":
        return t("inspector.overviewKindAgent");
      case "mcp":
        return "MCP";
      default:
        return t("inspector.overviewKindOther");
    }
  };

  return (
    <div className="space-y-2 border-b border-[var(--border)] px-3 py-2.5">
      {/* Proportional color bar */}
      <div className="flex h-1.5 w-full gap-[1.5px] overflow-hidden rounded-full bg-[var(--surface)]">
        {mix.map((item) => {
          const pct = (item.count / total) * 100;
          const dimmed = selectedKind !== null && selectedKind !== item.kind;
          return (
            <Tooltip
              key={item.kind}
              side="top"
              content={`${kindLabel(item.kind)}: ${item.count}`}
            >
              <button
                type="button"
                aria-label={`${kindLabel(item.kind)}: ${item.count}`}
                onClick={() =>
                  onSelectKind(selectedKind === item.kind ? null : item.kind)
                }
                style={{
                  width: `${Math.max(4, pct)}%`,
                  backgroundColor: toolKindColor(item.kind),
                  opacity: dimmed ? 0.25 : 0.9,
                }}
                className="h-full cursor-pointer first:rounded-l-full last:rounded-r-full transition-opacity duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
              />
            </Tooltip>
          );
        })}
      </div>

      {/* Interactive category filter chips */}
      <div className="flex flex-wrap items-center gap-1">
        {mix.map((item) => {
          const isSelected = selectedKind === item.kind;
          return (
            <button
              key={item.kind}
              type="button"
              onClick={() => onSelectKind(isSelected ? null : item.kind)}
              className={cn(
                "inline-flex h-5 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] tabular-nums transition-colors duration-[120ms]",
                isSelected
                  ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                  : "text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]",
              )}
            >
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: toolKindColor(item.kind) }}
              />
              <span>{kindLabel(item.kind)}</span>
              <span className="font-mono text-[var(--fg-muted)]">
                {item.count}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Compact 5-block GitHub-style diffstat meter for modified file rows.
 */
export function DiffStatBlocks({
  additions,
  deletions,
}: {
  readonly additions: number;
  readonly deletions: number;
}) {
  const total = additions + deletions;
  if (total === 0) return null;

  const blocks = 5;
  const addBlocks =
    additions === 0
      ? 0
      : deletions === 0
        ? Math.min(blocks, Math.max(1, Math.round(Math.log2(additions + 1))))
        : Math.max(
            1,
            Math.min(blocks - 1, Math.round((additions / total) * blocks)),
          );
  const delBlocks =
    deletions === 0
      ? 0
      : additions === 0
        ? Math.min(blocks, Math.max(1, Math.round(Math.log2(deletions + 1))))
        : Math.max(1, Math.min(blocks - addBlocks, blocks - addBlocks));

  return (
    <span aria-hidden="true" className="inline-flex items-center gap-[1.5px]">
      {Array.from({ length: blocks }).map((_, idx) => {
        const bg =
          idx < addBlocks
            ? "bg-[var(--success)]"
            : idx < addBlocks + delBlocks
              ? "bg-[var(--danger)]"
              : "bg-[var(--surface)]";
        return <span key={idx} className={cn("size-[5px] rounded-[1px]", bg)} />;
      })}
    </span>
  );
}
