import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ChevronDown,
  MessageSquarePlus,
  Minus,
  Plus,
  RotateCcw,
  Send,
  Trash2,
} from "lucide-react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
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
  isSupportedCmLanguage,
  preloadCmLanguage,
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
import { splitFileDisplay } from "./DiffViewer.tsx";
import type { LineReviewComment } from "../lib/draft-items.ts";
import { OpenInControl } from "./OpenInControl.tsx";
import { Button } from "./ui/button.tsx";
import { FileTypeIcon } from "./ui/file-type-icon.tsx";
import { IconButton } from "./ui/icon-button.tsx";

export interface VirtualizedDiffStreamHandle {
  scrollToFile(filePath: string): void;
}

export interface VirtualizedDiffStreamProps {
  readonly files: readonly GitDiffFileEntry[];
  readonly resolvedDiffsByPath: ReadonlyMap<string, ParsedFileDiff | undefined>;
  readonly cwd?: string;
  readonly sessionId?: string | null;
  readonly isFileCollapsed: (filePath: string) => boolean;
  readonly highlightedFile: string | null;
  readonly commentsByFile: ReadonlyMap<string, readonly LineReviewComment[]>;
  readonly onToggleExpand: (filePath: string, additive?: boolean) => void;
  readonly onAddComment?: (item: Omit<LineReviewComment, "id">) => void;
  readonly onSendImmediateComment?: (
    item: Omit<LineReviewComment, "id">,
  ) => void;
  readonly onDeleteComment?: (commentId: string) => void;
  readonly stagedOnly?: boolean;
  readonly busyFilePath?: string | null;
  readonly onStageFile?: (filePath: string) => void;
  readonly onUnstageFile?: (filePath: string) => void;
  readonly onDiscardFile?: (filePath: string) => void;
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

export type ReviewRowItem =
  | {
      readonly kind: "file-header";
      readonly key: string;
      readonly filePath: string;
      readonly file: GitDiffFileEntry;
      readonly additions: number;
      readonly deletions: number;
      readonly expanded: boolean;
      readonly highlighted: boolean;
      readonly isFirst: boolean;
    }
  | {
      readonly kind: "empty";
      readonly key: string;
      readonly filePath: string;
      readonly highlighted: boolean;
      readonly loading: boolean;
    }
  | {
      readonly kind: "gap";
      readonly key: string;
      readonly filePath: string;
      readonly highlighted: boolean;
      readonly spec: ContextGapSpec;
      readonly position: "top" | "middle" | "bottom";
      readonly hiddenCount: number;
      readonly total: number;
      readonly canExpand: boolean;
    }
  | {
      readonly kind: "code-line";
      readonly key: string;
      readonly filePath: string;
      readonly baseName: string;
      readonly highlighted: boolean;
      readonly line: ParsedDiffContentLine;
      readonly lineKey: string;
      readonly lineNumber: number;
      readonly hunkIndex: number;
      readonly lineIndexInHunk: number;
      readonly isContextReveal: boolean;
      readonly contextLineIndex?: number;
      readonly hasDraftOpen: boolean;
    }
  | {
      readonly kind: "comments";
      readonly key: string;
      readonly filePath: string;
      readonly highlighted: boolean;
      readonly comments: readonly LineReviewComment[];
    }
  | {
      readonly kind: "draft";
      readonly key: string;
      readonly filePath: string;
      readonly baseName: string;
      readonly highlighted: boolean;
      readonly line: ParsedDiffContentLine;
      readonly lineNumber: number;
    }
  | {
      readonly kind: "card-end";
      readonly key: string;
      readonly filePath: string;
      readonly highlighted: boolean;
    };

const CODE_LINE_HEIGHT = 20;
const GAP_ROW_HEIGHT = 28;
const FIRST_HEADER_HEIGHT = 38;
const NEXT_HEADER_HEIGHT = 50; // 12px top gap + 38px header
const EMPTY_ROW_HEIGHT = 56;
const CARD_END_HEIGHT = 6;
const DRAFT_ESTIMATE_HEIGHT = 126;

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
  const firstOld =
    contentLines.find((l) => l.oldLine !== undefined)?.oldLine ?? 1;
  const firstNew =
    contentLines.find((l) => l.newLine !== undefined)?.newLine ?? 1;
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

function buildGapsForHunks(
  hunks: readonly ParsedDiffHunk[],
  fileLineCount: number | null,
): Map<string, ContextGapSpec> {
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
  if (fileLineCount !== null && fileLineCount > lastNewEnd) {
    map.set("after-last", {
      key: "after-last",
      startNew: lastNewEnd + 1,
      endNew: fileLineCount,
      oldOffset: lastOldEnd - lastNewEnd,
      hasAbove: true,
      hasBelow: false,
    });
  }

  return map;
}

export function buildVirtualReviewRows(params: {
  readonly files: readonly GitDiffFileEntry[];
  readonly resolvedDiffsByPath: ReadonlyMap<string, ParsedFileDiff | undefined>;
  readonly isFileCollapsed: (filePath: string) => boolean;
  readonly highlightedFile: string | null;
  readonly fileLinesByPath: ReadonlyMap<string, readonly string[]>;
  readonly gapRevealsByFile: Readonly<
    Record<string, Readonly<Record<string, GapRevealState>>>
  >;
  readonly commentsByFile: ReadonlyMap<string, readonly LineReviewComment[]>;
  readonly activeDraft: {
    readonly filePath: string;
    readonly lineKey: string;
  } | null;
}): {
  readonly rows: readonly ReviewRowItem[];
  readonly fileHeaderIndexByPath: ReadonlyMap<string, number>;
  readonly hunksByFile: ReadonlyMap<string, readonly ParsedDiffHunk[]>;
  readonly maxLineChars: number;
} {
  const rows: ReviewRowItem[] = [];
  const fileHeaderIndexByPath = new Map<string, number>();
  const hunksByFile = new Map<string, readonly ParsedDiffHunk[]>();
  let maxLineChars = 0;

  for (let fileIdx = 0; fileIdx < params.files.length; fileIdx++) {
    const file = params.files[fileIdx]!;
    const filePath = file.path;
    const diff = params.resolvedDiffsByPath.get(filePath);
    const expanded = !params.isFileCollapsed(filePath);
    const highlighted = params.highlightedFile === filePath;
    const additions = diff?.additions ?? file.additions;
    const deletions = diff?.deletions ?? file.deletions;

    fileHeaderIndexByPath.set(filePath, rows.length);
    rows.push({
      kind: "file-header",
      key: `hdr:${filePath}`,
      filePath,
      file,
      additions,
      deletions,
      expanded,
      highlighted,
      isFirst: fileIdx === 0,
    });

    if (!expanded) {
      continue;
    }

    const fileLines = params.fileLinesByPath.get(filePath) ?? null;
    let hunks = diff ? buildFallbackHunks(diff) : [];

    // When `git.diff` omits inline patch bodies for untracked/non-Git files (e.g. >10 untracked files
    // or fallback session entries), synthesize the full added hunk once `workspace.readFile` loads it.
    if (
      hunks.length === 0 &&
      (file.status === "untracked" ||
        file.status === "added" ||
        file.nonGit === true) &&
      fileLines &&
      fileLines.length > 0
    ) {
      hunks = [
        {
          oldStart: 0,
          oldCount: 0,
          newStart: 1,
          newCount: fileLines.length,
          header: `@@ -0,0 +1,${fileLines.length} @@`,
          lines: fileLines.map((content, idx) => ({
            kind: "add" as const,
            newLine: idx + 1,
            content,
          })),
        },
      ];
    }

    hunksByFile.set(filePath, hunks);

    if (hunks.length === 0) {
      const loadingUntracked =
        (file.status === "untracked" ||
          file.status === "added" ||
          file.nonGit === true) &&
        fileLines === null &&
        file.additions > 0;
      rows.push({
        kind: "empty",
        key: `empty:${filePath}`,
        filePath,
        highlighted,
        loading: loadingUntracked,
      });
      rows.push({
        kind: "card-end",
        key: `end:${filePath}`,
        filePath,
        highlighted,
      });
      continue;
    }

    const { baseName } = splitFileDisplay(filePath);
    const fileGapReveals = params.gapRevealsByFile[filePath] ?? {};
    const gaps = buildGapsForHunks(hunks, fileLines ? fileLines.length : null);

    const fileComments = params.commentsByFile.get(filePath);
    let commentsByLineKey: Map<string, LineReviewComment[]> | null = null;
    if (fileComments && fileComments.length > 0) {
      commentsByLineKey = new Map();
      for (const c of fileComments) {
        const k = `${c.lineKind}:${c.lineNumber}`;
        const arr = commentsByLineKey.get(k);
        if (arr) arr.push(c);
        else commentsByLineKey.set(k, [c]);
      }
    }

    const pushLineWithAttachments = (
      row: Extract<ReviewRowItem, { kind: "code-line" }>,
    ) => {
      if (row.line.content.length > maxLineChars) {
        maxLineChars = row.line.content.length;
      }
      rows.push(row);
      const lineComments = commentsByLineKey?.get(row.lineKey);
      if (lineComments && lineComments.length > 0) {
        rows.push({
          kind: "comments",
          key: `cmt:${filePath}:${row.lineKey}`,
          filePath,
          highlighted,
          comments: lineComments,
        });
      }
      if (row.hasDraftOpen) {
        rows.push({
          kind: "draft",
          key: `draft:${filePath}:${row.lineKey}`,
          filePath,
          baseName,
          highlighted,
          line: row.line,
          lineNumber: row.lineNumber,
        });
      }
    };

    const pushContextSlice = (
      startNew: number,
      endNew: number,
      oldOffset: number,
    ) => {
      if (!fileLines || startNew > endNew) return;
      for (let n = startNew; n <= endNew; n++) {
        const text = fileLines[n - 1] ?? "";
        const lineKey = `context:${n}`;
        const hasDraftOpen =
          params.activeDraft?.filePath === filePath &&
          params.activeDraft.lineKey === lineKey;
        pushLineWithAttachments({
          kind: "code-line",
          key: `ctx:${filePath}:${n}`,
          filePath,
          baseName,
          highlighted,
          line: {
            kind: "context",
            oldLine: Math.max(1, n + oldOffset),
            newLine: n,
            content: text,
          },
          lineKey,
          lineNumber: n,
          hunkIndex: -1,
          lineIndexInHunk: -1,
          isContextReveal: true,
          contextLineIndex: n - 1,
          hasDraftOpen,
        });
      }
    };

    const pushGap = (
      spec: ContextGapSpec | undefined,
      position: "top" | "middle" | "bottom",
    ) => {
      if (!spec) return;
      const total = spec.endNew - spec.startNew + 1;
      if (total <= 0) return;
      const rev = fileGapReveals[spec.key] ?? { top: 0, bottom: 0 };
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

      if (canExpand && rev.top > 0) {
        pushContextSlice(spec.startNew, topEnd, spec.oldOffset);
      }

      if (hiddenCount > 0) {
        rows.push({
          kind: "gap",
          key: `gap:${filePath}:${spec.key}`,
          filePath,
          highlighted,
          spec,
          position,
          hiddenCount,
          total,
          canExpand,
        });
      }

      if (canExpand && rev.bottom > 0 && bottomStart <= spec.endNew) {
        pushContextSlice(bottomStart, spec.endNew, spec.oldOffset);
      }
    };

    pushGap(gaps.get("before-0"), "top");

    for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
      const hunk = hunks[hIdx]!;
      for (let lIdx = 0; lIdx < hunk.lines.length; lIdx++) {
        const line = hunk.lines[lIdx]!;
        const lineNo =
          line.kind === "del"
            ? (line.oldLine ?? lIdx + 1)
            : (line.newLine ?? line.oldLine ?? lIdx + 1);
        const lineKey = `${line.kind}:${lineNo}`;
        const hasDraftOpen =
          params.activeDraft?.filePath === filePath &&
          params.activeDraft.lineKey === lineKey;
        pushLineWithAttachments({
          kind: "code-line",
          key: `ln:${filePath}:${hIdx}:${lIdx}`,
          filePath,
          baseName,
          highlighted,
          line,
          lineKey,
          lineNumber: lineNo,
          hunkIndex: hIdx,
          lineIndexInHunk: lIdx,
          isContextReveal: false,
          hasDraftOpen,
        });
      }

      if (hIdx < hunks.length - 1) {
        pushGap(gaps.get(`between-${hIdx}`), "middle");
      }
    }

    pushGap(gaps.get("after-last"), "bottom");

    rows.push({
      kind: "card-end",
      key: `end:${filePath}`,
      filePath,
      highlighted,
    });
  }

