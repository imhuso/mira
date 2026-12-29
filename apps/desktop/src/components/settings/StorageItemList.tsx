import { useTranslation } from "react-i18next";
import { formatFullTimestamp } from "../unattended/unattended-helpers.ts";
import { storageBytes } from "./storage-view.ts";

export const STORAGE_LIST = "mt-1 max-h-56 overflow-y-auto";
export const STORAGE_LIST_ITEM = "flex items-baseline justify-between gap-3 py-1 text-[12px]";

/** Last line of a list Core has shortened. */
export function StorageMoreItems({
  shown,
  total,
}: {
  readonly shown: number;
  readonly total: number;
}) {
  const { t } = useTranslation();
  if (total <= shown) return null;
  return (
    <li className="py-1 text-[11.5px] text-[var(--fg-subtle)]">
      {t("settings.storage.preview.more", { count: total - shown })}
    </li>
  );
}

/** Items a cleanup would remove, with size and last use. */
export function StorageItemList({
  items,
  total,
}: {
  readonly items: readonly {
    readonly label: string;
    readonly bytes: number | null;
    readonly lastUsedAt?: number;
  }[];
  readonly total: number;
}) {
  const { t, i18n } = useTranslation();
  return (
    <ul className={STORAGE_LIST}>
      {items.map((item, index) => (
        <li key={index} className={STORAGE_LIST_ITEM}>
          <span className="min-w-0 break-words text-[var(--fg)]">
            {item.label}
            {item.lastUsedAt !== undefined && (
              <span className="ml-2 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.storage.preview.lastUsed", {
                  time: formatFullTimestamp(item.lastUsedAt, i18n.language),
                })}
              </span>
            )}
          </span>
          <span className="shrink-0 tabular-nums text-[var(--fg-muted)]">
            {storageBytes(item.bytes, t)}
          </span>
        </li>
      ))}
      <StorageMoreItems shown={items.length} total={total} />
    </ul>
  );
}
