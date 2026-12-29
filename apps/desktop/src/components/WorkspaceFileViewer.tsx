import { copyText } from "../lib/clipboard.ts";
import { defaultKeymap } from "@codemirror/commands";
import { foldGutter, foldKeymap } from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FileWarning,
  Maximize2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  WrapText,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  getCachedImageSrc,
  isLikelyImagePath,
  loadImageSrc,
  type CachedImageEntry,
} from "../lib/attachment-client.ts";
import { cn } from "../lib/cn.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import {
  loadCmLanguageSupportAsync,
  miraEditorTheme,
  miraSyntaxExtension,
  resolveCmLanguageSupport,
} from "../lib/codemirror-setup.ts";
import {
  getCachedResolvedWorkspaceFile,
  resolveAndFetchWorkspaceFile,
  type FileLineRange,
  type OpenFileRequest,
} from "../lib/diff-parser.ts";
import {
  clampRange,
  computeHiddenSections,
  currentRange,
  hasLineTarget,
  pickLine,
  resolveTargetSelection,
  type TargetSelection,
} from "../lib/file-ranges.ts";
import {
  revealLines,
  scrollToRange,
  setHiddenSections,
  setTargetHighlight,
  targetRangesExtension,
} from "../lib/codemirror-target-ranges.ts";
import { inlineArtifactAssets } from "../lib/html-artifact.ts";
import { sanitizeSvg, svgToLightboxDataUrl } from "../lib/svg-sanitize.ts";
import { useDelayedLoading } from "../lib/use-ui-motion.ts";
import type { LineReviewComment } from "../lib/draft-items.ts";
import { HtmlArtifactFrame } from "./HtmlArtifactFrame.tsx";
import { openImageLightbox } from "./ImageLightbox.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { OpenInControl } from "./OpenInControl.tsx";
import { Button } from "./ui/button.tsx";
import { FileTypeIcon } from "./ui/file-type-icon.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { CodeSkeleton } from "./ui/skeleton.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

export interface WorkspaceFileViewerProps {
  readonly target: OpenFileRequest;
  readonly isActive?: boolean;
  readonly cwd?: string;
  readonly projectCwd?: string;
  readonly projectName?: string;
  readonly sessionId?: string | null;
  readonly comments?: readonly LineReviewComment[];
  readonly onAddComment?: (item: Omit<LineReviewComment, "id">) => void;
  readonly onSendImmediateComment?: (
    item: Omit<LineReviewComment, "id">,
  ) => void;
  readonly onDeleteComment?: (commentId: string) => void;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly headerTrailing?: ReactNode;
}

/** A request to scroll to a range; a new object scrolls again, even to the same lines. */
interface Landing {
  readonly range: FileLineRange;
  readonly edge: "start" | "end";
  readonly pulse: boolean;
}

/** Slightly longer than the 1200ms `mira-target-pulse` animation. */
const PULSE_MS = 1300;

/** Positions along the scrollbar in percent, by range index; `null` when the lines do not exist. */
interface RangeMarkers {
  readonly trackTop: number;
  readonly items: readonly ({ readonly top: number; readonly height: number } | null)[];
}

const NO_MARKERS: RangeMarkers = { trackTop: 0, items: [] };

function measureMarkers(view: EditorView, ranges: readonly FileLineRange[]): RangeMarkers {
  const { scrollDOM, contentHeight } = view;
  const { doc } = view.state;
  if (contentHeight <= 0 || scrollDOM.scrollHeight <= scrollDOM.clientHeight) return NO_MARKERS;
  return {
    trackTop: scrollDOM.offsetTop,
    items: ranges.map((range) => {
      const visible = clampRange(range, doc.lines);
      if (!visible) return null;
      const { top } = view.lineBlockAt(doc.line(visible.start).from);
      const { bottom } = view.lineBlockAt(doc.line(visible.end).from);
      return {
        top: (top / contentHeight) * 100,
        height: ((bottom - top) / contentHeight) * 100,
      };
    }),
  };
}

function isSameMarkers(a: RangeMarkers, b: RangeMarkers): boolean {
  return (
    a.trackTop === b.trackTop &&
    a.items.length === b.items.length &&
    a.items.every((item, i) => item?.top === b.items[i]?.top && item?.height === b.items[i]?.height)
  );
}

function formatRange({ start, end }: FileLineRange): string {
  return start === end ? `L${start}` : `L${start}–L${end}`;
}

function trimTrailingNewline(raw: string): string {
  if (raw.endsWith("\r\n")) return raw.slice(0, -2);
  if (raw.endsWith("\n")) return raw.slice(0, -1);
  return raw;
}

