import { Coffee } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { usePowerStore } from "../store/power-store.ts";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { SegmentedControl, type SegmentedOption } from "./ui/segmented-control.tsx";
import { Switch } from "./ui/switch.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

const GRACE_PRESETS = [0, 120, 300, 900, 1800] as const;

export function PowerQuickControl({
  hideWhenIdle = false,
}: {
  readonly hideWhenIdle?: boolean;
} = {}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const snapshot = usePowerStore((s) => s.snapshot);
  const fetchPower = usePowerStore((s) => s.fetchPower);
  const updatePower = usePowerStore((s) => s.updatePower);
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (open) {
      void fetchPower();
    }
  }, [open, fetchPower]);

  useEffect(() => {
    if (snapshot.state !== "grace") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [snapshot.state, snapshot.graceEndsAt]);

  const { keepRunning, preventSleep, graceSeconds } = snapshot.config;
  const supported = snapshot.supported;
  const isHolding = snapshot.state === "holding";
  const isGrace = snapshot.state === "grace";
  const isActive = isHolding || isGrace;

  const remainingSecs =
    isGrace && snapshot.graceEndsAt !== undefined
      ? Math.max(0, Math.ceil((snapshot.graceEndsAt - now) / 1000))
      : snapshot.graceRemainingSeconds;

  const formattedRemaining =
    remainingSecs < 60
      ? t("power.durationSeconds", { count: remainingSecs })
      : remainingSecs % 60 === 0
        ? t("power.durationMinutes", { count: Math.floor(remainingSecs / 60) })
        : t("power.durationMinutesSeconds", {
            minutes: Math.floor(remainingSecs / 60),
            seconds: remainingSecs % 60,
          });

  const statusText = isHolding
    ? t("power.statusHolding")
    : isGrace
      ? t("power.statusGrace", { remaining: formattedRemaining })
      : preventSleep && supported
        ? t("power.quickArmed")
        : t("power.quickAllowed");

  const tooltipText = isHolding
    ? t("power.statusHoldingTooltip")
    : isGrace
      ? t("power.statusGraceTooltip", { remaining: formattedRemaining })
      : preventSleep && supported
        ? t("power.quickArmedTooltip")
        : t("power.quickOffTooltip");

  const isPreset = (GRACE_PRESETS as readonly number[]).includes(graceSeconds);
  const graceOptions: SegmentedOption<string>[] = [
    { value: "0", label: t("settings.general.powerGraceImmediate") },
    { value: "120", label: t("settings.general.powerGrace2m") },
    { value: "300", label: t("settings.general.powerGrace5m") },
    { value: "900", label: t("settings.general.powerGrace15m") },
    { value: "1800", label: t("settings.general.powerGrace30m") },
  ];
  if (!isPreset) {
    graceOptions.push({
      value: String(graceSeconds),
      label: t("settings.general.powerGraceCustom", { seconds: graceSeconds }),
    });
  }

  if (hideWhenIdle && !isActive && !open) {
    return null;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={tooltipText} side="bottom">
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("power.quickTitle")}
            className={cn(
              "relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-[11.5px] font-medium tabular-nums transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] data-[state=open]:bg-[var(--selected)] data-[state=open]:text-[var(--fg)]",
              isGrace
                ? "gap-1.5 rounded-full bg-[var(--surface)] px-2.5 text-[var(--fg)] hover:bg-[var(--hover)]"
                : isHolding
                  ? "w-7 text-[var(--brand)] hover:bg-[var(--hover)]"
                  : preventSleep && supported
                    ? "w-7 text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                    : "w-7 text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
            )}
          >
            {isGrace ? (
              <>
                <Coffee className="size-3.5 shrink-0 text-[var(--brand)]" strokeWidth={1.5} />
                <span className="min-w-[44px] text-center tabular-nums">
                  {formattedRemaining}
                </span>
              </>
            ) : (
              <>
                <Coffee className="size-[15px] shrink-0" strokeWidth={1.5} />
                {isHolding && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-[var(--brand)]"
                  />
                )}
              </>
            )}
          </button>
        </PopoverTrigger>
      </Tooltip>

      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={8}
        className="w-[368px] p-3.5 select-none"
      >
        {/* Header status summary */}
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
            <Coffee className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.5} />
            <span>{t("power.quickTitle")}</span>
          </div>
          <span
            className={cn(
              "inline-flex h-[18px] items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium tabular-nums",
              isActive
                ? "bg-[color-mix(in_srgb,var(--brand)_12%,transparent)] text-[var(--brand)]"
                : "bg-[var(--surface)] text-[var(--fg-muted)]",
            )}
          >
            {statusText}
          </span>
        </div>

        <div className="divide-y divide-[var(--border)]">
          {/* Keep running toggle (aligned with Settings -> General order) */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--fg)]">
                {t("power.quickKeepRunningLabel")}
              </div>
              <div className="text-[11.5px] text-[var(--fg-muted)]">
                {t("power.quickKeepRunningDesc")}
              </div>
            </div>
            <Switch
              size="sm"
              checked={keepRunning}
              onCheckedChange={(checked) => {
                void updatePower({ keepRunning: checked });
              }}
              aria-label={t("power.quickKeepRunningLabel")}
            />
          </div>

          {/* Prevent sleep toggle */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--fg)]">
                {t("power.quickPreventSleepLabel")}
              </div>
              <div className="text-[11.5px] text-[var(--fg-muted)]">
                {supported
                  ? t("power.quickPreventSleepDesc")
                  : t("settings.general.powerUnsupportedFallback")}
              </div>
            </div>
            <Switch
              size="sm"
              checked={supported && preventSleep}
              disabled={!supported}
              onCheckedChange={(checked) => {
                void updatePower({ preventSleep: checked });
              }}
              aria-label={t("power.quickPreventSleepLabel")}
            />
          </div>

          {/* Grace period */}
          <div className="pt-2.5">
            <div className="mb-1.5 text-[11.5px] font-medium text-[var(--fg-muted)]">
              {t("settings.general.powerGraceLabel")}
            </div>
            <SegmentedControl<string>
              size="sm"
              fullWidth
              disabled={!supported || !preventSleep}
              ariaLabel={t("settings.general.powerGraceLabel")}
              value={String(graceSeconds)}
              onValueChange={(next) => {
                const parsed = Number(next);
                if (Number.isInteger(parsed) && parsed >= 0) {
                  void updatePower({ graceSeconds: parsed });
                }
              }}
              options={graceOptions}
            />
            <p className="mt-2 text-[11px] leading-[15px] text-[var(--fg-subtle)]">
              {t("settings.general.powerFootnote")}
            </p>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
