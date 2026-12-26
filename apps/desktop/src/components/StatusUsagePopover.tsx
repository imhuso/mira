import type {
  RuntimeProviderUsageAccountSummary,
  RuntimeProviderUsageReport,
  RuntimeProviderUsageWindow,
} from "@mira/runtime-api";
import type { StatusItem, StatusUsageDisplayMode } from "@mira/ui-api";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Gauge,
  RefreshCw,
  RotateCcw,
  Wallet,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatStatusItemTooltip } from "../lib/status-line-tooltip.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { useStatusStore } from "../store/status-store.ts";
import {
  matchBrandIconKey,
  ProviderIcon,
  resolveModelBrandIcon,
  type ProviderBrandIconKey,
} from "./models/ProviderIcon.tsx";
import {
  parseInlineUsageSegments,
  type InlineQuotaWindow,
} from "./status-line/status-line-display.ts";
import { IconButton } from "./ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

interface ModelUsageQueryResponse {
  readonly sessionId?: string;
  readonly provider: string | null;
  readonly modelId?: string;
  readonly servedModelId?: string;
  readonly report: RuntimeProviderUsageReport | null;
}

const EXPIRY_SOON_MS = 48 * 3_600_000;
const EXPIRY_IMMINENT_MS = 24 * 3_600_000;

function remainingPercentOf(w: RuntimeProviderUsageWindow): number {
  const used = Math.max(0, Math.min(100, w.usedPercent));
  if (
    typeof w.remainingPercent === "number" &&
    Number.isFinite(w.remainingPercent)
  ) {
    return Math.max(0, Math.min(100, w.remainingPercent));
  }
  return Math.max(0, 100 - used);
}

function windowToneOf(
  w: RuntimeProviderUsageWindow,
): "default" | "warning" | "danger" {
  const remaining = remainingPercentOf(w);
  if (w.status === "exhausted" || remaining <= 5 || w.usedPercent >= 95) {
    return "danger";
  }
  if (w.status === "warning" || remaining <= 20 || w.usedPercent >= 80) {
    return "warning";
  }
  return "default";
}

function barFillClass(tone: "default" | "warning" | "danger"): string {
  if (tone === "danger") return "bg-[var(--danger)]";
  if (tone === "warning") return "bg-[var(--warning)]";
  return "bg-[var(--success)]";
}

function valueToneClass(tone: "default" | "warning" | "danger"): string {
  if (tone === "danger") return "text-[var(--danger)]";
  if (tone === "warning") return "text-[var(--warning)]";
  return "text-[var(--fg)]";
}

function triggerToneClass(tone: StatusItem["tone"]): string {
  if (tone === "danger") return "text-[var(--danger)]";
  if (tone === "warning") return "text-[var(--warning)]";
  return "text-[var(--fg-subtle)]";
}

