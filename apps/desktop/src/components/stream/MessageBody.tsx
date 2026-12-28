import { copyText } from "../../lib/clipboard.ts";
import { formatTokenCount } from "@mira/ui-api";
import type { Decision, UserAttachment } from "@mira/runtime-api";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  MessageSquareQuote,
  Square,
  Undo2,
} from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  buildSessionDeepLinkUri,
  dispatchDeepLinkUri,
} from "../../lib/app-navigator.ts";
import { cn } from "../../lib/cn.ts";
import { stripSubagentPromptBoilerplate } from "../../lib/prompt-display.ts";
import {
  lookupSlashCommandEntry,
  useSlashCommandCatalog,
} from "../../lib/slash-command-catalog.ts";
import { splitUserMessageTokens } from "../../lib/user-message-tokens.ts";
import {
  resolveUserStartPrompt,
  userPromptCleanText,
  userStartPromptCopyText,
  type UserStartPromptInput,
} from "../../lib/user-start-display.ts";
import type { SystemNoticeRun } from "../../lib/system-notice-fold.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import type {
  ApprovalItem,
  AssistantSegment,
  ChatMessage,
  ToolCallItem,
} from "../../store/session-store.ts";
import type { SystemNoticeKind } from "../../store/session/types.ts";
import { humanizeError } from "../../lib/humanize-error.ts";
import { useSessionStore } from "../../store/session-store.ts";
import type { MessageModelFallback } from "../../store/session/types.ts";
import { InlineRichText } from "../InlineRichText.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import {
  getModelDisplayName,
  getModelVendorLabel,
  getShortModelId,
  resolveModelRefIdentity,
} from "../models/model-display.ts";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import {
  ConnectedModelIdentityCard,
  ModelIdentityCard,
  resolveModelIdentityDetail,
} from "../models/ModelIdentityCard.tsx";
import {
  type ProviderBrandIconKey,
  resolveModelBrandIcon,
} from "../models/ProviderIcon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { hasModelOutput, ModelWaitIndicator } from "./NoResponseNotice.tsx";
import { UserSlashToken } from "./UserSlashToken.tsx";
import { LegacyStartLeading, UserStartMessage } from "./UserStartMessage.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import type { ChangedFileSourceBatch } from "../../lib/changed-files-summary.ts";
import { ChangedFilesCard } from "./ChangedFilesCard.tsx";
import { ErrorCard } from "./ErrorCard.tsx";
import { InboxReportCard } from "./InboxReportCard.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";
import type { SessionInterruptedBy } from "@mira/ui-api";
import { stoppedLabel } from "../../lib/stopped-label.ts";
import { InterruptedCard } from "./InterruptedCard.tsx";
import { MessageImageGallery } from "./MessageImageGallery.tsx";
import type { TurnModelInfo } from "../../lib/turn-metrics.ts";
import { readSavedRequirement, SecretaryNoteReceipt } from "../secretary/SecretaryNoteReceipt.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolGroup, type WorkTraceEntry } from "./ToolGroup.tsx";
import { TurnMetricsBar } from "./TurnMetricsBar.tsx";
import { UserShellCard } from "./UserShellCard.tsx";

export const USER_COLLAPSE_MAX_HEIGHT = 160;
export const USER_EXPANDED_MAX_HEIGHT = 360;
const USER_COLLAPSE_HYSTERESIS = 36;
const USER_COLLAPSE_FOOTER_HEIGHT = 28;

const RELATIVE_TIME_TICK_MS = 30_000;
let relativeClockNow = Date.now();
const relativeClockListeners = new Set<() => void>();
let relativeClockTimer: ReturnType<typeof setInterval> | null = null;
let relativeVisibilityBound = false;

function notifyRelativeClock(): void {
  relativeClockNow = Date.now();
  for (const fn of relativeClockListeners) {
    fn();
  }
}

function handleRelativeVisibilityChange(): void {
  if (typeof document !== "undefined" && !document.hidden) {
    notifyRelativeClock();
  }
}

function subscribeRelativeClock(listener: () => void): () => void {
  relativeClockListeners.add(listener);
  if (relativeClockTimer === null) {
    relativeClockNow = Date.now();
    relativeClockTimer = setInterval(notifyRelativeClock, RELATIVE_TIME_TICK_MS);
  }
  if (!relativeVisibilityBound && typeof document !== "undefined") {
    relativeVisibilityBound = true;
    document.addEventListener("visibilitychange", handleRelativeVisibilityChange);
  }
  return () => {
    relativeClockListeners.delete(listener);
    if (relativeClockListeners.size === 0) {
      if (relativeClockTimer !== null) {
        clearInterval(relativeClockTimer);
        relativeClockTimer = null;
      }
      if (relativeVisibilityBound && typeof document !== "undefined") {
        relativeVisibilityBound = false;
        document.removeEventListener(
          "visibilitychange",
          handleRelativeVisibilityChange,
        );
      }
    }
  };
}

function getRelativeClockSnapshot(): number {
  return relativeClockNow;
}

const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();

function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  let formatter = relativeTimeFormatCache.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, {
      numeric: "always",
      style: "narrow",
    });
    relativeTimeFormatCache.set(locale, formatter);
  }
  return formatter;
}

export function formatRelativeTurnTime(
  timestamp: number,
  lang: string,
  now: number,
  justNowLabel: string,
): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "";
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 60) return justNowLabel;
  const isZh = lang.toLowerCase().startsWith("zh");
  const rtf = getRelativeTimeFormatter(isZh ? "zh-CN" : "en");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return rtf.format(-mins, "minute");
  const hours = Math.floor(mins / 60);
  if (hours < 24) return rtf.format(-hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 30) return rtf.format(-days, "day");
  const months = Math.floor(days / 30);
  if (months < 12) return rtf.format(-months, "month");
  const years = Math.floor(days / 365);
  return rtf.format(-years, "year");
}

const RelativeTurnTime = memo(function RelativeTurnTime({
  timestamp,
  lang,
}: {
  readonly timestamp: number;
  readonly lang: string;
}) {
  const { t } = useTranslation();
  const now = useSyncExternalStore(
    subscribeRelativeClock,
    getRelativeClockSnapshot,
    getRelativeClockSnapshot,
  );
  const justNowLabel = t("stream.justNow");
  const label = formatRelativeTurnTime(timestamp, lang, now, justNowLabel);
  if (!label) return null;
  return <span className="ml-1 select-none tabular-nums">{label}</span>;
});

