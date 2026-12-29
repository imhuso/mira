import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StorageAutomaticSection } from "./StorageAutomaticSection.tsx";
import { StorageCleanupSection } from "./StorageCleanupSection.tsx";
import { StorageHistorySection } from "./StorageHistorySection.tsx";
import { StorageOverviewSection } from "./StorageOverviewSection.tsx";
import { StorageRunCard } from "./StorageRunCard.tsx";
import { SettingsNotice } from "./settings-layout.tsx";
import { isActiveRun } from "./storage-view.ts";
import { useStorage } from "./use-storage.ts";

export function StorageSettingsTab() {
  const { t } = useTranslation();
  const storage = useStorage();
  const { overview, runs, connected } = storage;
  /** Last run seen active here; its result stays visible until dismissed. */
  const [watchedId, setWatchedId] = useState<string | null>(null);
  /** Run started here, brought into view because its card is at the top of the page. */
  const [startedId, setStartedId] = useState<string | null>(null);
  const topRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (startedId) topRef.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }, [startedId]);

  const active = runs?.find(isActiveRun);
  const activeId = active?.id;
  useEffect(() => {
    if (activeId) setWatchedId(activeId);
  }, [activeId]);
  const shown = active ?? runs?.find((run) => run.id === watchedId);

  return (
    <div ref={topRef} className="space-y-5">
      {!connected && <SettingsNotice message={t("settings.storage.offline")} />}
      {(connected || overview) && (
        <>
          {shown && (
            <StorageRunCard
              key={shown.id}
              run={shown}
              categories={overview?.categories ?? []}
              connected={connected}
              onUpdated={(run) => storage.addRuns([run])}
              onDismiss={() => setWatchedId(null)}
            />
          )}
          <StorageOverviewSection
            overview={overview}
            error={storage.errors.overview}
            connected={connected}
            onRescan={() => void storage.loadOverview(true)}
          />
          {overview && (overview.scannedAt !== null || overview.categories.length > 0) && (
            <StorageCleanupSection
              categories={overview.categories}
              connected={connected}
              busy={active !== undefined}
              onStarted={(run) => {
                storage.addRuns([run]);
                setWatchedId(run.id);
                setStartedId(run.id);
              }}
            />
          )}
          <StorageAutomaticSection
            policy={storage.policy}
            error={storage.errors.policy}
            connected={connected}
            onRetry={() => void storage.loadPolicy()}
            onChanged={storage.setPolicy}
          />
          <StorageHistorySection
            runs={runs}
            error={storage.errors.runs}
            onRetry={() => void storage.loadRuns()}
          />
        </>
      )}
    </div>
  );
}
