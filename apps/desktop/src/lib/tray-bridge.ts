import type { PowerStatusSnapshot } from "@mira/ui-api";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { TFunction } from "i18next";
import type { ApprovalItem, SessionSummary } from "../store/session-store.ts";
import { isTauriEnvironment } from "./core-client.ts";

export interface TraySessionEntry {
  readonly id: string;
  readonly label: string;
}

export interface TrayLabels {
  readonly statusLine: string;
  readonly powerSubmenuLabel?: string;
  readonly powerStatusLine?: string;
  readonly allowSleep?: string;
  readonly keepRunningLabel?: string;
  readonly preventSleepLabel?: string;
  readonly graceSubmenuLabel?: string;
  readonly graceImmediate?: string;
  readonly grace2m?: string;
  readonly grace5m?: string;
  readonly grace15m?: string;
  readonly grace30m?: string;
  readonly graceCustom?: string;
  readonly unattendedLabel?: string;
  readonly showWindow: string;
  readonly newThread: string;
  readonly openFolder: string;
  readonly commandPalette: string;
  readonly settings: string;
  readonly closeWindow?: string;
  readonly quit: string;
  readonly tooltip: string;
}

export interface TrayPowerPayload {
  readonly keepRunning: boolean;
  readonly preventSleep: boolean;
  readonly graceSeconds: number;
  readonly supported: boolean;
}

export interface TraySyncPayload {
  readonly labels: TrayLabels;
  readonly activeItems: readonly TraySessionEntry[];
  readonly keepRunning?: boolean;
  readonly unattendedOn?: boolean;
  readonly power?: TrayPowerPayload;
}

export type TrayActionKind =
  | "select-session"
  | "new-thread"
  | "open-folder"
  | "command-palette"
  | "open-settings"
  | "close-window"
  | "allow-sleep"
  | "toggle-keep-running"
  | "toggle-prevent-sleep"
  | "toggle-unattended"
  | "set-power-grace";

export interface TrayActionPayload {
  readonly kind: TrayActionKind;
  readonly sessionId?: string;
  readonly graceSeconds?: number;
}

const MAX_TITLE_CHARS = 34;
const MAX_TRAY_SESSIONS = 6;

