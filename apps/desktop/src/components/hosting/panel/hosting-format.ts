import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import type { AutopilotItemView } from "../../../store/autopilot-store.ts";

/** Current time, refreshed while the caller is mounted. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function formatSpan(ms: number, t: TFunction): string {
  const total = Math.floor(Math.max(0, ms) / 60_000);
  if (total < 1) return t("hosting.panel.underMinute");
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return t("hosting.panel.minutes", { count: minutes });
  return t("hosting.panel.hoursMinutes", { hours, minutes });
}

export function formatClock(at: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at);
}

export interface DayGroup {
  readonly key: string;
  readonly label: string;
  readonly items: AutopilotItemView[];
}

/** Groups by finishing day, newest day first and unknown times last; order inside a day is kept. */
export function dayGroups(
  items: readonly AutopilotItemView[],
  t: TFunction,
  locale: string,
  now: number = Date.now(),
): DayGroup[] {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const yesterday = new Date(today - 1).setHours(0, 0, 0, 0);
  const groups = new Map<number, AutopilotItemView[]>();
  for (const item of items) {
    const day =
      item.finishedAt === undefined ? -1 : new Date(item.finishedAt).setHours(0, 0, 0, 0);
    const group = groups.get(day);
    if (group) group.push(item);
    else groups.set(day, [item]);
  }
  return [...groups]
    .sort(([a], [b]) => b - a)
    .map(([day, list]) => ({
      key: String(day),
      label:
        day < 0
          ? t("hosting.panel.dayUnknown")
          : day === today
            ? t("hosting.panel.today")
            : day === yesterday
              ? t("hosting.panel.yesterday")
              : new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(day),
      items: list,
    }));
}