export interface MessageBodyProps {
  message: ChatMessage;
  textSizeClass: string;
  cwd?: string;
  approvals?: readonly ApprovalItem[];
  hasPendingApproval?: boolean;
  pendingApprovalToolIds?: ReadonlySet<string>;
  isLastAssistant?: boolean;
  sessionChangedBatches?: readonly ChangedFileSourceBatch[];
  hasAvailableModel?: boolean;
  supportsRewind?: boolean;
  showTurnMetrics?: boolean;
  modelInfo?: TurnModelInfo;
  interruptReason?: "user" | "restart" | "system";
  interruptedBy?: SessionInterruptedBy;
  interruptedRollbackUserMessageId?: string;
  onContinueInterrupted?: () => void;
  onRetry?: (messageId: string) => void;
  /** Request rolling back to a user message (opens confirmation dialog). */
  onRollback?: (
    userMessageId: string,
    options?: { readonly defaultRestoreFiles?: boolean },
  ) => unknown;
  onDecideApproval?: (item: ApprovalItem, decision: Decision) => void;
  onOpenModels?: () => void;
  /** Fold metadata when this message anchors a run of system continuations. */
  noticeRun?: SystemNoticeRun;
  noticeRunExpanded?: boolean;
  onToggleNoticeRun?: (runId: string) => void;
}

function CopyIconAction({
  text,
  label,
  copiedLabel,
}: {
  readonly text: string;
  readonly label: string;
  readonly copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void copyText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <IconButton
      small
      label={copied ? copiedLabel : label}
      onClick={handleCopy}
    >
      {copied ? (
        <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
      ) : (
        <Copy className="size-3.5" strokeWidth={1.5} />
      )}
    </IconButton>
  );
}

function buildEffectiveSegments(message: ChatMessage): readonly AssistantSegment[] {
  if (message.segments && message.segments.length > 0) {
    return message.segments;
  }
  const segs: AssistantSegment[] = [];
  if (message.thinking) {
    segs.push({
      kind: "thinking",
      id: `${message.id}-thinking`,
      text: message.thinking,
      ...(message.status !== "streaming" ||
      message.toolCalls.length > 0 ||
      message.text
        ? { endedAt: message.timestamp }
        : {}),
    });
  }
  if (message.toolCalls.length > 0) {
    segs.push({
      kind: "tools",
      id: `${message.id}-tools`,
      toolIds: message.toolCalls.map((tc) => tc.id),
    });
  }
  if (message.text) {
    segs.push({
      kind: "text",
      id: `${message.id}-text`,
      text: message.text,
    });
  }
  return segs;
}

const REFERENCED_CONVERSATION_BLOCK_RE =
  /<referenced_conversation\s+id="([^"]+)"\s+title="([^"]*)"[^>]*>[\s\S]*?<\/referenced_conversation>/g;

interface ExtractedUserPromptRefs {
  readonly refs: readonly { readonly sessionId: string; readonly title: string }[];
  readonly cleanText: string;
}

function extractUserPromptSessionRefs(raw: string): ExtractedUserPromptRefs {
  if (!raw.includes("<referenced_conversation")) {
    return { refs: [], cleanText: raw };
  }
  const refs: { sessionId: string; title: string }[] = [];
  const stripped = raw.replace(
    REFERENCED_CONVERSATION_BLOCK_RE,
    (_m, id: string, title: string) => {
      refs.push({
        sessionId: id,
        title: title || id.slice(0, 8),
      });
      return "";
    },
  );
  return {
    refs,
    cleanText: stripped.replace(/^\s+/, ""),
  };
}

export function extractUserPromptPreview(
  raw: string,
  meta?: Omit<UserStartPromptInput, "text">,
): string {
  const text = userPromptCleanText({ ...meta, text: raw });
  return extractUserPromptSessionRefs(stripSubagentPromptBoilerplate(text)).cleanText;
}

type DisplayBlock =
  | {
      readonly kind: "text";
      readonly id: string;
      readonly text: string;
      readonly isTrailing: boolean;
    }
  | {
      readonly kind: "thinking-only";
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly startedAt?: number | undefined;
      readonly endedAt?: number | undefined;
    }
  | {
      readonly kind: "work";
      readonly id: string;
      readonly tools: readonly ToolCallItem[];
      readonly entries: readonly WorkTraceEntry[];
    };

function groupSegmentsIntoDisplayBlocks(
  segments: readonly AssistantSegment[],
  toolMap: ReadonlyMap<string, ToolCallItem>,
  isMessageStreaming: boolean,
): readonly DisplayBlock[] {
  const blocks: DisplayBlock[] = [];
  let i = 0;
  while (i < segments.length) {
    const seg = segments[i]!;
    if (seg.kind === "text") {
      blocks.push({
        kind: "text",
        id: seg.id,
        text: seg.text,
        isTrailing: i === segments.length - 1,
      });
      i++;
      continue;
    }

    // Collect consecutive non-text segments (thinking + tools) into one clean block
    const runStart = i;
    while (i < segments.length && segments[i]!.kind !== "text") {
      i++;
    }
    const run = segments.slice(runStart, i);
    const runTools: ToolCallItem[] = [];
    const entries: WorkTraceEntry[] = [];

    for (let rIdx = 0; rIdx < run.length; rIdx++) {
      const item = run[rIdx]!;
      const globalIdx = runStart + rIdx;
      const isVeryLast = globalIdx === segments.length - 1;
      if (item.kind === "thinking") {
        const streaming =
          isMessageStreaming && isVeryLast && item.endedAt === undefined;
        if (!streaming && item.text.trim().length === 0) {
          continue;
        }
        const prev = entries[entries.length - 1];
        if (prev?.kind === "thinking") {
          entries[entries.length - 1] = {
            kind: "thinking",
            id: prev.id,
            text:
              prev.text && item.text
                ? `${prev.text}\n\n${item.text}`
                : prev.text || item.text,
            streaming,
            ...(prev.startedAt !== undefined
              ? { startedAt: prev.startedAt }
              : item.startedAt !== undefined
                ? { startedAt: item.startedAt }
                : {}),
            ...(!streaming && (item.endedAt ?? prev.endedAt) !== undefined
              ? { endedAt: item.endedAt ?? prev.endedAt }
              : {}),
          };
        } else {
          entries.push({
            kind: "thinking",
            id: item.id,
            text: item.text,
            streaming,
            ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
            ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
          });
        }
      } else if (item.kind === "tools") {
        for (const tid of item.toolIds) {
          const tc = toolMap.get(tid);
          if (tc) {
            runTools.push(tc);
            entries.push({ kind: "tool", id: tc.id, tool: tc });
          }
        }
      }
    }

    if (runTools.length === 0) {
      for (const e of entries) {
        if (e.kind === "thinking") {
          blocks.push({
            kind: "thinking-only",
            id: e.id,
            text: e.text,
            streaming: e.streaming,
            startedAt: e.startedAt,
            endedAt: e.endedAt,
          });
        }
      }
    } else {
      blocks.push({
        kind: "work",
        id: run[0]!.id,
        tools: runTools,
        entries,
      });
    }
  }
  return blocks;
}

const SYSTEM_NOTICE_LABEL_KEYS = {
  "unattended-resume": "stream.systemNoticeUnattendedResume",
  "yield-reminder": "stream.systemNoticeYieldReminder",
  "context-handoff": "stream.systemNoticeContextHandoff",
  "restart-resume": "stream.systemNoticeRestartResume",
  "budget-reminder": "stream.systemNoticeBudgetReminder",
  "outcome-reminder": "stream.systemNoticeOutcomeReminder",
  "cwd-moved": "stream.systemNoticeCwdMoved",
  reminder: "stream.systemNoticeReminder",
} as const satisfies Record<SystemNoticeKind, string>;

/**
 * Core system continuation: a quiet one-liner, never raw prompt text.
 * The first notice of a consecutive run carries the run count and toggles the folded rest.
 */
function SystemNoticeLine({
  kind,
  run,
  expanded = false,
  onToggle,
}: {
  readonly kind?: SystemNoticeKind;
  readonly run?: SystemNoticeRun;
  readonly expanded?: boolean;
  readonly onToggle?: (runId: string) => void;
}) {
  const { t } = useTranslation();
  const folded = run !== undefined && run.count > 1;
  const labelKind = folded ? run.kind : kind;
  const label =
    folded && run.mixed
      ? t("stream.systemNoticeMixed")
      : labelKind
        ? t(SYSTEM_NOTICE_LABEL_KEYS[labelKind])
        : t("stream.systemNotice");
  const content = (
    <>
      <span>{label}</span>
      {folded && (
        <span className="tabular-nums text-[var(--fg-subtle)]">
          {t("stream.systemNoticeCount", { count: run.count })}
        </span>
      )}
      {folded && (
        <ChevronDown
          className={cn(
            "size-3 shrink-0 transition-transform duration-[120ms]",
            expanded && "rotate-180",
          )}
          strokeWidth={1.5}
        />
      )}
    </>
  );
  return (
    <div className="flex items-center gap-2 py-1 text-[12px] text-[var(--fg-muted)]">
      <div className="h-px flex-1 bg-[var(--border)]" />
      {folded && onToggle ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? t("stream.systemNoticeCollapse") : t("stream.systemNoticeExpand")}
          onClick={() => onToggle(run.id)}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 transition-colors duration-[120ms] hover:text-[var(--fg)]"
        >
          {content}
        </button>
      ) : (
        <span className="inline-flex items-center gap-1.5">{content}</span>
      )}
      <div className="h-px flex-1 bg-[var(--border)]" />
    </div>
  );
}

