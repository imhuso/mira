import type { StorageRun } from "@mira/ui-api";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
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

const RECENT = 3;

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
  const [expanded, setExpanded] = useState(false);
  const finished = runs?.filter((run) => !isActiveRun(run));
  // Routine automatic runs that found nothing to do only show in the full list.
  const recent = (finished ?? [])
    .filter(
      (run) =>
        run.trigger === "manual" || run.state !== "done" || run.removed > 0 || run.failed > 0,
    )
    .slice(0, RECENT);
  const shown = expanded ? (finished ?? []) : recent;

  return (
    <SettingsSection
      id="storage.history"
      title={t("settings.storage.history.title")}
      actions={
        finished && finished.length > recent.length ? (
          <Button
            variant="ghost"
            size="sm"
            className="touch-target"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? "settings.storage.showLess" : "settings.storage.showAll")}
          </Button>
        ) : undefined
      }
    >
      {error && <SettingsNotice message={error} onRetry={onRetry} />}
      {!finished && !error && (
        <SettingsCard>
          <ListSkeleton rows={3} />
        </SettingsCard>
      )}
      {finished && (
        <SettingsCard>
          {shown.length === 0 && (
            <p className="px-4 py-3 text-[12px] text-[var(--fg-subtle)]">
              {t(
                finished.length === 0
                  ? "settings.storage.history.empty"
                  : "settings.storage.history.quiet",
              )}
            </p>
          )}
          {shown.map((run) => (
            <SettingsDisclosure
              key={run.id}
              summary={
                <span className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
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
                  <span className="text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                    {storageRunSummary(run, t, i18n.language)}
                  </span>
                </span>
              }
            >
              <div className="px-4 pb-3">
                <StorageRunDetails run={run} />
              </div>
            </SettingsDisclosure>
          ))}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
