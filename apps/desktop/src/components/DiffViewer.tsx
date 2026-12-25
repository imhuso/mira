import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ChevronDown,
  ChevronLeft,
  MessageSquarePlus,
  Plus,
  Send,
  Trash2,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import {
  getCachedHighlight,
  highlightCodeLines,
  type HighlightTokenSpan,
  type HighlightedLines,
} from "../lib/code-highlighter.ts";
import {
  hasLezerLanguageSupport,
  highlightLinesSyncWithLezer,
  type LezerHighlightedLines,
  type LezerTokenSpan,
} from "../lib/codemirror-setup.ts";
import {
  fetchWorkspaceFile,
  getCachedWorkspaceFile,
  inferGrammarFromFilePath,
  type GitDiffFileEntry,
  type ParsedDiffContentLine,
  type ParsedDiffHunk,
  type ParsedFileDiff,
} from "../lib/diff-parser.ts";
import { useDelayedLoading, useDisclosurePresence } from "../lib/use-ui-motion.ts";
import { Button } from "./ui/button.tsx";
import { FileTypeIcon } from "./ui/file-type-icon.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { CodeSkeleton } from "./ui/skeleton.tsx";

export interface LineReviewComment {
  readonly id: string;
  readonly filePath: string;
  readonly lineNumber: number;
  readonly lineKind: "add" | "del" | "context";
  readonly lineContent: string;
  readonly comment: string;
}

export interface DiffViewerProps {
  readonly filePath: string;
  readonly diff: ParsedFileDiff | undefined;
  readonly cwd?: string;
  readonly loading?: boolean;
  readonly inline?: boolean;
  readonly onBack?: () => void;
}

export function splitFileDisplay(filePath: string): {
  baseName: string;
  dirName: string;
} {
  const parts = filePath.split("/").filter(Boolean);
  const baseName = parts[parts.length - 1] ?? filePath;
  const rawDir = parts.slice(0, -1).join("/");
  const dirName =
    filePath.startsWith("/") && rawDir
      ? `/${rawDir}`
      : filePath.startsWith("/") && parts.length === 1
        ? "/"
        : rawDir;
  return { baseName, dirName };
}

function buildFallbackHunks(diff: ParsedFileDiff): readonly ParsedDiffHunk[] {
  if (diff.hunks && diff.hunks.length > 0) {
    return diff.hunks;
  }
  const contentLines = diff.lines.filter(
    (l): l is ParsedDiffContentLine => l.kind !== "hunk",
  );
  if (contentLines.length === 0) {
    return [];
  }
  const firstOld = contentLines.find((l) => l.oldLine !== undefined)?.oldLine ?? 1;
  const firstNew = contentLines.find((l) => l.newLine !== undefined)?.newLine ?? 1;
  return [
    {
      oldStart: firstOld,
      oldCount: contentLines.filter((l) => l.kind !== "add").length,
      newStart: firstNew,
      newCount: contentLines.filter((l) => l.kind !== "del").length,
      header: "",
      lines: contentLines,
    },
  ];
}

function DiffLineContent({
  lezerTokens,
  shikiTokens,
  fallback,
}: {
  readonly lezerTokens?: readonly LezerTokenSpan[] | undefined;
  readonly shikiTokens?: readonly HighlightTokenSpan[] | undefined;
  readonly fallback: string;
}) {
  if (lezerTokens && lezerTokens.length > 0) {
    return (
      <>
        {lezerTokens.map((tok, idx) =>
          tok.cls ? (
            <span key={idx} className={tok.cls}>
              {tok.text}
            </span>
          ) : (
            tok.text
          ),
        )}
      </>
    );
  }
  if (!shikiTokens || shikiTokens.length === 0) {
    return <span className="text-[var(--fg)]">{fallback || " "}</span>;
  }
  return (
    <>
      {shikiTokens.map((tok, idx) => (
        <span
          key={idx}
          className="shiki-token"
          style={
            {
              ...(tok.darkColor ? { "--shiki-dark": tok.darkColor } : {}),
              ...(tok.lightColor ? { "--shiki-light": tok.lightColor } : {}),
              ...(tok.italic ? { fontStyle: "italic" } : {}),
            } as CSSProperties
          }
        >
          {tok.content}
        </span>
      ))}
    </>
  );
}

interface GapRevealState {
  readonly top: number;
  readonly bottom: number;
}

interface ContextGapSpec {
  readonly key: string;
  readonly startNew: number;
  readonly endNew: number;
  readonly oldOffset: number;
  readonly hasAbove: boolean;
  readonly hasBelow: boolean;
}