export const WorkspaceFileViewer = memo(function WorkspaceFileViewer({
  target,
  isActive = true,
  cwd,
  projectCwd,
  projectName,
  sessionId,
  comments = [],
  onAddComment,
  onSendImmediateComment,
  onDeleteComment,
  onOpenFile,
  headerTrailing,
}: WorkspaceFileViewerProps) {
  const { t } = useTranslation();

  // Synchronous 0ms cache lookup so pre-fetched / already-opened files mount with zero flash.
  const initialCached = useMemo(
    () => getCachedResolvedWorkspaceFile(target.path, cwd, projectCwd),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [target.path, cwd, projectCwd, sessionId],
  );

  const [resolvedPath, setResolvedPath] = useState<string>(
    () => initialCached?.resolvedPath ?? target.path,
  );
  const [docContent, setDocContent] = useState<string>(() =>
    initialCached?.result.exists && !initialCached.result.binary
      ? trimTrailingNewline(initialCached.result.content)
      : "",
  );
  const docContentLenRef = useRef(docContent.length);
  docContentLenRef.current = docContent.length;
  const [loading, setLoading] = useState<boolean>(() => !initialCached);
  const [missingOrBinary, setMissingOrBinary] = useState<
    "missing" | "binary" | null
  >(() => {
    if (!initialCached) return null;
    if (!initialCached.result.exists) return "missing";
    if (initialCached.result.binary) return "binary";
    return null;
  });
  const [wrapped, setWrapped] = useState(true);
  const [copied, setCopied] = useState(false);
  // A line target means the source, not the rendered page.
  const [mdViewMode, setMdViewMode] = useState<"preview" | "source">(() =>
    hasLineTarget(target) ? "source" : "preview",
  );
  const [htmlPreview, setHtmlPreview] = useState<{
    readonly html: string;
    readonly revision: number;
  } | null>(null);
  const [htmlRevision, setHtmlRevision] = useState(0);
  const effectivePathForType = resolvedPath || target.path;
  const isMarkdownFile = /\.(md|markdown|mdx)$/i.test(effectivePathForType);
  const isSvgFile = /\.svg$/i.test(effectivePathForType);
  const isHtmlFile = /\.html?$/i.test(effectivePathForType);
  const isRasterImageFile = isLikelyImagePath(effectivePathForType) && !isSvgFile;
  const [imagePreview, setImagePreview] = useState<CachedImageEntry | null>(() =>
    isRasterImageFile
      ? (getCachedImageSrc(effectivePathForType, cwd ?? projectCwd) ?? null)
      : null,
  );

  const [selection, setSelection] = useState<TargetSelection>(() =>
    resolveTargetSelection(target),
  );
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const [landing, setLanding] = useState<Landing | null>(() => {
    const range = currentRange(selection);
    return range ? { range, edge: "start", pulse: true } : null;
  });
  const [onlyRelevant, setOnlyRelevant] = useState(false);

  const [hoveredLine, setHoveredLine] = useState<{
    lineNo: number;
    topPx: number;
  } | null>(null);
  const [draftLine, setDraftLine] = useState<{
    lineNo: number;
    lineContent: string;
  } | null>(null);
  const [draftText, setDraftText] = useState("");
  const draftTextareaRef = useRef<HTMLTextAreaElement>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const editorHostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const wrapCompartmentRef = useRef(new Compartment());
  const skipInitialLoadRef = useRef<boolean>(Boolean(initialCached));
  const appliedLangPathRef = useRef<string | null>(null);
  const appliedWrapRef = useRef<boolean | null>(null);
  const landedRef = useRef<Landing | null>(null);
  const pulseRef = useRef<"a" | "b">("b");
  const [markers, setMarkers] = useState<RangeMarkers>(NO_MARKERS);

  const loadFile = useCallback(
    async (force = false) => {
      if (!force) {
        const syncHit = getCachedResolvedWorkspaceFile(
          target.path,
          cwd,
          projectCwd,
        );
        if (syncHit) {
          setResolvedPath(syncHit.resolvedPath);
          if (!syncHit.result.exists) {
            setDocContent("");
            setMissingOrBinary("missing");
          } else if (syncHit.result.binary) {
            setDocContent("");
            setMissingOrBinary("binary");
          } else {
            setDocContent(trimTrailingNewline(syncHit.result.content));
            setMissingOrBinary(null);
          }
          setLoading(false);
          return;
        }
      }

      setLoading((prev) => (docContentLenRef.current > 0 && !force ? prev : true));
      const fetched = await resolveAndFetchWorkspaceFile(
        target.path,
        cwd,
        projectCwd,
        {
          ...(force ? { force: true } : {}),
          ...(sessionId ? { sessionId } : {}),
        },
      );

      if (!fetched) {
        setDocContent("");
        setMissingOrBinary("missing");
        setLoading(false);
        return;
      }

      setResolvedPath(fetched.resolvedPath);
      if (!fetched.result.exists) {
        setDocContent("");
        setMissingOrBinary("missing");
      } else if (fetched.result.binary) {
        setDocContent("");
        setMissingOrBinary("binary");
      } else {
        setDocContent(trimTrailingNewline(fetched.result.content));
        setMissingOrBinary(null);
      }
      setLoading(false);
    },
    [target.path, cwd, projectCwd, sessionId],
  );

  useEffect(() => {
    if (skipInitialLoadRef.current) {
      skipInitialLoadRef.current = false;
      return;
    }
    void loadFile(false);
  }, [loadFile]);

  const landOn = useCallback(
    (range: FileLineRange, options?: { edge?: "start" | "end"; pulse?: boolean }) => {
      setLanding({ range, edge: options?.edge ?? "start", pulse: options?.pulse ?? true });
    },
    [],
  );
  const showSource = useCallback(() => setMdViewMode("source"), []);

  useEffect(() => {
    if (!isRasterImageFile) {
      setImagePreview(null);
      return;
    }
    const baseCwd = cwd ?? projectCwd;
    const cached = getCachedImageSrc(effectivePathForType, baseCwd);
    if (cached) {
      setImagePreview(cached);
      return;
    }
    let cancelled = false;
    void loadImageSrc(effectivePathForType, baseCwd).then((entry) => {
      if (!cancelled) {
        setImagePreview(entry);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cwd, effectivePathForType, isRasterImageFile, projectCwd]);

  const sanitizedSvg = useMemo(
    () => (isSvgFile && docContent ? sanitizeSvg(docContent) : null),
    [docContent, isSvgFile],
  );

  const isInitialLoading = loading && docContent.length === 0 && !imagePreview?.src;
  const showLoading = useDelayedLoading(isInitialLoading, 300, 300);
  const showRasterImagePreview =
    isRasterImageFile && imagePreview?.status === "ready" && Boolean(imagePreview.src);
  const showPlaceholder =
    !showRasterImagePreview &&
    (isInitialLoading || showLoading || missingOrBinary !== null);
  const showMarkdownPreview =
    isMarkdownFile && mdViewMode === "preview" && !showPlaceholder;
  const showSvgPreview =
    isSvgFile && Boolean(sanitizedSvg) && mdViewMode === "preview" && !showPlaceholder;
  const showHtmlPreview =
    isHtmlFile && mdViewMode === "preview" && !showPlaceholder;
  const isPreviewPaneActive =
    showMarkdownPreview ||
    showSvgPreview ||
    showHtmlPreview ||
    showRasterImagePreview;

  const current = currentRange(selection);
  const hasRanges = selection.ranges.length > 0 && !showRasterImagePreview && !missingOrBinary;
  const totalLines = useMemo(() => docContent.split(/\r\n?|\n/).length, [docContent]);
  const hiddenSections = useMemo(
    () => computeHiddenSections(selection.ranges, totalLines),
    [selection.ranges, totalLines],
  );
  const isOutOfBounds =
    current !== null &&
    !loading &&
    !showPlaceholder &&
    !showRasterImagePreview &&
    docContent.length > 0 &&
    current.start > totalLines;

  useEffect(() => {
    if (!showHtmlPreview) return;
    let cancelled = false;
    void inlineArtifactAssets(
      docContent,
      resolvedPath,
      cwd,
      projectCwd,
      sessionId,
    ).then((html) => {
      if (!cancelled) setHtmlPreview({ html, revision: htmlRevision });
    });
    return () => {
      cancelled = true;
    };
  }, [
    showHtmlPreview,
    docContent,
    resolvedPath,
    cwd,
    projectCwd,
    sessionId,
    htmlRevision,
  ]);

  // Mount CodeMirror 6 EditorView once when container is ready
  useEffect(() => {
    const host = editorHostRef.current;
    if (!host || showPlaceholder || isPreviewPaneActive) return;

    const langSupport = resolveCmLanguageSupport(resolvedPath);
    const startState = EditorState.create({
      doc: docContent,
      extensions: [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        lineNumbers({
          domEventHandlers: {
            mousedown(view, line, event) {
              const mouseEv = event as MouseEvent;
              if (mouseEv.button !== 0) return false;
              if (line.widget) return false;
              const lineNo = view.state.doc.lineAt(line.from).number;
              setSelection((prev) => pickLine(prev, lineNo, mouseEv.shiftKey));
              return true;
            },
          },
        }),
        foldGutter({ openText: "⌄", closedText: "›" }),
        search({ top: true }),
        keymap.of([...searchKeymap, ...foldKeymap, ...defaultKeymap]),
        targetRangesExtension,
        EditorView.updateListener.of((update) => {
          if (update.geometryChanged || update.transactions.length > 0) {
            update.view.requestMeasure({
              key: "mira-range-markers",
              read: (v) => measureMarkers(v, selectionRef.current.ranges),
              write: (next) => setMarkers((prev) => (isSameMarkers(prev, next) ? prev : next)),
            });
          }
        }),
        miraSyntaxExtension,
        miraEditorTheme,
        langCompartmentRef.current.of(langSupport ?? []),
        wrapCompartmentRef.current.of(wrapped ? EditorView.lineWrapping : []),
      ],
    });

    const view = new EditorView({
      state: startState,
      parent: host,
    });
    viewRef.current = view;
    appliedLangPathRef.current = resolvedPath;
    appliedWrapRef.current = wrapped;

    let cancelled = false;
    if (!langSupport) {
      void loadCmLanguageSupportAsync(resolvedPath).then((loaded) => {
        if (cancelled || !loaded || viewRef.current !== view) return;
        view.dispatch({
          effects: langCompartmentRef.current.reconfigure(loaded),
        });
      });
    }

    const onScroll = onAddComment ? () => setHoveredLine(null) : null;
    if (onScroll) {
      view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    }

    // A new view starts at the top, so the last landing has to be repeated in it.
    landedRef.current = null;

    return () => {
      cancelled = true;
      if (onScroll) {
        view.scrollDOM.removeEventListener("scroll", onScroll);
      }
      view.destroy();
      viewRef.current = null;
      appliedLangPathRef.current = null;
      appliedWrapRef.current = null;
    };
    // Only recreate if switching out of loading/missing/binary placeholder or rich preview; doc/lang/wrap update in-place!
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showPlaceholder, isPreviewPaneActive]);

  // Update document text in-place without recreating EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== docContent) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: docContent },
        effects: setTargetHighlight.of({
          ranges: selectionRef.current.ranges,
          active: currentRange(selectionRef.current),
          pulse: null,
        }),
      });
    }
  }, [docContent]);

  // Update language parser in-place (awaiting lazy grammar chunks on first open)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || appliedLangPathRef.current === resolvedPath) return;
    appliedLangPathRef.current = resolvedPath;
    const syncSupport = resolveCmLanguageSupport(resolvedPath);
    view.dispatch({
      effects: langCompartmentRef.current.reconfigure(syncSupport ?? []),
    });
    if (syncSupport) return;
    let cancelled = false;
    void loadCmLanguageSupportAsync(resolvedPath).then((loaded) => {
      if (cancelled || !loaded || viewRef.current !== view) return;
      view.dispatch({
        effects: langCompartmentRef.current.reconfigure(loaded),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [resolvedPath]);

  // Update line wrapping in-place (0.5ms Compartment reconfigure)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || appliedWrapRef.current === wrapped) return;
    appliedWrapRef.current = wrapped;
    view.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(
        wrapped ? EditorView.lineWrapping : [],
      ),
    });
  }, [wrapped]);

  // A new request replaces the ranges and lands again, even when it names the same lines.
  const targetKey = JSON.stringify([
    target.startLine,
    target.endLine,
    target.nonce,
    target.activeRangeIndex,
    target.ranges,
  ]);
  const appliedTargetKeyRef = useRef(targetKey);
  useEffect(() => {
    if (appliedTargetKeyRef.current === targetKey) return;
    appliedTargetKeyRef.current = targetKey;
    const next = resolveTargetSelection(target);
    const range = currentRange(next);
    setSelection(next);
    setLanding(range ? { range, edge: "start", pulse: true } : null);
    if (range) setMdViewMode("source");
  }, [target, targetKey]);

  // The three effects below run in this order: highlight, collapse, then scroll to the result.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: setTargetHighlight.of({
        ranges: selection.ranges,
        active: currentRange(selection),
        pulse: null,
      }),
    });
  }, [selection, showPlaceholder, isPreviewPaneActive]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: setHiddenSections.of({
        sections: onlyRelevant ? hiddenSections : [],
        label: (count) => t("inspector.rangeFoldedLines", { count }),
      }),
    });
    // An edited document drops its sections, even when the line count stays the same.
  }, [onlyRelevant, hiddenSections, docContent, t, showPlaceholder, isPreviewPaneActive]);

  // Land once the content is loaded and the tab is visible
  useEffect(() => {
    const view = viewRef.current;
    if (!isActive || loading || showPlaceholder || !view) return;
    view.requestMeasure();
    if (!landing || landedRef.current === landing) return;
    // Stay put when the lines do not exist; a refresh may bring them back.
    if (!docContent || !clampRange(landing.range, view.state.doc.lines)) return;
    landedRef.current = landing;
    if (landing.pulse) {
      pulseRef.current = pulseRef.current === "a" ? "b" : "a";
    }
    const highlight = {
      ranges: selectionRef.current.ranges,
      active: currentRange(selectionRef.current),
    };
    view.dispatch({
      effects: [
        revealLines.of(landing.range),
        setTargetHighlight.of({ ...highlight, pulse: landing.pulse ? pulseRef.current : null }),
      ],
    });
    scrollToRange(view, landing.range, landing.edge);
  }, [isActive, loading, showPlaceholder, isPreviewPaneActive, docContent, landing]);

  // Drop the pulse class when it ends: lines scrolled back into view are new DOM and would replay it.
  useEffect(() => {
    if (!landing?.pulse) return;
    const timer = setTimeout(() => {
      viewRef.current?.dispatch({
        effects: setTargetHighlight.of({
          ranges: selectionRef.current.ranges,
          active: currentRange(selectionRef.current),
          pulse: null,
        }),
      });
    }, PULSE_MS);
    return () => clearTimeout(timer);
  }, [landing, isActive, loading, showPlaceholder, isPreviewPaneActive]);

  const goToRange = useCallback(
    (index: number) => {
      const range = selectionRef.current.ranges[index];
      if (!range) return;
      setSelection((prev) => ({ ...prev, activeIndex: index, picked: null }));
      showSource();
      landOn(range);
    },
    [landOn, showSource],
  );

  // Focus usually stays on the clicked reference in the chat, so listen on the window.
  const canStep = isActive && selection.ranges.length > 1;
  useEffect(() => {
    if (!canStep) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (el?.isContentEditable || el?.closest("input, textarea, select")) return;
      // Skip while the panel is closed or covered by a dialog.
      if (containerRef.current?.closest('[inert], [aria-hidden="true"]')) return;
      e.preventDefault();
      goToRange(selectionRef.current.activeIndex + (e.key === "ArrowUp" ? -1 : 1));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canStep, goToRange]);

  useEffect(() => {
    if (draftLine !== null) {
      requestAnimationFrame(() => draftTextareaRef.current?.focus());
    } else {
      setDraftText("");
    }
  }, [draftLine]);

  // O(log N) gutter hover tracking using a single floating `+` button instead of N buttons
  const handleViewportMouseMove = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (!onAddComment) return;
      const view = viewRef.current;
      const host = editorHostRef.current;
      if (!view || !host || view.state.doc.lines === 0) return;
      const hostRect = host.getBoundingClientRect();
      // Only show `+` when hovering near the left gutter or code rows (ignore top search panel)
      const scrollerRect = view.scrollDOM.getBoundingClientRect();
      if (e.clientY < scrollerRect.top || e.clientY > scrollerRect.bottom) {
        if (hoveredLine !== null) setHoveredLine(null);
        return;
      }
      const docY = e.clientY - scrollerRect.top + view.scrollDOM.scrollTop;
      const block = view.lineBlockAtHeight(docY);
      // A collapsed section stands for many lines; there is no single line to comment on.
      if (block.widget) {
        setHoveredLine(null);
        return;
      }
      const lineNo = view.state.doc.lineAt(block.from).number;
      const topPx =
        scrollerRect.top -
        hostRect.top +
        (block.top - view.scrollDOM.scrollTop) +
        2;
      if (
        !hoveredLine ||
        hoveredLine.lineNo !== lineNo ||
        Math.abs(hoveredLine.topPx - topPx) > 0.5
      ) {
        setHoveredLine({ lineNo, topPx });
      }
    },
    [onAddComment, hoveredLine],
  );

  const openDraftForLine = useCallback((lineNo: number) => {
    const view = viewRef.current;
    if (!view || lineNo < 1 || lineNo > view.state.doc.lines) return;
    const lineContent = view.state.doc.line(lineNo).text;
    setDraftLine((cur) =>
      cur?.lineNo === lineNo ? null : { lineNo, lineContent },
    );
  }, []);

  const handleContainerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        const view = viewRef.current;
        if (view) {
          e.preventDefault();
          openSearchPanel(view);
        }
      }
    },
    [],
  );

  const segments = useMemo(
    () => resolvedPath.split("/").filter(Boolean),
    [resolvedPath],
  );
  const baseName = segments[segments.length - 1] ?? resolvedPath;
  const dirSegments = segments.slice(0, -1);

  const fileComments = useMemo(
    () =>
      comments.filter(
        (c) => c.filePath === resolvedPath || c.filePath === target.path,
      ),
    [comments, resolvedPath, target.path],
  );

  const copyPath = () => {
    void copyText(resolvedPath).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  const submitAddComment = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !draftLine || !onAddComment) return;
    onAddComment({
      filePath: resolvedPath,
      lineNumber: draftLine.lineNo,
      lineKind: "context",
      lineContent: draftLine.lineContent,
      comment: trimmed,
    });
    setDraftLine(null);
  };

  const submitImmediateComment = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !draftLine || !onSendImmediateComment) return;
    onSendImmediateComment({
      filePath: resolvedPath,
      lineNumber: draftLine.lineNo,
      lineKind: "context",
      lineContent: draftLine.lineContent,
      comment: trimmed,
    });
    setDraftLine(null);
  };

  const handleDraftKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setDraftLine(null);
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submitAddComment();
    }
  };

  const jumpToEdge = (edge: "start" | "end") => {
    if (!current) return;
    showSource();
    landOn(current, { edge });
  };
  const badgeButtonClass =
    "cursor-pointer rounded px-0.5 transition-colors duration-[120ms] hover:bg-[var(--hover)]";
  const rangeBadge = current && !showRasterImagePreview && (
    <span className="mr-1 inline-flex shrink-0 items-center rounded bg-[var(--brand-soft)] px-1 py-0.5 font-mono text-[10.5px] font-medium whitespace-nowrap text-[var(--brand)] tabular-nums">
      <Tooltip content={t("inspector.rangeJumpStart")}>
        <button type="button" className={badgeButtonClass} onClick={() => jumpToEdge("start")}>
          L{current.start}
        </button>
      </Tooltip>
      {current.end > current.start && (
        <>
          –
          <Tooltip content={t("inspector.rangeJumpEnd")}>
            <button type="button" className={badgeButtonClass} onClick={() => jumpToEdge("end")}>
              L{current.end}
            </button>
          </Tooltip>
          <span className="px-0.5 opacity-80">
            · {t("code.lines", { count: current.end - current.start + 1 })}
          </span>
        </>
      )}
    </span>
  );

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={handleContainerKeyDown}
      className={cn(
        "flex min-h-0 flex-1 flex-col bg-[var(--code-bg)] outline-none",
        !isActive && "hidden",
      )}
    >
      {/* Breadcrumb & File Actions Bar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-3 text-[11.5px] select-none">
        <Tooltip content={resolvedPath} side="bottom">
          <div className="flex min-w-0 items-center gap-1 overflow-hidden text-[var(--fg-subtle)]">
            {projectName && (
              <>
                <span className="shrink-0">{projectName}</span>
                <ChevronRight
                  className="size-3 shrink-0 opacity-60"
                  strokeWidth={1.5}
                />
              </>
            )}
            {dirSegments.length > 2 ? (
              <>
                <span className="shrink-0 opacity-75">…</span>
                <ChevronRight
                  className="size-3 shrink-0 opacity-60"
                  strokeWidth={1.5}
                />
                <span className="min-w-0 truncate">
                  {dirSegments[dirSegments.length - 1]}
                </span>
                <ChevronRight
                  className="size-3 shrink-0 opacity-60"
                  strokeWidth={1.5}
                />
              </>
            ) : (
              dirSegments.map((seg, idx) => (
                <span
                  key={`${seg}-${idx}`}
                  className="flex min-w-0 items-center gap-1"
                >
                  <span className="truncate">{seg}</span>
                  <ChevronRight
                    className="size-3 shrink-0 opacity-60"
                    strokeWidth={1.5}
                  />
                </span>
              ))
            )}
            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono font-medium text-[var(--fg)]">
              <FileTypeIcon path={resolvedPath} className="size-3.5 shrink-0" />
              <span>{baseName}</span>
            </span>
          </div>
        </Tooltip>

        <div className="flex shrink-0 items-center gap-0.5">
          {(isMarkdownFile || isHtmlFile || (isSvgFile && Boolean(sanitizedSvg))) && !missingOrBinary && (
            <SegmentedControl
              size="sm"
              className="mr-1.5"
              value={mdViewMode}
              onValueChange={setMdViewMode}
              options={[
                { value: "preview", label: t("inspector.markdownPreview") },
                { value: "source", label: t("inspector.markdownSource") },
              ]}
            />
          )}
          {!hasRanges && rangeBadge}
          {!isPreviewPaneActive && (
            <>
              <IconButton
                small
                label={t("inspector.searchInFile")}
                shortcut={formatKeybindingDisplay("Mod+F")}
                onClick={() => {
                  if (viewRef.current) openSearchPanel(viewRef.current);
                }}
              >
                <Search strokeWidth={1.5} />
              </IconButton>
              <IconButton
                small
                label={wrapped ? t("code.unwrap") : t("code.wrap")}
                onClick={() => setWrapped((v) => !v)}
                className={wrapped ? "text-[var(--fg)]" : "opacity-55"}
              >
                <WrapText strokeWidth={1.5} />
              </IconButton>
            </>
          )}
          {missingOrBinary !== "missing" && (
            <OpenInControl
              targetPath={resolvedPath}
              cwd={cwd ?? projectCwd}
              targetKind="file"
              line={current?.start}
              variant="icon"
              showCopyPath={false}
            />
          )}
          <IconButton
            small
            label={copied ? t("code.copied") : t("sidebar.copyPath")}
            onClick={copyPath}
          >
            {copied ? (
              <Check className="text-[var(--success)]" strokeWidth={2} />
            ) : (
              <Copy strokeWidth={1.5} />
            )}
          </IconButton>
          <IconButton
            small
            label={t("inspector.refresh")}
            onClick={() =>
              void loadFile(true).then(() => setHtmlRevision((n) => n + 1))
            }
            disabled={loading}
          >
            <RefreshCw
              className={cn(loading && "status-arc-spin")}
              strokeWidth={1.5}
            />
          </IconButton>
          {headerTrailing}
        </div>
      </div>

      {/* Navigation for the ranges the opened reference points to */}
      {hasRanges && (
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-3 text-[11.5px] select-none">
          <div className="flex min-w-0 items-center gap-1">
            {rangeBadge}
            {selection.ranges.length > 1 && (
              <>
                <span className="px-1 text-[var(--fg-subtle)] tabular-nums">
                  {selection.activeIndex + 1}/{selection.ranges.length}
                </span>
                <IconButton
                  small
                  label={t("inspector.rangePrev")}
                  shortcut={formatKeybindingDisplay("Alt+↑")}
                  disabled={selection.activeIndex === 0}
                  onClick={() => goToRange(selection.activeIndex - 1)}
                >
                  <ChevronUp strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  small
                  label={t("inspector.rangeNext")}
                  shortcut={formatKeybindingDisplay("Alt+↓")}
                  disabled={selection.activeIndex === selection.ranges.length - 1}
                  onClick={() => goToRange(selection.activeIndex + 1)}
                >
                  <ChevronDown strokeWidth={1.5} />
                </IconButton>
              </>
            )}
          </div>
          {!isPreviewPaneActive && hiddenSections.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={onlyRelevant}
              className={cn("shrink-0", onlyRelevant && "bg-[var(--selected)] text-[var(--fg)]")}
              onClick={() => {
                setOnlyRelevant((v) => !v);
                if (current) landOn(current, { pulse: false });
              }}
            >
              {t("inspector.rangeOnlyRelevant")}
            </Button>
          )}
        </div>
      )}
      {isOutOfBounds && current && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--warning)_9%,transparent)] px-3 py-1.5 text-[11.5px] text-[var(--fg)]"
        >
          <FileWarning className="size-3.5 shrink-0 text-[var(--warning)]" strokeWidth={1.5} />
          <span>
            {t("inspector.rangeOutOfBounds", { line: current.start, total: totalLines })}
          </span>
        </div>
      )}

      {/* Viewport-virtualized CodeMirror 6 Host */}
      <div
        onMouseMove={onAddComment ? handleViewportMouseMove : undefined}
        onMouseLeave={onAddComment ? () => setHoveredLine(null) : undefined}
        onKeyDown={(e) => {
          if (
            e.key === "Escape" &&
            !e.nativeEvent.isComposing &&
            e.nativeEvent.keyCode !== 229 &&
            (e.target as HTMLElement | null)?.closest(".cm-panel.cm-search")
          ) {
            e.stopPropagation();
          }
        }}
        className="relative min-h-0 flex-1 overflow-hidden select-text"
      >
        {showRasterImagePreview && imagePreview?.src ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 overflow-auto bg-[var(--code-bg)] p-6">
            <button
              type="button"
              onClick={() =>
                openImageLightbox([
                  {
                    src: imagePreview.src!,
                    path: resolvedPath,
                    name: baseName,
                    ...(typeof imagePreview.size === "number"
                      ? { size: imagePreview.size }
                      : {}),
                  },
                ])
              }
              className="group relative cursor-zoom-in overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] p-2 transition-colors duration-[120ms] hover:border-[var(--border-strong)]"
            >
              <img
                src={imagePreview.src}
                alt={baseName}
                className="max-h-[65vh] max-w-full rounded-lg object-contain"
              />
              <span className="touch-reveal pointer-events-none absolute right-2.5 bottom-2.5 flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-raised)]/90 px-2 py-0.5 text-[11px] text-[var(--fg-muted)] opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100">
                <Maximize2 className="size-3" strokeWidth={1.5} />
              </span>
            </button>
            <div className="flex items-center gap-2 text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
              <span className="font-mono">{baseName}</span>
              {imagePreview.mimeType && <span>· {imagePreview.mimeType}</span>}
              {typeof imagePreview.size === "number" && imagePreview.size > 0 && (
                <span>
                  ·{" "}
                  {imagePreview.size >= 1024 * 1024
                    ? `${(imagePreview.size / (1024 * 1024)).toFixed(1)} MB`
                    : `${Math.max(1, Math.round(imagePreview.size / 1024))} KB`}
                </span>
              )}
            </div>
          </div>
        ) : isInitialLoading || showLoading ? (
          showLoading ? (
            <CodeSkeleton lines={9} />
          ) : null
        ) : missingOrBinary ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 py-10 text-center text-[12.5px] text-[var(--fg-subtle)]">
            <FileWarning className="size-5 opacity-65" strokeWidth={1.5} />
            <span>
              {missingOrBinary === "binary"
                ? t("inspector.binaryFile")
                : t("inspector.fileNotFound", { path: target.path })}
            </span>
          </div>
        ) : showSvgPreview && sanitizedSvg ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 overflow-auto bg-[var(--code-bg)] p-6">
            <button
              type="button"
              onClick={() =>
                openImageLightbox([
                  {
                    src: svgToLightboxDataUrl(sanitizedSvg),
                    path: resolvedPath,
                    name: baseName,
                  },
                ])
              }
              className="group relative flex max-h-[68vh] max-w-full cursor-zoom-in items-center justify-center overflow-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 transition-colors duration-[120ms] hover:border-[var(--border-strong)]"
            >
              <div
                className="mira-svg-canvas max-w-full [&_svg]:max-h-[60vh] [&_svg]:max-w-full"
                // Safe: `sanitizedSvg` has passed `sanitizeSvg` DOMPurify-grade allowlist sanitization.
                // eslint-disable-next-line react/no-danger
                dangerouslySetInnerHTML={{ __html: sanitizedSvg }}
              />
            </button>
          </div>
        ) : showHtmlPreview ? (
          htmlPreview && (
            <HtmlArtifactFrame
              key={htmlPreview.revision}
              source={htmlPreview.html}
              title={baseName}
            />
          )
        ) : showMarkdownPreview ? (
          <div className="h-full overflow-y-auto px-5 py-4 [scrollbar-gutter:stable]">
            <MarkdownContent
              content={docContent}
              cwd={cwd ?? projectCwd}
              onOpenFile={onOpenFile}
              className="text-[13px] leading-[21px]"
            />
          </div>
        ) : (
          <>
            <div ref={editorHostRef} className="h-full w-full" />
            {onAddComment && hoveredLine && (
              <button
                type="button"
                style={{ transform: `translateY(${hoveredLine.topPx}px)` }}
                onClick={() => openDraftForLine(hoveredLine.lineNo)}
                aria-label={t("inspector.commentLine", {
                  file: baseName,
                  line: hoveredLine.lineNo,
                })}
                className="absolute top-0 left-[36px] z-20 flex size-4 cursor-pointer items-center justify-center rounded-full bg-[var(--brand)] text-[var(--brand-fg)] shadow-[var(--shadow-control)] transition-opacity duration-[80ms] hover:scale-105"
              >
                <Plus className="size-3" strokeWidth={2.25} />
              </button>
            )}
            {markers.items.length > 0 && (
              <div
                className="pointer-events-none absolute right-0 bottom-0 z-10 w-3"
                style={{ top: markers.trackTop }}
              >
                {markers.items.map((marker, index) => {
                  const range = selection.ranges[index];
                  if (!range || !marker) return null;
                  const label = t("inspector.rangeJumpTo", { range: formatRange(range) });
                  return (
                    <Tooltip key={formatRange(range)} content={label} side="left">
                      <button
                        type="button"
                        aria-label={label}
                        onClick={() => goToRange(index)}
                        className="pointer-events-auto absolute right-0 flex min-h-2 w-3 cursor-pointer justify-end"
                        style={{ top: `${marker.top}%`, height: `${marker.height}%` }}
                      >
                        <span
                          className={cn(
                            "min-h-[3px] w-[5px] self-stretch rounded-full bg-[var(--brand)] transition-opacity duration-[120ms]",
                            index === selection.activeIndex ? "opacity-100" : "opacity-40",
                          )}
                        />
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      {/* Pinned File Comments & Active Line Comment Composer */}
      {(fileComments.length > 0 || draftLine !== null) && (
        <div className="ui-fade-up max-h-56 shrink-0 overflow-y-auto border-t border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-3.5 py-2.5 font-sans">
          {fileComments.length > 0 && (
            <div className="space-y-1.5">
              {fileComments.map((c) => (
                <div
                  key={c.id}
                  className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2 text-[12.5px]"
                >
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => {
                        const range = { start: c.lineNumber, end: c.lineNumber };
                        setSelection((prev) => ({ ...prev, picked: range }));
                        landOn(range);
                      }}
                      className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--fg-subtle)] hover:text-[var(--brand)]"
                    >
                      <MessageSquarePlus
                        className="size-3 text-[var(--brand)]"
                        strokeWidth={1.75}
                      />
                      <span className="font-mono tabular-nums">
                        {baseName}:{c.lineNumber}
                      </span>
                    </button>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[var(--fg)]">
                      {c.comment}
                    </p>
                  </div>
                  {onDeleteComment && (
                    <IconButton
                      small
                      label={t("common.delete")}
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

          {draftLine !== null && (
            <div className={cn(fileComments.length > 0 && "mt-2.5")}>
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-[var(--fg-subtle)]">
                <span className="truncate font-mono tabular-nums text-[var(--fg)]">
                  {baseName}:{draftLine.lineNo}
                  {draftLine.lineContent.trim() && (
                    <span className="ml-2 text-[var(--fg-subtle)]">
                      {draftLine.lineContent.trim().slice(0, 64)}
                    </span>
                  )}
                </span>
                <span className="shrink-0">{formatKeybindingDisplay("Mod+Enter")}</span>
              </div>
              <textarea
                ref={draftTextareaRef}
                rows={2}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                onKeyDown={handleDraftKeyDown}
                placeholder={t("inspector.commentPlaceholder")}
                className="ui-input w-full resize-none px-2.5 py-1.5 text-[12.5px] leading-[18px]"
              />
              <div className="mt-2 flex items-center justify-end gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDraftLine(null)}
                >
                  {t("common.cancel")}
                </Button>
                {onSendImmediateComment && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!draftText.trim()}
                    onClick={submitImmediateComment}
                  >
                    <Send className="size-3" strokeWidth={1.5} />
                    {t("inspector.sendLineToChat")}
                  </Button>
                )}
                <Button
                  variant="brand"
                  size="sm"
                  disabled={!draftText.trim()}
                  onClick={submitAddComment}
                >
                  {t("inspector.addReviewComment")}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
