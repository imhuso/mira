/**
 * Order in which threads were last viewed. Local view state of this window, kept
 * across restarts the same way as the last active thread.
 */
import { isDraftSessionId } from "../store/session/stream-reducers.ts";

const RECENT_SESSIONS_KEY = "mira.recentSessionIds";
/** Larger than what the switcher lists, so archived threads do not crowd it out. */
const STORED_LIMIT = 32;

export function readRecentSessionIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_SESSIONS_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function recordSessionView(sessionId: string | null): void {
  if (!sessionId || isDraftSessionId(sessionId)) return;
  const ids = readRecentSessionIds();
  if (ids[0] === sessionId) return;
  const next = [sessionId, ...ids.filter((id) => id !== sessionId)].slice(0, STORED_LIMIT);
  try {
    window.localStorage.setItem(RECENT_SESSIONS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or privacy mode errors.
  }
}
