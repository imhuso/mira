import type { DebugLogState, UiClient } from "@mira/ui-api";
import { create } from "zustand";

let getClient: (() => UiClient) | null = null;

export function setDebugLogCoreClientGetter(getter: () => UiClient): void {
  getClient = getter;
}

function client(): UiClient {
  if (!getClient) throw new Error("Core client is not ready");
  return getClient();
}

interface DebugLogStoreState {
  readonly enabled: boolean;
  /** Entries when the state last changed; a stopped recording can still be copied. */
  readonly count: number;
  apply: (state: DebugLogState) => void;
  fetch: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;
}

export const useDebugLogStore = create<DebugLogStoreState>((set) => ({
  enabled: false,
  count: 0,

  apply(state) {
    set({ enabled: state.enabled, count: state.count });
  },

  async fetch() {
    try {
      const state = await client().query<Record<string, never>, DebugLogState>({
        name: "debugLog.status",
        params: {},
      });
      if (typeof state?.enabled === "boolean") set({ enabled: state.enabled, count: state.count });
    } catch {
      // An older Core has no debug log: it stays off.
      set({ enabled: false, count: 0 });
    }
  },

  async setEnabled(enabled) {
    const state = await client().dispatch<{ state: "on" | "off" }, DebugLogState>({
      name: "debugLog.set",
      payload: { state: enabled ? "on" : "off" },
    });
    set({ enabled: state.enabled, count: state.count });
  },
}));

/** Notes a user action in the debug log. Does nothing while the log is off. */
export function recordDebug(
  name: string,
  detail?: Readonly<Record<string, string | number | boolean | null>>,
): void {
  if (!useDebugLogStore.getState().enabled) return;
  void client()
    .dispatch({ name: "debugLog.record", payload: { name, ...(detail ? { detail } : {}) } })
    .catch(() => {});
}
