import { copyText } from "../lib/clipboard.ts";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FolderDown,
  Info,
  Lightbulb,
  ListOrdered,
  MessageSquare,
  OctagonAlert,
  WrapText,
} from "lucide-react";
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { useDisclosurePresence } from "../lib/use-ui-motion.ts";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../lib/role-display.ts";
import {
  getCachedImageSrc,
  isLikelyImagePath,
  loadImageSrc,
} from "../lib/attachment-client.ts";
import { openImageLightbox } from "./ImageLightbox.tsx";
import {
  MarkdownCsvBlock,
  parseDelimitedTable,
} from "./MarkdownCsvBlock.tsx";
import {
  MarkdownJsonBlock,
  tryParseStructuredJson,
} from "./MarkdownJsonBlock.tsx";
import {
  InlineExternalLink,
  InlineMailLink,
  InlineMiraInternalChip,
  InlinePluginEntityChip,
} from "./MarkdownEntityChips.tsx";
import { MarkdownMath } from "./MarkdownMath.tsx";
import { isRunnableHtml } from "../lib/html-artifact.ts";
import { MarkdownHtmlBlock } from "./MarkdownHtmlBlock.tsx";
import { MarkdownMermaidBlock } from "./MarkdownMermaidBlock.tsx";
import { MarkdownSvgBlock } from "./MarkdownSvgBlock.tsx";
import { MarkdownTable } from "./MarkdownTable.tsx";
import {
  ShellCodeBlockActions,
  type ShellRunStartedInfo,
} from "./ShellCodeBlockActions.tsx";
import { ShellRunInlineOutput } from "./ShellCommandBlock.tsx";
import { isExecutableShellFence } from "../lib/user-shell-client.ts";
import { isRemoteShell } from "../lib/core-client.ts";
import {
  FileTypeIcon,
  getFileTypeIconPathForLang,
} from "./ui/file-type-icon.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { hasAnsiEscape, parseAnsiLines } from "../lib/ansi-parser.ts";
import {
  getCachedHighlight,
  highlightCodeLines,
  type HighlightedLines,
} from "../lib/code-highlighter.ts";
import {
  highlightLinesSyncWithLezer,
  isSupportedCmLanguage,
  preloadCmLanguage,
} from "../lib/codemirror-setup.ts";
import {
  parseFileLocation,
  parseInlineCodeFileRef,
  prefetchWorkspaceFile,
  requestOpenFile,
  type OpenFileRequest,
} from "../lib/diff-parser.ts";
import {
  collectFileRanges,
  parseLinkFileRef,
  withMessageRanges,
} from "../lib/file-ranges.ts";
import {
  dispatchDeepLinkUri,
  recordSessionJump,
} from "../lib/app-navigator.ts";
import {
  compileContentDescriptors,
  createRemarkContentTextTokens,
  decodeEntityTokenUri,
  getContentRenderRegistryVersion,
  inferRepoSlugFromWorkspacePath,
  matchPluginContentLink,
  matchPluginInlineCode,
  MIRA_ENTITY_SCHEME,
  parseMiraInternalLink,
  registerFenceRenderer,
  registerInlineCodeRenderer,
  registerLinkRenderer,
  registerTextTokenizer,
  renderRegisteredFence,
  renderRegisteredInlineCode,
  renderRegisteredLink,
  subscribeContentRenderRegistry,
  type CompiledContentPatternRule,
  type ContentMatchRuntimeContext,
} from "../lib/content-render-registry.ts";
import { parseInlineAgentRef } from "../lib/inbox-report-format.ts";
import {
  getSessionPullRequestLinks,
  getSessionSourceBindings,
} from "../lib/session-links.ts";
import { useAgentHubStore } from "../store/agent-hub-store.ts";
import { useContentRenderStore } from "../store/content-render-store.ts";
import { defaultProjectName, pathKey, useProjectsStore } from "../store/projects-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import {
  hasMathSyntax,
  healStreamingMarkdown,
  isClosingFenceLine,
  matchCalloutPrefix,
  normalizeCjkEmphasis,
  normalizeLatexDelimiters,
  parseFenceInfo,
  splitDetailsBlocks,
  remarkHideHtmlComments,
  remarkStripEmphasisGuards,
  type CalloutKind,
} from "../lib/markdown-utils.ts";
import { sanitizeSvg } from "../lib/svg-sanitize.ts";

interface CodeBlockProps {
  readonly className?: string;
  readonly children: string;
  readonly streaming?: boolean;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly enableShellActions?: boolean;
  readonly inlineShellOutput?: boolean;
  readonly cwd?: string;
}

const COLLAPSE_LINE_THRESHOLD = 60;
const COLLAPSED_VISIBLE_LINES = 28;

const CSS_COLOR_TOKEN_RE =
  /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|rgba?\(\s*\d{1,3}(?:\s*,\s*|\s+)\d{1,3}(?:\s*,\s*|\s+)\d{1,3}(?:\s*[,/]\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)|hsla?\(\s*\d{1,3}(?:deg|rad|turn)?(?:\s*,\s*|\s+)\d{1,3}%(?:\s*,\s*|\s+)\d{1,3}%(?:\s*[,/]\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\))$/;

export function parseInlineColorSwatch(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 4 || trimmed.length > 48) return null;
  return CSS_COLOR_TOKEN_RE.test(trimmed) ? trimmed : null;
}

