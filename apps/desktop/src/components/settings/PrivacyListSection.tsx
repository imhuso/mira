import { Eye, EyeOff, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { usePrivacyConfirm } from "./PrivacyConfirm.tsx";
import { PrivacyDialogRow } from "./PrivacyDialogRow.tsx";
import type { PrivacyListName } from "./privacy-policy.ts";

interface PrivacyListItem {
  readonly id: string;
  readonly length: number;
  readonly createdAt: unknown;
}

interface Props {
  readonly list: PrivacyListName;
  readonly count: number;
}

/** Custom terms / never-mask list. Values stay in Core until the user asks to see them. */
export function PrivacyListSection({ list, count }: Props) {
  const { t } = useTranslation();
  const { apply, dialog } = usePrivacyConfirm();
  const [open, setOpen] = useState(false);
  const connectionState = useSessionStore((s) => s.connectionState);
  const listAllowed = useCommandAllowed("privacy.list");
  const revealAllowed = useCommandAllowed("privacy.list.reveal");
  const addAllowed = useCommandAllowed("privacy.list.add");
  const removeAllowed = useCommandAllowed("privacy.list.remove");
  const remote = isRemoteShell();

  const [items, setItems] = useState<readonly PrivacyListItem[]>([]);
  const [values, setValues] = useState<ReadonlyMap<string, string> | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getCoreClient().query({ name: "privacy.list", params: { list } });
      setItems(next as readonly PrivacyListItem[]);
      setError(null);
    } catch (err) {
      setError(formatUserError(err, t));
    }
  }, [list, t]);

  useEffect(() => {
    if (connectionState !== "connected" || !listAllowed) return;
    void load();
    return getCoreClient().onEvent((event) => {
      // Model install progress shares the topic; only list changes hide revealed values.
      const payload = event.payload as { readonly list?: unknown } | undefined;
      if (event.topic !== "privacy.updated" || !payload?.list) return;
      setValues(null);
      void load();
    });
  }, [connectionState, listAllowed, load]);

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      await load();
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const reveal = async () => {
    try {
      const rows = (await getCoreClient().query({
        name: "privacy.list.reveal",
        params: { list },
      })) as readonly { readonly id: string; readonly value: string }[];
      setValues(new Map(rows.map((row) => [row.id, row.value])));
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const add = () => {
    const entries = draft
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (entries.length === 0) return;
    apply(
      list === "allow",
      t("settings.privacy.confirm.allowAdd", { count: entries.length }),
      () =>
        void run(async () => {
          await getCoreClient().dispatch({
            name: "privacy.list.add",
            payload: { list, values: entries },
          });
          setDraft("");
          setValues(null);
        }),
    );
  };

  const remove = (id: string) =>
    apply(
      list === "terms",
      t("settings.privacy.confirm.termRemove"),
      () =>
        void run(() =>
          getCoreClient().dispatch({ name: "privacy.list.remove", payload: { list, id } }),
        ),
    );

  const title = t(`settings.privacy.lists.${list}`);

  return (
    <PrivacyDialogRow
      settingId={`privacy.${list}`}
      title={title}
      description={t(`settings.privacy.lists.${list}Hint`)}
      meta={t("settings.privacy.lists.count", { count })}
      actionLabel={t("settings.privacy.manage")}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setValues(null);
          setDraft("");
        }
      }}
    >
      {!remote && revealAllowed && items.length > 0 && (
        <div className="flex shrink-0 justify-end px-4 py-1.5">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => (values ? setValues(null) : void reveal())}
          >
            {values ? (
              <EyeOff aria-hidden="true" className="size-3.5" />
            ) : (
              <Eye aria-hidden="true" className="size-3.5" />
            )}
            {t(values ? "settings.privacy.lists.hide" : "settings.privacy.lists.show")}
          </Button>
        </div>
      )}
      {error && (
        <div role="alert" className="px-4 py-2 text-[12px] text-[var(--danger)]">
          {error}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {items.length > 0 ? (
          <ul>
            {items.map((item) => (
              <li
                key={item.id}
                className="flex items-center justify-between gap-3 border-t border-[var(--border)] px-4 py-1.5 first:border-t-0"
              >
                <span className="min-w-0 break-all font-mono text-[12px] text-[var(--fg)]">
                  {values?.get(item.id) ??
                    t("settings.privacy.lists.hidden", { count: item.length })}
                </span>
                {!remote && removeAllowed && (
                  <IconButton
                    small
                    label={t("settings.privacy.lists.remove")}
                    onClick={() => remove(item.id)}
                  >
                    <Trash2 aria-hidden="true" className="size-3.5" />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <div className="flex h-full items-center justify-center px-6 text-center text-[12px] text-[var(--fg-subtle)]">
            {t(count > 0 ? "settings.privacy.lists.localOnly" : "settings.privacy.lists.empty")}
          </div>
        )}
      </div>
      {!remote && addAllowed && (
        <div className="flex shrink-0 flex-col items-end gap-2 border-t border-[var(--border)] px-4 py-3">
          <textarea
            rows={3}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label={t("settings.privacy.lists.addTo", { name: title })}
            placeholder={t("settings.privacy.lists.addPlaceholder")}
            spellCheck={false}
            className="ui-input w-full resize-none rounded-[7.5px] text-[12.5px] text-[var(--fg)]"
          />
          <Button variant="primary" size="sm" disabled={!draft.trim()} onClick={add}>
            {t("settings.privacy.lists.add")}
          </Button>
        </div>
      )}
      {dialog}
    </PrivacyDialogRow>
  );
}
