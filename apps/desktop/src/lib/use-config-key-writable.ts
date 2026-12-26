import type { RemoteScopeTier } from "@mira/ui-api";
import { useEffect, useState } from "react";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { isRemoteShell } from "./core-client.ts";
import { isRemotePreferenceConfigKey } from "./remote-preference-keys.ts";

/**
 * Remote scope tier configured on the Mac this shell is attached to.
 * `undefined` until the first successful `remote.status` query.
 */
let cachedScopeTier: RemoteScopeTier | undefined;
let inflightScopeQuery: Promise<RemoteScopeTier | undefined> | null = null;

function fetchRemoteScopeTier(): Promise<RemoteScopeTier | undefined> {
  if (inflightScopeQuery) return inflightScopeQuery;
  let client;
  try {
    client = getCoreClient();
  } catch {
    return Promise.resolve(undefined);
  }
  inflightScopeQuery = Promise.resolve(
    client.query<Record<string, never>, { scopes?: RemoteScopeTier }>({
      name: "remote.status",
      params: {},
    }),
  )
    .then((status) => {
      cachedScopeTier = status?.scopes;
      return cachedScopeTier;
    })
    .catch(() => undefined)
    .finally(() => {
      inflightScopeQuery = null;
    });
  return inflightScopeQuery;
}

/**
 * Whether the current caller may write a specific config key.
 *
 * Local desktop callers and remote `"full"` scope may write anything; remote
 * `"operate"` / `"browser-control"` callers only the user-preference keys in
 * {@link REMOTE_PREFERENCE_CONFIG_KEYS}, which Core enforces per key. Gate
 * controls by the exact key they write so a phone never renders an editable
 * entry that Core then rejects.
 */
export function useConfigKeyWritable(key: string): boolean {
  const remoteShell = isRemoteShell();
  const connectionState = useSessionStore((s) => s.connectionState);
  const commandDenied = useSessionStore((s) => Boolean(s.deniedCommands["config.set"]));
  const [scopeTier, setScopeTier] = useState<RemoteScopeTier | undefined>(
    cachedScopeTier,
  );

  useEffect(() => {
    if (!remoteShell || cachedScopeTier !== undefined) return;
    if (connectionState !== "connected") return;
    let cancelled = false;
    void fetchRemoteScopeTier().then((tier) => {
      if (!cancelled && tier !== undefined) setScopeTier(tier);
    });
    return () => {
      cancelled = true;
    };
  }, [remoteShell, connectionState]);

  // Local desktop UI talks to Core directly: no scope gate at all.
  if (!remoteShell) return true;
  // Command-level denial (e.g. a stricter tier) still wins.
  if (commandDenied) return false;
  if (scopeTier === "full") return true;
  // `"operate"` / `"browser-control"`, or scope not yet known: Core accepts only
  // whitelisted preference keys in both cases.
  return isRemotePreferenceConfigKey(key);
}
