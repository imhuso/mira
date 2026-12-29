import {
  DEFAULT_USAGE_LIMIT,
  DEFAULT_USAGE_RANGE,
  USAGE_RANGES,
  formatTokenCount,
  type UsageDayBucket,
  type UsageOverview,
  type UsageRange,
  type UsageTotals,
} from "@mira/ui-api";
import { RefreshCw } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  fetchUsageOverview,
  formatProjectLabel,
  formatUsageCostLabel,
} from "../../lib/usage-client.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { SettingsCard, SettingsNotice, SettingsSection } from "./settings-layout.tsx";

const BACKFILL_POLL_MS = 1_500;

function formatBreakdownParts(
  totals: UsageTotals,
  t: ReturnType<typeof useTranslation>["t"],
  language: string,
): string[] {
  const parts: string[] = [];
  if (totals.inputTokens > 0) {
    parts.push(
      t("settings.usage.breakdown.input", {
        count: formatTokenCount(totals.inputTokens, language),
      }),
    );
  }
  if (totals.outputTokens > 0) {
    parts.push(
      t("settings.usage.breakdown.output", {
        count: formatTokenCount(totals.outputTokens, language),
      }),
    );
  }
  if (totals.cacheReadTokens > 0) {
    parts.push(
      t("settings.usage.breakdown.cacheRead", {
        count: formatTokenCount(totals.cacheReadTokens, language),
      }),
    );
  }
  if (totals.cacheWriteTokens > 0) {
    parts.push(
      t("settings.usage.breakdown.cacheWrite", {
        count: formatTokenCount(totals.cacheWriteTokens, language),
      }),
    );
  }
  if (totals.reasoningTokens > 0) {
    parts.push(
      t("settings.usage.breakdown.reasoning", {
        count: formatTokenCount(totals.reasoningTokens, language),
      }),
    );
  }
  if (totals.backgroundEvents > 0) {
    parts.push(
      t("settings.usage.breakdown.background", {
        count: totals.backgroundEvents,
      }),
    );
  }
  return parts;
}

function DailyUsageChart({
  days,
  language,
}: {
  readonly days: readonly UsageDayBucket[];
  readonly language: string;
}) {
  const { t } = useTranslation();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const maxTokens = Math.max(1, ...days.map((d) => d.totalTokens));

  const focusSiblingBar = (
    e: KeyboardEvent<HTMLButtonElement>,
    nextIdx: number,
  ) => {
    const parent = e.currentTarget.parentElement;
    if (!parent) return;
    const buttons = parent.querySelectorAll<HTMLButtonElement>("button[data-day-idx]");
    buttons[nextIdx]?.focus();
  };

  const firstDay = days[0]?.day ?? "";
  const lastDay = days.at(-1)?.day ?? "";

  return (
    <div className="space-y-2">
      <div
        role="group"
        aria-label={t("settings.usage.daily.title")}
        className="flex h-[112px] w-full items-end gap-[2px] border-b border-[var(--border)] pb-1"
      >
        {days.map((day, idx) => {
          const hasData = day.eventsCount > 0 && day.totalTokens > 0;
          const barPct = hasData
            ? Math.max(8, Math.round((day.totalTokens / maxTokens) * 100))
            : 2;
          const isHovered = hoveredIdx === idx;
          const dimmed = hoveredIdx !== null && !isHovered;
          const costLabel = hasData
            ? formatUsageCostLabel(day, t, language)
            : t("settings.usage.daily.noActivity");
          const unpricedShare =
            day.totalTokens > 0 ? day.unpricedTokens / day.totalTokens : 0;
          const tooltipCard = (
            <div className="space-y-1 text-[11.5px]">
              <div className="font-medium tabular-nums text-[var(--fg)]">{day.day}</div>
              {hasData ? (
                <>
                  <div className="tabular-nums text-[var(--fg)]">
                    {formatTokenCount(day.totalTokens, language)} {t("settings.usage.tokensUnit")}
                  </div>
                  <div className="tabular-nums text-[var(--fg-muted)]">{costLabel}</div>
                  {day.inputTokens > 0 && (
                    <div className="tabular-nums text-[var(--fg-subtle)]">
                      {t("settings.usage.breakdown.input", {
                        count: formatTokenCount(day.inputTokens, language),
                      })}
                    </div>
                  )}
                  {day.outputTokens > 0 && (
                    <div className="tabular-nums text-[var(--fg-subtle)]">
                      {t("settings.usage.breakdown.output", {
                        count: formatTokenCount(day.outputTokens, language),
                      })}
                    </div>
                  )}
                </>
              ) : (
                <div className="text-[var(--fg-subtle)]">
                  {t("settings.usage.daily.noActivity")}
                </div>
              )}
            </div>
          );

          return (
            <Tooltip key={day.day} side="top" rich content={tooltipCard}>
              <button
                type="button"
                data-day-idx={idx}
                aria-label={`${day.day}: ${hasData ? `${formatTokenCount(day.totalTokens, language)} ${t("settings.usage.tokensUnit")}, ${costLabel}` : t("settings.usage.daily.noActivity")}`}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                onFocus={() => setHoveredIdx(idx)}
                onBlur={() => setHoveredIdx(null)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                    e.preventDefault();
                    const next = Math.min(days.length - 1, idx + 1);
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
                  "flex h-full min-w-[4px] flex-1 cursor-pointer items-end justify-center rounded-t-[4px] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                  dimmed && "opacity-45",
                )}
              >
                <span
                  style={{ height: `${barPct}%` }}
                  className="flex w-full max-w-[28px] flex-col overflow-hidden rounded-t-[3px] transition-[height,opacity] duration-[160ms]"
                >
                  {hasData ? (
                    <>
                      {unpricedShare > 0 && (
                        <span
                          style={{
                            height: `${Math.max(12, Math.round(unpricedShare * 100))}%`,
                            backgroundColor: "var(--warning)",
                            opacity: 0.78,
                          }}
                          className="w-full shrink-0"
                        />
                      )}
                      <span
                        style={{
                          backgroundColor: isHovered ? "var(--brand)" : "var(--c1)",
                          opacity: isHovered ? 1 : 0.82,
                        }}
                        className="w-full flex-1"
                      />
                    </>
                  ) : (
                    <span className="h-full w-full bg-[var(--border)]" />
                  )}
                </span>
              </button>
            </Tooltip>
          );
        })}
      </div>
      <div className="flex items-center justify-between text-[11px] tabular-nums text-[var(--fg-subtle)]">
        <span>{firstDay}</span>
        {lastDay !== firstDay && <span>{lastDay}</span>}
      </div>
    </div>
  );
}

