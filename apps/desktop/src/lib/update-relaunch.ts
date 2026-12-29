/** Carries an update across the restart of the window: what it installed. */
const RELAUNCH_KEY = "mira.updateRelaunch";
/** Older records belong to a restart that never finished. */
const RELAUNCH_MAX_AGE_MS = 2 * 60_000;

function readJson<T>(key: string): T | null {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

export function saveRelaunch(version: string): void {
  try {
    window.localStorage.setItem(RELAUNCH_KEY, JSON.stringify({ version, at: Date.now() }));
  } catch {
    // Without storage the restart still works; only the continuity is lost.
  }
}

/** Version this window was restarted for, if it was restarted by an update just now. */
export function readRelaunch(): string | null {
  const record = readJson<{ version?: unknown; at?: unknown }>(RELAUNCH_KEY);
  if (typeof record?.version !== "string" || typeof record.at !== "number") return null;
  return Math.abs(Date.now() - record.at) < RELAUNCH_MAX_AGE_MS ? record.version : null;
}

export function clearRelaunch(): void {
  try {
    window.localStorage.removeItem(RELAUNCH_KEY);
  } catch {
    // Expires by itself.
  }
}
