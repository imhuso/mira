import { FolderOpen, Loader2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { OFFICIAL_PLUGIN_IDS, OFFICIAL_PLUGIN_REPO } from "../../lib/official-plugins.ts";
import { pickDirectoryPath } from "../../lib/worktree-client.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";

interface PluginAddResult {
  readonly id: string;
  /** Set when the plugin installed and loaded but failed to start. */
  readonly error?: string;
}

export interface PluginInstallDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly installedIds: ReadonlySet<string>;
  /** Reloads the plugin list after a successful install. */
  readonly onInstalled: () => Promise<void>;
}

export function PluginInstallDialog({
  open,
  onClose,
  installedIds,
  onInstalled,
}: PluginInstallDialogProps) {
  const { t } = useTranslation();
  const [source, setSource] = useState("");
  const [enable, setEnable] = useState(true);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = pending !== null;
  const title = t("settings.plugins.install.title");

  const close = () => {
    setSource("");
    setEnable(true);
    setError(null);
    onClose();
  };

  const install = async (target: string, closeOnSuccess: boolean) => {
    if (busy || !target) return;
    setPending(target);
    setError(null);
    try {
      const result = await getCoreClient().dispatch<
        { source: string; enable: boolean },
        PluginAddResult
      >({ name: "plugin.add", payload: { source: target, enable } });
      await onInstalled();
      if (result.error) {
        toast.error(t("settings.plugins.install.startFailed", { id: result.id }));
      } else {
        toast.success(t("settings.plugins.install.done", { id: result.id }));
      }
      if (closeOnSuccess) close();
    } catch (err: unknown) {
      setError(formatUserError(err, t));
    } finally {
      setPending(null);
    }
  };

  const spinner = <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />;

  return (
    <Dialog
      open={open}
      onClose={close}
      ariaLabel={title}
      layer="nested"
      busy={busy}
      className="max-h-[min(80vh,700px)]"
    >
      <DialogHeader
        leading={<span className="truncate text-[13px] font-medium text-[var(--fg)]">{title}</span>}
        onClose={busy ? undefined : close}
      />
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
        <p className="text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
          {t("settings.plugins.install.trust")}
        </p>

        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Input
              mono
              className="min-w-0 flex-1"
              value={source}
              disabled={busy}
              onChange={(e) => setSource(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                void install(source.trim(), true);
              }}
              placeholder="owner/repo/plugin"
              aria-label={t("settings.plugins.install.sourceLabel")}
            />
            {!isRemoteShell() && (
              <IconButton
                label={t("settings.plugins.install.chooseFolder")}
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  void pickDirectoryPath().then((dir) => {
                    if (dir) setSource(dir);
                  });
                }}
              >
                <FolderOpen className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={busy || !source.trim()}
              onClick={() => void install(source.trim(), true)}
            >
              {t("settings.plugins.install.action")}
            </Button>
          </div>
          <p className="text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
            {t("settings.plugins.install.sourceHint")}
          </p>
          <label className="flex items-center gap-2 text-[12.5px] text-[var(--fg)]">
            <Switch
              checked={enable}
              disabled={busy}
              onCheckedChange={setEnable}
              aria-label={t("settings.plugins.install.enable")}
            />
            <span>{t("settings.plugins.install.enable")}</span>
          </label>
          {/* Reserved height keeps the list below from jumping. */}
          <div className="min-h-[36px] text-[12px] leading-[18px]" aria-live="polite">
            {busy ? (
              <span className="flex items-center gap-1.5 text-[var(--fg-muted)]">
                {spinner}
                {t("settings.plugins.install.progress")}
              </span>
            ) : error ? (
              <span role="alert" className="break-words text-[var(--danger)] select-text">
                {error}
              </span>
            ) : null}
          </div>
        </div>

        <section className="space-y-1.5">
          <h4 className="text-[12px] font-medium text-[var(--fg-muted)]">
            {t("settings.plugins.install.officialTitle")}
          </h4>
          <ul className="space-y-1.5">
            {OFFICIAL_PLUGIN_IDS.map((id) => {
              const name = t(`settings.plugins.official.${id}.name`);
              const target = `${OFFICIAL_PLUGIN_REPO}/${id}`;
              const installed = installedIds.has(id);
              return (
                <li
                  key={id}
                  className="flex items-center justify-between gap-3 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[var(--fg)]">{name}</div>
                    <div className="text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
                      {t(`settings.plugins.official.${id}.description`)}
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="shrink-0"
                    disabled={installed || busy}
                    onClick={() => void install(target, false)}
                    aria-label={
                      installed
                        ? t("settings.plugins.install.installedName", { name })
                        : t("settings.plugins.install.installName", { name })
                    }
                  >
                    {pending === target && spinner}
                    {installed
                      ? t("settings.plugins.install.installed")
                      : t("settings.plugins.install.action")}
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </Dialog>
  );
}
