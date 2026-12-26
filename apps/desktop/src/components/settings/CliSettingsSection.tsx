import type { CliShimStatus } from "@mira/ui-api";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { formatUserError } from "../../lib/humanize-error.ts";

export function CliSettingsSection() {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const [status, setStatus] = useState<CliShimStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setStatus(
        await getCoreClient().query<Record<string, never>, CliShimStatus>({
          name: "cli.status",
          params: {},
        }),
      );
    } catch {
      // Ignore transient disconnect errors.
    }
  }, []);

  useEffect(() => {
    if (connectionState === "connected") {
      void refresh();
    }
  }, [connectionState, refresh]);

  const run = async (name: "cli.install" | "cli.uninstall") => {
    setBusy(true);
    try {
      setStatus(
        await getCoreClient().dispatch<Record<string, never>, CliShimStatus>({
          name,
          payload: {},
        }),
      );
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  let hint: string;
  if (!status) {
    hint = t("settings.general.cliHint");
  } else if (!status.supported) {
    hint = t("settings.general.cliUnsupported");
  } else if (status.conflict) {
    hint = t("settings.general.cliConflict", { path: status.linkPath });
  } else if (status.installed) {
    hint = status.pathConfigured
      ? t("settings.general.cliInstalled", { path: status.linkPath })
      : t("settings.general.cliInstalledReopen", { path: status.linkPath });
  } else {
    hint = t("settings.general.cliNotInstalled");
  }

  const installed = status?.installed === true;

  return (
    <section>
      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
        {t("settings.general.cliSection")}
      </div>
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div
          data-setting-id="general.cli"
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.general.cliLabel")}
            </div>
            <div className="mt-0.5 break-all text-[11.5px] text-[var(--fg-subtle)]">
              {hint}
            </div>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !status?.supported}
            onClick={() => void run(installed ? "cli.uninstall" : "cli.install")}
          >
            {installed
              ? t("settings.general.cliUninstall")
              : t("settings.general.cliInstall")}
          </Button>
        </div>
      </div>
    </section>
  );
}