function ProportionBar({
  value,
  max,
  colorVar,
}: {
  readonly value: number;
  readonly max: number;
  readonly colorVar: string;
}) {
  const pct = max > 0 && value > 0 ? Math.max(3, Math.round((value / max) * 100)) : 0;
  return (
    <div
      aria-hidden="true"
      className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--hover)]"
    >
      <div
        className="h-full rounded-full"
        style={{ width: `${pct}%`, backgroundColor: colorVar }}
      />
    </div>
  );
}

export function UsageSettingsTab() {
  const { t, i18n } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const selectSession = useSessionStore((s) => s.selectSession);
  const closeSettings = useSettingsStore((s) => s.closeSettings);

  const [range, setRange] = useState<UsageRange>(DEFAULT_USAGE_RANGE);
  const [overview, setOverview] = useState<UsageOverview | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const load = useCallback(
    async (nextRange: UsageRange) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      try {
        const result = await fetchUsageOverview(nextRange, DEFAULT_USAGE_LIMIT);
        if (seq !== requestSeqRef.current) return;
        setOverview(result);
        setError(null);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(formatUserError(err, t));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [t],
  );

  useEffect(() => {
    if (!connected) return;
    void load(range);
  }, [connected, range, load]);

  useEffect(() => {
    if (!connected || !overview || overview.backfill.done) return;
    const timer = window.setInterval(() => {
      void load(range);
    }, BACKFILL_POLL_MS);
    return () => window.clearInterval(timer);
  }, [connected, overview, range, load]);

  const rangeOptions = USAGE_RANGES.map((value) => ({
    value,
    label: t(`settings.usage.range.${value}`),
  }));

  const breakdownParts = overview
    ? formatBreakdownParts(overview.totals, t, i18n.language)
    : [];
  const hasUnpriced =
    overview !== null &&
    (overview.totals.unpricedTokens > 0 || overview.totals.unpricedEvents > 0);
  const maxProjectTokens = Math.max(
    0,
    ...(overview?.projects.map((p) => p.totalTokens) ?? [0]),
  );
  const maxModelTokens = Math.max(
    0,
    ...(overview?.models.map((m) => m.totalTokens) ?? [0]),
  );
  const maxSessionTokens = Math.max(
    0,
    ...(overview?.sessions.map((s) => s.totalTokens) ?? [0]),
  );

  const completenessText =
    overview === null
      ? ""
      : overview.earliestDataDay && overview.earliestDataDay < overview.completeSinceDay
        ? t("settings.usage.completeSinceWithHistory", {
            completeDay: overview.completeSinceDay,
            earliestDay: overview.earliestDataDay,
          })
        : t("settings.usage.completeSince", {
            completeDay: overview.completeSinceDay,
          });

  return (
    <div className="space-y-5">
      {!connected && <SettingsNotice message={t("settings.usage.offline")} />}

      <SettingsSection
        id="usage.overview"
        title={t("settings.usage.overview.title")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              value={range}
              onValueChange={setRange}
              options={rangeOptions}
              size="sm"
              ariaLabel={t("settings.usage.rangeLabel")}
            />
            <Button
              variant="secondary"
              size="sm"
              className="touch-target"
              disabled={!connected || loading}
              onClick={() => void load(range)}
              aria-label={t("settings.usage.refresh")}
            >
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              <span className="hidden sm:inline">{t("settings.usage.refresh")}</span>
            </Button>
          </div>
        }
      >
        {error && (
          <SettingsNotice
            message={error}
            onRetry={() => void load(range)}
          />
        )}

        {connected && !overview && !error && (
          <SettingsCard>
            <ListSkeleton rows={4} />
          </SettingsCard>
        )}

        {overview && (
          <SettingsCard className="space-y-3 px-4 py-3.5">
            {!overview.backfill.done && (
              <div
                role="status"
                className="rounded-[8px] border border-[var(--border)] bg-[var(--hover)] px-3 py-2 text-[12px] text-[var(--fg-muted)]"
              >
                {t("settings.usage.backfillRunning", {
                  percent: Math.floor(overview.backfill.progress * 100),
                })}
              </div>
            )}

            <dl className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
              <div className="flex flex-wrap items-baseline gap-2">
                <dd className="text-[22px] font-semibold tabular-nums text-[var(--fg)]">
                  {formatTokenCount(overview.totals.totalTokens, i18n.language)}
                </dd>
                <dt className="text-[12px] text-[var(--fg-muted)]">
                  {t("settings.usage.tokensUnit")}
                </dt>
              </div>
              <div className="flex flex-wrap items-baseline gap-2 text-[13px]">
                <dt className="text-[var(--fg-muted)]">
                  {t("settings.usage.costLabel")}
                </dt>
                <dd className="font-medium tabular-nums text-[var(--fg)]">
                  {formatUsageCostLabel(overview.totals, t, i18n.language)}
                </dd>
                {hasUnpriced && (
                  <Badge variant="warning">
                    {t(
                      overview.totals.knownCostUsd > 0
                        ? "settings.usage.unpricedBadge"
                        : "settings.usage.noPriceBadge",
                    )}
                  </Badge>
                )}
              </div>
            </dl>

            {overview.totals.eventsCount === 0 ? (
              <p className="text-[12.5px] text-[var(--fg-subtle)]">
                {t("settings.usage.empty")}
              </p>
            ) : (
              breakdownParts.length > 0 && (
                <p className="text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                  {breakdownParts.join(" · ")}
                </p>
              )
            )}

            <p className="border-t border-[var(--border)] pt-2 text-[11.5px] text-[var(--fg-subtle)]">
              {completenessText}
              {" · "}
              {t("settings.usage.timezoneNote", { timezone: overview.timezone })}
              {" · "}
              {t("settings.usage.localOnly")}
            </p>
          </SettingsCard>
        )}
      </SettingsSection>

      {overview && overview.totals.eventsCount > 0 && (
        <>
          <SettingsSection
            id="usage.days"
            title={t("settings.usage.daily.title")}
          >
            <SettingsCard className="px-4 py-3.5">
              <DailyUsageChart days={overview.days} language={i18n.language} />
              {hasUnpriced && (
                <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
                  <span
                    aria-hidden="true"
                    className="inline-block size-2 rounded-full"
                    style={{ backgroundColor: "var(--warning)" }}
                  />
                  <span>{t("settings.usage.daily.unpricedLegend")}</span>
                </div>
              )}
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            id="usage.projects"
            title={t("settings.usage.projects.title")}
            actions={
              overview.totalProjectCount > overview.projects.length ? (
                <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
                  {t("settings.usage.showingTop", {
                    shown: overview.projects.length,
                    total: overview.totalProjectCount,
                  })}
                </span>
              ) : undefined
            }
          >
            <SettingsCard>
              <ul>
                {overview.projects.map((project) => {
                  const key = project.projectCwd || "__none__";
                  const label = formatProjectLabel(
                    project.projectCwd,
                    t("settings.usage.projects.none"),
                  );
                  return (
                    <li
                      key={key}
                      className="space-y-1.5 border-t border-[var(--border)] px-4 py-2.5 first:border-t-0"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                        <div className="min-w-0 flex-1">
                          {project.projectCwd ? (
                            <Tooltip content={project.projectCwd}>
                              <div className="truncate text-[13px] font-medium text-[var(--fg)]">
                                {label}
                              </div>
                            </Tooltip>
                          ) : (
                            <div className="truncate text-[13px] font-medium text-[var(--fg)]">
                              {label}
                            </div>
                          )}
                          {project.projectCwd && project.projectCwd !== label && (
                            <div className="truncate text-[11px] text-[var(--fg-subtle)]">
                              {project.projectCwd}
                            </div>
                          )}
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-[12.5px] font-medium text-[var(--fg)]">
                            {formatTokenCount(project.totalTokens, i18n.language)}
                          </div>
                          <div className="text-[11px] text-[var(--fg-muted)]">
                            {formatUsageCostLabel(project, t, i18n.language)}
                          </div>
                        </div>
                      </div>
                      <ProportionBar
                        value={project.totalTokens}
                        max={maxProjectTokens}
                        colorVar="var(--c1)"
                      />
                    </li>
                  );
                })}
              </ul>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            id="usage.models"
            title={t("settings.usage.models.title")}
            actions={
              overview.totalModelCount > overview.models.length ? (
                <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
                  {t("settings.usage.showingTop", {
                    shown: overview.models.length,
                    total: overview.totalModelCount,
                  })}
                </span>
              ) : undefined
            }
          >
            <SettingsCard>
              <ul>
                {overview.models.map((item) => (
                  <li
                    key={`${item.modelSource}\0${item.model}`}
                    className="space-y-1.5 border-t border-[var(--border)] px-4 py-2.5 first:border-t-0"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-[var(--fg)]">
                          {item.model}
                        </div>
                        <div className="truncate text-[11px] text-[var(--fg-subtle)]">
                          {item.modelSource}
                        </div>
                      </div>
                      <div className="shrink-0 text-right tabular-nums">
                        <div className="text-[12.5px] font-medium text-[var(--fg)]">
                          {formatTokenCount(item.totalTokens, i18n.language)}
                        </div>
                        <div className="text-[11px] text-[var(--fg-muted)]">
                          {formatUsageCostLabel(item, t, i18n.language)}
                        </div>
                      </div>
                    </div>
                    <ProportionBar
                      value={item.totalTokens}
                      max={maxModelTokens}
                      colorVar="var(--c3)"
                    />
                  </li>
                ))}
              </ul>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            id="usage.sessions"
            title={t("settings.usage.sessions.title")}
            actions={
              overview.totalSessionCount > overview.sessions.length ? (
                <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
                  {t("settings.usage.showingTop", {
                    shown: overview.sessions.length,
                    total: overview.totalSessionCount,
                  })}
                </span>
              ) : undefined
            }
          >
            <SettingsCard>
              <ul>
                {overview.sessions.map((row) => {
                  const title =
                    row.title ||
                    (row.deleted
                      ? t("settings.usage.deletedThread")
                      : row.sessionId);
                  const projectLabel = row.projectCwd
                    ? formatProjectLabel(row.projectCwd, "")
                    : "";
                  const content = (
                    <div className="w-full space-y-1.5 text-left">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-[var(--fg)]">
                              {title}
                            </span>
                            {row.deleted && (
                              <Badge variant="muted">
                                {t("settings.usage.deletedBadge")}
                              </Badge>
                            )}
                          </div>
                          {projectLabel && (
                            <div className="truncate text-[11px] text-[var(--fg-subtle)]">
                              {projectLabel}
                            </div>
                          )}
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-[12.5px] font-medium text-[var(--fg)]">
                            {formatTokenCount(row.totalTokens, i18n.language)}
                          </div>
                          <div className="text-[11px] text-[var(--fg-muted)]">
                            {formatUsageCostLabel(row, t, i18n.language)}
                          </div>
                        </div>
                      </div>
                      <ProportionBar
                        value={row.totalTokens}
                        max={maxSessionTokens}
                        colorVar="var(--c2)"
                      />
                    </div>
                  );

                  return (
                    <li
                      key={row.sessionId}
                      className="border-t border-[var(--border)] first:border-t-0"
                    >
                      {row.deleted ? (
                        <div className="px-4 py-2.5 opacity-80">{content}</div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            selectSession(row.sessionId);
                            closeSettings();
                          }}
                          className="w-full cursor-pointer px-4 py-2.5 transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]"
                        >
                          {content}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </SettingsCard>
          </SettingsSection>
        </>
      )}
    </div>
  );
}
