import {
  DEFAULT_USAGE_LIMIT,
  DEFAULT_USAGE_RANGE,
  formatUsageUsd,
  type UsageOverview,
  type UsageRange,
  type UsageTotals,
} from "@mira/ui-api";
import { formatTokenCount } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { getCoreClient } from "../store/session-store.ts";

export function fetchUsageOverview(
  range: UsageRange = DEFAULT_USAGE_RANGE,
  limit = DEFAULT_USAGE_LIMIT,
): Promise<UsageOverview> {
  return getCoreClient().query({
    name: "usage.overview",
    params: { range, limit },
  });
}

type CostTotals = Pick<UsageTotals, "knownCostUsd" | "unpricedTokens" | "unpricedEvents">;

/** How much usage has no price, or null when everything is priced. */
export function formatUnpricedNote(
  totals: CostTotals,
  t: TFunction,
  language: string,
): string | null {
  if (totals.unpricedTokens > 0) {
    return t("settings.usage.unpricedTokens", {
      count: formatTokenCount(totals.unpricedTokens, language),
    });
  }
  if (totals.unpricedEvents > 0) {
    return t("settings.usage.unpricedEvents", { count: totals.unpricedEvents });
  }
  return null;
}

/** The known cost alone; unpriced usage is never presented as `$0.00` or free. */
export function formatUsageCostFigure(totals: CostTotals, t: TFunction): string {
  const hasUnpriced = totals.unpricedTokens > 0 || totals.unpricedEvents > 0;
  return hasUnpriced && totals.knownCostUsd <= 0
    ? t("settings.usage.noPrice")
    : formatUsageUsd(totals.knownCostUsd);
}

/** Known cost and unpriced usage in one line. */
export function formatUsageCostLabel(
  totals: CostTotals,
  t: TFunction,
  language: string,
): string {
  const note = formatUnpricedNote(totals, t, language);
  if (!note) return formatUsageUsd(totals.knownCostUsd);
  return totals.knownCostUsd > 0 ? `${formatUsageUsd(totals.knownCostUsd)} · ${note}` : note;
}

export function formatProjectLabel(projectCwd: string, fallback: string): string {
  const trimmed = projectCwd.trim();
  if (!trimmed) return fallback;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? trimmed;
}
