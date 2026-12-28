import type { UpdateStatus } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { CircleArrowUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useCommandsAllowed } from "../../lib/use-command-allowed.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { useUpdateStore } from "../../store/update-store.ts";

const REQUIRED_COMMANDS = ["update.status", "update.install"] as const;

/** Undefined while there is nothing to point out. */
function describeUpdate(status: UpdateStatus, t: TFunction): string | undefined {
  switch (status.phase) {
    case "downloading": {
      const { received, total } = status.progress ?? { received: 0, total: 1 };
      return t("settings.general.updateDownloading", { percent: Math.floor((received / total) * 100) });
    }
    case "installing":
    case "switching":
      return t("settings.general.updateInstalling");
    case "restart-required":
      return undefined;
    // A repeated check must not make the indicator blink.
    case "checking":
    case "idle":
      return status.supported && status.available && !status.available.downgrade
        ? t("sidebar.updateAvailable", { version: status.available.version })
        : undefined;
  }
}

/** Stays visible while a newer version can be installed; opens the update settings. */
export function UpdateIndicator({ placement }: { readonly placement: "sidebar" | "topbar" }) {
  const { t } = useTranslation();
  const allowed = useCommandsAllowed(REQUIRED_COMMANDS);
  const status = useUpdateStore((s) => s.status);
  const openSettingsItem = useSettingsStore((s) => s.openSettingsItem);
  const label = allowed && status ? describeUpdate(status, t) : undefined;
  if (!status || !label) return null;

  const sidebar = placement === "sidebar";
  const waiting = status.phase === "idle" || status.phase === "checking";
  const button = (
    <button
      type="button"
      onClick={() => openSettingsItem("general.update")}
      className={cn(
        "ui-fade-in flex cursor-pointer items-center gap-2 rounded-[7.5px] bg-[var(--brand-soft)] font-medium text-[var(--brand)] transition-opacity duration-[120ms] ease-[var(--ease)] hover:opacity-85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
        sidebar ? "h-8 w-full min-w-0 px-2.5 text-[12.5px]" : "ml-1 h-7 shrink-0 px-2 text-[12px]",
      )}
    >
      <CircleArrowUp className="size-[15px] shrink-0" strokeWidth={1.5} />
      <span className="truncate tabular-nums">{label}</span>
      {sidebar && waiting && <span className="ml-auto shrink-0">{t("sidebar.updateAction")}</span>}
    </button>
  );
  return sidebar ? <div className="px-2.5 pt-1.5">{button}</div> : button;
}
