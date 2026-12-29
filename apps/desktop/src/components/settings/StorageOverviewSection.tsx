import type { StorageAreaView, StorageOverview } from "@mira/ui-api";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { Button } from "../ui/button.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";
import { SettingsCard, SettingsNotice, SettingsSection } from "./settings-layout.tsx";
import { storageBytes, storageLabel } from "./storage-view.ts";

const COLORS = ["var(--c3)", "var(--c1)", "var(--c2)", "var(--c4)", "var(--c5)"];
const REST_COLOR = "var(--c6)";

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
  const [expanded, setExpanded] = useState(false);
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

  const compression = overview?.compression;
  const compressionText = !compression
    ? ""
    : compression.state === "done" && compression.savedBytes > 0
      ? t("settings.storage.overview.compressionSaved", {
          size: formatBytesCompact(compression.savedBytes),
        })
      : t(`settings.storage.overview.compression.${compression.state}`, {
          percent: Math.floor(compression.progress * 100),
        });

  const areas = overview?.areas ?? [];
  const measured = areas
    .filter((area) => !area.error && area.bytes !== null && area.bytes > 0)
    .sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
  // Folding a single area would save no space.
  const topCount = measured.length > COLORS.length + 1 ? COLORS.length : measured.length;
  const top = measured.slice(0, topCount);
  const rest = measured.slice(topCount);
  const restBytes = rest.reduce((sum, area) => sum + (area.bytes ?? 0), 0);
  // Never folded: the total is too low without them.
  const unmeasured = areas.filter((area) => area.error || area.bytes === null);

  const segments = [
    ...top.map((area, index) => ({
      id: area.id,
      bytes: area.bytes ?? 0,
      color: COLORS[index] ?? REST_COLOR,
    })),
    ...(rest.length > 0 ? [{ id: "rest", bytes: restBytes, color: REST_COLOR }] : []),
  ];

  const row = (area: StorageAreaView, color?: string) => (
    <li key={area.id} className="flex items-center gap-2.5 py-1 text-[12.5px]">
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: color ?? "transparent" }}
      />
      <span className="min-w-0 flex-1 break-words text-[var(--fg)]">
        {storageLabel(area.label, i18n.language)}
      </span>
      <span className="shrink-0 tabular-nums text-[var(--fg-muted)]">
        {area.error ? t("settings.storage.overview.areaFailed") : storageBytes(area.bytes, t)}
      </span>
    </li>
  );

  return (
    <SettingsSection
      id="storage.overview"
      title={t("settings.storage.overview.title")}
      actions={
        <>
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
        </>
      }
    >
      {error && <SettingsNotice message={error} onRetry={onRescan} />}
      {!scanned && (!error || overview) && (
        <SettingsCard>
          <ListSkeleton rows={4} />
        </SettingsCard>
      )}
      {scanned && (
        <SettingsCard className="px-4 py-3.5">
          <dl className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
            <div className="flex items-baseline gap-2">
              <dt className="order-2 text-[12px] text-[var(--fg-muted)]">
                {t("settings.storage.overview.total")}
              </dt>
              <dd className="text-[20px] font-semibold tabular-nums text-[var(--fg)]">
                {formatBytesCompact(overview.totalBytes)}
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5 text-[12px]">
              <dt className="text-[var(--fg-muted)]">
                {t("settings.storage.overview.reclaimable")}
              </dt>
              <dd className="font-medium tabular-nums text-[var(--fg)]">
                {formatBytesCompact(overview.reclaimableBytes)}
              </dd>
            </div>
          </dl>
          {compressionText && (
            <p className="mt-1 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
              {compressionText}
            </p>
          )}
          {areas.length === 0 ? (
            <p className="mt-2 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.storage.overview.empty")}
            </p>
          ) : (
            <>
              <div
                aria-hidden="true"
                className="mt-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-[var(--hover)]"
              >
                {segments.map((segment) => (
                  <div
                    key={segment.id}
                    className="min-w-[3px]"
                    style={{ flex: `${segment.bytes} 1 0`, backgroundColor: segment.color }}
                  />
                ))}
              </div>
              <ul className="mt-2.5">
                {top.map((area, index) => row(area, COLORS[index] ?? REST_COLOR))}
                {rest.length > 0 && !expanded && (
                  <li className="flex items-center gap-2.5 py-1 text-[12.5px]">
                    <span
                      aria-hidden="true"
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: REST_COLOR }}
                    />
                    <span className="flex-1 text-[var(--fg)]">
                      {t("settings.storage.overview.rest", { count: rest.length })}
                    </span>
                    <span className="tabular-nums text-[var(--fg-muted)]">
                      {formatBytesCompact(restBytes)}
                    </span>
                  </li>
                )}
                {expanded && rest.map((area) => row(area, REST_COLOR))}
                {unmeasured.map((area) => row(area))}
              </ul>
              {rest.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="touch-target -ml-2.5 mt-1"
                  aria-expanded={expanded}
                  onClick={() => setExpanded(!expanded)}
                >
                  {t(expanded ? "settings.storage.showLess" : "settings.storage.showAll")}
                </Button>
              )}
            </>
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
