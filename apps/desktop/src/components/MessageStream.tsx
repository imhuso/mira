import { copyText } from "../lib/clipboard.ts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  Clock,
  Copy,
  Link2,
  Play,
  Undo2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  consumePendingTurnScroll,
  onScrollToBottomRequest,
  onScrollToTurnRequest,
} from "../lib/app-navigator.ts";
import {
  type ChangedFileBatchesCache,
  type ChangedFileSourceBatch,
  type DescendantSessionsCache,
  EMPTY_CHANGED_FILE_BATCHES,
  EMPTY_DESCENDANT_SESSIONS,
  selectStabilizedAgentIsolationBatches,
  selectStabilizedChildSessionBatches,
  selectStabilizedDescendantSessions,
} from "../lib/changed-files-summary.ts";
import { cn } from "../lib/cn.ts";
import { requestComposerFocus } from "../lib/composer-focus.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { onRewindPickerRequest } from "../lib/rewind-picker.ts";
import {
  FOLLOW_SETTLE_MS,
  resolveFollowAfterRender,
  resolveFollowOnScroll,
  resolveNearBottom,
  type ScrollMetrics,
} from "../lib/scroll-follow.ts";
import { useIsCoarsePointer, useLayoutMode } from "../lib/layout-mode.ts";
import { foldSystemNotices } from "../lib/system-notice-fold.ts";
import type { ModelRef } from "@mira/runtime-api";
import { parseModelRefString, resolveTurnModelInfo } from "../lib/turn-metrics.ts";
import { userPromptCleanText } from "../lib/user-start-display.ts";
import { OpenInControl } from "./OpenInControl.tsx";
import {
  MarkdownContent,
  MarkdownRuntimeContext,
  type MarkdownRuntimeContextValue,
} from "./MarkdownContent.tsx";
import { inferRepoSlugFromWorkspacePath } from "../lib/content-render-registry.ts";
import {
  getSessionPullRequestLinks,
  getSessionSourceBindings,
} from "../lib/session-links.ts";
import {
  extractTurnAnchors,
  resolveActiveTurnIndex,
  type TurnAnchor,
} from "../lib/turn-navigation.ts";
import { useAgentHubStore } from "../store/agent-hub-store.ts";
import { usePendingDecisions } from "../store/pending-decisions-store.ts";
import { useProjectsStore } from "../store/projects-store.ts";
import {
  type ApprovalItem,
  type ChatMessage,
  isDraftSessionId,
  useSessionStore,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { returnToComposer } from "../store/session/composer-return.ts";
import { showRollbackUndoToast } from "../store/session/rollback-undo-toast.ts";
import { toast } from "../store/toast-store.ts";
import { useSkinStore } from "../store/skin-store.ts";
import { DecisionDock } from "./decision/PendingDecisions.tsx";
import {
  extractUserPromptPreview,
  MessageBody,
  type MessageBodyProps,
} from "./stream/MessageBody.tsx";
import {
  OutcomeBanner,
  shouldShowInlineOutcomeBanner,
} from "./stream/OutcomeBanner.tsx";
import { RetryBanner } from "./stream/RetryBanner.tsx";
import { QuoteSelection } from "./stream/QuoteSelection.tsx";
import { ThreadFind } from "./stream/ThreadFind.tsx";
import { TurnRail } from "./stream/TurnRail.tsx";
import { StreamDisclosureProvider, StreamRowResizeContext } from "./stream/stream-disclosure-context.tsx";
import {
  useSessionDetailed,
  useSessionItemsByPrefix,
  useStreamDetailStore,
} from "../store/stream-detail-store.ts";
import { DISCLOSURE_MS } from "../lib/use-ui-motion.ts";
import { Button } from "./ui/button.tsx";
import { RewindPicker } from "./stream/RewindPicker.tsx";
import { RollbackConfirmDialog } from "./stream/RollbackConfirmDialog.tsx";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "./ui/context-menu.tsx";
import { IconButton } from "./ui/icon-button.tsx";

export { MessageBody, type MessageBodyProps };

const EMPTY_MESSAGES: readonly ChatMessage[] = [];
const EMPTY_APPROVALS: readonly ApprovalItem[] = [];

/** Message right-click menu: copy selected text, Markdown source, or revert to here. */
function MessageMenu({
  message,
  supportsRewind = true,
  onRollback,
  children,
}: {
  readonly message: ChatMessage;
  readonly supportsRewind?: boolean;
  readonly onRollback?: (
    userMessageId: string,
    options?: { readonly defaultRestoreFiles?: boolean },
  ) => unknown;
  readonly children: React.ReactElement;
}) {
  const { t } = useTranslation();
  const text = userPromptCleanText(message);
  const canRollbackUser =
    message.role === "user" &&
    message.source !== "system" &&
    message.source !== "inbox" &&
    Boolean(onRollback);
  const imagePaths = (message.attachments ?? [])
    .filter((a) => a.type === "image" && Boolean(a.path))
    .map((a) => a.path!);
  const firstImagePath = imagePaths[0];
  const hasImageActions = Boolean(firstImagePath);

  if (!text && !hasImageActions && !canRollbackUser) return children;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        {text && (
          <>
            <ContextMenuItem
              onSelect={() =>
                void copyText(window.getSelection()?.toString() || text)
              }
            >
              <Copy strokeWidth={1.5} />
              {t("stream.copy")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void copyText(text)}>
              <Copy strokeWidth={1.5} />
              {t("stream.copyMarkdown")}
            </ContextMenuItem>
          </>
        )}
        {firstImagePath && (
          <>
            {text && <ContextMenuSeparator />}
            <ContextMenuItem
              onSelect={() => void copyText(imagePaths.join("\n"))}
            >
              <Link2 strokeWidth={1.5} />
              {t("attachments.copyPath")}
            </ContextMenuItem>
            <OpenInControl
              targetPath={firstImagePath}
              targetKind="file"
              variant="context-sub"
            />
          </>
        )}
        {canRollbackUser && onRollback && (
          <>
            {(text || hasImageActions) && <ContextMenuSeparator />}
            <ContextMenuItem
              disabled={!supportsRewind}
              onSelect={() => void onRollback(message.id)}
            >
              <Undo2 strokeWidth={1.5} />
              {t("stream.rollbackHere")}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

const MessageRow = memo(function MessageRow(props: MessageBodyProps) {
  return (
    <MessageMenu
      message={props.message}
      supportsRewind={props.supportsRewind}
      onRollback={props.onRollback}
    >
      <div>
        <MessageBody {...props} />
      </div>
    </MessageMenu>
  );
});

const NOTICE_RUN_PREFIX = "notices:";

interface ReadingAnchor {
  readonly row: number;
  /** Position among the row's blocks that exist in both display modes. */
  readonly block: number;
  readonly offset: number;
}

function stableBlocks(row: Element): Element[] {
  return [
    ...row.querySelectorAll("p, li, pre, h1, h2, h3, h4, button[aria-expanded]"),
  ].filter((node) => !node.closest(".ui-disclosure"));
}

/**
 * First visible text block, with its offset from the viewport top. Step headers
 * grow downwards and would push the text away, so they are only a fallback.
 * Stored by index because the virtualizer may remount the row meanwhile.
 */
function findReadingAnchor(scroller: HTMLElement): ReadingAnchor | null {
  const view = scroller.getBoundingClientRect();
  let header: ReadingAnchor | null = null;
  let above: ReadingAnchor | null = null;
  for (const rowEl of scroller.querySelectorAll<HTMLElement>("[data-index]")) {
    const row = Number(rowEl.dataset.index);
    for (const [block, node] of stableBlocks(rowEl).entries()) {
      const rect = node.getBoundingClientRect();
      if (rect.height === 0) continue;
      if (rect.top >= view.bottom) return header ?? above;
      if (rect.bottom <= view.top) {
        above = { row, block, offset: 8 };
        continue;
      }
      const found = { row, block, offset: rect.top - view.top };
      if (node.tagName !== "BUTTON") return found;
      header ??= found;
    }
  }
  return header ?? above;
}

export const MessageStream = memo(function MessageStream() {
  const { t, i18n } = useTranslation();

  // Fine-grained subscription: only re-render when the active session's messages or approvals change.
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const allMessages = useSessionStore((s) =>
    s.activeSessionId ? (s.messagesBySession[s.activeSessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  // Consecutive system continuations collapse into one counted, expandable row.
  // Repeated notices carry no extra content, so detailed mode does not open them.
  const streamKey = activeSessionId ?? "__draft__";
  const noticeRunItems = useSessionItemsByPrefix(streamKey, NOTICE_RUN_PREFIX);
  const expandedNoticeRuns = useMemo<ReadonlySet<string>>(
    () => new Set(Object.keys(noticeRunItems).filter((id) => noticeRunItems[id])),
    [noticeRunItems],
  );
  const prevFoldRef = useRef<{
    raw: readonly ChatMessage[];
    expanded: ReadonlySet<string>;
    folded: ReturnType<typeof foldSystemNotices>;
  } | null>(null);
  const folded = useMemo(() => {
    const prev = prevFoldRef.current;
    if (
      prev &&
      prev.expanded === expandedNoticeRuns &&
      prev.raw.length === allMessages.length &&
      allMessages.length > 0
    ) {
      const lastIdx = allMessages.length - 1;
      const nextTail = allMessages[lastIdx]!;
      const prevTail = prev.raw[lastIdx]!;
      if (
        nextTail.role === "assistant" &&
        prevTail.role === "assistant" &&
        nextTail.id === prevTail.id &&
        prev.folded.messages.length > 0 &&
        prev.folded.messages[prev.folded.messages.length - 1]?.id === prevTail.id
      ) {
        let prefixSame = true;
        for (let i = 0; i < lastIdx; i++) {
          if (prev.raw[i] !== allMessages[i]) {
            prefixSame = false;
            break;
          }
        }
        if (prefixSame) {
          const nextMessages = prev.folded.messages.slice();
          nextMessages[nextMessages.length - 1] = nextTail;
          const fastResult = {
            messages: nextMessages,
            runs: prev.folded.runs,
          };
          prevFoldRef.current = {
            raw: allMessages,
            expanded: expandedNoticeRuns,
            folded: fastResult,
          };
          return fastResult;
        }
      }
    }
    const computed = foldSystemNotices(allMessages, expandedNoticeRuns);
    prevFoldRef.current = {
      raw: allMessages,
      expanded: expandedNoticeRuns,
      folded: computed,
    };
    return computed;
  }, [allMessages, expandedNoticeRuns]);
  const messages = folded.messages;
  const noticeRuns = folded.runs;
  const handleToggleNoticeRun = useCallback((runId: string) => {
    const id = `${NOTICE_RUN_PREFIX}${runId}`;
    const { sessions, setItemOpen } = useStreamDetailStore.getState();
    setItemOpen(streamKey, id, !sessions[streamKey]?.items[id]);
  }, [streamKey]);
  const approvals = useSessionStore((s) =>
    s.activeSessionId
      ? (s.approvalsBySession[s.activeSessionId] ?? EMPTY_APPROVALS)
      : EMPTY_APPROVALS,
  );
  const decisions = usePendingDecisions("task", activeSessionId);

  const sessionCwd = useSessionStore((s) => {
    const target = s.activeSessionId
      ? (s.sessionsById[s.activeSessionId] ??
        s.sessions.find((x) => x.id === s.activeSessionId))
      : undefined;
    return target?.cwd ?? s.cwd;
  });
  const projectPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path,
  );
  const effectiveCwd = sessionCwd && sessionCwd !== "." ? sessionCwd : projectPath;
  const activeSessionProjectCwd = useSessionStore((s) => {
    const target = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    return target?.projectCwd;
  });
  const activeBoundRepoSlug = useSessionStore((s) => {
    const target = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    if (!target) return undefined;
    const boundSrcRepo = getSessionSourceBindings(target).find((b) => b.repo)?.repo;
    if (boundSrcRepo) return boundSrcRepo;
    return getSessionPullRequestLinks(target).find((p) => p.repo)?.repo;
  });
  const markdownRuntimeCtx = useMemo<MarkdownRuntimeContextValue>(() => {
    const repoSlug =
      activeBoundRepoSlug ??
      inferRepoSlugFromWorkspacePath(effectiveCwd ?? activeSessionProjectCwd);
    return {
      ...(activeSessionId ? { activeSessionId } : {}),
      ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
      ...(repoSlug ? { activeRepoSlug: repoSlug } : {}),
    };
  }, [activeBoundRepoSlug, activeSessionId, activeSessionProjectCwd, effectiveCwd]);

  const hasAvailableModel = useSessionStore(
    (s) =>
      s.selectedModel !== null || s.modelEntries.some((m) => m.available) || s.models.length > 0,
  );
  const supportsRewind = useSessionStore((s) => {
    const active = s.activeSessionId
      ? (s.sessionsById[s.activeSessionId] ??
        s.sessions.find((x) => x.id === s.activeSessionId))
      : undefined;
    const caps = active?.runtimeId
      ? (s.runtimes.find((r) => r.id === active.runtimeId)?.capabilities ?? s.capabilities)
      : s.capabilities;
    return caps ? caps.rewind !== "none" : true;
  });
  const activeRetryState = useSessionStore((s) =>
    s.activeSessionId ? s.retryBySession[s.activeSessionId] : undefined,
  );
  const retryMessage = useSessionStore((s) => s.retryMessage);
  const rollbackToMessage = useSessionStore((s) => s.rollbackToMessage);
  const undoRollback = useSessionStore((s) => s.undoRollback);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const fontSize = useSettingsStore((s) => s.fontSize);
  const showTurnMetrics = useSettingsStore((s) => s.showTurnMetrics);
  const detailed = useSessionDetailed(streamKey);
  const autoScroll = useSettingsStore((s) => s.autoScroll);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const pendingApprovals = useMemo(
    () => approvals.filter((x) => x.status === "pending"),
    [approvals],
  );
  const pendingApprovalToolIds = useMemo(() => {
    const ids = new Set<string>();
    for (const a of pendingApprovals) {
      ids.add(a.id);
      const detail = a.detail as Record<string, unknown> | undefined;
      if (detail && typeof detail.toolCallId === "string" && detail.toolCallId) {
        ids.add(detail.toolCallId);
      }
    }
    return ids;
  }, [pendingApprovals]);
  const activePending = pendingApprovals[0];

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  /** Viewport as of the last scroll event or pin; the baseline for scroll direction. */
  const lastMetricsRef = useRef<ScrollMetrics | null>(null);
  const lastUserInputAtRef = useRef(0);
  const streamingRef = useRef(false);
  /** Late row measurements keep the thread pinned until then, even after streaming ends. */
  const settleUntilRef = useRef(0);
  const scrollAnimRafRef = useRef<number | null>(null);
  const programmaticJumpAwayUntilRef = useRef(0);
  const selectedTurnLockRef = useRef<{
    readonly turnIndex: number;
    readonly until: number;
  } | null>(null);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [hasNewContent, setHasNewContent] = useState(false);
  const compactLayout = useLayoutMode() === "compact";
  const coarsePointer = useIsCoarsePointer();
  const keyboardAdaptive = compactLayout || coarsePointer;

  const readMetrics = useCallback(
    (el: HTMLDivElement): ScrollMetrics => ({
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }),
    [],
  );

  const isContentSettling = useCallback(
    () => streamingRef.current || Date.now() < settleUntilRef.current,
    [],
  );

  /**
   * Evaluated synchronously: iOS WKWebView stops firing rAF mid-momentum, so
   * anything deferred to rAF is stale exactly when the reader flicks the thread up.
   */
  const syncFollow = useCallback(
    (el: HTMLDivElement): boolean => {
      const metrics = readMetrics(el);
      const following = resolveFollowOnScroll({
        wasFollowing: followingRef.current,
        previous: lastMetricsRef.current,
        metrics,
        contentSettling: isContentSettling(),
        animating: scrollAnimRafRef.current !== null,
        jumpAwayUntil: programmaticJumpAwayUntilRef.current,
      });
      lastMetricsRef.current = metrics;
      followingRef.current = following;
      return following;
    },
    [isContentSettling, readMetrics],
  );

  const pinToBottom = useCallback(
    (el: HTMLDivElement) => {
      el.scrollTop = el.scrollHeight;
      lastMetricsRef.current = readMetrics(el);
    },
    [readMetrics],
  );

  // The viewport shrinks when the window, the composer or the soft keyboard resizes.
  // Keep the newest line visible for a reader who was already there.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let last = { width: el.clientWidth, height: el.clientHeight };
    const observer = new ResizeObserver(() => {
      const next = { width: el.clientWidth, height: el.clientHeight };
      if (next.width === last.width && next.height === last.height) return;
      const wasAtBottom = resolveNearBottom({
        metrics: { ...readMetrics(el), clientHeight: last.height },
      });
      last = next;
      if (
        followingRef.current &&
        scrollAnimRafRef.current === null &&
        (wasAtBottom || isContentSettling())
      ) {
        settleUntilRef.current = Date.now() + FOLLOW_SETTLE_MS;
        pinToBottom(el);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isContentSettling, pinToBottom, readMetrics]);

  // Keep TurnAnchor[] referentially stable across assistant streaming deltas
  // (which never alter user turns), avoiding 30-60fps TurnRail re-renders.
  const prevTurnsRef = useRef<readonly TurnAnchor[]>([]);
  const prevTurnsMessagesRef = useRef<readonly ChatMessage[]>([]);
  const turns = useMemo(() => {
    const prevMsgs = prevTurnsMessagesRef.current;
    if (
      prevMsgs.length === messages.length &&
      messages.length > 0 &&
      messages[messages.length - 1]?.role === "assistant" &&
      prevMsgs[prevMsgs.length - 1]?.role === "assistant"
    ) {
      let prefixSame = true;
      for (let i = 0; i < messages.length - 1; i++) {
        if (prevMsgs[i] !== messages[i]) {
          prefixSame = false;
          break;
        }
      }
      if (prefixSame) {
        prevTurnsMessagesRef.current = messages;
        return prevTurnsRef.current;
      }
    }
    prevTurnsMessagesRef.current = messages;
    const next = extractTurnAnchors(messages);
    const prev = prevTurnsRef.current;
    if (
      prev.length === next.length &&
      prev.every(
        (t, i) =>
          t.messageId === next[i]!.messageId &&
          t.messageIndex === next[i]!.messageIndex &&
          t.preview === next[i]!.preview,
      )
    ) {
      return prev;
    }
    prevTurnsRef.current = next;
    return next;
  }, [messages]);
  const [activeTurnIndex, setActiveTurnIndex] = useState(0);

  const cancelScrollAnim = useCallback(() => {
    if (scrollAnimRafRef.current !== null) {
      cancelAnimationFrame(scrollAnimRafRef.current);
      scrollAnimRafRef.current = null;
    }
  }, []);

  useEffect(() => cancelScrollAnim, [cancelScrollAnim]);

  // Reset scroll tracking when switching active session
  useEffect(() => {
    cancelScrollAnim();
    followingRef.current = true;
    lastMetricsRef.current = null;
    programmaticJumpAwayUntilRef.current = 0;
    selectedTurnLockRef.current = null;
    setAwayFromBottom(false);
    setHasNewContent(false);
    setActiveTurnIndex(Math.max(0, turns.length - 1));
    // Pin to bottom across two frames so virtualizer finishes measuring initial rows
    const raf1 = requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      requestAnimationFrame(() => {
        const el2 = scrollContainerRef.current;
        if (el2 && followingRef.current) {
          el2.scrollTop = el2.scrollHeight;
        }
      });
    });
    return () => cancelAnimationFrame(raf1);
    // Only reset scroll position when activeSessionId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);

  const textSizeClass =
    fontSize === "compact"
      ? "text-[13px]"
      : fontSize === "comfortable"
        ? "text-[15px]"
        : "text-[14px]";

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 140,
    overscan: 2,
    getItemKey: (index) => messages[index]?.id ?? index,
  });
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (scrollAnimRafRef.current !== null) return false;
    const top = instance.scrollOffset ?? 0;
    // A measured row crossing the viewport top may be growing below the reading
    // position; LazyToolDetail compensates for what loads above it.
    return instance.itemSizeCache.has(item.key) ? item.end <= top : item.start < top;
  };

  const handleRowResize = useCallback(
    (row: HTMLElement) => virtualizer.resizeItem(Number(row.dataset.index), row.offsetHeight),
    [virtualizer],
  );

  /**
   * Frame-rate-independent exponential smooth scroll (`1 - exp(-18 * dt)`).
   * Launches on frame 1 with zero lag, stays C1-continuous across rapid re-clicks
   * or dynamic virtualizer measurements, and yields immediately to user input.
   */
  const animateScrollTo = useCallback(
    (resolveTargetTop: (el: HTMLDivElement) => number) => {
      const el = scrollContainerRef.current;
      if (!el) return;
      cancelScrollAnim();

      const reducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      if (reducedMotion) {
        el.scrollTop = resolveTargetTop(el);
        return;
      }

      const startedAt = performance.now();
      let lastNow = startedAt;
      let currentPos = el.scrollTop;

      const step = (now: number) => {
        const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
        lastNow = now;
        const target = resolveTargetTop(el);
        const diff = target - currentPos;

        if (Math.abs(diff) < 1 || now - startedAt > 650) {
          el.scrollTop = target;
          scrollAnimRafRef.current = null;
          return;
        }

        const alpha = 1 - Math.exp(-18 * dt);
        currentPos += diff * alpha;
        el.scrollTop = currentPos;
        scrollAnimRafRef.current = requestAnimationFrame(step);
      };

      scrollAnimRafRef.current = requestAnimationFrame(step);
    },
    [cancelScrollAnim],
  );

  const syncActiveTurnFromScroll = useCallback(
    (el: HTMLDivElement) => {
      if (turns.length === 0) {
        setActiveTurnIndex(0);
        return;
      }
      const lock = selectedTurnLockRef.current;
      if (lock && Date.now() < lock.until && lock.turnIndex < turns.length) {
        setActiveTurnIndex((prev) => (prev === lock.turnIndex ? prev : lock.turnIndex));
        return;
      }
      const cache = virtualizer.measurementsCache;
      const turnOffsets = turns.map((turn) => {
        const item = cache[turn.messageIndex];
        if (item) return item.start;
        const off = virtualizer.getOffsetForIndex(turn.messageIndex, "start");
        return off ? off[0] : 0;
      });
      const resolved = resolveActiveTurnIndex({
        turnOffsets,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      });
      if (resolved >= 0) {
        setActiveTurnIndex((prev) => (prev === resolved ? prev : resolved));
      }
    },
    [turns, virtualizer],
  );

  const handleUserScrollInterrupt = useCallback(() => {
    cancelScrollAnim();
    lastUserInputAtRef.current = Date.now();
    selectedTurnLockRef.current = null;
    programmaticJumpAwayUntilRef.current = 0;
  }, [cancelScrollAnim]);

  const scrollSyncRafRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (scrollSyncRafRef.current !== null) {
        cancelAnimationFrame(scrollSyncRafRef.current);
      }
    },
    [],
  );

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (syncFollow(el)) {
      setHasNewContent((prev) => (prev ? false : prev));
    }
    if (scrollSyncRafRef.current !== null) return;
    // Deferred part: only React state (pill/turn rail) — safe to coalesce.
    scrollSyncRafRef.current = requestAnimationFrame(() => {
      scrollSyncRafRef.current = null;
      const current = scrollContainerRef.current;
      if (!current) return;
      const following = followingRef.current;
      setAwayFromBottom((prev) => (prev === !following ? prev : !following));
      if (following) {
        setHasNewContent((prev) => (prev ? false : prev));
      }
      syncActiveTurnFromScroll(current);
    });
  }, [syncActiveTurnFromScroll, syncFollow]);

  const jumpToBottom = useCallback(() => {
    selectedTurnLockRef.current = null;
    programmaticJumpAwayUntilRef.current = 0;
    followingRef.current = true;
    setAwayFromBottom(false);
    setHasNewContent(false);
    setActiveTurnIndex(Math.max(0, turns.length - 1));
    animateScrollTo((el) => Math.max(0, el.scrollHeight - el.clientHeight));
  }, [animateScrollTo, turns.length]);

  useEffect(() => {
    return onScrollToBottomRequest((sessionId) => {
      if (sessionId === activeSessionId) jumpToBottom();
    });
  }, [activeSessionId, jumpToBottom]);

  const handleSelectTurn = useCallback(
    (turn: TurnAnchor) => {
      const now = Date.now();
      selectedTurnLockRef.current = {
        turnIndex: turn.turnIndex,
        until: now + 600,
      };
      setActiveTurnIndex(turn.turnIndex);

      if (turn.turnIndex < turns.length - 1) {
        programmaticJumpAwayUntilRef.current = now + 600;
        followingRef.current = false;
        setAwayFromBottom(true);
      } else {
        programmaticJumpAwayUntilRef.current = 0;
      }

      animateScrollTo((el) => {
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        if (turn.turnIndex === 0) return 0;
        const item = virtualizer.measurementsCache[turn.messageIndex];
        const rawOffset = item
          ? item.start
          : (virtualizer.getOffsetForIndex(turn.messageIndex, "start")?.[0] ?? 0);
        return Math.max(0, Math.min(maxScroll, rawOffset));
      });
    },
    [animateScrollTo, turns.length, virtualizer],
  );

  const applyTurnJump = useCallback(
    (targetTurnIndex: number) => {
      if (turns.length === 0) return false;
      const clamped = Math.max(0, Math.min(turns.length - 1, targetTurnIndex));
      const anchor = turns[clamped];
      if (!anchor) return false;
      requestAnimationFrame(() => {
        handleSelectTurn(anchor);
      });
      return true;
    },
    [turns, handleSelectTurn],
  );

  useEffect(() => {
    if (!activeSessionId || turns.length === 0) return;
    const pending = consumePendingTurnScroll(activeSessionId);
    if (pending) {
      applyTurnJump(pending.turnIndex);
    }
  }, [activeSessionId, turns.length, applyTurnJump]);

  useEffect(() => {
    return onScrollToTurnRequest((req) => {
      if (req.sessionId !== activeSessionId) return;
      applyTurnJump(req.turnIndex);
    });
  }, [activeSessionId, applyTurnJump]);

  // Expanding/collapsing everything resizes content above the viewport. Hold the
  // block being read in place (or stay at the bottom) until heights settle.
  const detailedRef = useRef({ sessionId: activeSessionId, detailed });
  useLayoutEffect(() => {
    const prev = detailedRef.current;
    detailedRef.current = { sessionId: activeSessionId, detailed };
    const el = scrollContainerRef.current;
    if (!el || prev.sessionId !== activeSessionId || prev.detailed === detailed) return;
    cancelScrollAnim();
    const following = followingRef.current;
    const anchor = following ? null : findReadingAnchor(el);
    // Step details keep loading after the animation: hold until heights stay
    // unchanged for a moment, with a hard stop.
    const deadline = performance.now() + 2000;
    let until = performance.now() + DISCLOSURE_MS + 140;
    let height = -1;
    const hold = () => {
      if (following) {
        el.scrollTop = el.scrollHeight;
      } else if (anchor) {
        const row = el.querySelector(`[data-index="${anchor.row}"]`);
        const node = row && stableBlocks(row)[anchor.block];
        if (node) {
          el.scrollTop +=
            node.getBoundingClientRect().top -
            el.getBoundingClientRect().top -
            anchor.offset;
        } else {
          el.scrollTop = virtualizer.measurementsCache[anchor.row]?.start ?? el.scrollTop;
        }
      }
      const now = performance.now();
      if (el.scrollHeight !== height) {
        height = el.scrollHeight;
        until = Math.max(until, now + 200);
      }
      scrollAnimRafRef.current =
        now < Math.min(until, deadline) ? requestAnimationFrame(hold) : null;
    };
    hold();
  }, [activeSessionId, detailed, cancelScrollAnim, virtualizer]);

  const totalSize = Math.round(virtualizer.getTotalSize());
  const lastMessage = messages[messages.length - 1];
  const lastTextLen = lastMessage?.text.length ?? 0;
  const lastThinkingLen = lastMessage?.thinking.length ?? 0;
  const lastToolCallsCount = lastMessage?.toolCalls.length ?? 0;
  const lastToolDoneCount =
    lastMessage?.toolCalls.filter((tc) => tc.status !== "running").length ?? 0;
  const lastStatus = lastMessage?.status ?? "";

  const prevContentSigRef = useRef<string>("");
  const prevMsgCountRef = useRef<number>(0);
  const olderPrependSnapRef = useRef<{
    readonly sessionId: string;
    readonly prevScrollHeight: number;
    readonly prevScrollTop: number;
  } | null>(null);
  const historyCursor = useSessionStore((s) =>
    s.activeSessionId ? s.historyCursorBySession[s.activeSessionId] : undefined,
  );
  const loadOlderHistory = useSessionStore((s) => s.loadOlderHistory);
  const handleLoadOlderHistory = useCallback(() => {
    if (!activeSessionId || !historyCursor?.hasMore || historyCursor.loadingOlder) {
      return;
    }
    const el = scrollContainerRef.current;
    if (el) {
      olderPrependSnapRef.current = {
        sessionId: activeSessionId,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
    }
    followingRef.current = false;
    setAwayFromBottom(true);
    void loadOlderHistory(activeSessionId);
  }, [activeSessionId, historyCursor?.hasMore, historyCursor?.loadingOlder, loadOlderHistory]);
  const jumpToFoundRow = useCallback(
    (index: number) => {
      handleUserScrollInterrupt();
      followingRef.current = false;
      setAwayFromBottom(true);
      virtualizer.scrollToIndex(index, { align: "center" });
    },
    [handleUserScrollInterrupt, virtualizer],
  );
  const firstVisibleRow = useCallback(
    () => virtualizer.range?.startIndex ?? 0,
    [virtualizer],
  );
  const contentSig = `${activeSessionId ?? ""}:${messages.length}:${lastMessage?.id ?? ""}:${lastTextLen}:${lastThinkingLen}:${lastToolCallsCount}:${lastToolDoneCount}`;

  // Synchronously lock scrollTop before paint so streaming line wraps never bounce 1 frame.
  // When idle (no new content and not streaming), do NOT re-pin on `totalSize` changes alone,
  // so expanding a collapsible card (e.g. InboxReportCard / Thinking / ToolCall) grows downward
  // instead of pushing the clicked row upward away from the cursor.
  useLayoutEffect(() => {
    const prevSig = prevContentSigRef.current;
    const prevMsgCount = prevMsgCountRef.current;
    const sessionChanged = prevSig === "" || !prevSig.startsWith(`${activeSessionId ?? ""}:`);
    const contentChanged = !sessionChanged && prevSig !== contentSig;
    const hydratedFromEmpty = prevMsgCount === 0 && messages.length > 0;
    prevContentSigRef.current = contentSig;
    prevMsgCountRef.current = messages.length;

    const prependSnap = olderPrependSnapRef.current;
    if (
      prependSnap &&
      prependSnap.sessionId === activeSessionId &&
      messages.length > prevMsgCount
    ) {
      olderPrependSnapRef.current = null;
      const el = scrollContainerRef.current;
      if (el) {
        const delta = el.scrollHeight - prependSnap.prevScrollHeight;
        if (delta > 0) {
          el.scrollTop = prependSnap.prevScrollTop + delta;
        }
      }
      return;
    }

    streamingRef.current = lastStatus === "streaming";
    if (sessionChanged || hydratedFromEmpty || contentChanged) {
      settleUntilRef.current = Date.now() + FOLLOW_SETTLE_MS;
    }

    // A reader's scroll may not have dispatched its event yet; honour it before pinning.
    const viewport = scrollContainerRef.current;
    if (viewport && Date.now() - lastUserInputAtRef.current < FOLLOW_SETTLE_MS) {
      syncFollow(viewport);
    }

    // Judge the state captured *before* this render: a render that grows the
    // thread by more than the threshold must not look like «reader scrolled away».
    if (
      !resolveFollowAfterRender({
        wasFollowing: followingRef.current,
        jumpAwayUntil: programmaticJumpAwayUntilRef.current,
      })
    ) {
      if (contentChanged && messages.length > 0) {
        setHasNewContent(true);
      }
      if (turns.length > 0) {
        setActiveTurnIndex((prev) => Math.min(prev, turns.length - 1));
      }
      return;
    }
    if (turns.length > 0) {
      const latestIdx = turns.length - 1;
      setActiveTurnIndex((prev) => (prev === latestIdx ? prev : latestIdx));
    }
    if (!autoScroll || scrollAnimRafRef.current !== null) {
      return;
    }
    // Pin before paint: a deferred write lets the thread outgrow the viewport first.
    if (viewport && isContentSettling()) pinToBottom(viewport);
  }, [
    activeSessionId,
    autoScroll,
    isContentSettling,
    pinToBottom,
    syncFollow,
    contentSig,
    totalSize,
    messages.length,
    turns.length,
    lastTextLen,
    lastThinkingLen,
    lastToolCallsCount,
    lastToolDoneCount,
    lastStatus,
  ]);

  // Rows are not measured while the window is hidden, so output that arrived meanwhile
  // still has to settle once it is shown again.
  useEffect(() => {
    let hiddenSig = prevContentSigRef.current;
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenSig = prevContentSigRef.current;
        return;
      }
      const el = scrollContainerRef.current;
      if (
        !el ||
        !autoScroll ||
        !followingRef.current ||
        scrollAnimRafRef.current !== null ||
        hiddenSig === prevContentSigRef.current
      ) {
        return;
      }
      settleUntilRef.current = Date.now() + FOLLOW_SETTLE_MS;
      pinToBottom(el);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [autoScroll, pinToBottom]);

  const lastAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") {
        return messages[i]!.id;
      }
    }
    return null;
  }, [messages]);

  // Stabilized descendant session list for session-wide changed-file rollup on the final turn.
  const prevDescendantsRef = useRef<DescendantSessionsCache>({
    sig: "",
    items: EMPTY_DESCENDANT_SESSIONS,
  });
  const descendantSessions = useSessionStore((s) =>
    selectStabilizedDescendantSessions(
      s.activeSessionId,
      s.sessions,
      prevDescendantsRef.current,
      s.childIdsByParent,
      s.sessionsById,
    ),
  );

  const prevChildBatchesRef = useRef<ChangedFileBatchesCache>({
    sig: "",
    batches: EMPTY_CHANGED_FILE_BATCHES,
  });
  const childSessionBatches = useSessionStore((s) =>
    selectStabilizedChildSessionBatches(
      descendantSessions,
      s.messagesBySession,
      prevChildBatchesRef.current,
    ),
  );

  const prevAgentIsoRef = useRef<ChangedFileBatchesCache>({
    sig: "",
    batches: EMPTY_CHANGED_FILE_BATCHES,
  });
  const agentIsolationBatches = useAgentHubStore((s) =>
    selectStabilizedAgentIsolationBatches(activeSessionId, s.agents, prevAgentIsoRef.current),
  );

  const prevSessionBatchesRef = useRef<{
    sig: string;
    sessionId: string | null;
    msgCount: number;
    prevTailId: string | undefined;
    prevTailFiles: readonly string[] | undefined;
    prevTailTools: ChatMessage["toolCalls"] | undefined;
    prevChildBatches: readonly ChangedFileSourceBatch[];
    prevAgentIsoBatches: readonly ChangedFileSourceBatch[];
    batches: readonly ChangedFileSourceBatch[] | undefined;
  }>({
    sig: "",
    sessionId: null,
    msgCount: -1,
    prevTailId: undefined,
    prevTailFiles: undefined,
    prevTailTools: undefined,
    prevChildBatches: EMPTY_CHANGED_FILE_BATCHES,
    prevAgentIsoBatches: EMPTY_CHANGED_FILE_BATCHES,
    batches: undefined,
  });
  const sessionChangedBatches = useMemo(() => {
    if (!activeSessionId) return undefined;
    const prev = prevSessionBatchesRef.current;
    const tail = messages.length > 0 ? messages[messages.length - 1] : undefined;
    // O(1) fast-path during pure streaming text/thinking deltas: neither message count,
    // tail identity, tail changedFiles/toolCalls references, nor child/agent batches changed.
    if (
      prev.sessionId === activeSessionId &&
      prev.msgCount === messages.length &&
      prev.prevChildBatches === childSessionBatches &&
      prev.prevAgentIsoBatches === agentIsolationBatches &&
      tail &&
      tail.id === prev.prevTailId &&
      tail.changedFiles === prev.prevTailFiles &&
      tail.toolCalls === prev.prevTailTools
    ) {
      return prev.batches;
    }
    let mainSig = "";
    let hasMainChanges = false;
    for (const m of messages) {
      if (m.changedFiles.length > 0) {
        hasMainChanges = true;
      }
      if (m.changedFiles.length > 0 || m.toolCalls.length > 0) {
        let doneTools = 0;
        for (const tc of m.toolCalls) {
          if (tc.status === "done") doneTools++;
        }
        mainSig += `${m.id}:${m.changedFiles.join(",")}:${m.toolCalls.length}:${doneTools}|`;
      }
    }
    const fullSig = `${activeSessionId}#${mainSig}#c:${childSessionBatches.length}:${prevChildBatchesRef.current.sig}#a:${agentIsolationBatches.length}:${prevAgentIsoRef.current.sig}`;
    if (fullSig === prev.sig) {
      prev.sessionId = activeSessionId;
      prev.msgCount = messages.length;
      prev.prevTailId = tail?.id;
      prev.prevTailFiles = tail?.changedFiles;
      prev.prevTailTools = tail?.toolCalls;
      prev.prevChildBatches = childSessionBatches;
      prev.prevAgentIsoBatches = agentIsolationBatches;
      return prev.batches;
    }

    const batches: ChangedFileSourceBatch[] = [];
    if (hasMainChanges || childSessionBatches.length > 0 || agentIsolationBatches.length > 0) {
      const mainFiles = messages.flatMap((m) => m.changedFiles);
      const mainTools = messages.flatMap((m) => m.toolCalls);
      if (mainFiles.length > 0 || mainTools.length > 0) {
        batches.push({
          sessionId: activeSessionId,
          changedFiles: mainFiles,
          toolCalls: mainTools,
        });
      }
      batches.push(...childSessionBatches);
      for (const iso of agentIsolationBatches) {
        if (!batches.some((b) => b.sessionId === iso.sessionId)) {
          batches.push(iso);
        }
      }
    }
    const hasAnyChangedFile =
      hasMainChanges ||
      childSessionBatches.some((b) => b.changedFiles.length > 0) ||
      agentIsolationBatches.some((b) => b.changedFiles.length > 0);
    const resolved = hasAnyChangedFile && batches.length > 0 ? batches : undefined;
    prevSessionBatchesRef.current = {
      sig: fullSig,
      sessionId: activeSessionId,
      msgCount: messages.length,
      prevTailId: tail?.id,
      prevTailFiles: tail?.changedFiles,
      prevTailTools: tail?.toolCalls,
      prevChildBatches: childSessionBatches,
      prevAgentIsoBatches: agentIsolationBatches,
      batches: resolved,
    };
    return resolved;
  }, [activeSessionId, messages, childSessionBatches, agentIsolationBatches]);

  const prevRollbackRef = useRef<{
    sig: string;
    msgCount: number;
    effectiveCwd: string | undefined;
    prevTailId: string | undefined;
    prevTailRole: ChatMessage["role"] | undefined;
    prevTailFiles: readonly string[] | undefined;
    meta: Map<string, { readonly turnsFromHere: number; readonly changedFilesFromHere: number }>;
  }>({
    sig: "",
    msgCount: -1,
    effectiveCwd: undefined,
    prevTailId: undefined,
    prevTailRole: undefined,
    prevTailFiles: undefined,
    meta: new Map(),
  });

  const rollbackMetaByMessageId = useMemo(() => {
    const prev = prevRollbackRef.current;
    const tail = messages.length > 0 ? messages[messages.length - 1] : undefined;
    // O(1) fast-path during streaming text/thinking/tool deltas when changedFiles is untouched.
    if (
      prev.msgCount === messages.length &&
      prev.effectiveCwd === effectiveCwd &&
      tail &&
      tail.id === prev.prevTailId &&
      tail.role === prev.prevTailRole &&
      tail.changedFiles === prev.prevTailFiles
    ) {
      return prev.meta;
    }
    // Cheap signature: only user message IDs and changedFiles lengths affect rollback metadata.
    let sig = `${effectiveCwd ?? ""}|${messages.length}`;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === "user") {
        sig += `|u:${m.id}`;
      }
      if (m.changedFiles.length > 0) {
        sig += `|f:${i}:${m.changedFiles.length}:${m.changedFiles[m.changedFiles.length - 1]}`;
      }
    }
    if (sig === prev.sig) {
      prev.msgCount = messages.length;
      prev.effectiveCwd = effectiveCwd;
      prev.prevTailId = tail?.id;
      prev.prevTailRole = tail?.role;
      prev.prevTailFiles = tail?.changedFiles;
      return prev.meta;
    }
    const meta = new Map<
      string,
      { readonly turnsFromHere: number; readonly changedFilesFromHere: number }
    >();
    let userTurnsSeenFromEnd = 0;
    // The runtime may report one file both relative and absolute; count it once.
    const cwdPrefix = effectiveCwd ? `${effectiveCwd.replace(/\/+$/, "")}/` : "";
    const filesSeenFromEnd = new Set<string>();
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      for (const f of m.changedFiles) {
        filesSeenFromEnd.add(cwdPrefix && f.startsWith(cwdPrefix) ? f.slice(cwdPrefix.length) : f);
      }
      if (m.role === "user") {
        userTurnsSeenFromEnd++;
        meta.set(m.id, {
          turnsFromHere: userTurnsSeenFromEnd,
          changedFilesFromHere: filesSeenFromEnd.size,
        });
      }
    }
    prevRollbackRef.current = {
      sig,
      msgCount: messages.length,
      effectiveCwd,
      prevTailId: tail?.id,
      prevTailRole: tail?.role,
      prevTailFiles: tail?.changedFiles,
      meta,
    };
    return meta;
  }, [messages, effectiveCwd]);

  // Memoized O(1) lookup for turn model info so virtualized rows don't linearly scan modelEntries on every frame.
  // For merged subagent messages in the main stream, resolves via owning agent / child session first.
  const resolveModelInfoCached = useMemo(() => {
    const cache = new Map<string, ReturnType<typeof resolveTurnModelInfo>>();
    return (msg: {
      readonly model?: ModelRef;
      readonly servedModel?: string;
      readonly agentId?: string;
      readonly childSessionId?: string;
    }) => {
      // Never fall back to the session's current model: it may have changed since this turn.
      let effectiveRef = msg.model;
      let effectiveServed = msg.servedModel;
      if (!effectiveServed && !effectiveRef && (msg.agentId || msg.childSessionId)) {
        const hubState = useAgentHubStore.getState();
        const owner =
          (msg.agentId ? hubState.agentById[msg.agentId] : undefined) ??
          (msg.childSessionId
            ? hubState.agentByChildSession[msg.childSessionId]
            : undefined);
        const childSess = msg.childSessionId
          ? useSessionStore.getState().sessionsById[msg.childSessionId]
          : undefined;
        if (owner?.servedModel) {
          effectiveServed = owner.servedModel;
        } else if (childSess?.model) {
          effectiveRef = childSess.model;
        } else if (owner?.model) {
          effectiveRef = parseModelRefString(owner.model);
        }
      }
      if (!effectiveServed && !effectiveRef) return undefined;
      const cacheKey = `${effectiveRef?.provider ?? ""}/${effectiveRef?.id ?? ""}|${effectiveServed ?? ""}`;
      if (cache.has(cacheKey)) return cache.get(cacheKey);
      const resolved = resolveTurnModelInfo(modelEntries, effectiveRef, effectiveServed);
      cache.set(cacheKey, resolved);
      return resolved;
    };
  }, [modelEntries]);

  const handleRetry = useCallback(
    (messageId: string) => {
      if (activeSessionId) {
        void retryMessage(activeSessionId, messageId);
      }
    },
    [activeSessionId, retryMessage],
  );

  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const [dismissedRecapBySession, setDismissedRecapBySession] = useState<
    Readonly<Record<string, number>>
  >({});
  const activeRecap = activeSession?.recap;
  const showLeaveRecap = Boolean(
    activeSession &&
      activeRecap &&
      !activeSession.parentSessionId &&
      activeSession.status !== "running" &&
      activeRecap.generatedAt >= (activeSession.lastActiveAt ?? 0) &&
      dismissedRecapBySession[activeSession.id] !== activeRecap.generatedAt,
  );
  const continueActiveSession = useSessionStore((s) => s.continueActiveSession);
  const handleContinueInterrupted = useCallback(() => {
    void continueActiveSession();
  }, [continueActiveSession]);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const activeSessionIdForArchive = activeSession?.id;
  const canArchiveHandled =
    activeSession?.delivery?.archivable === true &&
    activeSession.activity?.state !== "waiting_agents";
  const handleArchiveHandled = useCallback(() => {
    if (activeSessionIdForArchive) void archiveSession(activeSessionIdForArchive);
  }, [archiveSession, activeSessionIdForArchive]);

  // Confirmed revert flow: every revert entry opens a confirmation dialog, then
  // puts the reverted prompt back in the composer and offers an 8s undo toast.
  const [rollbackTarget, setRollbackTarget] = useState<{
    readonly messageId: string;
    readonly defaultRestoreFiles: boolean;
  } | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  useEffect(() => {
    setRollbackTarget(null);
    setRollbackBusy(false);
  }, [activeSessionId]);

  const handleRequestRollback = useCallback(
    (userMessageId: string, options?: { readonly defaultRestoreFiles?: boolean }) => {
      if (!supportsRewind) return;
      setRollbackTarget({
        messageId: userMessageId,
        defaultRestoreFiles: options?.defaultRestoreFiles ?? false,
      });
    },
    [supportsRewind],
  );

  const handleConfirmRollback = useCallback(
    async (options: { readonly restoreFiles: boolean }) => {
      const sid = activeSessionId;
      const target = rollbackTarget;
      if (!sid || !target || rollbackBusy) return;
      setRollbackBusy(true);
      try {
        const res = await rollbackToMessage(sid, target.messageId, options);
        if (!res) {
          const rollbackError =
            useSessionStore.getState().lastActionError ||
            useSessionStore.getState().connectionError;
          toast.error(formatUserError(rollbackError));
          return;
        }
        setRollbackTarget(null);
        const isActive = () => useSessionStore.getState().activeSessionId === sid;
        const restoreComposer = returnToComposer(sid, isActive(), res.takenQueue ?? [], {
          text: res.promptText,
          attachments: res.attachments,
        });
        const undoToken = res.undoToken;
        showRollbackUndoToast({
          message: t("stream.undo.rolledBack", { count: res.droppedTurns }),
          ...(undoToken ? { undo: () => undoRollback(sid, undoToken) } : {}),
          restoreComposer: () => restoreComposer(isActive()),
        });
      } finally {
        setRollbackBusy(false);
      }
    },
    [activeSessionId, rollbackTarget, rollbackBusy, rollbackToMessage, undoRollback, t],
  );

  const handleCancelRollback = useCallback(() => {
    if (rollbackBusy) return;
    setRollbackTarget(null);
  }, [rollbackBusy]);

  const rollbackTargetMessage = useMemo(
    () =>
      rollbackTarget
        ? messages.find((m) => m.id === rollbackTarget.messageId)
        : undefined,
    [rollbackTarget, messages],
  );
  const rollbackTargetMeta = rollbackTarget
    ? rollbackMetaByMessageId.get(rollbackTarget.messageId)
    : undefined;
  const rollbackTargetPreview = useMemo(() => {
    if (!rollbackTargetMessage) return "";
    const clean = extractUserPromptPreview(rollbackTargetMessage.text, {
      display: rollbackTargetMessage.display,
      programmatic: rollbackTargetMessage.programmatic,
    }).trim();
    if (clean) return clean;
    const count = rollbackTargetMessage.attachments?.length ?? 0;
    return count > 0
      ? t("stream.rewindPicker.attachmentsOnly", { count })
      : "";
  }, [rollbackTargetMessage, t]);
  const rollbackTargetCanRestoreFiles =
    rollbackTargetMessage?.checkpoint?.canRestoreFiles ??
    Boolean(effectiveCwd && effectiveCwd !== ".");

  const [rewindPickerOpen, setRewindPickerOpen] = useState(false);
  useEffect(() => {
    setRewindPickerOpen(false);
  }, [activeSessionId]);
  useEffect(
    () =>
      onRewindPickerRequest(() => {
        if (supportsRewind) setRewindPickerOpen(true);
      }),
    [supportsRewind],
  );
  const rewindPoints = useMemo(
    () =>
      rewindPickerOpen
        ? messages.filter(
            (m) => m.role === "user" && m.source !== "system" && m.source !== "inbox",
          )
        : EMPTY_MESSAGES,
    [rewindPickerOpen, messages],
  );
  // Esc Esc → pick a message → scroll it into view and open the rollback confirmation dialog.
  const handlePickRewindPoint = useCallback(
    (userMessageId: string) => {
      setRewindPickerOpen(false);
      const idx = messages.findIndex((m) => m.id === userMessageId);
      if (idx < 0) return;
      virtualizer.scrollToIndex(idx, { align: "center" });
      handleRequestRollback(userMessageId);
    },
    [messages, virtualizer, handleRequestRollback],
  );

  const handleOpenModels = useCallback(() => {
    openSettings("models");
  }, [openSettings]);

  const isLoadingHistory = useSessionStore((s) =>
    Boolean(s.activeSessionId && s.loadingHistoryBySession[s.activeSessionId]),
  );

  const virtualItems = virtualizer.getVirtualItems();
  const setFigureSlot = useSkinStore((s) => s.setFigureSlot);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onWheel={handleUserScrollInterrupt}
          onTouchMove={handleUserScrollInterrupt}
          onPointerDown={handleUserScrollInterrupt}
          className={cn(
            "mira-thread-gutter flex-1 overflow-y-auto [overflow-anchor:none] pb-4 pt-5 [scrollbar-gutter:stable]",
            keyboardAdaptive &&
              "overflow-x-hidden overscroll-y-contain [-webkit-overflow-scrolling:touch]",
            compactLayout &&
              "!pl-[max(12px,var(--safe-left))] !pr-[max(12px,var(--safe-right))]",
          )}
        >
          <div className="mira-thread-col">
            {isLoadingHistory && messages.length === 0 ? (
              <div aria-busy="true" className="ui-fade-up flex flex-col gap-5 py-6 opacity-60">
                <div className="ml-auto h-8 w-52 animate-pulse rounded-[16px] bg-[var(--surface)]" />
                <div className="flex flex-col gap-2.5">
                  <div className="h-3.5 w-3/4 animate-pulse rounded bg-[var(--surface)]" />
                  <div className="h-3.5 w-11/12 animate-pulse rounded bg-[var(--surface)]" />
                  <div className="h-3.5 w-2/3 animate-pulse rounded bg-[var(--surface)]" />
                </div>
              </div>
            ) : (
              <>
                {historyCursor?.hasMore && (
                  <div className="mb-3 flex h-8 items-center justify-center">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={Boolean(historyCursor.loadingOlder)}
                      onClick={handleLoadOlderHistory}
                      className="h-7 px-3 text-[12px] text-[var(--fg-muted)]"
                    >
                      {historyCursor.loadingOlder
                        ? t("stream.loadingOlderHistory")
                        : t("stream.loadOlderHistory")}
                    </Button>
                  </div>
                )}
                <MarkdownRuntimeContext.Provider value={markdownRuntimeCtx}>
                <StreamRowResizeContext.Provider value={handleRowResize}>
                <StreamDisclosureProvider sessionKey={streamKey}>
                  <div className="relative w-full" style={{ height: `${totalSize}px` }}>
                {virtualItems.map((virtualRow) => {
                  const msg = messages[virtualRow.index];
                  if (!msg) {
                    return null;
                  }
                  const isLastAsst = msg.id === lastAssistantId;
                  let interruptedRollbackUserMessageId: string | undefined;
                  if (msg.status === "interrupted") {
                    for (let j = virtualRow.index - 1; j >= 0; j--) {
                      const prev = messages[j];
                      if (prev?.role === "user") {
                        if (prev.checkpoint?.canRestoreFiles) {
                          interruptedRollbackUserMessageId = prev.id;
                        }
                        break;
                      }
                    }
                  }
                  // The secretary conversation spans days; mark where a new one starts.
                  const previousMsg = messages[virtualRow.index - 1];
                  const startsNewDay =
                    activeSession?.metadata?.role === "secretary" &&
                    previousMsg !== undefined &&
                    new Date(previousMsg.timestamp).toDateString() !==
                      new Date(msg.timestamp).toDateString();
                  const nextMsg = messages[virtualRow.index + 1];
                  const isUserToAssistant = msg.role === "user" && nextMsg?.role === "assistant";
                  const yOffset = Math.round(virtualRow.start);
                  return (
                    <div
                      key={virtualRow.key}
                      data-index={virtualRow.index}
                      data-message-id={msg.id}
                      ref={virtualizer.measureElement}
                      className={isUserToAssistant ? "pb-3" : "pb-8"}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${yOffset}px)`,
                        contain: "layout style",
                      }}
                    >
                      {startsNewDay && (
                        <div
                          role="separator"
                          className="flex items-center gap-3 pb-6 text-[11px] text-[var(--fg-subtle)] before:h-px before:flex-1 before:bg-[var(--border)] after:h-px after:flex-1 after:bg-[var(--border)]"
                        >
                          {new Intl.DateTimeFormat(i18n.language, {
                            month: "long",
                            day: "numeric",
                            weekday: "short",
                          }).format(msg.timestamp)}
                        </div>
                      )}
                      <MessageRow
                        message={msg}
                        textSizeClass={textSizeClass}
                        cwd={effectiveCwd}
                        hasPendingApproval={isLastAsst && Boolean(activePending)}
                        pendingApprovalToolIds={
                          isLastAsst && pendingApprovalToolIds.size > 0
                            ? pendingApprovalToolIds
                            : undefined
                        }
                        isLastAssistant={isLastAsst}
                        sessionChangedBatches={
                          isLastAsst ? sessionChangedBatches : undefined
                        }
                        hasAvailableModel={hasAvailableModel}
                        supportsRewind={supportsRewind}
                        showTurnMetrics={showTurnMetrics}
                        modelInfo={resolveModelInfoCached(msg)}
                        interruptReason={activeSession?.interruptReason}
                        interruptedBy={isLastAsst ? activeSession?.interruptedBy : undefined}
                        interruptedRollbackUserMessageId={interruptedRollbackUserMessageId}
                        onContinueInterrupted={handleContinueInterrupted}
                        onRetry={handleRetry}
                        onRollback={handleRequestRollback}
                        onOpenModels={handleOpenModels}
                        noticeRun={noticeRuns.get(msg.id)}
                        onToggleNoticeRun={handleToggleNoticeRun}
                        noticeRunExpanded={expandedNoticeRuns.has(msg.id)}
                      />
                    </div>
                  );
                })}
                  </div>
                </StreamDisclosureProvider>
                </StreamRowResizeContext.Provider>
                </MarkdownRuntimeContext.Provider>
              </>
            )}

            <RetryBanner state={activeRetryState} />

            {activeSession?.activity?.state === "stalled" && (
              <div
                role="status"
                className="ui-fade-up mb-4 flex items-center justify-between gap-3 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5 shadow-[var(--shadow-card)]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <AlertTriangle
                    className="size-3.5 shrink-0 text-[var(--warning)]"
                    strokeWidth={1.65}
                  />
                  <div className="min-w-0 text-[12.5px]">
                    <span className="font-medium text-[var(--fg)]">{t("stream.stalledTitle")}</span>
                    <span className="ml-1.5 text-[var(--fg-muted)]">
                      {activeSession.activity.detail || t("stream.stalledDetail")}
                    </span>
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleContinueInterrupted}
                  className="shrink-0"
                >
                  <Play className="size-3.5" strokeWidth={1.5} />
                  {t("stream.interruptedContinue")}
                </Button>
              </div>
            )}

            {showLeaveRecap && activeSession && activeRecap && (
              <div
                role="status"
                className="ui-fade-up mb-4 flex items-start justify-between gap-3 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5 shadow-[var(--shadow-card)]"
              >
                <div className="flex min-w-0 items-start gap-2">
                  <Clock
                    className="mt-1 size-3.5 shrink-0 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                  <div className="min-w-0">
                    <p className="text-[12.5px] font-medium leading-[18px] text-[var(--fg)]">
                      {t("recap.title")}
                    </p>
                    <MarkdownContent
                      content={activeRecap.text}
                      className="mira-prose-muted mt-0.5 text-[12.5px] leading-[19px] text-[var(--fg-muted)]"
                    />
                  </div>
                </div>
                <IconButton
                  size="sm"
                  label={t("recap.dismiss")}
                  onClick={() =>
                    setDismissedRecapBySession((prev) => ({
                      ...prev,
                      [activeSession.id]: activeRecap.generatedAt,
                    }))
                  }
                >
                  <X className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            )}

            {activeSession?.outcome &&
              shouldShowInlineOutcomeBanner(
                activeSession.outcome,
                activeSession.status,
                messages,
                isLoadingHistory,
              ) && (
                <div className="mb-4">
                  <OutcomeBanner
                    outcome={activeSession.outcome}
                    onContinue={handleContinueInterrupted}
                    onReply={requestComposerFocus}
                    onArchive={
                      canArchiveHandled
                        ? handleArchiveHandled
                        : undefined
                    }
                  />
                </div>
              )}
          </div>
        </div>

        <TurnRail turns={turns} activeTurnIndex={activeTurnIndex} onSelectTurn={handleSelectTurn} />
        <QuoteSelection
          scrollRef={scrollContainerRef}
          sessionId={
            activeSessionId && !isDraftSessionId(activeSessionId) ? activeSessionId : null
          }
        />
        {activeSessionId && (
          <ThreadFind
            key={activeSessionId}
            sessionKey={streamKey}
            messages={messages}
            scrollerRef={scrollContainerRef}
            firstVisibleIndex={firstVisibleRow}
            onJump={jumpToFoundRow}
            hasOlder={historyCursor?.hasMore ?? false}
            loadingOlder={historyCursor?.loadingOlder ?? false}
            earliestSeq={historyCursor?.earliestSeq}
            onLoadOlder={handleLoadOlderHistory}
          />
        )}

        {/* Floating "↓ New content" pill when user scrolls up */}
        {awayFromBottom && !activePending && (
          <div className="ui-fade-up pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
            <button
              type="button"
              onClick={jumpToBottom}
              className="touch-target pointer-events-auto inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--surface-raised)] px-3.5 text-[12.5px] font-medium text-[var(--fg)] shadow-[var(--shadow-composer)] transition-[background-color,border-color,transform] duration-[120ms] ease-[var(--ease)] hover:bg-[var(--surface)] active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
            >
              <ArrowDown className="size-3.5 text-[var(--fg-muted)]" strokeWidth={1.75} />
              <span>{hasNewContent ? t("stream.newContent") : t("stream.scrollToBottom")}</span>
            </button>
          </div>
        )}
        {/* 8px down: the top padding of everything that can be docked below. */}
        <div className="mira-thread-gutter pointer-events-none absolute inset-x-0 -bottom-2 z-[5]">
          <div ref={setFigureSlot} className="mira-thread-col relative" />
        </div>
      </div>

      <DecisionDock key={activeSessionId} decisions={decisions} />

      {/* Docked Ask-style Outcome Card when a session needs user action without a pending decision */}
      {decisions.length === 0 &&
        activeSession?.outcome &&
        activeSession.status !== "running" &&
        (activeSession.outcome.state === "needs_user" ||
          activeSession.outcome.state === "blocked") && (
          <div className="mira-thread-gutter ui-fade-up shrink-0 pb-2 pt-2">
            <div className="mira-thread-col">
              <OutcomeBanner
                variant="docked"
                outcome={activeSession.outcome}
                onContinue={handleContinueInterrupted}
                onReply={requestComposerFocus}
                onArchive={
                  canArchiveHandled
                    ? handleArchiveHandled
                    : undefined
                }
              />
            </div>
          </div>
        )}

      <RewindPicker
        open={rewindPickerOpen}
        messages={rewindPoints}
        meta={rollbackMetaByMessageId}
        onPick={handlePickRewindPoint}
        onClose={() => setRewindPickerOpen(false)}
      />

      <RollbackConfirmDialog
        open={Boolean(rollbackTarget && rollbackTargetMessage)}
        messagePreview={rollbackTargetPreview}
        turnsFromHere={rollbackTargetMeta?.turnsFromHere ?? 1}
        changedFilesFromHere={rollbackTargetMeta?.changedFilesFromHere ?? 0}
        canRestoreFiles={rollbackTargetCanRestoreFiles}
        defaultRestoreFiles={rollbackTarget?.defaultRestoreFiles ?? false}
        busy={rollbackBusy}
        onConfirm={(opts) => void handleConfirmRollback(opts)}
        onCancel={handleCancelRollback}
      />
    </div>
  );
});
