import type { UpdateErrorCode, UpdateStatus } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { CircleArrowUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandsAllowed } from "../../lib/use-command-allowed.ts";
import { toast } from "../../store/toast-store.ts";
import { useUpdateStore } from "../../store/update-store.ts";
import { Tooltip } from "../ui/tooltip.tsx";

const REQUIRED_COMMANDS = ["update.status", "update.install"] as const;

/** Failures of the last installation. The check that found the version reports its own elsewhere. */
const INSTALL_ERRORS: ReadonlySet<UpdateErrorCode> = new Set([
  "verification-failed",
  "install-failed",
  "self-check-failed",
  "self-check-timeout",
  "rolled-back",
]);

function installError(status: UpdateStatus): UpdateErrorCode | undefined {
  const code = status.error?.code;
  return code && INSTALL_ERRORS.has(code) ? code : undefined;
}

/** Undefined while there is nothing to point out. */
function describeUpdate(status: UpdateStatus, t: TFunction): string | undefined {
  switch (status.phase) {
    case "downloading": {
      const { received, total } = status.progress ?? { received: 0, total: 1 };
      return t("settings.general.updateDownloading", { percent: Math.floor((received / total) * 100) });
    }
    case "installing":
      return t("settings.general.updateInstalling");
    case "verifying":
      return t("sidebar.updateVerifying");
    case "switching":
      return t("sidebar.updateSwitching");
    case "restart-required":
      return undefined;
    // A repeated check must not make the indicator blink.
    case "checking":
    case "idle":
      return status.supported && status.available && !status.available.downgrade
        ? t(installError(status) ? "sidebar.updateFailed" : "sidebar.updateAvailable", {
            version: status.available.version,
          })
        : undefined;
  }
}

/**
 * Stays visible while a newer version can be installed. One click installs it and restarts,
 * without leaving the current view; `UpdateRestartOverlay` reports a failure after that.
 * Looks the same everywhere: `className` only positions it.
 */
export function UpdateIndicator({ className }: { readonly className: string }) {
  const { t } = useTranslation();
  const allowed = useCommandsAllowed(REQUIRED_COMMANDS);
  const status = useUpdateStore((s) => s.status);
  const installUpdate = useUpdateStore((s) => s.installUpdate);
  const label = allowed && status ? describeUpdate(status, t) : undefined;
  if (!status || !label) return null;

  const failure = installError(status);
  const waiting = status.phase === "idle" || status.phase === "checking";
  const install = () => {
    installUpdate({ allowDowngrade: false }).catch((err: unknown) => {
      const code = useUpdateStore.getState().status?.error?.code;
      toast.error(code ? t(`settings.general.updateErrors.${code}`) : formatUserError(err, t));
    });
  };
  const button = (
    <button
      type="button"
      disabled={status.phase !== "idle"}
      onClick={install}
      className={cn(
        "ui-fade-in flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-[7.5px] bg-[var(--brand-soft)] px-2.5 text-[12.5px] font-medium text-[var(--brand)] transition-opacity duration-[120ms] ease-[var(--ease)] enabled:hover:opacity-85 disabled:cursor-default focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
        className,
      )}
    >
      <CircleArrowUp className="size-[15px] shrink-0" strokeWidth={1.5} />
      <span className="truncate tabular-nums">{label}</span>
      {waiting && <span className="ml-auto shrink-0">{t(failure ? "sidebar.updateRetry" : "sidebar.updateAction")}</span>}
    </button>
  );
  return waiting ? (
    <Tooltip
      content={t(failure ? `settings.general.updateErrors.${failure}` : "settings.general.updateInstall")}
    >
      {button}
    </Tooltip>
  ) : (
    button
  );
}
