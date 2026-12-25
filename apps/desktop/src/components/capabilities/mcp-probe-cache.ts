import { useCallback, useEffect, useState } from "react";
import {
  probeMcpServerRpc,
  type McpProbeResultView,
  type McpServerItem,
} from "../../lib/capabilities-client.ts";

interface CachedProbeEntry {
  readonly result?: McpProbeResultView;
  readonly probing: boolean;
  readonly updatedAt: number;
}

const PROBE_TTL_MS = 120_000;
const probeStore = new Map<string, CachedProbeEntry>();
const inFlight = new Map<string, Promise<McpProbeResultView>>();
const listeners = new Set<() => void>();

function makeKey(name: string, cwd?: string): string {
  return `${cwd ?? ""}::${name}`;
}

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getCachedMcpProbe(
  name: string,
  cwd?: string,
): CachedProbeEntry | undefined {
  return probeStore.get(makeKey(name, cwd));
}

export function setCachedMcpProbeResult(
  name: string,
  cwd: string | undefined,
  result: McpProbeResultView | null,
): void {
  const key = makeKey(name, cwd);
  if (result === null) {
    probeStore.delete(key);
  } else {
    probeStore.set(key, {
      result,
      probing: false,
      updatedAt: Date.now(),
    });
  }
  notify();
}

export async function runMcpProbe(
  name: string,
  cwd?: string,
  options?: { readonly force?: boolean },
): Promise<McpProbeResultView> {
  const key = makeKey(name, cwd);
  const existing = probeStore.get(key);
  if (
    !options?.force &&
    existing?.result &&
    Date.now() - existing.updatedAt < PROBE_TTL_MS
  ) {
    return existing.result;
  }

  const running = inFlight.get(key);
  if (running) {
    return running;
  }

  probeStore.set(key, {
    ...(existing?.result ? { result: existing.result } : {}),
    probing: true,
    updatedAt: existing?.updatedAt ?? 0,
  });
  notify();

  const task = probeMcpServerRpc({
    name,
    ...(cwd ? { cwd } : {}),
  })
    .then((res) => {
      probeStore.set(key, {
        result: res,
        probing: false,
        updatedAt: Date.now(),
      });
      notify();
      return res;
    })
    .catch((err) => {
      const fallback: McpProbeResultView = {
        name,
        state: "failed",
        toolNames: [],
        error: err instanceof Error ? err.message : String(err),
      };
      probeStore.set(key, {
        result: fallback,
        probing: false,
        updatedAt: Date.now(),
      });
      notify();
      return fallback;
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, task);
  return task;
}

/**
 * Subscribes to the shared MCP probe store and automatically probes enabled,
 * trusted servers in the background so cards show live connection status and tools.
 */
export function useMcpProbeStates(
  servers: readonly McpServerItem[],
  cwd?: string,
  connected = true,
): {
  readonly getEntry: (name: string) => CachedProbeEntry | undefined;
  readonly probeOne: (
    name: string,
    force?: boolean,
  ) => Promise<McpProbeResultView>;
} {
  const [, setVersion] = useState(0);

  useEffect(() => {
    const onUpdate = () => setVersion((v) => v + 1);
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, []);

  useEffect(() => {
    if (!connected) return;
    for (const srv of servers) {
      if (!srv.enabled || srv.trustState === "untrusted") continue;
      const cached = getCachedMcpProbe(srv.name, cwd);
      if (
        cached?.probing ||
        (cached?.result && Date.now() - cached.updatedAt < PROBE_TTL_MS)
      ) {
        continue;
      }
      void runMcpProbe(srv.name, cwd);
    }
  }, [servers, cwd, connected]);

  const getEntry = useCallback(
    (name: string) => getCachedMcpProbe(name, cwd),
    [cwd],
  );

  const probeOne = useCallback(
    (name: string, force = true) => runMcpProbe(name, cwd, { force }),
    [cwd],
  );

  return { getEntry, probeOne };
}
