import type { StorageRun } from "@mira/ui-api";
import { useTranslation } from "react-i18next";
import { Badge } from "../ui/badge.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { formatFullTimestamp } from "../unattended/unattended-helpers.ts";
import { StorageRunDetails } from "./StorageRunDetails.tsx";
import {
  SettingsCard,
  SettingsDisclosure,
  SettingsNotice,
  SettingsSection,
} from "./settings-layout.tsx";
import { isActiveRun, storageRunSummary } from "./storage-view.ts";

/** One line about the latest cleanup that did something; opens to every finished one. */
export function StorageHistorySection({
  runs,
  error,
  onRetry,
}: {
  readonly runs: readonly StorageRun[] | null;
  readonly error: string | undefined;
  readonly onRetry: () => void;
}) {
  const { t, i18n } = useTranslation();
  const finished = runs?.filter((run) => !isActiveRun(run));
  const latest = finished?.find(
    (run) =>
      run.trigger === "manual" ||
      run.state !== "done" ||
      run.removed > 0 ||
      run.failed > 0 ||
      run.freedBytes > 0,
  );
  const line = (run: StorageRun, prefix?: string) => (
    <span className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
      <span className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--fg)]">
        {prefix && <span className="text-[var(--fg-muted)]">{prefix}</span>}
        {t(`settings.storage.history.trigger.${run.trigger}`)}
        <span className="text-[11.5px] text-[var(--fg-subtle)]">
          {formatFullTimestamp(run.finishedAt ?? run.startedAt, i18n.language)}
        </span>
        {run.state !== "done" && (
          <Badge variant="warning">{t(`settings.storage.history.state.${run.state}`)}</Badge>
        )}
      </span>
      <span className="text-[11.5px] tabular-nums text-[var(--fg-muted)]">
        {storageRunSummary(run, t, i18n.language)}
      </span>
    </span>
  );

  return (
    <SettingsSection id="storage.history" title={t("settings.storage.history.title")}>
      {error && <SettingsNotice message={error} onRetry={onRetry} />}
      {!finished && !error && (
        <SettingsCard>
          <ListSkeleton rows={1} />
        </SettingsCard>
      )}
      {finished && (
        <SettingsCard>
          {finished.length === 0 ? (
            <p className="px-4 py-3 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.storage.history.empty")}
            </p>
          ) : (
            <SettingsDisclosure
              summary={
                latest ? (
                  line(latest, t("settings.storage.history.latest"))
                ) : (
                  <span className="text-[12px] text-[var(--fg-muted)]">
                    {t("settings.storage.history.quiet")}
                  </span>
                )
              }
            >
              <div className="max-h-[320px] overflow-y-auto border-t border-[var(--border)]">
                {finished.map((run) => (
                  <SettingsDisclosure key={run.id} summary={line(run)}>
                    <div className="px-4 pb-3">
                      <StorageRunDetails run={run} />
                    </div>
                  </SettingsDisclosure>
                ))}
              </div>
            </SettingsDisclosure>
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