  return { rows, fileHeaderIndexByPath, hunksByFile, maxLineChars };
}

function TokenizedLine({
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

const VirtualCodeLineRow = memo(function VirtualCodeLineRow({
  baseName,
  filePath,
  line,
  lineKey,
  highlighted,
  lezerTokens,
  shikiTokens,
  isDraftOpen,
  canComment,
  onToggleDraft,
}: {
  readonly baseName: string;
  readonly filePath: string;
  readonly line: ParsedDiffContentLine;
  readonly lineKey: string;
  readonly highlighted: boolean;
  readonly lezerTokens?: readonly LezerTokenSpan[] | undefined;
  readonly shikiTokens?: readonly HighlightTokenSpan[] | undefined;
  readonly isDraftOpen: boolean;
  readonly canComment: boolean;
  readonly onToggleDraft?: (filePath: string, lineKey: string) => void;
}) {
  const isAdd = line.kind === "add";
  const isDel = line.kind === "del";
  const displayLineNo = isDel
    ? (line.oldLine ?? "")
    : (line.newLine ?? line.oldLine ?? "");

  return (
    <div
      className={cn(
        "group/line relative flex h-[20px] items-stretch border-x bg-[var(--code-bg)] font-mono text-[12px] leading-[20px] select-text",
        highlighted ? "border-[var(--brand)]" : "border-[var(--border)]",
      )}
    >
      <div
        className={cn(
          "flex h-full w-full items-stretch",
          isAdd
            ? "diff-row-add"
            : isDel
              ? "diff-row-del"
              : "hover:bg-[var(--hover)]/45",
        )}
      >
        <div className="relative flex w-11 shrink-0 items-center justify-end pr-2.5 text-[11px] text-[var(--fg-subtle)] tabular-nums select-none">
          <span>{displayLineNo}</span>
          {canComment && onToggleDraft && displayLineNo !== "" && (
            <button
              type="button"
              onClick={() => onToggleDraft(filePath, lineKey)}
              aria-label={`${baseName}:${displayLineNo}`}
              className={cn(
                "absolute top-[2px] -right-[8px] z-10 flex size-4 cursor-pointer items-center justify-center rounded-full bg-[var(--brand)] text-[var(--brand-fg)] shadow-[var(--shadow-control)] transition-opacity duration-[100ms]",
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

        <div className="min-w-0 flex-1 pr-4 pl-3 whitespace-pre">
          <TokenizedLine
            lezerTokens={lezerTokens}
            shikiTokens={shikiTokens}
            fallback={line.content}
          />
        </div>
      </div>
    </div>
  );
});

function VirtualDraftRow({
  baseName,
  filePath,
  line,
  lineNumber,
  highlighted,
  stickyWidthStyle,
  onCancel,
  onAddComment,
  onSendImmediateComment,
}: {
  readonly baseName: string;
  readonly filePath: string;
  readonly line: ParsedDiffContentLine;
  readonly lineNumber: number;
  readonly highlighted: boolean;
  readonly stickyWidthStyle?: CSSProperties;
  readonly onCancel: () => void;
  readonly onAddComment?: (item: Omit<LineReviewComment, "id">) => void;
  readonly onSendImmediateComment?: (
    item: Omit<LineReviewComment, "id">,
  ) => void;
}) {
  const { t } = useTranslation();
  const [draftText, setDraftText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  const submitAdd = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !onAddComment) return;
    onAddComment({
      filePath,
      lineNumber,
      lineKind: line.kind,
      lineContent: line.content,
      comment: trimmed,
    });
    setDraftText("");
    onCancel();
  };

  const submitImmediate = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !onSendImmediateComment) return;
    onSendImmediateComment({
      filePath,
      lineNumber,
      lineKind: line.kind,
      lineContent: line.content,
      comment: trimmed,
    });
    setDraftText("");
    onCancel();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submitAdd();
    }
  };

  return (
    <div
      className={cn(
        "border-x bg-[var(--code-bg)]",
        highlighted ? "border-[var(--brand)]" : "border-[var(--border)]",
      )}
    >
      <div
        style={stickyWidthStyle}
        className="ui-fade-in sticky left-0 border-y border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-3.5 py-2.5 font-sans"
      >
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--fg-subtle)]">
          <span className="font-mono tabular-nums">
            {baseName}:{lineNumber}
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
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          {onSendImmediateComment && (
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
    </div>
  );
}

const FileHeaderBar = memo(function FileHeaderBar({
  filePath,
  cwd,
  file,
  additions,
  deletions,
  expanded,
  highlighted,
  pinned = false,
  stagedOnly = false,
  busy = false,
  onToggleExpand,
  onStageFile,
  onUnstageFile,
  onDiscardFile,
}: {
  readonly filePath: string;
  readonly cwd?: string | undefined;
  readonly file: GitDiffFileEntry;
  readonly additions: number;
  readonly deletions: number;
  readonly expanded: boolean;
  readonly highlighted: boolean;
  readonly pinned?: boolean;
  readonly stagedOnly?: boolean;
  readonly busy?: boolean;
  readonly onToggleExpand: (filePath: string, additive?: boolean) => void;
  readonly onStageFile?: (filePath: string) => void;
  readonly onUnstageFile?: (filePath: string) => void;
  readonly onDiscardFile?: (filePath: string) => void;
}) {
  const { t } = useTranslation();
  const { baseName, dirName } = splitFileDisplay(filePath);
  const isGitManaged = file.nonGit !== true;
  const canOpenFile =
    file.status !== "deleted" && Boolean(cwd || filePath.startsWith("/"));
  const canStage = Boolean(
    isGitManaged && onStageFile && !stagedOnly && file.unstaged !== false,
  );
  const canUnstage = Boolean(
    isGitManaged && onUnstageFile && (stagedOnly || file.staged === true),
  );
  const canDiscard = Boolean(isGitManaged && onDiscardFile && !stagedOnly);
  const hasActions = canOpenFile || canStage || canUnstage || canDiscard;

  return (
    <div
      className={cn(
        "group/fh flex h-9.5 w-full items-center justify-between gap-2 bg-[var(--surface-raised)] px-3 transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--fg)_3.5%,var(--surface-raised))]",
        pinned
          ? "border-b border-[var(--border)] shadow-[var(--shadow-control)]"
          : expanded
            ? cn(
                "rounded-t-xl border",
                highlighted
                  ? "border-[var(--brand)]"
                  : "border-[var(--border)]",
              )
            : cn(
                "rounded-xl border",
                highlighted
                  ? "border-[var(--brand)]"
                  : "border-[var(--border)]",
              ),
      )}
    >
      <button
        type="button"
        onClick={(e) =>
          onToggleExpand(
            filePath,
            e.altKey || e.metaKey || e.ctrlKey || e.shiftKey,
          )
        }
        aria-expanded={expanded}
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
      >
        <FileTypeIcon path={filePath} className="size-3.5 shrink-0" />
        <span className="shrink-0 font-mono text-[12.5px] font-medium text-[var(--fg)]">
          {baseName}
        </span>
        {dirName && (
          <span className="truncate font-mono text-[11.5px] text-[var(--fg-subtle)]">
            {dirName}
          </span>
        )}
        {!stagedOnly && file.staged && (
          <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--selected)] px-1.5 font-sans text-[10.5px] font-medium text-[var(--fg-muted)]">
            {t("inspector.stagedBadge")}
          </span>
        )}
      </button>

      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] tabular-nums">
        {hasActions && (
          <div className="touch-reveal flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-hover/fh:opacity-100 group-focus-within/fh:opacity-100 has-[[data-state=open]]:opacity-100">
            {canOpenFile && (
              <OpenInControl
                targetPath={filePath}
                cwd={cwd}
                targetKind="file"
                variant="icon"
              />
            )}
            {canStage && onStageFile && (
              <IconButton
                small
                disabled={busy}
                label={t("inspector.stageFile")}
                onClick={() => onStageFile(filePath)}
              >
                <Plus className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            )}
            {canUnstage && onUnstageFile && (
              <IconButton
                small
                disabled={busy}
                label={t("inspector.unstageFile")}
                onClick={() => onUnstageFile(filePath)}
              >
                <Minus className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            )}
            {canDiscard && onDiscardFile && (
              <IconButton
                small
                disabled={busy}
                label={t("inspector.discardFile")}
                onClick={() => onDiscardFile(filePath)}
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            )}
          </div>
        )}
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
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={(e) =>
            onToggleExpand(
              filePath,
              e.altKey || e.metaKey || e.ctrlKey || e.shiftKey,
            )
          }
          className="inline-flex size-5 cursor-pointer items-center justify-center text-[var(--fg-subtle)]"
        >
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
              !expanded && "-rotate-90",
            )}
            strokeWidth={1.5}
          />
        </button>
      </div>
    </div>
  );
});

