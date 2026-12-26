import {
  findRootParentSession,
  matchSessionIdQueryRank,
} from "./session-id-search.ts";
import {
  isVisibleThreadSession,
  type SessionSummary,
} from "../store/session-store.ts";

export function getSessionAgentName(session: SessionSummary): string {
  return typeof session.metadata?.agentName === "string"
    ? session.metadata.agentName.trim()
    : "";
}

export function getSessionTitleText(
  session: SessionSummary,
  sessionTitles: Readonly<Record<string, string>>,
): string {
  return (
    session.title?.trim() ||
    sessionTitles[session.id]?.trim() ||
    getSessionAgentName(session)
  );
}

export function isSearchableChildSession(
  session: SessionSummary,
  sessionTitles: Readonly<Record<string, string>>,
  hasMessagesBySession: Readonly<Record<string, boolean>>,
): boolean {
  if (!session.parentSessionId) return false;
  return Boolean(
    session.title?.trim() ||
      sessionTitles[session.id]?.trim() ||
      getSessionAgentName(session) ||
      hasMessagesBySession[session.id] ||
      session.recap?.text,
  );
}

export function resolveParentSessionTitle(
  session: SessionSummary,
  sessions: readonly SessionSummary[],
  sessionTitles: Readonly<Record<string, string>>,
): string {
  const rootParent = findRootParentSession(session, sessions);
  if (!rootParent) return "";
  return getSessionTitleText(rootParent, sessionTitles);
}

export function matchesSessionTextQuery(
  session: SessionSummary,
  rawQuery: string,
  opts: {
    readonly sessions: readonly SessionSummary[];
    readonly sessionTitles: Readonly<Record<string, string>>;
  },
): boolean {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return false;

  const parentTitle = session.parentSessionId
    ? resolveParentSessionTitle(session, opts.sessions, opts.sessionTitles)
    : "";
  const hay = [
    session.title ?? "",
    opts.sessionTitles[session.id] ?? "",
    getSessionAgentName(session),
    parentTitle,
    session.recap?.text ?? "",
    session.projectCwd ?? "",
    session.cwd,
  ]
    .join("\n")
    .toLowerCase();

  return tokens.every((token) => hay.includes(token));
}

export interface BuildSessionSwitcherItemsParams {
  readonly query: string;
  readonly sessions: readonly SessionSummary[];
  readonly searchResults: readonly SessionSummary[] | null;
  readonly sessionTitles: Readonly<Record<string, string>>;
  readonly hasMessagesBySession: Readonly<Record<string, boolean>>;
  readonly limit?: number;
}

export function buildSessionSwitcherItems({
  query,
  sessions,
  searchResults,
  sessionTitles,
  hasMessagesBySession,
  limit = 50,
}: BuildSessionSwitcherItemsParams): readonly SessionSummary[] {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return [...sessions]
      .filter(
        (s) =>
          !s.parentSessionId &&
          isVisibleThreadSession(s, { sessionTitles, hasMessagesBySession }),
      )
      .sort(
        (a, b) =>
          (b.lastActiveAt ?? b.createdAt) - (a.lastActiveAt ?? a.createdAt),
      )
      .slice(0, limit);
  }

  const localIdMatches = sessions
    .map((s) => ({
      session: s,
      rank: matchSessionIdQueryRank(s.id, trimmedQuery),
    }))
    .filter(
      (x): x is { session: SessionSummary; rank: 0 | 1 | 2 } => x.rank !== null,
    )
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        (b.session.lastActiveAt ?? b.session.createdAt) -
          (a.session.lastActiveAt ?? a.session.createdAt),
    )
    .map((x) => x.session);

  const merged: SessionSummary[] = [];
  const seen = new Set<string>();

  if (searchResults !== null) {
    const byRemoteId = new Map<string, SessionSummary>();
    for (const s of searchResults) {
      byRemoteId.set(s.id, s);
    }
    for (const local of localIdMatches) {
      if (seen.has(local.id)) continue;
      seen.add(local.id);
      merged.push(byRemoteId.get(local.id) ?? local);
      if (merged.length >= limit) return merged;
    }
    for (const remote of searchResults) {
      if (seen.has(remote.id)) continue;
      seen.add(remote.id);
      merged.push(remote);
      if (merged.length >= limit) return merged;
    }
  } else {
    for (const local of localIdMatches) {
      if (seen.has(local.id)) continue;
      seen.add(local.id);
      merged.push(local);
      if (merged.length >= limit) return merged;
    }
  }

  const sortedLocal = [...sessions].sort(
    (a, b) => (b.lastActiveAt ?? b.createdAt) - (a.lastActiveAt ?? a.createdAt),
  );
  for (const s of sortedLocal) {
    if (seen.has(s.id)) continue;
    const eligible = s.parentSessionId
      ? isSearchableChildSession(s, sessionTitles, hasMessagesBySession)
      : isVisibleThreadSession(s, { sessionTitles, hasMessagesBySession });
    if (!eligible) continue;
    if (matchesSessionTextQuery(s, trimmedQuery, { sessions, sessionTitles })) {
      seen.add(s.id);
      merged.push(s);
      if (merged.length >= limit) break;
    }
  }

  return merged.slice(0, limit);
}

export interface BuildPaletteThreadsParams {
  readonly query: string;
  readonly archived: boolean;
  readonly sessions: readonly SessionSummary[];
  readonly sessionTitles: Readonly<Record<string, string>>;
  readonly hasMessagesBySession: Readonly<Record<string, boolean>>;
  readonly emptyLimit?: number;
}

export function buildPaletteThreads({
  query,
  archived,
  sessions,
  sessionTitles,
  hasMessagesBySession,
  emptyLimit,
}: BuildPaletteThreadsParams): readonly SessionSummary[] {
  const trimmedSearch = query.trim();
  const matchesArchive = (s: SessionSummary) => Boolean(s.archived) === archived;
  const sortTimestamp = (s: SessionSummary) =>
    archived
      ? (s.archivedAt ?? s.createdAt)
      : trimmedSearch
        ? (s.lastActiveAt ?? s.createdAt)
        : s.createdAt;

  if (!trimmedSearch) {
    const list = [...sessions]
      .filter(
        (s) =>
          matchesArchive(s) &&
          !s.parentSessionId &&
          isVisibleThreadSession(s, { sessionTitles, hasMessagesBySession }),
      )
      .sort((a, b) => sortTimestamp(b) - sortTimestamp(a));
    return emptyLimit !== undefined ? list.slice(0, emptyLimit) : list;
  }

  const idMatched = sessions
    .filter((s) => matchesArchive(s))
    .map((s) => ({
      session: s,
      rank: matchSessionIdQueryRank(s.id, trimmedSearch),
    }))
    .filter(
      (x): x is { session: SessionSummary; rank: 0 | 1 | 2 } => x.rank !== null,
    )
    .sort(
      (a, b) => a.rank - b.rank || sortTimestamp(b.session) - sortTimestamp(a.session),
    )
    .map((x) => x.session);

  const seen = new Set(idMatched.map((s) => s.id));
  const rest = [...sessions]
    .filter((s) => {
      if (seen.has(s.id) || !matchesArchive(s)) return false;
      return s.parentSessionId
        ? isSearchableChildSession(s, sessionTitles, hasMessagesBySession)
        : isVisibleThreadSession(s, { sessionTitles, hasMessagesBySession });
    })
    .sort((a, b) => sortTimestamp(b) - sortTimestamp(a));

  return [...idMatched, ...rest];
}
