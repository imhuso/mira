import type {
  PowerConfigPatch,
  PowerStatusSnapshot,
  UiClient,
} from "@mira/ui-api";
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { isTauriEnvironment } from "../lib/core-client.ts";

let coreClientGetter: (() => UiClient) | null = null;

export function setPowerCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

async function syncKeepRunningToShell(keepRunning: boolean): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  try {
    await invoke("set_keep_running", { keepRunning });
  } catch {
    // Ignore transient shell IPC errors during startup/teardown.
  }
}

const DEFAULT_POWER_SNAPSHOT: PowerStatusSnapshot = {
  config: {
    keepRunning: true,
    preventSleep: false,
    graceSeconds: 300,
    maxHoldMinutes: 480,
  },
  state: "idle",
  graceRemainingSeconds: 0,
  heldSeconds: 0,
  supported: true,
  maxHoldReached: false,
  reason: "init",
  updatedAt: 0,
};

export interface PowerStoreState {
  readonly snapshot: PowerStatusSnapshot;
  readonly loaded: boolean;
  readonly maxHoldNoticeVisible: boolean;
  fetchPower: () => Promise<void>;
  updatePower: (patch: PowerConfigPatch) => Promise<void>;
  applySnapshot: (snap: PowerStatusSnapshot) => void;
  dismissMaxHoldNotice: () => void;
}

export const usePowerStore = create<PowerStoreState>((set, get) => ({
  snapshot: DEFAULT_POWER_SNAPSHOT,
  loaded: false,
  maxHoldNoticeVisible: false,

  async fetchPower() {
    if (!coreClientGetter) {
      return;
    }
    try {
      const snap = await coreClientGetter().query<
        Record<string, never>,
        PowerStatusSnapshot
      >({
        name: "power.get",
        params: {},
      });
      if (snap?.config && typeof snap.state === "string") {
        set({ snapshot: snap, loaded: true });
        void syncKeepRunningToShell(snap.config.keepRunning);
      }
    } catch {
      // Ignore transient disconnect errors.
    }
  },

  async updatePower(patch) {
    const prev = get().snapshot;
    const optimistic: PowerStatusSnapshot = {
      ...prev,
      config: {
        keepRunning: patch.keepRunning ?? prev.config.keepRunning,
        preventSleep: patch.preventSleep ?? prev.config.preventSleep,
        graceSeconds: patch.graceSeconds ?? prev.config.graceSeconds,
        maxHoldMinutes: patch.maxHoldMinutes ?? prev.config.maxHoldMinutes,
      },
    };
    set({ snapshot: optimistic });
    if (patch.keepRunning !== undefined) {
      void syncKeepRunningToShell(patch.keepRunning);
    }

    if (!coreClientGetter) {
      return;
    }
    try {
      const next = await coreClientGetter().dispatch<
        PowerConfigPatch,
        PowerStatusSnapshot
      >({
        name: "power.set",
        payload: patch,
      });
      if (next?.config && typeof next.state === "string") {
        set({ snapshot: next, loaded: true });
        void syncKeepRunningToShell(next.config.keepRunning);
      }
    } catch {
      set({ snapshot: prev });
      void syncKeepRunningToShell(prev.config.keepRunning);
    }
  },

  applySnapshot(snap) {
    if (!snap?.config || typeof snap.state !== "string") {
      return;
    }
    const showMaxHoldNotice =
      snap.reason === "max-hold"
        ? true
        : snap.state !== "idle"
          ? false
          : get().maxHoldNoticeVisible;

    set({
      snapshot: snap,
      loaded: true,
      maxHoldNoticeVisible: showMaxHoldNotice,
    });
    void syncKeepRunningToShell(snap.config.keepRunning);
  },

  dismissMaxHoldNotice() {
    set({ maxHoldNoticeVisible: false });
  },
}));