function formatCountdown(resetsAt: number, now: number): string | undefined {
  const diffMs = resetsAt - now;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return undefined;
  const totalMins = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) {
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatUpdatedTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function resolveUsageBrand(candidates: readonly (string | undefined)[]): ProviderBrandIconKey | null {
  for (const raw of candidates) {
    const hit = resolveModelBrandIcon(raw);
    if (hit) return hit;
  }
  return null;
}

function inlineMeterFillClass(tone: InlineQuotaWindow["tone"]): string {
  if (tone === "danger") {
    return "bg-[color-mix(in_srgb,var(--danger)_15%,transparent)]";
  }
  if (tone === "warning") {
    return "bg-[color-mix(in_srgb,var(--warning)_17%,transparent)]";
  }
  return "bg-[color-mix(in_srgb,var(--fg)_9.5%,transparent)]";
}

function inlineCapsuleToneClass(tone: InlineQuotaWindow["tone"]): string {
  if (tone === "danger") {
    return "bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] text-[var(--danger)]/90";
  }
  if (tone === "warning") {
    return "bg-[color-mix(in_srgb,var(--warning)_9%,transparent)] text-[var(--warning)]/90";
  }
  return "bg-[color-mix(in_srgb,var(--fg)_4.5%,transparent)] text-[var(--fg-subtle)]";
}

/**
 * Quiet, borderless quota micro-capsules with embedded window &
 * percentage text (`[▓▓▓ 5h 32% ░]`). Soft tonal fill represents used or
 * remaining quota according to `usageDisplay` without heavy borders competing
 * with the composer card.
 */
export function InlineUsageMeter({
  text,
  usageDisplay = "used",
}: {
  readonly text: string;
  readonly usageDisplay?: StatusUsageDisplayMode;
}) {
  const parsed = useMemo(
    () => parseInlineUsageSegments(text, usageDisplay),
    [text, usageDisplay],
  );

  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {parsed.windows.map((win) => {
        const showFill = win.pct > 0;
        return (
          <span
            key={win.label}
            className={cn(
              "relative inline-flex h-[16px] shrink-0 items-center overflow-hidden rounded-[4px] px-1.5 text-[10.5px] leading-none tabular-nums",
              inlineCapsuleToneClass(win.tone),
            )}
          >
            {showFill && (
              <span
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-y-0 left-0 transition-[width] duration-[180ms]",
                  inlineMeterFillClass(win.tone),
                )}
                style={{
                  width: `${Math.max(8, win.pct)}%`,
                }}
              />
            )}
            <span className="relative z-10 inline-flex items-center gap-1">
              <span className="opacity-70">{win.label}</span>
              <span>
                {win.pct}%
                {win.countdown ? ` (${win.countdown})` : ""}
              </span>
            </span>
          </span>
        );
      })}
      {parsed.extraTokens.length > 0 && (
        <span className="max-w-[96px] truncate">
          {parsed.extraTokens.join(" ")}
        </span>
      )}
      {parsed.resetCount && (
        <span
          className={cn(
            "inline-flex h-[16px] shrink-0 items-center gap-0.5 rounded-[4px] bg-[color-mix(in_srgb,var(--fg)_4.5%,transparent)] px-1 text-[10.5px] leading-none",
            parsed.resetExpired
              ? "text-[var(--danger)]/90"
              : parsed.resetWarning
                ? "text-[var(--warning)]/90"
                : "text-[var(--fg-subtle)]",
          )}
        >
          <RotateCcw className="size-2.5 shrink-0" strokeWidth={1.65} />
          <span>{parsed.resetCount}</span>
        </span>
      )}
    </span>
  );
}

