import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  FileCode2,
  GitCommitHorizontal,
  Globe,
  ListTodo,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { OpenSkillRequest } from "../lib/capabilities-client.ts";
import { cn } from "../lib/cn.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import { requestComposerDraft } from "../lib/composer-focus.ts";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import {
  commitGitChanges,
  discardGitChanges,
  fetchGitDiff,
  invalidateWorkspaceFileCache,
  parseUnifiedDiff,
  stageGitChanges,
  synthesizeDiffFromToolCalls,
  unstageGitChanges,
  type GitDiffFileEntry,
  type GitDiffResult,
  type OpenFileRequest,
  type ParsedFileDiff,
  type ReviewView,
} from "../lib/diff-parser.ts";
import { INSPECTOR_DEFAULT } from "../lib/split-layout.ts";
import { PanelResizeHandle } from "./PanelResizeHandle.tsx";
import { findRootParentSession } from "../lib/session-id-search.ts";
import { buildSessionOverview } from "../lib/session-overview.ts";
import { parseTaskUsage, type TaskUsage } from "../lib/task-usage.ts";
import {
  computeTurnFileStats,
  lookupFileStat,
  toWorkspaceRelativePath,
} from "../lib/tool-display.ts";
import { useDelayedLoading } from "../lib/use-ui-motion.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import { useProjectsStore } from "../store/projects-store.ts";
import { draftScopeFor, useDraftList } from "../lib/composer-drafts.ts";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
  type ChatMessage,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import {
  splitFileDisplay,
} from "./DiffViewer.tsx";
import type { LineReviewComment } from "../lib/draft-items.ts";
import {
  VirtualizedDiffStream,
  type VirtualizedDiffStreamHandle,
} from "./VirtualizedDiffStream.tsx";
import { PluginAppIcon, PluginPageView } from "./PluginPageView.tsx";
import { SkillInspectorViewer } from "./SkillInspectorViewer.tsx";
import { WorkspaceFileViewer } from "./WorkspaceFileViewer.tsx";
import { CommitHistoryView } from "./inspector/CommitHistoryView.tsx";
import { SessionOverview } from "./inspector/SessionOverview.tsx";
import { BrowserInspectorView } from "./browser/BrowserInspectorView.tsx";
import { IssueBoardView } from "./issues/IssueBoardView.tsx";
import { useCommandAllowed } from "../lib/use-command-allowed.ts";
import { useBrowserStore } from "../store/browser-store.ts";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { FileTypeIcon } from "./ui/file-type-icon.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { CodeSkeleton } from "./ui/skeleton.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { formatUserError } from "../lib/humanize-error.ts";

export interface InspectorPanelProps {
  readonly open: boolean;
  readonly width: number;
  readonly maxWidth: number;
  readonly overlay: boolean;
  readonly expandTarget: number | null;
  readonly initialFilePath?: string | null;
  readonly reviewRequestNonce?: number;
  /** View asked for by the latest review request. */
  readonly reviewRequestView?: ReviewView;
  readonly overviewRequestNonce?: number;
  readonly onClearInitialFile?: () => void;
  readonly openFileRequest?: OpenFileRequest | null;
  readonly onClearOpenFileRequest?: () => void;
  readonly openSkillRequest?: OpenSkillRequest | null;
  readonly onClearOpenSkillRequest?: () => void;
  readonly openPluginPageId?: string | null;
  readonly pluginPageRequestNonce?: number;
  readonly onActivePluginPageChange?: (pageId: string | null) => void;
  readonly issuesRequestNonce?: number;
  readonly onIssuesTabActiveChange?: (active: boolean) => void;
  readonly onClose: () => void;
  readonly viewMemory?: { current: InspectorViewMemory | null };
}

/** What the panel was showing, so a remount can put it back. */
export interface InspectorViewMemory {
  readonly sessionId: string | null | undefined;
  readonly tab: InspectorTab;
  readonly openFiles: readonly OpenFileRequest[];
  readonly openSkills: readonly OpenSkillRequest[];
  readonly reviewView: ReviewView;
  readonly browserNonce: number;
}

export type InspectorTab =
  | "review"
  | "activity"
  | "browser"
  | "issues"
  | `plugin:${string}`
  | `file:${string}`
  | `skill:${string}`;

export function resolveInitialInspectorTab(options: {
  readonly browserOpenRequestNonce?: number;
  readonly openPluginPageId?: string | null;
  readonly pluginPageRequestNonce?: number;
  readonly issuesRequestNonce?: number;
  readonly reviewRequestNonce?: number;
  readonly openSkillRequest?: OpenSkillRequest | null;
  readonly openFileRequest?: OpenFileRequest | null;
  readonly effectiveCwd: string;
}): InspectorTab {
  if ((options.issuesRequestNonce ?? 0) > 0) {
    return "issues";
  }
  if (options.openPluginPageId && (options.pluginPageRequestNonce ?? 0) > 0) {
    return `plugin:${options.openPluginPageId}`;
  }
  if ((options.reviewRequestNonce ?? 0) > 0) {
    return "review";
  }
  if (options.openSkillRequest) {
    return `skill:${options.openSkillRequest.name}`;
  }
  if (options.openFileRequest) {
    return `file:${toWorkspaceRelativePath(options.openFileRequest.path, options.effectiveCwd)}`;
  }
  if ((options.browserOpenRequestNonce ?? 0) > 0) {
    return "browser";
  }
  return "activity";
}

const EMPTY_MESSAGES: readonly ChatMessage[] = [];
const EMPTY_SESSIONS: readonly import("../store/session-store.ts").SessionSummary[] = [];
const EMPTY_MODEL_ENTRIES: readonly import("../store/session-store.ts").DesktopModelEntry[] = [];

const AUTO_COLLAPSE_LOCKFILES = new Set([
  "cargo.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "composer.lock",
  "gemfile.lock",
  "poetry.lock",
  "go.sum",
]);

const MAX_INITIAL_EXPANDED_FILES = 6;
const MAX_INITIAL_EXPANDED_LINES = 500;
const SINGLE_FILE_AUTO_COLLAPSE_LINES = 300;

function isGeneratedOrLockfile(filePath: string): boolean {
  const base = (filePath.split("/").pop() ?? filePath).toLowerCase();
  if (AUTO_COLLAPSE_LOCKFILES.has(base)) return true;
  return (
    base.endsWith(".min.js") ||
    base.endsWith(".min.css") ||
    base.endsWith(".map")
  );
}

/**
 * Computes which files should start collapsed when a diff loads so opening the
 * Review pane on large multi-file changes stays instant instead of mounting
 * thousands of syntax-highlighted DOM rows at once.
 */
export function computeInitialCollapsedFiles(
  files: readonly GitDiffFileEntry[],
  parsedByFile?: ReadonlyMap<string, ParsedFileDiff>,
): ReadonlySet<string> {
  const collapsed = new Set<string>();
  if (files.length === 0) return collapsed;

  let expandedCount = 0;
  let expandedLines = 0;
  let firstNonGenerated: string | null = null;

  for (const file of files) {
    const generated = isGeneratedOrLockfile(file.path);
    if (!generated && firstNonGenerated === null) {
      firstNonGenerated = file.path;
    }

    const parsed = parsedByFile?.get(file.path);
    const diffLineCount = parsed
      ? (parsed.hunks ?? []).reduce((sum, h) => sum + h.lines.length, 0)
      : file.additions + file.deletions;

    const shouldCollapse =
      generated ||
      (files.length > 1 && diffLineCount > SINGLE_FILE_AUTO_COLLAPSE_LINES) ||
      expandedCount >= MAX_INITIAL_EXPANDED_FILES ||
      (expandedCount > 0 &&
        expandedLines + diffLineCount > MAX_INITIAL_EXPANDED_LINES);

    if (shouldCollapse) {
      collapsed.add(file.path);
    } else {
      expandedCount++;
      expandedLines += Math.max(1, diffLineCount);
    }
  }

  // Always keep at least one primary file expanded so the review pane is immediately useful.
  if (expandedCount === 0) {
    const primary = firstNonGenerated ?? files[0]?.path;
    if (primary) {
      collapsed.delete(primary);
    }
  }

  return collapsed;
}

export function buildSingleFileFocusOverrides(
  targetPath: string,
  files: readonly Pick<GitDiffFileEntry, "path">[],
): {
  readonly matchedPath: string;
  readonly matchedInList: boolean;
  readonly overrides: Record<string, boolean>;
} {
  const matchedPath =
    files.find(
      (f) =>
        f.path === targetPath ||
        targetPath.endsWith(`/${f.path}`) ||
        f.path.endsWith(`/${targetPath}`),
    )?.path ?? targetPath;

  const overrides: Record<string, boolean> = {};
  for (const f of files) {
    overrides[f.path] = f.path !== matchedPath;
  }
  overrides[matchedPath] = false;
  return {
    matchedPath,
    matchedInList: files.some((f) => f.path === matchedPath),
    overrides,
  };
}