export const INITIAL_VISIBLE_DIFF_LINES = 200;
const DIFF_LINE_CHUNK = 300;
const EMPTY_LINE_COMMENTS: readonly LineReviewComment[] = [];

function DiffLineDraftEditor({
  baseName,
  displayLineNo,
  onCancelDraft,
  onSubmitAdd,
  onSubmitImmediate,
}: {
  readonly baseName: string;
  readonly displayLineNo: number | string;
  readonly onCancelDraft?: () => void;
  readonly onSubmitAdd?: (text: string) => void;
  readonly onSubmitImmediate?: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [draftText, setDraftText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  const submitAdd = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !onSubmitAdd) return;
    onSubmitAdd(trimmed);
    setDraftText("");
  };

  const submitImmediate = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !onSubmitImmediate) return;
    onSubmitImmediate(trimmed);
    setDraftText("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      onCancelDraft?.();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submitAdd();
    }
  };

  return (
    <div className="ui-fade-in sticky left-0 border-y border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-3.5 py-2.5 font-sans">
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--fg-subtle)]">
        <span className="font-mono tabular-nums">
          {baseName}:{displayLineNo}
        </span>
        <span>{formatKeybindingDisplay("Mod+Enter")}</span>
      </div>
      <textarea
        ref={textareaRef}
        rows={2}
        value={draftText}
        onChange={(e) => setDraftText(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t("inspector.commentPlaceholder")}
        className="ui-input h-auto min-h-[54px] w-full resize-none px-2.5 py-1.5 text-[12.5px] leading-[18px]"
      />
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <Button variant="ghost" size="sm" onClick={onCancelDraft}>
          {t("common.cancel")}
        </Button>
        {onSubmitImmediate && (
          <Button
            variant="secondary"
            size="sm"
            disabled={!draftText.trim()}
            onClick={submitImmediate}
          >
            <Send className="size-3" strokeWidth={1.5} />
            {t("inspector.sendLineToChat")}
          </Button>
        )}
        <Button
          variant="brand"
          size="sm"
          disabled={!draftText.trim()}
          onClick={submitAdd}
        >
          {t("inspector.addReviewComment")}
        </Button>
      </div>
    </div>
  );
}

const ADD_ROW_BG_STYLE: CSSProperties = {
  background: "color-mix(in srgb, var(--success) 9.5%, transparent)",
};
const DEL_ROW_BG_STYLE: CSSProperties = {
  background: "color-mix(in srgb, var(--danger) 8.5%, transparent)",
};

