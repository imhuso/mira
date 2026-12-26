import { formatTokenCount } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { memo, type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TurnMetricsSummary, TurnModelInfo } from "../../lib/turn-metrics.ts";
import {
  computeTurnMetricsSummary,
  formatTokensPerSecond,
  formatTurnCost,
  formatTurnDuration,
} from "../../lib/turn-metrics.ts";
import type { ChatMessage } from "../../store/session-store.ts";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import type { ProviderBrandIconKey } from "../models/ProviderIcon.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

export interface TurnMetricsBarProps {
  readonly message: ChatMessage;
  readonly modelInfo?: TurnModelInfo;
  /** Model identity already resolved for the message footer, so both always match. */
  readonly modelId?: string;
  readonly modelLabel?: string;
  readonly modelBrand?: ProviderBrandIconKey | null;
}

interface TimingPhase {
  readonly key: string;
  readonly label: string;
  readonly ms: number;
  readonly barClass: string;
  readonly dotClass: string;
}

export interface TokenRow {
  readonly label: string;
  readonly value: string;
  readonly badge?: string;
  readonly emphasized?: boolean;
}

/**
 * Token breakdown rows for the turn metrics card. The single-step peak and
 * accumulated upstream lead so multi-step turns are not read as one request.
 */
export function buildTurnTokenRows(
  summary: TurnMetricsSummary,
  t: TFunction,
): TokenRow[] {
  const tokenRows: TokenRow[] = [];
  const stepsBadge =
    summary.steps > 1
      ? t("stream.metrics.stepsBadge", { count: summary.steps })
      : undefined;
  if (summary.steps > 1 && summary.peakUpstreamTokens !== undefined) {
    tokenRows.push({
      label: t("stream.metrics.peakStep"),
      value: formatTokenCount(summary.peakUpstreamTokens),
      ...(stepsBadge ? { badge: stepsBadge } : {}),
    });
  }
  if (summary.upstreamTokens > 0) {
    tokenRows.push({
      label: t("stream.metrics.upstreamTotal"),
      value: formatTokenCount(summary.upstreamTokens),
      ...(stepsBadge ? { badge: stepsBadge } : {}),
    });
  }
  if (summary.inputTokens > 0) {
    tokenRows.push({
      label: t("stream.metrics.inputTokens"),
      value: formatTokenCount(summary.inputTokens),
    });
  }
  if (summary.outputTokens > 0) {
    tokenRows.push({
      label: t("stream.metrics.outputTokens"),
      value: formatTokenCount(summary.outputTokens),
    });
  }
  if (summary.cacheReadTokens > 0) {
    tokenRows.push({
      label: t("stream.metrics.cacheRead"),
      value: formatTokenCount(summary.cacheReadTokens),
      ...(summary.cacheHitPercent !== undefined
        ? { badge: `${summary.cacheHitPercent}%` }
        : {}),
    });
  }
  if (summary.cacheWriteTokens > 0) {
    tokenRows.push({
      label: t("stream.metrics.cacheWrite"),
      value: formatTokenCount(summary.cacheWriteTokens),
    });
  }
  if (summary.reasoningTokens > 0) {
    tokenRows.push({
      label: t("stream.metrics.reasoningTokens"),
      value: formatTokenCount(summary.reasoningTokens),
    });
  }
  if (
    summary.allTokensTotal > 0 &&
    (summary.cacheReadTokens > 0 || summary.cacheWriteTokens > 0)
  ) {
    tokenRows.push({
      label: t("stream.metrics.totalTokens"),
      value: formatTokenCount(summary.allTokensTotal),
      emphasized: true,
    });
  }
  return tokenRows;
}

