import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useConfigKeyWritable } from "../../lib/use-config-key-writable.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";

const ENABLED_KEY = "autopilot.driverTakeover.enabled";
const MINUTES_KEY = "autopilot.driverTakeover.timeoutMinutes";

/** Automatic takeover of an unresponsive external Autopilot driver. */
export function DriverTakeoverSection() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const canSetEnabled = useConfigKeyWritable(ENABLED_KEY);
  const canSetMinutes = useConfigKeyWritable(MINUTES_KEY);
  // `null` until Core answered: the controls stay disabled rather than guess.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [savedMinutes, setSavedMinutes] = useState<number | null>(null);
  const [minutesInput, setMinutesInput] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [enabledRes, minutesRes] = await Promise.all(
        [ENABLED_KEY, MINUTES_KEY].map((key) =>
          getCoreClient().query<{ key: string }, { value?: unknown }>({
            name: "config.get",
            params: { key },
          }),
        ),
      );
      const minutes = Number(minutesRes?.value);
      setEnabled(enabledRes?.value !== false);
      setSavedMinutes(minutes);
      setMinutesInput(String(minutes));
      setInvalid(false);
    } catch (err) {
      setErrorText(formatUserError(err, t));
    }
  }, [t]);

  useEffect(() => {
    if (!connected) return;
    void load();
    return getCoreClient().subscribe("config.updated", (payload) => {
      const key = (payload as { key?: string } | undefined)?.key;
      if (key === ENABLED_KEY || key === MINUTES_KEY) void load();
    });
  }, [connected, load]);

  const save = async (key: string, value: boolean | number) => {
    setErrorText(null);
    try {
      await getCoreClient().dispatch({
        name: "config.set",
        payload: { key, value, scope: "global" },
      });
      return true;
    } catch (err) {
      setErrorText(formatUserError(err, t));
      return false;
    }
  };

  const toggle = async (next: boolean) => {
    setEnabled(next);
    if (!(await save(ENABLED_KEY, next))) setEnabled(!next);
  };

  const commitMinutes = async () => {
    const next = Number(minutesInput.trim());
    if (!Number.isSafeInteger(next) || next < 1) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setMinutesInput(String(next));
    if (next === savedMinutes) return;
    if (await save(MINUTES_KEY, next)) setSavedMinutes(next);
  };

  const message = invalid ? t("automation.driverTakeover.invalidMinutes") : errorText;

  return (
    <section data-setting-id="automation.driverTakeover" className="ui-fade-in space-y-2">
      <div className="px-0.5">
        <h3 className="text-[12.5px] font-medium text-[var(--fg)]">
          {t("automation.driverTakeover.section")}
        </h3>
      </div>
      <div className="space-y-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3.5 shadow-[var(--shadow-card)]">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <span className="text-[13px] font-medium text-[var(--fg)]">
              {t("automation.driverTakeover.enabled")}
            </span>
            <p className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
              {t("automation.driverTakeover.enabledDesc")}
            </p>
          </div>
          <Switch
            aria-label={t("automation.driverTakeover.enabled")}
            checked={enabled === true}
            disabled={!connected || !canSetEnabled || enabled === null}
            onCheckedChange={(next) => void toggle(next)}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <span className="text-[13px] font-medium text-[var(--fg)]">
              {t("automation.driverTakeover.minutes")}
            </span>
            <p
              role={message ? "alert" : undefined}
              className={cn(
                "mt-0.5 text-[12px] leading-4",
                message ? "text-[var(--danger)]" : "text-[var(--fg-muted)]",
              )}
            >
              {message ??
                (canSetMinutes
                  ? t("automation.driverTakeover.minutesDesc")
                  : t("settings.remote.configReadOnlyHint"))}
            </p>
          </div>
          <Input
            type="number"
            min={1}
            step={1}
            size="sm"
            tabular
            className="w-40"
            aria-label={t("automation.driverTakeover.minutes")}
            aria-invalid={invalid}
            value={minutesInput}
            disabled={!connected || !canSetMinutes || enabled !== true}
            onChange={(e) => {
              setMinutesInput(e.target.value);
              setInvalid(false);
            }}
            onBlur={() => void commitMinutes()}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
        </div>
      </div>
    </section>
  );
}
