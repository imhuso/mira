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

/**
 * Formats known cost while never presenting unpriced usage as `$0.00` or free.
 */
export function formatUsageCostLabel(
  totals: Pick<UsageTotals, "knownCostUsd" | "unpricedTokens" | "unpricedEvents">,
  t: TFunction,
  language: string,
): string {
  const hasUnpriced = totals.unpricedTokens > 0 || totals.unpricedEvents > 0;
  if (!hasUnpriced) {
    return formatUsageUsd(totals.knownCostUsd);
  }
  const unpricedText =
    totals.unpricedTokens > 0
      ? t("settings.usage.unpricedTokens", {
          count: formatTokenCount(totals.unpricedTokens, language),
        })
      : t("settings.usage.unpricedEvents", {
          count: totals.unpricedEvents,
        });
  if (totals.knownCostUsd > 0) {
    return `${formatUsageUsd(totals.knownCostUsd)} · ${unpricedText}`;
  }
  return unpricedText;
}

export function formatProjectLabel(projectCwd: string, fallback: string): string {
  const trimmed = projectCwd.trim();
  if (!trimmed) return fallback;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? trimmed;
}
