import type { StorageRun } from "@mira/ui-api";
import { useTranslation } from "react-i18next";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { Badge } from "../ui/badge.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { formatFullTimestamp } from "../unattended/unattended-helpers.ts";
import { StorageDisclosure } from "./StorageDisclosure.tsx";
import { StorageNotice } from "./StorageNotice.tsx";
import { StorageRunDetails } from "./StorageRunDetails.tsx";
import { isActiveRun, STORAGE_CARD, STORAGE_LABEL } from "./storage-view.ts";

/** Finished cleanups, manual and automatic. */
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

  return (
    <section data-setting-id="storage.history" className="space-y-2">
      <h3 className={STORAGE_LABEL}>{t("settings.storage.history.title")}</h3>
      {error && <StorageNotice message={error} onRetry={onRetry} />}
      {!finished && !error && (
        <div className={STORAGE_CARD}>
          <ListSkeleton rows={3} />
        </div>
      )}
      {finished && (
        <div className={STORAGE_CARD}>
          {finished.length === 0 && (
            <p className="px-4 py-3 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.storage.history.empty")}
            </p>
          )}
          {finished.map((run) => (
            <StorageDisclosure
              key={run.id}
              summary={
                <>
                  <span className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--fg)]">
                    {t(`settings.storage.history.trigger.${run.trigger}`)}
                    <span className="text-[11.5px] text-[var(--fg-subtle)]">
                      {formatFullTimestamp(run.finishedAt ?? run.startedAt, i18n.language)}
                    </span>
                    {run.state !== "done" && (
                      <Badge variant="warning">
                        {t(`settings.storage.history.state.${run.state}`)}
                      </Badge>
                    )}
                  </span>
                  <span className="block text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                    {t("settings.storage.run.counts", {
                      removed: run.removed,
                      skipped: run.skipped,
                      failed: run.failed,
                      size: formatBytesCompact(run.freedBytes),
                    })}
                  </span>
                </>
              }
            >
              <StorageRunDetails run={run} />
            </StorageDisclosure>
          ))}
        </div>
      )}
    </section>
  );
}
