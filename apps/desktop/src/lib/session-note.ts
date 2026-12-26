import { SESSION_NOTE_MAX_LENGTH, type SessionNote } from "@mira/ui-api";
import type { SessionSummary } from "../store/session/types.ts";

/** Activity occurring at least 60s after the note was updated marks it as potentially stale. */
export const SESSION_NOTE_STALE_ACTIVITY_GAP_MS = 60_000;
/** Notes older than 24h are also flagged as potentially stale until confirmed or edited. */
export const SESSION_NOTE_STALE_AGE_MS = 24 * 60 * 60 * 1000;

export { SESSION_NOTE_MAX_LENGTH };

export function countNoteChars(text: string): number {
  return Array.from(text.trim()).length;
}

export function isSessionNotePossiblyStale(
  session: Pick<SessionSummary, "note" | "lastActiveAt">,
  now: number = Date.now(),
): boolean {
  const note = session.note;
  if (!note) return false;
  if (
    typeof session.lastActiveAt === "number" &&
    session.lastActiveAt - note.updatedAt >= SESSION_NOTE_STALE_ACTIVITY_GAP_MS
  ) {
    return true;
  }
  return now - note.updatedAt >= SESSION_NOTE_STALE_AGE_MS;
}

export function formatNoteRelativeTime(
  updatedAt: number,
  locale: string,
  now: number = Date.now(),
): string {
  const diffSec = Math.max(0, Math.floor((now - updatedAt) / 1000));
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (diffSec < 60) {
    return rtf.format(0, "second");
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return rtf.format(-diffMin, "minute");
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return rtf.format(-diffHour, "hour");
  }
  const diffDay = Math.floor(diffHour / 24);
  return rtf.format(-diffDay, "day");
}

export function noteSingleLinePreview(note: SessionNote): string {
  return note.text.replace(/\s+/g, " ").trim();
}
