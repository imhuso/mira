const LAST_ACTIVE_SESSION_KEY = "mira.lastActiveSessionId";

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readLastActiveSessionId(): string | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(LAST_ACTIVE_SESSION_KEY);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveLastActiveSessionId(sessionId: string | null): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (!sessionId || sessionId.startsWith("pending-") || sessionId.startsWith("draft-")) {
      storage.removeItem(LAST_ACTIVE_SESSION_KEY);
      return;
    }
    storage.setItem(LAST_ACTIVE_SESSION_KEY, sessionId);
  } catch {
    // Ignore storage quota or privacy mode errors.
  }
}
