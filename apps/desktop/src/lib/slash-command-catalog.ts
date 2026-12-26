import type { SlashCommandEntry } from "@mira/ui-api";
import { useEffect, useSyncExternalStore } from "react";
import { CAPABILITIES_CHANGED_EVENT } from "./capabilities-client.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";

export interface SlashCommandCatalog {
  readonly skillNames: ReadonlySet<string>;
  readonly commandNames: ReadonlySet<string>;
  readonly skillsByName: ReadonlyMap<string, SlashCommandEntry>;
  readonly commandsByName: ReadonlyMap<string, SlashCommandEntry>;
}

const EMPTY_CATALOG: SlashCommandCatalog = Object.freeze({
  skillNames: new Set<string>(),
  commandNames: new Set<string>(),
  skillsByName: new Map<string, SlashCommandEntry>(),
  commandsByName: new Map<string, SlashCommandEntry>(),
});

const cache = new Map<string, SlashCommandCatalog>();
const inFlight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let catalogVersion = 0;

function cwdKey(cwd?: string): string {
  const trimmed = cwd?.trim();
  return trimmed && trimmed !== "." ? trimmed : "";
}

function buildCatalog(entries: readonly SlashCommandEntry[]): SlashCommandCatalog {
  const skillNames = new Set<string>();
  const commandNames = new Set<string>();
  const skillsByName = new Map<string, SlashCommandEntry>();
  const commandsByName = new Map<string, SlashCommandEntry>();
  for (const entry of entries) {
    if (entry.kind === "skill") {
      skillNames.add(entry.name);
      skillsByName.set(entry.name, entry);
      skillsByName.set(entry.name.toLowerCase(), entry);
    } else {
      commandNames.add(entry.name);
      commandsByName.set(entry.name, entry);
      commandsByName.set(entry.name.toLowerCase(), entry);
    }
  }
  return { skillNames, commandNames, skillsByName, commandsByName };
}

/** Looks up the catalog metadata (description, hints, source) for a parsed slash token. */
export function lookupSlashCommandEntry(
  catalog: SlashCommandCatalog,
  token: { readonly kind: string; readonly skillName?: string; readonly commandName?: string },
): SlashCommandEntry | undefined {
  if (token.kind === "skill" && token.skillName) {
    return (
      catalog.skillsByName.get(token.skillName) ??
      catalog.skillsByName.get(token.skillName.toLowerCase())
    );
  }
  if (token.kind === "command" && token.commandName) {
    return (
      catalog.commandsByName.get(token.commandName) ??
      catalog.commandsByName.get(token.commandName.toLowerCase())
    );
  }
  return undefined;
}

function emitCatalogChange(): void {
  catalogVersion += 1;
  for (const listener of listeners) listener();
}

function subscribeCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getCatalogVersion(): number {
  return catalogVersion;
}

if (typeof window !== "undefined") {
  window.addEventListener(CAPABILITIES_CHANGED_EVENT, () => {
    cache.clear();
    emitCatalogChange();
  });
}

/** Seeds the per-cwd catalog from an already-fetched `commands.list { kind: "slash" }` response. */
export function primeSlashCommandCatalog(
  cwd: string | undefined,
  entries: readonly SlashCommandEntry[],
): void {
  const key = cwdKey(cwd);
  if (entries.length === 0) {
    cache.set(key, EMPTY_CATALOG);
  } else {
    cache.set(key, buildCatalog(entries));
  }
  emitCatalogChange();
}

export function invalidateSlashCommandCatalog(cwd?: string): void {
  if (cwd === undefined) {
    cache.clear();
  } else {
    cache.delete(cwdKey(cwd));
  }
  emitCatalogChange();
}

async function loadSlashCommandCatalog(cwd?: string): Promise<void> {
  const key = cwdKey(cwd);
  if (cache.has(key)) return;
  const existing = inFlight.get(key);
  if (existing) {
    await existing;
    return;
  }
  const request = getCoreClient()
    .query<{ kind: "slash"; cwd?: string }, SlashCommandEntry[]>({
      name: "commands.list",
      params: { kind: "slash", ...(key ? { cwd: key } : {}) },
    })
    .then((list) => {
      if (!Array.isArray(list)) return;
      cache.set(key, buildCatalog(list));
      emitCatalogChange();
    })
    .catch(() => {
      // Rendering falls back to plain text when Core is unreachable.
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, request);
  await request;
}

/**
 * Resolves the known skill/command names for a session workspace so sent user
 * messages can render `/skill` and `/command` mentions as inline blocks.
 */
export function useSlashCommandCatalog(cwd?: string): SlashCommandCatalog {
  const key = cwdKey(cwd);
  const version = useSyncExternalStore(subscribeCatalog, getCatalogVersion, getCatalogVersion);
  const connected = useSessionStore((s) => s.connectionState === "connected");

  useEffect(() => {
    void version;
    if (!connected) return;
    if (cache.has(key)) return;
    void loadSlashCommandCatalog(cwd);
  }, [connected, key, cwd, version]);

  return cache.get(key) ?? EMPTY_CATALOG;
}
