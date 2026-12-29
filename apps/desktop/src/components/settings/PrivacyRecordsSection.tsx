import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { ModelDisplay } from "../models/ModelDisplay.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { DisclosurePresence } from "../ui/disclosure.tsx";
import { Select } from "../ui/select.tsx";
import { formatFullTimestamp } from "../unattended/unattended-helpers.ts";
import { usePrivacyConfirm } from "./PrivacyConfirm.tsx";
import { PrivacyDialogRow } from "./PrivacyDialogRow.tsx";
import type {
  PrivacyProvider,
  PrivacyRecord,
  PrivacyRecordPage,
  PrivacyRecordValue,
} from "./privacy-policy.ts";

const PAGE_SIZE = 20;
const ALL = "all";
const HELD = "held";

interface Props {
  readonly kindLabels: ReadonlyMap<string, string>;
  readonly providers: readonly PrivacyProvider[];
}

/** Request-by-request log of what masking did. Real values stay in Core until asked for. */
export function PrivacyRecordsSection({ kindLabels, providers }: Props) {
  const { t, i18n } = useTranslation();
  const { apply, dialog } = usePrivacyConfirm();
  const [open, setOpen] = useState(false);
  const connectionState = useSessionStore((s) => s.connectionState);
  const sessions = useSessionStore((s) => s.sessions);
  const selectSession = useSessionStore((s) => s.selectSession);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const allowed = useCommandAllowed("privacy.records") && !isRemoteShell();

  const [filter, setFilter] = useState(ALL);
  const [page, setPage] = useState<PrivacyRecordPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [revealed, setRevealed] = useState<ReadonlyMap<string, string>>(new Map());

  const fetchPage = useCallback(
    async (before?: number) =>
      (await getCoreClient().query({
        name: "privacy.records",
        params: {
          limit: PAGE_SIZE,
          ...(before !== undefined ? { before } : {}),
          ...(filter === HELD ? { held: true } : filter !== ALL ? { kind: filter } : {}),
        },
      })) as PrivacyRecordPage,
    [filter],
  );

  const load = useCallback(async () => {
    try {
      setPage(await fetchPage());
      setError(null);
    } catch (err) {
      setError(formatUserError(err, t));
    }
  }, [fetchPage, t]);

  useEffect(() => {
    if (connectionState === "connected" && allowed) void load();
  }, [connectionState, allowed, load]);

  if (!allowed) return null;

  const attempt = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const loadMore = () =>
    attempt(async () => {
      if (!page) return;
      const next = await fetchPage(page.records.at(-1)?.id);
      setPage({ records: [...page.records, ...next.records], more: next.more });
    });

  const toggleValue = (ref: string) =>
    attempt(async () => {
      const next = new Map(revealed);
      if (!next.delete(ref)) {
        const { value } = (await getCoreClient().query({
          name: "privacy.record.reveal",
          params: { ref },
        })) as { readonly value: string };
        next.set(ref, value);
      }
      setRevealed(next);
    });

  const allow = (ref: string) =>
    apply(
      true,
      t("settings.privacy.confirm.allowAdd", { count: 1 }),
      () =>
        void attempt(async () => {
          await getCoreClient().dispatch({ name: "privacy.record.allow", payload: { ref } });
          toast.success(t("settings.privacy.records.allowed"));
        }),
    );

  const clear = () =>
    void attempt(async () => {
      await getCoreClient().dispatch({ name: "privacy.record.clear", payload: {} });
      setRevealed(new Map());
      await load();
    });

  const kindLabel = (kind: string) => kindLabels.get(kind) ?? kind;

  const summary = (record: PrivacyRecord) => {
    const counts = new Map<string, number>();
    for (const v of record.values) counts.set(v.kind, (counts.get(v.kind) ?? 0) + v.count);
    return [...counts].map(([kind, count]) => `${kindLabel(kind)} × ${count}`).join(", ");
  };

  const valueRow = (value: PrivacyRecordValue) => {
    const real = revealed.get(value.ref);
    return (
      <li key={value.ref} className="space-y-1 py-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="min-w-0 text-[12px] text-[var(--fg)]">
            {kindLabel(value.kind)} · {t(`settings.privacy.actions.${value.action}`)}
            <span className="ml-2 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.privacy.records.hint", {
                head: value.head ? `${value.head}…` : "…",
                length: value.length,
              })}
            </span>
          </div>
          {value.known && (
            <div className="flex shrink-0 gap-1">
              <Button variant="ghost" size="sm" onClick={() => void toggleValue(value.ref)}>
                {t(`settings.privacy.records.${real === undefined ? "reveal" : "hide"}`)}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => allow(value.ref)}>
                {t("settings.privacy.lists.allow")}
              </Button>
            </div>
          )}
        </div>
        <div className="break-all font-mono text-[11.5px] text-[var(--fg-muted)]">
          {value.context ?? value.ref}
        </div>
        {real !== undefined && (
          <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[11.5px] text-[var(--fg)]">
            {real}
          </div>
        )}
      </li>
    );
  };

  const recordRow = (record: PrivacyRecord) => {
    const open = openId === record.id;
    const session = sessions.find((s) => s.id === record.sessionId);
    const provider = providers.find((p) => p.id === record.provider)?.label ?? record.provider;
    return (
      <li key={record.id} className="border-t border-[var(--border)]">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpenId(open ? null : record.id)}
          className="flex w-full cursor-pointer items-center gap-3 px-4 py-2 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]"
        >
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-[12.5px] text-[var(--fg)]">
              <span className="min-w-0 truncate">
                {summary(record) || t("settings.privacy.records.checkFailed")}
              </span>
              {record.held && <Badge variant="danger">{t("settings.privacy.records.held")}</Badge>}
            </span>
            <span className="flex min-w-0 items-center gap-1 text-[11.5px] text-[var(--fg-subtle)]">
              <span className="shrink-0">
                {formatFullTimestamp(Date.parse(record.time), i18n.language)}
              </span>
              <span aria-hidden="true" className="shrink-0 opacity-60">
                ·
              </span>
              <ModelDisplay
                model={
                  record.provider && !record.model.startsWith(`${record.provider}/`)
                    ? `${record.provider}/${record.model}`
                    : record.model
                }
                providerId={record.provider}
                provider={{ id: record.provider, label: provider }}
                iconSize={12}
                className="min-w-0"
              />
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              open && "rotate-90",
            )}
            strokeWidth={1.5}
          />
        </button>
        <div className="ui-disclosure" data-open={open}>
          <div className="ui-disclosure-inner" inert={!open || undefined}>
            <DisclosurePresence open={open}>
              <div className="px-4 pb-2">
                {record.held && (
                  <p className="text-[11.5px] text-[var(--fg-muted)]">
                    {t("settings.privacy.records.heldHint")}
                  </p>
                )}
                <ul>{record.values.map(valueRow)}</ul>
                {record.values.some((v) => !v.known) && (
                  <p className="text-[11.5px] text-[var(--fg-subtle)]">
                    {t("settings.privacy.records.forgotten")}
                  </p>
                )}
                {session && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      selectSession(session.id);
                      closeSettings();
                    }}
                  >
                    {t("settings.privacy.records.openSession")}
                  </Button>
                )}
              </div>
            </DisclosurePresence>
          </div>
        </div>
      </li>
    );
  };

  // The filtered page is not the total, so the row counts only the unfiltered first pages.
  const meta =
    page && filter === ALL
      ? page.more
        ? t("settings.privacy.records.atLeast", { total: page.records.length })
        : t("settings.privacy.lists.count", { count: page.records.length })
      : undefined;

  return (
    <PrivacyDialogRow
      settingId="privacy.records"
      title={t("settings.privacy.records.title")}
      description={t("settings.privacy.records.description")}
      meta={meta}
      actionLabel={t("settings.privacy.view")}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void load();
        else {
          setRevealed(new Map());
          setOpenId(null);
          setFilter(ALL);
        }
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2">
        <Select
          size="sm"
          align="start"
          aria-label={t("settings.privacy.records.filter")}
          value={filter}
          onValueChange={setFilter}
          options={[
            { value: ALL, label: t("settings.privacy.records.all") },
            { value: HELD, label: t("settings.privacy.records.held") },
            ...[...kindLabels].map(([value, label]) => ({ value, label })),
          ]}
        />
        <div className="flex gap-1">
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            {t("settings.privacy.stats.refresh")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!page?.records.length}
            onClick={() =>
              apply(true, t("settings.privacy.records.clearHint"), clear, {
                title: t("settings.privacy.records.clearTitle"),
                confirmLabel: t("settings.privacy.records.clear"),
              })
            }
          >
            {t("settings.privacy.records.clear")}
          </Button>
        </div>
      </div>
      {error && (
        <div role="alert" className="px-4 pb-3 text-[12px] text-[var(--danger)]">
          {error}
        </div>
      )}
      {!error && !page?.records.length && (
        <div className="px-4 pb-3 text-[12px] text-[var(--fg-subtle)]">
          {t(page ? "settings.privacy.records.empty" : "settings.privacy.loading")}
        </div>
      )}
      {page && page.records.length > 0 && (
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {page.records.map(recordRow)}
          {page.more && (
            <li className="flex justify-center border-t border-[var(--border)] py-1.5">
              <Button variant="ghost" size="sm" onClick={() => void loadMore()}>
                {t("settings.privacy.records.more")}
              </Button>
            </li>
          )}
        </ul>
      )}
      {dialog}
    </PrivacyDialogRow>
  );
}