function truncateTrayTitle(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_TITLE_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

function formatPowerRemaining(totalSeconds: number, t: TFunction): string {
  const secs = Math.max(0, Math.ceil(totalSeconds));
  if (secs < 60) {
    return t("power.durationSeconds", { count: secs });
  }
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (rem === 0) {
    return t("power.durationMinutes", { count: mins });
  }
  return t("power.durationMinutesSeconds", { minutes: mins, seconds: rem });
}

export function buildTraySyncPayload(params: {
  readonly sessions: readonly SessionSummary[];
  readonly sessionTitles: Readonly<Record<string, string>>;
  readonly approvalsBySession: Readonly<Record<string, readonly ApprovalItem[]>>;
  readonly power?: PowerStatusSnapshot;
  readonly unattendedOn?: boolean;
  /** Localized running / awaiting approval / queued summary; empty when none. */
  readonly agentSummary?: string;
  readonly attentionAgents?: number;
  readonly t: TFunction;
}): TraySyncPayload {
  const {
    sessions,
    sessionTitles,
    approvalsBySession,
    power,
    unattendedOn = false,
    agentSummary = "",
    attentionAgents = 0,
    t,
  } = params;

  const pendingSessionIds = new Set<string>();
  for (const [sessionId, list] of Object.entries(approvalsBySession)) {
    if (list.some((item) => item.status === "pending")) {
      pendingSessionIds.add(sessionId);
    }
  }

  const visibleSessions = sessions.filter(
    (s) => !s.archived && s.status !== "disposed",
  );

  const approvalSessions = visibleSessions.filter((s) =>
    pendingSessionIds.has(s.id),
  );
  const needsUserSessions = visibleSessions.filter(
    (s) =>
      !pendingSessionIds.has(s.id) &&
      (s.outcome?.state === "needs_user" ||
        s.outcome?.state === "blocked" ||
        s.activity?.state === "waiting_input" ||
        s.activity?.state === "stalled"),
  );
  const needsUserIds = new Set(needsUserSessions.map((s) => s.id));
  const runningSessions = visibleSessions.filter(
    (s) =>
      s.status === "running" &&
      !pendingSessionIds.has(s.id) &&
      !needsUserIds.has(s.id),
  );

  const activeItems: TraySessionEntry[] = [];
  for (const s of approvalSessions) {
    if (activeItems.length >= MAX_TRAY_SESSIONS) break;
    const title = truncateTrayTitle(
      sessionTitles[s.id] ?? s.title ?? t("common.newThread"),
    );
    activeItems.push({
      id: s.id,
      label: t("tray.itemApproval", { title }),
    });
  }
  for (const s of needsUserSessions) {
    if (activeItems.length >= MAX_TRAY_SESSIONS) break;
    const title = truncateTrayTitle(
      sessionTitles[s.id] ?? s.title ?? t("common.newThread"),
    );
    activeItems.push({
      id: s.id,
      label: t("tray.itemNeedsUser", { title }),
    });
  }
  for (const s of runningSessions) {
    if (activeItems.length >= MAX_TRAY_SESSIONS) break;
    const title = truncateTrayTitle(
      sessionTitles[s.id] ?? s.title ?? t("common.newThread"),
    );
    activeItems.push({
      id: s.id,
      label: t("tray.itemRunning", { title }),
    });
  }

  const statusParts: string[] = [];
  if (unattendedOn) {
    statusParts.push(t("hosting.entry.trayStatus"));
  }
  if (approvalSessions.length > 0) {
    statusParts.push(
      t("tray.statusApproval", { count: approvalSessions.length }),
    );
  }
  if (needsUserSessions.length > 0) {
    statusParts.push(
      t("tray.statusNeedsUser", { count: needsUserSessions.length }),
    );
  }
  if (runningSessions.length > 0) {
    statusParts.push(t("tray.statusRunning", { count: runningSessions.length }));
  }
  if (agentSummary) {
    statusParts.push(t("tray.statusAgents", { summary: agentSummary }));
  }
  if (attentionAgents > 0) {
    statusParts.push(t("tray.statusAgentsAttention", { attention: attentionAgents }));
  }

  const statusLine =
    statusParts.length > 0
      ? `Mira · ${statusParts.join(" · ")}`
      : t("tray.statusReady");

  const tooltip =
    statusParts.length > 0 ? statusLine : t("tray.tooltipIdle");

  let powerStatusLine: string | undefined;
  let allowSleep: string | undefined;
  let powerPayload: TrayPowerPayload | undefined;
  let powerQuickLabels:
    | Pick<
        TrayLabels,
        | "powerSubmenuLabel"
        | "keepRunningLabel"
        | "preventSleepLabel"
        | "graceSubmenuLabel"
        | "graceImmediate"
        | "grace2m"
        | "grace5m"
        | "grace15m"
        | "grace30m"
        | "graceCustom"
      >
    | undefined;

  if (power) {
    let powerSubmenuLabel = t("tray.powerSubmenu");
    if (power.state === "holding") {
      powerSubmenuLabel = t("tray.powerSubmenuHolding");
      powerStatusLine = t("tray.powerHolding");
      allowSleep = t("tray.allowSleep");
    } else if (power.state === "grace") {
      powerSubmenuLabel = t("tray.powerSubmenuGrace");
      powerStatusLine = t("tray.powerGrace", {
        remaining: formatPowerRemaining(power.graceRemainingSeconds, t),
      });
      allowSleep = t("tray.allowSleep");
    } else if (power.config.preventSleep) {
      powerStatusLine = power.supported
        ? t("tray.powerArmed")
        : t("tray.powerUnsupported");
    } else {
      powerStatusLine = t("tray.powerAllowed");
    }

    const graceSecs = power.config.graceSeconds;
    const graceCurrentLabel =
      graceSecs === 0
        ? t("settings.general.powerGraceImmediate")
        : graceSecs === 120
          ? t("settings.general.powerGrace2m")
          : graceSecs === 300
            ? t("settings.general.powerGrace5m")
            : graceSecs === 900
              ? t("settings.general.powerGrace15m")
              : graceSecs === 1800
                ? t("settings.general.powerGrace30m")
                : t("settings.general.powerGraceCustom", { seconds: graceSecs });

    powerPayload = {
      keepRunning: power.config.keepRunning,
      preventSleep: power.config.preventSleep,
      graceSeconds: graceSecs,
      supported: power.supported,
    };

    powerQuickLabels = {
      powerSubmenuLabel,
      keepRunningLabel: t("settings.general.powerKeepRunning"),
      preventSleepLabel: t("settings.general.powerPreventSleep"),
      graceSubmenuLabel: t("tray.powerGraceSubmenu", {
        value: graceCurrentLabel,
      }),
      graceImmediate: t("settings.general.powerGraceImmediate"),
      grace2m: t("settings.general.powerGrace2m"),
      grace5m: t("settings.general.powerGrace5m"),
      grace15m: t("settings.general.powerGrace15m"),
      grace30m: t("settings.general.powerGrace30m"),
      graceCustom: t("settings.general.powerGraceCustom", {
        seconds: graceSecs,
      }),
    };
  }

  return {
    labels: {
      statusLine,
      ...(powerStatusLine ? { powerStatusLine } : {}),
      ...(allowSleep ? { allowSleep } : {}),
      ...(powerQuickLabels ?? {}),
      unattendedLabel: t("hosting.entry.trayToggle"),
      showWindow: t("tray.showWindow"),
      newThread: t("tray.newThread"),
      openFolder: t("tray.openFolder"),
      commandPalette: t("tray.commandPalette"),
      settings: t("tray.settings"),
      closeWindow: t("tray.closeWindow"),
      quit: t("tray.quit"),
      tooltip,
    },
    activeItems,
    ...(power ? { keepRunning: power.config.keepRunning } : {}),
    unattendedOn,
    ...(powerPayload ? { power: powerPayload } : {}),
  };
}

export async function syncKeepRunningToShell(
  keepRunning: boolean,
): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  try {
    await invoke("set_keep_running", { keepRunning });
  } catch {
    // Ignore transient shell IPC errors during startup/teardown.
  }
}

