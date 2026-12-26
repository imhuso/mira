import type { StorageOverview } from "@mira/ui-api";
import { useTranslation } from "react-i18next";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { Button } from "../ui/button.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";
import { StorageNotice } from "./StorageNotice.tsx";
import { STORAGE_CARD, STORAGE_LABEL, storageBytes, storageLabel } from "./storage-view.ts";

export function StorageOverviewSection({
  overview,
  error,
  connected,
  onRescan,
}: {
  readonly overview: StorageOverview | null;
  readonly error: string | undefined;
  readonly connected: boolean;
  readonly onRescan: () => void;
}) {
  const { t, i18n } = useTranslation();
  const scanned = overview !== null && overview.scannedAt !== null;
  const status = !overview
    ? ""
    : overview.scanning
      ? t("settings.storage.overview.scanning")
      : overview.scannedAt !== null
        ? t("settings.storage.overview.scannedAt", {
            time: formatRelativeTimestamp(overview.scannedAt, i18n.language),
          })
        : t("settings.storage.overview.never");
  const areas = [...(overview?.areas ?? [])].sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));

  return (
    <section data-setting-id="storage.overview" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={STORAGE_LABEL}>{t("settings.storage.overview.title")}</h3>
        <div className="flex items-center gap-2">
          <span role="status" className="text-[11.5px] text-[var(--fg-subtle)]">
            {status}
          </span>
          <Button
            variant="secondary"
            size="sm"
            className="touch-target"
            disabled={!connected || !overview || overview.scanning}
            onClick={onRescan}
          >
            {t("settings.storage.overview.rescan")}
          </Button>
        </div>
      </div>
      {error && <StorageNotice message={error} onRetry={onRescan} />}
      {!scanned && (!error || overview) && (
        <div className={STORAGE_CARD}>
          <ListSkeleton rows={4} />
        </div>
      )}
      {scanned && (
        <div className={STORAGE_CARD}>
          <dl className="flex flex-wrap gap-x-10 gap-y-3 px-4 py-3">
            <div>
              <dt className="text-[11.5px] text-[var(--fg-muted)]">
                {t("settings.storage.overview.total")}
              </dt>
              <dd className="text-[18px] font-semibold tabular-nums text-[var(--fg)]">
                {formatBytesCompact(overview.totalBytes)}
              </dd>
            </div>
            <div>
              <dt className="text-[11.5px] text-[var(--fg-muted)]">
                {t("settings.storage.overview.reclaimable")}
              </dt>
              <dd className="text-[18px] font-semibold tabular-nums text-[var(--fg)]">
                {formatBytesCompact(overview.reclaimableBytes)}
              </dd>
            </div>
          </dl>
          {areas.length === 0 ? (
            <p className="border-t border-[var(--border)] px-4 py-3 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.storage.overview.empty")}
            </p>
          ) : (
            <ul className="border-t border-[var(--border)] py-1.5">
              {areas.map((area) => (
                <li key={area.id} className="px-4 py-1.5">
                  <div className="flex items-baseline justify-between gap-3 text-[12.5px]">
                    <span className="min-w-0 break-words text-[var(--fg)]">
                      {storageLabel(area.label, i18n.language)}
                    </span>
                    <span className="shrink-0 tabular-nums text-[var(--fg-muted)]">
                      {area.error
                        ? t("settings.storage.overview.areaFailed")
                        : storageBytes(area.bytes, t)}
                    </span>
                  </div>
                  <div
                    aria-hidden="true"
                    className="mt-1 h-1 overflow-hidden rounded-full bg-[var(--hover)]"
                  >
                    <div
                      className="h-full rounded-full bg-[var(--brand)]"
                      style={{
                        width: `${overview.totalBytes > 0 ? Math.min(100, ((area.bytes ?? 0) / overview.totalBytes) * 100) : 0}%`,
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
