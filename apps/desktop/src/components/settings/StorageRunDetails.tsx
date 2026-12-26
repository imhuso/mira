import type { StorageRun } from "@mira/ui-api";
import { useTranslation } from "react-i18next";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { storageIdText, storageLabel, storageReason } from "./storage-view.ts";

/** Counts per category, and every item that was skipped or failed with its reason. */
export function StorageRunDetails({ run }: { readonly run: StorageRun }) {
  const { t, i18n } = useTranslation();
  const counts = Object.entries(run.counts ?? {}).filter(([, count]) => count > 0);
  const unlisted = run.skipped + run.failed - run.issues.length;

  return (
    <div className="space-y-3 text-[12px]">
      {run.categories.length > 0 && (
        <ul className="space-y-1.5">
          {run.categories.map((category) => (
            <li key={category.id}>
              <div className="break-words text-[var(--fg)]">
                {storageLabel(category.label, i18n.language)}
              </div>
              <div className="tabular-nums text-[var(--fg-muted)]">
                {t("settings.storage.run.counts", {
                  removed: category.removed,
                  skipped: category.skipped,
                  failed: category.failed,
                  size: formatBytesCompact(category.freedBytes),
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
      {counts.length > 0 && (
        <ul className="space-y-1">
          {counts.map(([id, count]) => (
            <li key={id} className="flex justify-between gap-3">
              <span className="min-w-0 break-words text-[var(--fg)]">
                {storageIdText("counts", id, t)}
              </span>
              <span className="shrink-0 tabular-nums text-[var(--fg-muted)]">{count}</span>
            </li>
          ))}
        </ul>
      )}
      {(["failed", "skipped"] as const).map((outcome) => {
        const issues = run.issues.filter((issue) => issue.outcome === outcome);
        if (issues.length === 0) return null;
        return (
          <div key={outcome}>
            <h5 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
              {t(`settings.storage.run.${outcome}Items`)}
            </h5>
            <ul className="mt-1 max-h-56 overflow-y-auto">
              {issues.map((issue, index) => (
                <li key={`${issue.categoryId}:${index}`} className="py-1">
                  <div className="break-words text-[var(--fg)]">{issue.label}</div>
                  <div className="break-words text-[11.5px] text-[var(--fg-muted)]">
                    {storageReason(issue.reason, t)}
                  </div>
                  {issue.outcome === "skipped" && issue.detail && (
                    <div className="break-words text-[11px] text-[var(--fg-subtle)]">
                      {issue.detail}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {run.issues.length > 0 && unlisted > 0 && (
        <p className="text-[11.5px] text-[var(--fg-subtle)]">
          {t("settings.storage.preview.more", { count: unlisted })}
        </p>
      )}
      {run.categories.length === 0 && counts.length === 0 && run.issues.length === 0 && (
        <p className="text-[var(--fg-subtle)]">{t("settings.storage.run.nothing")}</p>
      )}
    </div>
  );
}
