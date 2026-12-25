import type {
  AutostartConfigPatch,
  AutostartStatus,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";

let coreClientGetter: (() => UiClient) | null = null;

export function setAutostartCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

const DEFAULT_AUTOSTART_STATUS: AutostartStatus = {
  supported: false,
  installed: false,
  config: {
    enabled: false,
    minimized: true,
  },
};

function isValidAutostartStatus(raw: unknown): raw is AutostartStatus {
  if (!raw || typeof raw !== "object") {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  const cfg = rec.config as Record<string, unknown> | undefined;
  return (
    typeof rec.supported === "boolean" &&
    typeof rec.installed === "boolean" &&
    Boolean(cfg) &&
    typeof cfg?.enabled === "boolean" &&
    typeof cfg?.minimized === "boolean"
  );
}

export interface AutostartStoreState {
  readonly status: AutostartStatus;
  readonly loaded: boolean;
  fetchAutostart: () => Promise<void>;
  updateAutostart: (patch: AutostartConfigPatch) => Promise<AutostartStatus>;
  applyStatus: (status: AutostartStatus) => void;
}

export const useAutostartStore = create<AutostartStoreState>((set, get) => ({
  status: DEFAULT_AUTOSTART_STATUS,
  loaded: false,

  async fetchAutostart() {
    if (!coreClientGetter) {
      return;
    }
    try {
      const snap = await coreClientGetter().query<
        Record<string, never>,
        AutostartStatus
      >({
        name: "autostart.get",
        params: {},
      });
      if (isValidAutostartStatus(snap)) {
        set({ status: snap, loaded: true });
      }
    } catch {
      // Ignore transient disconnect errors.
    }
  },

  async updateAutostart(patch) {
    const prev = get().status;
    const optimistic: AutostartStatus = {
      ...prev,
      installed:
        patch.enabled !== undefined
          ? prev.supported && patch.enabled
          : prev.installed,
      config: {
        enabled: patch.enabled ?? prev.config.enabled,
        minimized: patch.minimized ?? prev.config.minimized,
      },
    };
    set({ status: optimistic });

    if (!coreClientGetter) {
      return optimistic;
    }
    try {
      const next = await coreClientGetter().dispatch<
        AutostartConfigPatch,
        AutostartStatus
      >({
        name: "autostart.set",
        payload: patch,
      });
      if (isValidAutostartStatus(next)) {
        set({ status: next, loaded: true });
        return next;
      }
      return optimistic;
    } catch (err) {
      set({ status: prev });
      throw err;
    }
  },

  applyStatus(status) {
    if (isValidAutostartStatus(status)) {
      set({ status, loaded: true });
    }
  },
}));
