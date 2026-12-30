import { Loader2, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";

export interface PluginManageActionsProps {
  readonly name: string;
  /** The plugin runs from a folder on this computer, so "update" just loads it again. */
  readonly local: boolean;
  readonly busy: boolean;
  readonly onUpdate: () => void;
  readonly onRemove: () => void;
}

/** Update / remove for externally installed plugins; hidden where the caller may not use them. */
export function PluginManageActions({
  name,
  local,
  busy,
  onUpdate,
  onRemove,
}: PluginManageActionsProps) {
  const { t } = useTranslation();
  const canUpdate = useCommandAllowed("plugin.update");
  const canRemove = useCommandAllowed("plugin.remove");
  const [confirming, setConfirming] = useState(false);
  const title = t("settings.plugins.manage.removeTitle", { name });

  if (!canUpdate && !canRemove) return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {canUpdate && (
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={onUpdate}
          className="gap-1.5"
        >
          {busy ? (
            <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
          ) : (
            <RefreshCw className="size-3.5" strokeWidth={1.5} />
          )}
          <span>
            {t(local ? "settings.plugins.manage.reload" : "settings.plugins.manage.update")}
          </span>
        </Button>
      )}
      {canRemove && (
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => setConfirming(true)}
          className="gap-1.5"
        >
          <Trash2 className="size-3.5" strokeWidth={1.5} />
          <span>{t("settings.plugins.manage.remove")}</span>
        </Button>
      )}
      {/* A stacked Dialog: ConfirmDialog sits outside the modal layer of the settings panel. */}
      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        ariaLabel={title}
        size="sm"
        layer="nested"
      >
        <DialogHeader
          leading={
            <span className="truncate text-[13px] font-medium text-[var(--fg)]">{title}</span>
          }
        />
        <p className="px-4 py-3 text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
          {t(
            local
              ? "settings.plugins.manage.removeLocalDescription"
              : "settings.plugins.manage.removeDescription",
          )}
        </p>
        <DialogFooter className="justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={() => setConfirming(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => {
              setConfirming(false);
              onRemove();
            }}
          >
            {t("settings.plugins.manage.removeConfirm")}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
