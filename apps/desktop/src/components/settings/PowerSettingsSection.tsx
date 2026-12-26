import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useAutostartStore } from "../../store/autostart-store.ts";
import { useDaemonStore } from "../../store/daemon-store.ts";
import { usePowerStore } from "../../store/power-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { SegmentedControl, type SegmentedOption } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";

const GRACE_PRESETS = [0, 120, 300, 900, 1800] as const;

const GRACE_LABEL_KEYS: Record<number, string> = {
  0: "settings.general.powerGraceImmediate",
  120: "settings.general.powerGrace2m",
  300: "settings.general.powerGrace5m",
  900: "settings.general.powerGrace15m",
  1800: "settings.general.powerGrace30m",
};

export function PowerSettingsSection() {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const snapshot = usePowerStore((s) => s.snapshot);
  const fetchPower = usePowerStore((s) => s.fetchPower);
  const updatePower = usePowerStore((s) => s.updatePower);
  const autostartStatus = useAutostartStore((s) => s.status);
  const fetchAutostart = useAutostartStore((s) => s.fetchAutostart);
  const updateAutostart = useAutostartStore((s) => s.updateAutostart);
  const daemonStatus = useDaemonStore((s) => s.status);
  const daemonResident = daemonStatus?.installed === true || daemonStatus?.mode === "launchd";

  useEffect(() => {
    if (connectionState === "connected") {
      void fetchPower();
      void fetchAutostart();
    }
  }, [connectionState, fetchPower, fetchAutostart]);

  const { keepRunning, preventSleep, graceSeconds } = snapshot.config;
  const supported = snapshot.supported;
  const autostartSupported = autostartStatus.supported;
  const { enabled: autostartEnabled, minimized: autostartMinimized } = autostartStatus.config;

  const isPreset = (GRACE_PRESETS as readonly number[]).includes(graceSeconds);
  const graceOptions: SegmentedOption<string>[] = GRACE_PRESETS.map((sec) => ({
    value: String(sec),
    label: t(GRACE_LABEL_KEYS[sec] ?? "settings.general.powerGraceImmediate"),
  }));
  if (!isPreset) {
    graceOptions.push({
      value: String(graceSeconds),
      label: t("settings.general.powerGraceCustom", { seconds: graceSeconds }),
    });
  }

  return (
    <section>
      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
        {t("settings.general.powerSection")}
      </div>
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        {/* Launch at login */}
        <div
          data-setting-id="general.autostart.enabled"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.autostartEnabled")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
              {autostartSupported
                ? t("settings.general.autostartEnabledHint")
                : t("settings.general.autostartUnsupportedHint")}
            </div>
          </div>
          <Switch
            checked={autostartSupported && autostartEnabled}
            disabled={!autostartSupported}
            onCheckedChange={(checked) => {
              void updateAutostart({ enabled: checked }).catch((err) => {
                toast.error(formatUserError(err, t));
              });
            }}
            aria-label={t("settings.general.autostartEnabled")}
          />
        </div>

        {/* Silent launch to system tray disclosed when launch-at-login is active */}
        <div className="ui-disclosure" data-open={autostartSupported && autostartEnabled}>
          <div className="ui-disclosure-inner">
            <div
              data-setting-id="general.autostart.minimized"
              className="flex items-center justify-between gap-4 border-t border-[var(--border)] px-4 py-3"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--fg)]">
                  {t("settings.general.autostartMinimized")}
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                  {t("settings.general.autostartMinimizedHint")}
                </div>
              </div>
              <Switch
                checked={autostartMinimized}
                disabled={!autostartSupported || !autostartEnabled}
                onCheckedChange={(checked) => {
                  void updateAutostart({ minimized: checked }).catch((err) => {
                    toast.error(formatUserError(err, t));
                  });
                }}
                aria-label={t("settings.general.autostartMinimized")}
              />
            </div>
          </div>
        </div>

        {/* Keep running after closing the window */}
        <div
          data-setting-id="general.power.keepRunning"
          className="flex items-center justify-between gap-4 border-t border-[var(--border)] px-4 py-3"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.powerKeepRunning")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
              {daemonResident
                ? t("settings.general.powerKeepRunningDaemonHint")
                : t("settings.general.powerKeepRunningHint")}
            </div>
          </div>
          <Switch
            checked={keepRunning}
            onCheckedChange={(checked) => updatePower({ keepRunning: checked })}
            aria-label={t("settings.general.powerKeepRunning")}
          />
        </div>

        {/* Prevent sleep while tasks run */}
        <div
          data-setting-id="general.power.preventSleep"
          className="flex items-center justify-between gap-4 border-t border-[var(--border)] px-4 py-3"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.powerPreventSleep")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
              {supported
                ? t("settings.general.powerPreventSleepHint")
                : t("settings.general.powerUnsupportedHint", {
                    reason:
                      snapshot.unsupportedReason ?? t("settings.general.powerUnsupportedFallback"),
                  })}
            </div>
          </div>
          <Switch
            checked={supported && preventSleep}
            disabled={!supported}
            onCheckedChange={(checked) => updatePower({ preventSleep: checked })}
            aria-label={t("settings.general.powerPreventSleep")}
          />
        </div>

        {/* Grace period & footnote disclosed only while sleep prevention is active */}
        <div className="ui-disclosure" data-open={supported && preventSleep}>
          <div className="ui-disclosure-inner">
            <div className="border-t border-[var(--border)]">
              <div
                data-setting-id="general.power.grace"
                className="flex items-center justify-between gap-4 px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--fg)]">
                    {t("settings.general.powerGraceLabel")}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                    {t("settings.general.powerGraceHint")}
                  </div>
                </div>
                <SegmentedControl
                  ariaLabel={t("settings.general.powerGraceLabel")}
                  value={String(graceSeconds)}
                  disabled={!supported || !preventSleep}
                  onValueChange={(next) => {
                    const parsed = Number(next);
                    if (Number.isInteger(parsed) && parsed >= 0) {
                      void updatePower({ graceSeconds: parsed });
                    }
                  }}
                  options={graceOptions}
                />
              </div>

              <div className="px-4 pb-3 pt-0.5">
                <p className="text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                  {t("settings.general.powerFootnote")}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
