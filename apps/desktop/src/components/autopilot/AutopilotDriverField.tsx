import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { StatusDot } from "../ui/status-dot.tsx";
import { type AutopilotDriverView, useAutopilotStore } from "../../store/autopilot-store.ts";
import { useSecretaryStore } from "../../store/secretary-store.ts";
import { Select } from "../ui/select.tsx";
import {
  formatAutopilotDriverDescription,
  formatAutopilotDriverLabel,
} from "./autopilot-helpers.ts";

/** Drivers that can be chosen right now: `secretary` needs the optional secretary. */
export function useSelectableAutopilotDrivers(): readonly AutopilotDriverView[] {
  const drivers = useAutopilotStore((s) => s.drivers);
  const secretaryEnabled = useSecretaryStore((s) => s.enabled === true);
  return secretaryEnabled ? drivers : drivers.filter((d) => d.id !== "secretary");
}

/** True when a project is driven by the secretary while the secretary is turned off. */
export function useAutopilotDriverUnavailable(driverId: string | undefined): boolean {
  // `null` means Core has not answered yet, which is not "off".
  const secretaryEnabled = useSecretaryStore((s) => s.enabled);
  return driverId === "secretary" && secretaryEnabled === false;
}

export function AutopilotDriverUnavailableNotice({ className }: { readonly className?: string }) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="autopilot-driver-unavailable-notice"
      role="status"
      className={cn(
        "ui-fade-up flex items-start gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--warning)_24%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_6%,transparent)] px-2.5 py-2",
        className,
      )}
    >
      <span className="flex h-[18px] shrink-0 items-center">
        <StatusDot tone="waiting" size="sm" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-medium leading-[18px] text-[var(--fg)]">
          {t("autopilot.driverUnavailable.title")}
        </div>
        <div className="mt-0.5 text-[11px] leading-4 text-[var(--fg-muted)]">
          {t("autopilot.driverUnavailable.detail")}
        </div>
      </div>
    </div>
  );
}

/** The one driver picker, shared by the start and change-driver dialogs. */
export function AutopilotDriverField({
  drivers,
  value,
  disabled,
  onChange,
}: {
  readonly drivers: readonly AutopilotDriverView[];
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (driverId: string) => void;
}) {
  const { t } = useTranslation();
  const active = drivers.find((d) => d.id === value);
  return (
    <div className="space-y-1.5" data-testid="autopilot-driver-field">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[12.5px] font-medium text-[var(--fg)]">
          {t("autopilot.start.driver")}
        </div>
        <Select
          size="sm"
          align="end"
          aria-label={t("autopilot.start.driver")}
          value={value}
          disabled={disabled}
          onValueChange={onChange}
          className="touch-target min-w-[168px] max-w-[220px]"
          options={drivers.map((d) => ({
            value: d.id,
            label: formatAutopilotDriverLabel(d, t),
            description: formatAutopilotDriverDescription(d, t),
          }))}
        />
      </div>
      <div className="min-h-[32px] text-[11px] leading-[16px] text-[var(--fg-muted)]">
        {active ? formatAutopilotDriverDescription(active, t) : ""}
      </div>
    </div>
  );
}
