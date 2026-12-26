import { useCallback, useEffect, useState } from "react";

export const MODEL_PICKER_STARS_KEY = "mira.modelPicker.stars" as const;
export const MODEL_PICKER_REASONING_KEY = "mira.modelPicker.reasoningLevels" as const;
/** Set once the local Mac migrated its legacy starred models into Core. */
const MODEL_PICKER_STARS_MIGRATED_KEY = "mira.modelPicker.stars.coreSynced" as const;

const STORAGE_SYNC_EVENT = "mira:picker-storage-sync";

type CoreReasoningSyncFn = (modelRef: string, level: string) => void;
let coreReasoningBridge: CoreReasoningSyncFn | null = null;

export function registerCoreReasoningBridge(fn: CoreReasoningSyncFn | null): void {
  coreReasoningBridge = fn;
}

/**
 * Starred models are a Core preference (`stars`): localStorage only
 * caches them for instant startup. User toggles go through this bridge
 * (`config.set`); Core values arrive via {@link applyCoreStars}.
 */
type CoreStarsSyncFn = (stars: readonly string[]) => void;
let coreStarsBridge: CoreStarsSyncFn | null = null;

export function registerCoreStarsBridge(fn: CoreStarsSyncFn | null): void {
  coreStarsBridge = fn;
}

function normalizeStarList(list: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const v of list) {
    if (typeof v !== "string") continue;
    const ref = v.trim();
    if (ref && !out.includes(ref)) out.push(ref);
  }
  return out;
}

/** Replaces the local cache with Core's starred models without echoing back. */
export function applyCoreStars(stars: readonly unknown[]): void {
  writeStars(normalizeStarList(stars));
}

/**
 * Reconciles Core `stars` with the local cache on connect. Core always wins.
 * Only the local Mac (`migrateLegacy`) uploads its legacy local stars, once,
 * and only when Core has none yet. Remote shells never push local values.
 * Returns the list to upload, or `null`.
 */
export function syncStarsFromCore(
  remote: readonly unknown[],
  options: { readonly migrateLegacy: boolean },
): string[] | null {
  const coreStars = normalizeStarList(remote);
  const storage = getStorage();
  let upload: string[] | null = null;
  let next = coreStars;
  if (options.migrateLegacy) {
    const alreadyMigrated =
      storage?.getItem(MODEL_PICKER_STARS_MIGRATED_KEY) === "1";
    if (!alreadyMigrated && coreStars.length === 0) {
      const legacy = readStars();
      if (legacy.length > 0) {
        next = legacy;
        upload = legacy;
      }
    }
    try {
      storage?.setItem(MODEL_PICKER_STARS_MIGRATED_KEY, "1");
    } catch {
      // Ignore quota errors
    }
  }
  writeStars(next);
  return upload;
}

/**
 * Merges authoritative Core `models.reasoningLevels` into the local mirror.
 * With `migrateLegacy` (local Mac only) returns legacy local entries not yet
 * stored in Core for one-time backfill; remote shells adopt Core verbatim so a
 * stale phone cache never overwrites the Mac.
 */
export function syncReasoningLevelsFromCore(
  remote: Readonly<Record<string, string>>,
  options: { readonly migrateLegacy?: boolean } = { migrateLegacy: true },
): Record<string, string> {
  if (options.migrateLegacy === false) {
    writeReasoningLevelMap({ ...remote });
    return {};
  }
  const local = readReasoningLevelMap();
  const backfill: Record<string, string> = {};
  for (const [k, v] of Object.entries(local)) {
    if (!(k in remote)) {
      backfill[k] = v;
    }
  }
  const merged: Record<string, string> = { ...local, ...remote };
  writeReasoningLevelMap(merged);
  return backfill;
}

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStars(key: string = MODEL_PICKER_STARS_KEY): string[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
  } catch {
    return [];
  }
}

export function writeStars(
  stars: readonly string[],
  key: string = MODEL_PICKER_STARS_KEY,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(stars));
    window.dispatchEvent(new CustomEvent(STORAGE_SYNC_EVENT, { detail: { key } }));
  } catch {
    // Ignore quota errors
  }
}

export function readReasoningLevelMap(
  key: string = MODEL_PICKER_REASONING_KEY,
): Record<string, string> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(key);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim().length > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeReasoningLevelMap(
  map: Readonly<Record<string, string>>,
  key: string = MODEL_PICKER_REASONING_KEY,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(map));
    window.dispatchEvent(new CustomEvent(STORAGE_SYNC_EVENT, { detail: { key } }));
  } catch {
    // Ignore quota errors
  }
}

export function useStarredModels(key: string = MODEL_PICKER_STARS_KEY) {
  const [stars, setStarsState] = useState<string[]>(() => readStars(key));

  useEffect(() => {
    setStarsState(readStars(key));
    if (typeof window === "undefined") return;
    const onSync = (e: Event) => {
      const detail = (e as CustomEvent<{ key?: string }>).detail;
      if (!detail?.key || detail.key === key) {
        setStarsState(readStars(key));
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === key) {
        setStarsState(readStars(key));
      }
    };
    window.addEventListener(STORAGE_SYNC_EVENT, onSync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(STORAGE_SYNC_EVENT, onSync);
      window.removeEventListener("storage", onStorage);
    };
  }, [key]);

  const toggleStar = useCallback(
    (value: string) => {
      const current = readStars(key);
      const next = current.includes(value)
        ? current.filter((item) => item !== value)
        : [...current, value];
      writeStars(next, key);
      setStarsState(next);
      if (key === MODEL_PICKER_STARS_KEY) {
        coreStarsBridge?.(next);
      }
    },
    [key],
  );

  return [stars, toggleStar] as const;
}

export function useReasoningLevelsStore(key: string = MODEL_PICKER_REASONING_KEY) {
  const [levels, setLevels] = useState<Record<string, string>>(() =>
    readReasoningLevelMap(key),
  );

  useEffect(() => {
    setLevels(readReasoningLevelMap(key));
    if (typeof window === "undefined") return;
    const onSync = (e: Event) => {
      const detail = (e as CustomEvent<{ key?: string }>).detail;
      if (!detail?.key || detail.key === key) {
        setLevels(readReasoningLevelMap(key));
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === key) {
        setLevels(readReasoningLevelMap(key));
      }
    };
    window.addEventListener(STORAGE_SYNC_EVENT, onSync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(STORAGE_SYNC_EVENT, onSync);
      window.removeEventListener("storage", onStorage);
    };
  }, [key]);

  const setReasoningLevel = useCallback(
    (modelRef: string, level: string) => {
      const current = readReasoningLevelMap(key);
      if (current[modelRef] !== level) {
        const next = { ...current, [modelRef]: level };
        writeReasoningLevelMap(next, key);
        setLevels(next);
      }
      if (key === MODEL_PICKER_REASONING_KEY) {
        coreReasoningBridge?.(modelRef, level);
      }
    },
    [key],
  );

  return [levels, setReasoningLevel] as const;
}