function UsageWindowBar({
  window: w,
  now,
  compact = false,
  usageDisplay = "used",
}: {
  readonly window: RuntimeProviderUsageWindow;
  readonly now: number;
  readonly compact?: boolean;
  readonly usageDisplay?: StatusUsageDisplayMode;
}) {
  const { t } = useTranslation();
  const remaining = remainingPercentOf(w);
  const remainingInt = Math.round(remaining);
  const usedInt = Math.round(Math.max(0, Math.min(100, w.usedPercent)));
  const isUsedMode = usageDisplay !== "remaining";
  const primaryInt = isUsedMode ? usedInt : remainingInt;
  const tone = windowToneOf(w);
  const countdown =
    typeof w.resetsAt === "number" ? formatCountdown(w.resetsAt, now) : undefined;
  const poolBrand = w.pool ? matchBrandIconKey(w.pool) : null;

  return (
    <div className={cn(compact ? "space-y-1" : "space-y-1.5")}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "truncate font-medium",
              compact
                ? "text-[11.5px] text-[var(--fg-muted)]"
                : "text-[12.5px] text-[var(--fg)]",
            )}
          >
            {w.label?.trim() || w.id}
          </span>
          {w.pool && (
            <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
              {poolBrand && <ProviderIcon brand={poolBrand} size={11} />}
              <span>{w.pool}</span>
            </span>
          )}
        </div>
        <span
          className={cn(
            "shrink-0 font-medium tabular-nums",
            compact ? "text-[11px]" : "text-[12px]",
            valueToneClass(tone),
          )}
        >
          {isUsedMode
            ? t("statusLine.usagePopover.usedPct", { pct: usedInt })
            : t("statusLine.usagePopover.remainingPct", { pct: remainingInt })}
        </span>
      </div>

      <div
        className={cn(
          "w-full overflow-hidden rounded-full bg-[var(--surface)]",
          compact ? "h-[4px]" : "h-[5px]",
        )}
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-[180ms]",
            barFillClass(tone),
          )}
          style={{ width: `${Math.max(primaryInt > 0 ? 3 : 0, primaryInt)}%` }}
        />
      </div>

      <div className="flex items-center justify-between gap-2 text-[11px] leading-[15px] tabular-nums text-[var(--fg-subtle)]">
        <span className="truncate">
          {isUsedMode
            ? t("statusLine.usagePopover.remainingPct", { pct: remainingInt })
            : t("statusLine.usagePopover.usedPct", { pct: usedInt })}
          {w.display?.trim() ? ` · ${w.display.trim()}` : ""}
        </span>
        {countdown && (
          <span className="inline-flex shrink-0 items-center gap-1">
            <Clock className="size-2.5 shrink-0 opacity-75" strokeWidth={1.5} />
            <span>{t("statusLine.usagePopover.resetsIn", { time: countdown })}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function PeerAccountRow({
  account,
  brand,
  now,
  usageDisplay = "used",
}: {
  readonly account: RuntimeProviderUsageAccountSummary;
  readonly brand: ProviderBrandIconKey | null;
  readonly now: number;
  readonly usageDisplay?: StatusUsageDisplayMode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  const primaryWindow =
    account.windows.find((w) => !w.aside) ?? account.windows[0];
  const primaryPct = primaryWindow
    ? usageDisplay === "remaining"
      ? Math.round(remainingPercentOf(primaryWindow))
      : Math.round(Math.max(0, Math.min(100, primaryWindow.usedPercent)))
    : undefined;
  const primaryTone = primaryWindow ? windowToneOf(primaryWindow) : "default";
  const resetCount = Math.max(
    0,
    Math.trunc(account.resetCredits?.availableCount ?? 0),
  );
  const canExpand = account.windows.length > 0;

  return (
    <div className="py-1">
      <button
        type="button"
        disabled={!canExpand}
        onClick={() => canExpand && setExpanded((v) => !v)}
        className={cn(
          "flex w-full items-center justify-between gap-2 rounded-[6px] px-1.5 py-1.5 text-left transition-colors duration-[120ms]",
          canExpand && "cursor-pointer hover:bg-[var(--hover)]",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {canExpand ? (
            expanded ? (
              <ChevronDown
                className="size-3 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
            ) : (
              <ChevronRight
                className="size-3 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
            )
          ) : (
            <span className="w-3 shrink-0" />
          )}
          {brand && <ProviderIcon brand={brand} size={15} className="shrink-0" />}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[12px] font-medium text-[var(--fg)]">
                {account.label || account.id}
              </span>
              {account.active && (
                <span className="inline-flex h-[16px] shrink-0 items-center rounded-[4px] bg-[var(--brand-soft)] px-1 text-[10.5px] font-medium text-[var(--brand)]">
                  {t("statusLine.usagePopover.activeBadge")}
                </span>
              )}
            </div>
            {account.plan && (
              <div className="truncate text-[10.5px] text-[var(--fg-subtle)]">
                {account.plan}
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 tabular-nums">
          {primaryPct !== undefined ? (
            <div className="flex items-center gap-1.5">
              <div className="h-[4px] w-12 overflow-hidden rounded-full bg-[var(--surface)]">
                <div
                  className={cn(
                    "h-full rounded-full",
                    barFillClass(primaryTone),
                  )}
                  style={{
                    width: `${Math.max(primaryPct > 0 ? 6 : 0, primaryPct)}%`,
                  }}
                />
              </div>
              <span
                className={cn(
                  "w-8 text-right text-[11px] font-medium",
                  valueToneClass(primaryTone),
                )}
              >
                {primaryPct}%
              </span>
            </div>
          ) : account.balance?.display ? (
            <span className="text-[11px] font-medium text-[var(--fg-muted)]">
              {account.balance.display}
            </span>
          ) : null}
          {resetCount > 0 && (
            <span className="inline-flex items-center gap-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
              <RotateCcw className="size-2.5 shrink-0" strokeWidth={1.7} />
              <span>{resetCount}</span>
            </span>
          )}
        </div>
      </button>

      {account.windows.length > 0 && (
        <div
          className="ui-disclosure"
          data-open={expanded ? "true" : "false"}
        >
          <div className="ui-disclosure-inner">
            <div className="mt-1.5 ml-3 space-y-2 border-l border-[var(--border)] pl-3">
              {account.windows.map((w, idx) => (
                <UsageWindowBar
                  key={`${w.id}-${w.pool ?? idx}`}
                  window={w}
                  now={now}
                  compact
                  usageDisplay={usageDisplay}
                />
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export interface StatusUsagePopoverProps {
  readonly item: StatusItem;
  readonly sessionId: string | null;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly hideTrigger?: boolean;
}

/**
 * Graphical quota, remaining usage, reset credits, and multi-account detail
 * popover triggered by clicking the compact `session.usage` status line item.
 */
export function StatusUsagePopover({
  item,
  sessionId,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: StatusUsagePopoverProps) {
  const { t } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<RuntimeProviderUsageReport | null>(null);
  const fetchSnapshot = useStatusStore((s) => s.fetchSnapshot);
  const usageDisplay = useStatusStore((s) => s.usageDisplay);
  const setUsageDisplay = useStatusStore((s) => s.setUsageDisplay);
  const activeSession = useSessionStore((s) =>
    sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined,
  );

  const loadUsage = useCallback(
    async (forceRefresh: boolean) => {
      if (!sessionId) return;
      setLoading(true);
      try {
        const res = await getCoreClient().query<
          { readonly sessionId: string; readonly refresh?: boolean },
          ModelUsageQueryResponse
        >({
          name: "model.usage",
          params: {
            sessionId,
            ...(forceRefresh ? { refresh: true } : {}),
          },
        });
        setReport(res?.report ?? null);
        if (forceRefresh) {
          await fetchSnapshot(sessionId);
        }
      } catch {
        // Keep previous report on transient errors
      } finally {
        setLoading(false);
      }
    },
    [sessionId, fetchSnapshot],
  );

  useEffect(() => {
    if (!open || !sessionId) return;
    void loadUsage(false);
  }, [open, sessionId, loadUsage]);

  const brand = useMemo(
    () =>
      resolveUsageBrand([
        report?.accountLabel,
        activeSession?.servedModel?.id,
        activeSession?.model?.id,
        report?.provider,
        activeSession?.model?.provider,
      ]),
    [
      report?.accountLabel,
      report?.provider,
      activeSession?.servedModel?.id,
      activeSession?.model?.id,
      activeSession?.model?.provider,
    ],
  );

  const now = Date.now();
  const tooltipText = formatStatusItemTooltip(item, t) ?? item.text;
  const resetCredits = report?.resetCredits;
  const bankedCount = Math.max(
    0,
    Math.trunc(resetCredits?.availableCount ?? 0),
  );
  const redeemableCount =
    typeof resetCredits?.redeemableCount === "number"
      ? Math.max(0, Math.trunc(resetCredits.redeemableCount))
      : bankedCount;

  const headerTitle =
    report?.accountLabel || report?.provider || t("statusLine.usagePopover.title");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {hideTrigger ? (
        <PopoverTrigger asChild>
          <span
            aria-hidden="true"
            className="pointer-events-none inline-block h-0 w-0"
          />
        </PopoverTrigger>
      ) : (
        <Tooltip content={tooltipText} side="top">
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="status-usage-trigger"
              aria-label={tooltipText}
              className={cn(
                "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] tabular-nums whitespace-nowrap transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
                triggerToneClass(item.tone),
              )}
            >
              {brand ? (
                <ProviderIcon brand={brand} size={12} monochrome />
              ) : (
                <Gauge className="size-3 shrink-0" strokeWidth={1.5} />
              )}
              <InlineUsageMeter text={item.text} usageDisplay={usageDisplay} />
            </button>
          </PopoverTrigger>
        </Tooltip>
      )}

      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        data-testid="status-usage-popover"
        className="w-[340px] overflow-hidden p-0"
      >
        {/* Header with brand logo tile */}
        <div className="flex h-11 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
          <div className="flex min-w-0 items-center gap-2">
            {brand ? (
              <ProviderIcon brand={brand} size={24} boxed />
            ) : (
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-[7px] border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)]">
                <Gauge className="size-3.5" strokeWidth={1.5} />
              </span>
            )}
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[13px] font-medium text-[var(--fg)]">
                {headerTitle}
              </span>
              {report?.plan && (
                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                  {report.plan}
                </span>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <SegmentedControl<StatusUsageDisplayMode>
              size="sm"
              ariaLabel={t("statusLine.usageDisplayLabel")}
              value={usageDisplay}
              onValueChange={(next) => void setUsageDisplay(next)}
              options={[
                { value: "used", label: t("statusLine.usageDisplayUsed") },
                {
                  value: "remaining",
                  label: t("statusLine.usageDisplayRemaining"),
                },
              ]}
            />
            <IconButton
              small
              disabled={loading || !sessionId}
              onClick={() => void loadUsage(true)}
              label={t("statusLine.usagePopover.refresh")}
            >
              <RefreshCw
                className={cn("size-3.5", loading && "status-arc-spin")}
                strokeWidth={1.5}
              />
            </IconButton>
          </div>
        </div>

        {/* Body */}
        <div className="max-h-[380px] divide-y divide-[var(--border)] overflow-y-auto">
          {!report && loading ? (
            <div className="px-3 py-5 text-center text-[12px] text-[var(--fg-subtle)]">
              {t("statusLine.usagePopover.loading")}
            </div>
          ) : !report ? (
            <div className="px-3 py-5 text-center text-[12px] text-[var(--fg-subtle)]">
              {t("statusLine.usagePopover.empty")}
            </div>
          ) : (
            <>
              {/* Quota Windows */}
              {report.windows.length > 0 && (
                <div className="space-y-3 px-3 py-3">
                  {report.windows.map((w, idx) => (
                    <UsageWindowBar
                      key={`${w.id}-${w.pool ?? idx}`}
                      window={w}
                      now={now}
                      usageDisplay={usageDisplay}
                    />
                  ))}
                </div>
              )}

              {/* Reset Credits */}
              {bankedCount > 0 && resetCredits && (
                <div className="space-y-2 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--fg)]">
                      <RotateCcw
                        className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                        strokeWidth={1.5}
                      />
                      <span>{t("statusLine.usagePopover.resetCredits")}</span>
                    </span>
                    <span className="inline-flex h-[19px] items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[11px] font-medium tabular-nums text-[var(--fg)]">
                      <RotateCcw className="size-2.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.7} />
                      <span>
                        {redeemableCount !== bankedCount
                          ? t("statusLine.usagePopover.resetCreditsUsable", {
                              usable: redeemableCount,
                              total: bankedCount,
                            })
                          : t("statusLine.usagePopover.resetCreditsCount", {
                              count: bankedCount,
                            })}
                      </span>
                    </span>
                  </div>

                  {resetCredits.credits && resetCredits.credits.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {resetCredits.credits.map((c, idx) => {
                        const qty =
                          typeof c.remainingCount === "number" && c.remainingCount > 0
                            ? Math.trunc(c.remainingCount)
                            : 1;
                        const delta =
                          typeof c.expiresAt === "number"
                            ? c.expiresAt - now
                            : undefined;
                        const expired = delta !== undefined && delta <= 0;
                        const imminent =
                          delta !== undefined &&
                          delta > 0 &&
                          delta <= EXPIRY_IMMINENT_MS;
                        const soon =
                          delta !== undefined &&
                          delta > 0 &&
                          delta <= EXPIRY_SOON_MS;
                        const expStr =
                          typeof c.expiresAt === "number" && delta && delta > 0
                            ? formatCountdown(c.expiresAt, now)
                            : undefined;

                        return (
                          <span
                            key={c.id ?? idx}
                            className={cn(
                              "inline-flex h-[22px] items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] tabular-nums",
                              imminent || expired
                                ? "text-[var(--danger)]"
                                : soon
                                  ? "text-[var(--warning)]"
                                  : "text-[var(--fg-muted)]",
                            )}
                          >
                            <RotateCcw
                              className="size-2.5 shrink-0"
                              strokeWidth={1.7}
                            />
                            <span className="font-medium">×{qty}</span>
                            <span className="opacity-50">·</span>
                            <span>
                              {expired
                                ? t("statusLine.usagePopover.expired")
                                : expStr
                                  ? t("statusLine.usagePopover.expiresIn", {
                                      time: expStr,
                                    })
                                  : "—"}
                            </span>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Balance */}
              {report.balance?.display && (
                <div className="flex items-center justify-between gap-2 px-3 py-2.5">
                  <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--fg-muted)]">
                    <Wallet className="size-3.5 shrink-0" strokeWidth={1.5} />
                    <span>{t("statusLine.usagePopover.balance")}</span>
                  </span>
                  <span className="text-[12.5px] font-medium tabular-nums text-[var(--fg)]">
                    {report.balance.display}
                  </span>
                </div>
              )}

              {/* Multi-account / multi-subscription breakdown */}
              {report.accounts && report.accounts.length > 1 && (
                <div className="px-2 py-2">
                  <div className="px-1.5 pb-1 text-[11px] font-medium text-[var(--fg-subtle)]">
                    {t("statusLine.usagePopover.accountsTitle", {
                      count: report.accounts.length,
                    })}
                  </div>
                  <div className="divide-y divide-[var(--border)]/60">
                    {report.accounts.map((acct) => (
                      <PeerAccountRow
                        key={acct.id}
                        account={acct}
                        brand={brand}
                        now={now}
                        usageDisplay={usageDisplay}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Footer timestamp */}
              {report.fetchedAt > 0 && (
                <div className="flex items-center justify-between px-3 py-1.5 text-[10.5px] tabular-nums text-[var(--fg-subtle)]">
                  <span className="inline-flex items-center gap-1.5">
                    {matchBrandIconKey(report.provider) && (
                      <ProviderIcon
                        brand={matchBrandIconKey(report.provider)}
                        size={11}
                        monochrome
                      />
                    )}
                    <span>{report.provider}</span>
                  </span>
                  <span>
                    {t("statusLine.usagePopover.updatedAt", {
                      time: formatUpdatedTime(report.fetchedAt),
                    })}
                  </span>
                </div>
              )}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
