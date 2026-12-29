import { i18n } from "../../i18n/index.ts";
import {
  defaultProjectName,
  pathKey,
  type Project,
} from "../../store/projects-store.ts";
import type { SessionSummary } from "../../store/session-store.ts";

export type ArchivedSortMode = "archivedAt" | "createdAt";

export type ArchivedTimeGroupKey =
  | "today"
  | "yesterday"
  | "past7Days"
  | "past30Days"
  | "earlier";

export interface ResolvedArchivedProject {
  readonly key: string;
  readonly name: string;
  readonly fullPath: string;
  readonly projectId?: string;
}

export interface ArchivedTimeGroup {
  readonly key: ArchivedTimeGroupKey;
  readonly sessions: readonly SessionSummary[];
}

export function resolveArchivedProject(
  session: SessionSummary,
  projects: readonly Pick<Project, "id" | "name" | "path">[],
): ResolvedArchivedProject {
  const targetPath = session.projectCwd ?? session.cwd;
  const normalized = pathKey(targetPath);
  const projectMatch = projects.find((p) => pathKey(p.path) === normalized);
  return {
    key: normalized,
    name: projectMatch?.name ?? defaultProjectName(targetPath),
    fullPath: targetPath,
    ...(projectMatch ? { projectId: projectMatch.id } : {}),
  };
}

export function getArchivedSortTimestamp(
  session: SessionSummary,
  sortBy: ArchivedSortMode,
): number {
  if (sortBy === "createdAt") {
    return session.createdAt;
  }
  return session.archivedAt ?? session.lastActiveAt ?? session.createdAt;
}

export function groupArchivedSessionsByTime(
  sessions: readonly SessionSummary[],
  sortBy: ArchivedSortMode,
  now = Date.now(),
): readonly ArchivedTimeGroup[] {
  const nowDate = new Date(now);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  const startOfYesterday = startOfToday - dayMs;
  const startOfPast7Days = startOfToday - 7 * dayMs;
  const startOfPast30Days = startOfToday - 30 * dayMs;

  const buckets: Record<ArchivedTimeGroupKey, SessionSummary[]> = {
    today: [],
    yesterday: [],
    past7Days: [],
    past30Days: [],
    earlier: [],
  };

  for (const session of sessions) {
    const ts = getArchivedSortTimestamp(session, sortBy);
    if (ts >= startOfToday) {
      buckets.today.push(session);
    } else if (ts >= startOfYesterday) {
      buckets.yesterday.push(session);
    } else if (ts >= startOfPast7Days) {
      buckets.past7Days.push(session);
    } else if (ts >= startOfPast30Days) {
      buckets.past30Days.push(session);
    } else {
      buckets.earlier.push(session);
    }
  }

  const order: readonly ArchivedTimeGroupKey[] = [
    "today",
    "yesterday",
    "past7Days",
    "past30Days",
    "earlier",
  ];
  return order
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, sessions: buckets[key] }));
}

export function formatArchivedRelativeTime(
  timestamp: number,
  lang: string,
  now = Date.now(),
): string {
  const locale = lang || i18n.language || "en";
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));

  try {
    if (diffSec < 60) {
      return i18n.getFixedT(locale)("common.justNowCap");
    }
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    if (diffSec < 3600) {
      return rtf.format(-Math.floor(diffSec / 60), "minute");
    }
    if (diffSec < 86400) {
      return rtf.format(-Math.floor(diffSec / 3600), "hour");
    }
    const diffDays = Math.floor(diffSec / 86400);
    if (diffDays < 7) {
      return rtf.format(-diffDays, "day");
    }
    const sameYear =
      new Date(timestamp).getFullYear() === new Date(now).getFullYear();
    return new Intl.DateTimeFormat(locale, {
      ...(sameYear ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
    }).format(new Date(timestamp));
  } catch {
    return "";
  }
}

export function formatArchivedFullDateTime(
  timestamp: number,
  lang: string,
): string {
  const locale = lang || i18n.language || "en";
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(timestamp));
  } catch {
    return "";
  }
}

export function formatArchivedModelLabel(session: SessionSummary): string | null {
  const raw = session.servedModel?.id ?? session.model?.id;
  if (!raw) return null;
  const parts = raw.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? raw;
}
