import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteShell } from "../lib/core-client.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { clearRelaunch, readRelaunch, saveRelaunch } from "../lib/update-relaunch.ts";
import { useCommandAllowed } from "../lib/use-command-allowed.ts";
import { DESKTOP_UI_VERSION, useDaemonStore } from "../store/daemon-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { toast } from "../store/toast-store.ts";
import { useUpdateStore } from "../store/update-store.ts";
import { MiraLogo } from "./ui/mira-logo.tsx";

const CORE_POLL_MS = 1_000;
/** Longer than the Composer takes to store the draft. */
const REOPEN_DELAY_MS = 500;
/** After this the regular connection notices, which offer a retry, are more useful. */
const OVERLAY_TIMEOUT_MS = 60_000;

interface Restart {
  readonly version: string;
  /**
   * `core`: waiting for the new Core. `reopen`: replacing this window.
   * `finish`: this is the new window, waiting for its first connection.
   */
  readonly stage: "core" | "reopen" | "finish";
}

/**
 * Finishes an installed update without further clicks: covers the window while Core restarts,
 * then reopens the app, and keeps covering the new window until it is connected.
 */
export function UpdateRestartOverlay() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const phase = useUpdateStore((s) => s.status?.phase);
  const errorCode = useUpdateStore((s) => s.status?.error?.code);
  const target = useUpdateStore((s) => s.status?.available?.version);
  const resident = useDaemonStore((s) => s.status?.installed === true);
  const allowed = useCommandAllowed("update.status");
  const [restart, setRestart] = useState<Restart | null>(() => {
    const version = readRelaunch();
    return version ? { version, stage: "finish" } : null;
  });
  const [timedOut, setTimedOut] = useState(false);
  /** One attempt per installed update, so a failure leaves the manual button instead of looping. */
  const attemptedRef = useRef(false);
  /** An update is being installed, so a failure must be reported wherever the user is. */
  const installingRef = useRef(false);
  const overlayRef = useRef<HTMLDivElement>(null);
  const stage = restart?.stage;
  const version = restart?.version;

  useEffect(() => {
    if (phase === "downloading") attemptedRef.current = false;
    if (stage || attemptedRef.current || !allowed || !target) return;
    // Core may stop before its last status arrives. A remote device also loses the
    // connection for other reasons.
    const coreLeft = phase === "switching" && !connected && !isRemoteShell();
    if (phase !== "restart-required" && !coreLeft) return;
    // Without the background service, Core restarts together with the app.
    const reopenNow = !resident && !isRemoteShell() && phase === "restart-required";
    setRestart({ version: target, stage: reopenNow ? "reopen" : "core" });
  }, [allowed, connected, phase, resident, stage, target]);

  useEffect(() => {
    if (
      phase === "downloading" ||
      phase === "installing" ||
      phase === "verifying" ||
      phase === "switching"
    ) {
      installingRef.current = true;
    } else if (phase && installingRef.current) {
      installingRef.current = false;
      // While the window is covered, `checkCore` reports it.
      if (phase === "idle" && errorCode && !stage) {
        toast.error(t(`settings.general.updateErrors.${errorCode}`));
      }
    }
  }, [errorCode, phase, stage, t]);

  const checkCore = useCallback(async () => {
    if (!(await useUpdateStore.getState().fetchUpdate())) return;
    const status = useUpdateStore.getState().status;
    if (!status || status.phase === "restart-required") return;
    if (status.phase === "switching") {
      // Only the connection was lost; Core still waits for running tasks.
      setRestart(null);
      return;
    }
    if (status.currentVersion === version) {
      setRestart({ version, stage: "reopen" });
      return;
    }
    attemptedRef.current = true;
    setRestart(null);
    toast.error(t(`settings.general.updateErrors.${status.error?.code ?? "install-failed"}`));
  }, [t, version]);

  useEffect(() => {
    if (stage !== "core" || !connected) return;
    void checkCore();
    const timer = setInterval(() => void checkCore(), CORE_POLL_MS);
    return () => clearInterval(timer);
  }, [checkCore, connected, stage]);

  useEffect(() => {
    if (stage !== "reopen" || !version) return;
    const timer = setTimeout(() => {
      attemptedRef.current = true;
      saveRelaunch(version);
      const daemon = useDaemonStore.getState();
      const restartAction =
        useUpdateStore.getState().status?.restartMode === "quit"
          ? daemon.quitDesktopApp()
          : daemon.reopenDesktopApp();
      restartAction.catch((err: unknown) => {
        clearRelaunch();
        setRestart(null);
        toast.error(formatUserError(err, t));
      });
    }, REOPEN_DELAY_MS);
    return () => clearTimeout(timer);
  }, [stage, t, version]);

  useEffect(() => {
    if (stage !== "finish" || !connected) return;
    clearRelaunch();
    setRestart(null);
    if (version === DESKTOP_UI_VERSION) toast.success(t("updateRestart.done", { version }));
  }, [connected, stage, t, version]);

  useEffect(() => {
    setTimedOut(false);
    if (!stage) return;
    const timer = setTimeout(() => setTimedOut(true), OVERLAY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [stage]);

  const visible = stage !== undefined && !timedOut;
  useEffect(() => {
    // Keeps typing out of the covered Composer.
    if (visible) overlayRef.current?.focus();
  }, [visible]);

  if (!visible) return null;
  return (
    <div
      ref={overlayRef}
      tabIndex={-1}
      role="status"
      aria-live="polite"
      data-window-drag-region
      data-testid="update-restart-overlay"
      className="fixed inset-0 z-[110] flex flex-col items-center justify-center bg-[var(--bg)] px-6 text-center outline-none select-none"
    >
      <MiraLogo className="pointer-events-none size-12" />
      <div className="pointer-events-none mt-4 flex items-center gap-2 text-[15px] font-medium text-[var(--fg)]">
        <Loader2 className="size-4 status-arc-spin text-[var(--fg-muted)]" strokeWidth={1.5} />
        <span>{t("updateRestart.title", { version })}</span>
      </div>
      <p className="pointer-events-none mt-1.5 text-[12.5px] text-[var(--fg-muted)]">
        {t("updateRestart.hint")}
      </p>
    </div>
  );
}