export const VirtualizedDiffStream = forwardRef<
  VirtualizedDiffStreamHandle,
  VirtualizedDiffStreamProps
>(function VirtualizedDiffStream(
  {
    files,
    resolvedDiffsByPath,
    cwd,
    sessionId,
    isFileCollapsed,
    highlightedFile,
    commentsByFile,
    onToggleExpand,
    onAddComment,
    onSendImmediateComment,
    onDeleteComment,
    stagedOnly = false,
    busyFilePath = null,
    onStageFile,
    onUnstageFile,
    onDiscardFile,
  },
  ref,
) {
  const { t } = useTranslation();
  const deleteLabel = t("common.delete");
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(0);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      // Subtract horizontal padding (px-3 = 12px each side = 24px)
      const inner = Math.max(0, el.clientWidth - 24);
      setViewportWidth((prev) => (prev === inner ? prev : inner));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const stickyWidthStyle: CSSProperties | undefined = useMemo(
    () => (viewportWidth > 0 ? { width: `${viewportWidth}px` } : undefined),
    [viewportWidth],
  );

  const [gapRevealsByFile, setGapRevealsByFile] = useState<
    Record<string, Record<string, GapRevealState>>
  >({});
  const [activeDraft, setActiveDraft] = useState<{
    readonly filePath: string;
    readonly lineKey: string;
  } | null>(null);
  const [rawContentsByPath, setRawContentsByPath] = useState<
    Readonly<Record<string, string | null>>
  >({});
  const fetchedFilesRef = useRef<Set<string>>(new Set());

  // Reset per-workspace lazy caches when cwd changes.
  const splitLinesCacheRef = useRef<
    Map<string, { readonly content: string; readonly lines: readonly string[] }>
  >(new Map());

  useEffect(() => {
    fetchedFilesRef.current.clear();
    splitLinesCacheRef.current.clear();
    setRawContentsByPath({});
    setGapRevealsByFile({});
    setActiveDraft(null);
  }, [cwd]);

  const fileLinesByPath = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    const cache = splitLinesCacheRef.current;
    for (const [p, content] of Object.entries(rawContentsByPath)) {
      if (content === null) {
        map.set(p, []);
        continue;
      }
      const cached = cache.get(p);
      if (cached && cached.content === content) {
        map.set(p, cached.lines);
        continue;
      }
      const split = content.split(/\r?\n/);
      if (split.length > 0 && split[split.length - 1] === "") {
        split.pop();
      }
      if (cache.size >= 64) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(p, { content, lines: split });
      map.set(p, split);
    }
    return map;
  }, [rawContentsByPath]);

  const { rows, fileHeaderIndexByPath, hunksByFile, maxLineChars } = useMemo(
    () =>
      buildVirtualReviewRows({
        files,
        resolvedDiffsByPath,
        isFileCollapsed,
        highlightedFile,
        fileLinesByPath,
        gapRevealsByFile,
        commentsByFile,
        activeDraft,
      }),
    [
      files,
      resolvedDiffsByPath,
      isFileCollapsed,
      highlightedFile,
      fileLinesByPath,
      gapRevealsByFile,
      commentsByFile,
      activeDraft,
    ],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      if (!row) return CODE_LINE_HEIGHT;
      switch (row.kind) {
        case "code-line":
          return CODE_LINE_HEIGHT;
        case "gap":
          return GAP_ROW_HEIGHT;
        case "file-header":
          return row.isFirst ? FIRST_HEADER_HEIGHT : NEXT_HEADER_HEIGHT;
        case "empty":
          return EMPTY_ROW_HEIGHT;
        case "card-end":
          return CARD_END_HEIGHT;
        case "draft":
          return DRAFT_ESTIMATE_HEIGHT;
        case "comments":
          return 18 + row.comments.length * 64;
      }
    },
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 18,
  });

  useImperativeHandle(
    ref,
    () => ({
      scrollToFile(filePath: string) {
        const idx = fileHeaderIndexByPath.get(filePath);
        if (idx !== undefined) {
          virtualizer.scrollToIndex(idx, { align: "start" });
        }
      },
    }),
    [fileHeaderIndexByPath, virtualizer],
  );

  const virtualItems = virtualizer.getVirtualItems();

  // Lazily fetch raw file content ONLY for the 1–3 expanded files currently in the viewport.
  const visibleFileKey = useMemo(() => {
    if (!cwd || cwd === ".") return "";
    const paths = new Set<string>();
    for (const vItem of virtualItems) {
      const row = rows[vItem.index];
      if (!row || row.kind === "file-header") continue;
      paths.add(row.filePath);
    }
    return Array.from(paths).sort().join("\0");
  }, [cwd, virtualItems, rows]);

  useEffect(() => {
    if (!cwd || cwd === "." || !visibleFileKey) return;
    let cancelled = false;
    const paths = visibleFileKey.split("\0");
    for (const filePath of paths) {
      const fileEntry = files.find((f) => f.path === filePath);
      if (fileEntry?.status === "deleted") continue;
      if (fetchedFilesRef.current.has(filePath)) continue;
      fetchedFilesRef.current.add(filePath);

      const syncHit = getCachedWorkspaceFile(cwd, filePath);
      if (syncHit) {
        const val = syncHit.exists && !syncHit.binary ? syncHit.content : null;
        setRawContentsByPath((prev) =>
          prev[filePath] === val ? prev : { ...prev, [filePath]: val },
        );
        continue;
      }

      void fetchWorkspaceFile(
        cwd,
        filePath,
        sessionId ? { sessionId } : undefined,
      ).then((res) => {
        if (cancelled) return;
        const val = res.exists && !res.binary ? res.content : null;
        setRawContentsByPath((prev) =>
          prev[filePath] === val ? prev : { ...prev, [filePath]: val },
        );
      });
    }
    return () => {
      cancelled = true;
    };
  }, [cwd, sessionId, visibleFileKey, files]);

  // Lazy per-hunk syntax highlighting cache (only tokenizes hunks currently rendered in viewport!).
  const hunkLezerCacheRef = useRef<Map<string, LezerHighlightedLines | null>>(
    new Map(),
  );
  const fullLezerCacheRef = useRef<Map<string, LezerHighlightedLines | null>>(
    new Map(),
  );
  const hunkTokenWeakCacheRef = useRef<
    WeakMap<
      object,
      {
        readonly lezer: LezerHighlightedLines | null;
        readonly shiki: HighlightedLines | null;
      }
    >
  >(new WeakMap());
  const shikiHunkCacheRef = useRef<Map<string, HighlightedLines>>(new Map());
  const shikiInflightRef = useRef<Set<string>>(new Set());
  const [, setShikiTick] = useState(0);

  const getHunkTokens = useCallback(
    (
      filePath: string,
      hunkIndex: number,
    ): {
      readonly lezer: LezerHighlightedLines | null;
      readonly shiki: HighlightedLines | null;
    } => {
      const hunks = hunksByFile.get(filePath);
      const hunk = hunks?.[hunkIndex];
      if (!hunk || hunk.lines.length === 0) {
        return { lezer: null, shiki: null };
      }
      const weakHit = hunkTokenWeakCacheRef.current.get(hunk);
      if (weakHit) {
        return weakHit;
      }
      const code = hunk.lines.map((l) => l.content).join("\n");
      const cacheKey = `${filePath}\0${hunkIndex}\0${code.length}\0${code.slice(0, 48)}`;

      if (isSupportedCmLanguage(filePath)) {
        if (!hasLezerLanguageSupport(filePath)) {
          const preloadKey = `lezer:${filePath}`;
          if (!shikiInflightRef.current.has(preloadKey)) {
            shikiInflightRef.current.add(preloadKey);
            void preloadCmLanguage(filePath).then(() => {
              shikiInflightRef.current.delete(preloadKey);
              setShikiTick((n) => n + 1);
            });
          }
          return { lezer: null, shiki: null };
        }
        let cached = hunkLezerCacheRef.current.get(cacheKey);
        if (cached === undefined) {
          cached = highlightLinesSyncWithLezer(code, filePath);
          if (hunkLezerCacheRef.current.size > 240) {
            hunkLezerCacheRef.current.clear();
          }
          hunkLezerCacheRef.current.set(cacheKey, cached);
        }
        const out = { lezer: cached, shiki: null };
        hunkTokenWeakCacheRef.current.set(hunk, out);
        return out;
      }

      const grammar = inferGrammarFromFilePath(filePath);
      if (!grammar) return { lezer: null, shiki: null };

      const existing =
        shikiHunkCacheRef.current.get(cacheKey) ??
        getCachedHighlight(code, grammar);
      if (existing) {
        shikiHunkCacheRef.current.set(cacheKey, existing);
        const out = { lezer: null, shiki: existing };
        hunkTokenWeakCacheRef.current.set(hunk, out);
        return out;
      }

      if (!shikiInflightRef.current.has(cacheKey)) {
        shikiInflightRef.current.add(cacheKey);
        void highlightCodeLines(code, grammar).then((res) => {
          shikiInflightRef.current.delete(cacheKey);
          if (res) {
            shikiHunkCacheRef.current.set(cacheKey, res);
            setShikiTick((n) => n + 1);
          }
        });
      }
      return { lezer: null, shiki: null };
    },
    [hunksByFile],
  );

  const getContextFileTokens = useCallback(
    (filePath: string): LezerHighlightedLines | null => {
      const raw = rawContentsByPath[filePath];
      if (!raw || !hasLezerLanguageSupport(filePath)) return null;
      const key = `${filePath}\0${raw.length}`;
      let cached = fullLezerCacheRef.current.get(key);
      if (cached === undefined) {
        cached = highlightLinesSyncWithLezer(raw, filePath);
        if (fullLezerCacheRef.current.size > 48) {
          fullLezerCacheRef.current.clear();
        }
        fullLezerCacheRef.current.set(key, cached);
      }
      return cached;
    },
    [rawContentsByPath],
  );

  const handleToggleDraft = useCallback((filePath: string, lineKey: string) => {
    setActiveDraft((cur) =>
      cur && cur.filePath === filePath && cur.lineKey === lineKey
        ? null
        : { filePath, lineKey },
    );
  }, []);

  const handleCancelDraft = useCallback(() => {
    setActiveDraft(null);
  }, []);

  const revealGap = useCallback(
    (
      filePath: string,
      gapKey: string,
      mode: "all" | "top10" | "bottom10",
      total: number,
    ) => {
      setGapRevealsByFile((prev) => {
        const fileMap = prev[filePath] ?? {};
        const cur = fileMap[gapKey] ?? { top: 0, bottom: 0 };
        const nextGap: GapRevealState =
          mode === "all"
            ? { top: total, bottom: 0 }
            : mode === "top10"
              ? { ...cur, top: cur.top + 10 }
              : { ...cur, bottom: cur.bottom + 10 };
        return {
          ...prev,
          [filePath]: { ...fileMap, [gapKey]: nextGap },
        };
      });
    },
    [],
  );

  // Single pinned header when the top visible row belongs to a file whose header scrolled out of view.
  const pinnedHeader = useMemo(() => {
    const first = virtualItems[0];
    if (!first) return null;
    const row = rows[first.index];
    if (!row) return null;
    const hdrIdx = fileHeaderIndexByPath.get(row.filePath);
    if (hdrIdx === undefined || first.index <= hdrIdx) return null;
    const hdrRow = rows[hdrIdx];
    if (hdrRow?.kind !== "file-header" || !hdrRow.expanded) {
      return null;
    }
    return hdrRow;
  }, [virtualItems, rows, fileHeaderIndexByPath]);

  const handlePinnedToggle = useCallback(
    (filePath: string, additive?: boolean) => {
      const hdrIdx = fileHeaderIndexByPath.get(filePath);
      onToggleExpand(filePath, additive);
      if (hdrIdx !== undefined) {
        virtualizer.scrollToIndex(hdrIdx, { align: "start" });
      }
    },
    [fileHeaderIndexByPath, onToggleExpand, virtualizer],
  );

  // Explicit pixel minWidth avoids costly `w-max` intrinsic width layout across rows while keeping horizontal scroll smooth.
  const canvasMinWidth =
    maxLineChars > 60 ? `${Math.min(maxLineChars, 260) * 7.4 + 88}px` : "100%";

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {pinnedHeader && (
        <div className="z-20 shrink-0">
          <FileHeaderBar
            filePath={pinnedHeader.filePath}
            cwd={cwd}
            file={pinnedHeader.file}
            additions={pinnedHeader.additions}
            deletions={pinnedHeader.deletions}
            expanded={pinnedHeader.expanded}
            highlighted={pinnedHeader.highlighted}
            pinned
            stagedOnly={stagedOnly}
            busy={busyFilePath === pinnedHeader.filePath}
            onToggleExpand={handlePinnedToggle}
            onStageFile={onStageFile}
            onUnstageFile={onUnstageFile}
            onDiscardFile={onDiscardFile}
          />
        </div>
      )}

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-auto px-3 py-3"
      >
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            minWidth: canvasMinWidth,
            width: "100%",
            position: "relative",
          }}
        >
          {virtualItems.map((vItem) => {
            const row = rows[vItem.index];
            if (!row) return null;
            const needsMeasure =
              row.kind === "comments" || row.kind === "draft";

            return (
              <div
                key={row.key}
                data-index={vItem.index}
                ref={needsMeasure ? virtualizer.measureElement : undefined}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vItem.start}px)`,
                }}
              >
                {row.kind === "file-header" ? (
                  <div className={row.isFirst ? "" : "pt-3"}>
                    <div
                      style={stickyWidthStyle}
                      className="sticky left-0 w-full"
                    >
                      <FileHeaderBar
                        filePath={row.filePath}
                        cwd={cwd}
                        file={row.file}
                        additions={row.additions}
                        deletions={row.deletions}
                        expanded={row.expanded}
                        highlighted={row.highlighted}
                        stagedOnly={stagedOnly}
                        busy={busyFilePath === row.filePath}
                        onToggleExpand={onToggleExpand}
                        onStageFile={onStageFile}
                        onUnstageFile={onUnstageFile}
                        onDiscardFile={onDiscardFile}
                      />
                    </div>
                  </div>
                ) : row.kind === "empty" ? (
                  <div
                    className={cn(
                      "border-x bg-[var(--code-bg)]",
                      row.highlighted
                        ? "border-[var(--brand)]"
                        : "border-[var(--border)]",
                    )}
                  >
                    <div
                      style={stickyWidthStyle}
                      className="sticky left-0 px-4 py-5 text-center font-sans text-[12px] text-[var(--fg-subtle)]"
                    >
                      {row.loading
                        ? t("inspector.loadingFile")
                        : t("inspector.noDiffContent")}
                    </div>
                  </div>
                ) : row.kind === "card-end" ? (
                  <div
                    className={cn(
                      "h-1.5 rounded-b-xl border-x border-b bg-[var(--code-bg)]",
                      row.highlighted
                        ? "border-[var(--brand)]"
                        : "border-[var(--border)]",
                    )}
                  />
                ) : row.kind === "gap" ? (
                  <div
                    className={cn(
                      "border-x bg-[var(--code-bg)]",
                      row.highlighted
                        ? "border-[var(--brand)]"
                        : "border-[var(--border)]",
                    )}
                  >
                    <div
                      style={stickyWidthStyle}
                      className={cn(
                        "sticky left-0 flex h-7 items-center justify-center gap-1.5 bg-[var(--surface)] px-3 font-sans select-none",
                        row.position === "top"
                          ? "border-b border-[var(--border)]"
                          : row.position === "bottom"
                            ? "border-t border-[var(--border)]"
                            : "border-y border-[var(--border)]",
                      )}
                    >
                      {row.canExpand ? (
                        <button
                          type="button"
                          onClick={() =>
                            revealGap(
                              row.filePath,
                              row.spec.key,
                              "all",
                              row.total,
                            )
                          }
                          className="ui-row inline-flex h-5 cursor-pointer items-center rounded-[5px] px-2 text-[11px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] tabular-nums"
                        >
                          {t("inspector.moreLines", {
                            count: row.hiddenCount,
                          })}
                        </button>
                      ) : (
                        <span className="inline-flex h-5 items-center px-2 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                          {t("inspector.moreLines", {
                            count: row.hiddenCount,
                          })}
                        </span>
                      )}

                      {row.canExpand && row.hiddenCount > 10 && (
                        <div className="inline-flex items-center gap-0.5 text-[var(--fg-subtle)]">
                          <span aria-hidden="true">·</span>
                          {row.spec.hasAbove && (
                            <button
                              type="button"
                              onClick={() =>
                                revealGap(
                                  row.filePath,
                                  row.spec.key,
                                  "top10",
                                  row.total,
                                )
                              }
                              className="ui-row inline-flex h-5 cursor-pointer items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] tabular-nums"
                            >
                              ↓ +10
                            </button>
                          )}
                          {row.spec.hasBelow && (
                            <button
                              type="button"
                              onClick={() =>
                                revealGap(
                                  row.filePath,
                                  row.spec.key,
                                  "bottom10",
                                  row.total,
                                )
                              }
                              className="ui-row inline-flex h-5 cursor-pointer items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] tabular-nums"
                            >
                              ↑ +10
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ) : row.kind === "comments" ? (
                  <div
                    className={cn(
                      "border-x bg-[var(--code-bg)]",
                      row.highlighted
                        ? "border-[var(--brand)]"
                        : "border-[var(--border)]",
                    )}
                  >
                    <div
                      style={stickyWidthStyle}
                      className="sticky left-0 divide-y divide-[var(--border)] border-y border-[var(--border)] bg-[var(--bg-sidebar)] px-3.5 py-1.5 font-sans"
                    >
                      {row.comments.map((c) => (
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
                                {row.filePath}:{c.lineNumber}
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
                  </div>
                ) : row.kind === "draft" ? (
                  <VirtualDraftRow
                    baseName={row.baseName}
                    filePath={row.filePath}
                    line={row.line}
                    lineNumber={row.lineNumber}
                    highlighted={row.highlighted}
                    stickyWidthStyle={stickyWidthStyle}
                    onCancel={handleCancelDraft}
                    onAddComment={onAddComment}
                    onSendImmediateComment={onSendImmediateComment}
                  />
                ) : (
                  (() => {
                    let lezerToks: readonly LezerTokenSpan[] | undefined;
                    let shikiToks: readonly HighlightTokenSpan[] | undefined;
                    if (row.isContextReveal) {
                      const full = getContextFileTokens(row.filePath);
                      lezerToks =
                        row.contextLineIndex !== undefined
                          ? full?.[row.contextLineIndex]
                          : undefined;
                    } else {
                      const toks = getHunkTokens(row.filePath, row.hunkIndex);
                      lezerToks = toks.lezer?.[row.lineIndexInHunk];
                      shikiToks = toks.shiki?.[row.lineIndexInHunk];
                    }
                    return (
                      <VirtualCodeLineRow
                        baseName={row.baseName}
                        filePath={row.filePath}
                        line={row.line}
                        lineKey={row.lineKey}
                        highlighted={row.highlighted}
                        lezerTokens={lezerToks}
                        shikiTokens={shikiToks}
                        isDraftOpen={row.hasDraftOpen}
                        canComment={Boolean(onAddComment)}
                        onToggleDraft={
                          onAddComment ? handleToggleDraft : undefined
                        }
                      />
                    );
                  })()
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});