const UserBubble = memo(function UserBubble({
  messageId,
  text,
  copyText,
  attachments,
  cwd,
  textSizeClass,
  supportsRewind = true,
  onRollback,
}: {
  readonly messageId: string;
  readonly text: string;
  readonly copyText?: string;
  readonly attachments?: readonly UserAttachment[];
  readonly cwd?: string;
  readonly textSizeClass: string;
  readonly supportsRewind?: boolean;
  readonly onRollback?: (
    userMessageId: string,
    options?: { readonly defaultRestoreFiles?: boolean },
  ) => unknown;
}) {
  const { t } = useTranslation();
  const { open: expanded, toggle: toggleExpanded } = useStreamDisclosureItem(
    `user:${messageId}`,
    false,
  );
  const [animateHeight, setAnimateHeight] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const contentInnerRef = useRef<HTMLDivElement>(null);
  const scrollViewportRef = useRef<HTMLDivElement>(null);

  const { refs: sessionRefs, cleanText } = useMemo(
    () => extractUserPromptSessionRefs(stripSubagentPromptBoilerplate(text)),
    [text],
  );
  const hasCleanText = cleanText.trim().length > 0;
  const hasText = hasCleanText || sessionRefs.length > 0;
  const slashCatalog = useSlashCommandCatalog(cwd);
  const textSegments = useMemo(
    () => splitUserMessageTokens(cleanText, slashCatalog),
    [cleanText, slashCatalog],
  );
  const imageAttachments = useMemo(
    () => (attachments ? attachments.filter((a) => a.type === "image") : []),
    [attachments],
  );

  // Measure actual rendered height so short bubbles fit tightly and long messages collapse smoothly
  useLayoutEffect(() => {
    if (!hasCleanText) {
      setContentHeight(0);
      return;
    }
    const el = contentInnerRef.current;
    if (!el) return;
    const measure = () => {
      const next = el.scrollHeight;
      setContentHeight((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasCleanText, cleanText, textSizeClass]);

  const isOverflowing =
    contentHeight > USER_COLLAPSE_MAX_HEIGHT + USER_COLLAPSE_HYSTERESIS;
  const isExpandedScrollable = contentHeight > USER_EXPANDED_MAX_HEIGHT;
  const expandedContentCap = isExpandedScrollable
    ? USER_EXPANDED_MAX_HEIGHT
    : contentHeight;

  useEffect(() => {
    if (!animateHeight) return;
    const timer = window.setTimeout(() => setAnimateHeight(false), 210);
    return () => window.clearTimeout(timer);
  }, [animateHeight]);

  const handleToggleExpanded = () => {
    setAnimateHeight(true);
    toggleExpanded();
  };

  // Also covers collapsing through the session-wide toggle.
  useLayoutEffect(() => {
    if (!expanded && scrollViewportRef.current) scrollViewportRef.current.scrollTop = 0;
  }, [expanded]);

  return (
    <div className="group/user flex flex-col items-end gap-1">
      {imageAttachments.length > 0 && (
        <MessageImageGallery attachments={imageAttachments} cwd={cwd} />
      )}

      {sessionRefs.length > 0 && (
        <div className="flex max-w-[min(78%,760px)] flex-wrap items-center justify-end gap-1.5">
          {sessionRefs.map((ref) => (
            <button
              key={ref.sessionId}
              type="button"
              onClick={() =>
                void dispatchDeepLinkUri(
                  buildSessionDeepLinkUri(ref.sessionId),
                  "ui",
                )
              }
              className="mira-session-chip"
            >
              <MessageSquareQuote
                className="size-[12.5px] shrink-0 translate-y-[1.5px] self-baseline text-[var(--brand)]"
                strokeWidth={1.5}
              />
              <span>
                {ref.title.length > 34 ? `${ref.title.slice(0, 33)}…` : ref.title}
              </span>
            </button>
          ))}
        </div>
      )}

      {hasCleanText && (
        <div
          className={`relative max-w-[min(78%,760px)] overflow-hidden rounded-[16px] bg-[var(--user-bubble)] text-[var(--fg)] ${textSizeClass}`}
        >
          <div
            data-testid="user-bubble-body"
            data-expanded={
              isOverflowing ? (expanded ? "true" : "false") : undefined
            }
            style={
              isOverflowing
                ? {
                    maxHeight: `${
                      expanded
                        ? expandedContentCap + USER_COLLAPSE_FOOTER_HEIGHT
                        : USER_COLLAPSE_MAX_HEIGHT
                    }px`,
                  }
                : undefined
            }
            className={`relative flex flex-col overflow-hidden ${
              animateHeight
                ? "transition-[max-height] duration-[180ms] ease-[var(--ease)]"
                : ""
            }`}
          >
            <div
              ref={scrollViewportRef}
              data-testid="user-bubble-scroll"
              style={
                isOverflowing && expanded && isExpandedScrollable
                  ? { maxHeight: `${USER_EXPANDED_MAX_HEIGHT}px` }
                  : undefined
              }
              className={
                isOverflowing && expanded && isExpandedScrollable
                  ? "min-h-0 overflow-y-auto overscroll-contain"
                  : "min-h-0 overflow-hidden"
              }
            >
              <div
                ref={contentInnerRef}
                className="break-words [overflow-wrap:anywhere] whitespace-pre-wrap px-3.5 py-2 leading-[1.55]"
              >
                {textSegments.map((segment, index) =>
                  segment.kind === "token" ? (
                    <UserSlashToken
                      key={`token-${index}-${segment.token.from}`}
                      token={segment.token}
                      entry={lookupSlashCommandEntry(slashCatalog, segment.token)}
                    />
                  ) : (
                    <InlineRichText
                      key={`text-${index}`}
                      text={segment.text}
                      cwd={cwd}
                      mode="prose"
                    />
                  ),
                )}
              </div>
            </div>

            {isOverflowing && (
              <button
                type="button"
                tabIndex={expanded ? -1 : 0}
                aria-hidden={expanded || undefined}
                aria-expanded={false}
                onClick={handleToggleExpanded}
                style={{
                  background:
                    "linear-gradient(to top, var(--user-bubble) 34%, color-mix(in srgb, var(--user-bubble) 84%, transparent) 68%, transparent 100%)",
                }}
                className={`group/toggle absolute inset-x-0 bottom-0 flex h-14 cursor-pointer items-end justify-center pb-2 text-[11.5px] font-medium text-[var(--fg-subtle)] transition-opacity duration-[160ms] ease-[var(--ease)] hover:text-[var(--fg)] ${
                  expanded
                    ? "pointer-events-none opacity-0"
                    : "pointer-events-auto opacity-100"
                }`}
              >
                <span className="inline-flex items-center gap-1 transition-colors duration-[120ms]">
                  <span>{t("stream.expandMessage")}</span>
                  <ChevronDown
                    className="size-3.5 shrink-0 opacity-80 transition-transform duration-[120ms] ease-[var(--ease)] group-hover/toggle:translate-y-0.5"
                    strokeWidth={1.5}
                  />
                </span>
              </button>
            )}

            {isOverflowing && expanded && (
              <button
                type="button"
                aria-expanded={true}
                onClick={handleToggleExpanded}
                className={`group/toggle ui-fade-in flex h-7 w-full shrink-0 cursor-pointer items-center justify-center text-[11.5px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)] ${
                  isExpandedScrollable
                    ? "border-t border-[var(--border)]"
                    : "pb-1"
                }`}
              >
                <span className="inline-flex items-center gap-1">
                  <span>{t("stream.collapseMessage")}</span>
                  <ChevronUp
                    className="size-3.5 shrink-0 opacity-80 transition-transform duration-[120ms] ease-[var(--ease)] group-hover/toggle:-translate-y-0.5"
                    strokeWidth={1.5}
                  />
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {(hasText || onRollback) && (
        <div className="touch-reveal flex h-5 items-center justify-end gap-0.5 text-[11.5px] text-[var(--fg-subtle)] opacity-0 transition-opacity duration-[140ms] group-hover/user:opacity-100 focus-within:opacity-100">
          {hasText && (
            <CopyIconAction
              text={copyText ?? (hasCleanText ? cleanText : text)}
              label={t("stream.copy")}
              copiedLabel={t("code.copied")}
            />
          )}
          {onRollback && (
            <IconButton
              small
              label={
                supportsRewind
                  ? t("stream.rollbackHere")
                  : t("stream.rewindUnsupportedHint")
              }
              aria-disabled={!supportsRewind || undefined}
              className={supportsRewind ? undefined : "cursor-not-allowed opacity-40"}
              onClick={() => {
                if (supportsRewind) void onRollback(messageId);
              }}
            >
              <Undo2 className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
      )}
    </div>
  );
});

export function MessageBody({
  message,
  textSizeClass,
  cwd,
  approvals,
  hasPendingApproval: externalPendingApproval = false,
  pendingApprovalToolIds: externalPendingApprovalToolIds,
  isLastAssistant = false,
  sessionChangedBatches,
  hasAvailableModel = true,
  supportsRewind = true,
  showTurnMetrics = true,
  modelInfo,
  interruptReason,
  interruptedBy,
  interruptedRollbackUserMessageId,
  onContinueInterrupted,
  onRetry,
  onRollback,
  onDecideApproval,
  onOpenModels,
  noticeRun,
  noticeRunExpanded,
  onToggleNoticeRun,
}: MessageBodyProps) {
  const { t, i18n } = useTranslation();
  const { open: compactExpanded, toggle: toggleCompactExpanded } =
    useStreamDisclosureItem(`compaction:${message.id}`);
  const compactDisclosure = useDisclosurePresence(compactExpanded);

  const toolMap = useMemo(() => {
    const m = new Map<string, ToolCallItem>();
    for (const tc of message.toolCalls) {
      m.set(tc.id, tc);
    }
    return m;
  }, [message.toolCalls]);

  const inlinePendingApprovals = useMemo(
    () => (approvals ? approvals.filter((a) => a.status === "pending") : []),
    [approvals],
  );
  const effectivePendingApprovalToolIds = useMemo(() => {
    if (inlinePendingApprovals.length === 0) {
      return externalPendingApprovalToolIds;
    }
    const ids = new Set<string>(externalPendingApprovalToolIds ?? []);
    for (const a of inlinePendingApprovals) {
      ids.add(a.id);
      const detail = a.detail as Record<string, unknown> | undefined;
      if (detail && typeof detail.toolCallId === "string" && detail.toolCallId) {
        ids.add(detail.toolCallId);
      }
    }
    return ids;
  }, [externalPendingApprovalToolIds, inlinePendingApprovals]);

  const segments = useMemo(() => buildEffectiveSegments(message), [message]);
  const prevWorkBlocksRef = useRef<
    Map<string, Extract<DisplayBlock, { kind: "work" }>>
  >(new Map());
  const displayBlocks = useMemo(() => {
    if (message.role === "user") return [];
    const rawBlocks = groupSegmentsIntoDisplayBlocks(
      segments,
      toolMap,
      message.status === "streaming",
    );
    const prevMap = prevWorkBlocksRef.current;
    const nextMap = new Map<string, Extract<DisplayBlock, { kind: "work" }>>();
    const stabilized = rawBlocks.map((block) => {
      if (block.kind !== "work") return block;
      const prev = prevMap.get(block.id);
      if (
        prev &&
        prev.tools.length === block.tools.length &&
        prev.entries.length === block.entries.length &&
        prev.tools.every((t, idx) => t === block.tools[idx]) &&
        prev.entries.every((e, idx) => {
          const other = block.entries[idx]!;
          if (e.kind !== other.kind || e.id !== other.id) return false;
          if (e.kind === "tool" && other.kind === "tool") {
            return e.tool === other.tool;
          }
          if (e.kind === "thinking" && other.kind === "thinking") {
            return (
              e.text === other.text &&
              e.streaming === other.streaming &&
              e.startedAt === other.startedAt &&
              e.endedAt === other.endedAt
            );
          }
          return false;
        })
      ) {
        nextMap.set(block.id, prev);
        return prev;
      }
      nextMap.set(block.id, block);
      return block;
    });
    prevWorkBlocksRef.current = nextMap;
    return stabilized;
  }, [message.role, message.status, segments, toolMap]);

  if (message.role === "user") {
    if (message.source === "inbox") {
      return (
        <InboxReportCard
          disclosureId={message.id}
          text={message.text}
          inboxMeta={message.inboxMeta}
        />
      );
    }
    if (message.source === "system") {
      return (
        <SystemNoticeLine
          kind={message.noticeKind}
          run={noticeRun}
          expanded={noticeRunExpanded}
          onToggle={onToggleNoticeRun}
        />
      );
    }
    const startPrompt = resolveUserStartPrompt(message);
    if (startPrompt?.kind === "structured") {
      return (
        <UserStartMessage
          messageId={message.id}
          text={message.text}
          display={startPrompt.display}
          attachments={message.attachments}
          cwd={cwd}
          textSizeClass={textSizeClass}
          supportsRewind={supportsRewind}
          onRollback={onRollback}
        />
      );
    }
    const bubble = (
      <UserBubble
        messageId={message.id}
        text={startPrompt ? startPrompt.restText : message.text}
        copyText={startPrompt ? userStartPromptCopyText(message) : undefined}
        attachments={message.attachments}
        cwd={cwd}
        textSizeClass={textSizeClass}
        supportsRewind={supportsRewind}
        onRollback={onRollback}
      />
    );
    if (!startPrompt) return bubble;
    return (
      <div className="space-y-1.5">
        <LegacyStartLeading
          messageId={message.id}
          skill={startPrompt.skill}
          fullPrompt={startPrompt.fullPrompt}
          cwd={cwd}
        />
        {bubble}
      </div>
    );
  }

  const isStreaming = message.status === "streaming";

  if (message.userShell) {
    return <UserShellCard shell={message.userShell} />;
  }

  if (message.shaken && message.status !== "error") {
    const {
      freedTokens,
      freedChars,
      shakenCount,
      target,
      automatic,
      stillAboveThreshold,
    } = message.shaken;
    const freedK =
      freedTokens >= 1000
        ? `${(freedTokens / 1000).toFixed(1)}k`
        : freedTokens > 0
          ? `${freedTokens}`
          : freedChars >= 1000
            ? `${(freedChars / 1000).toFixed(1)}k`
            : `${freedChars}`;
    const label =
      stillAboveThreshold && shakenCount > 0
        ? t("stream.autoShakenCascade", { freed: freedK })
        : shakenCount > 0
          ? t(
              target === "images"
                ? "stream.shakenImagesFreed"
                : automatic
                  ? "stream.autoShakenFreed"
                  : "stream.shakenFreed",
              { count: shakenCount, freed: freedK },
            )
          : t("stream.shakenNothing");
    return (
      <div className="py-1">
        <div className="mx-auto flex max-w-[440px] items-center gap-3 text-[12px] text-[var(--fg-subtle)]">
          <div className="h-px flex-1 bg-[var(--border)]" />
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            {label}
          </span>
          <div className="h-px flex-1 bg-[var(--border)]" />
        </div>
      </div>
    );
  }

  if (message.modelFallback && message.status !== "error") {
    return <ModelFallbackNotice messageId={message.id} fallback={message.modelFallback} />;
  }

  if (message.compaction && message.status !== "error") {
    const { automatic, tokensBefore, tokensAfter, summary, degraded } =
      message.compaction;
    const hasTokens =
      typeof tokensBefore === "number" && typeof tokensAfter === "number";
    const label = degraded
      ? t("stream.contextDegradedToSummary")
      : isStreaming
        ? automatic
          ? t("stream.autoCompacting")
          : t("stream.compacting")
        : hasTokens
          ? t(
              automatic
                ? "stream.autoCompactedWithTokens"
                : "stream.compactedWithTokens",
              {
                before: formatTokenCount(tokensBefore),
                after: formatTokenCount(tokensAfter),
              },
            )
          : t(automatic ? "stream.autoCompacted" : "stream.compacted");
    const canExpand = !isStreaming && !degraded && Boolean(summary);

    return (
      <div className="py-1">
        <div
          className={cn(
            "mx-auto flex items-center gap-3 text-[12px]",
            degraded
              ? "max-w-[520px] text-[var(--warning)]"
              : "max-w-[400px] text-[var(--fg-subtle)]",
          )}
        >
          <div className="h-px flex-1 bg-[var(--border)]" />
          {canExpand ? (
            <button
              type="button"
              onClick={toggleCompactExpanded}
              aria-expanded={compactExpanded}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
            >
              <span>{label}</span>
              <ChevronRight
                className={`size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)] ${
                  compactExpanded ? "rotate-90" : ""
                }`}
              />
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              {isStreaming && (
                <span className="size-1.5 shrink-0 rounded-full bg-[var(--fg-muted)] status-breathe" />
              )}
              {degraded && !isStreaming && (
                <span className="size-1.5 shrink-0 rounded-full bg-[var(--warning)]" />
              )}
              <span className={isStreaming ? "shimmer-text" : undefined}>
                {label}
              </span>
            </span>
          )}
          <div className="h-px flex-1 bg-[var(--border)]" />
        </div>

        {canExpand && (
          <div
            className="ui-disclosure"
            data-open={compactExpanded ? "true" : "false"}
            inert={!compactExpanded || undefined}
          >
            <div className="ui-disclosure-inner">
              {compactDisclosure.mounted && (
                <div className="pt-2">
                  <div className="rounded-[10px] bg-[color-mix(in_srgb,var(--fg)_4%,transparent)] px-3.5 py-2 text-[12.5px] text-[var(--fg-muted)]">
                    <MarkdownContent content={summary!} className="mira-prose-muted" />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }
  const lastSegment = segments[segments.length - 1];
  const hasRunningTool = message.toolCalls.some((tc) => tc.status === "running");
  const hasPendingApproval =
    externalPendingApproval || inlinePendingApprovals.length > 0;
  const isActivelyThinking =
    isStreaming &&
    lastSegment?.kind === "thinking" &&
    lastSegment.endedAt === undefined;
  const isActivelyStreamingText = isStreaming && lastSegment?.kind === "text";
  const lastBlock = displayBlocks[displayBlocks.length - 1];
  // A trailing step group already shows its own progress line.
  const showWaitingIndicator =
    isStreaming &&
    lastBlock?.kind !== "work" &&
    !hasRunningTool &&
    !hasPendingApproval &&
    !isActivelyThinking &&
    !isActivelyStreamingText;

  const errorText = message.error ?? t("stream.turnFailed");
  const hasTimestamp = !isStreaming && message.timestamp > 10_000;
  const routedServedModel =
    message.servedModel &&
    (!message.servedModelVia || message.servedModel !== message.servedModelVia)
      ? message.servedModel.trim()
      : undefined;
  const routedServedLabel = (() => {
    if (!routedServedModel) return undefined;
    const normalized = routedServedModel.toLowerCase();
    const tail = normalized.includes("/")
      ? normalized.slice(normalized.lastIndexOf("/") + 1)
      : normalized;
    if (modelInfo) {
      const infoId = modelInfo.id.toLowerCase();
      const infoTail = infoId.includes("/")
        ? infoId.slice(infoId.lastIndexOf("/") + 1)
        : infoId;
      if (
        infoId === normalized ||
        infoId.endsWith(`/${normalized}`) ||
        infoTail === tail
      ) {
        const display = getModelDisplayName(modelInfo);
        if (display && display !== message.servedModelVia) {
          return display;
        }
      }
    }
    const slash = routedServedModel.lastIndexOf("/");
    return slash >= 0 && slash < routedServedModel.length - 1
      ? routedServedModel.slice(slash + 1)
      : routedServedModel;
  })();
  const footerModelId =
    routedServedModel ??
    (modelInfo
      ? modelInfo.provider
        ? `${modelInfo.provider}/${modelInfo.id}`
        : modelInfo.id
      : message.model?.id);
  const footerModelLabel =
    routedServedLabel ??
    (modelInfo
      ? getModelDisplayName(modelInfo)
      : message.model?.id.slice(message.model.id.lastIndexOf("/") + 1));
  const footerModelBrand = footerModelId
    ? resolveModelBrandIcon({
        modelId: footerModelId,
        displayName: footerModelLabel,
        modelName: modelInfo?.name,
        providerId: modelInfo?.provider,
      })
    : null;
  const footerModelVendor = modelInfo ? getModelVendorLabel(modelInfo) : undefined;
  const showActionRow =
    !isStreaming &&
    message.status !== "error" &&
    (Boolean(message.text) || hasTimestamp || Boolean(footerModelLabel));

  return (
    <div
      className="group/assistant relative space-y-3"
    >
      {displayBlocks.map((blk) => {
        if (blk.kind === "thinking-only") {
          return (
            <ThinkingBlock
              key={blk.id}
              blockId={blk.id}
              thinking={blk.text}
              streaming={blk.streaming}
              startedAt={blk.startedAt}
              endedAt={blk.endedAt}
              cwd={cwd}
            />
          );
        }
        if (blk.kind === "work") {
          return (
            <ToolGroup
              key={blk.id}
              groupId={blk.id}
              tools={blk.tools}
              entries={blk.entries}
              cwd={cwd}
              isActive={isStreaming && blk === lastBlock}
              pendingApprovalToolIds={effectivePendingApprovalToolIds}
            />
          );
        }
        return (
          <div
            key={blk.id}
            className={textSizeClass}
            style={{ color: "var(--fg)" }}
          >
            <MarkdownContent
              content={blk.text}
              streaming={isStreaming && blk.isTrailing}
              cwd={cwd}
              enableShellActions
            />
          </div>
        );
      })}

      {message.toolCalls.map((tool) => {
        const saved = readSavedRequirement(tool);
        return saved && <SecretaryNoteReceipt key={tool.id} saved={saved} />;
      })}

      {inlinePendingApprovals.length > 0 && onDecideApproval && (
        <div className="ui-fade-up">
          <ApprovalCard
            item={inlinePendingApprovals[0]!}
            cwd={cwd}
            queueIndex={1}
            queueTotal={inlinePendingApprovals.length}
            onDecide={onDecideApproval}
          />
        </div>
      )}

      {(message.changedFiles.length > 0 ||
          (isLastAssistant &&
            !isStreaming &&
            Boolean(sessionChangedBatches && sessionChangedBatches.length > 0))) && (
          <ChangedFilesCard
            disclosureId={`files:${message.id}`}
            files={message.changedFiles}
            toolCalls={message.toolCalls}
            sessionBatches={isLastAssistant ? sessionChangedBatches : undefined}
            cwd={cwd}
            streaming={isStreaming}
          />
        )}

      {isStreaming && !hasModelOutput(message) ? (
        <ModelWaitIndicator
          message={message}
          blocked={hasPendingApproval}
          showIndicator={showWaitingIndicator}
        />
      ) : (
        showWaitingIndicator && (
          <div className="flex min-h-7 items-center gap-2 text-[12.5px] text-[var(--fg-subtle)]">
            <StatusDot tone="running" />
            <span className="shimmer-text">{t("stream.working")}</span>
          </div>
        )
      )}

      {message.status === "aborted" && (
        <div className="inline-flex items-center gap-1.5 text-[12px] text-[var(--fg-subtle)]">
          <Square className="size-2.5 fill-current" />
          <span>{stoppedLabel(interruptedBy, t)}</span>
        </div>
      )}

      {message.status === "interrupted" && (
        <InterruptedCard
          messageId={message.id}
          interruptReason={isLastAssistant ? interruptReason : undefined}
          rollbackUserMessageId={interruptedRollbackUserMessageId}
          onContinue={isLastAssistant ? onContinueInterrupted : undefined}
          onRetry={onRetry}
          onRollback={onRollback}
        />
      )}

      {message.status === "error" && (
        <ErrorCard
          messageId={message.id}
          errorText={errorText}
          modelLabel={
            footerModelLabel && footerModelVendor
              ? `${footerModelLabel} · ${footerModelVendor}`
              : footerModelLabel
          }
          hasAvailableModel={hasAvailableModel}
          onRetry={message.compaction ? undefined : onRetry}
          onOpenModels={onOpenModels}
        />
      )}

      {showActionRow && (
        <div className="flex min-h-6 flex-wrap items-center gap-x-1.5 gap-y-1 pt-0.5 text-[11.5px] leading-4 text-[var(--fg-subtle)] opacity-75 transition-opacity duration-[140ms] group-hover/assistant:opacity-100">
          {message.text && (
            <CopyIconAction
              text={message.text}
              label={t("stream.copyMarkdown")}
              copiedLabel={t("code.copied")}
            />
          )}
          {hasTimestamp && (
            <RelativeTurnTime
              timestamp={message.timestamp}
              lang={i18n.language}
            />
          )}
          {showTurnMetrics && message.turnMetrics && (
            <>
              {hasTimestamp && (
                <span
                  aria-hidden="true"
                  className="select-none text-[11px] opacity-40"
                >
                  ·
                </span>
              )}
              <TurnMetricsBar
                message={message}
                modelInfo={modelInfo}
                modelId={footerModelId}
                modelLabel={footerModelLabel}
                modelBrand={footerModelBrand}
              />
            </>
          )}
          {footerModelId && footerModelLabel && (
            <>
              {(hasTimestamp || (showTurnMetrics && Boolean(message.turnMetrics))) && (
                <span
                  aria-hidden="true"
                  className="select-none text-[11px] opacity-40"
                >
                  ·
                </span>
              )}
              <Tooltip
                rich
                touchPopover
                side="top"
                align="start"
                contentClassName="max-w-[calc(100vw-24px)] px-2.5 py-2"
                content={
                  routedServedModel ? (
                    <ServedModelTooltipContent
                      model={footerModelId}
                      {...(message.servedModelVia ? { via: message.servedModelVia } : {})}
                      brand={footerModelBrand}
                      channelModel={modelInfo ? `${modelInfo.provider}/${modelInfo.id}` : undefined}
                    />
                  ) : (
                    <ConnectedModelIdentityCard
                      model={footerModelId}
                      name={footerModelLabel}
                      brand={footerModelBrand}
                    />
                  )
                }
              >
                <span
                  data-testid="assistant-footer-model"
                  className="inline-flex max-w-[220px] cursor-default items-center gap-1 truncate rounded-[4px] px-1 py-0.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
                >
                  <ModelIdentityLabel
                    model={footerModelId}
                    name={footerModelLabel}
                    brand={footerModelBrand}
                    iconSize={12}
                    hideVendor
                    className="min-w-0"
                    nameClassName="truncate font-medium"
                    vendorClassName="max-w-[96px] truncate"
                  />
                </span>
              </Tooltip>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ServedModelTooltipContent({
  model,
  via,
  brand,
  channelModel,
}: {
  readonly model: string;
  readonly via?: string;
  readonly brand?: ProviderBrandIconKey | null;
  /** Configured model (`provider/id`) whose provider is the channel the answer came through. */
  readonly channelModel?: string;
}) {
  const { t } = useTranslation();
  const entries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);
  const channelId = channelModel?.includes("/")
    ? channelModel.slice(0, channelModel.indexOf("/"))
    : undefined;
  const ref = channelId && !model.startsWith(`${channelId}/`) ? `${channelId}/${model}` : model;
  const detail = resolveModelIdentityDetail({ model: ref }, entries, providers) ?? {
    name: model,
    ref: model,
  };
  return (
    <ModelIdentityCard
      detail={{ ...detail, ref: model }}
      brand={brand}
      title={t("stream.servedModelTooltipTitle")}
      {...(via ? { via } : {})}
    />
  );
}

interface FallbackEndpoint {
  /** Supplier/upstream label (provider label, magpie upstream, or ref prefix). */
  readonly channel?: string;
  /** Model or routing-group display name. */
  readonly model: string;
}

function useModelFallbackEndpoint(ref: string): FallbackEndpoint {
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);
  const identity = resolveModelRefIdentity(ref, modelEntries, providers);
  return {
    ...(identity?.vendor ? { channel: identity.vendor } : {}),
    model: identity?.name ?? getShortModelId(ref),
  };
}

function FallbackEndpointChip({
  modelRef,
  endpoint,
  dim,
}: {
  readonly modelRef: string;
  readonly endpoint: FallbackEndpoint;
  readonly dim?: boolean;
}) {
  return (
    <ModelIdentityLabel
      model={modelRef}
      name={endpoint.model}
      vendor={endpoint.channel}
      iconSize={12}
      className={dim ? "text-[var(--fg-subtle)]" : "text-[var(--fg-muted)]"}
      nameClassName={
        dim
          ? "truncate line-through decoration-[var(--border)]"
          : "truncate font-medium"
      }
      vendorClassName={dim ? "opacity-75" : undefined}
    />
  );
}

/** Quiet divider row: the turn continued on a role fallback model; raw cause folds away. */
function ModelFallbackNotice({
  messageId,
  fallback,
}: {
  readonly messageId: string;
  readonly fallback: MessageModelFallback;
}) {
  const { t } = useTranslation();
  const { open: expanded, toggle } = useStreamDisclosureItem(`fallback:${messageId}`);
  const disclosure = useDisclosurePresence(expanded);
  const inGroup = fallback.scope === "group";
  const to = useModelFallbackEndpoint(fallback.to);
  const from = useModelFallbackEndpoint(fallback.from);
  const group = useModelFallbackEndpoint(fallback.group ?? fallback.to);
  const served = useModelFallbackEndpoint(fallback.served ?? fallback.to);
  const raw = fallback.reason.trim();
  const isRevert =
    fallback.direction === "revert" || /\breverted to primary model\b/i.test(raw);
  const human = !isRevert && raw ? humanizeError(raw, t) : undefined;
  const reasonText = isRevert
    ? t("stream.modelFallbackRevertReason")
    : human?.title ?? t("stream.modelFallbackGroupReason");
  const reasonDetailText = isRevert
    ? t("stream.modelFallbackRevertDetail")
    : reasonText;
  const fromLabel = from.channel ? `${from.model} · ${from.channel}` : from.model;
  const toLabel = to.channel ? `${to.model} · ${to.channel}` : to.model;
  const groupLabel = group.channel ? `${group.model} · ${group.channel}` : group.model;
  const servedLabel = served.channel ? `${served.model} · ${served.channel}` : served.model;

  return (
    <div className="py-1">
      <div className="mx-auto flex max-w-[560px] items-center gap-3 text-[12px] text-[var(--fg-subtle)]">
        <div className="h-px flex-1 bg-[var(--border)]" />
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          aria-label={t("stream.modelFallbackAria", {
            from: fromLabel,
            to: toLabel,
            reason: reasonText,
          })}
          className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 text-left text-[12px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
        >
          <FallbackEndpointChip modelRef={fallback.from} endpoint={from} dim />
          <ArrowRight className="size-3 shrink-0" aria-hidden />
          <FallbackEndpointChip modelRef={fallback.to} endpoint={to} />
          {fallback.served && !inGroup && (
            <span className="min-w-0 truncate text-[var(--fg-subtle)]">
              {t("stream.modelFallbackServedInline", { model: served.model })}
            </span>
          )}
          <span className="shrink-0 truncate text-[var(--fg-subtle)]">
            · {inGroup ? t("stream.modelFallbackGroupInline", { group: group.model }) : reasonText}
          </span>
          {fallback.count > 1 && (
            <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] px-1.5 text-[11px] tabular-nums text-[var(--fg-muted)]">
              {t("stream.modelFallbackRepeat", { count: fallback.count })}
            </span>
          )}
          <ChevronRight
            className={`size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)] ${
              expanded ? "rotate-90" : ""
            }`}
          />
        </button>
        <div className="h-px flex-1 bg-[var(--border)]" />
      </div>
      <div
        className="ui-disclosure"
        data-open={expanded ? "true" : "false"}
        inert={!expanded || undefined}
      >
        <div className="ui-disclosure-inner">
          {disclosure.mounted && (
            <div className="mx-auto max-w-[560px] pt-2">
              <div className="rounded-[10px] bg-[color-mix(in_srgb,var(--fg)_4%,transparent)] px-3.5 py-2.5 text-[12px] text-[var(--fg-muted)]">
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  <dt className="text-[var(--fg-subtle)]">
                    {t(isRevert ? "stream.modelFallbackRevertFromLabel" : "stream.modelFallbackFromLabel")}
                  </dt>
                  <dd className="min-w-0 break-all">
                    {fromLabel}
                    <span className="ml-1.5 font-mono text-[11px] text-[var(--fg-subtle)]">{fallback.from}</span>
                  </dd>
                  <dt className="text-[var(--fg-subtle)]">
                    {t(isRevert ? "stream.modelFallbackRevertToLabel" : "stream.modelFallbackToLabel")}
                  </dt>
                  <dd className="min-w-0 break-all">
                    {toLabel}
                    <span className="ml-1.5 font-mono text-[11px] text-[var(--fg-subtle)]">{fallback.to}</span>
                  </dd>
                  {fallback.served && !inGroup && (
                    <>
                      <dt className="text-[var(--fg-subtle)]">{t("stream.modelFallbackServedLabel")}</dt>
                      <dd className="min-w-0 break-all">
                        {servedLabel}
                        <span className="ml-1.5 font-mono text-[11px] text-[var(--fg-subtle)]">{fallback.served}</span>
                      </dd>
                    </>
                  )}
                  {inGroup && (
                    <>
                      <dt className="text-[var(--fg-subtle)]">{t("stream.modelFallbackGroupLabel")}</dt>
                      <dd className="min-w-0 break-all">
                        {groupLabel}
                        <span className="ml-1.5 font-mono text-[11px] text-[var(--fg-subtle)]">{fallback.group}</span>
                      </dd>
                    </>
                  )}
                  <dt className="text-[var(--fg-subtle)]">{t("stream.modelFallbackReasonLabel")}</dt>
                  <dd className="min-w-0">
                    {reasonDetailText}
                    {human?.hint && <span className="text-[var(--fg-subtle)]"> · {human.hint}</span>}
                  </dd>
                  {fallback.count > 1 && (
                    <>
                      <dt className="text-[var(--fg-subtle)]">{t("stream.modelFallbackCountLabel")}</dt>
                      <dd className="min-w-0">
                        {t("stream.modelFallbackCountValue", { count: fallback.count })}
                      </dd>
                    </>
                  )}
                </dl>
                {raw && !isRevert && (
                  <pre className="mt-2 border-t border-[var(--border)] pt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--fg-subtle)]">
                    {raw}
                  </pre>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
