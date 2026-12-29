import type { Decision } from "@mira/runtime-api";
import type { TFunction } from "i18next";
import { ChevronLeft, ChevronRight, ExternalLink } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  APPROVAL_BLOCKING_OVERLAY_SELECTOR,
  approvalRequiresClick,
  type DecisionSurface,
  intentKeyForKind,
  parseApprovalInfo,
  UNSENT_DRAFT_SELECTOR,
  resolveApprovalShortcut,
} from "../../lib/approval-display.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import {
  isPendingAsk,
  type PendingDecision,
  pendingDecisionId,
} from "../../lib/pending-decisions.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { usePendingAsksStore, usePendingDecisions } from "../../store/pending-decisions-store.ts";
import { usePluginAppsStore } from "../../store/plugin-apps-store.ts";
import { type ApprovalItem, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { ApprovalCard, parseMergeApprovalDetail } from "../stream/ApprovalCard.tsx";
import { AskFormCard } from "../stream/AskFormCard.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { McpSignInCard } from "./McpSignInCard.tsx";

function describeDecision(decision: PendingDecision, t: TFunction): string {
  if (isPendingAsk(decision)) {
    return decision.title || decision.fields[0]?.label || t("stream.askDefaultTitle");
  }
  const merge = parseMergeApprovalDetail(decision.detail);
  if (merge) return t("approval.merge.title", { number: merge.prNumber });
  const info = parseApprovalInfo(decision.action, decision.detail);
  const intent = t(intentKeyForKind(info.classified.kind), { name: info.rawToolName });
  const target = info.bashCommand ?? info.target;
  return target ? `${intent} · ${target}` : intent;
}

function useDecisionSource(decision: PendingDecision | undefined): string | undefined {
  const owner = useAgentHubStore((s) =>
    decision ? s.agentByChildSession[decision.sessionId]?.name : undefined,
  );
  if (!decision) return undefined;
  if (isPendingAsk(decision)) return decision.sourceAgentName ?? owner;
  const detail = decision.detail as { readonly sourceAgentName?: unknown } | null | undefined;
  return typeof detail?.sourceAgentName === "string" ? detail.sourceAgentName : owner;
}

/** The one card for a pending decision, whichever surface shows it. */
export function DecisionCard({
  decision,
  surface,
  queueIndex,
  queueTotal,
}: {
  readonly decision: PendingDecision;
  readonly surface: DecisionSurface;
  readonly queueIndex?: number;
  readonly queueTotal?: number;
}) {
  const respondApproval = useSessionStore((s) => s.respondApproval);
  const reply = usePendingAsksStore((s) => s.reply);
  const cwd = useSessionStore((s) => s.sessionsById[decision.sessionId]?.cwd);
  const handleDecide = useCallback(
    (item: ApprovalItem, choice: Decision) => {
      void respondApproval(item.sessionId, item.id, choice);
    },
    [respondApproval],
  );

  if (isPendingAsk(decision) && decision.mcpSignIn) {
    return (
      <McpSignInCard
        key={decision.askId}
        target={decision.mcpSignIn}
        description={decision.description}
        surface={surface}
        onDismiss={() => reply(decision, { cancelled: true })}
      />
    );
  }
  if (isPendingAsk(decision)) {
    return (
      <AskFormCard
        key={decision.askId}
        request={decision}
        surface={surface}
        onSubmit={(answers) => reply(decision, { answers })}
        onCancel={() => reply(decision, { cancelled: true })}
      />
    );
  }
  return (
    <ApprovalCard
      key={decision.id}
      item={decision}
      cwd={cwd && cwd !== "." ? cwd : undefined}
      surface={surface}
      queueIndex={queueIndex}
      queueTotal={queueTotal}
      onDecide={handleDecide}
    />
  );
}

function DecisionDialog({
  open,
  onClose,
  decisions,
  onOpenSession,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly decisions: readonly PendingDecision[];
  readonly onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  // Follow the item by id: a newer request must never swap the card under the user's finger.
  const [currentId, setCurrentId] = useState<string | null>(null);
  const lastIndexRef = useRef(0);
  const found = decisions.findIndex((d) => pendingDecisionId(d) === currentId);
  const index = found >= 0 ? found : Math.min(lastIndexRef.current, decisions.length - 1);
  const current = decisions[index];
  const shownId = current ? pendingDecisionId(current) : null;
  const sessionTitle = useSessionStore((s) =>
    current
      ? (s.sessionTitles[current.sessionId] ?? s.sessionsById[current.sessionId]?.title)
      : undefined,
  );

  useEffect(() => {
    if (!open) return;
    if (shownId === null) {
      onClose();
      return;
    }
    lastIndexRef.current = index;
    setCurrentId(shownId);
  }, [open, shownId, index, onClose]);

  const step = (delta: number) => {
    const next = decisions[index + delta];
    if (next) setCurrentId(pendingDecisionId(next));
  };

  return (
    <Dialog
      open={open && current !== undefined}
      onClose={onClose}
      ariaLabel={t("decision.title")}
      size="sm"
      testId="decision-dialog"
      className="max-h-[min(84vh,680px)] w-[min(560px,calc(100vw-32px))]"
      onOpenAutoFocus={(e) => {
        // Focus the panel, not a field: opening must not raise the soft keyboard.
        e.preventDefault();
        (e.target as HTMLElement).focus();
      }}
    >
      <DialogHeader
        leading={
          <span className="min-w-0 truncate text-[13.5px] font-medium text-[var(--fg)]">
            {sessionTitle || t("decision.title")}
          </span>
        }
        actions={
          <>
            {decisions.length > 1 && (
              <>
                <IconButton
                  label={t("decision.previous")}
                  className="touch-target"
                  disabled={index <= 0}
                  onClick={() => step(-1)}
                >
                  <ChevronLeft strokeWidth={1.5} />
                </IconButton>
                <span className="font-mono text-[11px] text-[var(--fg-muted)] tabular-nums">
                  {index + 1}/{decisions.length}
                </span>
                <IconButton
                  label={t("decision.next")}
                  className="touch-target"
                  disabled={index >= decisions.length - 1}
                  onClick={() => step(1)}
                >
                  <ChevronRight strokeWidth={1.5} />
                </IconButton>
              </>
            )}
            {onOpenSession && current && (
              <IconButton
                label={t("inbox.openSession")}
                className="touch-target"
                onClick={() => {
                  onClose();
                  onOpenSession(current.sessionId);
                }}
              >
                <ExternalLink strokeWidth={1.5} />
              </IconButton>
            )}
          </>
        }
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        {current && <DecisionCard key={shownId} decision={current} surface="sheet" />}
      </div>
    </Dialog>
  );
}

/** Position within the current run of approvals, e.g. 2/3 after answering the first. */
function useApprovalQueue(decisions: readonly PendingDecision[]) {
  const seenRef = useRef(new Set<string>());
  const pending = decisions.filter((d) => !isPendingAsk(d));
  if (pending.length === 0) seenRef.current.clear();
  for (const d of pending) seenRef.current.add(pendingDecisionId(d));
  const total = seenRef.current.size;
  return { queueIndex: Math.max(1, total - pending.length + 1), queueTotal: Math.max(1, total) };
}

/**
 * Decisions of the current task (root session and all teammates), docked above the composer.
 * `compact` shows a one-line summary that opens a bottom sheet, so the thread stays readable
 * and the form stays clear of the soft keyboard. Mount with a per-session `key`.
 */
export const DecisionDock = memo(function DecisionDock({
  decisions,
}: {
  readonly decisions: readonly PendingDecision[];
}) {
  const { t } = useTranslation();
  const compact = useLayoutMode() === "compact";
  const settingsOpen = useSettingsStore((s) => s.settingsOpen);
  const respondApproval = useSessionStore((s) => s.respondApproval);
  const [sheetOpen, setSheetOpen] = useState(false);
  const closeSheet = useCallback(() => setSheetOpen(false), []);
  const queue = useApprovalQueue(decisions);
  const current = decisions[0];
  const source = useDecisionSource(current);

  // ↩ allow once | ⇧↩ allow for session | Esc deny (plus ⌘↩ / ⇧⌘↩ / ⌘⌫ aliases); merges and
  // high-risk operations cannot be allowed this way. Off in `compact`, where only a summary is
  // visible.
  useEffect(() => {
    if (compact || settingsOpen || !current || isPendingAsk(current) || current.submitting) return;
    const clickRequired = approvalRequiresClick(current);
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inComposer = Boolean(target?.closest("[data-composer-dropzone]"));
      const hasDraft = document.querySelector(UNSENT_DRAFT_SELECTOR) !== null;
      const decision = resolveApprovalShortcut(e, {
        hasBlockingOverlay: document.querySelector(APPROVAL_BLOCKING_OVERLAY_SELECTOR) !== null,
        inEditable: Boolean(target?.closest("input, textarea, [contenteditable='true']")),
        inComposer,
        inEmptyComposer: inComposer && !hasDraft,
        hasDraft,
        clickRequired,
        inInteractive: Boolean(
          target?.closest("button, a, select, [role='button'], [role='menuitem']"),
        ),
      });
      if (!decision) return;
      e.preventDefault();
      if (decision.kind === "click-required") return;
      void respondApproval(current.sessionId, current.id, decision);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [compact, settingsOpen, current, respondApproval]);

  // The dialog outlives the last decision so it can close itself; otherwise the next
  // request would open the sheet unasked.
  const sheet = compact && (
    <DecisionDialog open={sheetOpen} onClose={closeSheet} decisions={decisions} />
  );
  if (!current) return sheet || null;
  return (
    <>
      <div className="mira-thread-gutter ui-fade-up shrink-0 pb-2 pt-1">
        <div className="mira-thread-col">
          {compact ? (
            <button
              type="button"
              data-testid="decision-summary"
              aria-haspopup="dialog"
              onClick={() => setSheetOpen(true)}
              className="flex min-h-[48px] w-full cursor-pointer items-center gap-2.5 rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface-raised)] px-3.5 py-2 text-left shadow-[var(--shadow-composer)] transition-colors duration-[120ms] ease-[var(--ease)] active:bg-[var(--hover)]"
            >
              <StatusDot tone="waiting" size="sm" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-[var(--fg)]">
                  {describeDecision(current, t)}
                </span>
                {source && (
                  <span className="block truncate text-[11.5px] text-[var(--fg-muted)]">
                    {source}
                  </span>
                )}
              </span>
              {decisions.length > 1 && (
                <span className="shrink-0 text-[11.5px] text-[var(--fg-muted)] tabular-nums">
                  {t("decision.count", { count: decisions.length })}
                </span>
              )}
              <span className="shrink-0 text-[12.5px] font-medium text-[var(--brand)]">
                {t("decision.handle")}
              </span>
            </button>
          ) : (
            <DecisionCard
              key={pendingDecisionId(current)}
              decision={current}
              surface="docked"
              {...queue}
            />
          )}
        </div>
      </div>
      {sheet}
    </>
  );
});

/** Thin bar for decisions waiting in other sessions; answers in place, never opens by itself. */
export const OtherDecisionsBar = memo(function OtherDecisionsBar({
  sessionId,
}: {
  /** Session whose task already shows its own decisions; `null` when none is on screen. */
  readonly sessionId: string | null;
}) {
  const { t } = useTranslation();
  const decisions = usePendingDecisions("others", sessionId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const closePluginPage = usePluginAppsStore((s) => s.closePage);
  const [dialogOpen, setDialogOpen] = useState(false);
  const closeDialog = useCallback(() => setDialogOpen(false), []);
  // Keep the last text while the bar collapses.
  const lastRef = useRef<PendingDecision | undefined>(undefined);
  if (decisions[0]) lastRef.current = decisions[0];
  const shown = lastRef.current;
  const sessionTitle = useSessionStore((s) =>
    shown
      ? (s.sessionTitles[shown.sessionId] ?? s.sessionsById[shown.sessionId]?.title)
      : undefined,
  );
  const open = decisions.length > 0;

  return (
    <>
      <div className="ui-disclosure shrink-0" data-open={open} inert={!open || undefined}>
        <div className="ui-disclosure-inner">
          {shown && (
            <button
              type="button"
              data-testid="other-decisions-bar"
              aria-haspopup="dialog"
              onClick={() => setDialogOpen(true)}
              className="flex min-h-8 w-full cursor-pointer items-center gap-2 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-4 text-left text-[12.5px] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[color-mix(in_srgb,var(--warning)_13%,transparent)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)] [@media(pointer:coarse)]:min-h-11"
            >
              <StatusDot tone="waiting" size="sm" />
              <span className="min-w-0 flex-1 truncate text-[var(--fg-muted)]">
                <span className="font-medium text-[var(--fg)]">
                  {sessionTitle || t("common.newThread")}
                </span>
                {" · "}
                {describeDecision(shown, t)}
              </span>
              {decisions.length > 1 && (
                <span className="shrink-0 text-[var(--fg-muted)] tabular-nums">
                  {t("decision.count", { count: decisions.length })}
                </span>
              )}
              <span className="shrink-0 font-medium text-[var(--fg)]">{t("decision.handle")}</span>
            </button>
          )}
        </div>
      </div>
      <DecisionDialog
        open={dialogOpen}
        onClose={closeDialog}
        decisions={decisions}
        onOpenSession={(id) => {
          closePluginPage();
          selectSession(id);
        }}
      />
    </>
  );
});
