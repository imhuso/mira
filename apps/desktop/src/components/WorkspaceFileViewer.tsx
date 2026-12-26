import { copyText } from "../lib/clipboard.ts";
import { defaultKeymap } from "@codemirror/commands";
import { foldGutter, foldKeymap } from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import {
  Check,
  ChevronRight,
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
  type OpenFileRequest,
} from "../lib/diff-parser.ts";
import { inlineArtifactAssets } from "../lib/html-artifact.ts";
import { sanitizeSvg, svgToLightboxDataUrl } from "../lib/svg-sanitize.ts";
import { useDelayedLoading } from "../lib/use-ui-motion.ts";
import type { LineReviewComment } from "./DiffViewer.tsx";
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

interface LineRange {
  readonly start: number;
  readonly end: number;
}

const setHighlightRangeEffect = StateEffect.define<LineRange | null>();

function buildRangeDecorations(
  doc: EditorState["doc"],
  range: LineRange | null,
): DecorationSet {
  if (!range || doc.lines === 0) {
    return Decoration.none;
  }
  const start = Math.max(1, Math.min(doc.lines, range.start));
  const end = Math.max(start, Math.min(doc.lines, range.end));
  const builder = new RangeSetBuilder<Decoration>();
  const lineDeco = Decoration.line({ class: "cm-mira-target-line" });
  for (let n = start; n <= end; n++) {
    const line = doc.line(n);
    builder.add(line.from, line.from, lineDeco);
  }
  return builder.finish();
}

const highlightRangeField = StateField.define<{
  range: LineRange | null;
  decorations: DecorationSet;
}>({
  create() {
    return { range: null, decorations: Decoration.none };
  },
  update(value, tr) {
    let nextRange = value.range;
    let changed = tr.docChanged;
    for (const ef of tr.effects) {
      if (ef.is(setHighlightRangeEffect)) {
        nextRange = ef.value;
        changed = true;
      }
    }
    if (!changed) {
      return value;
    }
    return {
      range: nextRange,
      decorations: buildRangeDecorations(tr.state.doc, nextRange),
    };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
});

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
  // A line target in an HTML file means the source, not the rendered page.
  const [mdViewMode, setMdViewMode] = useState<"preview" | "source">(() =>
    target.startLine && /\.html?$/i.test(target.path) ? "source" : "preview",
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

  const [selectedRange, setSelectedRange] = useState<LineRange | null>(() =>
    target.startLine
      ? { start: target.startLine, end: target.endLine ?? target.startLine }
      : null,
  );
  const selectedRangeRef = useRef<LineRange | null>(selectedRange);
  selectedRangeRef.current = selectedRange;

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

  const editorHostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const wrapCompartmentRef = useRef(new Compartment());
  const lastScrolledNonceRef = useRef<string>("");
  const skipInitialLoadRef = useRef<boolean>(Boolean(initialCached));
  const appliedLangPathRef = useRef<string | null>(null);
  const appliedWrapRef = useRef<boolean | null>(null);
  const appliedRangeRef = useRef<LineRange | null | undefined>(undefined);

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

  const scrollToLine = useCallback((lineNo: number) => {
    const view = viewRef.current;
    if (!view || lineNo <= 0 || view.state.doc.lines === 0) return;
    const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNo));
    const line = view.state.doc.line(clamped);
    view.dispatch({
      effects: EditorView.scrollIntoView(line.from, {
        y: "start",
        yMargin: 56,
      }),
    });
  }, []);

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
              const lineNo = view.state.doc.lineAt(line.from).number;
              const cur = selectedRangeRef.current;
              if (mouseEv.shiftKey && cur) {
                setSelectedRange({
                  start: Math.min(cur.start, lineNo),
                  end: Math.max(cur.start, lineNo),
                });
              } else {
                setSelectedRange((prev) =>
                  prev && prev.start === lineNo && prev.end === lineNo
                    ? null
                    : { start: lineNo, end: lineNo },
                );
              }
              return true;
            },
          },
        }),
        foldGutter({ openText: "⌄", closedText: "›" }),
        search({ top: true }),
        keymap.of([...searchKeymap, ...foldKeymap, ...defaultKeymap]),
        highlightRangeField,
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
    appliedRangeRef.current = selectedRangeRef.current;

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

    const initialEffects = [];
    if (selectedRangeRef.current) {
      initialEffects.push(setHighlightRangeEffect.of(selectedRangeRef.current));
    }
    if (target.startLine && view.state.doc.lines > 0) {
      const clamped = Math.max(1, Math.min(view.state.doc.lines, target.startLine));
      const line = view.state.doc.line(clamped);
      initialEffects.push(
        EditorView.scrollIntoView(line.from, { y: "start", yMargin: 56 }),
      );
      lastScrolledNonceRef.current = `${resolvedPath}:${target.startLine}:${target.endLine ?? ""}:${target.nonce ?? 0}`;
    }
    if (initialEffects.length > 0) {
      view.dispatch({ effects: initialEffects });
    }

    return () => {
      cancelled = true;
      if (onScroll) {
        view.scrollDOM.removeEventListener("scroll", onScroll);
      }
      view.destroy();
      viewRef.current = null;
      appliedLangPathRef.current = null;
      appliedWrapRef.current = null;
      appliedRangeRef.current = undefined;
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
        effects: setHighlightRangeEffect.of(selectedRangeRef.current),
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

  // Sync target line range from props
  useEffect(() => {
    if (target.startLine) {
      setSelectedRange({
        start: target.startLine,
        end: target.endLine ?? target.startLine,
      });
    } else {
      setSelectedRange(null);
    }
  }, [target.path, target.startLine, target.endLine, target.nonce]);

  // Apply range decoration to EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (!view || appliedRangeRef.current === selectedRange) return;
    appliedRangeRef.current = selectedRange;
    view.dispatch({
      effects: setHighlightRangeEffect.of(selectedRange),
    });
  }, [selectedRange]);

  // Scroll to target line once content is loaded and tab is visible
  useEffect(() => {
    const view = viewRef.current;
    if (!isActive || loading || showPlaceholder || !view || view.state.doc.lines === 0) return;
    view.requestMeasure();
    if (!target.startLine) return;
    const scrollKey = `${resolvedPath}:${target.startLine}:${target.endLine ?? ""}:${target.nonce ?? 0}`;
    if (lastScrolledNonceRef.current === scrollKey) return;
    lastScrolledNonceRef.current = scrollKey;
    requestAnimationFrame(() => {
      scrollToLine(target.startLine!);
    });
  }, [
    isActive,
    loading,
    showPlaceholder,
    docContent,
    resolvedPath,
    target.startLine,
    target.endLine,
    target.nonce,
    scrollToLine,
  ]);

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

  return (
    <div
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
          {selectedRange && !showRasterImagePreview && (
            <button
              type="button"
              onClick={() => {
                if (showMarkdownPreview || showSvgPreview || showHtmlPreview) {
                  setMdViewMode("source");
                } else {
                  scrollToLine(selectedRange.start);
                }
              }}
              className="mr-1 cursor-pointer rounded bg-[var(--brand-soft)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--brand)] tabular-nums"
            >
              {selectedRange.start === selectedRange.end
                ? `L${selectedRange.start}`
                : `L${selectedRange.start}–${selectedRange.end}`}
            </button>
          )}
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
              line={selectedRange?.start}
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
                        setSelectedRange({
                          start: c.lineNumber,
                          end: c.lineNumber,
                        });
                        scrollToLine(c.lineNumber);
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
