import type { StorageCategoryView, StoragePreview, StoragePreviewCategory } from "@mira/ui-api";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { Badge } from "../ui/badge.tsx";
import {
  STORAGE_LIST,
  STORAGE_LIST_ITEM,
  StorageItemList,
  StorageMoreItems,
} from "./StorageItemList.tsx";
import { SettingsDisclosure } from "./settings-layout.tsx";
import { storageLabel, storageReason } from "./storage-view.ts";

const HEADING = "text-[11.5px] font-medium text-[var(--fg-subtle)]";

/** What a cleanup would remove and what it keeps, exactly as Core planned it. */
export function StoragePreviewPanel({
  preview,
  categories,
}: {
  readonly preview: StoragePreview;
  readonly categories: readonly StorageCategoryView[];
}) {
  const { t, i18n } = useTranslation();

  const details = (category: StoragePreviewCategory) => (
    <div className="space-y-3 px-4 pb-3">
      {category.error && (
        <p className="text-[12px] text-[var(--danger)]">{formatUserError(category.error, t)}</p>
      )}
      {category.itemCount > 0 && (
        <div>
          <h5 className={HEADING}>
            {t("settings.storage.preview.removes", { count: category.itemCount })}
          </h5>
          <StorageItemList items={category.items} total={category.itemCount} />
        </div>
      )}
      {category.keptCount > 0 && (
        <div>
          <h5 className={HEADING}>
            {t("settings.storage.preview.keeps", { count: category.keptCount })}
          </h5>
          <ul className={STORAGE_LIST}>
            {category.kept.map((item) => (
              <li key={item.id} className={STORAGE_LIST_ITEM}>
                <span className="min-w-0 break-words text-[var(--fg)]">{item.label}</span>
                <span className="max-w-[55%] shrink-0 text-right text-[var(--fg-muted)]">
                  {storageReason(item.reason, t)}
                </span>
              </li>
            ))}
            <StorageMoreItems shown={category.kept.length} total={category.keptCount} />
          </ul>
        </div>
      )}
    </div>
  );

  return (
    <div>
      <p role="status" className="px-4 py-3 text-[13px] font-medium text-[var(--fg)]">
        {preview.itemCount === 0
          ? t("settings.storage.preview.nothing")
          : t("settings.storage.preview.summary", {
              count: preview.itemCount,
              size: formatBytesCompact(preview.bytes),
            })}
      </p>
      <div className="border-t border-[var(--border)]">
        {preview.categories.map((category) => {
          const view = categories.find((item) => item.id === category.id);
          return (
            <SettingsDisclosure
              key={category.id}
              summary={
                <>
                  <span className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--fg)]">
                    <span className="min-w-0 break-words">
                      {view ? storageLabel(view.label, i18n.language) : category.id}
                    </span>
                    {category.content && (
                      <Badge variant="danger">{t("settings.storage.permanent")}</Badge>
                    )}
                    {category.error && (
                      <Badge variant="warning">{t("settings.storage.preview.incomplete")}</Badge>
                    )}
                  </span>
                  <span className="block text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                    {[
                      category.itemCount > 0 &&
                        t("settings.storage.preview.willRemove", {
                          count: category.itemCount,
                          size: formatBytesCompact(category.bytes),
                        }),
                      category.keptCount > 0 &&
                        t("settings.storage.preview.willKeep", { count: category.keptCount }),
                    ]
                      .filter(Boolean)
                      .join(" · ") || t("settings.storage.run.nothing")}
                  </span>
                </>
              }
            >
              {details(category)}
            </SettingsDisclosure>
          );
        })}
      </div>
    </div>
  );
}
