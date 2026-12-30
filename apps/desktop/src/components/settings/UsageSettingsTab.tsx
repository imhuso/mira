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
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  fetchUsageOverview,
  formatProjectLabel,
  formatUnpricedNote,
  formatUsageCostFigure,
  formatUsageCostLabel,
} from "../../lib/usage-client.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { Badge } from "../ui/badge.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { SettingsCard, SettingsNotice, SettingsSection } from "./settings-layout.tsx";

const BACKFILL_POLL_MS = 1_500;
const MAX_DATE_TICKS = 5;

const RANKINGS = ["models", "projects", "sessions"] as const;
type Ranking = (typeof RANKINGS)[number];

/** Grid of the four figures: 2×2 when narrow, one row otherwise; the gap draws the dividers. */
const FIGURE_GRID = "grid grid-cols-2 gap-px bg-[var(--border)] @[520px]:grid-cols-4";

function FigureGrid({
  figures,
}: {
  readonly figures: readonly {
    readonly label: string;
    readonly value: string;
    readonly notes: readonly (string | null)[];
  }[];
}) {
  return (
    <dl className={FIGURE_GRID}>
      {figures.map((figure) => (
        <div
          key={figure.label}
          className="flex min-w-0 flex-col bg-[var(--surface-raised)] px-4 py-3"
        >
          <dt className="order-2 text-[12px] text-[var(--fg-muted)]">{figure.label}</dt>
          <dd className="order-1 text-[22px] font-semibold tabular-nums text-[var(--fg)]">
            {figure.value}
          </dd>
          <dd className="order-3 min-h-[16px] text-[11px] tabular-nums text-[var(--fg-subtle)]">
            {figure.notes.filter(Boolean).join(" · ")}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Figures({ totals }: { readonly totals: UsageTotals }) {
  const { t, i18n } = useTranslation();
  const count = (value: number) => formatTokenCount(value, i18n.language);
  const note = (key: string, value: number) =>
    value > 0 ? t(`settings.usage.breakdown.${key}`, { count: count(value) }) : null;
  const promptTokens = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
  const unpriced = formatUnpricedNote(totals, t, i18n.language);

  return (
    <FigureGrid
      figures={[
        {
          label: t("settings.usage.figures.totalTokens"),
          value: count(totals.totalTokens),
          notes: [
            note("input", totals.inputTokens),
            note("output", totals.outputTokens),
            note("reasoning", totals.reasoningTokens),
          ],
        },
        {
          label: t("settings.usage.figures.cacheRead"),
          value: count(totals.cacheReadTokens),
          notes: [
            promptTokens > 0 && totals.cacheReadTokens > 0
              ? t("settings.usage.figures.hitRate", {
                  percent: Math.round((totals.cacheReadTokens / promptTokens) * 100),
                })
              : null,
          ],
        },
        {
          label: t("settings.usage.figures.cost"),
          value: formatUsageCostFigure(totals, t),
          // With no known price at all, the figure itself already says so.
          notes: [
            unpriced && totals.knownCostUsd > 0
              ? t("settings.usage.figures.alsoUnpriced", { note: unpriced })
              : null,
          ],
        },
        {
          label: t("settings.usage.figures.calls"),
          value: String(totals.eventsCount),
          notes: [
            totals.backgroundEvents > 0
              ? t("settings.usage.figures.background", { count: totals.backgroundEvents })
              : null,
          ],
        },
      ]}
    />
  );
}

function FiguresSkeleton() {
  return (
    <div role="status" aria-busy="true" className={cn("ui-fade-in", FIGURE_GRID)}>
      {Array.from({ length: 4 }, (_, idx) => (
        <div key={idx} className="space-y-2 bg-[var(--surface-raised)] px-4 py-3">
          <Skeleton className="h-6 w-20" />
          <Skeleton className="h-3 w-14" />
          <Skeleton className="h-3 w-24" />
        </div>
      ))}
    </div>
  );
}

function dateTickIndexes(length: number): ReadonlySet<number> {
  // A week fits every date; longer ranges get evenly spaced ones.
  const count = length <= 7 ? length : MAX_DATE_TICKS;
  return new Set(
    Array.from({ length: count }, (_, i) =>
      Math.round((i * (length - 1)) / Math.max(1, count - 1)),
    ),
  );
}

function DailyUsageChart({ days }: { readonly days: readonly UsageDayBucket[] }) {
  const { t, i18n } = useTranslation();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const peak = days.reduce((max, d) => Math.max(max, d.totalTokens), 0);
  const ticks = dateTickIndexes(days.length);
  const count = (value: number) => formatTokenCount(value, i18n.language);

  const moveFocus = (e: KeyboardEvent<HTMLButtonElement>, nextIdx: number) => {
    e.preventDefault();
    setHoveredIdx(nextIdx);
    e.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>("button[data-day-idx]")
      [nextIdx]?.focus();
  };

  return (
    <div className="space-y-2">
      <div className="text-right text-[11px] tabular-nums text-[var(--fg-subtle)]">
        {t("settings.usage.daily.peak", { count: count(peak) })}
      </div>
      <div
        role="group"
        aria-label={t("settings.usage.daily.title")}
        className="flex h-[96px] w-full items-end gap-[2px] border-b border-[var(--border)]"
      >
        {days.map((day, idx) => {
          const hasData = day.eventsCount > 0 && day.totalTokens > 0;
          const barPct = hasData ? Math.max(6, Math.round((day.totalTokens / peak) * 100)) : 2;
          const dimmed = hoveredIdx !== null && hoveredIdx !== idx;
          const costLabel = hasData ? formatUsageCostLabel(day, t, i18n.language) : "";
          const tooltipCard = (
            <div className="space-y-1 text-[11.5px] tabular-nums">
              <div className="font-medium text-[var(--fg)]">{day.day}</div>
              {hasData ? (
                <>
                  <div className="text-[var(--fg)]">
                    {count(day.totalTokens)} {t("settings.usage.tokensUnit")}
                  </div>
                  <div className="text-[var(--fg-muted)]">{costLabel}</div>
                  {(["input", "output", "cacheRead", "cacheWrite"] as const).map((key) => {
                    const value = day[`${key}Tokens`];
                    return value > 0 ? (
                      <div key={key} className="text-[var(--fg-subtle)]">
                        {t(`settings.usage.breakdown.${key}`, { count: count(value) })}
                      </div>
                    ) : null;
                  })}
                </>
              ) : (
                <div className="text-[var(--fg-subtle)]">{t("settings.usage.daily.noActivity")}</div>
              )}
            </div>
          );

          return (
            <Tooltip key={day.day} side="top" rich content={tooltipCard}>
              <button
                type="button"
                data-day-idx={idx}
                aria-label={`${day.day}: ${hasData ? `${count(day.totalTokens)} ${t("settings.usage.tokensUnit")}, ${costLabel}` : t("settings.usage.daily.noActivity")}`}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                onFocus={() => setHoveredIdx(idx)}
                onBlur={() => setHoveredIdx(null)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                    moveFocus(e, Math.min(days.length - 1, idx + 1));
                  } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                    moveFocus(e, Math.max(0, idx - 1));
                  }
                }}
                className={cn(
                  "flex h-full min-w-0 flex-1 cursor-pointer items-end justify-center rounded-t-[4px] transition-[background-color,opacity] duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                  dimmed && "opacity-50",
                )}
              >
                <span
                  style={{ height: `${barPct}%` }}
                  className="flex w-3/5 max-w-[20px] flex-col overflow-hidden rounded-t-[3px] transition-[height] duration-[160ms]"
                >
                  {hasData ? (
                    <>
                      {/* Output stacked on the input side, told apart by strength only. */}
                      <span
                        style={{ height: `${(day.outputTokens / day.totalTokens) * 100}%` }}
                        className="w-full shrink-0 bg-[var(--c1)]"
                      />
                      <span className="w-full flex-1 bg-[var(--c1)] opacity-45" />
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
      <div
        aria-hidden="true"
        className="flex h-4 gap-[2px] text-[11px] tabular-nums text-[var(--fg-subtle)]"
      >
        {days.map((day, idx) => (
          <span
            key={day.day}
            className={cn(
              "flex min-w-0 flex-1 justify-center whitespace-nowrap",
              idx === 0 && "justify-start",
              idx === days.length - 1 && "justify-end",
            )}
          >
            {ticks.has(idx) ? day.day.slice(5) : null}
          </span>
        ))}
      </div>
    </div>
  );
}

const ROW_CLASS =
  "grid w-full grid-cols-[minmax(0,1fr)_64px_88px] items-center gap-x-3 gap-y-1.5 px-4 py-2 text-left @[520px]:grid-cols-[minmax(0,1fr)_140px_64px_88px]";

const ROW_DIVIDER = "border-t border-[var(--border)] first:border-t-0";

/** One ranked entry; the fixed columns keep bars and figures aligned across rows. */
function RankingCells({
  name,
  detail,
  totals,
  allTokens,
}: {
  readonly name: ReactNode;
  readonly detail: readonly string[];
  readonly totals: UsageTotals;
  readonly allTokens: number;
}) {
  const { t, i18n } = useTranslation();
  const share = allTokens > 0 ? (totals.totalTokens / allTokens) * 100 : 0;
  // With no known price at all, the cost column already says so.
  const unpriced =
    totals.knownCostUsd > 0 ? formatUnpricedNote(totals, t, i18n.language) : null;
  const subline = [...detail, unpriced].filter(Boolean).join(" · ");
  return (
    <>
      <span className="block min-w-0">
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-[var(--fg)]">
          {name}
        </span>
        {subline && (
          <span className="block text-[11px] text-[var(--fg-subtle)]">{subline}</span>
        )}
      </span>
      <span
        aria-hidden="true"
        className="order-last col-span-full block h-1 overflow-hidden rounded-full bg-[var(--hover)] @[520px]:order-none @[520px]:col-span-1"
      >
        <span
          className="block h-full rounded-full bg-[var(--c1)]"
          style={{ width: `${share}%` }}
        />
      </span>
      <span className="text-right text-[12.5px] font-medium tabular-nums text-[var(--fg)]">
        {formatTokenCount(totals.totalTokens, i18n.language)}
      </span>
      <span className="text-right text-[12px] tabular-nums text-[var(--fg-muted)]">
        {formatUsageCostFigure(totals, t)}
      </span>
    </>
  );
}

function RankingCard({
  overview,
  ranking,
  onRankingChange,
}: {
  readonly overview: UsageOverview;
  readonly ranking: Ranking;
  readonly onRankingChange: (next: Ranking) => void;
}) {
  const { t } = useTranslation();
  const selectSession = useSessionStore((s) => s.selectSession);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const allTokens = overview.totals.totalTokens;
  const total = {
    models: overview.totalModelCount,
    projects: overview.totalProjectCount,
    sessions: overview.totalSessionCount,
  }[ranking];
  const shown = overview[ranking].length;

  return (
    <SettingsCard className="@container">
      <Tabs value={ranking} onValueChange={(value) => onRankingChange(value as Ranking)}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-3 py-2">
          <TabsList aria-label={t("settings.usage.ranking.label")}>
            {RANKINGS.map((value) => (
              <TabsTrigger key={value} value={value} data-setting-id={`usage.${value}`}>
                {t(`settings.usage.ranking.${value}`)}
              </TabsTrigger>
            ))}
          </TabsList>
          {total > shown && (
            <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {t("settings.usage.showingTop", { shown, total })}
            </span>
          )}
        </div>

        <TabsContent value="models">
          <ul>
            {overview.models.map((item) => (
              <li key={`${item.modelSource}\0${item.model}`} className={cn(ROW_CLASS, ROW_DIVIDER)}>
                <RankingCells
                  name={<span className="truncate">{item.model}</span>}
                  detail={[
                    item.modelSource,
                    t("settings.usage.ranking.threadCount", { count: item.sessionCount }),
                  ]}
                  totals={item}
                  allTokens={allTokens}
                />
              </li>
            ))}
          </ul>
        </TabsContent>

        <TabsContent value="projects">
          <ul>
            {overview.projects.map((project) => {
              const label = (
                <span className="truncate">
                  {formatProjectLabel(project.projectCwd, t("settings.usage.projects.none"))}
                </span>
              );
              return (
                <li key={project.projectCwd} className={cn(ROW_CLASS, ROW_DIVIDER)}>
                  <RankingCells
                    name={
                      project.projectCwd ? (
                        <Tooltip content={project.projectCwd} touchPopover>
                          {label}
                        </Tooltip>
                      ) : (
                        label
                      )
                    }
                    detail={[
                      t("settings.usage.ranking.threadCount", { count: project.sessionCount }),
                    ]}
                    totals={project}
                    allTokens={allTokens}
                  />
                </li>
              );
            })}
          </ul>
        </TabsContent>

        <TabsContent value="sessions">
          <ul>
            {overview.sessions.map((row) => {
              const cells = (
                <RankingCells
                  name={
                    <>
                      <span className="truncate">
                        {row.title ||
                          (row.deleted ? t("settings.usage.deletedThread") : row.sessionId)}
                      </span>
                      {row.deleted && (
                        <Badge variant="muted">{t("settings.usage.deletedBadge")}</Badge>
                      )}
                    </>
                  }
                  detail={[formatProjectLabel(row.projectCwd, "")]}
                  totals={row}
                  allTokens={allTokens}
                />
              );
              return (
                <li key={row.sessionId} className={ROW_DIVIDER}>
                  {row.deleted ? (
                    <div className={ROW_CLASS}>{cells}</div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        selectSession(row.sessionId);
                        closeSettings();
                      }}
                      className={cn(
                        ROW_CLASS,
                        "cursor-pointer transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]",
                      )}
                    >
                      {cells}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </TabsContent>
      </Tabs>
    </SettingsCard>
  );
}

export function UsageSettingsTab({
  requestedSetting,
}: {
  /** Setting the search jumped to; a ranking's anchor also selects its tab. */
  readonly requestedSetting?: { readonly id: string; readonly nonce: number } | null;
}) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");

  const [range, setRange] = useState<UsageRange>(DEFAULT_USAGE_RANGE);
  const [ranking, setRanking] = useState<Ranking>("models");
  const [overview, setOverview] = useState<UsageOverview | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const next = RANKINGS.find((value) => requestedSetting?.id === `usage.${value}`);
    if (next) setRanking(next);
  }, [requestedSetting]);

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

  // Scheduled after each answer, so a slow one is never superseded by the next poll.
  useEffect(() => {
    if (!connected || loading || !overview || overview.backfill.done) return;
    const timer = window.setTimeout(() => void load(range), BACKFILL_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [connected, loading, overview, range, load]);

  const rangeOptions = USAGE_RANGES.map((value) => ({
    value,
    label: t(`settings.usage.range.${value}`),
  }));
  const hasUsage = overview !== null && overview.totals.eventsCount > 0;

  return (
    <div className="space-y-4">
      {!connected && <SettingsNotice message={t("settings.usage.offline")} />}

      <div className="flex items-center justify-between gap-2">
        <SegmentedControl
          value={range}
          onValueChange={setRange}
          options={rangeOptions}
          size="sm"
          ariaLabel={t("settings.usage.rangeLabel")}
        />
        <IconButton
          className="touch-target"
          disabled={!connected || loading}
          onClick={() => void load(range)}
          label={t("settings.usage.refresh")}
        >
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
        </IconButton>
      </div>

      {error && <SettingsNotice message={error} onRetry={() => void load(range)} />}

      {overview && !overview.backfill.done && (
        <div
          role="status"
          className="rounded-[8px] border border-[var(--border)] bg-[var(--hover)] px-3 py-2 text-[12px] text-[var(--fg-muted)]"
        >
          {t("settings.usage.backfillRunning", {
            percent: Math.floor(overview.backfill.progress * 100),
          })}
        </div>
      )}

      {(overview || (connected && !error)) && (
        <div data-setting-id="usage.overview" className="@container">
          <SettingsCard>
            {!overview ? (
              <FiguresSkeleton />
            ) : hasUsage ? (
              <Figures totals={overview.totals} />
            ) : (
              <p className="px-4 py-3 text-[12.5px] text-[var(--fg-subtle)]">
                {t("settings.usage.empty")}
              </p>
            )}
          </SettingsCard>
        </div>
      )}

      {hasUsage && (
        <>
          {/* One bar says nothing, so a single day has no chart. */}
          {overview.range !== "today" && (
            <SettingsSection id="usage.days" title={t("settings.usage.daily.title")}>
              <SettingsCard className="px-4 py-3">
                <DailyUsageChart days={overview.days} />
              </SettingsCard>
            </SettingsSection>
          )}
          <RankingCard overview={overview} ranking={ranking} onRankingChange={setRanking} />
        </>
      )}

      {overview && (
        <p className="text-[11.5px] text-[var(--fg-subtle)]">
          {overview.earliestDataDay && overview.earliestDataDay < overview.completeSinceDay
            ? t("settings.usage.completeSinceWithHistory", {
                completeDay: overview.completeSinceDay,
                earliestDay: overview.earliestDataDay,
              })
            : t("settings.usage.completeSince", { completeDay: overview.completeSinceDay })}
          {" · "}
          {t("settings.usage.timezoneNote", { timezone: overview.timezone })}
          {" · "}
          {t("settings.usage.localOnly")}
        </p>
      )}
    </div>
  );
}
