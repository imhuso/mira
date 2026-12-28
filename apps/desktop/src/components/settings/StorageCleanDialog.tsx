import type { StorageCategoryView, StoragePreview, StorageRun } from "@mira/ui-api";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { cleanStorage, previewStorage } from "../../lib/storage-client.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";
import { StoragePreviewPanel } from "./StoragePreviewPanel.tsx";
import { SettingsNotice } from "./settings-layout.tsx";

/**
 * Checks the selection, lists exactly what would go, and starts the cleanup. The list and
 * the permanent-deletion warning are on screen when the user approves, so there is no
 * second question.
 */
export function StorageCleanDialog({
  open,
  categories,
  selectedIds,
  days,
  canClean,
  connected,
  onClose,
  onStarted,
}: {
  readonly open: boolean;
  readonly categories: readonly StorageCategoryView[];
  readonly selectedIds: readonly string[];
  readonly days: number;
  readonly canClean: boolean;
  readonly connected: boolean;
  readonly onClose: () => void;
  readonly onStarted: (run: StorageRun) => void;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<StoragePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const request = useRef(0);

  const check = async () => {
    request.current += 1;
    const current = request.current;
    setPreview(null);
    setError(null);
    try {
      const next = await previewStorage(selectedIds, days);
      if (current === request.current) setPreview(next);
    } catch (err) {
      if (current === request.current) setError(formatUserError(err, t));
    }
  };

  // One check per opening. The selection cannot change behind the dialog, and closing it
  // drops a check that is still running.
  const checkRef = useRef(check);
  checkRef.current = check;
  useEffect(() => {
    if (!open) return;
    void checkRef.current();
    return () => {
      request.current += 1;
    };
  }, [open]);

  const clean = async () => {
    if (!preview) return;
    setStarting(true);
    try {
      onStarted(await cleanStorage(preview.planId, preview.requiresPermanentConfirmation));
    } catch (err) {
      // A plan is used once: after any refusal (expired, unknown) a new check is needed.
      setPreview(null);
      setError(formatUserError(err, t));
    } finally {
      setStarting(false);
    }
  };

  const permanentCount = (preview?.categories ?? [])
    .filter((category) => category.content)
    .reduce((sum, category) => sum + category.itemCount, 0);
  const title = t(
    canClean ? "settings.storage.cleanup.dialogTitle" : "settings.storage.cleanup.preview",
  );
  const permanent = preview?.requiresPermanentConfirmation === true;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      busy={starting}
      className="max-h-[min(80vh,640px)]"
    >
      <DialogHeader
        leading={<h2 className="text-[13px] font-semibold text-[var(--fg)]">{title}</h2>}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {error && (
          <div className="p-4">
            <SettingsNotice message={error} onRetry={() => void check()} />
          </div>
        )}
        {!preview && !error && (
          <div role="status" className="flex flex-col items-center gap-2 px-6 py-12 text-center">
            <Loader2
              aria-hidden="true"
              className="size-5 text-[var(--fg-subtle)] status-arc-spin"
              strokeWidth={1.5}
            />
            <p className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.storage.cleanup.checking")}
            </p>
            <p className="text-[12px] text-[var(--fg-muted)]">
              {t("settings.storage.cleanup.checkingHint")}
            </p>
          </div>
        )}
        {preview && (
          <>
            {permanentCount > 0 && (
              <p
                role="alert"
                className="mx-4 mt-4 rounded-lg bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--fg)]"
              >
                {t("settings.storage.confirm.permanentBody", { count: permanentCount })}
              </p>
            )}
            <StoragePreviewPanel preview={preview} categories={categories} />
          </>
        )}
      </div>
      <DialogFooter className="h-auto justify-end gap-2 py-2.5">
        <Button
          variant="secondary"
          size="sm"
          className="touch-target"
          disabled={starting}
          onClick={onClose}
        >
          {t(preview && preview.itemCount === 0 ? "common.close" : "common.cancel")}
        </Button>
        {canClean && preview && preview.itemCount > 0 && (
          <Button
            variant={permanent ? "danger" : "primary"}
            size="sm"
            className="touch-target"
            disabled={!connected || starting}
            onClick={() => void clean()}
          >
            {starting && <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.5} />}
            {t(
              permanent
                ? "settings.storage.confirm.permanentAction"
                : "settings.storage.confirm.action",
            )}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