interface KpiItem {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

export const TurnMetricsBar = memo(function TurnMetricsBar({
  message,
  modelInfo,
  modelId,
  modelLabel,
  modelBrand,
}: TurnMetricsBarProps) {
  const { t } = useTranslation();

  const summary = useMemo(
    () => computeTurnMetricsSummary(message, modelInfo),
    [message, modelInfo],
  );

  if (!summary?.hasAnyMetric) {
    return null;
  }

  const inlineItems: { readonly key: string; readonly node: ReactNode }[] = [];
  if (summary.durationMs !== undefined) {
    inlineItems.push({
      key: "duration",
      node: formatTurnDuration(summary.durationMs),
    });
  }
  if (summary.totalTokens > 0 || summary.cacheReadTokens > 0) {
    // Prefer the single-step peak: summing every model call's upstream makes
    // a multi-step turn look like one huge request.
    const upstreamHeadline =
      summary.peakUpstreamTokens ?? summary.upstreamTokens;
    const upstreamAria =
      summary.peakUpstreamTokens !== undefined
        ? t("stream.metrics.peakUpstreamAria")
        : t("stream.metrics.upstreamTotal");
    inlineItems.push({
      key: "tokens",
      node: (
        <span className="inline-flex items-center gap-1">
          <span>
            <span role="img" aria-label={upstreamAria} className="opacity-65">
              ↑
            </span>
            {formatTokenCount(upstreamHeadline)}
          </span>
          <span>
            <span
              role="img"
              aria-label={t("stream.metrics.outputTotalAria")}
              className="opacity-65"
            >
              ↓
            </span>
            {formatTokenCount(summary.outputTokens)}
          </span>
        </span>
      ),
    });
    if (summary.steps > 1) {
      inlineItems.push({
        key: "steps",
        node: t("stream.metrics.stepsBadge", { count: summary.steps }),
      });
    }
  } else if (summary.cost) {
    inlineItems.push({
      key: "cost",
      node: formatTurnCost(summary.cost.usd),
    });
  }

  if (inlineItems.length === 0) {
    return null;
  }

  // Top KPI strip (up to 3 headline metrics)
  const kpis: KpiItem[] = [];
  if (summary.durationMs !== undefined) {
    kpis.push({
      key: "duration",
      label: t("stream.metrics.duration"),
      value: formatTurnDuration(summary.durationMs),
    });
  }
  if (summary.tokensPerSecond !== undefined) {
    kpis.push({
      key: "speed",
      label: t("stream.metrics.speed"),
      value: formatTokensPerSecond(summary.tokensPerSecond),
    });
  }
  if (summary.cost) {
    kpis.push({
      key: "cost",
      label: t("stream.metrics.cost"),
      value: formatTurnCost(summary.cost.usd),
    });
  } else if (summary.allTokensTotal > 0) {
    kpis.push({
      key: "tokens",
      label: t("stream.metrics.totalTokens"),
      value: formatTokenCount(summary.allTokensTotal),
    });
  }

  // 4-phase non-overlapping timing breakdown
  const timingPhases: TimingPhase[] = [];
  if (summary.ttftMs !== undefined && summary.ttftMs > 0) {
    timingPhases.push({
      key: "ttft",
      label: t("stream.metrics.ttft"),
      ms: summary.ttftMs,
      barClass: "bg-[var(--fg-subtle)]/35",
      dotClass: "bg-[var(--fg-subtle)]/55",
    });
  }
  if (summary.thinkingDurationMs !== undefined && summary.thinkingDurationMs > 0) {
    timingPhases.push({
      key: "thinking",
      label: t("stream.metrics.thinkingTime"),
      ms: summary.thinkingDurationMs,
      barClass: "bg-[var(--tone-mcp)]",
      dotClass: "bg-[var(--tone-mcp)]",
    });
  }
  if (summary.generationDurationMs !== undefined && summary.generationDurationMs > 0) {
    timingPhases.push({
      key: "generation",
      label: t("stream.metrics.generationTime"),
      ms: summary.generationDurationMs,
      barClass: "bg-[var(--tone-read)]",
      dotClass: "bg-[var(--tone-read)]",
    });
  }
  if (summary.toolDurationMs !== undefined && summary.toolDurationMs > 0) {
    timingPhases.push({
      key: "tools",
      label: t("stream.metrics.toolTime"),
      ms: summary.toolDurationMs,
      barClass: "bg-[var(--tone-bash)]",
      dotClass: "bg-[var(--tone-bash)]",
    });
  }
  const timingBarTotal = timingPhases.reduce((acc, p) => acc + p.ms, 0);

  const tokenRows = buildTurnTokenRows(summary, t);

  const execParts: string[] = [];
  if (summary.steps > 1) {
    execParts.push(t("stream.metrics.stepsCount", { count: summary.steps }));
  }
  if (summary.toolCallCount > 0) {
    execParts.push(
      t("stream.metrics.toolsCount", { count: summary.toolCallCount }),
    );
  }
  if (summary.changedFileCount > 0) {
    execParts.push(
      t("stream.metrics.filesCount", { count: summary.changedFileCount }),
    );
  }

  const hasContextOrFooter =
    summary.contextTokens !== undefined ||
    execParts.length > 0 ||
    Boolean(summary.cost?.estimated);

  const contextBarTone =
    summary.contextPercent !== undefined && summary.contextPercent >= 90
      ? "bg-[var(--danger)]"
      : summary.contextPercent !== undefined && summary.contextPercent >= 75
        ? "bg-[var(--warning)]"
        : "bg-[var(--tone-read)]";

  return (
    <Tooltip
      rich
      touchPopover
      side="top"
      align="start"
      contentClassName="w-[320px] max-w-[calc(100vw-24px)] p-3"
      content={
        <div className="space-y-2.5">
          {/* Header */}
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 whitespace-nowrap text-[11.5px] font-medium text-[var(--fg)]">
              {t("stream.metrics.title")}
            </span>
            {modelLabel && (
              <ModelIdentityLabel
                model={modelId}
                name={modelLabel}
                brand={modelBrand}
                effort={message.turnMetrics?.thinkingLevel}
                iconSize={12}
                hideVendor
                className="whitespace-nowrap text-[10.5px] text-[var(--fg-subtle)]"
              />
            )}
          </div>

          {/* Headline KPI strip */}
          {kpis.length > 0 && (
            <div
              className="grid gap-2 border-t border-[var(--border)] pt-2"
              style={{
                gridTemplateColumns: `repeat(${kpis.length}, minmax(0, 1fr))`,
              }}
            >
              {kpis.map((kpi) => (
                <div key={kpi.key} className="min-w-0">
                  <div className="text-[10.5px] leading-3.5 text-[var(--fg-subtle)]">
                    {kpi.label}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[12.5px] font-medium leading-4 text-[var(--fg)] tabular-nums">
                    {kpi.value}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Timing breakdown + proportional bar */}
          {timingPhases.length > 0 && (
            <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
              {timingPhases.length > 1 && timingBarTotal > 0 && (
                <div className="flex h-[4px] w-full gap-px overflow-hidden rounded-full bg-[var(--hover)]">
                  {timingPhases.map((phase) => (
                    <div
                      key={phase.key}
                      className={`h-full first:rounded-l-full last:rounded-r-full ${phase.barClass}`}
                      style={{
                        width: `${Math.max(2, (phase.ms / timingBarTotal) * 100)}%`,
                      }}
                    />
                  ))}
                </div>
              )}
              <div className="space-y-1">
                {timingPhases.map((phase) => (
                  <div
                    key={phase.key}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--fg-subtle)]">
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${phase.dotClass}`}
                      />
                      <span>{phase.label}</span>
                    </span>
                    <span className="font-mono text-[11px] text-[var(--fg)] tabular-nums">
                      {formatTurnDuration(phase.ms)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Token breakdown */}
          {tokenRows.length > 0 && (
            <div className="space-y-1 border-t border-[var(--border)] pt-2">
              {tokenRows.map((row) => (
                <div
                  key={row.label}
                  className="flex items-center justify-between gap-3"
                >
                  <span
                    className={
                      row.emphasized
                        ? "inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--fg-muted)]"
                        : "inline-flex items-center gap-1.5 text-[11.5px] text-[var(--fg-subtle)]"
                    }
                  >
                    <span>{row.label}</span>
                    {row.badge && (
                      <span className="rounded-[4px] bg-[var(--hover)] px-1 py-px font-mono text-[10.5px] leading-3 text-[var(--fg-muted)] tabular-nums">
                        {row.badge}
                      </span>
                    )}
                  </span>
                  <span
                    className={
                      row.emphasized
                        ? "font-mono text-[11px] font-medium text-[var(--fg)] tabular-nums"
                        : "font-mono text-[11px] text-[var(--fg)] tabular-nums"
                    }
                  >
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Context & execution footer */}
          {hasContextOrFooter && (
            <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
              {summary.contextTokens !== undefined && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[11.5px] text-[var(--fg-subtle)]">
                      {t("stream.metrics.context")}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--fg)] tabular-nums">
                      {summary.contextWindow !== undefined &&
                      summary.contextPercent !== undefined
                        ? `${formatTokenCount(summary.contextTokens)} / ${formatTokenCount(summary.contextWindow)} · ${summary.contextPercent}%`
                        : formatTokenCount(summary.contextTokens)}
                    </span>
                  </div>
                  {summary.contextPercent !== undefined && (
                    <div className="h-[3px] w-full overflow-hidden rounded-full bg-[var(--hover)]">
                      <div
                        className={`h-full rounded-full ${contextBarTone}`}
                        style={{
                          width: `${Math.max(2, summary.contextPercent)}%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              )}

              {(execParts.length > 0 || summary.cost?.estimated) && (
                <div className="flex items-center justify-between gap-2 pt-0.5 text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                  <span className="min-w-0 truncate">
                    {execParts.join(" · ")}
                  </span>
                  {summary.cost?.estimated && (
                    <span className="shrink-0 opacity-75">
                      {t("stream.metrics.estimatedNote")}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      }
    >
      <span
        data-testid="turn-metrics-bar"
        className="inline-flex min-w-0 cursor-default items-center gap-1.5 truncate rounded-[5px] px-1 py-0.5 text-[11.5px] leading-4 text-[var(--fg-subtle)] tabular-nums select-none transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
      >
        {inlineItems.map((item, idx) => (
          <span
            key={item.key}
            className="inline-flex shrink-0 items-center gap-1.5"
          >
            {idx > 0 && <span className="opacity-40">·</span>}
            <span>{item.node}</span>
          </span>
        ))}
      </span>
    </Tooltip>
  );
});