const DiffCodeRow = memo(function DiffCodeRow({
  filePath,
  baseName,
  line,
  lineKey,
  lineNumber,
  lezerTokens,
  shikiTokens,
  comments,
  isDraftOpen,
  canComment,
  deleteLabel,
  onToggleDraft,
  onCancelDraft,
  onAddComment,
  onSendImmediateComment,
  onDeleteComment,
}: {
  readonly filePath: string;
  readonly baseName: string;
  readonly line: ParsedDiffContentLine;
  readonly lineKey: string;
  readonly lineNumber: number;
  readonly lezerTokens?: readonly LezerTokenSpan[] | undefined;
  readonly shikiTokens?: readonly HighlightTokenSpan[] | undefined;
  readonly comments: readonly LineReviewComment[];
  readonly isDraftOpen: boolean;
  readonly canComment: boolean;
  readonly deleteLabel: string;
  readonly onToggleDraft?: (lineKey: string) => void;
  readonly onCancelDraft?: () => void;
  readonly onAddComment?: (item: Omit<LineReviewComment, "id">) => void;
  readonly onSendImmediateComment?: (
    item: Omit<LineReviewComment, "id">,
  ) => void;
  readonly onDeleteComment?: (commentId: string) => void;
}) {
  const isAdd = line.kind === "add";
  const isDel = line.kind === "del";
  const displayLineNo = isDel
    ? (line.oldLine ?? "")
    : (line.newLine ?? line.oldLine ?? "");

  const rowBgStyle = isAdd
    ? ADD_ROW_BG_STYLE
    : isDel
      ? DEL_ROW_BG_STYLE
      : undefined;

  return (
    <>
      <div
        style={rowBgStyle}
        className={cn(
          "group/line relative flex items-stretch font-mono text-[12px] leading-[19px]",
          !isAdd && !isDel && "hover:bg-[var(--hover)]/45",
        )}
      >
        <div className="relative flex w-11 shrink-0 items-start justify-end pr-2.5 pt-px text-[11px] text-[var(--fg-subtle)] tabular-nums select-none">
          <span>{displayLineNo}</span>
          {canComment && onToggleDraft && displayLineNo !== "" && (
            <button
              type="button"
              onClick={() => onToggleDraft(lineKey)}
              aria-label={`${baseName}:${displayLineNo}`}
              className={cn(
                "absolute top-[1.5px] -right-[8px] z-10 flex size-4 cursor-pointer items-center justify-center rounded-full bg-[var(--brand)] text-[var(--brand-fg)] shadow-[var(--shadow-control)] transition-opacity duration-[100ms]",
                isDraftOpen
                  ? "opacity-100"
                  : "touch-reveal opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100",
              )}
            >
              <Plus className="size-3" strokeWidth={2.25} />
            </button>
          )}
        </div>

        <div
          aria-hidden="true"
          className={cn(
            "w-[2px] shrink-0",
            isAdd
              ? "bg-[var(--success)]/75"
              : isDel
                ? "bg-[var(--danger)]/75"
                : "bg-transparent",
          )}
        />

        <div className="min-w-0 flex-1 py-px pr-4 pl-3 whitespace-pre">
          <DiffLineContent
            lezerTokens={lezerTokens}
            shikiTokens={shikiTokens}
            fallback={line.content}
          />
        </div>
      </div>

      {comments.length > 0 && (
        <div className="sticky left-0 divide-y divide-[var(--border)] border-y border-[var(--border)] bg-[var(--bg-sidebar)] px-3.5 py-1.5 font-sans">
          {comments.map((c) => (
            <div
              key={c.id}
              className="flex items-start justify-between gap-2 py-1.5 text-[12.5px]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
                  <MessageSquarePlus
                    className="size-3 text-[var(--brand)]"
                    strokeWidth={1.75}
                  />
                  <span className="font-mono tabular-nums">
                    {filePath}:{c.lineNumber}
                  </span>
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-[var(--fg)]">
                  {c.comment}
                </p>
              </div>
              {onDeleteComment && (
                <IconButton
                  small
                  label={deleteLabel}
                  onClick={() => onDeleteComment(c.id)}
                  className="shrink-0 text-[var(--fg-subtle)] hover:text-[var(--danger)]"
                >
                  <Trash2 className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              )}
            </div>
          ))}
        </div>
      )}

      {isDraftOpen && (
        <DiffLineDraftEditor
          baseName={baseName}
          displayLineNo={displayLineNo}
          onCancelDraft={onCancelDraft}
          onSubmitAdd={
            onAddComment
              ? (commentText) => {
                  onAddComment({
                    filePath,
                    lineNumber,
                    lineKind: line.kind,
                    lineContent: line.content,
                    comment: commentText,
                  });
                  onCancelDraft?.();
                }
              : undefined
          }
          onSubmitImmediate={
            onSendImmediateComment
              ? (commentText) => {
                  onSendImmediateComment({
                    filePath,
                    lineNumber,
                    lineKind: line.kind,
                    lineContent: line.content,
                    comment: commentText,
                  });
                  onCancelDraft?.();
                }
              : undefined
          }
        />
      )}
    </>
  );
});

export interface ReviewFileCardProps {
  readonly file: GitDiffFileEntry;
  readonly diff: ParsedFileDiff | undefined;
  readonly cwd?: string;
  readonly expanded?: boolean;
  readonly highlighted?: boolean;
  readonly comments?: readonly LineReviewComment[];
  readonly onToggleExpand?: (path: string) => void;
  readonly onAddComment?: (item: Omit<LineReviewComment, "id">) => void;
  readonly onSendImmediateComment?: (item: Omit<LineReviewComment, "id">) => void;
  readonly onDeleteComment?: (commentId: string) => void;
}