export async function syncTrayMenuToShell(
  payload: TraySyncPayload,
): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  try {
    await invoke("sync_tray_state", { payload });
  } catch {
    // Ignore transient shell IPC errors during startup/teardown.
  }
}

export function subscribeTrayActions(
  onAction: (action: TrayActionPayload) => void,
): () => void {
  if (!isTauriEnvironment()) {
    return () => {};
  }
  let active = true;
  const unlistenPromise = listen<TrayActionPayload>("tray:action", (event) => {
    if (active && event.payload) {
      onAction(event.payload);
    }
  });
  return () => {
    active = false;
    void unlistenPromise.then((unlisten) => unlisten());
  };
}

export type CloseWindowAction = "return-to-new-session" | "close-window";

/**
 * Resolves the two-step Cmd/Ctrl+W behavior:
 * - While viewing an active session (not on the empty new-session page),
 *   pressing Cmd/Ctrl+W returns to the new-session page.
 * - Pressing Cmd/Ctrl+W again on the new-session page closes the app window.
 */
export function resolveCloseWindowAction(input: {
  readonly activeSessionId: string | null;
  readonly loadingHistory: boolean;
  readonly isChildSession: boolean;
  readonly hasMessages: boolean;
  readonly hasActiveAgent: boolean;
}): CloseWindowAction {
  const isNewSessionPage =
    !input.hasActiveAgent &&
    (!input.activeSessionId ||
      (!input.loadingHistory && !input.isChildSession && !input.hasMessages));
  return isNewSessionPage ? "close-window" : "return-to-new-session";
}

export async function closeDesktopWindow(): Promise<void> {
  if (isTauriEnvironment()) {
    await invoke("close_main_window");
    return;
  }
  window.close();
}

export async function quitDesktopApp(): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  await invoke("quit_app");
}

/** Completes the hold-to-quit gesture; on macOS the exit waits for key release. */
export async function holdQuitDesktopApp(): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  await invoke("hold_quit_app");
}
