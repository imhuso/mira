import type { UpdateChannel, UpdateStatus } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useCommandsAllowed } from "../../lib/use-command-allowed.ts";
import { useDaemonStore } from "../../store/daemon-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { useUpdateStore } from "../../store/update-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";

const UPDATE_COMMANDS = [
  "update.status",
  "update.check",
  "update.install",
  "update.switchNow",
  "update.channel",
  "update.autoCheck",
] as const;

function describeStatus(status: UpdateStatus, t: TFunction): string {
  switch (status.phase) {
    case "checking":
      return t("settings.general.updateChecking");
    case "downloading": {
      const { received, total } = status.progress ?? { received: 0, total: 1 };
      return t("settings.general.updateDownloading", { percent: Math.floor((received / total) * 100) });
    }
    case "installing":
      return t("settings.general.updateInstalling");
    case "switching":
      return t("settings.general.updateSwitching");
    case "restart-required":
      return t("settings.general.updateRestartRequired");
    case "idle":
      break;
  }
  if (!status.supported) return t("settings.general.updateUnsupported");
  if (status.error) return t(`settings.general.updateErrors.${status.error.code}`);
  if (status.available) {
    return t(
      status.available.downgrade
        ? "settings.general.updateOlderAvailable"
        : "settings.general.updateAvailable",
      { version: status.available.version },
    );
  }
  return t(status.lastCheckedAt ? "settings.general.updateUpToDate" : "settings.general.updateHint");
}

export function UpdateSettingsSection() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const allowed = useCommandsAllowed(UPDATE_COMMANDS);
  const status = useUpdateStore((s) => s.status);
  const fetchUpdate = useUpdateStore((s) => s.fetchUpdate);
  const checkUpdate = useUpdateStore((s) => s.checkUpdate);
  const installUpdate = useUpdateStore((s) => s.installUpdate);
  const switchUpdateNow = useUpdateStore((s) => s.switchUpdateNow);
  const setUpdateChannel = useUpdateStore((s) => s.setUpdateChannel);
  const setUpdateAutoCheck = useUpdateStore((s) => s.setUpdateAutoCheck);
  const reopenDesktopApp = useDaemonStore((s) => s.reopenDesktopApp);
  const [confirmDowngrade, setConfirmDowngrade] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState(false);

  useEffect(() => {
    if (connected && allowed) void fetchUpdate();
  }, [connected, allowed, fetchUpdate]);

  if (!allowed || !status) return null;

  const { available, phase } = status;
  const run = (action: () => Promise<void>) => {
    action().catch((err: unknown) => {
      // Failed checks and installs are described in the row itself.
      if (!useUpdateStore.getState().status?.error) toast.error(formatUserError(err, t));
    });
  };

  return (
    <section>
      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
        {t("settings.general.updateSection")}
      </div>
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div
          data-setting-id="general.update"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
        >
          <div className="min-w-0 flex-1 basis-[200px]">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.updateLabel", { version: status.currentVersion })}
            </div>
            <div role="status" className="mt-0.5 text-[11.5px] tabular-nums text-[var(--fg-muted)]">
              {describeStatus(status, t)}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {available && phase === "idle" && (
              <Button size="sm" variant="secondary" onClick={() => void openExternalUrl(available.url)}>
                {t("settings.general.updateNotes")}
              </Button>
            )}
            {phase === "restart-required" ? (
              <Button size="sm" variant="secondary" onClick={() => run(reopenDesktopApp)}>
                {t("composer.banners.reopenApp")}
              </Button>
            ) : phase === "switching" ? (
              <Button size="sm" variant="secondary" onClick={() => setConfirmSwitch(true)}>
                {t("settings.general.updateSwitchNow")}
              </Button>
            ) : available && status.supported ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={phase !== "idle"}
                onClick={() =>
                  available.downgrade
                    ? setConfirmDowngrade(true)
                    : run(() => installUpdate({ allowDowngrade: false }))
                }
              >
                {t("settings.general.updateInstall")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                disabled={phase !== "idle" || !status.supported}
                onClick={() => run(checkUpdate)}
              >
                {t("settings.general.updateCheck")}
              </Button>
            )}
          </div>
        </div>
        <div
          data-setting-id="general.updateChannel"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
        >
          <div className="min-w-0 flex-1 basis-[200px]">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.updateChannelLabel")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
              {t("settings.general.updateChannelHint")}
            </div>
          </div>
          <SegmentedControl<UpdateChannel>
            size="sm"
            ariaLabel={t("settings.general.updateChannelLabel")}
            value={status.channel}
            disabled={phase !== "idle"}
            options={[
              { value: "stable", label: t("settings.general.updateChannelStable") },
              { value: "beta", label: t("settings.general.updateChannelBeta") },
            ]}
            onValueChange={(channel) => run(() => setUpdateChannel(channel))}
          />
        </div>
        <div
          data-setting-id="general.updateAutoCheck"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.updateAutoCheckLabel")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
              {t("settings.general.updateAutoCheckHint")}
            </div>
          </div>
          <Switch
            checked={status.autoCheck}
            disabled={!status.supported}
            onCheckedChange={(checked) => run(() => setUpdateAutoCheck(checked))}
            aria-label={t("settings.general.updateAutoCheckLabel")}
          />
        </div>
      </div>
      <ConfirmDialog
        open={confirmDowngrade && available !== undefined}
        title={t("settings.general.updateDowngradeTitle", { version: available?.version ?? "" })}
        description={t("settings.general.updateDowngradeDescription", {
          version: available?.version ?? "",
          current: status.currentVersion,
        })}
        confirmLabel={t("settings.general.updateInstall")}
        cancelLabel={t("common.cancel")}
        onCancel={() => setConfirmDowngrade(false)}
        onConfirm={() => {
          setConfirmDowngrade(false);
          run(() => installUpdate({ allowDowngrade: true }));
        }}
      />
      <ConfirmDialog
        open={confirmSwitch}
        title={t("settings.general.updateSwitchNowTitle")}
        description={t("settings.general.updateSwitchNowDescription")}
        confirmLabel={t("settings.general.updateSwitchNow")}
        cancelLabel={t("common.cancel")}
        onCancel={() => setConfirmSwitch(false)}
        onConfirm={() => {
          setConfirmSwitch(false);
          run(switchUpdateNow);
        }}
      />
    </section>
  );
}
