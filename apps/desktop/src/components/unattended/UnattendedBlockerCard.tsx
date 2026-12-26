import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  FolderGit2,
  Inbox,
  Settings,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import {
  type UnattendedLedgerItemView,
  useUnattendedStore,
} from "../../store/unattended-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Kbd, Tooltip } from "../ui/tooltip.tsx";
import {
  basenameOf,
  CUSTOM_CHOICE_SENTINEL,
  deriveBlockerOptions,
  formatBlockerBadgeCode,
  formatFullTimestamp,
  hasDistinctDetailBody,
  jumpToUnattendedSession,
  resolveUnattendedSessionTitle,
} from "./unattended-helpers.ts";

const OPTION_ROW_BASE =
  "flex min-h-[36px] w-full items-start gap-2.5 rounded-[9px] px-2.5 py-2 text-left text-[12.5px] transition-colors duration-[120ms] [transition-timing-function:var(--ease)]";
const OPTION_ROW_SELECTED =
  "bg-[color-mix(in_srgb,var(--brand)_8%,transparent)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--brand)_22%,transparent)] text-[var(--fg)]";
const OPTION_ROW_IDLE =
  "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]";

const NUMBER_BADGE_BASE =
  "mt-[1px] inline-flex size-[19px] shrink-0 items-center justify-center rounded-[5px] border font-mono text-[10.5px] font-medium tabular-nums transition-colors duration-[120ms] [transition-timing-function:var(--ease)]";
const NUMBER_BADGE_SELECTED =
  "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]";
const NUMBER_BADGE_IDLE =
  "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-subtle)] shadow-[var(--shadow-control)]";

export interface UnattendedBlockerCardProps {
  readonly blocker: UnattendedLedgerItemView;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly variant: "popover" | "workbench";
  readonly keyboardActive?: boolean;
  readonly onStepChange: (nextIndex: number) => void;
  readonly onOpenInbox?: () => void;
  readonly onOpenLedger?: () => void;
  readonly onOpenSettings?: () => void;
  readonly onAfterJumpSession?: () => void;
  readonly onResolved?: (nextFocusIndex: number) => void;
}