const CodeBlock = memo(function CodeBlock({
  className,
  children,
  streaming = false,
  onOpenFile,
  enableShellActions = false,
  inlineShellOutput = false,
  cwd,
}: CodeBlockProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [trackedShellRun, setTrackedShellRun] =
    useState<ShellRunStartedInfo | null>(null);

  const fence = useMemo(() => parseFenceInfo(className), [className]);
  const isAnsi = useMemo(
    () =>
      fence.rawLang === "ansi" ||
      fence.rawLang === "terminal" ||
      (!streaming && !fence.grammar && hasAnsiEscape(children)),
    [children, fence.grammar, fence.rawLang, streaming],
  );
  const ansiLines = useMemo(
    () => (isAnsi ? parseAnsiLines(children) : null),
    [children, isAnsi],
  );
  const langIconPath = useMemo(
    () =>
      fence.filePath
        ? null
        : getFileTypeIconPathForLang(fence.rawLang),
    [fence.filePath, fence.rawLang],
  );
  const lezerPseudoPath = fence.filePath ?? (fence.rawLang ? `snippet.${fence.rawLang}` : "");
  const [lezerReadyTick, setLezerReadyTick] = useState(0);
  const lezerSupported = Boolean(
    !isAnsi &&
      lezerPseudoPath &&
      fence.grammar !== "diff" &&
      isSupportedCmLanguage(lezerPseudoPath),
  );
  // Defer syntax highlighting while this code block is actively streaming so we don't
  // re-lex every intermediate prefix on every animation frame or pollute lezerLineCache.
  const lezerTokens = useMemo(
    () =>
      !streaming && lezerSupported
        ? highlightLinesSyncWithLezer(children, lezerPseudoPath)
        : null,
    // lezerReadyTick retriggers once the lazy Lezer grammar finishes loading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [children, lezerPseudoPath, lezerReadyTick, lezerSupported, streaming],
  );
  const cacheKey = fence.grammar ? `${fence.grammar}\0${children}` : "";
  const syncTokens =
    streaming || isAnsi || lezerTokens || lezerSupported
      ? null
      : getCachedHighlight(children, fence.grammar);
  const [asyncEntry, setAsyncEntry] = useState<{
    readonly key: string;
    readonly tokens: HighlightedLines;
  } | null>(null);

  useEffect(() => {
    if (streaming || isAnsi || lezerTokens) {
      return;
    }
    let cancelled = false;
    // For languages supported by Lezer, wait for the lightweight Lezer grammar
    // instead of eagerly booting the entire Shiki engine in parallel.
    if (lezerSupported) {
      void preloadCmLanguage(lezerPseudoPath).then((support) => {
        if (cancelled) return;
        if (support) {
          setLezerReadyTick((n) => n + 1);
          return;
        }
        if (fence.grammar) {
          void highlightCodeLines(children, fence.grammar).then((res) => {
            if (!cancelled && res) {
              setAsyncEntry({ key: cacheKey, tokens: res });
            }
          });
        }
      });
      return () => {
        cancelled = true;
      };
    }
    if (!fence.grammar || syncTokens) {
      return;
    }
    void highlightCodeLines(children, fence.grammar).then((res) => {
      if (!cancelled && res) {
        setAsyncEntry({ key: cacheKey, tokens: res });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    cacheKey,
    children,
    fence.grammar,
    isAnsi,
    lezerPseudoPath,
    lezerSupported,
    lezerTokens,
    streaming,
    syncTokens,
  ]);

  const tokens =
    syncTokens ?? (asyncEntry?.key === cacheKey ? asyncEntry.tokens : null);
  const isDiff = fence.grammar === "diff";
  const rawLines = useMemo(
    () => (streaming && !isAnsi && !isDiff ? [] : children.split("\n")),
    [children, isAnsi, isDiff, streaming],
  );
  const lineCount = ansiLines ? ansiLines.length : rawLines.length;
  const canCollapse = !streaming && lineCount > COLLAPSE_LINE_THRESHOLD;
  const isCollapsed = canCollapse && !expanded;
  const visibleLimit = isCollapsed ? COLLAPSED_VISIBLE_LINES : lineCount;
  const lineNoWidthCh = Math.max(2, String(lineCount).length);
  const showShellActions =
    enableShellActions &&
    !streaming &&
    !isRemoteShell() &&
    isExecutableShellFence(fence.rawLang, fence.filePath);

  const copy = () => {
    void copyText(children).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const renderLineGutter = (lineIdx: number) =>
    showLineNumbers ? (
      <span
        aria-hidden="true"
        style={{ minWidth: `${lineNoWidthCh + 1}ch` }}
        className="mr-3 inline-block select-none text-right font-mono text-[11px] text-[var(--fg-subtle)]/70 tabular-nums"
      >
        {lineIdx + 1}
      </span>
    ) : null;

  return (
    <div className="group/code relative my-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--code-bg)]">
      <div
        className={cn(
          "flex items-center justify-between border-b border-[var(--border)] px-3 text-[11px] text-[var(--fg-subtle)] select-none",
          showShellActions ? "h-9" : "h-7.5",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          {fence.filePath ? (
            <button
              type="button"
              onClick={() => {
                const target = parseFileLocation(fence.filePath!) ?? {
                  path: fence.filePath!,
                };
                if (onOpenFile) {
                  onOpenFile(target);
                } else {
                  requestOpenFile(target);
                }
              }}
              className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 truncate rounded px-1 py-0.5 font-sans text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
            >
              <FileTypeIcon path={fence.filePath} className="size-3.5 shrink-0" />
              <span className="truncate">{fence.filePath}</span>
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tracking-tight text-[var(--fg-subtle)]">
              {langIconPath && (
                <FileTypeIcon path={langIconPath} className="size-3 shrink-0" />
              )}
              <span>{fence.displayLang || "text"}</span>
            </span>
          )}
          {!streaming && lineCount >= 14 && (
            <span className="font-mono text-[10.5px] text-[var(--fg-subtle)]/80 tabular-nums">
              {t("code.lines", { count: lineCount })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          {/* Run / open-in-terminal are host shell actions, denied remotely. */}
          {showShellActions && (
            <ShellCodeBlockActions
              code={children}
              rawLang={fence.rawLang}
              cwd={cwd}
              defaultIncludeInContext={!inlineShellOutput}
              onRunStarted={inlineShellOutput ? setTrackedShellRun : undefined}
            />
          )}
          {!streaming && lineCount > 1 && (
            <IconButton
              small
              label={
                showLineNumbers
                  ? t("code.hideLineNumbers")
                  : t("code.showLineNumbers")
              }
              active={showLineNumbers}
              aria-pressed={showLineNumbers}
              onClick={() => setShowLineNumbers((v) => !v)}
            >
              <ListOrdered className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
          <IconButton
            small
            label={wrapped ? t("code.unwrap") : t("code.wrap")}
            active={wrapped}
            aria-pressed={wrapped}
            onClick={() => setWrapped((v) => !v)}
          >
            <WrapText className="size-3.5" strokeWidth={1.5} />
          </IconButton>
          <IconButton
            small
            label={copied ? t("code.copied") : t("code.copy")}
            onClick={copy}
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </div>
      </div>

      <div className="relative">
        <pre
          className={cn(
            "overflow-x-auto py-2.5 text-[12.5px] leading-[19px]",
            wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre",
          )}
        >
          <code className="block font-mono text-[var(--fg)]">
            {ansiLines
              ? ansiLines.slice(0, visibleLimit).map((lineSpans, lineIdx) => (
                  <span key={lineIdx} className="block px-3.5">
                    {renderLineGutter(lineIdx)}
                    {lineSpans.length === 0
                      ? "\n"
                      : lineSpans.map((span, spanIdx) => (
                          <span
                            key={spanIdx}
                            style={{
                              ...(span.fgVar ? { color: span.fgVar } : {}),
                              ...(span.bgVar ? { backgroundColor: span.bgVar } : {}),
                              ...(span.bold ? { fontWeight: 600 } : {}),
                              ...(span.dim ? { opacity: 0.65 } : {}),
                              ...(span.italic ? { fontStyle: "italic" } : {}),
                              ...(span.underline
                                ? { textDecoration: "underline" }
                                : {}),
                            }}
                          >
                            {span.text}
                          </span>
                        ))}
                    {lineIdx < visibleLimit - 1 ? "\n" : ""}
                  </span>
                ))
              : lezerTokens
                ? lezerTokens.slice(0, visibleLimit).map((lineTokens, lineIdx) => (
                    <span key={lineIdx} className="block px-3.5">
                      {renderLineGutter(lineIdx)}
                      {lineTokens.length === 0
                        ? "\n"
                        : lineTokens.map((tok, tokIdx) =>
                            tok.cls ? (
                              <span key={tokIdx} className={tok.cls}>
                                {tok.text}
                              </span>
                            ) : (
                              tok.text
                            ),
                          )}
                      {lineIdx < visibleLimit - 1 ? "\n" : ""}
                    </span>
                  ))
                : tokens
                  ? tokens.slice(0, visibleLimit).map((lineTokens, lineIdx) => {
                      const rawLine = rawLines[lineIdx] ?? "";
                      const diffTone = isDiff ? classifyDiffLine(rawLine) : null;
                      return (
                        <span
                          key={lineIdx}
                          style={diffLineStyle(diffTone)}
                          className="block px-3.5"
                        >
                          {renderLineGutter(lineIdx)}
                          {lineTokens.length === 0
                            ? "\n"
                            : lineTokens.map((tok, tokIdx) => (
                                <span
                                  key={tokIdx}
                                  className="shiki-token"
                                  style={
                                    {
                                      ...(tok.darkColor
                                        ? { "--shiki-dark": tok.darkColor }
                                        : {}),
                                      ...(tok.lightColor
                                        ? { "--shiki-light": tok.lightColor }
                                        : {}),
                                      ...(tok.italic
                                        ? { fontStyle: "italic" }
                                        : {}),
                                      ...(tok.bold ? { fontWeight: 600 } : {}),
                                    } as CSSProperties
                                  }
                                >
                                  {tok.content}
                                </span>
                              ))}
                          {lineIdx < visibleLimit - 1 ? "\n" : ""}
                        </span>
                      );
                    })
                  : isDiff
                    ? rawLines.slice(0, visibleLimit).map((rawLine, lineIdx) => {
                        const diffTone = classifyDiffLine(rawLine);
                        return (
                          <span
                            key={lineIdx}
                            style={diffLineStyle(diffTone)}
                            className={cn(
                              "block px-3.5",
                              diffTone === "add" && "text-[var(--success)]",
                              diffTone === "del" && "text-[var(--danger)]",
                              diffTone === "hunk" && "text-[var(--fg-subtle)]",
                            )}
                          >
                            {renderLineGutter(lineIdx)}
                            {rawLine}
                            {lineIdx < visibleLimit - 1 ? "\n" : ""}
                          </span>
                        );
                      })
                    : !streaming && (showLineNumbers || lineCount <= 200 || isCollapsed)
                      ? rawLines.slice(0, visibleLimit).map((rawLine, lineIdx) => (
                          <span key={lineIdx} className="block px-3.5">
                            {renderLineGutter(lineIdx)}
                            {lineCount <= 200
                              ? renderPlainCodeLineWithFileLinks(
                                  rawLine,
                                  onOpenFile,
                                )
                              : rawLine}
                            {lineIdx < visibleLimit - 1 ? "\n" : ""}
                          </span>
                        ))
                      : streaming
                        ? <StreamingChunkedCode code={children} />
                        : <span className="block px-3.5">{children}</span>}
          </code>
        </pre>

        {isCollapsed && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute right-0 bottom-0 left-0 h-12"
            style={{
              background:
                "linear-gradient(to bottom, transparent, var(--code-bg) 88%)",
            }}
          />
        )}
      </div>

      {canCollapse && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex h-7 w-full cursor-pointer items-center justify-center gap-1 border-t border-[var(--border)] bg-[var(--surface)]/55 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
        >
          {expanded ? (
            <>
              <ChevronUp className="size-3.5" strokeWidth={1.5} />
              <span>{t("code.collapseCode")}</span>
            </>
          ) : (
            <>
              <ChevronDown className="size-3.5" strokeWidth={1.5} />
              <span>{t("code.expandLines", { count: lineCount })}</span>
            </>
          )}
        </button>
      )}

      {inlineShellOutput && <ShellRunInlineOutput run={trackedShellRun} />}
    </div>
  );
});

// Matches workspace-like file:line[:col] references in stack traces / logs (skips http(s):// URLs).
const STACK_FILE_REF_RE =
  /(?<![A-Za-z0-9_:/.-])((?:\.?\.?\/)?(?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}):(\d+)(?::\d+)?(?![A-Za-z0-9_/.-])/g;

function renderPlainCodeLineWithFileLinks(
  line: string,
  onOpenFile?: (req: OpenFileRequest) => void,
): ReactNode {
  if (!line.includes("/") || !line.includes(":")) {
    return line || "\n";
  }
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  STACK_FILE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null = STACK_FILE_REF_RE.exec(line);
  while (match !== null) {
    const full = match[0];
    const filePath = match[1];
    const lineNum = Number(match[2]);
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    if (filePath && Number.isFinite(lineNum) && lineNum > 0) {
      const target: OpenFileRequest = { path: filePath, startLine: lineNum };
      nodes.push(
        <button
          key={`${match.index}-${full}`}
          type="button"
          onClick={() => {
            if (onOpenFile) {
              onOpenFile(target);
            } else {
              requestOpenFile(target);
            }
          }}
          className="cursor-pointer text-[var(--file-link-fg)] underline decoration-[var(--file-link-fg)]/40 underline-offset-2 transition-colors duration-[120ms] hover:decoration-[var(--file-link-fg)]"
        >
          {full}
        </button>,
      );
    } else {
      nodes.push(full);
    }
    lastIndex = match.index + full.length;
    match = STACK_FILE_REF_RE.exec(line);
  }
  if (nodes.length === 0) return line || "\n";
  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

function classifyDiffLine(line: string): "add" | "del" | "hunk" | null {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return "add";
  if (line.startsWith("-") && !line.startsWith("---")) return "del";
  return null;
}

function diffLineStyle(tone: "add" | "del" | "hunk" | null): CSSProperties | undefined {
  if (tone === "add") {
    return { background: "color-mix(in srgb, var(--success) 10%, transparent)" };
  }
  if (tone === "del") {
    return { background: "color-mix(in srgb, var(--danger) 10%, transparent)" };
  }
  if (tone === "hunk") {
    return { background: "var(--surface)" };
  }
  return undefined;
}

const STREAMING_CODE_CHUNK_LINES = 32;

const StreamingCodeChunk = memo(function StreamingCodeChunk({
  text,
}: {
  readonly text: string;
}) {
  return <span className="block px-3.5">{text}</span>;
});

function StreamingChunkedCode({ code }: { readonly code: string }) {
  const chunks = useMemo(() => {
    if (code.length < 1500) {
      return [code];
    }
    const out: string[] = [];
    let start = 0;
    let lineCount = 0;
    let pos = 0;
    while (pos < code.length) {
      const nl = code.indexOf("\n", pos);
      if (nl === -1) break;
      lineCount++;
      pos = nl + 1;
      if (lineCount === STREAMING_CODE_CHUNK_LINES) {
        out.push(code.slice(start, nl));
        start = pos;
        lineCount = 0;
      }
    }
    if (start < code.length || out.length === 0) {
      out.push(code.slice(start));
    }
    return out;
  }, [code]);

  if (chunks.length === 1) {
    return <span className="block px-3.5">{chunks[0]}</span>;
  }
  return (
    <>
      {chunks.map((chunk, idx) => (
        // Completed 32-line chunks are append-only during streaming so index key is stable.
        // eslint-disable-next-line react/no-array-index-key
        <StreamingCodeChunk key={idx} text={chunk} />
      ))}
    </>
  );
}

const CALLOUT_META: Record<
  CalloutKind,
  {
    readonly icon: typeof Info;
    readonly colorVar: string;
    readonly i18nKey: string;
  }
> = {
  note: { icon: Info, colorVar: "var(--info)", i18nKey: "markdown.callout.note" },
  tip: {
    icon: Lightbulb,
    colorVar: "var(--success)",
    i18nKey: "markdown.callout.tip",
  },
  important: {
    icon: Info,
    colorVar: "var(--info)",
    i18nKey: "markdown.callout.important",
  },
  warning: {
    icon: AlertTriangle,
    colorVar: "var(--warning)",
    i18nKey: "markdown.callout.warning",
  },
  caution: {
    icon: OctagonAlert,
    colorVar: "var(--danger)",
    i18nKey: "markdown.callout.caution",
  },
};

function tryExtractCallout(children: ReactNode): {
  kind: CalloutKind;
  body: ReactNode[];
} | null {
  const arr = Children.toArray(children);
  const firstIdx = arr.findIndex(
    (item) => !(typeof item === "string" && item.trim() === ""),
  );
  if (firstIdx === -1) return null;
  const firstEl = arr[firstIdx];
  if (!isValidElement<{ children?: ReactNode }>(firstEl)) return null;

  const innerArr = Children.toArray(firstEl.props.children);
  const firstInner = innerArr[0];
  if (typeof firstInner !== "string") return null;

  const matched = matchCalloutPrefix(firstInner);
  if (!matched) return null;

  const nextInner = matched.restFirstText
    ? [matched.restFirstText, ...innerArr.slice(1)]
    : innerArr.slice(1);

  const restBlocks = arr.slice(firstIdx + 1);
  const body =
    nextInner.length > 0
      ? [
          cloneElement(firstEl as ReactElement<{ children?: ReactNode }>, {
            key: "callout-first",
            children: nextInner,
          }),
          ...restBlocks,
        ]
      : restBlocks;

  return { kind: matched.kind, body };
}

function safeMarkdownUrlTransform(url: string): string {
  if (
    url.startsWith("file://") ||
    url.startsWith("agent://") ||
    url.startsWith("history://") ||
    url.startsWith("session://") ||
    url.startsWith("mira://") ||
    url.startsWith("mira-dev://") ||
    url.startsWith(MIRA_ENTITY_SCHEME) ||
    url.startsWith("data:image/") ||
    url.startsWith("blob:")
  ) {
    return url;
  }
  return defaultUrlTransform(url);
}

function isRemoteOrInlineImageUrl(src: string): boolean {
  return (
    /^https?:\/\//i.test(src) ||
    src.startsWith("data:") ||
    src.startsWith("blob:")
  );
}

const MarkdownImage = memo(function MarkdownImage(
  props: ComponentPropsWithoutRef<"img"> & { readonly cwd?: string },
) {
  const { t } = useTranslation();
  const { cwd: explicitCwd, ...imgProps } = props;
  const rawSrc = typeof imgProps.src === "string" ? imgProps.src.trim() : "";
  const altText = imgProps.alt ?? "";
  const isLocal = Boolean(
    rawSrc &&
      !isRemoteOrInlineImageUrl(rawSrc) &&
      (rawSrc.startsWith("file://") || isLikelyImagePath(rawSrc)),
  );
  const cwd = isLocal ? (explicitCwd ?? resolveActivePrefetchCwd()) : undefined;

  const [resolvedSrc, setResolvedSrc] = useState<string | undefined>(() => {
    if (!rawSrc) return undefined;
    if (!isLocal) return rawSrc;
    const cached = getCachedImageSrc(rawSrc, cwd);
    return cached?.status === "ready" ? cached.src : undefined;
  });

  useEffect(() => {
    if (!rawSrc) {
      setResolvedSrc(undefined);
      return;
    }
    if (!isLocal) {
      setResolvedSrc(rawSrc);
      return;
    }
    const cached = getCachedImageSrc(rawSrc, cwd);
    if (cached?.status === "ready" && cached.src) {
      setResolvedSrc(cached.src);
      return;
    }
    let cancelled = false;
    void loadImageSrc(rawSrc, cwd).then((res) => {
      if (!cancelled && res.status === "ready" && res.src) {
        setResolvedSrc(res.src);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cwd, isLocal, rawSrc]);

  if (!resolvedSrc) {
    if (isLocal) {
      return (
        <span className="my-2.5 block h-28 w-44 animate-pulse rounded-xl border border-[var(--border)] bg-[var(--surface)]" />
      );
    }
    return null;
  }

  const { onClick: _ignoredOnClick, className: _ignoredClass, ...imgRest } = imgProps;
  const previewLabel = altText || rawSrc;

  return (
    <button
      type="button"
      aria-label={t("attachments.previewAria", { name: previewLabel })}
      onClick={() =>
        openImageLightbox([
          {
            src: resolvedSrc,
            ...(isLocal ? { path: rawSrc, cwd } : {}),
            ...(altText ? { name: altText } : {}),
          },
        ])
      }
      className="my-3 inline-flex max-h-[420px] max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)]"
    >
      <img
        {...imgRest}
        src={resolvedSrc}
        loading="lazy"
        alt={altText}
        className="max-h-[420px] max-w-full object-contain"
      />
    </button>
  );
});

export interface MarkdownContentProps {
  readonly content: string;
  readonly streaming?: boolean;
  readonly className?: string;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly cwd?: string;
  readonly enableShellActions?: boolean;
  /** Render live shell execution status/output inline below executable code blocks (for non-chat surfaces). */
  readonly inlineShellOutput?: boolean;
  /** Hide `<!-- ... -->` comments like GitHub does; pass `false` to show the source text. Default `true`. */
  readonly hideHtmlComments?: boolean;
}

function resolveActivePrefetchCwd(): string | undefined {
  const s = useSessionStore.getState();
  const activeSession = s.sessions.find((x) => x.id === s.activeSessionId);
  if (activeSession?.cwd && activeSession.cwd !== ".") {
    return activeSession.cwd;
  }
  if (s.cwd && s.cwd !== ".") {
    return s.cwd;
  }
  const ps = useProjectsStore.getState();
  return ps.projects.find((p) => p.id === ps.activeProjectId)?.path;
}

function formatCompactInlineFileLabel(req: OpenFileRequest, rawLabel?: string): {
  readonly main: string;
  readonly lineSuffix: string | null;
} {
  const lineSuffix =
    req.startLine !== undefined
      ? req.endLine !== undefined && req.endLine > req.startLine
        ? `#L${req.startLine}-${req.endLine}`
        : `#L${req.startLine}`
      : null;

  if (rawLabel) {
    const trimmed = rawLabel.trim();
    if (/^#?L\d+(?:[-–]L?\d+)?$/i.test(trimmed)) {
      return { main: trimmed, lineSuffix: null };
    }
    // Strip leading @ or redundant line suffix if we already show lineSuffix
    const withoutLine = trimmed
      .replace(/#L\d+(?:-L?\d+)?$/i, "")
      .replace(/:\d+(?:-\d+)?$/, "");
    // Shorten deep absolute paths to crisp basename, keep short 1-2 segment relative paths readable
    const segments = withoutLine.replace(/^@/, "").split("/").filter(Boolean);
    const shortName =
      withoutLine.startsWith("/") || segments.length > 2
        ? (segments[segments.length - 1] ?? withoutLine)
        : withoutLine;
    return { main: shortName, lineSuffix };
  }

  const parts = req.path.split("/").filter(Boolean);
  return {
    main: parts[parts.length - 1] ?? req.path,
    lineSuffix,
  };
}

/** Adds the other ranges the whole message has for a file; nested blocks inherit it. */
const MessageFileRangesContext = createContext<
  ((ref: OpenFileRequest) => OpenFileRequest) | null
>(null);

function InlineFileChip({
  fileRef,
  labelText,
  children,
  onOpenFile,
  cwd,
}: {
  readonly fileRef: OpenFileRequest;
  readonly labelText?: string;
  readonly children?: ReactNode;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly cwd?: string;
}) {
  const addMessageRanges = useContext(MessageFileRangesContext);
  const formatted = formatCompactInlineFileLabel(fileRef, labelText);
  const fullLocation = formatted.lineSuffix
    ? `${fileRef.path}${formatted.lineSuffix}`
    : fileRef.path;
  return (
    <Tooltip content={fullLocation} side="top">
      <button
        type="button"
        onPointerEnter={() =>
          prefetchWorkspaceFile(fileRef.path, cwd ?? resolveActivePrefetchCwd())
        }
        onClick={() => {
          const target = addMessageRanges ? addMessageRanges(fileRef) : fileRef;
          if (onOpenFile) {
            onOpenFile(target);
          } else {
            requestOpenFile(target);
          }
        }}
        className="mira-file-chip"
      >
        <FileTypeIcon
          path={fileRef.path}
          className="size-[13.5px] translate-y-[1.5px] self-baseline"
        />
        <span>{labelText !== undefined ? formatted.main : children}</span>
        {formatted.lineSuffix && labelText !== undefined && (
          <span className="font-mono text-[0.82em] font-normal opacity-75 tabular-nums">
            {formatted.lineSuffix}
          </span>
        )}
      </button>
    </Tooltip>
  );
}

function InlineAgentChip({
  agentId,
  labelText,
  children,
}: {
  readonly agentId: string;
  readonly labelText?: string;
  readonly children?: ReactNode;
}) {
  const { t } = useTranslation();
  const agent = useAgentHubStore((s) => s.agentById[agentId]);
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const openHub = useAgentHubStore((s) => s.openHub);
  const selectSession = useSessionStore((s) => s.selectSession);

  const roleLabel = agent?.role
    ? getLocalizedRoleLabel(agent.role, t, roleLabels)
    : undefined;
  const displayName = agent?.name || labelText || agentId;
  const showRoleBadge = Boolean(
    roleLabel && roleLabel.toLowerCase() !== displayName.toLowerCase(),
  );
  const chipName =
    showRoleBadge && roleLabel
      ? stripRedundantRolePrefix(displayName, roleLabel)
      : displayName;
  const childSessionId = agent?.childSessionId;
  const tooltipText = childSessionId
    ? t("stream.inboxReport.openSubagentTooltip", { name: displayName })
    : t("stream.inboxReport.openAgentHubTooltip", { name: displayName });

  return (
    <Tooltip content={tooltipText} side="top">
      <button
        type="button"
        onClick={() => {
          if (childSessionId) {
            recordSessionJump(
              useSessionStore.getState().activeSessionId,
              childSessionId,
            );
            void selectSession(childSessionId);
          } else {
            openHub("all");
          }
        }}
        className="mira-agent-chip"
      >
        <Bot
          className="size-[12.5px] shrink-0 translate-y-[1.5px] self-baseline text-[var(--tone-agent)]"
          strokeWidth={1.5}
        />
        <span>{children && !agent?.name ? children : chipName}</span>
        {showRoleBadge && (
          <span className="text-[0.84em] font-normal text-[var(--fg-muted)]">
            {roleLabel}
          </span>
        )}
      </button>
    </Tooltip>
  );
}

interface ParsedInlineSessionRef {
  readonly sessionId: string;
  readonly turnIndex?: number;
  readonly canonicalUri: string;
}

export function parseInlineSessionRef(rawHref: string): ParsedInlineSessionRef | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  let rest = "";
  let isMiraScheme = false;
  if (
    lower.startsWith("mira://session/") ||
    lower.startsWith("mira:///session/") ||
    lower.startsWith("mira-dev://session/") ||
    lower.startsWith("mira-dev:///session/")
  ) {
    isMiraScheme = lower.startsWith("mira://");
    const prefix = lower.startsWith("mira:///session/")
      ? "mira:///session/"
      : lower.startsWith("mira://session/")
        ? "mira://session/"
        : lower.startsWith("mira-dev:///session/")
          ? "mira-dev:///session/"
          : "mira-dev://session/";
    rest = trimmed.slice(prefix.length);
  } else if (lower.startsWith("session://")) {
    rest = trimmed.slice("session://".length).replace(/^\/+/, "");
    const head = (rest.split(/[/?]/)[0] ?? "").toLowerCase();
    if (!head || head === "list" || head === "search") {
      return null;
    }
  } else if (
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/open(?:-done)?\/session\//i.test(
      trimmed,
    )
  ) {
    try {
      const parsed = new URL(trimmed);
      const openSessionPrefix = parsed.pathname.startsWith("/open-done/session/")
        ? "/open-done/session/"
        : "/open/session/";
      const seg = parsed.pathname
        .slice(openSessionPrefix.length)
        .replace(/\/+$/, "");
      const cleanParams = new URLSearchParams(parsed.searchParams);
      cleanParams.delete("sig");
      cleanParams.delete("exp");
      cleanParams.delete("_");
      const qs = cleanParams.toString();
      rest = `${seg}${qs ? `?${qs}` : ""}`;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const qIdx = rest.indexOf("?");
  const idSegment = (qIdx >= 0 ? rest.slice(0, qIdx) : rest)
    .replace(/\/+$/, "")
    .trim();
  if (!idSegment) return null;

  let sessionId = idSegment;
  try {
    sessionId = decodeURIComponent(idSegment);
  } catch {
    // Keep raw segment if percent-decoding fails
  }

  let turnIndex: number | undefined;
  const queryPart = qIdx >= 0 ? rest.slice(qIdx + 1) : "";
  if (queryPart) {
    const sp = new URLSearchParams(queryPart);
    const turnRaw = sp.get("turn");
    if (turnRaw !== null && /^\d+$/.test(turnRaw.trim())) {
      turnIndex = Number(turnRaw.trim());
    }
  }

  const canonicalUri = isMiraScheme
    ? trimmed
    : `mira://session/${encodeURIComponent(sessionId)}${
        turnIndex !== undefined ? `?turn=${turnIndex}` : ""
      }`;

  return {
    sessionId,
    ...(turnIndex !== undefined ? { turnIndex } : {}),
    canonicalUri,
  };
}

function InlineSessionChip({
  sessionRef,
  labelText,
  children,
}: {
  readonly sessionRef: ParsedInlineSessionRef;
  readonly labelText?: string;
  readonly children?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  const session = useSessionStore(
    (s) =>
      s.sessionsById[sessionRef.sessionId] ??
      s.sessions.find((x) => x.id === sessionRef.sessionId),
  );
  const storedTitle = useSessionStore(
    (s) => s.sessionTitles[sessionRef.sessionId],
  );
  const projects = useProjectsStore((s) => s.projects);

  const resolvedTitle = (storedTitle ?? session?.title ?? "").trim();
  const rawLabel = (labelText ?? "").trim();
  const isRawIdOrUri =
    !rawLabel ||
    rawLabel === sessionRef.sessionId ||
    rawLabel.toLowerCase().startsWith("mira://") ||
    rawLabel.toLowerCase().startsWith("session://");
  const displayTitle =
    (!isRawIdOrUri ? rawLabel : resolvedTitle) ||
    resolvedTitle ||
    sessionRef.sessionId.slice(0, 8);

  const projectName = useMemo(() => {
    const cwd = session?.projectCwd ?? session?.cwd;
    if (!cwd) return undefined;
    const norm = pathKey(cwd);
    const matched = projects.find((p) => pathKey(p.path) === norm);
    return matched?.name ?? defaultProjectName(cwd);
  }, [projects, session?.cwd, session?.projectCwd]);

  const isArchived = Boolean(session?.archived);
  const turnBadge =
    sessionRef.turnIndex !== undefined ? `#${sessionRef.turnIndex + 1}` : undefined;

  const tooltipParts: string[] = [
    isZh
      ? `打开会话：${resolvedTitle || displayTitle}`
      : `Open conversation: ${resolvedTitle || displayTitle}`,
  ];
  if (projectName) tooltipParts.push(projectName);
  if (isArchived) {
    tooltipParts.push(t("sessionSwitcher.archived"));
  }

  return (
    <Tooltip content={tooltipParts.join(" · ")} side="top">
      <button
        type="button"
        onClick={() => {
          void dispatchDeepLinkUri(sessionRef.canonicalUri, "ui");
        }}
        className="mira-session-chip"
      >
        {isArchived ? (
          <FolderDown
            className="size-[12.5px] shrink-0 translate-y-[1.5px] self-baseline text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
        ) : (
          <MessageSquare
            className="size-[12.5px] shrink-0 translate-y-[1.5px] self-baseline text-[var(--brand)]"
            strokeWidth={1.5}
          />
        )}
        <span>
          {!isRawIdOrUri && children
            ? children
            : displayTitle.length > 36
              ? `${displayTitle.slice(0, 35)}…`
              : displayTitle}
        </span>
        {turnBadge && (
          <span className="font-mono text-[0.84em] font-normal text-[var(--fg-muted)] tabular-nums">
            {turnBadge}
          </span>
        )}
        {isArchived && (
          <span className="text-[0.82em] font-normal text-[var(--fg-muted)]">
            {t("sessionSwitcher.archived")}
          </span>
        )}
      </button>
    </Tooltip>
  );
}

function extractPlainTextChild(children: ReactNode): string | undefined {
  if (typeof children === "string") return children;
  if (
    Array.isArray(children) &&
    children.length === 1 &&
    typeof children[0] === "string"
  ) {
    return children[0];
  }
  return undefined;
}

let builtinRenderersInstalled = false;

export function ensureBuiltinContentRenderers(): void {
  if (builtinRenderersInstalled) return;
  builtinRenderersInstalled = true;

  // --- Built-in Bare Internal URI Autolinker (mira:// / session:// / agent://) ---
  const BARE_INTERNAL_URI_RE =
    /\b(?:mira|mira-dev|session|agent):\/\/[^\s<>()[\]"'`，。；：！？、]+/gi;
  registerTextTokenizer({
    id: "builtin:internal-uri-autolink",
    order: 10,
    tokenize(text) {
      if (!text.includes("://")) return [];
      const out: Array<{
        start: number;
        end: number;
        raw: string;
        entityUri: string;
      }> = [];
      BARE_INTERNAL_URI_RE.lastIndex = 0;
      let m = BARE_INTERNAL_URI_RE.exec(text);
      while (m !== null) {
        const raw = m[0].replace(/[.,;:!?]+$/, "");
        if (raw.length > 8) {
          out.push({
            start: m.index,
            end: m.index + raw.length,
            raw,
            entityUri: raw,
          });
        }
        m = BARE_INTERNAL_URI_RE.exec(text);
      }
      return out;
    },
  });

  // --- Built-in Fence Renderers ---
  registerFenceRenderer({
    id: "builtin:svg",
    order: 20,
    render(ctx) {
      if (ctx.streaming || ctx.lang !== "svg") return null;
      return sanitizeSvg(ctx.code) !== null ? (
        <MarkdownSvgBlock source={ctx.code} />
      ) : null;
    },
  });
  registerFenceRenderer({
    id: "builtin:html",
    order: 25,
    render(ctx) {
      if (ctx.streaming) return null;
      if (ctx.lang === "widget") {
        return <MarkdownHtmlBlock source={ctx.code} kind="widget" />;
      }
      return ctx.lang === "html" && isRunnableHtml(ctx.code) ? (
        <MarkdownHtmlBlock source={ctx.code} kind="html" />
      ) : null;
    },
  });
  registerFenceRenderer({
    id: "builtin:mermaid",
    order: 30,
    render(ctx) {
      if (ctx.streaming || ctx.lang !== "mermaid") return null;
      return <MarkdownMermaidBlock source={ctx.code} />;
    },
  });
  registerFenceRenderer({
    id: "builtin:json",
    order: 40,
    render(ctx) {
      if (ctx.streaming || ctx.lang !== "json") return null;
      const parsedJson = tryParseStructuredJson(ctx.code);
      return parsedJson !== null ? (
        <MarkdownJsonBlock source={ctx.code} parsed={parsedJson} />
      ) : null;
    },
  });
  registerFenceRenderer({
    id: "builtin:csv",
    order: 45,
    render(ctx) {
      if (ctx.streaming || (ctx.lang !== "csv" && ctx.lang !== "tsv")) return null;
      const delimiter = ctx.lang === "tsv" ? "\t" : ",";
      const parsed = parseDelimitedTable(ctx.code, delimiter);
      return parsed !== null ? (
        <MarkdownCsvBlock
          source={ctx.code}
          kind={ctx.lang}
          parsed={parsed}
        />
      ) : null;
    },
  });

  // --- Built-in & Plugin Inline Code Renderers ---
  registerInlineCodeRenderer({
    id: "builtin:agent-code",
    order: 10,
    render(ctx) {
      if (ctx.streaming) return null;
      const agentRef = parseInlineAgentRef(ctx.text);
      return agentRef ? <InlineAgentChip agentId={agentRef} /> : null;
    },
  });
  registerInlineCodeRenderer({
    id: "builtin:file-code",
    order: 20,
    render(ctx) {
      if (ctx.streaming) return null;
      const fileRef = parseInlineCodeFileRef(ctx.text);
      return fileRef ? (
        <InlineFileChip
          fileRef={fileRef}
          labelText={ctx.text}
          onOpenFile={ctx.onOpenFile}
          cwd={ctx.workspaceCwd}
        />
      ) : null;
    },
  });
  registerInlineCodeRenderer({
    id: "plugin:ui-content-inline-code",
    order: 50,
    render(ctx) {
      if (ctx.streaming || ctx.compiledRules.length === 0) return null;
      const matched = matchPluginInlineCode(ctx.text, ctx.compiledRules, ctx);
      return matched ? (
        <InlinePluginEntityChip
          entity={matched}
          workspaceCwd={ctx.workspaceCwd}
          activeSessionId={ctx.activeSessionId}
        />
      ) : null;
    },
  });
  registerInlineCodeRenderer({
    id: "builtin:color-swatch",
    order: 70,
    render(ctx) {
      const swatchColor = parseInlineColorSwatch(ctx.text);
      if (!swatchColor) return null;
      return (
        <code className="inline-flex items-center gap-1.5 font-mono">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 shrink-0 rounded-[3px] border border-[var(--border-strong)]"
            style={{ backgroundColor: swatchColor }}
          />
          <span>{ctx.children}</span>
        </code>
      );
    },
  });

  // --- Built-in & Plugin Link Renderers ---
  registerLinkRenderer({
    id: "builtin:entity-token",
    order: 5,
    render(ctx) {
      const entity = decodeEntityTokenUri(ctx.href);
      return entity ? (
        <InlinePluginEntityChip
          entity={entity}
          workspaceCwd={ctx.workspaceCwd}
          activeSessionId={ctx.activeSessionId}
        />
      ) : null;
    },
  });
  registerLinkRenderer({
    id: "builtin:agent-link",
    order: 10,
    render(ctx) {
      const agentRef = parseInlineAgentRef(ctx.href);
      if (!agentRef) return null;
      return (
        <InlineAgentChip
          agentId={agentRef}
          {...(ctx.plainTextLabel !== undefined
            ? { labelText: ctx.plainTextLabel }
            : {})}
        >
          {ctx.children}
        </InlineAgentChip>
      );
    },
  });
  registerLinkRenderer({
    id: "builtin:session-link",
    order: 20,
    render(ctx) {
      const sessionRef = parseInlineSessionRef(ctx.href);
      if (!sessionRef) return null;
      return (
        <InlineSessionChip
          sessionRef={sessionRef}
          {...(ctx.plainTextLabel !== undefined
            ? { labelText: ctx.plainTextLabel }
            : {})}
        >
          {ctx.children}
        </InlineSessionChip>
      );
    },
  });
  registerLinkRenderer({
    id: "builtin:mira-internal-link",
    order: 30,
    render(ctx) {
      const internal = parseMiraInternalLink(ctx.href);
      if (!internal) return null;
      return (
        <InlineMiraInternalChip
          link={internal}
          plainTextLabel={ctx.plainTextLabel}
        >
          {ctx.children}
        </InlineMiraInternalChip>
      );
    },
  });
  registerLinkRenderer({
    id: "builtin:file-link",
    order: 40,
    render(ctx) {
      const fileLoc = parseLinkFileRef(ctx.href);
      if (!fileLoc?.path) return null;
      return (
        <InlineFileChip
          fileRef={fileLoc}
          onOpenFile={ctx.onOpenFile}
          cwd={ctx.workspaceCwd}
          {...(ctx.plainTextLabel !== undefined
            ? { labelText: ctx.plainTextLabel }
            : {})}
        >
          {ctx.children}
        </InlineFileChip>
      );
    },
  });
  registerLinkRenderer({
    id: "plugin:ui-content-links",
    order: 60,
    render(ctx) {
      if (ctx.compiledRules.length === 0) return null;
      const matched = matchPluginContentLink(
        ctx.href,
        ctx.plainTextLabel,
        ctx.compiledRules,
        ctx,
      );
      return matched ? (
        <InlinePluginEntityChip
          entity={matched}
          workspaceCwd={ctx.workspaceCwd}
          activeSessionId={ctx.activeSessionId}
        />
      ) : null;
    },
  });
  registerLinkRenderer({
    id: "builtin:mailto-link",
    order: 180,
    render(ctx) {
      if (!ctx.href.toLowerCase().startsWith("mailto:")) return null;
      return (
        <InlineMailLink
          href={ctx.href}
          plainTextLabel={ctx.plainTextLabel}
        >
          {ctx.children}
        </InlineMailLink>
      );
    },
  });
  registerLinkRenderer({
    id: "builtin:external-link",
    order: 200,
    render(ctx) {
      if (
        !ctx.href.startsWith("http://") &&
        !ctx.href.startsWith("https://")
      ) {
        return null;
      }
      return (
        <InlineExternalLink
          href={ctx.href}
          plainTextLabel={ctx.plainTextLabel}
        >
          {ctx.children}
        </InlineExternalLink>
      );
    },
  });
}

ensureBuiltinContentRenderers();

const MarkdownDetailsBlock = memo(function MarkdownDetailsBlock({
  summary,
  body,
  defaultOpen,
  onOpenFile,
  cwd,
  enableShellActions,
  inlineShellOutput,
  hideHtmlComments,
}: {
  readonly summary: string;
  readonly body: string;
  readonly defaultOpen: boolean;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly cwd?: string;
  readonly enableShellActions?: boolean;
  readonly inlineShellOutput?: boolean;
  readonly hideHtmlComments: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const bodyPresence = useDisclosurePresence(open);
  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)]/35">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-[12.5px] font-medium text-[var(--fg)] transition-colors duration-[120ms] hover:bg-[var(--hover)]"
      >
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[120ms]",
            open && "rotate-90",
          )}
          strokeWidth={1.75}
        />
        <span className="min-w-0 truncate">
          {summary || t("markdown.details.defaultSummary")}
        </span>
      </button>
      <div
        className="ui-disclosure"
        data-open={open ? "true" : "false"}
        inert={!open || undefined}
      >
        <div className="ui-disclosure-inner">
          {bodyPresence.mounted && (
            <div className="border-t border-[var(--border)] px-3.5 py-2.5">
              <MarkdownContent
                content={body}
                streaming={false}
                onOpenFile={onOpenFile}
                cwd={cwd}
                enableShellActions={enableShellActions}
                inlineShellOutput={inlineShellOutput}
                hideHtmlComments={hideHtmlComments}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export interface MarkdownRuntimeContextValue {
  readonly activeSessionId?: string;
  readonly workspaceCwd?: string;
  readonly activeRepoSlug?: string;
}

/**
 * Optional runtime context provided once by `MessageStream` so every rendered
 * `MarkdownContent` bubble avoids subscribing individually to `useSessionStore`.
 */
export const MarkdownRuntimeContext =
  createContext<MarkdownRuntimeContextValue | null>(null);

const SPLIT_CACHE_ANCHOR_LEN = 64;

export interface IncrementalSplitCache {
  committedLen: number;
  committedHead: string;
  committedTail: string;
  completed: readonly string[];
}

interface OpenStreamingCodeFence {
  readonly prosePrefix: string;
  readonly info: string;
  readonly code: string;
}

/**
 * Detects an unclosed fenced code block at the end of a streaming markdown tail
 * (even when preceded immediately by prose or list items without a blank line),
 * isolating the frozen prose prefix from the actively growing code body so
 * Remark/Rehype never re-parses O(L²) code tokens on every animation frame.
 * Scans using `indexOf("\n")` to avoid allocating a full `split("\n")` line array.
 */
export function extractOpenStreamingCodeFence(
  raw: string,
): OpenStreamingCodeFence | null {
  if (!raw.includes("```") && !raw.includes("~~~")) {
    return null;
  }
  const len = raw.length;
  let inFence = false;
  let fenceChar: "`" | "~" = "`";
  let fenceLen = 0;
  let fenceIndent = 0;
  let fenceInfo = "";
  let openLineStart = -1;
  let openLineBodyStart = -1;

  let pos = 0;
  while (pos <= len) {
    const nl = raw.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    // Fast char-level check before regex: skip lines that cannot start a fence (<=6 spaces + ` or ~)
    let scan = pos;
    const indentLimit = Math.min(lineEnd, pos + 6);
    while (scan < indentLimit && raw.charCodeAt(scan) === 32) {
      scan++;
    }
    const ch = scan < lineEnd ? raw.charCodeAt(scan) : 0;
    if (ch === 96 || ch === 126) {
      let runEnd = scan;
      while (runEnd < lineEnd && raw.charCodeAt(runEnd) === ch) {
        runEnd++;
      }
      const markerLen = runEnd - scan;
      if (markerLen >= 3) {
        const markerChar: "`" | "~" = ch === 96 ? "`" : "~";
        const rest = raw.slice(runEnd, lineEnd);
        if (!inFence) {
          // Backtick info strings cannot contain backticks in CommonMark
          if (!(markerChar === "`" && rest.includes("`"))) {
            inFence = true;
            fenceChar = markerChar;
            fenceLen = markerLen;
            fenceIndent = scan - pos;
            fenceInfo = rest.trim();
            openLineStart = pos;
            openLineBodyStart = nl === -1 ? len : nl + 1;
          }
        } else if (
          markerChar === fenceChar &&
          markerLen >= fenceLen &&
          rest.trim() === ""
        ) {
          inFence = false;
          openLineStart = -1;
          openLineBodyStart = -1;
        }
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }

  if (!inFence || openLineStart < 0) {
    return null;
  }

  const prosePrefix =
    openLineStart > 0 ? raw.slice(0, openLineStart - 1) : "";
  const rawBody = openLineBodyStart < len ? raw.slice(openLineBodyStart) : "";
  const code =
    fenceIndent > 0 && rawBody.length > 0
      ? rawBody
          .split("\n")
          .map((l) => {
            let strip = 0;
            while (strip < fenceIndent && l.charCodeAt(strip) === 32) {
              strip++;
            }
            return strip > 0 ? l.slice(strip) : l;
          })
          .join("\n")
      : rawBody;

  return {
    prosePrefix,
    info: fenceInfo,
    code,
  };
}

const FENCE_LINE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_LINE_RE = /^ {0,3}(?:[-*+]\s|\d+[.)]\s)/;
const ORDERED_LIST_LINE_RE = /^ {0,3}\d+[.)]\s/;
const LINK_DEF_LINE_RE = /^ {0,3}\[[^\]]+\]:/;

function canSplitAcrossBlankLine(prevNonEmpty: string, nextLine: string): boolean {
  if (nextLine.trim() === "") return false;
  // Indented continuation or link reference definition cannot safely split.
  if (nextLine.charCodeAt(0) === 32 || nextLine.charCodeAt(0) === 9) {
    if (!LIST_ITEM_LINE_RE.test(nextLine) && !/^ {0,3}(?:#|>|\||`{3,}|~{3,})/.test(nextLine)) {
      return false;
    }
  }
  if (LINK_DEF_LINE_RE.test(nextLine)) return false;

  // Keep consecutive list items (loose lists) together so ordered numbering stays intact.
  const prevIsList = LIST_ITEM_LINE_RE.test(prevNonEmpty);
  const nextIsList = LIST_ITEM_LINE_RE.test(nextLine);
  if (prevIsList && nextIsList) return false;
  if (ORDERED_LIST_LINE_RE.test(nextLine) && prevIsList) return false;

  // Keep consecutive blockquotes and table blocks together.
  const prevTrim = prevNonEmpty.trimStart();
  const nextTrim = nextLine.trimStart();
  if (prevTrim.startsWith(">") && nextTrim.startsWith(">")) return false;
  if (prevTrim.startsWith("|") && nextTrim.startsWith("|")) return false;

  return true;
}

/**
 * Splits a long streaming markdown string into immutable completed blocks +
 * a small trailing active block. Uses an optional incremental cache with O(1)
 * boundary validation so append-only streaming only scans the small trailing
 * tail instead of re-splitting and re-scanning the entire message from line 0.
 */
export function splitStreamingMarkdownBlocks(
  content: string,
  cache?: IncrementalSplitCache | null,
): {
  readonly completed: readonly string[];
  readonly trailing: string;
} {
  if (content.length < 400) {
    if (cache) {
      cache.committedLen = 0;
      cache.committedHead = "";
      cache.committedTail = "";
      cache.completed = [];
    }
    return { completed: [], trailing: content };
  }

  const canReuse =
    Boolean(cache) &&
    cache!.committedLen > 0 &&
    content.length >= cache!.committedLen &&
    content.startsWith(cache!.committedHead) &&
    content.slice(
      cache!.committedLen - cache!.committedTail.length,
      cache!.committedLen,
    ) === cache!.committedTail;

  const scanOffset = canReuse ? cache!.committedLen : 0;
  const tail = scanOffset > 0 ? content.slice(scanOffset) : content;
  const lines = tail.split("\n");
  const newlyCompleted: string[] = [];
  let blockStart = 0;
  let lastNonEmptyLine = "";
  let inFence = false;
  let fenceChar: "`" | "~" = "`";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence) {
      const fenceMatch = FENCE_LINE_OPEN_RE.exec(line);
      if (fenceMatch?.[1]) {
        const marker = fenceMatch[1];
        const rest = fenceMatch[2] ?? "";
        if (!(marker[0] === "`" && rest.includes("`"))) {
          inFence = true;
          fenceChar = marker[0] as "`" | "~";
          fenceLen = marker.length;
          lastNonEmptyLine = line;
          continue;
        }
      }
    } else {
      if (isClosingFenceLine(line, fenceChar, fenceLen)) {
        inFence = false;
        // Commit a completed fenced code block immediately once a subsequent line exists
        // so large code blocks do not stay in `trailing` waiting for a blank line.
        if (i + 1 < lines.length) {
          const chunk = lines.slice(blockStart, i + 1).join("\n");
          if (chunk.trim().length > 0) {
            newlyCompleted.push(chunk);
            blockStart = i + 1;
            lastNonEmptyLine = "";
          }
        }
      }
      continue;
    }

    if (line.trim() === "") {
      if (i > blockStart && i + 1 < lines.length) {
        const nextLine = lines[i + 1]!;
        if (canSplitAcrossBlankLine(lastNonEmptyLine, nextLine)) {
          const chunk = lines.slice(blockStart, i).join("\n");
          if (chunk.trim().length > 0) {
            newlyCompleted.push(chunk);
            blockStart = i + 1;
            lastNonEmptyLine = "";
          }
        }
      }
    } else {
      lastNonEmptyLine = line;
    }
  }

  const prevCompleted = canReuse ? cache!.completed : [];
  if (newlyCompleted.length === 0) {
    if (prevCompleted.length === 0) {
      if (cache) {
        cache.committedLen = 0;
        cache.committedHead = "";
        cache.committedTail = "";
        cache.completed = [];
      }
      return { completed: [], trailing: content };
    }
    return { completed: prevCompleted, trailing: tail };
  }

  const completed =
    prevCompleted.length > 0
      ? [...prevCompleted, ...newlyCompleted]
      : newlyCompleted;
  const trailing = lines.slice(blockStart).join("\n");
  const nextCommittedLen = content.length - trailing.length;
  if (cache) {
    cache.committedLen = nextCommittedLen;
    cache.committedHead = content.slice(
      0,
      Math.min(nextCommittedLen, SPLIT_CACHE_ANCHOR_LEN),
    );
    cache.committedTail = content.slice(
      Math.max(0, nextCommittedLen - SPLIT_CACHE_ANCHOR_LEN),
      nextCommittedLen,
    );
    cache.completed = completed;
  }
  return { completed, trailing };
}

const StaticMarkdownBlock = memo(function StaticMarkdownBlock({
  content,
  components,
  remarkPluginsBase,
  remarkPluginsWithMath,
  rulesRevision: _rulesRevision,
}: {
  readonly content: string;
  readonly components: Components;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly remarkPluginsBase: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly remarkPluginsWithMath: any[];
  readonly rulesRevision: string;
}) {
  const withMath = useMemo(() => hasMathSyntax(content), [content]);
  const prepared = useMemo(
    () =>
      normalizeCjkEmphasis(
        withMath ? normalizeLatexDelimiters(content) : content,
      ),
    [content, withMath],
  );
  return (
    <ReactMarkdown
      remarkPlugins={withMath ? remarkPluginsWithMath : remarkPluginsBase}
      urlTransform={safeMarkdownUrlTransform}
      components={components}
    >
      {prepared}
    </ReactMarkdown>
  );
});

const compiledDescriptorsCache = new WeakMap<
  readonly unknown[],
  readonly CompiledContentPatternRule[]
>();

function getCachedCompiledContentDescriptors(
  descriptors: Parameters<typeof compileContentDescriptors>[0],
): readonly CompiledContentPatternRule[] {
  const cached = compiledDescriptorsCache.get(descriptors);
  if (cached) return cached;
  const compiled = compileContentDescriptors(descriptors);
  compiledDescriptorsCache.set(descriptors, compiled);
  return compiled;
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  streaming = false,
  className,
  onOpenFile,
  cwd,
  enableShellActions = false,
  inlineShellOutput = false,
  hideHtmlComments = true,
}: MarkdownContentProps) {
  const { t } = useTranslation();
  const contentDescriptors = useContentRenderStore((s) => s.descriptors);
  const registryVer = useSyncExternalStore(
    subscribeContentRenderRegistry,
    getContentRenderRegistryVersion,
    getContentRenderRegistryVersion,
  );
  const providedRuntimeCtx = useContext(MarkdownRuntimeContext);
  const storeActiveSessionId = useSessionStore((s) =>
    providedRuntimeCtx ? undefined : (s.activeSessionId ?? undefined),
  );
  const storeActiveSessionCwd = useSessionStore((s) => {
    if (providedRuntimeCtx) return undefined;
    const sess = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    return sess?.cwd;
  });
  const storeActiveSessionProjectCwd = useSessionStore((s) => {
    if (providedRuntimeCtx) return undefined;
    const sess = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    return sess?.projectCwd;
  });
  const storeActiveBoundRepoSlug = useSessionStore((s) => {
    if (providedRuntimeCtx) return undefined;
    const sess = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    if (!sess) return undefined;
    const boundSrcRepo = getSessionSourceBindings(sess).find((b) => b.repo)?.repo;
    if (boundSrcRepo) return boundSrcRepo;
    return getSessionPullRequestLinks(sess).find((p) => p.repo)?.repo;
  });
  const activeSessionId = providedRuntimeCtx
    ? providedRuntimeCtx.activeSessionId
    : storeActiveSessionId;
  const effectiveCwd =
    cwd ??
    (providedRuntimeCtx ? providedRuntimeCtx.workspaceCwd : storeActiveSessionCwd) ??
    resolveActivePrefetchCwd();

  const activeRepoSlug = useMemo(
    () =>
      providedRuntimeCtx
        ? (providedRuntimeCtx.activeRepoSlug ??
          inferRepoSlugFromWorkspacePath(effectiveCwd))
        : (storeActiveBoundRepoSlug ??
          inferRepoSlugFromWorkspacePath(
            effectiveCwd ?? storeActiveSessionProjectCwd,
          )),
    [
      providedRuntimeCtx,
      storeActiveBoundRepoSlug,
      storeActiveSessionProjectCwd,
      effectiveCwd,
    ],
  );

  const compiledRules = useMemo(
    () => getCachedCompiledContentDescriptors(contentDescriptors),
    [contentDescriptors],
  );

  const rulesRevision = useMemo(
    () =>
      `${registryVer}:${activeRepoSlug ?? ""}:${contentDescriptors
        .map((d) => `${d.pluginId}:${d.id}:${d.patterns.length}`)
        .join(",")}`,
    [activeRepoSlug, contentDescriptors, registryVer],
  );

  const textTokenSnapshotRef = useRef<{
    readonly rules: readonly CompiledContentPatternRule[];
    readonly ctx: ContentMatchRuntimeContext;
  }>({
    rules: compiledRules,
    ctx: {
      ...(activeRepoSlug ? { activeRepoSlug } : {}),
      ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
      ...(activeSessionId ? { activeSessionId } : {}),
    },
  });
  textTokenSnapshotRef.current = {
    rules: compiledRules,
    ctx: {
      ...(activeRepoSlug ? { activeRepoSlug } : {}),
      ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
      ...(activeSessionId ? { activeSessionId } : {}),
    },
  };

  const remarkTextTokens = useMemo(
    () => createRemarkContentTextTokens(() => textTokenSnapshotRef.current),
    [],
  );
  const remarkPluginsBase = useMemo(
    () =>
      hideHtmlComments
        ? [remarkGfm, remarkStripEmphasisGuards, remarkHideHtmlComments, remarkTextTokens]
        : [remarkGfm, remarkStripEmphasisGuards, remarkTextTokens],
    [hideHtmlComments, remarkTextTokens],
  );
  const remarkPluginsWithMath = useMemo(
    () =>
      hideHtmlComments
        ? [
            remarkGfm,
            remarkMath,
            remarkStripEmphasisGuards,
            remarkHideHtmlComments,
            remarkTextTokens,
          ]
        : [remarkGfm, remarkMath, remarkStripEmphasisGuards, remarkTextTokens],
    [hideHtmlComments, remarkTextTokens],
  );
  // Skip regex entity tokenization on the mutating trailing tail during active streaming;
  // frozen completed blocks and the final settled render still run `remarkTextTokens`.
  const remarkPluginsStreamingBase = useMemo(
    () =>
      hideHtmlComments
        ? [remarkGfm, remarkStripEmphasisGuards, remarkHideHtmlComments]
        : [remarkGfm, remarkStripEmphasisGuards],
    [hideHtmlComments],
  );
  const remarkPluginsStreamingWithMath = useMemo(
    () =>
      hideHtmlComments
        ? [remarkGfm, remarkMath, remarkStripEmphasisGuards, remarkHideHtmlComments]
        : [remarkGfm, remarkMath, remarkStripEmphasisGuards],
    [hideHtmlComments],
  );

  const detailsSegments = useMemo(
    () => (streaming ? null : splitDetailsBlocks(content)),
    [content, streaming],
  );
  const splitCacheRef = useRef<IncrementalSplitCache>({
    committedLen: 0,
    committedHead: "",
    committedTail: "",
    completed: [],
  });
  const split = useMemo(
    () =>
      !detailsSegments &&
      (streaming ||
        content.length > 2500 ||
        splitCacheRef.current.completed.length > 0)
        ? splitStreamingMarkdownBlocks(content, splitCacheRef.current)
        : null,
    [content, detailsSegments, streaming],
  );
  const trailingRaw = split ? split.trailing : content;
  const openStreamingFence = useMemo(
    () =>
      streaming && !detailsSegments
        ? extractOpenStreamingCodeFence(trailingRaw)
        : null,
    [detailsSegments, streaming, trailingRaw],
  );
  const activeMarkdownTail = openStreamingFence
    ? openStreamingFence.prosePrefix
    : trailingRaw;
  const trailingHasMath = useMemo(
    () =>
      !detailsSegments &&
      activeMarkdownTail.length > 0 &&
      hasMathSyntax(activeMarkdownTail),
    [activeMarkdownTail, detailsSegments],
  );
  const prepared = useMemo(
    () =>
      detailsSegments || activeMarkdownTail.length === 0
        ? ""
        : normalizeCjkEmphasis(
            trailingHasMath
              ? normalizeLatexDelimiters(
                  healStreamingMarkdown(activeMarkdownTail, !openStreamingFence && streaming),
                )
              : healStreamingMarkdown(activeMarkdownTail, !openStreamingFence && streaming),
          ),
    [activeMarkdownTail, detailsSegments, openStreamingFence, streaming, trailingHasMath],
  );

  // Streaming-independent base components so `staticComponents` never invalidates
  // when `streaming` flips true -> false at turn completion.
  const baseComponents = useMemo<Components>(
    () => ({
      pre({ children }) {
        return <>{children}</>;
      },
      blockquote({ children }) {
        const callout = tryExtractCallout(children);
        if (callout) {
          const meta = CALLOUT_META[callout.kind];
          const Icon = meta.icon;
          return (
            <div
              role="note"
              style={{
                background: `color-mix(in srgb, ${meta.colorVar} 6%, transparent)`,
                borderColor: `color-mix(in srgb, ${meta.colorVar} 16%, transparent)`,
              }}
              className="my-2.5 rounded-[10px] border px-3.5 py-2 text-[var(--fg)]"
            >
              <div className="mb-0.5 flex items-center gap-1.5 text-[12px] font-medium">
                <Icon
                  className="size-3.5 shrink-0"
                  style={{ color: meta.colorVar }}
                  strokeWidth={1.75}
                />
                <span>{t(meta.i18nKey)}</span>
              </div>
              {callout.body.length > 0 && (
                <div className="mira-callout-body text-[13px] leading-[20px] text-[var(--fg)]">
                  {callout.body}
                </div>
              )}
            </div>
          );
        }
        return <blockquote>{children}</blockquote>;
      },
      input(props: ComponentPropsWithoutRef<"input">) {
        if (props.type === "checkbox") {
          const checked = Boolean(props.checked);
          return (
            <span
              role="checkbox"
              aria-checked={checked}
              className={cn(
                "mr-2 inline-flex size-3.5 translate-y-[2px] items-center justify-center rounded-[4px] border align-baseline",
                checked
                  ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]"
                  : "border-[var(--border-strong)] bg-[var(--surface)]",
              )}
            >
              {checked && <Check className="size-2.5" strokeWidth={2.5} />}
            </span>
          );
        }
        return <input {...props} />;
      },
      hr() {
        return <hr className="my-3 border-0 border-t border-[var(--border)]" />;
      },
      img(props: ComponentPropsWithoutRef<"img">) {
        return <MarkdownImage {...props} cwd={cwd} />;
      },
    }),
    [t, cwd],
  );

  // Stable component map: an inline object gives every tag a new component
  // type per streamed token, remounting tables/code (hover flicker, lost state).
  const components = useMemo<Components>(() => ({
          ...baseComponents,
          code(props: ComponentPropsWithoutRef<"code"> & { node?: unknown }) {
            const {
              className: codeClass,
              children,
              node: _node,
              ...rest
            } = props;
            const text = String(children ?? "").replace(/\n$/, "");
            if (codeClass?.includes("language-math")) {
              const isDisplay = codeClass.includes("math-display");
              return <MarkdownMath latex={text} display={isDisplay} />;
            }
            const isBlock = Boolean(codeClass) || text.includes("\n");
            if (isBlock) {
              const fence = parseFenceInfo(codeClass);
              const lang = fence.rawLang.toLowerCase();
              const customFence = renderRegisteredFence({
                lang,
                rawInfo: codeClass,
                ...(fence.filePath ? { filePath: fence.filePath } : {}),
                code: text,
                streaming,
                ...(onOpenFile ? { onOpenFile } : {}),
                ...(activeRepoSlug ? { activeRepoSlug } : {}),
                ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
                ...(activeSessionId ? { activeSessionId } : {}),
              });
              if (customFence !== null) {
                return customFence;
              }
              return (
                <CodeBlock
                  className={codeClass}
                  streaming={streaming}
                  onOpenFile={onOpenFile}
                  enableShellActions={enableShellActions}
                  inlineShellOutput={inlineShellOutput}
                  cwd={effectiveCwd}
                >
                  {text}
                </CodeBlock>
              );
            }
            const customInline = renderRegisteredInlineCode({
              text,
              children,
              streaming,
              compiledRules,
              ...(onOpenFile ? { onOpenFile } : {}),
              ...(activeRepoSlug ? { activeRepoSlug } : {}),
              ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
              ...(activeSessionId ? { activeSessionId } : {}),
            });
            if (customInline !== null) {
              return customInline;
            }
            return (
              <code {...rest} className="font-mono">
                {children}
              </code>
            );
          },
          table({ children, node }) {
            return (
              <MarkdownTable node={node} streaming={streaming}>
                {children}
              </MarkdownTable>
            );
          },
          a({ href, children }) {
            const trimmedHref = typeof href === "string" ? href.trim() : "";
            const plainTextLabel = extractPlainTextChild(children);
            const rendered = renderRegisteredLink({
              href: trimmedHref,
              ...(plainTextLabel !== undefined ? { plainTextLabel } : {}),
              children,
              streaming,
              compiledRules,
              ...(onOpenFile ? { onOpenFile } : {}),
              ...(activeRepoSlug ? { activeRepoSlug } : {}),
              ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
              ...(activeSessionId ? { activeSessionId } : {}),
            });
            if (rendered !== null) {
              return rendered;
            }
            // Non-file relative targets / bare anchors (e.g. `#L141`) must not appear clickable.
            return <span>{children}</span>;
          },
  }), [
    baseComponents,
    streaming,
    onOpenFile,
    effectiveCwd,
    activeRepoSlug,
    activeSessionId,
    compiledRules,
    registryVer,
    enableShellActions,
    inlineShellOutput,
  ]);

  const staticComponents = useMemo<Components>(
    () => ({
      ...baseComponents,
      code(props: ComponentPropsWithoutRef<"code"> & { node?: unknown }) {
        const {
          className: codeClass,
          children,
          node: _node,
          ...rest
        } = props;
        const text = String(children ?? "").replace(/\n$/, "");
        if (codeClass?.includes("language-math")) {
          const isDisplay = codeClass.includes("math-display");
          return <MarkdownMath latex={text} display={isDisplay} />;
        }
        const isBlock = Boolean(codeClass) || text.includes("\n");
        if (isBlock) {
          const fence = parseFenceInfo(codeClass);
          const lang = fence.rawLang.toLowerCase();
          const customFence = renderRegisteredFence({
            lang,
            rawInfo: codeClass,
            ...(fence.filePath ? { filePath: fence.filePath } : {}),
            code: text,
            streaming: false,
            ...(onOpenFile ? { onOpenFile } : {}),
            ...(activeRepoSlug ? { activeRepoSlug } : {}),
            ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
            ...(activeSessionId ? { activeSessionId } : {}),
          });
          if (customFence !== null) {
            return customFence;
          }
          return (
            <CodeBlock
              className={codeClass}
              streaming={false}
              onOpenFile={onOpenFile}
              enableShellActions={enableShellActions}
              inlineShellOutput={inlineShellOutput}
              cwd={effectiveCwd}
            >
              {text}
            </CodeBlock>
          );
        }
        const customInline = renderRegisteredInlineCode({
          text,
          children,
          streaming: false,
          compiledRules,
          ...(onOpenFile ? { onOpenFile } : {}),
          ...(activeRepoSlug ? { activeRepoSlug } : {}),
          ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
          ...(activeSessionId ? { activeSessionId } : {}),
        });
        if (customInline !== null) {
          return customInline;
        }
        return (
          <code {...rest} className="font-mono">
            {children}
          </code>
        );
      },
      table({ children, node }) {
        return (
          <MarkdownTable node={node} streaming={false}>
            {children}
          </MarkdownTable>
        );
      },
      a({ href, children }) {
        const trimmedHref = typeof href === "string" ? href.trim() : "";
        const plainTextLabel = extractPlainTextChild(children);
        const rendered = renderRegisteredLink({
          href: trimmedHref,
          ...(plainTextLabel !== undefined ? { plainTextLabel } : {}),
          children,
          streaming: false,
          compiledRules,
          ...(onOpenFile ? { onOpenFile } : {}),
          ...(activeRepoSlug ? { activeRepoSlug } : {}),
          ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
          ...(activeSessionId ? { activeSessionId } : {}),
        });
        if (rendered !== null) {
          return rendered;
        }
        return <span>{children}</span>;
      },
    }),
    [
      baseComponents,
      onOpenFile,
      effectiveCwd,
      activeRepoSlug,
      activeSessionId,
      compiledRules,
      registryVer,
      enableShellActions,
      inlineShellOutput,
    ],
  );

  const inheritedMessageRanges = useContext(MessageFileRangesContext);
  const messageSourceRef = useRef({ content, cwd: effectiveCwd });
  messageSourceRef.current = { content, cwd: effectiveCwd };
  // Scanned on click, so rendering and streaming pay nothing for it.
  const addOwnRanges = useCallback((ref: OpenFileRequest) => {
    const source = messageSourceRef.current;
    return withMessageRanges(ref, collectFileRanges(source.content, source.cwd), source.cwd);
  }, []);

  const body = (
    <div
      data-streaming={streaming ? "true" : undefined}
      className={cn("mira-prose", className)}
    >
      {detailsSegments ? (
        detailsSegments.map((seg, idx) =>
          seg.kind === "details" ? (
            <MarkdownDetailsBlock
              // eslint-disable-next-line react/no-array-index-key
              key={`d-${idx}`}
              summary={seg.summary}
              body={seg.body}
              defaultOpen={seg.defaultOpen}
              onOpenFile={onOpenFile}
              cwd={cwd}
              enableShellActions={enableShellActions}
              inlineShellOutput={inlineShellOutput}
              hideHtmlComments={hideHtmlComments}
            />
          ) : (
            <StaticMarkdownBlock
              // eslint-disable-next-line react/no-array-index-key
              key={`m-${idx}`}
              content={seg.content}
              components={staticComponents}
              remarkPluginsBase={remarkPluginsBase}
              remarkPluginsWithMath={remarkPluginsWithMath}
              rulesRevision={rulesRevision}
            />
          ),
        )
      ) : (
        <>
          {split?.completed.map((block, idx) => (
              <StaticMarkdownBlock
                // Completed blocks are append-only during streaming so index is stable
                // eslint-disable-next-line react/no-array-index-key
                key={idx}
                content={block}
                components={staticComponents}
                remarkPluginsBase={remarkPluginsBase}
                remarkPluginsWithMath={remarkPluginsWithMath}
                rulesRevision={rulesRevision}
              />
            ))}
          {openStreamingFence ? (
            <>
              {prepared.trim().length > 0 && (
                <StaticMarkdownBlock
                  content={prepared}
                  components={staticComponents}
                  remarkPluginsBase={remarkPluginsBase}
                  remarkPluginsWithMath={remarkPluginsWithMath}
                  rulesRevision={rulesRevision}
                />
              )}
              <CodeBlock
                streaming
                className={
                  openStreamingFence.info
                    ? `language-${openStreamingFence.info}`
                    : undefined
                }
                onOpenFile={onOpenFile}
                cwd={effectiveCwd}
                enableShellActions={enableShellActions}
                inlineShellOutput={inlineShellOutput}
              >
                {openStreamingFence.code}
              </CodeBlock>
            </>
          ) : (
            <ReactMarkdown
              remarkPlugins={
                streaming
                  ? trailingHasMath
                    ? remarkPluginsStreamingWithMath
                    : remarkPluginsStreamingBase
                  : trailingHasMath
                    ? remarkPluginsWithMath
                    : remarkPluginsBase
              }
              urlTransform={safeMarkdownUrlTransform}
              components={components}
            >
              {prepared}
            </ReactMarkdown>
          )}
        </>
      )}
    </div>
  );
  if (inheritedMessageRanges) return body;
  return (
    <MessageFileRangesContext.Provider value={addOwnRanges}>
      {body}
    </MessageFileRangesContext.Provider>
  );
});
