import {
  compareReleaseVersions,
  type DaemonRestartResult,
  type DaemonRollbackResult,
  type DaemonStatus,
  type UiClient,
} from "@mira/ui-api";
import { create } from "zustand";
import { invoke, isDesktopShell } from "../lib/shell/index.ts";

declare const __MIRA_UI_VERSION__: string | undefined;

export const DESKTOP_UI_VERSION =
  typeof __MIRA_UI_VERSION__ === "string" && __MIRA_UI_VERSION__.trim()
    ? __MIRA_UI_VERSION__.trim()
    : "0.0.1";

let coreClientGetter: (() => UiClient) | null = null;

export function setDaemonCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

export interface DaemonStoreState {
  readonly status: DaemonStatus | null;
  readonly loaded: boolean;
  /** Baseline Core version identifier observed when this UI window first connected. */
  readonly baselineVersionId: string | null;
  readonly uiOutdated: boolean;
  /** An older service is waiting for running tasks before it switches to this UI's version. */
  readonly daemonPending: boolean;
  fetchDaemon: () => Promise<void>;
  installDaemon: () => Promise<DaemonStatus>;
  uninstallDaemon: () => Promise<DaemonStatus>;
  restartDaemon: (options?: {
    readonly whenIdle?: boolean;
  }) => Promise<DaemonRestartResult>;
  rollbackDaemon: () => Promise<DaemonRollbackResult>;
  reopenDesktopApp: () => Promise<void>;
  quitDesktopApp: () => Promise<void>;
  applyStatus: (status: DaemonStatus) => void;
}

function isValidDaemonStatus(raw: unknown): raw is DaemonStatus {
  if (!raw || typeof raw !== "object") {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.supported === "boolean" &&
    typeof rec.installed === "boolean" &&
    typeof rec.running === "boolean" &&
    typeof rec.mode === "string" &&
    typeof rec.version === "string" &&
    typeof rec.logPath === "string"
  );
}

function versionFingerprint(status: DaemonStatus): string {
  if (status.currentVersionId) {
    return status.currentVersionId;
  }
  if (status.commit) {
    return `${status.version}-${status.commit}`;
  }
  return status.version;
}

export function computeNextState(
  prevBaseline: string | null,
  status: DaemonStatus,
  uiVersion: string = DESKTOP_UI_VERSION,
): {
  readonly baselineVersionId: string;
  readonly uiOutdated: boolean;
  readonly daemonPending: boolean;
} {
  const fp = versionFingerprint(status);
  const baseline = prevBaseline ?? fp;
  const launchd = status.mode === "launchd";
  const cmp = compareReleaseVersions(status.version, uiVersion);
  const upgradedSinceLaunch =
    launchd && prevBaseline !== null && fp !== prevBaseline;
  // An older service is waiting to be upgraded, and reopening the window would not help.
  // Unless it switched while this window was open: then an update to an older release or a
  // rollback replaced the app as well. A service that waits for nothing will not switch by itself.
  const daemonPending =
    launchd && status.pendingRestart === true && cmp < 0 && !upgradedSinceLaunch;
  return {
    baselineVersionId: baseline,
    uiOutdated: launchd && (cmp > 0 || upgradedSinceLaunch),
    daemonPending,
  };
}

export const useDaemonStore = create<DaemonStoreState>((set, get) => ({
  status: null,
  loaded: false,
  baselineVersionId: null,
  uiOutdated: false,
  daemonPending: false,

  async fetchDaemon() {
    if (!coreClientGetter) {
      return;
    }
    try {
      const snap = await coreClientGetter().query<
        Record<string, never>,
        DaemonStatus
      >({
        name: "daemon.status",
        params: {},
      });
      if (isValidDaemonStatus(snap)) {
        const next = computeNextState(get().baselineVersionId, snap);
        set({
          status: snap,
          loaded: true,
          baselineVersionId: next.baselineVersionId,
          uiOutdated: next.uiOutdated,
          daemonPending: next.daemonPending,
        });
      }
    } catch {
      // Ignore transient disconnect errors while Core is restarting.
    }
  },

  async installDaemon() {
    if (!coreClientGetter) {
      throw new Error("Mira Core is not connected");
    }
    const next = await coreClientGetter().dispatch<
      Record<string, never>,
      DaemonStatus
    >({
      name: "daemon.install",
      payload: {},
    });
    if (isValidDaemonStatus(next)) {
      const derived = computeNextState(get().baselineVersionId, next);
      set({
        status: next,
        loaded: true,
        baselineVersionId: derived.baselineVersionId,
        uiOutdated: derived.uiOutdated,
        daemonPending: derived.daemonPending,
      });
    }
    return next;
  },

  async uninstallDaemon() {
    if (!coreClientGetter) {
      throw new Error("Mira Core is not connected");
    }
    const next = await coreClientGetter().dispatch<
      Record<string, never>,
      DaemonStatus
    >({
      name: "daemon.uninstall",
      payload: {},
    });
    if (isValidDaemonStatus(next)) {
      set({ status: next, loaded: true, uiOutdated: false, daemonPending: false });
    }
    return next;
  },

  async restartDaemon(options) {
    if (!coreClientGetter) {
      throw new Error("Mira Core is not connected");
    }
    return coreClientGetter().dispatch<
      { readonly whenIdle?: boolean },
      DaemonRestartResult
    >({
      name: "daemon.restart",
      payload:
        options?.whenIdle !== undefined ? { whenIdle: options.whenIdle } : {},
    });
  },

  async rollbackDaemon() {
    if (!coreClientGetter) {
      throw new Error("Mira Core is not connected");
    }
    return coreClientGetter().dispatch<
      Record<string, never>,
      DaemonRollbackResult
    >({
      name: "daemon.rollback",
      payload: {},
    });
  },

  async reopenDesktopApp() {
    if (isDesktopShell()) {
      await invoke("reopen_app");
      return;
    }
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  },

  async quitDesktopApp() {
    if (isDesktopShell()) {
      await invoke("quit_app");
    }
  },

  applyStatus(status) {
    if (isValidDaemonStatus(status)) {
      const next = computeNextState(get().baselineVersionId, status);
      set({
        status,
        loaded: true,
        baselineVersionId: next.baselineVersionId,
        uiOutdated: next.uiOutdated,
        daemonPending: next.daemonPending,
      });
    }
  },
}));