export const ReviewFileCard = memo(function ReviewFileCard({
  file,
  diff,
  cwd,
  expanded = true,
  highlighted = false,
  comments = EMPTY_LINE_COMMENTS,
  onToggleExpand,
  onAddComment,
  onSendImmediateComment,
  onDeleteComment,
}: ReviewFileCardProps) {
  const { t } = useTranslation();
  const deleteLabel = t("common.delete");
  const diffScrollRef = useRef<HTMLDivElement>(null);
  const { baseName, dirName } = splitFileDisplay(file.path);
  const grammar = useMemo(() => inferGrammarFromFilePath(file.path), [file.path]);
  const hasLezer = useMemo(
    () => hasLezerLanguageSupport(file.path),
    [file.path],
  );
  const hunks = useMemo(() => (diff ? buildFallbackHunks(diff) : []), [diff]);

  const cardRootRef = useRef<HTMLDivElement>(null);
  const [isNearViewport, setIsNearViewport] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [visibleLineLimit, setVisibleLineLimit] = useState(
    INITIAL_VISIBLE_DIFF_LINES,
  );

  // Lazy-observe when this expanded card approaches the viewport before firing workspace.readFile RPC.
  useEffect(() => {
    if (!expanded || isNearViewport) return;
    const node = cardRootRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setIsNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setIsNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded, isNearViewport]);

  const { visibleHunks, totalHunkLines, hiddenTailLines } = useMemo(() => {
    let total = 0;
    for (const h of hunks) {
      total += h.lines.length;
    }
    if (total <= visibleLineLimit) {
      return { visibleHunks: hunks, totalHunkLines: total, hiddenTailLines: 0 };
    }
    const sliced: ParsedDiffHunk[] = [];
    let remaining = visibleLineLimit;
    for (const h of hunks) {
      if (remaining <= 0) break;
      if (h.lines.length <= remaining) {
        sliced.push(h);
        remaining -= h.lines.length;
      } else {
        sliced.push({ ...h, lines: h.lines.slice(0, remaining) });
        remaining = 0;
      }
    }
    return {
      visibleHunks: sliced,
      totalHunkLines: total,
      hiddenTailLines: total - visibleLineLimit,
    };
  }, [hunks, visibleLineLimit]);

  const joinedHunksCode = useMemo(
    () =>
      visibleHunks.length > 0
        ? visibleHunks.flatMap((h) => h.lines.map((l) => l.content)).join("\n")
        : "",
    [visibleHunks],
  );

  // Primary: synchronous ~0.5ms Lezer LR tokenization (zero async state flip, capped at 120KB).
  const lezerHunkTokens: LezerHighlightedLines | null = useMemo(
    () =>
      expanded && joinedHunksCode
        ? highlightLinesSyncWithLezer(joinedHunksCode, file.path)
        : null,
    [expanded, joinedHunksCode, file.path],
  );

  const [rawFileContent, setRawFileContent] = useState<string | null>(() => {
    if (!cwd || cwd === "." || file.status === "deleted") return null;
    const hit = getCachedWorkspaceFile(cwd, file.path);
    return hit?.exists && !hit.binary ? hit.content : null;
  });
  const [shikiHunkTokens, setShikiHunkTokens] =
    useState<HighlightedLines | null>(() => {
      if (hasLezer || lezerHunkTokens || !grammar || !joinedHunksCode) {
        return null;
      }
      return getCachedHighlight(joinedHunksCode, grammar);
    });
  const [shikiFullTokens, setShikiFullTokens] =
    useState<HighlightedLines | null>(null);
  const [gapReveals, setGapReveals] = useState<Record<string, GapRevealState>>(
    {},
  );
  const [activeDraftKey, setActiveDraftKey] = useState<string | null>(null);

  const handleToggleDraft = useCallback((lineKey: string) => {
    setActiveDraftKey((cur) => (cur === lineKey ? null : lineKey));
  }, []);
  const handleCancelDraft = useCallback(() => {
    setActiveDraftKey(null);
  }, []);

  const hasRevealedGap = Object.keys(gapReveals).length > 0;

  const fileLines = useMemo(() => {
    if (rawFileContent === null) return null;
    const split = rawFileContent.split(/\r?\n/);
    if (split.length > 0 && split[split.length - 1] === "") {
      split.pop();
    }
    return split;
  }, [rawFileContent]);

  // Only tokenize the full file when the user actually expands a `+N more lines` gap!
  const lezerFullTokens: LezerHighlightedLines | null = useMemo(
    () =>
      hasRevealedGap && rawFileContent
        ? highlightLinesSyncWithLezer(rawFileContent, file.path)
        : null,
    [hasRevealedGap, rawFileContent, file.path],
  );

  // Fallback to async Shiki ONLY for languages not covered by Lezer (e.g. Bash/TOML/Swift).
  useEffect(() => {
    if (!expanded || hasLezer || lezerHunkTokens || !grammar || !joinedHunksCode) {
      setShikiHunkTokens(null);
      return;
    }
    const sync = getCachedHighlight(joinedHunksCode, grammar);
    if (sync) {
      setShikiHunkTokens(sync);
      return;
    }
    let cancelled = false;
    void highlightCodeLines(joinedHunksCode, grammar).then((res) => {
      if (!cancelled && res) {
        setShikiHunkTokens(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [expanded, hasLezer, lezerHunkTokens, grammar, joinedHunksCode]);

  // Lightweight raw file read for `+N more lines` gap counts, gated by viewport proximity.
  useEffect(() => {
    if (!expanded || !isNearViewport || !cwd || cwd === "." || file.status === "deleted") {
      if (!expanded || !cwd || cwd === "." || file.status === "deleted") {
        setRawFileContent(null);
      }
      return;
    }
    const syncHit = getCachedWorkspaceFile(cwd, file.path);
    if (syncHit?.exists && !syncHit.binary) {
      setRawFileContent(syncHit.content);
      return;
    }
    let cancelled = false;
    void fetchWorkspaceFile(cwd, file.path).then((res) => {
      if (cancelled || !res.exists || res.binary) {
        return;
      }
      setRawFileContent(res.content);
    });
    return () => {
      cancelled = true;
    };
  }, [cwd, expanded, isNearViewport, file.path, file.status]);

  // Lazy Shiki full-file fallback only if user expanded a gap on a non-Lezer language.
  useEffect(() => {
    if (
      !hasRevealedGap ||
      hasLezer ||
      lezerFullTokens ||
      !grammar ||
      !rawFileContent
    ) {
      setShikiFullTokens(null);
      return;
    }
    let cancelled = false;
    void highlightCodeLines(rawFileContent, grammar).then((hl) => {
      if (!cancelled && hl) {
        setShikiFullTokens(hl);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [hasRevealedGap, hasLezer, lezerFullTokens, grammar, rawFileContent]);

  const flatHunkTokenOffsetMap = useMemo(() => {
    const offsets: number[] = [];
    let acc = 0;
    for (const h of visibleHunks) {
      offsets.push(acc);
      acc += h.lines.length;
    }
    return offsets;
  }, [visibleHunks]);

  const commentsByLineKey = useMemo(() => {
    const map = new Map<string, LineReviewComment[]>();
    for (const c of comments) {
      const k = `${c.lineKind}:${c.lineNumber}`;
      const arr = map.get(k);
      if (arr) arr.push(c);
      else map.set(k, [c]);
    }
    return map;
  }, [comments]);

  const gaps = useMemo(() => {
    const map = new Map<string, ContextGapSpec>();
    if (hunks.length === 0) return map;

    const first = hunks[0]!;
    if (first.newStart > 1) {
      map.set("before-0", {
        key: "before-0",
        startNew: 1,
        endNew: first.newStart - 1,
        oldOffset: first.oldStart - first.newStart,
        hasAbove: false,
        hasBelow: true,
      });
    }

    for (let i = 0; i < hunks.length - 1; i++) {
      const cur = hunks[i]!;
      const next = hunks[i + 1]!;
      const curNewEnd = cur.newStart + Math.max(0, cur.newCount) - 1;
      const curOldEnd = cur.oldStart + Math.max(0, cur.oldCount) - 1;
      if (next.newStart > curNewEnd + 1) {
        const key = `between-${i}`;
        map.set(key, {
          key,
          startNew: curNewEnd + 1,
          endNew: next.newStart - 1,
          oldOffset: curOldEnd - curNewEnd,
          hasAbove: true,
          hasBelow: true,
        });
      }
    }

    const last = hunks[hunks.length - 1]!;
    const lastNewEnd = last.newStart + Math.max(0, last.newCount) - 1;
    const lastOldEnd = last.oldStart + Math.max(0, last.oldCount) - 1;
    if (fileLines && fileLines.length > lastNewEnd) {
      map.set("after-last", {
        key: "after-last",
        startNew: lastNewEnd + 1,
        endNew: fileLines.length,
        oldOffset: lastOldEnd - lastNewEnd,
        hasAbove: true,
        hasBelow: false,
      });
    }

    return map;
  }, [hunks, fileLines]);

  const flatDiffRows = useMemo(() => {
    type GapItem = ReturnType<typeof gaps.get> & {};
    type LineItem = (typeof visibleHunks)[number]["lines"][number];
    const rows: Array<
      | {
          readonly kind: "gap";
          readonly id: string;
          readonly gap: GapItem;
          readonly position: "top" | "middle";
        }
      | {
          readonly kind: "line";
          readonly id: string;
          readonly line: LineItem;
          readonly lineNo: number;
          readonly lineKey: string;
          readonly tokenIdx: number;
        }
    > = [];
    const topGap = gaps.get("before-0");
    if (topGap) {
      rows.push({ kind: "gap", id: "gap-before-0", gap: topGap, position: "top" });
    }
    visibleHunks.forEach((hunk, hIdx) => {
      const baseTokenOffset = flatHunkTokenOffsetMap[hIdx] ?? 0;
      hunk.lines.forEach((line, lIdx) => {
        const lineNo =
          line.kind === "del"
            ? (line.oldLine ?? lIdx + 1)
            : (line.newLine ?? line.oldLine ?? lIdx + 1);
        rows.push({
          kind: "line",
          id: `${hIdx}-${lIdx}`,
          line,
          lineNo,
          lineKey: `${line.kind}:${lineNo}`,
          tokenIdx: baseTokenOffset + lIdx,
        });
      });
      if (hIdx < visibleHunks.length - 1) {
        const midGap = gaps.get(`between-${hIdx}`);
        if (midGap) {
          rows.push({
            kind: "gap",
            id: `gap-between-${hIdx}`,
            gap: midGap,
            position: "middle",
          });
        }
      }
    });
    return rows;
  }, [gaps, visibleHunks, flatHunkTokenOffsetMap]);

  const shouldVirtualizeDiff =
    typeof document !== "undefined" && flatDiffRows.length > 160;
  const diffVirtualizer = useVirtualizer({
    count: shouldVirtualizeDiff ? flatDiffRows.length : 0,
    getScrollElement: () => diffScrollRef.current,
    estimateSize: () => 22,
    overscan: 20,
  });
  const bodyPresence = useDisclosurePresence(expanded);

  const revealGap = (key: string, mode: "all" | "top10" | "bottom10", total: number) => {
    setGapReveals((prev) => {
      const cur = prev[key] ?? { top: 0, bottom: 0 };
      if (mode === "all") {
        return { ...prev, [key]: { top: total, bottom: 0 } };
      }
      if (mode === "top10") {
        return { ...prev, [key]: { ...cur, top: cur.top + 10 } };
      }
      return { ...prev, [key]: { ...cur, bottom: cur.bottom + 10 } };
    });
  };

  const renderContextSlice = (
    startNew: number,
    endNew: number,
    oldOffset: number,
  ) => {
    if (!fileLines || startNew > endNew) return null;
    const rows: React.ReactNode[] = [];
    for (let n = startNew; n <= endNew; n++) {
      const text = fileLines[n - 1] ?? "";
      const synLine: ParsedDiffContentLine = {
        kind: "context",
        oldLine: Math.max(1, n + oldOffset),
        newLine: n,
        content: text,
      };
      const lineKey = `context:${n}`;
      const lezerLineTokens = lezerFullTokens?.[n - 1];
      const shikiLineTokens = shikiFullTokens?.[n - 1];
      rows.push(
        <DiffCodeRow
          key={`ctx-${n}`}
          filePath={file.path}
          baseName={baseName}
          line={synLine}
          lineKey={lineKey}
          lineNumber={n}
          lezerTokens={lezerLineTokens}
          shikiTokens={shikiLineTokens}
          comments={commentsByLineKey.get(lineKey) ?? EMPTY_LINE_COMMENTS}
          isDraftOpen={activeDraftKey === lineKey}
          canComment={Boolean(onAddComment)}
          deleteLabel={deleteLabel}
          onToggleDraft={onAddComment ? handleToggleDraft : undefined}
          onCancelDraft={handleCancelDraft}
          onAddComment={onAddComment}
          onSendImmediateComment={onSendImmediateComment}
          onDeleteComment={onDeleteComment}
        />,
      );
    }
    return rows;
  };

  const renderGap = (
    spec: ContextGapSpec | undefined,
    position: "top" | "middle" | "bottom",
  ) => {
    if (!spec) return null;
    const total = spec.endNew - spec.startNew + 1;
    if (total <= 0) return null;
    const rev = gapReveals[spec.key] ?? { top: 0, bottom: 0 };
    const canExpand = Boolean(fileLines);
    const topEnd = canExpand
      ? Math.min(spec.endNew, spec.startNew + rev.top - 1)
      : spec.startNew - 1;
    const remStart = topEnd + 1;
    const remEnd = canExpand
      ? Math.max(remStart - 1, spec.endNew - rev.bottom)
      : spec.endNew;
    const hiddenCount = remEnd - remStart + 1;
    const bottomStart = remEnd + 1;

    const borderClass =
      position === "top"
        ? "border-b border-[var(--border)]"
        : position === "bottom"
          ? "border-t border-[var(--border)]"
          : "border-y border-[var(--border)]";

    return (
      <div key={spec.key}>
        {canExpand && rev.top > 0 &&
          renderContextSlice(spec.startNew, topEnd, spec.oldOffset)}

        {hiddenCount > 0 && (
          <div
            className={cn(
              "sticky left-0 flex h-7 items-center justify-center gap-1.5 bg-[var(--surface)] px-3 font-sans select-none",
              borderClass,
            )}
          >
            {canExpand ? (
              <button
                type="button"
                onClick={() => revealGap(spec.key, "all", total)}
                className="ui-row inline-flex h-5 cursor-pointer items-center rounded-[5px] px-2 text-[11px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] tabular-nums"
              >
                {t("inspector.moreLines", { count: hiddenCount })}
              </button>
            ) : (
              <span className="inline-flex h-5 items-center px-2 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                {t("inspector.moreLines", { count: hiddenCount })}
              </span>
            )}

            {canExpand && hiddenCount > 10 && (
              <div className="inline-flex items-center gap-0.5 text-[var(--fg-subtle)]">
                <span aria-hidden="true">·</span>
                {spec.hasAbove && (
                  <button
                    type="button"
                    onClick={() => revealGap(spec.key, "top10", total)}
                    className="ui-row inline-flex h-5 cursor-pointer items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] tabular-nums"
                  >
                    ↓ +10
                  </button>
                )}
                {spec.hasBelow && (
                  <button
                    type="button"
                    onClick={() => revealGap(spec.key, "bottom10", total)}
                    className="ui-row inline-flex h-5 cursor-pointer items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] tabular-nums"
                  >
                    ↑ +10
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {canExpand &&
          rev.bottom > 0 &&
          bottomStart <= spec.endNew &&
          renderContextSlice(bottomStart, spec.endNew, spec.oldOffset)}
      </div>
    );
  };

  const additions = diff?.additions ?? file.additions;
  const deletions = diff?.deletions ?? file.deletions;

  return (
    <div
      ref={cardRootRef}
      className={cn(
        "overflow-clip rounded-xl border bg-[var(--code-bg)] transition-colors duration-[180ms]",
        highlighted ? "border-[var(--brand)]" : "border-[var(--border)]",
      )}
    >
      {/* Sticky file card header (fully opaque so scrolling code never bleeds through) */}
      <button
        type="button"
        onClick={() => onToggleExpand?.(file.path)}
        aria-expanded={expanded}
        className={cn(
          "sticky top-0 z-20 flex h-9.5 w-full cursor-pointer items-center justify-between gap-2 bg-[var(--surface-raised)] px-3 text-left transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--fg)_3.5%,var(--surface-raised))]",
          expanded && "border-b border-[var(--border)]",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <FileTypeIcon path={file.path} className="size-3.5 shrink-0" />
          <span className="shrink-0 font-mono text-[12.5px] font-medium text-[var(--fg)]">
            {baseName}
          </span>
          {dirName && (
            <span className="truncate font-mono text-[11.5px] text-[var(--fg-subtle)]">
              {dirName}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 font-mono text-[11.5px] tabular-nums">
          {(additions > 0 || deletions > 0) && (
            <span className="flex items-center gap-1.5 font-medium">
              {additions > 0 && (
                <span className="text-[var(--success)]">+{additions}</span>
              )}
              {deletions > 0 && (
                <span className="text-[var(--danger)]">−{deletions}</span>
              )}
            </span>
          )}
          <ChevronDown
            className={cn(
              "size-3.5 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              !expanded && "-rotate-90",
            )}
            strokeWidth={1.5}
          />
        </div>
      </button>

      <div
        className="ui-disclosure"
        data-open={expanded ? "true" : "false"}
        inert={!expanded || undefined}
      >
        <div className="ui-disclosure-inner">
          {bodyPresence.mounted && (
            <div
              ref={diffScrollRef}
              className={cn(
                "overflow-x-auto select-text",
                shouldVirtualizeDiff && "max-h-[70vh] overflow-y-auto",
              )}
            >
              {visibleHunks.length === 0 ? (
                <div className="px-4 py-5 text-center font-sans text-[12px] text-[var(--fg-subtle)]">
                  {t("inspector.noDiffContent")}
                </div>
              ) : shouldVirtualizeDiff ? (
                <div
                  className="min-w-full w-max"
                  style={{
                    height: `${diffVirtualizer.getTotalSize()}px`,
                    position: "relative",
                  }}
                >
                  {diffVirtualizer.getVirtualItems().map((vRow) => {
                    const row = flatDiffRows[vRow.index]!;
                    return (
                      <div
                        key={row.id}
                        data-index={vRow.index}
                        ref={diffVirtualizer.measureElement}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          minWidth: "100%",
                          transform: `translateY(${vRow.start}px)`,
                        }}
                      >
                        {row.kind === "gap" ? (
                          renderGap(row.gap, row.position)
                        ) : (
                          <DiffCodeRow
                            filePath={file.path}
                            baseName={baseName}
                            line={row.line}
                            lineKey={row.lineKey}
                            lineNumber={row.lineNo}
                            lezerTokens={lezerHunkTokens?.[row.tokenIdx]}
                            shikiTokens={shikiHunkTokens?.[row.tokenIdx]}
                            comments={
                              commentsByLineKey.get(row.lineKey) ?? EMPTY_LINE_COMMENTS
                            }
                            isDraftOpen={activeDraftKey === row.lineKey}
                            canComment={Boolean(onAddComment)}
                            deleteLabel={deleteLabel}
                            onToggleDraft={
                              onAddComment ? handleToggleDraft : undefined
                            }
                            onCancelDraft={handleCancelDraft}
                            onAddComment={onAddComment}
                            onSendImmediateComment={onSendImmediateComment}
                            onDeleteComment={onDeleteComment}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="min-w-full w-max">
                  {renderGap(gaps.get("before-0"), "top")}

                  {visibleHunks.map((hunk, hIdx) => {
                    const baseTokenOffset = flatHunkTokenOffsetMap[hIdx] ?? 0;
                    return (
                      <div key={`${hunk.oldStart}-${hunk.newStart}-${hIdx}`}>
                        {hunk.lines.map((line, lIdx) => {
                          const lineNo =
                            line.kind === "del"
                              ? (line.oldLine ?? lIdx + 1)
                              : (line.newLine ?? line.oldLine ?? lIdx + 1);
                          const lineKey = `${line.kind}:${lineNo}`;
                          const lezerToks = lezerHunkTokens?.[baseTokenOffset + lIdx];
                          const shikiToks = shikiHunkTokens?.[baseTokenOffset + lIdx];

                          return (
                            <DiffCodeRow
                              key={`${hIdx}-${lIdx}`}
                              filePath={file.path}
                              baseName={baseName}
                              line={line}
                              lineKey={lineKey}
                              lineNumber={lineNo}
                              lezerTokens={lezerToks}
                              shikiTokens={shikiToks}
                              comments={
                                commentsByLineKey.get(lineKey) ?? EMPTY_LINE_COMMENTS
                              }
                              isDraftOpen={activeDraftKey === lineKey}
                              canComment={Boolean(onAddComment)}
                              deleteLabel={deleteLabel}
                              onToggleDraft={
                                onAddComment ? handleToggleDraft : undefined
                              }
                              onCancelDraft={handleCancelDraft}
                              onAddComment={onAddComment}
                              onSendImmediateComment={onSendImmediateComment}
                              onDeleteComment={onDeleteComment}
                            />
                          );
                        })}

                        {hIdx < visibleHunks.length - 1 &&
                          renderGap(gaps.get(`between-${hIdx}`), "middle")}
                      </div>
                    );
                  })}

                  {hiddenTailLines > 0 ? (
                    <div className="sticky left-0 flex h-8 items-center justify-center gap-1.5 border-t border-[var(--border)] bg-[var(--surface)] px-3 font-sans select-none">
                      <button
                        type="button"
                        onClick={() =>
                          setVisibleLineLimit((cur) => cur + DIFF_LINE_CHUNK)
                        }
                        className="ui-row inline-flex h-5.5 cursor-pointer items-center rounded-[5px] px-2.5 text-[11px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] tabular-nums"
                      >
                        {t("inspector.showMoreDiffLines", {
                          count: Math.min(DIFF_LINE_CHUNK, hiddenTailLines),
                          remaining: hiddenTailLines,
                        })}
                      </button>
                      {hiddenTailLines > DIFF_LINE_CHUNK && (
                        <button
                          type="button"
                          onClick={() => setVisibleLineLimit(totalHunkLines)}
                          className="ui-row inline-flex h-5.5 cursor-pointer items-center rounded-[5px] px-2 text-[11px] font-medium text-[var(--fg-subtle)] hover:text-[var(--fg)] tabular-nums"
                        >
                          {t("inspector.showAllDiffLines", {
                            count: hiddenTailLines,
                          })}
                        </button>
                      )}
                    </div>
                  ) : (
                    renderGap(gaps.get("after-last"), "bottom")
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

/**
 * Single-file wrapper preserved for standalone callers/tests.
 */
export function DiffViewer({
  filePath,
  diff,
  cwd,
  loading = false,
  inline = false,
  onBack,
}: DiffViewerProps) {
  const { t } = useTranslation();
  const { baseName } = splitFileDisplay(filePath);
  const showLoading = useDelayedLoading(loading, 300, 300);

  if (loading || showLoading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {showLoading ? <CodeSkeleton lines={8} /> : null}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {onBack && (
        <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border)] px-2.5 py-1.5">
          <IconButton small label={t("inspector.backToFiles")} onClick={onBack}>
            <ChevronLeft strokeWidth={1.5} />
          </IconButton>
          <span className="truncate font-mono text-[12px] font-medium text-[var(--fg)]">
            {baseName}
          </span>
        </div>
      )}
      <div className={cn("min-h-0 flex-1 overflow-y-auto", !inline && "p-3")}>
        <ReviewFileCard
          file={{
            path: filePath,
            status: "modified",
            additions: diff?.additions ?? 0,
            deletions: diff?.deletions ?? 0,
          }}
          diff={diff}
          cwd={cwd}
          expanded
        />
      </div>
    </div>
  );
}
