import type { StorageCategoryView, StorageRun } from "@mira/ui-api";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Select } from "../ui/select.tsx";
import { StorageCleanDialog } from "./StorageCleanDialog.tsx";
import {
  SettingsCard,
  SettingsDisclosure,
  SettingsRow,
  SettingsSection,
} from "./settings-layout.tsx";
import { storageBytes, storageLabel } from "./storage-view.ts";

const AGE_DAYS = [7, 14, 30, 60, 90, 180, 365];
/** Core measures the overview with the same age. */
const DEFAULT_AGE_DAYS = 30;

/** An unknown size may still be worth cleaning, so only a measured zero counts as empty. */
const isEmpty = (category: StorageCategoryView) => category.reclaimableBytes === 0;

export function StorageCleanupSection({
  categories,
  connected,
  busy,
  onStarted,
}: {
  readonly categories: readonly StorageCategoryView[];
  readonly connected: boolean;
  /** Another cleanup is running or waiting, and Core allows one at a time. */
  readonly busy: boolean;
  readonly onStarted: (run: StorageRun) => void;
}) {
  const { t, i18n } = useTranslation();
  const canClean = useCommandAllowed("storage.clean");
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [days, setDays] = useState(DEFAULT_AGE_DAYS);
  const [reviewing, setReviewing] = useState(false);
  const closeReview = useCallback(() => setReviewing(false), []);

  // Session content is only ever selected by the user.
  const isSelected = (category: StorageCategoryView) =>
    choices.get(category.id) ?? (!category.content && !isEmpty(category));
  const selected = categories.filter(isSelected);
  const aged = selected.filter((category) => category.ageApplies);
  // Largest first; an unknown size goes last.
  const filled = categories
    .filter((category) => !isEmpty(category))
    .sort((a, b) => (b.reclaimableBytes ?? 0) - (a.reclaimableBytes ?? 0));
  const empty = categories.filter(isEmpty);

  const selectedBytes = selected.reduce((sum, item) => sum + (item.reclaimableBytes ?? 0), 0);
  // The measured sizes only hold for the default age.
  const sizeKnown = selectedBytes > 0 && (aged.length === 0 || days === DEFAULT_AGE_DAYS);

  const row = (category: StorageCategoryView) => {
    const label = storageLabel(category.label, i18n.language);
    return (
      <li
        key={category.id}
        className="border-t border-[var(--border)] transition-colors duration-[120ms] first:border-t-0 hover:bg-[var(--hover)]"
      >
        <label className="flex cursor-pointer items-start gap-2.5 px-4 py-2.5">
          <Checkbox
            className="touch-target shrink-0 py-0.5"
            ariaLabel={category.content ? `${label}, ${t("settings.storage.permanent")}` : label}
            checked={isSelected(category)}
            onCheckedChange={(checked) =>
              setChoices((prev) => new Map(prev).set(category.id, checked))
            }
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-[var(--fg)]">
              <span className="min-w-0 break-words">{label}</span>
              {category.content && (
                <Badge variant="danger">{t("settings.storage.permanent")}</Badge>
              )}
            </span>
            <span className="mt-0.5 block text-[11.5px] text-[var(--fg-muted)]">
              {storageLabel(category.description, i18n.language)}
            </span>
          </span>
          {!isEmpty(category) && (
            <span className="shrink-0 text-[12.5px] tabular-nums text-[var(--fg)]">
              {storageBytes(category.reclaimableBytes, t)}
            </span>
          )}
        </label>
      </li>
    );
  };

  return (
    <SettingsSection id="storage.cleanup" title={t("settings.storage.cleanup.title")}>
      <SettingsCard>
        {filled.length === 0 && (
          <p className="px-4 py-3 text-[12px] text-[var(--fg-subtle)]">
            {t("settings.storage.cleanup.empty")}
          </p>
        )}
        {filled.length > 0 && <ul>{filled.map(row)}</ul>}
        {empty.length > 0 && (
          <SettingsDisclosure
            summary={
              <span className="text-[12px] text-[var(--fg-muted)]">
                {t("settings.storage.cleanup.emptyCategories", { count: empty.length })}
              </span>
            }
          >
            <ul className="border-t border-[var(--border)]">{empty.map(row)}</ul>
          </SettingsDisclosure>
        )}
        {aged.length > 0 && (
          <SettingsRow
            title={t("settings.storage.cleanup.age")}
            hint={t("settings.storage.cleanup.ageHint", {
              names: aged
                .map((category) => storageLabel(category.label, i18n.language))
                .join(t("settings.storage.cleanup.separator")),
            })}
          >
            <Select
              size="sm"
              aria-label={t("settings.storage.cleanup.age")}
              value={String(days)}
              onValueChange={(value) => setDays(Number(value))}
              options={AGE_DAYS.map((value) => ({
                value: String(value),
                label: t("settings.storage.days", { count: value }),
              }))}
            />
          </SettingsRow>
        )}
        {categories.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[var(--border)] px-4 py-3">
            <span className="text-[12px] tabular-nums text-[var(--fg-muted)]">
              {busy
                ? t("settings.storage.cleanup.busy")
                : sizeKnown
                  ? t("settings.storage.cleanup.selectedSize", {
                      count: selected.length,
                      size: formatBytesCompact(selectedBytes),
                    })
                  : t("settings.storage.cleanup.selected", { count: selected.length })}
            </span>
            <Button
              variant="primary"
              size="sm"
              className="touch-target"
              disabled={!connected || busy || selected.length === 0}
              onClick={() => setReviewing(true)}
            >
              {t(canClean ? "settings.storage.cleanup.review" : "settings.storage.cleanup.preview")}
            </Button>
          </div>
        )}
      </SettingsCard>
      <StorageCleanDialog
        open={reviewing}
        categories={categories}
        selectedIds={selected.map((category) => category.id)}
        days={days}
        canClean={canClean}
        connected={connected}
        onClose={closeReview}
        onStarted={(run) => {
          closeReview();
          onStarted(run);
        }}
      />
    </SettingsSection>
  );
}