export function UnattendedBlockerCard({
  blocker,
  stepIndex,
  totalSteps,
  variant,
  keyboardActive = true,
  onStepChange,
  onOpenInbox,
  onOpenLedger,
  onOpenSettings,
  onAfterJumpSession,
  onResolved,
}: UnattendedBlockerCardProps) {
  const { t, i18n } = useTranslation();
  const isWorkbench = variant === "workbench";
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const resolveBlocker = useUnattendedStore((s) => s.resolveBlocker);

  const [selectedByBlocker, setSelectedByBlocker] = useState<
    Record<string, string>
  >({});
  const [customByBlocker, setCustomByBlocker] = useState<
    Record<string, string>
  >({});
  const [submitting, setSubmitting] = useState(false);
  const customInputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(
    null,
  );

  const options = useMemo(
    () => deriveBlockerOptions(blocker, t),
    [blocker, t],
  );
  const defaultChoice = useMemo(() => {
    const rec = options.find((o) => o.isRecommended);
    return rec?.value ?? options[0]?.value ?? "";
  }, [options]);

  const activeChoice = selectedByBlocker[blocker.id] ?? defaultChoice;
  const activeCustomText = customByBlocker[blocker.id] ?? "";
  const showDetailMarkdown = useMemo(
    () => hasDistinctDetailBody(blocker),
    [blocker],
  );

  const liveOriginSession = useMemo(
    () =>
      sessions.find(
        (x) => x.id === blocker.sessionId && x.status !== "disposed",
      ),
    [sessions, blocker.sessionId],
  );
  const canResumeSession = Boolean(liveOriginSession || blocker.repoRoot);
  const sessionLabel = liveOriginSession
    ? resolveUnattendedSessionTitle(
        blocker.sessionId,
        sessions,
        sessionTitles,
        t,
      )
    : null;

  const handleResolve = async (resumeSession: boolean) => {
    if (submitting) return;
    const isCustom = activeChoice === CUSTOM_CHOICE_SENTINEL;
    const trimmedCustom = activeCustomText.trim();
    if (isCustom && !trimmedCustom) {
      customInputRef.current?.focus();
      return;
    }
    const finalChoice = isCustom ? trimmedCustom : activeChoice;
    const extraNote = !isCustom && trimmedCustom ? trimmedCustom : undefined;

    setSubmitting(true);
    try {
      const res = await resolveBlocker(blocker.id, {
        choice: finalChoice,
        note: extraNote,
        resumeSession,
      });
      if (res.resolved) {
        if (res.createdHandoffSession && res.resumedSessionId) {
          jumpToUnattendedSession(res.resumedSessionId);
          onAfterJumpSession?.();
          toast.success(t("unattended.quick.resolvedHandoffToast"));
        } else if (res.resumedSession) {
          toast.success(t("unattended.quick.resolvedAndResumedToast"));
        } else {
          toast.success(t("unattended.quick.resolvedOnlyToast"));
        }
        onResolved?.(Math.max(0, Math.min(stepIndex, totalSteps - 2)));
      }
    } finally {
      setSubmitting(false);
    }
  };

  useEffect(() => {
    if (!keyboardActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (
        document.querySelector(
          '[role="menu"], [role="listbox"], [role="alertdialog"]',
        )
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const inInput = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable),
      );
      const inInteractive = Boolean(
        target?.closest(
          'button:not([role="radio"]), a, [role="switch"], [role="menuitem"], [role="option"]',
        ),
      );
      if (e.altKey && e.key === "ArrowLeft" && stepIndex > 0) {
        e.preventDefault();
        onStepChange(stepIndex - 1);
        return;
      }
      if (e.altKey && e.key === "ArrowRight" && stepIndex < totalSteps - 1) {
        e.preventDefault();
        onStepChange(stepIndex + 1);
        return;
      }
      if (inInput) {
        // Ignore Enter inside search inputs (`type="search"` or `role="searchbox"` or data-search)
        if (target?.dataset.ledgerSearch === "true") {
          return;
        }
        if (
          e.key === "Enter" &&
          !e.shiftKey &&
          (target === customInputRef.current || e.metaKey || e.ctrlKey)
        ) {
          e.preventDefault();
          void handleResolve(true);
        }
        return;
      }
      if (inInteractive) return;
      const isHardGate = Boolean(blocker.topic?.startsWith("hard-gate:"));
      const totalWithCustom = isHardGate ? options.length : options.length + 1;
      if (
        e.key >= "1" &&
        e.key <= "9" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const idx = Number(e.key) - 1;
        if (idx < options.length) {
          e.preventDefault();
          setSelectedByBlocker((prev) => ({
            ...prev,
            [blocker.id]: options[idx]!.value,
          }));
        } else if (!isHardGate && idx === options.length && idx < totalWithCustom) {
          e.preventDefault();
          setSelectedByBlocker((prev) => ({
            ...prev,
            [blocker.id]: CUSTOM_CHOICE_SENTINEL,
          }));
          requestAnimationFrame(() => customInputRef.current?.focus());
        }
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void handleResolve(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const isHardGateBlocker = Boolean(blocker.topic?.startsWith("hard-gate:"));
  const badgeCode = formatBlockerBadgeCode(blocker.code, stepIndex);
  const hasStructuredBriefing = Boolean(
    blocker.point ||
      blocker.recommend ||
      blocker.resume ||
      blocker.scene ||
      blocker.issue,
  );

  return (
    <div
      className={cn(
        "flex flex-col",
        isWorkbench ? "min-h-0 flex-1" : "w-full",
      )}
    >
      {/* Top context & stepper bar */}
      <div
        className={cn(
          "flex shrink-0 items-center justify-between gap-2",
          isWorkbench
            ? "border-b border-[var(--border)] px-6 py-3"
            : "px-3.5 pt-3 pb-1.5",
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-1.5 font-mono text-[10.5px] font-medium tabular-nums text-[var(--warning)]">
            {badgeCode}
          </span>
          <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
            <FolderGit2 className="size-3 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <span>{basenameOf(blocker.repoRoot)}</span>
          </span>

          {sessionLabel && liveOriginSession ? (
            <Tooltip content={t("unattended.quick.jumpToSessionTooltip")}>
              <button
                type="button"
                onClick={() => {
                  jumpToUnattendedSession(blocker.sessionId);
                  onAfterJumpSession?.();
                }}
                className="inline-flex min-w-0 cursor-pointer items-center gap-0.5 truncate rounded-[5px] px-1.5 py-0.5 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                <span className="truncate">
                  {sessionLabel}
                  {liveOriginSession.archived
                    ? ` (${t("unattended.quick.archivedTag")})`
                    : ""}
                </span>
                <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.5} />
              </button>
            </Tooltip>
          ) : (
            <span className="truncate text-[11px] text-[var(--fg-subtle)]">
              {t("unattended.quick.handoffHint")}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isWorkbench && (
            <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {formatFullTimestamp(blocker.createdAt, i18n.language)}
            </span>
          )}
          {totalSteps > 1 && (
            <div
              data-testid="unattended-step-nav"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] border border-[var(--border)] bg-[var(--surface)] p-[2px]"
            >
              <button
                type="button"
                disabled={stepIndex <= 0}
                aria-label={t("unattended.quick.prevBlocker")}
                onClick={() => onStepChange(Math.max(0, stepIndex - 1))}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--surface-raised)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:pointer-events-none disabled:opacity-35"
              >
                <ChevronLeft className="size-3" strokeWidth={1.75} />
              </button>
              <span className="min-w-[34px] px-1 text-center font-mono text-[11px] font-medium tabular-nums text-[var(--fg-muted)]">
                {stepIndex + 1} / {totalSteps}
              </span>
              <button
                type="button"
                disabled={stepIndex >= totalSteps - 1}
                aria-label={t("unattended.quick.nextBlocker")}
                onClick={() =>
                  onStepChange(Math.min(totalSteps - 1, stepIndex + 1))
                }
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--surface-raised)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:pointer-events-none disabled:opacity-35"
              >
                <ChevronRight className="size-3" strokeWidth={1.75} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Scrollable question, briefing & Ask options */}
      <div
        className={cn(
          isWorkbench
            ? "min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5"
            : "space-y-2.5",
        )}
      >
        {/* Question & structured context */}
        <div className={cn(isWorkbench ? "space-y-3" : "px-3.5")}>
          <h3
            className={cn(
              "font-medium tracking-[-0.01em] text-[var(--fg)] select-text",
              isWorkbench
                ? "text-[14.5px] leading-[22px]"
                : "text-[13px] leading-[19px]",
            )}
          >
            {blocker.question ?? blocker.summary}
          </h3>

          {hasStructuredBriefing && (
            <dl
              className={cn(
                "space-y-1.5 border-t border-[var(--border)] pt-2.5 text-[12px] leading-[18px] text-[var(--fg-muted)] select-text",
                !isWorkbench && "mt-2 text-[11.5px] leading-[16.5px]",
              )}
            >
              {blocker.point && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.quick.ctxPoint")}
                  </dt>
                  <dd className="min-w-0 flex-1">{blocker.point}</dd>
                </div>
              )}
              {blocker.recommend && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.quick.ctxRecommend")}
                  </dt>
                  <dd className="min-w-0 flex-1">{blocker.recommend}</dd>
                </div>
              )}
              {blocker.resume && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.quick.ctxResume")}
                  </dt>
                  <dd className="min-w-0 flex-1">{blocker.resume}</dd>
                </div>
              )}
              {(blocker.scene || blocker.issue) && (
                <div className="font-mono text-[11px] text-[var(--fg-subtle)]">
                  {[blocker.scene, blocker.issue].filter(Boolean).join(" · ")}
                </div>
              )}
            </dl>
          )}

          {showDetailMarkdown && blocker.detail && (
            <div
              className={cn(
                "border-t border-[var(--border)] pt-2.5 text-[12.5px] leading-[19px] text-[var(--fg-muted)] select-text",
                !isWorkbench && "max-h-[112px] overflow-y-auto text-[11.5px] leading-[17px]",
              )}
            >
              {isWorkbench ? (
                <MarkdownContent content={blocker.detail} enableShellActions />
              ) : (
                <p className="whitespace-pre-wrap">{blocker.detail}</p>
              )}
            </div>
          )}
        </div>

        {/* Numbered Ask-style Options + Custom Input */}
        <div
          className={cn(
            isWorkbench && "border-t border-[var(--border)] pt-4",
          )}
        >
          {isWorkbench && (
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
                {t("unattended.ledger.chooseActionLabel")}
              </span>
              <span className="text-[11px] text-[var(--fg-subtle)]">
                {t("unattended.ledger.hotkeyHintInline")}
              </span>
            </div>
          )}
          <div
            role="radiogroup"
            aria-label={blocker.question ?? blocker.summary}
            className={cn(
              "space-y-1",
              !isWorkbench && "max-h-[232px] overflow-y-auto px-3.5 pb-2.5",
            )}
          >
            {options.map((opt, idx) => {
              const selected = activeChoice === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() =>
                    setSelectedByBlocker((prev) => ({
                      ...prev,
                      [blocker.id]: opt.value,
                    }))
                  }
                  className={cn(
                    OPTION_ROW_BASE,
                    "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]",
                    selected ? OPTION_ROW_SELECTED : OPTION_ROW_IDLE,
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      NUMBER_BADGE_BASE,
                      selected ? NUMBER_BADGE_SELECTED : NUMBER_BADGE_IDLE,
                    )}
                  >
                    {idx + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5 leading-[18px]">
                      <span className="font-medium text-[var(--fg)]">
                        {opt.label}
                      </span>
                      {opt.isRecommended && (
                        <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[color-mix(in_srgb,var(--brand)_12%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--brand)]">
                          {t("unattended.quick.recommendedBadge")}
                        </span>
                      )}
                    </span>
                    {opt.consequence && (
                      <span className="mt-0.5 block text-[12px] leading-[17px] text-[var(--fg-muted)]">
                        {opt.consequence}
                      </span>
                    )}
                  </span>
                  <Check
                    aria-hidden="true"
                    className={cn(
                      "mt-[2px] size-3.5 shrink-0 text-[var(--brand)] transition-opacity duration-[120ms]",
                      selected ? "opacity-100" : "opacity-0",
                    )}
                    strokeWidth={2}
                  />
                </button>
              );
            })}

            {/* Custom instruction / custom choice row matching AskFormCard (omitted for hard-gate blockers: only "Keep denied / Allow once") */}
            {!isHardGateBlocker && (
            <div className="border-t border-[var(--border)] pt-1">
              <div
                role="radio"
                aria-checked={activeChoice === CUSTOM_CHOICE_SENTINEL}
                tabIndex={-1}
                onClick={() => {
                  setSelectedByBlocker((prev) => ({
                    ...prev,
                    [blocker.id]: CUSTOM_CHOICE_SENTINEL,
                  }));
                  customInputRef.current?.focus();
                }}
                className={cn(
                  OPTION_ROW_BASE,
                  "cursor-text focus-within:ring-2 focus-within:ring-inset focus-within:ring-[var(--accent-soft)]",
                  activeChoice === CUSTOM_CHOICE_SENTINEL
                    ? OPTION_ROW_SELECTED
                    : OPTION_ROW_IDLE,
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    NUMBER_BADGE_BASE,
                    activeChoice === CUSTOM_CHOICE_SENTINEL
                      ? NUMBER_BADGE_SELECTED
                      : NUMBER_BADGE_IDLE,
                  )}
                >
                  {options.length + 1}
                </span>
                {isWorkbench ? (
                  <textarea
                    ref={(el) => {
                      customInputRef.current = el;
                    }}
                    rows={2}
                    aria-label={t("unattended.quick.customPlaceholder")}
                    placeholder={t("unattended.quick.customPlaceholder")}
                    value={activeCustomText}
                    onFocus={() => {
                      setSelectedByBlocker((prev) => ({
                        ...prev,
                        [blocker.id]: CUSTOM_CHOICE_SENTINEL,
                      }));
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomByBlocker((prev) => ({
                        ...prev,
                        [blocker.id]: val,
                      }));
                      setSelectedByBlocker((prev) => ({
                        ...prev,
                        [blocker.id]: CUSTOM_CHOICE_SENTINEL,
                      }));
                    }}
                    className="min-w-0 flex-1 resize-none bg-transparent text-[12.5px] leading-[19px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                  />
                ) : (
                  <input
                    ref={(el) => {
                      customInputRef.current = el;
                    }}
                    type="text"
                    aria-label={t("unattended.quick.customPlaceholder")}
                    placeholder={t("unattended.quick.customPlaceholder")}
                    value={activeCustomText}
                    onFocus={() => {
                      setSelectedByBlocker((prev) => ({
                        ...prev,
                        [blocker.id]: CUSTOM_CHOICE_SENTINEL,
                      }));
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomByBlocker((prev) => ({
                        ...prev,
                        [blocker.id]: val,
                      }));
                      setSelectedByBlocker((prev) => ({
                        ...prev,
                        [blocker.id]: CUSTOM_CHOICE_SENTINEL,
                      }));
                    }}
                    className="min-w-0 flex-1 bg-transparent text-[12.5px] leading-[19px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                  />
                )}
                <Check
                  aria-hidden="true"
                  className={cn(
                    "mt-[2px] size-3.5 shrink-0 text-[var(--brand)] transition-opacity duration-[120ms]",
                    activeChoice === CUSTOM_CHOICE_SENTINEL
                      ? "opacity-100"
                      : "opacity-0",
                  )}
                  strokeWidth={2}
                />
              </div>
            </div>
            )}
          </div>
        </div>
      </div>

      {/* Pinned Footer Action Bar */}
      <div
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)]",
          isWorkbench
            ? "h-12 bg-[var(--surface-raised)] px-6"
            : "px-3.5 py-2",
        )}
      >
        <div className="flex items-center gap-1">
          {isWorkbench ? (
            liveOriginSession ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  jumpToUnattendedSession(blocker.sessionId);
                  onAfterJumpSession?.();
                }}
              >
                <span>{t("unattended.ledger.openOriginSession")}</span>
                <ArrowUpRight className="size-3.5" strokeWidth={1.5} />
              </Button>
            ) : (
              <span className="text-[11.5px] text-[var(--fg-subtle)]">
                {t("unattended.quick.handoffHint")}
              </span>
            )
          ) : (
            <>
              {onOpenInbox && (
                <button
                  type="button"
                  onClick={onOpenInbox}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[5px] px-1.5 py-1 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                >
                  <Inbox className="size-3" strokeWidth={1.5} />
                  <span>{t("unattended.quick.viewInInbox")}</span>
                </button>
              )}
              {onOpenLedger && (
                <button
                  type="button"
                  onClick={onOpenLedger}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[5px] px-1.5 py-1 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                >
                  <span>{t("unattended.quick.openLedger")}</span>
                  <ArrowUpRight className="size-3" strokeWidth={1.5} />
                </button>
              )}
              {onOpenSettings && (
                <IconButton
                  small
                  label={t("unattended.quick.openSettings")}
                  onClick={onOpenSettings}
                >
                  <Settings className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              )}
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {!isHardGateBlocker && (
            <Button
              variant="secondary"
              size="sm"
              disabled={submitting}
              onClick={() => void handleResolve(false)}
            >
              {t("unattended.quick.resolveOnlyBtn")}
            </Button>
          )}
          {(canResumeSession || isHardGateBlocker) && (
            <Button
              variant="brand"
              size="sm"
              disabled={submitting}
              onClick={() => void handleResolve(true)}
              className="px-2.5"
            >
              <span>{t("unattended.quick.resolveAndResumeBtn")}</span>
              <Kbd className="ml-0.5 text-current opacity-80">{formatKeybindingDisplay("Enter")}</Kbd>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
