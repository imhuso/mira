import type { TFunction } from "i18next";
import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Switch } from "../ui/switch.tsx";
import { type PrivacyConfirmCopy, usePrivacyConfirm } from "./PrivacyConfirm.tsx";
import { PrivacyDialog } from "./PrivacyDialogRow.tsx";
import type { PrivacyModelState, PrivacyModelStatus } from "./privacy-policy.ts";

/** Downloads above this size are confirmed first. */
const LARGE_DOWNLOAD = 500_000_000;

function formatSize(bytes: number): string {
  return bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

interface Props {
  /** Whether personal information protection is on; recognition only works then. */
  readonly personal: boolean;
  readonly apply: (
    needsConfirm: boolean,
    description: string,
    run: () => void,
    copy?: PrivacyConfirmCopy,
  ) => void;
}

/** Local recognition of names and addresses. The `privacy.model.*` commands are local-only. */
export function PrivacyModelRow({ personal, apply }: Props) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const setAllowed = useCommandAllowed("privacy.model.set");
  const removeAllowed = useCommandAllowed("privacy.model.remove");
  const remote = isRemoteShell();
  const [status, setStatus] = useState<PrivacyModelStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await getCoreClient().query({ name: "privacy.model.status", params: {} });
      setStatus(next as PrivacyModelStatus);
      setError(null);
    } catch (err) {
      setError(formatUserError(err, t));
    }
  }, [t]);

  useEffect(() => {
    if (remote || connectionState !== "connected") return;
    void load();
    return getCoreClient().onEvent((event) => {
      if (event.topic === "privacy.updated") void load();
    });
  }, [remote, connectionState, load]);

  const save = async (name: string, payload: Record<string, unknown>) => {
    try {
      const next = await getCoreClient().dispatch({ name, payload });
      setStatus(next as PrivacyModelStatus);
      setError(null);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const title = t("settings.privacy.model.title");
  const shown = !remote && status?.supported ? status : null;
  const model = shown?.models.find((m) => m.id === shown.selected);
  const disabled = !personal || !setAllowed;

  const hint = () => {
    if (remote) return t("settings.privacy.model.description");
    if (error) return error;
    if (!status) return t("settings.privacy.loading");
    if (!model) return t("settings.privacy.model.unsupported");
    if (!personal) return t("settings.privacy.model.needsPersonal");
    return `${model.name} · ${stateText(model, t, !status.enabled)}`;
  };

  return (
    <div
      data-setting-id="privacy.model"
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[var(--border)] px-4 py-3"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-[var(--fg)]">{title}</div>
        <div role="status" className="mt-0.5 text-[11.5px] tabular-nums text-[var(--fg-muted)]">
          {hint()}
        </div>
      </div>
      {shown && (
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            className="touch-target"
            onClick={() => setOpen(true)}
          >
            {t("settings.privacy.model.choose")}
          </Button>
          <Switch
            aria-label={title}
            checked={shown.enabled}
            disabled={disabled}
            onCheckedChange={(enabled) =>
              apply(
                !enabled,
                t("settings.privacy.confirm.switchOff", { name: title }),
                () => void save("privacy.model.set", { enabled }),
              )
            }
          />
        </div>
      )}
      {shown && (
        <PrivacyDialog
          title={t("settings.privacy.model.choose")}
          fit
          open={open}
          onClose={() => setOpen(false)}
        >
          <ModelList status={shown} disabled={disabled} removable={removeAllowed} save={save} />
        </PrivacyDialog>
      )}
    </div>
  );
}

function stateText(model: PrivacyModelState, t: TFunction, off = false): string {
  switch (model.state) {
    case "missing": {
      const size = formatSize(model.totalBytes);
      const key = !model.localCopy
        ? "download"
        : model.totalBytes > 0
          ? "localCopyAndDownload"
          : "localCopy";
      return t(`settings.privacy.model.${off ? "whenOn" : "missing"}.${key}`, { size });
    }
    case "installing": {
      const percent = model.totalBytes
        ? Math.min(100, Math.floor((model.doneBytes / model.totalBytes) * 100))
        : 0;
      return t("settings.privacy.model.installing", { percent });
    }
    case "ready":
      return t("settings.privacy.model.ready");
    case "failed":
      return model.error
        ? t("settings.privacy.model.failedReason", { reason: formatUserError(model.error, t) })
        : t("settings.privacy.model.failed");
  }
}

function ModelList({
  status,
  disabled,
  removable,
  save,
}: {
  readonly status: PrivacyModelStatus;
  readonly disabled: boolean;
  readonly removable: boolean;
  readonly save: (name: string, payload: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { apply, dialog } = usePrivacyConfirm();
  const { enabled, selected, models } = status;
  // While the chosen model is not ready, another installed one stands in for it.
  const selectedReady = models.some((m) => m.id === selected && m.state === "ready");

  const use = (model: PrivacyModelState) =>
    apply(
      enabled && model.state !== "ready" && model.totalBytes > LARGE_DOWNLOAD,
      t("settings.privacy.model.largeHint", {
        name: model.name,
        size: formatSize(model.totalBytes),
      }),
      () => void save("privacy.model.set", { enabled, model: model.id }),
      {
        title: t("settings.privacy.model.largeTitle"),
        confirmLabel: t("settings.privacy.model.largeConfirm"),
      },
    );

  const remove = (model: PrivacyModelState) =>
    apply(
      true,
      t("settings.privacy.model.removeHint"),
      () => void save("privacy.model.remove", { model: model.id }),
      {
        title: t("settings.privacy.model.removeTitle", { name: model.name }),
        confirmLabel: t("settings.privacy.model.remove"),
      },
    );

  return (
    <>
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {models.map((model) => {
          const current = model.id === selected;
          return (
            <li
              key={model.id}
              className="flex items-center gap-3 border-t border-[var(--border)] px-4 py-3 first:border-t-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 text-[13px] font-medium text-[var(--fg)]">
                  {model.name}
                  <span className="text-[11.5px] font-normal tabular-nums text-[var(--fg-subtle)]">
                    {formatSize(model.size)}
                  </span>
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                  {t(`settings.privacy.model.about.${model.id}`)}
                </div>
                <div
                  role="status"
                  className="mt-0.5 text-[11.5px] tabular-nums text-[var(--fg-muted)]"
                >
                  {stateText(model, t)}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {removable &&
                  model.state === "ready" &&
                  (!enabled || (!current && selectedReady)) && (
                    <IconButton
                      small
                      label={`${t("settings.privacy.model.remove")}: ${model.name}`}
                      onClick={() => remove(model)}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                    </IconButton>
                  )}
                {current && model.state === "failed" ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={disabled}
                    onClick={() => use(model)}
                  >
                    {t("settings.privacy.retry")}
                  </Button>
                ) : current ? (
                  <Badge variant="brand">{t("settings.privacy.model.selected")}</Badge>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={`${t("settings.privacy.model.use")}: ${model.name}`}
                    disabled={disabled}
                    onClick={() => use(model)}
                  >
                    {t("settings.privacy.model.use")}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {dialog}
    </>
  );
}
