import type { StorageCategoryView, StorageRun } from "@mira/ui-api";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { cancelStorageRun, confirmStorageRun } from "../../lib/storage-client.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { toast } from "../../store/toast-store.ts";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { StorageConfirmDialog } from "./StorageConfirmDialog.tsx";
import { StorageItemList } from "./StorageItemList.tsx";
import { StorageRunDetails } from "./StorageRunDetails.tsx";
import { SettingsCard } from "./settings-layout.tsx";
import { storageLabel, storageRunSummary } from "./storage-view.ts";

/** The cleanup that needs attention now: waiting for the user, running, or just finished. */
export function StorageRunCard({
  run,
  categories,
  connected,
  onUpdated,
  onDismiss,
}: {
  readonly run: StorageRun;
  readonly categories: readonly StorageCategoryView[];
  readonly connected: boolean;
  readonly onUpdated: (run: StorageRun) => void;
  readonly onDismiss: () => void;
}) {
  const { t, i18n } = useTranslation();
  const canConfirm = useCommandAllowed("storage.confirm");
  const canCancel = useCommandAllowed("storage.cancel");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The run was cancelled or expired while the user was deciding. */
  const [lapsed, setLapsed] = useState(false);
  const closeConfirm = useCallback(() => setConfirming(false), []);

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  const waiting = run.state === "awaiting_confirmation";
  const running = run.state === "running";
  // The run can end or be confirmed elsewhere while the dialog is open.
  useEffect(() => {
    if (!confirming || busy || waiting) return;
    setConfirming(false);
    setLapsed(run.state === "cancelled" && run.processed === 0);
  }, [confirming, busy, waiting, run.state, run.processed]);

  // A category Core no longer lists counts as content, so the warning never understates.
  const isContent = (id: string) => categories.find((item) => item.id === id)?.content !== false;
  const permanentCount = run.categories
    .filter((category) => isContent(category.id))
    .reduce((sum, category) => sum + category.total, 0);

  return (
    <section aria-label={t(`settings.storage.run.state.${run.state}`)}>
      <SettingsCard className="space-y-3 px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div role="status" className="min-w-0 flex-1 text-[13px] font-medium text-[var(--fg)]">
            {t(`settings.storage.run.state.${run.state}`)}
          </div>
          <div className="flex flex-wrap gap-2">
            {(waiting || running) && canCancel && (
              <Button
                variant="secondary"
                size="sm"
                className="touch-target"
                disabled={!connected || busy}
                onClick={() => void act(() => cancelStorageRun(run.id))}
              >
                {t(waiting ? "settings.storage.run.reject" : "settings.storage.run.stop")}
              </Button>
            )}
            {waiting && canConfirm && (
              <Button
                variant="danger"
                size="sm"
                className="touch-target"
                disabled={!connected || busy}
                onClick={() => setConfirming(true)}
              >
                {t("settings.storage.run.review")}
              </Button>
            )}
            {!waiting && !running && (
              <Button variant="ghost" size="sm" className="touch-target" onClick={onDismiss}>
                {t("common.close")}
              </Button>
            )}
          </div>
        </div>
        {lapsed && (
          <p role="alert" className="text-[12px] text-[var(--fg-muted)]">
            {t("settings.storage.run.lapsed")}
          </p>
        )}

        {waiting && (
          <>
            <p className="text-[12px] text-[var(--fg-muted)]">
              {t(
                canConfirm
                  ? "settings.storage.run.waitingHint"
                  : "settings.storage.run.waitingElsewhere",
              )}
            </p>
            <div className="text-[12.5px] tabular-nums text-[var(--fg)]">
              <p>
                {t("settings.storage.preview.summary", {
                  count: run.total,
                  size: formatBytesCompact(run.estimatedBytes),
                })}
              </p>
              {run.olderThanDays !== undefined && (
                <p className="text-[12px] text-[var(--fg-muted)]">
                  {run.olderThanDays > 0
                    ? t("settings.storage.run.age", { count: run.olderThanDays })
                    : t("settings.storage.run.ageAny")}
                </p>
              )}
            </div>
            {run.categories.map((category) => (
              <div key={category.id}>
                <h4 className="flex flex-wrap items-center gap-2 text-[12px] font-medium text-[var(--fg)]">
                  <span className="min-w-0 break-words">
                    {storageLabel(category.label, i18n.language)}
                  </span>
                  <span className="font-normal tabular-nums text-[var(--fg-muted)]">
                    {t("settings.storage.items", { count: category.total })}
                  </span>
                  {isContent(category.id) && (
                    <Badge variant="danger">{t("settings.storage.permanent")}</Badge>
                  )}
                </h4>
                <StorageItemList
                  items={(run.pendingItems ?? []).filter((item) => item.categoryId === category.id)}
                  total={category.total}
                />
              </div>
            ))}
          </>
        )}

        {running && (
          <div className="space-y-1.5">
            <div
              role="progressbar"
              aria-label={t("settings.storage.run.state.running")}
              aria-valuemin={0}
              aria-valuemax={run.total}
              aria-valuenow={run.processed}
              className="h-1.5 overflow-hidden rounded-full bg-[var(--hover)]"
            >
              <div
                className="h-full rounded-full bg-[var(--brand)] transition-[width] duration-[160ms]"
                style={{ width: `${run.total > 0 ? (run.processed / run.total) * 100 : 0}%` }}
              />
            </div>
            <p className="text-[12px] tabular-nums text-[var(--fg-muted)]">
              {t("settings.storage.run.progress", {
                processed: run.processed,
                total: run.total,
                size: formatBytesCompact(run.freedBytes),
              })}
            </p>
          </div>
        )}

        {!waiting && !running && (
          <>
            <p className="text-[12.5px] tabular-nums text-[var(--fg)]">
              {storageRunSummary(run, t, i18n.language)}
            </p>
            <StorageRunDetails run={run} />
          </>
        )}
      </SettingsCard>

      <StorageConfirmDialog
        open={confirming && waiting}
        permanentCount={run.requiresPermanentConfirmation ? permanentCount : null}
        otherCount={
          run.requiresPermanentConfirmation ? Math.max(0, run.total - permanentCount) : run.total
        }
        size={formatBytesCompact(run.estimatedBytes)}
        busy={busy}
        onConfirm={() => void act(async () => onUpdated(await confirmStorageRun(run.id)))}
        onCancel={closeConfirm}
      />
    </section>
  );
}
