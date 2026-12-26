import { RotateCcw, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";

import { useDaemonStore } from "../../store/daemon-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { OpenInControl } from "../OpenInControl.tsx";
import { Button } from "../ui/button.tsx";

export function DaemonSettingsSection() {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const status = useDaemonStore((s) => s.status);
  const fetchDaemon = useDaemonStore((s) => s.fetchDaemon);
  const installDaemon = useDaemonStore((s) => s.installDaemon);
  const uninstallDaemon = useDaemonStore((s) => s.uninstallDaemon);
  const restartDaemon = useDaemonStore((s) => s.restartDaemon);
  const rollbackDaemon = useDaemonStore((s) => s.rollbackDaemon);

  const canInstallDaemon = useCommandAllowed("daemon.install");
  const canUninstallDaemon = useCommandAllowed("daemon.uninstall");
  const canRestartCommand = useCommandAllowed("daemon.restart");
  const canRollbackCommand = useCommandAllowed("daemon.rollback");
  const inRemoteShell = isRemoteShell();

  const [busyAction, setBusyAction] = useState<
    "install" | "uninstall" | "restart" | "rollback" | null
  >(null);

  useEffect(() => {
    if (connectionState === "connected") {
      void fetchDaemon();
    }
  }, [connectionState, fetchDaemon]);

  const handleToggleInstall = async () => {
    if (!status) {
      return;
    }
    const action = status.installed ? "uninstall" : "install";
    setBusyAction(action);
    try {
      if (action === "install") {
        await installDaemon();
        toast.success(t("settings.general.daemonInstallSuccess"));
      } else {
        await uninstallDaemon();
        toast.success(t("settings.general.daemonUninstallSuccess"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestart = async () => {
    setBusyAction("restart");
    try {
      await restartDaemon({ whenIdle: true });
      toast.message(t("settings.general.daemonRestartScheduled"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRollback = async () => {
    setBusyAction("rollback");
    try {
      const res = await rollbackDaemon();
      toast.message(
        t("settings.general.daemonRollbackScheduled", {
          version: res.toVersion,
        }),
      );
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const modeBadgeLabel = !status
    ? null
    : status.mode === "launchd"
      ? t("settings.general.daemonModeResident")
      : status.mode === "sidecar"
        ? t("settings.general.daemonModeSidecar")
        : t("settings.general.daemonModeForeground");

  let hint: string;
  if (!status) {
    hint = t("settings.general.daemonHint");
  } else if (status.pendingRestart) {
    hint = t("settings.general.daemonPendingIdle");
  } else if (status.pendingUpgrade) {
    hint = t("settings.general.daemonPendingConfirm", {
      version: status.pendingUpgrade.toVersion,
    });
  } else if (!status.supported) {
    hint = t("settings.general.daemonUnsupported");
  } else if (status.installed) {
    hint = t("settings.general.daemonInstalledHint");
  } else {
    hint = t("settings.general.daemonNotInstalledHint");
  }

  const metaParts: string[] = [];
  if (status?.version) {
    metaParts.push(status.commit ? `v${status.version} (${status.commit})` : `v${status.version}`);
  }
  if (typeof status?.pid === "number") {
    metaParts.push(`PID ${status.pid}`);
  }

  const installed = status?.installed === true;
  const canRestart =
    Boolean(status?.running) && (status?.mode !== "foreground" || status?.installed === true);
  const canRollback =
    installed &&
    Boolean(status?.previousVersionId) &&
    status?.previousVersionId !== status?.currentVersionId;

  return (
    <section>
      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
        {t("settings.general.daemonSection")}
      </div>
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div
          data-setting-id="general.daemon"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className={`size-2 shrink-0 rounded-full ${
                  status?.running
                    ? status.pendingRestart || status.pendingUpgrade
                      ? "bg-[var(--warning)]"
                      : "bg-[var(--success)]"
                    : "bg-[var(--fg-subtle)]"
                }`}
              />
              <span className="text-[13px] font-medium text-[var(--fg)]">
                {t("settings.general.daemonLabel")}
              </span>
              {modeBadgeLabel && (
                <span className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fg-muted)]">
                  {modeBadgeLabel}
                </span>
              )}
              {metaParts.length > 0 && (
                <span className="font-mono text-[11px] text-[var(--fg-subtle)]">
                  {metaParts.join(" · ")}
                </span>
              )}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">{hint}</div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!inRemoteShell && status?.logPath && (
              <OpenInControl
                targetPath={status.logPath}
                targetKind="file"
                variant="compact"
                triggerLabel={t("settings.general.daemonOpenLogs")}
                showCopyPath
              />
            )}
            {canRollbackCommand && canRollback && (
              <Button
                size="sm"
                variant="secondary"
                disabled={busyAction !== null}
                onClick={() => void handleRollback()}
              >
                <RotateCcw
                  className={`size-3.5 ${busyAction === "rollback" ? "animate-spin" : ""}`}
                  strokeWidth={1.5}
                />
                <span>{t("settings.general.daemonRollback")}</span>
              </Button>
            )}
            {canRestartCommand && (
              <Button
                size="sm"
                variant="secondary"
                disabled={busyAction !== null || !canRestart}
                onClick={() => void handleRestart()}
              >
                <RotateCw
                  className={`size-3.5 ${busyAction === "restart" ? "animate-spin" : ""}`}
                  strokeWidth={1.5}
                />
                <span>{t("settings.general.daemonRestart")}</span>
              </Button>
            )}
            {(installed ? canUninstallDaemon : canInstallDaemon) && (
              <Button
                size="sm"
                variant="secondary"
                disabled={busyAction !== null || !status?.supported}
                onClick={() => void handleToggleInstall()}
              >
                {installed
                  ? t("settings.general.daemonUninstall")
                  : t("settings.general.daemonInstall")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