const BLOCKING_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], .cm-panel.cm-search';

/**
 * Determines whether a global Escape keydown should close the right Inspector
 * panel. Yields to IME composition, already-handled child Escape actions
 * (trigger menus, running-turn abort, review comment drafts, search panels),
 * any open modal/dialog/popover/menu, active drag resizes, and form inputs.
 */
export function shouldCloseInspectorOnEscape(
  e: Pick<
    KeyboardEvent,
    | "key"
    | "defaultPrevented"
    | "isComposing"
    | "keyCode"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "shiftKey"
  >,
  options?: {
    readonly isDragging?: boolean;
    readonly hasBlockingOverlay?: boolean;
    readonly activeElement?: Element | null;
  },
): boolean {
  if (e.key !== "Escape") return false;
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  if (options?.isDragging) return false;

  const hasOverlay =
    options?.hasBlockingOverlay ??
    (typeof document !== "undefined" &&
      document.querySelector(BLOCKING_OVERLAY_SELECTOR) !== null);
  if (hasOverlay) return false;

  const active =
    options?.activeElement !== undefined
      ? options.activeElement
      : typeof document !== "undefined"
        ? document.activeElement
        : null;
  if (active && typeof (active as HTMLElement).tagName === "string") {
    const tag = active.tagName.toUpperCase();
    if (
      tag === "INPUT" ||
      tag === "SELECT" ||
      (tag === "TEXTAREA" &&
        Boolean(active.closest?.('[data-inspector-panel="true"]'))) ||
      (active as HTMLElement).isContentEditable ||
      active.getAttribute?.("contenteditable") === "true"
    ) {
      return false;
    }
  }

  return true;
}

function formatReviewCommentsDraft(
  header: string,
  items: readonly LineReviewComment[],
): string {
  if (items.length === 1) {
    const c = items[0]!;
    const snippet = c.lineContent.trim();
    return snippet
      ? `@${c.filePath}:${c.lineNumber}\n> \`${snippet.slice(0, 140)}\`\n\n${c.comment}`
      : `@${c.filePath}:${c.lineNumber} ${c.comment}`;
  }
  const blocks = items.map((c, idx) => {
    const snippet = c.lineContent.trim();
    const quote = snippet ? ` (\`${snippet.slice(0, 96)}\`)` : "";
    return `${idx + 1}. @${c.filePath}:${c.lineNumber}${quote}\n   ${c.comment}`;
  });
  return `${header}\n\n${blocks.join("\n\n")}`;
}

