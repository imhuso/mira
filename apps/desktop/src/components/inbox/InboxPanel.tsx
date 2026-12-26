import type { AttentionAction, AttentionItem, PluginNavigateTarget } from "@mira/ui-api";
import { ChevronRight, ExternalLink, FolderDown, Inbox, RefreshCw } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError, humanizeError } from "../../lib/humanize-error.ts";
import { nativeBridge } from "../../lib/native-bridge.ts";
import type { PendingDecision } from "../../lib/pending-decisions.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { useAttentionItems, useAttentionStore } from "../../store/attention-store.ts";
import { useCleanSessionsStore } from "../../store/clean-sessions-store.ts";
import { usePendingAsksStore } from "../../store/pending-decisions-store.ts";
import { usePluginAppsStore } from "../../store/plugin-apps-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { DecisionCard } from "../decision/PendingDecisions.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";

/**
 * Unified attention inbox: the `attention.list` aggregate of
 * approvals, failures, secretary reports and automation errors. One component for all
 * tiers — `Dialog` is a centered modal on wide/medium and a bottom sheet on compact.
 * Approvals and asks render with the shared `DecisionCard`; other items run Core-provided
 * actions, filtered by `deniedCommands` so a remote token never sees dead buttons.
 */
export function InboxPanel() {
  const { t } = useTranslation();
  const open = useAttentionStore((s) => s.inboxOpen);
  const setInboxOpen = useAttentionStore((s) => s.setInboxOpen);
  const items = useAttentionItems();
  const loaded = useAttentionStore((s) => s.loaded);
  const refresh = useAttentionStore((s) => s.refresh);
  const approvalsBySession = useSessionStore((s) => s.approvalsBySession);
  const asks = usePendingAsksStore((s) => s.asks);
  const selectSession = useSessionStore((s) => s.selectSession);
  const closePluginPage = usePluginAppsStore((s) => s.closePage);
  const openPluginPage = usePluginAppsStore((s) => s.openPage);
  const requestOpenPluginItem = usePluginAppsStore((s) => s.requestOpenItem);
  const [refreshing, setRefreshing] = useState(false);

  const close = useCallback(() => setInboxOpen(false), [setInboxOpen]);
  // Items blocking on the user come first; Core order (newest first) is kept within each group.
  const [blockingItems, otherItems] = useMemo(
    () => [
      items.filter((i) => BLOCKING_KINDS[i.kind]),
      items.filter((i) => !BLOCKING_KINDS[i.kind]),
    ],
    [items],
  );
  const renderItem = (item: AttentionItem) => {
    const decision = findDecision(item);
    const decisionMeta = [item.projectName, item.sessionTitle].filter(Boolean).join(" · ");
    return (
      <li key={item.id}>
        {decision ? (
          <div className="space-y-1">
            {(decisionMeta || item.sessionId) && (
              <div className="flex items-center justify-between gap-2 px-1 text-[11.5px] text-[var(--fg-subtle)]">
                <span className="min-w-0 truncate">{decisionMeta}</span>
                {item.sessionId && (
                  <button
                    type="button"
                    onClick={() => handleOpenSession(item)}
                    className="touch-target inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[5px] px-1 py-0.5 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:text-[var(--fg)]"
                  >
                    <span>{t("inbox.openSession")}</span>
                    <ChevronRight className="size-3" strokeWidth={1.5} />
                  </button>
                )}
              </div>
            )}
            <DecisionCard decision={decision} surface="inline" />
          </div>
        ) : (
          <AttentionCard
            item={item}
            onOpenSession={handleOpenSession}
            onNavigate={handleNavigate}
          />
        )}
      </li>
    );
  };

  // Silently re-sync with Core whenever the inbox opens so stale items disappear immediately.
  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open, refresh]);

  const findDecision = useCallback(
    (item: AttentionItem): PendingDecision | null => {
      if (item.kind === "ask") return asks.find((a) => a.askId === item.sourceId) ?? null;
      if (item.kind !== "approval" || !item.sessionId || !item.sourceId) return null;
      const list = approvalsBySession[item.sessionId];
      return list?.find((a) => a.id === item.sourceId && a.status === "pending") ?? null;
    },
    [approvalsBySession, asks],
  );

  const handleOpenSession = useCallback(
    (item: AttentionItem) => {
      const targetSessionId =
        item.sessionId ??
        (item.navigate?.kind === "session" ? item.navigate.sessionId : undefined);
      if (!targetSessionId) return;
      closePluginPage();
      selectSession(targetSessionId);
      if (item.kind === "agent-attention") {
        // The inbox is a cross-session entry: show every session's pending teammates.
        useAgentHubStore.getState().openHub("attention", { scope: "all" });
      }
      close();
    },
    [close, closePluginPage, selectSession],
  );

  const handleNavigate = useCallback(
    (target: PluginNavigateTarget) => {
      if (target.kind === "session") {
        closePluginPage();
        selectSession(target.sessionId);
        close();
      } else if (target.kind === "url") {
        void openExternalUrl(target.url);
      } else if (target.kind === "page") {
        openPluginPage(target.pageId);
        if (target.itemId) {
          requestOpenPluginItem(target.pageId, target.itemId);
        }
        close();
      }
    },
    [close, closePluginPage, openPluginPage, requestOpenPluginItem, selectSession],
  );

  return (
    <Dialog
      open={open}
      onClose={close}
      ariaLabel={t("inbox.title")}
      testId="inbox-panel"
      className="max-h-[min(84vh,680px)] w-[min(560px,calc(100vw-32px))]"
    >
      <DialogHeader
        leading={
          <div className="flex min-w-0 items-center gap-2">
            <Inbox className="size-4 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
            <span className="truncate text-[13.5px] font-medium tracking-[-0.005em] text-[var(--fg)]">
              {t("inbox.title")}
            </span>
          </div>
        }
        actions={
          <>
            <IconButton
              label={t("cleanSessions.openGlobal")}
              onClick={() => {
                close();
                useCleanSessionsStore.getState().openCleanSessions({ kind: "global" });
              }}
            >
              <FolderDown strokeWidth={1.5} />
            </IconButton>
            <IconButton
              label={t("inbox.refresh")}
              disabled={refreshing}
              onClick={() => {
                setRefreshing(true);
                void refresh().finally(() => setRefreshing(false));
              }}
            >
              <RefreshCw strokeWidth={1.5} />
            </IconButton>
          </>
        }
        onClose={close}
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 pb-[max(12px,var(--safe-bottom))]">
        {loaded && items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-16 text-center">
            <Inbox className="size-6 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <p className="text-[13px] text-[var(--fg-muted)]">{t("inbox.empty")}</p>
          </div>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {blockingItems.map(renderItem)}
            <BatchDismissBar items={otherItems} />
            {otherItems.map(renderItem)}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

/** Kinds waiting on a user decision right now (same set that tints the sidebar badge amber). */
const BLOCKING_KINDS: Partial<Record<AttentionItem["kind"], true>> = {
  approval: true,
  ask: true,
  "unattended-blocker": true,
};

/** Bulk-dismissible informational kinds; blocking items (approvals, asks, blockers, outcomes) stay per-item. */
const BATCH_KINDS = ["automation-error", "failed", "alert"] as const;

/**
 * One row per informational kind with 2+ items: "dismiss all" via `attention.dismissMany`,
 * then an undo toast backed by `attention.restore`.
 */
function BatchDismissBar({ items }: { readonly items: readonly AttentionItem[] }) {
  const { t } = useTranslation();
  const deniedCommands = useSessionStore((s) => s.deniedCommands);
  const [busy, setBusy] = useState(false);
  const groups = useMemo(
    () =>
      BATCH_KINDS.map((kind) => ({
        kind,
        ids: items.filter((i) => i.kind === kind).map((i) => i.id),
      })).filter((g) => g.ids.length >= 2),
    [items],
  );
  if (groups.length === 0 || deniedCommands["attention.dismissMany"]) return null;

  const dismissAll = async (ids: readonly string[]) => {
    setBusy(true);
    try {
      const res = await getCoreClient().dispatch<
        { readonly ids: readonly string[] },
        { readonly dismissedIds: readonly string[] }
      >({ name: "attention.dismissMany", payload: { ids } });
      const dismissedIds = res?.dismissedIds ?? [];
      nativeBridge.haptic("success");
      toast.message(t("inbox.batchDismissed", { count: dismissedIds.length }), {
        durationMs: 6000,
        action: {
          label: t("inbox.undo"),
          onClick: () => {
            void getCoreClient()
              .dispatch({ name: "attention.restore", payload: { ids: dismissedIds } })
              .catch((err: unknown) => toast.error(formatUserError(err, t)));
          },
        },
      });
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {groups.map((g) => (
        <li
          key={g.kind}
          className="flex items-center gap-2 px-1 text-[12.5px] text-[var(--fg-muted)]"
        >
          <span className="min-w-0 flex-1 truncate">
            {t(`inbox.batchKind.${g.kind}`, { count: g.ids.length })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="touch-target"
            disabled={busy}
            onClick={() => void dismissAll(g.ids)}
          >
            {t("inbox.dismissAll")}
          </Button>
        </li>
      ))}
    </>
  );
}

export const AttentionCard = memo(function AttentionCard({
  item,
  onOpenSession,
  onNavigate,
}: {
  readonly item: AttentionItem;
  readonly onOpenSession: (item: AttentionItem) => void;
  readonly onNavigate: (target: PluginNavigateTarget) => void;
}) {
  const { t, i18n } = useTranslation();
  const deniedCommands = useSessionStore((s) => s.deniedCommands);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  // Hide actions the current device token cannot run (no dead buttons).
  const actions = useMemo(
    () => item.actions.filter((a) => !deniedCommands[a.command]),
    [item.actions, deniedCommands],
  );

  const run = async (action: AttentionAction) => {
    setBusyAction(action.id);
    try {
      const res = await getCoreClient().dispatch<unknown, { readonly ok?: boolean } | undefined>({
        name: action.command,
        payload: action.params,
      });
      // Merging a teammate's changes can be refused without throwing.
      if (res?.ok === false) {
        toast.error(t("agentHub.actions.actionFailed"));
        return;
      }
      nativeBridge.haptic(action.destructive ? "reject" : "success");
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const tone =
    item.kind === "failed" ||
    item.kind === "automation-error" ||
    (item.kind === "alert" && item.riskLevel === "high")
      ? "error"
      : item.kind === "secretary-report"
        ? "ok"
        : "waiting";
  const sessionId =
    item.sessionId ??
    (item.navigate?.kind === "session" ? item.navigate.sessionId : undefined);
  const externalNav =
    item.navigate && item.navigate.kind !== "session" ? item.navigate : undefined;
  const isError = tone === "error";
  const [expanded, setExpanded] = useState(false);
  const [hasExpandedDetails, setHasExpandedDetails] = useState(false);
  const errorPresentation = useMemo(() => {
    const raw = item.summary?.trim();
    if (!raw || (item.kind !== "automation-error" && item.kind !== "failed")) {
      return null;
    }
    const h = humanizeError(raw, t);
    if (h.category === "unknown" && h.hint === raw.replace(/[.。]+$/u, "")) {
      return { headline: raw, hint: undefined, details: null };
    }
    return {
      headline: h.title,
      hint: h.hint && h.hint !== h.title ? h.hint : undefined,
      details: raw !== h.title ? raw : null,
    };
  }, [item.kind, item.summary, t]);
  const meta = [
    item.projectName,
    item.sessionTitle,
    formatRelativeTimestamp(item.createdAt, i18n.language),
  ].filter(Boolean);

  return (
    <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-3 shadow-[var(--shadow-card)]">
      <div className="flex items-start gap-2">
        <span className="pt-[5px]">
          <StatusDot tone={tone} size="sm" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-[var(--fg)]">{item.title}</div>
          <p className="mt-0.5 truncate text-[11.5px] text-[var(--fg-subtle)]">
            {meta.join(" · ")}
          </p>
          {errorPresentation ? (
            <div className="mt-1.5 space-y-1">
              <p className="break-words text-[12.5px] leading-[1.5] text-[var(--fg-muted)]">
                {errorPresentation.headline}
              </p>
              {errorPresentation.hint && (
                <p className="break-words text-[12px] leading-[1.45] text-[var(--fg-subtle)]">
                  {errorPresentation.hint}
                </p>
              )}
              {errorPresentation.details && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setHasExpandedDetails(true);
                      setExpanded((v) => !v);
                    }}
                    aria-expanded={expanded}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-[5px] py-0.5 text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] ease-[var(--ease)] hover:text-[var(--fg-muted)]"
                  >
                    <ChevronRight
                      className={cn(
                        "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                        expanded && "rotate-90",
                      )}
                      strokeWidth={1.5}
                    />
                    <span>{expanded ? t("humanError.hideDetails") : t("humanError.details")}</span>
                  </button>
                  {(expanded || hasExpandedDetails) && (
                    <div
                      className="ui-disclosure"
                      data-open={expanded ? "true" : "false"}
                      inert={!expanded || undefined}
                    >
                      <div className="ui-disclosure-inner">
                        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-1.5 font-mono text-[11.5px] leading-[1.5] text-[var(--fg-muted)]">
                          {errorPresentation.details}
                        </pre>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            item.summary &&
            (isError ? (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                className={cn(
                  "mt-2 block w-full cursor-pointer rounded-[8px] border border-[var(--border)] bg-[var(--control-bg)] px-2.5 py-1.5 text-left text-[12px] leading-[1.5] break-words text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:text-[var(--fg)]",
                  !expanded && "line-clamp-2",
                )}
                title={expanded ? undefined : item.summary}
              >
                {item.summary}
              </button>
            ) : (
              <p className="mt-1 line-clamp-3 text-[12.5px] text-[var(--fg-muted)]">
                {item.summary}
              </p>
            ))
          )}
        </div>
      </div>
      {(actions.length > 0 || sessionId || externalNav) && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {actions.map((action) => (
            <Button
              key={action.id}
              size="sm"
              variant={action.primary ? "primary" : action.destructive ? "ghost" : "secondary"}
              disabled={busyAction !== null}
              onClick={() => void run(action)}
              className={cn("touch-target", action.destructive && "text-[var(--danger)]")}
            >
              {action.label}
            </Button>
          ))}
          {(externalNav || sessionId) && (
            <div className="ml-auto flex flex-wrap items-center gap-1">
              {externalNav && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="touch-target"
                  onClick={() => onNavigate(externalNav)}
                >
                  {externalNav.kind === "url" ? (
                    <>
                      {t("inbox.logOpenLink")}
                      <ExternalLink className="size-3" strokeWidth={1.5} />
                    </>
                  ) : (
                    <>
                      {t("inbox.openPage")}
                      <ChevronRight strokeWidth={1.5} />
                    </>
                  )}
                </Button>
              )}
              {sessionId && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="touch-target"
                  onClick={() => onOpenSession(item)}
                >
                  {t("inbox.openSession")}
                  <ChevronRight strokeWidth={1.5} />
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
