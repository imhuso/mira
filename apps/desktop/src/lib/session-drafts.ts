const LAST_ACTIVE_SESSION_KEY = "mira.lastActiveSessionId";
const COMPOSER_DRAFTS_KEY = "mira.composerDrafts.v1";
const MAX_STORED_DRAFTS = 40;

interface StoredDraftEntry {
  readonly text: string;
  readonly updatedAt: number;
}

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

function readDraftMap(): Record<string, StoredDraftEntry> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(COMPOSER_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, StoredDraftEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as StoredDraftEntry).text === "string"
      ) {
        result[k] = {
          text: (v as StoredDraftEntry).text,
          updatedAt:
            typeof (v as StoredDraftEntry).updatedAt === "number"
              ? (v as StoredDraftEntry).updatedAt
              : 0,
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeDraftMap(map: Record<string, StoredDraftEntry>): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      storage.removeItem(COMPOSER_DRAFTS_KEY);
      return;
    }
    if (entries.length > MAX_STORED_DRAFTS) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      const trimmed: Record<string, StoredDraftEntry> = {};
      for (const [k, v] of entries.slice(0, MAX_STORED_DRAFTS)) {
        trimmed[k] = v;
      }
      storage.setItem(COMPOSER_DRAFTS_KEY, JSON.stringify(trimmed));
      return;
    }
    storage.setItem(COMPOSER_DRAFTS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or privacy mode errors.
  }
}

export function readComposerDraft(scopeKey: string): string {
  if (!scopeKey) return "";
  const map = readDraftMap();
  return map[scopeKey]?.text ?? "";
}

export function saveComposerDraft(scopeKey: string, text: string): void {
  if (!scopeKey) return;
  const map = readDraftMap();
  if (text.length === 0) {
    if (scopeKey in map) {
      delete map[scopeKey];
      writeDraftMap(map);
    }
    return;
  }
  map[scopeKey] = { text, updatedAt: Date.now() };
  writeDraftMap(map);
}

export function clearComposerDraft(scopeKey: string): void {
  saveComposerDraft(scopeKey, "");
}
