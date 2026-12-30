import type { FlowLogEntry } from "@mira/flow-api";
import {
  HANDLED_KEY_PREFIX,
  LOG_KEY_PREFIX,
  RULE_KEY_PREFIX,
  RECENT_RUNS_KEY,
  type EngineStorage,
  type PersistedFlowRule,
  type PersistedHandledKeys,
  type RecentRunRecord,
} from "./types.ts";

export function ruleStorageKey(id: string): string {
  return `${RULE_KEY_PREFIX}${id}`;
}

export function logStorageKey(id: string): string {
  return `${LOG_KEY_PREFIX}${id}`;
}

export function handledStorageKey(id: string): string {
  return `${HANDLED_KEY_PREFIX}${id}`;
}

export function isActiveStatus(status: PersistedFlowRule["status"]): boolean {
  return status === "waiting" || status === "blocked";
}

export function isFinishedStatus(status: PersistedFlowRule["status"]): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

export async function loadRule(
  storage: EngineStorage,
  id: string,
): Promise<PersistedFlowRule | undefined> {
  return storage.get<PersistedFlowRule>(ruleStorageKey(id));
}

export async function saveRule(
  storage: EngineStorage,
  rule: PersistedFlowRule,
): Promise<void> {
  await storage.set(ruleStorageKey(rule.id), rule);
}

export async function listAllRules(
  storage: EngineStorage,
): Promise<PersistedFlowRule[]> {
  const keys = await storage.list(RULE_KEY_PREFIX);
  const rules: PersistedFlowRule[] = [];
  for (const key of keys) {
    const rule = await storage.get<PersistedFlowRule>(key);
    if (rule && typeof rule.id === "string") {
      rules.push(rule);
    }
  }
  return rules;
}

export async function loadLog(
  storage: EngineStorage,
  id: string,
): Promise<FlowLogEntry[]> {
  const raw = await storage.get<FlowLogEntry[]>(logStorageKey(id));
  return Array.isArray(raw) ? raw : [];
}

/**
 * Appends a log entry, merging consecutive identical evaluation entries into
 * one entry with updated `lastAt` and incremented `count`, capped at `maxEntries`.
 */
export async function appendLog(
  storage: EngineStorage,
  id: string,
  entry: FlowLogEntry,
  maxEntries: number,
): Promise<void> {
  const log = await loadLog(storage, id);
  const last = log[log.length - 1];
  if (
    entry.kind === "evaluation" &&
    last &&
    last.kind === "evaluation" &&
    last.outcome === entry.outcome &&
    last.reason === entry.reason &&
    last.occurrenceKey === entry.occurrenceKey
  ) {
    log[log.length - 1] = {
      ...last,
      lastAt: entry.at,
      count: (last.count ?? 1) + 1,
      ...(entry.refs ? { refs: entry.refs } : {}),
    };
  } else {
    log.push(entry);
  }
  const trimmed = log.length > maxEntries ? log.slice(log.length - maxEntries) : log;
  await storage.set(logStorageKey(id), trimmed);
}

export async function loadHandled(
  storage: EngineStorage,
  id: string,
): Promise<PersistedHandledKeys> {
  const raw = await storage.get<PersistedHandledKeys>(handledStorageKey(id));
  if (!raw || !Array.isArray(raw.entries)) {
    return { entries: [] };
  }
  return raw;
}

export function isKeyHandled(
  handled: PersistedHandledKeys,
  key: string,
  at: number,
  synthetic = false,
): boolean {
  if (handled.entries.some((e) => e.key === key)) {
    return true;
  }
  if (!synthetic && handled.floorAt !== undefined) {
    if (at < handled.floorAt) {
      return true;
    }
    if (at === handled.floorAt && handled.floorKeys?.includes(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Records handled occurrence keys while keeping storage bounded.
 * Evicting the oldest keys advances `floorAt` (and records ties in `floorKeys`)
 * so an evicted historical occurrence can never fire again.
 */
export async function recordHandledKeys(
  storage: EngineStorage,
  id: string,
  items: readonly { readonly key: string; readonly at: number }[],
  maxHandledKeys: number,
): Promise<PersistedHandledKeys> {
  const current = await loadHandled(storage, id);
  const existing = new Set(current.entries.map((e) => e.key));
  const nextEntries = [...current.entries];
  let changed = false;

  for (const item of items) {
    if (existing.has(item.key)) continue;
    existing.add(item.key);
    nextEntries.push({ key: item.key, at: item.at });
    changed = true;
  }

  if (!changed) {
    return current;
  }

  let floorAt = current.floorAt;
  let floorKeys = current.floorKeys ? [...current.floorKeys] : [];

  if (nextEntries.length > maxHandledKeys) {
    nextEntries.sort((a, b) => a.at - b.at);
    const overflow = nextEntries.length - maxHandledKeys;
    const evicted = nextEntries.splice(0, overflow);
    for (const ev of evicted) {
      if (floorAt === undefined || ev.at > floorAt) {
        floorAt = ev.at;
        floorKeys = [ev.key];
      } else if (ev.at === floorAt && !floorKeys.includes(ev.key)) {
        floorKeys.push(ev.key);
      }
    }
  }

  const next: PersistedHandledKeys = {
    entries: nextEntries,
    ...(floorAt !== undefined ? { floorAt } : {}),
    ...(floorKeys.length > 0 ? { floorKeys } : {}),
  };
  await storage.set(handledStorageKey(id), next);
  return next;
}

export async function pruneFinishedRules(
  storage: EngineStorage,
  maxFinishedRules: number,
): Promise<void> {
  const all = await listAllRules(storage);
  const finished = all
    .filter((r) => isFinishedStatus(r.status))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  if (finished.length <= maxFinishedRules) {
    return;
  }
  const toDelete = finished.slice(maxFinishedRules);
  for (const rule of toDelete) {
    await storage.delete(ruleStorageKey(rule.id));
    await storage.delete(logStorageKey(rule.id));
    await storage.delete(handledStorageKey(rule.id));
  }
}

export async function loadRecentRuns(
  storage: EngineStorage,
  now: number,
  ttlMs: number,
): Promise<RecentRunRecord[]> {
  const raw = await storage.get<RecentRunRecord[]>(RECENT_RUNS_KEY);
  if (!Array.isArray(raw)) return [];
  const cutoff = now - ttlMs;
  return raw.filter((r) => r && typeof r.at === "number" && r.at >= cutoff);
}

export async function recordRecentRun(
  storage: EngineStorage,
  entry: RecentRunRecord,
  ttlMs: number,
  maxRecentRuns: number,
): Promise<void> {
  const current = await loadRecentRuns(storage, entry.at, ttlMs);
  current.push(entry);
  const trimmed =
    current.length > maxRecentRuns
      ? current.slice(current.length - maxRecentRuns)
      : current;
  await storage.set(RECENT_RUNS_KEY, trimmed);
}
