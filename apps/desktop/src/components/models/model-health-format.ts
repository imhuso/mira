import type { TFunction } from "i18next";
import type { DesktopModelHealthEntry } from "../../store/session/types.ts";

export function formatHealthKindLabel(
  entry: DesktopModelHealthEntry,
  t: TFunction,
): string {
  if (entry.state === "half-open") {
    return t("models.healthStateHalfOpen");
  }
  switch (entry.kind) {
    case "quota-exhausted":
      return t("models.healthKindQuota");
    case "auth-or-region":
      return t("models.healthKindAuthOrRegion");
    case "rate-limit":
      return t("models.healthKindRateLimit");
    case "upstream-down":
      return t("models.healthKindUpstreamDown");
    case "manual-pause":
      return t("models.healthKindManualPause");
  }
}

export function formatHealthRemaining(
  entry: DesktopModelHealthEntry,
  now: number,
  t: TFunction,
): string {
  if (entry.state === "half-open") {
    return entry.probing
      ? t("models.healthProbing")
      : t("models.healthReadyToProbe");
  }
  if (entry.until === undefined) {
    return t("models.healthUntilManual");
  }
  const diffMs = Math.max(0, entry.until - now);
  if (diffMs < 60_000) {
    return t("models.healthRemainingSeconds", {
      count: Math.max(1, Math.ceil(diffMs / 1000)),
    });
  }
  const totalMin = Math.ceil(diffMs / 60_000);
  if (totalMin < 60) {
    return t("models.healthRemainingMinutes", { count: totalMin });
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) {
    return mins > 0
      ? t("models.healthRemainingHoursMinutes", { hours, mins })
      : t("models.healthRemainingHours", { hours });
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0
    ? t("models.healthRemainingDaysHours", { days, hours: remHours })
    : t("models.healthRemainingDays", { days });
}

/** Finds the health entry that blocks a model: exact model scope first, then its provider scope. */
export function findModelHealthEntry(
  entries: readonly DesktopModelHealthEntry[],
  provider: string,
  modelId: string,
): DesktopModelHealthEntry | undefined {
  const modelKey = `${provider}/${modelId}`;
  const modelEntry = entries.find(
    (entry) =>
      entry.scope === "model" &&
      (entry.key === modelKey ||
        (entry.provider === provider && entry.modelId === modelId)),
  );
  if (modelEntry) return modelEntry;
  return entries.find(
    (entry) => entry.scope === "provider" && entry.provider === provider,
  );
}

export function formatHealthTooltip(
  entry: DesktopModelHealthEntry,
  now: number,
  t: TFunction,
): string {
  const kindLabel = formatHealthKindLabel(entry, t);
  const remaining = formatHealthRemaining(entry, now, t);
  const untilStr =
    entry.until !== undefined
      ? new Date(entry.until).toLocaleString()
      : t("models.healthUntilManual");
  const base = `${kindLabel} · ${remaining}${entry.until !== undefined ? ` (${untilStr})` : ""}`;
  return entry.reason ? `${base}\n${entry.reason}` : base;
}
