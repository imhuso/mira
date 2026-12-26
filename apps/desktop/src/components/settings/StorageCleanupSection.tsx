import type { StorageCategoryView, StoragePreview, StorageRun } from "@mira/ui-api";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { cleanStorage, previewStorage } from "../../lib/storage-client.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { formatBytesCompact } from "../perf/perf-format.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Select } from "../ui/select.tsx";
import { StorageConfirmDialog } from "./StorageConfirmDialog.tsx";
import { StorageNotice } from "./StorageNotice.tsx";
import { StoragePreviewPanel } from "./StoragePreviewPanel.tsx";
import { STORAGE_CARD, STORAGE_LABEL, STORAGE_ROW, storageBytes, storageLabel } from "./storage-view.ts";

const AGE_DAYS = [7, 14, 30, 60, 90, 180, 365];
const DEFAULT_AGE_DAYS = 30;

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
  const [preview, setPreview] = useState<StoragePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  // Session content is only ever selected by the user.
  const isSelected = (category: StorageCategoryView) =>
    choices.get(category.id) ?? !category.content;
  const selected = categories.filter(isSelected);

  /** The plan belongs to one selection and age, so any change discards it and a pending request. */
  const invalidate = useCallback(() => {
    request.current += 1;
    setPreview(null);
    setLoading(false);
    setConfirming(false);
    setError(null);
  }, []);
  const closeConfirm = useCallback(() => setConfirming(false), []);

  const runPreview = async () => {
    invalidate();
    const current = request.current;
    setLoading(true);
    try {
      const next = await previewStorage(
        selected.map((category) => category.id),
        days,
      );
      if (current === request.current) setPreview(next);
    } catch (err) {
      if (current === request.current) setError(formatUserError(err, t));
    } finally {
      if (current === request.current) setLoading(false);
    }
  };

  const clean = async () => {
    if (!preview) return;
    setStarting(true);
    try {
      const run = await cleanStorage(preview.planId, preview.requiresPermanentConfirmation);
      invalidate();
      onStarted(run);
    } catch (err) {
      // A plan is used once: after any refusal (expired, unknown) a new preview is needed.
      invalidate();
      setError(formatUserError(err, t));
    } finally {
      setStarting(false);
    }
  };

  const permanentCount = (preview?.categories ?? [])
    .filter((category) => category.content)
    .reduce((sum, category) => sum + category.itemCount, 0);

  return (
    <section data-setting-id="storage.cleanup" className="space-y-2">
      <h3 className={STORAGE_LABEL}>{t("settings.storage.cleanup.title")}</h3>
      <div className={STORAGE_CARD}>
        {categories.length === 0 && (
          <p className="px-4 py-3 text-[12px] text-[var(--fg-subtle)]">
            {t("settings.storage.cleanup.empty")}
          </p>
        )}
        <ul>
          {categories.map((category) => {
            const label = storageLabel(category.label, i18n.language);
            return (
              <li key={category.id} className={STORAGE_ROW}>
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <Checkbox
                    className="touch-target shrink-0"
                    ariaLabel={
                      category.content ? `${label}, ${t("settings.storage.permanent")}` : label
                    }
                    checked={isSelected(category)}
                    disabled={starting}
                    onCheckedChange={(checked) => {
                      setChoices((prev) => new Map(prev).set(category.id, checked));
                      invalidate();
                    }}
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-[var(--fg)]">
                      <span className="min-w-0 break-words">{label}</span>
                      {category.content && (
                        <Badge variant="danger">{t("settings.storage.permanent")}</Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                      {storageLabel(category.description, i18n.language)}
                      {!category.ageApplies && ` ${t("settings.storage.cleanup.anyAge")}`}
                    </p>
                  </div>
                </div>
                <span className="shrink-0 text-[12px] tabular-nums text-[var(--fg-muted)]">
                  {storageBytes(category.reclaimableBytes, t)}
                </span>
              </li>
            );
          })}
        </ul>
        <div className={STORAGE_ROW}>
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--fg)]">
            <span aria-hidden="true">{t("settings.storage.cleanup.age")}</span>
            <Select
              size="sm"
              align="start"
              aria-label={t("settings.storage.cleanup.age")}
              value={String(days)}
              disabled={starting || !selected.some((category) => category.ageApplies)}
              onValueChange={(value) => {
                setDays(Number(value));
                invalidate();
              }}
              options={AGE_DAYS.map((value) => ({
                value: String(value),
                label: t("settings.storage.days", { count: value }),
              }))}
            />
          </div>
          <Button
            variant={preview ? "secondary" : "primary"}
            size="sm"
            className="touch-target"
            disabled={!connected || busy || loading || starting || selected.length === 0}
            onClick={() => void runPreview()}
          >
            {t(loading ? "settings.storage.cleanup.previewing" : "settings.storage.cleanup.preview")}
          </Button>
        </div>
        {preview && <StoragePreviewPanel preview={preview} categories={categories} />}
        {preview && preview.itemCount > 0 && canClean && (
          <div className="flex justify-end border-t border-[var(--border)] px-4 py-3">
            <Button
              variant={preview.requiresPermanentConfirmation ? "danger" : "primary"}
              size="sm"
              className="touch-target"
              disabled={!connected || busy || starting}
              onClick={() => setConfirming(true)}
            >
              {t("settings.storage.cleanup.clean")}
            </Button>
          </div>
        )}
      </div>
      {error && <StorageNotice message={error} />}
      <StorageConfirmDialog
        open={confirming && preview !== null}
        permanentCount={preview?.requiresPermanentConfirmation ? permanentCount : null}
        otherCount={(preview?.itemCount ?? 0) - permanentCount}
        {...(preview ? { size: formatBytesCompact(preview.bytes) } : {})}
        busy={starting}
        onConfirm={() => void clean()}
        onCancel={closeConfirm}
      />
    </section>
  );
}
