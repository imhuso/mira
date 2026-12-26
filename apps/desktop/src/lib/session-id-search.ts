/**
 * Session ID query matching and display helpers shared across
 * `SessionSwitcher` (`⌘P`), `CommandPalette` (`⌘K`), and `ArchivedThreadsModal`.
 */

export function matchSessionIdQueryRank(
  sessionId: string,
  rawQuery: string,
): 0 | 1 | 2 | null {
  let s = rawQuery.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith("`") && s.endsWith("`")) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  let hadHashPrefix = false;
  if (s.startsWith("#")) {
    hadHashPrefix = true;
    s = s.slice(1).trim();
  }
  if (!s || /\s/.test(s)) {
    return null;
  }
  const candidate = s.toLowerCase();
  const sid = sessionId.trim().toLowerCase();
  if (!sid) {
    return null;
  }
  if (sid === candidate) {
    return 0;
  }

  const qCompact = candidate.replace(/-/g, "");
  const sidCompact = sid.replace(/-/g, "");
  if (qCompact.length >= 8 && sidCompact === qCompact) {
    return 0;
  }

  const isHexUuid = /^[0-9a-f-]{16,}$/.test(sid);
  const minPrefixLen = hadHashPrefix ? 3 : isHexUuid ? 4 : 3;
  if (candidate.length >= minPrefixLen && sid.startsWith(candidate)) {
    return 1;
  }

  const minSubLen = hadHashPrefix ? 3 : 4;
  if (candidate.length >= minSubLen && sid.includes(candidate)) {
    return 2;
  }
  if (qCompact.length >= 8 && sidCompact.includes(qCompact)) {
    return 2;
  }
  return null;
}

export function matchesSessionIdQuery(
  sessionId: string,
  rawQuery: string,
): boolean {
  return matchSessionIdQueryRank(sessionId, rawQuery) !== null;
}

export function formatShortSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  return trimmed.length <= 12 ? trimmed : trimmed.slice(0, 8);
}

export function findRootParentSession<
  T extends { readonly id: string; readonly parentSessionId?: string },
>(session: T, sessions: readonly T[]): T | null {
  if (!session.parentSessionId) {
    return null;
  }
  const byId = new Map<string, T>();
  for (const item of sessions) {
    byId.set(item.id, item);
  }
  const visited = new Set<string>([session.id]);
  let cur: T | undefined = byId.get(session.parentSessionId);
  let lastValid: T | null = null;
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    lastValid = cur;
    if (!cur.parentSessionId) {
      break;
    }
    cur = byId.get(cur.parentSessionId);
  }
  return lastValid;
}