export const InspectorPanel = memo(function InspectorPanel({
  open,
  width,
  maxWidth,
  overlay,
  expandTarget,
  initialFilePath,
  reviewRequestNonce = 0,
  reviewRequestView = "changes",
  overviewRequestNonce = 0,
  onClearInitialFile,
  openFileRequest,
  onClearOpenFileRequest,
  openSkillRequest,
  onClearOpenSkillRequest,
  openPluginPageId,
  pluginPageRequestNonce = 0,
  onActivePluginPageChange,
  issuesRequestNonce = 0,
  onIssuesTabActiveChange,
  onClose,
  viewMemory,
}: InspectorPanelProps) {
  const { t } = useTranslation();

  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [willCollapse, setWillCollapse] = useState(false);

  // Close right sidebar on Escape (both docked and overlay modes) only when no
  // higher-priority overlay, IME, form input, or child handler owns Escape.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        shouldCloseInspectorOnEscape(e, {
          isDragging: dragWidth !== null,
        })
      ) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, dragWidth, onClose]);

  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessions = useSessionStore((s) => (open ? s.sessions : EMPTY_SESSIONS));
  const messages = useSessionStore((s) =>
    open && s.activeSessionId
      ? (s.messagesBySession[s.activeSessionId] ?? EMPTY_MESSAGES)
      : EMPTY_MESSAGES,
  );
  const descendantSessionIds = useMemo(() => {
    if (!open || !activeSessionId) return [];
    const childrenByParent = new Map<string, string[]>();
    for (const s of sessions) {
      if (!s.parentSessionId) continue;
      let bucket = childrenByParent.get(s.parentSessionId);
      if (!bucket) {
        bucket = [];
        childrenByParent.set(s.parentSessionId, bucket);
      }
      bucket.push(s.id);
    }
    const childIds: string[] = [];
    const seen = new Set<string>([activeSessionId]);
    const queue: string[] = [activeSessionId];
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head]!;
      const children = childrenByParent.get(cur);
      if (!children) continue;
      for (const cid of children) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        childIds.push(cid);
        queue.push(cid);
      }
    }
    return childIds;
  }, [open, activeSessionId, sessions]);

  // Subscribe only to messages of descendant sessions (not the entire messagesBySession map)
  // so unrelated background sessions streaming at 30fps never re-render InspectorPanel.
  const prevDescendantMsgsRef = useRef<readonly (readonly ChatMessage[] | undefined)[]>([]);
  const descendantMessageLists = useSessionStore((s) => {
    if (!open || descendantSessionIds.length === 0) {
      if (prevDescendantMsgsRef.current.length === 0) {
        return prevDescendantMsgsRef.current;
      }
      const empty: readonly (readonly ChatMessage[] | undefined)[] = [];
      prevDescendantMsgsRef.current = empty;
      return empty;
    }
    const prev = prevDescendantMsgsRef.current;
    let changed = prev.length !== descendantSessionIds.length;
    if (!changed) {
      for (let i = 0; i < descendantSessionIds.length; i++) {
        if (prev[i] !== s.messagesBySession[descendantSessionIds[i]!]) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) {
      return prev;
    }
    const next = descendantSessionIds.map((cid) => s.messagesBySession[cid]);
    prevDescendantMsgsRef.current = next;
    return next;
  });
  const fallbackCwd = useSessionStore((s) => s.cwd);
  const modelEntries = useSessionStore((s) =>
    open ? s.modelEntries : EMPTY_MODEL_ENTRIES,
  );
  const selectSession = useSessionStore((s) => s.selectSession);
  const totalUsage = useSessionStore((s) => s.usage);
  const activeSessionUsage = useSessionStore((s) =>
    open && s.activeSessionId ? s.usageBySession[s.activeSessionId] : undefined,
  );

  const activeProject = useProjectsStore((s) =>
    s.projects.find((p) => p.id === s.activeProjectId),
  );

  const activeSession = useSessionStore((s) =>
    open && s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const effectiveCwd = activeSession?.cwd ?? activeProject?.path ?? fallbackCwd;

  const usage = activeSessionId
    ? (activeSessionUsage ?? {
        inputTokens: 0,
        outputTokens: 0,
        cost: 0,
      })
    : totalUsage;

  const [taskUsage, setTaskUsage] = useState<TaskUsage | null>(null);
  const [restored] = useState(() => {
    const memory = viewMemory?.current;
    return memory && memory.sessionId === useSessionStore.getState().activeSessionId
      ? memory
      : null;
  });
  const [tab, setTab] = useState<InspectorTab>(() => {
    if (restored) {
      // A browser open requested meanwhile (profile sign-in from Settings) wins.
      return restored.browserNonce === useBrowserStore.getState().explicitOpenRequestNonce
        ? restored.tab
        : "browser";
    }
    return resolveInitialInspectorTab({
      browserOpenRequestNonce: useBrowserStore.getState().explicitOpenRequestNonce,
      openPluginPageId,
      pluginPageRequestNonce,
      issuesRequestNonce,
      reviewRequestNonce,
      openSkillRequest,
      openFileRequest,
      effectiveCwd,
    });
  });

  const scopedMessages = useMemo(() => {
    if (!open || !activeSessionId) return EMPTY_MESSAGES;
    if (descendantMessageLists.length === 0) return messages;
    const combined: ChatMessage[] = [...messages];
    for (const childMsgs of descendantMessageLists) {
      if (childMsgs && childMsgs.length > 0) {
        combined.push(...childMsgs);
      }
    }
    return combined;
  }, [open, activeSessionId, descendantMessageLists, messages]);

  // Preserve referential identity for changedFiles & toolCalls across pure
  // streaming `text.delta` updates so 2D diff stats & review memos stay idle.
  const prevChangedFilesRef = useRef<readonly string[]>([]);
  const sessionChangedFiles = useMemo(() => {
    if (!open) return [];
    const next = Array.from(
      new Set(
        scopedMessages.flatMap((m) =>
          m.changedFiles.map((f) => toWorkspaceRelativePath(f, effectiveCwd)),
        ),
      ),
    );
    const prev = prevChangedFilesRef.current;
    if (
      prev.length === next.length &&
      prev.every((v, idx) => v === next[idx])
    ) {
      return prev;
    }
    prevChangedFilesRef.current = next;
    return next;
  }, [open, scopedMessages, effectiveCwd]);

  const prevToolCallsRef = useRef<readonly ChatMessage["toolCalls"][number][]>([]);
  const scopedToolCalls = useMemo(() => {
    if (!open) return [];
    const next = scopedMessages.flatMap((m) => m.toolCalls);
    const prev = prevToolCallsRef.current;
    if (
      prev.length === next.length &&
      prev.every((v, idx) => v === next[idx])
    ) {
      return prev;
    }
    prevToolCallsRef.current = next;
    return next;
  }, [open, scopedMessages]);

  const toolStatsMap = useMemo(
    () => computeTurnFileStats(scopedToolCalls),
    [scopedToolCalls],
  );
  const sessionOverview = useMemo(
    () =>
      open && tab === "activity"
        ? buildSessionOverview({
            activeSession,
            sessions,
            messages,
            scopedMessages,
            sessionChangedFiles,
            toolStatsMap,
            sessionUsage: usage,
            modelEntries,
            effectiveCwd,
          })
        : null,
    [
      open,
      tab,
      activeSession,
      sessions,
      messages,
      scopedMessages,
      sessionChangedFiles,
      toolStatsMap,
      usage,
      modelEntries,
      effectiveCwd,
    ],
  );

  // Whole-task consumption (lead + descendant subagent sessions). When viewing
  // a subagent session, query against the root lead session so the breakdown
  // stays visible and allows jumping back to lead or switching sibling agents.
  const rootParentSession = useMemo(
    () => (activeSession ? findRootParentSession(activeSession, sessions) : null),
    [activeSession, sessions],
  );
  const parentSessionId =
    rootParentSession?.id ?? activeSession?.parentSessionId ?? null;
  const parentSessionTitle = rootParentSession?.title?.trim() || undefined;
  const taskRootSessionId = parentSessionId ?? activeSessionId;
  const hasTaskTree =
    descendantSessionIds.length > 0 || Boolean(parentSessionId);
  useEffect(() => {
    if (!open || tab !== "activity" || !taskRootSessionId || !hasTaskTree) {
      setTaskUsage(null);
      return;
    }
    setTaskUsage((prev) =>
      prev && prev.sessionId === taskRootSessionId ? prev : null,
    );
    let cancelled = false;
    let inFlight = false;
    const load = () => {
      if (inFlight) return;
      inFlight = true;
      void getCoreClient()
        .query<{ sessionId: string }, unknown>({
          name: "session.taskUsage",
          params: { sessionId: taskRootSessionId },
        })
        .then((res) => {
          if (!cancelled) setTaskUsage(parseTaskUsage(res));
        })
        .catch(() => {
          if (!cancelled) setTaskUsage(null);
        })
        .finally(() => {
          inFlight = false;
        });
    };
    load();
    const timer = window.setInterval(load, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, tab, taskRootSessionId, hasTaskTree]);

  const pluginPages = usePluginAppsStore((s) => s.pages);
  const canListIssues = useCommandAllowed("issue.list");
  const projectPluginPages = useMemo(
    () => pluginPages.filter((p) => p.scope === "project"),
    [pluginPages],
  );

  useEffect(() => {
    onActivePluginPageChange?.(
      tab.startsWith("plugin:") ? tab.slice("plugin:".length) : null,
    );
  }, [tab, onActivePluginPageChange]);

  useEffect(() => {
    onIssuesTabActiveChange?.(tab === "issues");
  }, [tab, onIssuesTabActiveChange]);

  useEffect(() => {
    if (tab.startsWith("plugin:")) {
      const pid = tab.slice("plugin:".length);
      if (!projectPluginPages.some((p) => p.id === pid)) {
        setTab("activity");
      }
    }
  }, [tab, projectPluginPages]);
  const [openFiles, setOpenFiles] = useState<readonly OpenFileRequest[]>(() =>
    restored
      ? restored.openFiles
      : openFileRequest
      ? [
          {
            ...openFileRequest,
            path: toWorkspaceRelativePath(openFileRequest.path, effectiveCwd),
          },
        ]
      : [],
  );
  const [openSkills, setOpenSkills] = useState<readonly OpenSkillRequest[]>(() =>
    restored ? restored.openSkills : openSkillRequest ? [openSkillRequest] : [],
  );
  const [stagedOnly, setStagedOnly] = useState(false);
  const [reviewView, setReviewView] = useState<ReviewView>(() =>
    restored ? restored.reviewView : reviewRequestNonce > 0 ? reviewRequestView : "changes",
  );
  const [gitRefreshSeq, setGitRefreshSeq] = useState(0);
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [collapseOverrides, setCollapseOverrides] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [highlightedFile, setHighlightedFile] = useState<string | null>(null);
  const [reviewComments, setReviewComments] = useDraftList(
    draftScopeFor(
      activeSessionId && !isDraftSessionId(activeSessionId) ? activeSessionId : null,
      effectiveCwd,
    ),
    "comments",
  );
  const [busyFilePath, setBusyFilePath] = useState<string | null>(null);
  const [discardTargetPath, setDiscardTargetPath] = useState<string | null>(
    null,
  );
  const [commitMessage, setCommitMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [gitActionNotice, setGitActionNotice] = useState<{
    readonly tone: "ok" | "err";
    readonly text: string;
  } | null>(null);

  const streamRef = useRef<VirtualizedDiffStreamHandle>(null);
  const commentSeqRef = useRef(0);
  const pendingJumpRef = useRef<string | null>(null);
  const prevReviewRequestNonceRef = useRef(reviewRequestNonce);
  const prevSessionIdRef = useRef(activeSessionId);
  const lastPluginPageNonceRef = useRef(pluginPageRequestNonce);
  const lastIssuesNonceRef = useRef(issuesRequestNonce);
  const browserTabs = useBrowserStore((s) => s.tabs);
  const browserUnreadIds = useBrowserStore((s) => s.unreadActivityTabIds);
  const browserExplicitOpenNonce = useBrowserStore((s) => s.explicitOpenRequestNonce);
  const markBrowserTabSeen = useBrowserStore((s) => s.markTabSeen);
  const lastBrowserExplicitNonceRef = useRef(browserExplicitOpenNonce);
  const lastOverviewNonceRef = useRef(restored ? overviewRequestNonce : 0);

  useEffect(() => {
    if (!open || !viewMemory) return;
    viewMemory.current = {
      sessionId: activeSessionId,
      tab,
      openFiles,
      openSkills,
      reviewView,
      browserNonce: browserExplicitOpenNonce,
    };
  }, [open, viewMemory, activeSessionId, tab, openFiles, openSkills, reviewView, browserExplicitOpenNonce]);

  // Reset per-session review state when switching sessions (skip initial mount
  // so opening the Inspector directly to a plugin page / file / skill / diff is
  // never overwritten back to the default "activity" tab).
  useEffect(() => {
    if (prevSessionIdRef.current === activeSessionId) return;
    prevSessionIdRef.current = activeSessionId;
    pendingJumpRef.current = null;
    setCollapseOverrides({});
    setHighlightedFile(null);
    setReviewView("changes");
    setOpenFiles([]);
    setOpenSkills([]);
    setTab("activity");
  }, [activeSessionId]);

  useEffect(() => {
    if (
      openPluginPageId &&
      pluginPageRequestNonce > 0 &&
      pluginPageRequestNonce !== lastPluginPageNonceRef.current
    ) {
      lastPluginPageNonceRef.current = pluginPageRequestNonce;
      setTab(`plugin:${openPluginPageId}`);
    }
  }, [openPluginPageId, pluginPageRequestNonce]);

  useEffect(() => {
    if (
      issuesRequestNonce > 0 &&
      issuesRequestNonce !== lastIssuesNonceRef.current
    ) {
      lastIssuesNonceRef.current = issuesRequestNonce;
      setTab("issues");
    }
  }, [issuesRequestNonce]);

  useEffect(() => {
    setCollapseOverrides({});
  }, [stagedOnly]);

  useEffect(() => {
    if (reviewRequestNonce > 0 && reviewRequestNonce !== prevReviewRequestNonceRef.current) {
      prevReviewRequestNonceRef.current = reviewRequestNonce;
      setTab("review");
      setReviewView(reviewRequestView);
      // When opening overall "Review changes" (`requestOpenDiff()` without a specific file),
      // clear single-file focus overrides so the multi-file overview opens naturally.
      if (!initialFilePath) {
        pendingJumpRef.current = null;
        setCollapseOverrides({});
      }
    }
  }, [reviewRequestNonce, reviewRequestView, initialFilePath]);

  useEffect(() => {
    if (overviewRequestNonce > 0 && overviewRequestNonce !== lastOverviewNonceRef.current) {
      lastOverviewNonceRef.current = overviewRequestNonce;
      setTab("activity");
    }
  }, [overviewRequestNonce]);

  useEffect(() => {
    if (!openFileRequest) return;
    const normKey = toWorkspaceRelativePath(openFileRequest.path, effectiveCwd);
    const entry: OpenFileRequest = {
      ...openFileRequest,
      path: openFileRequest.path,
    };
    setOpenFiles((prev) => {
      const idx = prev.findIndex(
        (f) => toWorkspaceRelativePath(f.path, effectiveCwd) === normKey,
      );
      if (idx !== -1) {
        const copy = [...prev];
        copy[idx] = entry;
        return copy;
      }
      const next = [...prev, entry];
      return next.length > 8 ? next.slice(next.length - 8) : next;
    });
    setTab(`file:${normKey}`);
    onClearOpenFileRequest?.();
  }, [openFileRequest, effectiveCwd, onClearOpenFileRequest]);

  useEffect(() => {
    if (!openSkillRequest) return;
    setOpenSkills((prev) => {
      const idx = prev.findIndex((s) => s.name === openSkillRequest.name);
      if (idx !== -1) {
        const copy = [...prev];
        copy[idx] = openSkillRequest;
        return copy;
      }
      const next = [...prev, openSkillRequest];
      return next.length > 8 ? next.slice(next.length - 8) : next;
    });
    setTab(`skill:${openSkillRequest.name}`);
    onClearOpenSkillRequest?.();
  }, [openSkillRequest, onClearOpenSkillRequest]);

  const closeSkillTab = useCallback(
    (skillName: string) => {
      const idx = openSkills.findIndex((s) => s.name === skillName);
      const next = openSkills.filter((s) => s.name !== skillName);
      setOpenSkills(next);
      if (tab === `skill:${skillName}`) {
        const fallback = next[Math.min(Math.max(0, idx), next.length - 1)];
        setTab(fallback ? `skill:${fallback.name}` : "activity");
      }
    },
    [openSkills, tab],
  );

  const inlineOpenSeqRef = useRef(0);
  const openFileInline = useCallback(
    (req: OpenFileRequest) => {
      const normKey = toWorkspaceRelativePath(req.path, effectiveCwd);
      // Negative so it never equals a nonce from `requestOpenFile`; a repeated click lands again.
      inlineOpenSeqRef.current -= 1;
      const entry: OpenFileRequest = {
        ...req,
        path: normKey,
        nonce: inlineOpenSeqRef.current,
      };
      setOpenFiles((prev) => {
        const idx = prev.findIndex(
          (f) => toWorkspaceRelativePath(f.path, effectiveCwd) === normKey,
        );
        if (idx !== -1) {
          const copy = [...prev];
          copy[idx] = entry;
          return copy;
        }
        const next = [...prev, entry];
        return next.length > 8 ? next.slice(next.length - 8) : next;
      });
      setTab(`file:${normKey}`);
    },
    [effectiveCwd],
  );

  const closeFileTab = useCallback(
    (normKey: string) => {
      const idx = openFiles.findIndex(
        (f) => toWorkspaceRelativePath(f.path, effectiveCwd) === normKey,
      );
      const next = openFiles.filter(
        (f) => toWorkspaceRelativePath(f.path, effectiveCwd) !== normKey,
      );
      setOpenFiles(next);
      if (tab === `file:${normKey}`) {
        const fallback = next[Math.min(Math.max(0, idx), next.length - 1)];
        setTab(
          fallback
            ? `file:${toWorkspaceRelativePath(fallback.path, effectiveCwd)}`
            : "activity",
        );
      }
    },
    [effectiveCwd, openFiles, tab],
  );

  const tabsListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (tab.startsWith("file:")) {
      const targetKey = tab.slice("file:".length);
      const exists = openFiles.some(
        (f) => toWorkspaceRelativePath(f.path, effectiveCwd) === targetKey,
      );
      if (!exists) {
        setTab("activity");
      }
    } else if (tab.startsWith("skill:")) {
      const targetSkill = tab.slice("skill:".length);
      if (!openSkills.some((s) => s.name === targetSkill)) {
        setTab("activity");
      }
    }
  }, [tab, openFiles, openSkills, effectiveCwd]);

  useEffect(() => {
    if (!open) return;
    const activeEl = tabsListRef.current?.querySelector<HTMLElement>(
      '[role="tab"][data-state="active"]',
    );
    activeEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [open, tab]);

  const duplicateOpenFileBasenames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const fileReq of openFiles) {
      const normKey = toWorkspaceRelativePath(fileReq.path, effectiveCwd);
      const { baseName } = splitFileDisplay(normKey);
      counts.set(baseName, (counts.get(baseName) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [name, c] of counts) {
      if (c > 1) dups.add(name);
    }
    return dups;
  }, [openFiles, effectiveCwd]);

  const loadDiff = useCallback(async () => {
    if (!effectiveCwd || effectiveCwd === ".") {
      setDiffResult(null);
      return;
    }
    setLoadingDiff(true);
    try {
      const res = await fetchGitDiff(effectiveCwd, {
        staged: stagedOnly,
        ...(activeSessionId ? { sessionId: activeSessionId } : {}),
      });
      setDiffResult(res);
    } finally {
      setLoadingDiff(false);
    }
  }, [effectiveCwd, stagedOnly, activeSessionId]);

  /** Working tree changes and commit history refresh together. */
  const refreshGit = useCallback(() => {
    setGitRefreshSeq((n) => n + 1);
    void loadDiff();
  }, [loadDiff]);

  const gitReachable =
    connectionState === "connected" ||
    // Also evaluated during server rendering, where there is no `location`.
    (import.meta.env.DEV &&
      typeof location !== "undefined" &&
      location.search.includes("fixture=demo"));
  const activeStatus = activeSession?.status;
  const changedCount = sessionChangedFiles.length;
  const messageCount = messages.length;
  const prevFileMutationSigRef = useRef(
    `${activeSessionId ?? ""}:${changedCount}`,
  );
  useEffect(() => {
    const nextMutationSig = `${activeSessionId ?? ""}:${changedCount}`;
    if (prevFileMutationSigRef.current !== nextMutationSig) {
      prevFileMutationSigRef.current = nextMutationSig;
      invalidateWorkspaceFileCache();
    }
    if (!open || tab !== "review") {
      return;
    }
    if (!gitReachable) {
      return;
    }
    refreshGit();
  }, [
    open,
    tab,
    activeSessionId,
    gitReachable,
    refreshGit,
    activeStatus,
    changedCount,
    messageCount,
  ]);

  useEffect(() => {
    if (!open || tab !== "review" || connectionState !== "connected") return;
    const unsub = getCoreClient().subscribe<{ cwd?: string }>(
      "git.updated",
      () => {
        invalidateWorkspaceFileCache();
        refreshGit();
      },
    );
    return unsub;
  }, [open, tab, connectionState, refreshGit]);

  useEffect(() => {
    if (!gitActionNotice) return;
    const timer = setTimeout(() => setGitActionNotice(null), 3500);
    return () => clearTimeout(timer);
  }, [gitActionNotice]);

  const hasLiveGitFiles = useMemo(
    () =>
      Boolean(
        diffResult?.isRepo && diffResult.files.some((f) => f.nonGit !== true),
      ),
    [diffResult],
  );
  const hasAnyStagedInList = useMemo(
    () =>
      Boolean(
        diffResult?.isRepo &&
          (stagedOnly
            ? diffResult.files.some((f) => f.nonGit !== true)
            : diffResult.files.some(
                (f) => f.nonGit !== true && f.staged === true,
              )),
      ),
    [diffResult, stagedOnly],
  );
  const hasAnyUnstagedInList = useMemo(
    () =>
      Boolean(
        diffResult?.isRepo &&
          !stagedOnly &&
          diffResult.files.some(
            (f) => f.nonGit !== true && f.unstaged !== false,
          ),
      ),
    [diffResult, stagedOnly],
  );

  const handleStageFile = useCallback(
    async (filePath: string) => {
      if (!effectiveCwd || busyFilePath) return;
      setBusyFilePath(filePath);
      setGitActionNotice(null);
      try {
        await stageGitChanges(effectiveCwd, [filePath]);
        await loadDiff();
      } catch (err: unknown) {
        setGitActionNotice({
          tone: "err",
          text: formatUserError(err, t),
        });
      } finally {
        setBusyFilePath(null);
      }
    },
    [effectiveCwd, busyFilePath, loadDiff],
  );

  const handleUnstageFile = useCallback(
    async (filePath: string) => {
      if (!effectiveCwd || busyFilePath) return;
      setBusyFilePath(filePath);
      setGitActionNotice(null);
      try {
        await unstageGitChanges(effectiveCwd, [filePath]);
        await loadDiff();
      } catch (err: unknown) {
        setGitActionNotice({
          tone: "err",
          text: formatUserError(err, t),
        });
      } finally {
        setBusyFilePath(null);
      }
    },
    [effectiveCwd, busyFilePath, loadDiff],
  );

  const handleStageAll = useCallback(async () => {
    if (!effectiveCwd || busyFilePath) return;
    setBusyFilePath("__all__");
    setGitActionNotice(null);
    try {
      await stageGitChanges(effectiveCwd);
      await loadDiff();
    } catch (err: unknown) {
      setGitActionNotice({
        tone: "err",
        text: formatUserError(err, t),
      });
    } finally {
      setBusyFilePath(null);
    }
  }, [effectiveCwd, busyFilePath, loadDiff]);

  const handleUnstageAll = useCallback(async () => {
    if (!effectiveCwd || busyFilePath) return;
    setBusyFilePath("__all__");
    setGitActionNotice(null);
    try {
      await unstageGitChanges(effectiveCwd);
      await loadDiff();
    } catch (err: unknown) {
      setGitActionNotice({
        tone: "err",
        text: formatUserError(err, t),
      });
    } finally {
      setBusyFilePath(null);
    }
  }, [effectiveCwd, busyFilePath, loadDiff]);

  const handleConfirmDiscard = useCallback(async () => {
    if (!effectiveCwd || !discardTargetPath) return;
    const target = discardTargetPath;
    setBusyFilePath(target);
    setGitActionNotice(null);
    try {
      await discardGitChanges(effectiveCwd, { paths: [target] });
      invalidateWorkspaceFileCache();
      setDiscardTargetPath(null);
      await loadDiff();
    } catch (err: unknown) {
      setGitActionNotice({
        tone: "err",
        text: formatUserError(err, t),
      });
    } finally {
      setBusyFilePath(null);
    }
  }, [effectiveCwd, discardTargetPath, loadDiff]);

  const handleCommit = useCallback(async () => {
    const trimmed = commitMessage.trim();
    if (!effectiveCwd || !trimmed || committing) return;
    setCommitting(true);
    setGitActionNotice(null);
    try {
      const stageAll = !stagedOnly && !hasAnyStagedInList;
      const res = await commitGitChanges(effectiveCwd, {
        message: trimmed,
        stageAll,
      });
      setCommitMessage("");
      invalidateWorkspaceFileCache();
      await loadDiff();
      setGitActionNotice({
        tone: "ok",
        text: t("inspector.committedShort", { sha: res.commit }),
      });
    } catch (err: unknown) {
      setGitActionNotice({
        tone: "err",
        text: formatUserError(err, t),
      });
    } finally {
      setCommitting(false);
    }
  }, [
    commitMessage,
    effectiveCwd,
    committing,
    stagedOnly,
    hasAnyStagedInList,
    loadDiff,
    t,
  ]);

  const isReviewActive = open && tab === "review";

  const parsedByFile = useMemo(() => {
    const map = new Map<string, ParsedFileDiff>();
    if (!isReviewActive || !diffResult?.patch) return map;
    for (const item of parseUnifiedDiff(diffResult.patch)) {
      map.set(item.path, item);
    }
    return map;
  }, [isReviewActive, diffResult?.patch]);

  const fileList: readonly GitDiffFileEntry[] = useMemo(() => {
    if (diffResult?.isRepo && diffResult.files.length > 0) {
      if (stagedOnly || sessionChangedFiles.length === 0) {
        return diffResult.files;
      }
      const extras: GitDiffFileEntry[] = [];
      for (const p of sessionChangedFiles) {
        const alreadyInGit = diffResult.files.some(
          (f) =>
            f.path === p ||
            p.endsWith(`/${f.path}`) ||
            f.path.endsWith(`/${p}`),
        );
        if (alreadyInGit) continue;
        const isOutsideWorkspace = p.startsWith("/") || p.startsWith("~/");
        const isExplicitTarget =
          highlightedFile !== null &&
          (highlightedFile === p ||
            p.endsWith(`/${highlightedFile}`) ||
            highlightedFile.endsWith(`/${p}`));
        if (isOutsideWorkspace || isExplicitTarget || loadingDiff) {
          const stat = lookupFileStat(toolStatsMap, p);
          extras.push({
            path: p,
            status: "untracked",
            additions: stat?.additions ?? 0,
            deletions: stat?.deletions ?? 0,
            staged: false,
            unstaged: false,
            nonGit: true,
          });
        }
      }
      return extras.length > 0 ? [...diffResult.files, ...extras] : diffResult.files;
    }
    if (stagedOnly) {
      return [];
    }
    return sessionChangedFiles.map((p) => {
      const stat = lookupFileStat(toolStatsMap, p);
      return {
        path: p,
        status: "modified" as const,
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        staged: false,
        unstaged: false,
        nonGit: true,
      };
    });
  }, [
    diffResult,
    stagedOnly,
    sessionChangedFiles,
    toolStatsMap,
    highlightedFile,
    loadingDiff,
  ]);

  // Derived initial collapse state applies synchronously on frame 0 (zero mount-all-then-collapse flash).
  const defaultCollapsedFiles = useMemo(
    () => computeInitialCollapsedFiles(fileList, parsedByFile),
    [fileList, parsedByFile],
  );
  const showDiffLoading = useDelayedLoading(
    isReviewActive && loadingDiff && fileList.length === 0,
    300,
    300,
  );

  const isFileCollapsed = useCallback(
    (filePath: string) =>
      collapseOverrides[filePath] ?? defaultCollapsedFiles.has(filePath),
    [collapseOverrides, defaultCollapsedFiles],
  );

  const resolvedDiffsByPath = useMemo(() => {
    const map = new Map<string, ParsedFileDiff | undefined>();
    if (!isReviewActive) return map;
    for (const file of fileList) {
      const filePath = file.path;
      const direct = parsedByFile.get(filePath);
      if (direct) {
        map.set(filePath, direct);
        continue;
      }
      let suffixMatch: ParsedFileDiff | undefined;
      for (const [k, v] of parsedByFile) {
        if (filePath.endsWith(`/${k}`) || k.endsWith(`/${filePath}`)) {
          suffixMatch = v;
          break;
        }
      }
      map.set(
        filePath,
        suffixMatch ??
          synthesizeDiffFromToolCalls(filePath, scopedToolCalls, effectiveCwd),
      );
    }
    return map;
  }, [isReviewActive, fileList, parsedByFile, scopedToolCalls, effectiveCwd]);

  const focusSingleFile = useCallback(
    (targetPath: string, currentFiles: readonly GitDiffFileEntry[]) => {
      const { matchedPath, matchedInList, overrides } =
        buildSingleFileFocusOverrides(targetPath, currentFiles);
      setCollapseOverrides(overrides);
      setHighlightedFile(matchedPath);
      requestAnimationFrame(() => {
        streamRef.current?.scrollToFile(matchedPath);
      });
      return matchedInList;
    },
    [],
  );

  const jumpToFile = useCallback(
    (targetPath: string) => {
      setTab("review");
      setReviewView("changes");
      focusSingleFile(targetPath, fileList);
    },
    [fileList, focusSingleFile],
  );

  useEffect(() => {
    if (!initialFilePath) return;
    setTab("review");
    setReviewView("changes");
    const resolved = focusSingleFile(initialFilePath, fileList);
    pendingJumpRef.current = resolved ? null : initialFilePath;
    onClearInitialFile?.();
  }, [initialFilePath, fileList, focusSingleFile, onClearInitialFile]);

  useEffect(() => {
    if (loadingDiff || !pendingJumpRef.current || fileList.length === 0) return;
    const pending = pendingJumpRef.current;
    pendingJumpRef.current = null;
    focusSingleFile(pending, fileList);
  }, [loadingDiff, fileList, focusSingleFile]);

  useEffect(() => {
    if (!highlightedFile) return;
    const id = setTimeout(() => setHighlightedFile(null), 1800);
    return () => clearTimeout(id);
  }, [highlightedFile]);

  const toggleFileExpand = useCallback(
    (path: string, additive = false) => {
      pendingJumpRef.current = null;
      let expandedSolo = false;
      setCollapseOverrides((prev) => {
        const curCollapsed = prev[path] ?? defaultCollapsedFiles.has(path);
        if (!curCollapsed) {
          return { ...prev, [path]: true };
        }
        if (additive || fileList.length <= 1) {
          return { ...prev, [path]: false };
        }
        expandedSolo = true;
        const next: Record<string, boolean> = {};
        for (const f of fileList) {
          next[f.path] = f.path !== path;
        }
        next[path] = false;
        return next;
      });
      if (expandedSolo) {
        setHighlightedFile(path);
        requestAnimationFrame(() => {
          streamRef.current?.scrollToFile(path);
        });
      }
    },
    [defaultCollapsedFiles, fileList],
  );

  const allCollapsed =
    fileList.length > 0 && fileList.every((f) => isFileCollapsed(f.path));

  const toggleAllCollapsed = () => {
    pendingJumpRef.current = null;
    const nextCollapsed = !allCollapsed;
    const next: Record<string, boolean> = {};
    for (const f of fileList) {
      next[f.path] = nextCollapsed;
    }
    setCollapseOverrides(next);
  };

  const handleAddComment = useCallback((item: Omit<LineReviewComment, "id">) => {
    const id = `rc-${Date.now()}-${++commentSeqRef.current}`;
    setReviewComments((prev) => [...prev, { ...item, id }]);
  }, [setReviewComments]);

  const handleSendImmediateComment = useCallback(
    (item: Omit<LineReviewComment, "id">) => {
      const draft = formatReviewCommentsDraft(
        t("inspector.reviewPromptHeader"),
        [{ ...item, id: "imm" }],
      );
      requestComposerDraft(draft);
    },
    [t],
  );

  const handleDeleteComment = useCallback((commentId: string) => {
    setReviewComments((prev) => prev.filter((c) => c.id !== commentId));
  }, [setReviewComments]);

  const submitAllComments = () => {
    if (reviewComments.length === 0) return;
    const draft = formatReviewCommentsDraft(
      t("inspector.reviewPromptHeader"),
      reviewComments,
    );
    requestComposerDraft(draft);
    setReviewComments([]);
  };

  const commentsByFile = useMemo(() => {
    const map = new Map<string, LineReviewComment[]>();
    for (const c of reviewComments) {
      const arr = map.get(c.filePath);
      if (arr) arr.push(c);
      else map.set(c.filePath, [c]);
    }
    return map;
  }, [reviewComments]);

  const isDragging = dragWidth !== null;
  // Outside `wide` the app mounts this panel inside AdaptivePanel (drawer/sheet), which
  // owns width, backdrop and motion; the panel just fills it.
  const layoutMode = useLayoutMode();

  // Explicit user request to open Browser tab (e.g. from Settings -> Browser -> Login)
  useEffect(() => {
    if (
      browserExplicitOpenNonce > 0 &&
      browserExplicitOpenNonce !== lastBrowserExplicitNonceRef.current
    ) {
      lastBrowserExplicitNonceRef.current = browserExplicitOpenNonce;
      setTab("browser");
      markBrowserTabSeen();
    }
  }, [browserExplicitOpenNonce, markBrowserTabSeen]);

  const fill = layoutMode !== "wide";
  const effectiveWidth = dragWidth ?? width;
  const isExpandedWidth =
    expandTarget !== null && effectiveWidth >= expandTarget - 20;
  const totalStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of fileList) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { additions, deletions };
  }, [fileList]);

  return (
    <>
      {overlay && !fill && (
        <div
          aria-hidden="true"
          onClick={onClose}
          className={cn(
            "fixed inset-0 z-30 bg-[var(--backdrop)] transition-opacity duration-[220ms] ease-[var(--ease)]",
            open ? "opacity-100" : "pointer-events-none opacity-0",
          )}
        />
      )}

      <aside
        data-inspector-panel="true"
        style={
          fill
            ? undefined
            : { width: overlay ? `${effectiveWidth}px` : open ? `${effectiveWidth}px` : "0px" }
        }
        aria-hidden={!open || undefined}
        inert={!open || undefined}
        className={cn(
          "relative flex h-full shrink-0 flex-col overflow-hidden bg-[var(--bg-sidebar)] select-none",
          fill
            ? "w-full"
            : overlay
              ? "fixed top-0 right-0 bottom-0 z-40 border-l border-[var(--border)] shadow-[var(--shadow-pop)] transition-[transform,opacity] duration-[240ms] ease-[var(--ease)]"
              : isDragging
                ? "border-l border-[var(--border)] transition-opacity duration-[120ms]"
                : "border-l transition-[width,opacity,border-color] duration-[240ms] ease-[var(--ease)]",
          fill
            ? null
            : overlay
              ? open
                ? "translate-x-0 opacity-100"
                : "pointer-events-none translate-x-full opacity-0"
              : open
                ? willCollapse
                  ? "border-[var(--border)] opacity-45"
                  : "border-[var(--border)] opacity-100"
                : "pointer-events-none border-transparent opacity-0",
        )}
      >
        {/* Left-edge resize handle (docked wide mode only) */}
        {open && !overlay && !fill && (
          <PanelResizeHandle
            width={effectiveWidth}
            maxWidth={maxWidth}
            ariaLabel={t("inspector.resize")}
            onPreviewChange={(preview) => {
              setDragWidth(preview.width);
              setWillCollapse(preview.willCollapse);
            }}
            onCommitWidth={(next) => updateSettings({ inspectorWidth: next })}
            onCollapse={onClose}
          />
        )}

        {/* Fixed-width inner container prevents content squish/reflow while width animates */}
        <div
          style={fill ? undefined : { width: `${effectiveWidth}px` }}
          className={cn("flex h-full shrink-0 flex-col", fill && "w-full")}
        >
          {/* Top 44px Header with Review/Activity + Open File Tabs (aligned with left Sidebar) */}
          <div
            data-window-drag-region
            className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-3"
          >
            <Tabs
              value={tab}
              onValueChange={(v) => setTab(v as InspectorTab)}
              className="min-w-0 flex-1"
            >
              <TabsList
                ref={tabsListRef}
                aria-label={t("app.inspector")}
                onWheel={(e) => {
                  if (e.deltaY !== 0 && e.deltaX === 0) {
                    e.currentTarget.scrollLeft += e.deltaY;
                  }
                }}
                className="h-11 items-center gap-1"
              >
                <TabsTrigger
                  value="activity"
                  className="h-11 rounded-none border-b-[1.5px] border-transparent px-2 text-[12.5px] hover:bg-transparent data-[state=active]:border-[var(--fg)] data-[state=active]:bg-transparent"
                >
                  <span>{t("inspector.tabActivity")}</span>
                </TabsTrigger>

                <TabsTrigger
                  value="review"
                  className="h-11 rounded-none border-b-[1.5px] border-transparent px-2 text-[12.5px] hover:bg-transparent data-[state=active]:border-[var(--fg)] data-[state=active]:bg-transparent"
                >
                  <span>{t("inspector.tabReview")}</span>
                  {fileList.length > 0 && (
                    <span className="font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                      {fileList.length}
                    </span>
                  )}
                </TabsTrigger>

                <TabsTrigger
                  value="browser"
                  onClick={() => markBrowserTabSeen()}
                  className="relative h-11 rounded-none border-b-[1.5px] border-transparent px-2 text-[12.5px] hover:bg-transparent data-[state=active]:border-[var(--fg)] data-[state=active]:bg-transparent"
                >
                  <Globe className="size-3.5 shrink-0" strokeWidth={1.5} />
                  <span>{t("inspector.tabBrowser")}</span>
                  {browserTabs.length > 0 && (
                    <span className="font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                      {browserTabs.length}
                    </span>
                  )}
                  {(browserUnreadIds.length > 0 ||
                    browserTabs.some(
                      (bt) =>
                        bt.controlState === "agent" ||
                        bt.controlState === "paused_auth",
                    )) &&
                    tab !== "browser" && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          browserTabs.some((bt) => bt.controlState === "paused_auth")
                            ? "bg-[var(--warning)]"
                            : "bg-[var(--accent)]",
                        )}
                      />
                    )}
                </TabsTrigger>

                {canListIssues && (
                  <TabsTrigger
                    value="issues"
                    className="h-11 rounded-none border-b-[1.5px] border-transparent px-2 text-[12.5px] hover:bg-transparent data-[state=active]:border-[var(--fg)] data-[state=active]:bg-transparent"
                  >
                    <ListTodo className="size-3.5 shrink-0" strokeWidth={1.5} />
                    <span>{t("issues.title")}</span>
                  </TabsTrigger>
                )}

          {projectPluginPages.map((page) => {
            const tabId: InspectorTab = `plugin:${page.id}`;
            return (
              <TabsTrigger
                key={page.id}
                value={tabId}
                className="h-11 rounded-none border-b-[1.5px] border-transparent px-2 text-[12.5px] hover:bg-transparent data-[state=active]:border-[var(--fg)] data-[state=active]:bg-transparent"
              >
                <PluginAppIcon name={page.icon} className="size-3.5 shrink-0" />
                <span className="max-w-[120px] truncate">{page.title}</span>
              </TabsTrigger>
            );
          })}

          {openFiles.map((fileReq) => {
            const normKey = toWorkspaceRelativePath(fileReq.path, effectiveCwd);
            const tabId: InspectorTab = `file:${normKey}`;
            const isActive = tab === tabId;
            const { baseName, dirName } = splitFileDisplay(normKey);
            const parentSeg =
              duplicateOpenFileBasenames.has(baseName) && dirName
                ? dirName.split("/").filter(Boolean).pop()
                : null;
            return (
              <div
                key={normKey}
                className={cn(
                  "group/ftab inline-flex h-7 shrink-0 items-center gap-1 rounded-[7px] pr-1 pl-2 text-[12px] transition-colors duration-[120ms]",
                  isActive
                    ? "bg-[var(--selected)] text-[var(--fg)]"
                    : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                )}
              >
                <Tooltip content={normKey} side="bottom">
                  <TabsTrigger
                    value={tabId}
                    className="h-auto bg-transparent px-0 py-0 hover:bg-transparent data-[state=active]:bg-transparent"
                  >
                    <FileTypeIcon path={normKey} className="size-3.5 shrink-0" />
                    <span className={cn("max-w-[132px] truncate font-mono", isActive && "font-medium")}>
                      {baseName}
                    </span>
                    {parentSeg && (
                      <span className="max-w-[72px] truncate font-mono text-[10.5px] text-[var(--fg-subtle)]">
                        {parentSeg}
                      </span>
                    )}
                  </TabsTrigger>
                </Tooltip>
                <Tooltip content={t("inspector.closeFileTab")}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeFileTab(normKey);
                    }}
                    aria-label={t("inspector.closeFileTab")}
                    className={cn(
                      "touch-target flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] transition-opacity duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
                      isActive
                        ? "opacity-100"
                        : "touch-reveal opacity-0 group-hover/ftab:opacity-100 group-focus-within/ftab:opacity-100 focus-visible:opacity-100",
                    )}
                  >
                    <X className="size-3" strokeWidth={1.75} />
                  </button>
                </Tooltip>
              </div>
            );
          })}

          {openSkills.map((skillReq) => {
            const tabId: InspectorTab = `skill:${skillReq.name}`;
            const isActive = tab === tabId;
            return (
              <div
                key={skillReq.name}
                className={cn(
                  "group/stab inline-flex h-7 shrink-0 items-center gap-1 rounded-[7px] pr-1 pl-2 text-[12px] transition-colors duration-[120ms]",
                  isActive
                    ? "bg-[var(--selected)] text-[var(--fg)]"
                    : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                )}
              >
                <TabsTrigger
                  value={tabId}
                  className="h-auto bg-transparent px-0 py-0 hover:bg-transparent data-[state=active]:bg-transparent"
                >
                  <BookOpen
                    className="size-3.5 shrink-0 text-[var(--brand)]"
                    strokeWidth={1.5}
                  />
                  <span className={cn("max-w-[132px] truncate font-mono", isActive && "font-medium")}>
                    /{skillReq.name}
                  </span>
                </TabsTrigger>
                <Tooltip content={t("inspector.closeSkillTab")}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSkillTab(skillReq.name);
                    }}
                    aria-label={t("inspector.closeSkillTab")}
                    className={cn(
                      "touch-target flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] transition-opacity duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
                      isActive
                        ? "opacity-100"
                        : "touch-reveal opacity-0 group-hover/stab:opacity-100 group-focus-within/stab:opacity-100 focus-visible:opacity-100",
                    )}
                  >
                    <X className="size-3" strokeWidth={1.75} />
                  </button>
                </Tooltip>
              </div>
            );
          })}
              </TabsList>
            </Tabs>

        <div className="flex shrink-0 items-center gap-0.5">
          {tab === "review" && reviewView === "changes" && fileList.length > 1 && (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="ui-row touch-target inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
                  >
                    <span className="max-w-[96px] truncate">
                      {t("inspector.jumpToFile")}
                    </span>
                    <ChevronDown className="size-3 opacity-70" strokeWidth={1.5} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-72 w-72 overflow-y-auto">
                  {fileList.map((file) => {
                    const { baseName, dirName } = splitFileDisplay(file.path);
                    return (
                      <DropdownMenuItem
                        key={file.path}
                        onSelect={() => jumpToFile(file.path)}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FileTypeIcon
                            path={file.path}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate font-mono text-[12px]">
                            {baseName}
                          </span>
                          {dirName && (
                            <span className="truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                              {dirName}
                            </span>
                          )}
                        </span>
                        {(file.additions > 0 || file.deletions > 0) && (
                          <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                            {file.additions > 0 && (
                              <span className="text-[var(--success)]">
                                +{file.additions}
                              </span>
                            )}
                            {file.deletions > 0 && (
                              <span className="text-[var(--danger)]">
                                −{file.deletions}
                              </span>
                            )}
                          </span>
                        )}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>

              <IconButton
                small
                className="touch-target"
                label={
                  allCollapsed
                    ? t("inspector.expandAll")
                    : t("inspector.collapseAll")
                }
                onClick={toggleAllCollapsed}
              >
                {allCollapsed ? (
                  <ChevronsUpDown strokeWidth={1.5} />
                ) : (
                  <ChevronsDownUp strokeWidth={1.5} />
                )}
              </IconButton>
            </>
          )}

          {tab === "review" && (
            <IconButton
              small
              className="touch-target"
              label={t("inspector.refresh")}
              onClick={refreshGit}
              disabled={loadingDiff}
            >
              <RefreshCw
                className={cn(loadingDiff && "status-arc-spin")}
                strokeWidth={1.5}
              />
            </IconButton>
          )}
          {expandTarget !== null && !fill && (
            <IconButton
              small
              label={
                isExpandedWidth
                  ? t("inspector.restorePane")
                  : t("inspector.expandPane")
              }
              onClick={() =>
                updateSettings({
                  inspectorWidth: isExpandedWidth
                    ? INSPECTOR_DEFAULT
                    : expandTarget,
                })
              }
            >
              {isExpandedWidth ? (
                <Minimize2 strokeWidth={1.5} />
              ) : (
                <Maximize2 strokeWidth={1.5} />
              )}
            </IconButton>
          )}
          {layoutMode !== "compact" && (
            <IconButton
              small
              className="touch-target"
              label={t("inspector.close")}
              shortcut={formatKeybindingDisplay("Mod+\\")}
              onClick={onClose}
            >
              <X strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
      </div>

      {/* Keep open file EditorViews mounted so tab switching is 0.1ms and preserves scroll/folds */}
      {openFiles.map((fileReq) => {
        const normKey = toWorkspaceRelativePath(fileReq.path, effectiveCwd);
        const isFileActive = tab === `file:${normKey}`;
        return (
          <WorkspaceFileViewer
            key={normKey}
            target={fileReq}
            isActive={isFileActive}
            cwd={effectiveCwd}
            projectCwd={activeSession?.projectCwd ?? activeProject?.path}
            projectName={activeProject?.name}
            sessionId={activeSessionId}
            comments={reviewComments}
            onAddComment={handleAddComment}
            onSendImmediateComment={handleSendImmediateComment}
            onDeleteComment={handleDeleteComment}
          />
        );
      })}

      {openSkills.map((skillReq) => (
        <SkillInspectorViewer
          key={skillReq.name}
          skillName={skillReq.name}
          isActive={tab === `skill:${skillReq.name}`}
          cwd={effectiveCwd}
        />
      ))}

      {tab.startsWith("plugin:") && (
        <div className="flex min-h-0 flex-1 flex-col">
          <PluginPageView
            pageId={tab.slice("plugin:".length)}
            workspaceCwdOverride={activeSession?.projectCwd ?? activeProject?.path ?? effectiveCwd}
            compact
            closeOnSessionNavigate={overlay}
            onCloseRequest={onClose}
          />
        </div>
      )}

      {tab === "browser" && <BrowserInspectorView visible={open && tab === "browser"} />}

      {tab === "issues" && (
        <IssueBoardView
          variant="inspector"
          cwd={activeSession?.projectCwd ?? activeProject?.path ?? effectiveCwd}
          onOpenSession={
            overlay
              ? (sid) => {
                  useSessionStore.getState().selectSession(sid);
                  onClose();
                }
              : undefined
          }
        />
      )}

      {tab === "review" && (
        <div className="flex h-9 shrink-0 items-center border-b border-[var(--border)] px-3">
          <SegmentedControl<ReviewView>
            size="sm"
            ariaLabel={t("gitHistory.viewSwitch")}
            value={reviewView}
            onValueChange={setReviewView}
            options={[
              { value: "changes", label: t("gitHistory.changes") },
              { value: "history", label: t("gitHistory.title") },
            ]}
          />
        </div>
      )}

      {tab === "review" && reviewView === "history" ? (
        <CommitHistoryView
          cwd={effectiveCwd}
          active={open && gitReachable}
          refreshSeq={gitRefreshSeq}
        />
      ) : tab === "review" ? (
        <>
          {/* Compact subbar when inside a git repo */}
          {(diffResult?.isRepo || fileList.length > 0) && (
            <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-3 text-[11.5px]">
              <div className="flex items-center gap-2 font-mono tabular-nums">
                <span className="font-sans text-[var(--fg-muted)]">
                  {t("inspector.modifiedFiles")} ({fileList.length})
                </span>
                {(totalStats.additions > 0 || totalStats.deletions > 0) && (
                  <span className="flex items-center gap-1.5">
                    {totalStats.additions > 0 && (
                      <span className="text-[var(--success)]">
                        +{totalStats.additions}
                      </span>
                    )}
                    {totalStats.deletions > 0 && (
                      <span className="text-[var(--danger)]">
                        −{totalStats.deletions}
                      </span>
                    )}
                  </span>
                )}
              </div>

              {diffResult?.isRepo && (
                <div className="flex items-center gap-1">
                  <IconButton
                    small
                    disabled={busyFilePath !== null || !hasAnyUnstagedInList}
                    label={t("inspector.stageAll")}
                    onClick={() => void handleStageAll()}
                  >
                    <Plus className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                  <IconButton
                    small
                    disabled={busyFilePath !== null || !hasAnyStagedInList}
                    label={t("inspector.unstageAll")}
                    onClick={() => void handleUnstageAll()}
                  >
                    <Minus className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                  <SegmentedControl<"all" | "staged">
                    size="sm"
                    ariaLabel={t("inspector.tabReview")}
                    value={stagedOnly ? "staged" : "all"}
                    onValueChange={(next) => setStagedOnly(next === "staged")}
                    options={[
                      { value: "all", label: t("inspector.allChanges") },
                      { value: "staged", label: t("inspector.staged") },
                    ]}
                  />
                </div>
              )}
            </div>
          )}

          {/* Virtualized Continuous All-Files Review Stream (only visible viewport rows mounted) */}
          {!open ? (
            <div className="min-h-0 flex-1" />
          ) : (loadingDiff && fileList.length === 0) || showDiffLoading ? (
            <div className="min-h-0 flex-1">
              {showDiffLoading ? <CodeSkeleton lines={8} /> : null}
            </div>
          ) : fileList.length === 0 ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-center text-[12.5px] text-[var(--fg-subtle)]">
              <FileCode2 className="size-5 opacity-65" strokeWidth={1.5} />
              <span>{t("inspector.noChanges")}</span>
            </div>
          ) : (
            <VirtualizedDiffStream
              ref={streamRef}
              files={fileList}
              resolvedDiffsByPath={resolvedDiffsByPath}
              cwd={effectiveCwd}
              sessionId={activeSessionId}
              isFileCollapsed={isFileCollapsed}
              highlightedFile={highlightedFile}
              commentsByFile={commentsByFile}
              onToggleExpand={toggleFileExpand}
              onAddComment={handleAddComment}
              onSendImmediateComment={handleSendImmediateComment}
              onDeleteComment={handleDeleteComment}
              stagedOnly={stagedOnly}
              busyFilePath={busyFilePath}
              onStageFile={hasLiveGitFiles ? handleStageFile : undefined}
              onUnstageFile={hasLiveGitFiles ? handleUnstageFile : undefined}
              onDiscardFile={
                hasLiveGitFiles
                  ? (fp) => setDiscardTargetPath(fp)
                  : undefined
              }
            />
          )}

          {gitActionNotice && (
            <div
              role="status"
              className={cn(
                "ui-fade-in flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] px-3.5 py-1.5 text-[12px]",
                gitActionNotice.tone === "err"
                  ? "bg-[color-mix(in_srgb,var(--danger)_8%,var(--bg-sidebar))] text-[var(--danger)]"
                  : "bg-[color-mix(in_srgb,var(--success)_8%,var(--bg-sidebar))] text-[var(--success)]",
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                {gitActionNotice.tone === "ok" && (
                  <Check className="size-3.5 shrink-0" strokeWidth={2} />
                )}
                <span className="truncate">{gitActionNotice.text}</span>
              </span>
              <IconButton
                small
                label={t("common.close")}
                onClick={() => setGitActionNotice(null)}
              >
                <X className="size-3" strokeWidth={1.5} />
              </IconButton>
            </div>
          )}

          {hasLiveGitFiles && (
            <div className="flex shrink-0 items-center gap-1.5 border-t border-[var(--border)] bg-[var(--bg-sidebar)] px-3 py-2">
              <input
                type="text"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.nativeEvent.isComposing &&
                    commitMessage.trim().length > 0
                  ) {
                    e.preventDefault();
                    void handleCommit();
                  }
                }}
                placeholder={
                  hasAnyStagedInList
                    ? t("inspector.commitStagedPlaceholder")
                    : t("inspector.commitAllPlaceholder")
                }
                aria-label={t("inspector.commitAction")}
                className="ui-input min-w-0 flex-1 text-[12.5px]"
              />
              <Button
                variant={reviewComments.length > 0 ? "secondary" : "brand"}
                size="sm"
                disabled={committing || commitMessage.trim().length === 0}
                onClick={() => void handleCommit()}
              >
                <GitCommitHorizontal className="size-3.5" strokeWidth={1.5} />
                <span>
                  {committing
                    ? t("inspector.committing")
                    : hasAnyStagedInList
                      ? t("inspector.commitAction")
                      : t("inspector.stageAndCommitAction")}
                </span>
              </Button>
            </div>
          )}
        </>
      ) : tab !== "activity" || !sessionOverview ? null : (
        <SessionOverview
          activeSession={activeSession}
          activeSessionId={activeSessionId}
          parentSessionId={parentSessionId}
          parentSessionTitle={parentSessionTitle}
          effectiveCwd={effectiveCwd}
          overview={sessionOverview}
          taskUsage={taskUsage}
          onOpenFile={openFileInline}
          onJumpToDiffFile={jumpToFile}
          onOpenReviewTab={() => setTab("review")}
          onSelectSession={selectSession}
        />
      )}

      {/* Shared Sticky Review Comments Bar across Review and File Viewer tabs */}
      {reviewComments.length > 0 && (
        <div className="ui-fade-up flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-strong)] bg-[var(--surface-raised)] px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
            <MessageSquarePlus
              className="size-4 shrink-0 text-[var(--brand)]"
              strokeWidth={1.75}
            />
            <span className="truncate">
              {t("inspector.pendingComments", {
                count: reviewComments.length,
              })}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setReviewComments([])}
            >
              {t("inspector.clearComments")}
            </Button>
            <Button variant="brand" size="sm" onClick={submitAllComments}>
              <Send className="size-3.5" strokeWidth={1.75} />
              {t("inspector.submitCommentsToChat")}
            </Button>
          </div>
        </div>
      )}
        </div>
      </aside>

      <ConfirmDialog
        open={discardTargetPath !== null}
        title={t("inspector.discardConfirmTitle")}
        description={t("inspector.discardConfirmDesc", {
          path: discardTargetPath ?? "",
        })}
        confirmLabel={t("inspector.discardConfirmAction")}
        cancelLabel={t("common.cancel")}
        busy={busyFilePath !== null}
        onConfirm={() => void handleConfirmDiscard()}
        onCancel={() => {
          if (!busyFilePath) setDiscardTargetPath(null);
        }}
      />
    </>
  );
});
