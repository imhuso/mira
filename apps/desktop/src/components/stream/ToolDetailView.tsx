import {
  AlertCircle,
  ChevronRight,
  Code2,
  ExternalLink,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../../lib/role-display.ts";
import { highlightLinesSyncWithLezer, type LezerTokenSpan } from "../../lib/codemirror-setup.ts";
import { parseUnifiedDiff, prefetchWorkspaceFile, requestOpenDiff, requestOpenFile } from "../../lib/diff-parser.ts";
import {
  classifyTool,
  type ExtractedEditInfo,
  extractCompactArgs,
  extractToolEditInfo,
  extractToolFileTarget,
  extractBashRtkInfo,
  extractToolOutput,
  parseReadCodeOutput,
  safeJson,
  extractReadImage,
  shortenWorkspacePath,
  toWorkspaceRelativePath,
} from "../../lib/tool-display.ts";
import {
  formatJsonOutputRows,
  resolveToolPresentation,
  splitReadableToolOutput,
} from "../../lib/tool-presentation.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import type { ToolCallItem } from "../../store/session-store.ts";
import { useToolMetadataStore } from "../../store/tool-metadata-store.ts";
import { DiffViewer } from "../DiffViewer.tsx";
import { InlineRichText, useInlineContentRuntime } from "../InlineRichText.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { useCommandIndex } from "./use-command-index.ts";
import { extractWebSearchData } from "../../lib/web-search-display.ts";
import { extractMemoryRetainData } from "../../lib/memory-display.ts";
import { EvalStepsCard } from "./EvalStepsCard.tsx";
import { MemoryRetainCard } from "./MemoryRetainCard.tsx";
import { WebSearchCard } from "./WebSearchCard.tsx";
import { buildAgentBatchEntries, parseTaskToolOutput } from "./AgentBatchCard.tsx";
import { CopyMiniButton } from "./CopyMiniButton.tsx";
import { ReadImagePreviewCard } from "./ReadImagePreviewCard.tsx";
import { DispatchRejectionNote } from "./DispatchRejectionNote.tsx";
import { resolveDispatchRejection } from "./dispatch-rejection.ts";
import { extractAskDisplay } from "../../lib/ask-display.ts";

const PREVIEW_LINE_LIMIT = 48;

function HighlightedSpans({
  spans,
  fallback,
}: {
  readonly spans?: readonly LezerTokenSpan[];
  readonly fallback: string;
}) {
  if (!spans || spans.length === 0) {
    return <>{fallback || " "}</>;
  }
  return (
    <>
      {spans.map((tok, i) =>
        tok.cls ? (
          <span key={i} className={tok.cls}>
            {tok.text}
          </span>
        ) : (
          <span key={i}>{tok.text}</span>
        ),
      )}
    </>
  );
}

/**
 * Syntax-highlighted inline diff card for `edit` and `write` tool calls.
 * Shared between `ToolGroup` (direct inline diff preview) and `ToolDetailView`.
 */
export const InlineEditDiffCard = memo(function InlineEditDiffCard({
  editInfo,
  cwd,
  maxLines = PREVIEW_LINE_LIMIT,
  compact = false,
  collapsed = false,
  onToggleCollapse,
}: {
  readonly editInfo: ExtractedEditInfo;
  readonly cwd?: string;
  readonly maxLines?: number;
  readonly compact?: boolean;
  readonly collapsed?: boolean;
  readonly onToggleCollapse?: () => void;
}) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  const bodyPresence = useDisclosurePresence(!collapsed);

  const patchLines = editInfo.lines;
  const isTruncated = !showAll && patchLines.length > maxLines;
  const visiblePatchLines = isTruncated ? patchLines.slice(0, maxLines) : patchLines;

  // Syntax-highlight all non-skip diff lines synchronously using the file's Lezer grammar.
  const highlightedByIndex = useMemo(() => {
    if (!bodyPresence.mounted) return null;
    const filePath = editInfo.filePath;
    if (!filePath || visiblePatchLines.length === 0) return null;
    const codeLines: string[] = [];
    const mapIdx: number[] = [];
    for (let i = 0; i < visiblePatchLines.length; i++) {
      const line = visiblePatchLines[i]!;
      if (line.kind !== "skip") {
        codeLines.push(line.content);
        mapIdx.push(i);
      }
    }
    if (codeLines.length === 0) return null;
    const tokens = highlightLinesSyncWithLezer(codeLines.join("\n"), filePath);
    if (!tokens) return null;
    const byLine = new Map<number, readonly LezerTokenSpan[]>();
    for (let k = 0; k < mapIdx.length; k++) {
      const spans = tokens[k];
      if (spans) {
        byLine.set(mapIdx[k]!, spans);
      }
    }
    return byLine;
  }, [bodyPresence.mounted, editInfo.filePath, visiblePatchLines]);

  if (patchLines.length === 0) return null;

  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
      <div
        className={cn(
          "flex h-7 items-center justify-between gap-2 px-2.5 text-[11.5px] text-[var(--fg-subtle)]",
          !collapsed && "border-b border-[var(--border)]",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-expanded={!collapsed}
              aria-label={t("stream.toggleToolDetails")}
              className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
            >
              <ChevronRight
                className={cn(
                  "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                  !collapsed && "rotate-90",
                )}
                strokeWidth={1.5}
              />
            </button>
          )}
          {editInfo.filePath && (
            <button
              type="button"
              onPointerEnter={() => prefetchWorkspaceFile(editInfo.filePath!, cwd)}
              onClick={() =>
                onToggleCollapse && collapsed
                  ? onToggleCollapse()
                  : requestOpenFile({ path: editInfo.filePath! })
              }
              className="group/ef inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-left"
            >
              <FileTypeIcon path={editInfo.filePath} className="size-3.5 shrink-0" />
              <span className="truncate font-sans text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] group-hover/ef:text-[var(--brand)]">
                {shortenWorkspacePath(editInfo.filePath, cwd)}
              </span>
            </button>
          )}
          <button
            type="button"
            disabled={!onToggleCollapse}
            onClick={onToggleCollapse}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 text-left",
              onToggleCollapse ? "cursor-pointer" : "cursor-default",
            )}
          >
            <span className="shrink-0 font-mono text-[11px] tabular-nums">
              {editInfo.additions > 0 && (
                <span className="mr-1.5 text-[var(--success)]">+{editInfo.additions}</span>
              )}
              {editInfo.deletions > 0 && (
                <span className="text-[var(--danger)]">−{editInfo.deletions}</span>
              )}
            </span>
            {typeof editInfo.diagnosticErrors === "number" &&
              editInfo.diagnosticErrors > 0 && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--danger-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--danger)]">
                  <AlertCircle className="size-3 shrink-0" strokeWidth={1.75} />
                  <span>
                    {t("stream.diagnosticErrors", {
                      count: editInfo.diagnosticErrors,
                    })}
                  </span>
                </span>
              )}
          </button>
        </div>
        {editInfo.filePath && (
          <button
            type="button"
            onClick={() =>
              requestOpenDiff(toWorkspaceRelativePath(editInfo.filePath!, cwd))
            }
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <span>{t("stream.openDiff")}</span>
            <ExternalLink className="size-3" strokeWidth={1.5} />
          </button>
        )}
      </div>

      <div
        className="ui-disclosure"
        data-open={!collapsed ? "true" : "false"}
        inert={collapsed || undefined}
      >
        <div className="ui-disclosure-inner">
          {bodyPresence.mounted && (
            <>
              <div
                className={cn(
                  "overflow-auto py-1 font-mono text-[11.5px] leading-[18.5px]",
                  compact ? "max-h-56" : "max-h-72",
                )}
              >
                {visiblePatchLines.map((line, idx) => {
                  if (line.kind === "skip") {
                    return (
                      <div
                        key={idx}
                        className="bg-[var(--surface)] px-3 py-0.5 text-[11px] text-[var(--fg-subtle)] select-none"
                      >
                        {line.content}
                      </div>
                    );
                  }
                  const isAdd = line.kind === "add";
                  const isDel = line.kind === "del";
                  return (
                    <div
                      key={idx}
                      style={
                        isAdd
                          ? {
                              background: "color-mix(in srgb, var(--success) 10%, transparent)",
                            }
                          : isDel
                            ? {
                                background: "color-mix(in srgb, var(--danger) 10%, transparent)",
                              }
                            : undefined
                      }
                      className="flex items-stretch px-2.5"
                    >
                      <span
                        className={cn(
                          "w-4 shrink-0 select-none",
                          isAdd
                            ? "text-[var(--success)]"
                            : isDel
                              ? "text-[var(--danger)]"
                              : "text-[var(--fg-subtle)]",
                        )}
                      >
                        {isAdd ? "+" : isDel ? "−" : " "}
                      </span>
                      <span className="whitespace-pre pr-3 text-[var(--fg)]">
                        <HighlightedSpans spans={highlightedByIndex?.get(idx)} fallback={line.content} />
                      </span>
                    </div>
                  );
                })}
              </div>

              {isTruncated && (
                <div className="border-t border-[var(--border)] px-3 py-1">
                  <button
                    type="button"
                    onClick={() => setShowAll(true)}
                    className="cursor-pointer text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                  >
                    {t("stream.showAllLines", { count: patchLines.length })}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
});

/**
 * Syntax-highlighted code viewer for `read` tool outputs with real line numbers.
 */
export const ReadCodePreviewCard = memo(function ReadCodePreviewCard({
  filePath,
  displayPath,
  text,
  startLine = 1,
  cwd,
  maxLines = PREVIEW_LINE_LIMIT,
}: {
  readonly filePath: string;
  readonly displayPath: string;
  readonly text: string;
  readonly startLine?: number;
  readonly cwd?: string;
  readonly maxLines?: number;
}) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);

  const parsed = useMemo(() => parseReadCodeOutput(text, startLine), [text, startLine]);
  const isTruncated = !showAll && parsed.lines.length > maxLines;
  const visibleLines = isTruncated ? parsed.lines.slice(0, maxLines) : parsed.lines;

  const highlightedLines = useMemo(() => {
    if (visibleLines.length === 0) return null;
    const snippet = visibleLines.map((l) => l.content).join("\n");
    return highlightLinesSyncWithLezer(snippet, filePath);
  }, [filePath, visibleLines]);

  if (parsed.lines.length === 0) return null;

  const maxLineNumWidth = Math.max(
    2,
    String(visibleLines[visibleLines.length - 1]?.lineNumber ?? 1).length,
  );

  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
      <div className="flex h-7 items-center justify-between gap-2 border-b border-[var(--border)] px-2.5 text-[11px] text-[var(--fg-subtle)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onPointerEnter={() => prefetchWorkspaceFile(filePath, cwd)}
            onClick={() =>
              requestOpenFile({
                path: filePath,
                startLine: parsed.startLine,
                endLine: parsed.endLine,
              })
            }
            className="group/rf inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-left"
          >
            <FileTypeIcon path={filePath} className="size-3.5 shrink-0" />
            <span className="truncate font-sans text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] group-hover/rf:text-[var(--brand)]">
              {displayPath}
            </span>
          </button>
          <span className="shrink-0 font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
            {t("stream.readLinesRange", {
              start: parsed.startLine,
              end: parsed.endLine,
              count: parsed.lines.length,
            })}
          </span>
        </div>
        <CopyMiniButton text={parsed.pureCode} />
      </div>

      <div className="max-h-64 overflow-auto py-1.5 font-mono text-[11.5px] leading-[18.5px]">
        {visibleLines.map((line, idx) => (
          <div key={idx} className="flex items-stretch px-2.5">
            <span
              style={{ width: `${maxLineNumWidth + 1.5}ch` }}
              className="mr-2 shrink-0 text-right text-[10.5px] text-[var(--fg-subtle)]/70 tabular-nums select-none"
            >
              {line.lineNumber}
            </span>
            <span className="whitespace-pre pr-3 text-[var(--fg)]">
              <HighlightedSpans spans={highlightedLines?.[idx]} fallback={line.content} />
            </span>
          </div>
        ))}
      </div>

      {parsed.notice && (
        <div className="border-t border-[var(--border)] px-3 py-1 text-[11px] text-[var(--fg-subtle)]">
          {parsed.notice}
        </div>
      )}

      {isTruncated && (
        <div className="border-t border-[var(--border)] px-3 py-1">
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="cursor-pointer text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
          >
            {t("stream.showAllLines", { count: parsed.lines.length })}
          </button>
        </div>
      )}
    </div>
  );
});

export const ToolDetailView = memo(function ToolDetailView({
  tool,
  cwd,
}: {
  readonly tool: ToolCallItem;
  readonly cwd?: string;
}) {
  const { t, i18n } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const [showAllOutput, setShowAllOutput] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const bashScrollRef = useRef<HTMLDivElement>(null);
  const toolRegistry = useToolMetadataStore((s) => s.byName);
  const commandIndex = useCommandIndex();
  const [showCommand, setShowCommand] = useState(false);
  const inlineRuntime = useInlineContentRuntime(cwd);

  const { kind } = useMemo(() => classifyTool(tool.name), [tool.name]);
  const fileTarget = useMemo(
    () => extractToolFileTarget(tool.name, tool.input, cwd, tool.output),
    [tool.name, tool.input, cwd, tool.output],
  );
  const editInfo = useMemo(
    () => extractToolEditInfo(tool.name, tool.input, tool.output),
    [tool.name, tool.input, tool.output],
  );
  const outputInfo = useMemo(() => extractToolOutput(tool.output, kind), [tool.output, kind]);
  const rtkInfo = useMemo(() => extractBashRtkInfo(tool.output), [tool.output]);
  const parsedUnifiedEditDiff = useMemo(() => {
    if (kind !== "edit" || !outputInfo.text) return null;
    if (!outputInfo.text.includes("--- ") || !outputInfo.text.includes("@@ ")) {
      return null;
    }
    const parsed = parseUnifiedDiff(outputInfo.text);
    const first = parsed[0];
    return first && first.lines.length > 0 ? first : null;
  }, [kind, outputInfo.text]);
  const compactArgs = useMemo(
    () => extractCompactArgs(tool.name, tool.input),
    [tool.name, tool.input],
  );
  const presentation = useMemo(
    () =>
      resolveToolPresentation(tool.name, tool.input, {
        locale: i18n.language,
        t,
        cwd,
        output: tool.output,
        registry: toolRegistry,
        commandIndex,
      }),
    [tool.name, tool.input, i18n.language, t, cwd, tool.output, toolRegistry, commandIndex],
  );
  const splitOutput = useMemo(
    () => (outputInfo.kind === "text" ? splitReadableToolOutput(outputInfo.text) : null),
    [outputInfo.kind, outputInfo.text],
  );
  const jsonRows = useMemo(
    () =>
      outputInfo.kind === "text" && !splitOutput
        ? formatJsonOutputRows(outputInfo.text, i18n.language, t)
        : null,
    [outputInfo.kind, outputInfo.text, splitOutput, i18n.language, t],
  );

  const bashCommand = useMemo(() => {
    if (kind !== "bash" || typeof tool.input !== "object" || tool.input === null) {
      return null;
    }
    const obj = tool.input as Record<string, unknown>;
    for (const k of ["command", "CommandLine", "cmd"]) {
      if (typeof obj[k] === "string" && obj[k].trim()) {
        return obj[k].trim();
      }
    }
    return null;
  }, [kind, tool.input]);

  const rawFallbackInput =
    !editInfo && !bashCommand && compactArgs.length === 0 && tool.input !== undefined
      ? safeJson(tool.input)
      : null;

  const isRunning = tool.status === "running";
  const outputLines = useMemo(
    () => (outputInfo.text ? outputInfo.text.split("\n") : []),
    [outputInfo.text],
  );
  const isOutputTruncated = !showAllOutput && outputLines.length > PREVIEW_LINE_LIMIT;

  // For running bash commands, keep the live tail visible instead of pinning to line 1.
  const bashVisibleStartIdx =
    isRunning && isOutputTruncated ? Math.max(0, outputLines.length - PREVIEW_LINE_LIMIT) : 0;
  const visibleBashLines = isOutputTruncated
    ? outputLines.slice(bashVisibleStartIdx, bashVisibleStartIdx + PREVIEW_LINE_LIMIT)
    : outputLines;
  const visibleOutput = isOutputTruncated
    ? outputLines.slice(0, PREVIEW_LINE_LIMIT).join("\n")
    : outputInfo.text;

  // Auto-follow live bash output while running.
  useEffect(() => {
    if (isRunning && bashScrollRef.current) {
      bashScrollRef.current.scrollTop = bashScrollRef.current.scrollHeight;
    }
  }, [isRunning, outputLines.length]);

  const readImage = useMemo(
    () =>
      kind === "read" && tool.status !== "running" && tool.status !== "error" && !tool.error
        ? extractReadImage(tool.output)
        : null,
    [kind, tool.status, tool.error, tool.output],
  );
  const isReadWithCode =
    !readImage &&
    kind === "read" &&
    Boolean(fileTarget) &&
    !fileTarget?.isDirectory &&
    outputInfo.kind !== "empty";
  const hasReadPreview = isReadWithCode || Boolean(readImage);

  const bashLineNumWidth = Math.max(2, String(outputLines.length).length);

  const lowerToolName = tool.name.trim().toLowerCase();
  const isTaskTool = lowerToolName === "task";
  const rejection = useMemo(() => resolveDispatchRejection(tool, t), [tool, t]);
  const webSearchData = useMemo(
    () => extractWebSearchData(tool.name, tool.input, tool.output, i18n.language),
    [tool.name, tool.input, tool.output, i18n.language],
  );
  const memoryRetainData = useMemo(
    () =>
      extractMemoryRetainData(
        tool.name,
        tool.input,
        tool.output,
        tool.status === "running",
      ),
    [tool.name, tool.input, tool.output, tool.status],
  );
  const formattedSpecialOutput = useMemo(() => {
    if (lowerToolName !== "wait" && lowerToolName !== "report_outcome") {
      return null;
    }
    const raw = outputInfo.text.trim();
    if (!raw.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (lowerToolName === "report_outcome") {
        const outcome =
          parsed.outcome && typeof parsed.outcome === "object"
            ? (parsed.outcome as Record<string, unknown>)
            : null;
        if (outcome && typeof outcome.summary === "string") {
          return outcome.summary.trim();
        }
        return null;
      }
      // `wait` returns AgentRecord JSON; surface human-readable summary instead of double-escaped JSON
      const name = typeof parsed.name === "string" ? parsed.name : null;
      const role = typeof parsed.role === "string" ? parsed.role : null;
      const status = typeof parsed.status === "string" ? parsed.status : null;
      const errStr = typeof parsed.error === "string" ? parsed.error : null;
      const yieldObj =
        parsed.yieldData && typeof parsed.yieldData === "object"
          ? (parsed.yieldData as Record<string, unknown>)
          : null;
      const summary =
        typeof yieldObj?.summary === "string"
          ? yieldObj.summary.trim()
          : typeof parsed.yieldData === "string"
            ? parsed.yieldData.trim()
            : null;
      const roleDisplay = role
        ? getLocalizedRoleLabel(role, t, roleLabels)
        : null;
      const displayName =
        name && roleDisplay
          ? stripRedundantRolePrefix(name, roleDisplay)
          : name;
      const header = [
        displayName,
        roleDisplay && (!displayName || roleDisplay.toLowerCase() !== displayName.toLowerCase())
          ? `(${roleDisplay})`
          : null,
        status ? `· ${status}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      const detail = errStr || summary || "";
      if (header || detail) {
        return [header, detail].filter(Boolean).join("\n\n");
      }
    } catch {
      // fall back to normal output block
    }
    return null;
  }, [lowerToolName, outputInfo.text, t, roleLabels]);

  const isEvalStepsTool =
    tool.name === "eval" || (tool.steps !== undefined && tool.steps.length > 0);
  if (isEvalStepsTool) {
    const evalOutputSameAsError = Boolean(
      tool.error && outputInfo.text.trim() === tool.error.trim(),
    );
    return (
      <div className="mt-1 mb-2 ml-4 space-y-1.5">
        <EvalStepsCard tool={tool} cwd={cwd} embedded />
        {tool.error && !evalOutputSameAsError && (
          <div
            style={{
              background: "color-mix(in srgb, var(--danger) 8%, transparent)",
              borderColor: "color-mix(in srgb, var(--danger) 24%, var(--border))",
            }}
            className="flex items-start gap-2 rounded-[10px] border px-3 py-2 text-[12px] text-[var(--fg)]"
          >
            <AlertCircle
              className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
              strokeWidth={1.5}
            />
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono">
              {tool.error}
            </span>
          </div>
        )}
      </div>
    );
  }

  const askDisplay =
    lowerToolName === "ask" && !showRaw && !tool.error
      ? extractAskDisplay(tool.input, outputInfo.text)
      : null;
  if (askDisplay) {
    const askCopyText =
      askDisplay.items.length > 0
        ? askDisplay.items
            .map((item) => (item.question ? `${item.question}\n${item.answer}` : item.answer))
            .join("\n\n")
        : outputInfo.text;
    return (
      <div className="mt-1 mb-2 ml-4 space-y-1.5">
        <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
          <div className="flex h-7 items-center justify-between gap-2 border-b border-[var(--border)] px-3 text-[11px] text-[var(--fg-subtle)]">
            <span>{t("stream.resultSummary")}</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setShowRaw(true)}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <Code2 className="size-3" strokeWidth={1.5} />
                <span>{t("stream.viewRaw")}</span>
              </button>
              {askCopyText && <CopyMiniButton text={askCopyText} />}
            </div>
          </div>
          {askDisplay.context && (
            <div className="max-h-40 overflow-auto border-b border-[var(--border)] px-3 py-2 font-sans text-[12.5px] leading-[19px] text-[var(--fg-muted)] whitespace-pre-wrap [overflow-wrap:anywhere]">
              <InlineRichText text={askDisplay.context} cwd={cwd} mode="prose" runtime={inlineRuntime} />
            </div>
          )}
          <div className="space-y-2 px-3 py-2">
            {askDisplay.items.map((item, idx) => (
              <div key={idx} className="space-y-0.5">
                {item.question && (
                  <div className="text-[11.5px] text-[var(--fg-subtle)]">{item.question}</div>
                )}
                <div className="font-sans text-[12.5px] leading-[19px] text-[var(--fg)] whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {item.answer}
                </div>
              </div>
            ))}
            {askDisplay.items.length === 0 && (
              <div className="text-[12px] text-[var(--fg-subtle)]">
                {t(`stream.ask.${askDisplay.status}`)}
              </div>
            )}
            {askDisplay.items.length > 0 &&
              (askDisplay.status === "timedOut" || askDisplay.status === "lead") && (
                <div className="text-[11px] text-[var(--fg-subtle)]">
                  {t(`stream.ask.${askDisplay.status}Note`)}
                </div>
              )}
          </div>
        </div>
      </div>
    );
  }

  if (webSearchData && !showRaw && !tool.error) {
    return (
      <div className="mt-1 mb-2 ml-4 space-y-1.5">
        <WebSearchCard
          data={webSearchData}
          cwd={cwd}
          onToggleRaw={() => setShowRaw(true)}
        />
      </div>
    );
  }

  if (memoryRetainData && memoryRetainData.items.length > 0 && !showRaw && !tool.error) {
    return (
      <div className="mt-1 mb-2 ml-4 space-y-1.5">
        <MemoryRetainCard
          data={memoryRetainData}
          onToggleRaw={() => setShowRaw(true)}
        />
      </div>
    );
  }

  const isDuplicateErrorOutput = Boolean(
    tool.error && outputInfo.text.trim() === tool.error.trim(),
  );

  const hasFormattedSpecialCard = Boolean(
    formattedSpecialOutput && !showRaw && !isDuplicateErrorOutput,
  );
  const hasStandardOutputCard = Boolean(
    !rejection &&
      !bashCommand &&
      !hasReadPreview &&
      !parsedUnifiedEditDiff &&
      (!formattedSpecialOutput || showRaw) &&
      // Task batch JSON is covered by the agent cards; a failure reason or a call
      // without cards must stay readable here.
      (!isTaskTool ||
        ((tool.status === "error" || tool.status === "interrupted") &&
          !parseTaskToolOutput(tool.output)) ||
        buildAgentBatchEntries(tool).length === 0) &&
      outputInfo.kind !== "empty" &&
      !isDuplicateErrorOutput,
  );
  const hasResultCard = hasFormattedSpecialCard || hasStandardOutputCard;

  const canToggleRaw = Boolean(
    !bashCommand &&
      !editInfo &&
      !parsedUnifiedEditDiff &&
      !hasReadPreview &&
      (compactArgs.length > 0 ||
        Boolean(formattedSpecialOutput) ||
        Boolean(splitOutput) ||
        Boolean(jsonRows) ||
        showRaw),
  );

  const hasExternalArgsRow =
    compactArgs.length > 0 &&
    !hasReadPreview &&
    (presentation.args.length > 0 || (!hasResultCard && canToggleRaw));

  const showRawArgsInsideCard =
    showRaw && compactArgs.length > 0 && !hasReadPreview && !hasExternalArgsRow;

  const rawToggleButton = canToggleRaw ? (
    <button
      type="button"
      onClick={() => setShowRaw((v) => !v)}
      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
    >
      <Code2 className="size-3" strokeWidth={1.5} />
      <span>{showRaw ? t("stream.viewFormatted") : t("stream.viewRaw")}</span>
    </button>
  ) : null;

  const rawArgsContent = (
    <>
      <span className="inline-flex max-w-full items-baseline gap-1 font-mono text-[11.5px]">
        <span className="shrink-0 text-[var(--fg-subtle)]">
          {t("stream.rawToolName")}:
        </span>
        <span className="truncate text-[var(--fg-muted)]">{tool.name}</span>
      </span>
      {compactArgs.map((arg) => (
        <span
          key={arg.key}
          className="inline-flex max-w-full items-baseline gap-1 font-mono text-[11.5px]"
        >
          <span className="shrink-0 text-[var(--fg-subtle)]">{arg.key}:</span>
          <span className="truncate text-[var(--fg-muted)]">
            {arg.key === "path" || arg.key === "file_path"
              ? shortenWorkspacePath(arg.value, cwd)
              : arg.value}
          </span>
        </span>
      ))}
    </>
  );

  return (
    <div className="mt-1 mb-2 ml-4 space-y-1.5">
      {/* Bash command + line-numbered output terminal card */}
      {bashCommand && (
        <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-2.5 py-1">
            {presentation.readableCommand ? (
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate font-sans text-[12px] text-[var(--fg)]">
                    {presentation.summary}
                  </span>
                  <button
                    type="button"
                    aria-expanded={showCommand}
                    onClick={() => setShowCommand((v) => !v)}
                    className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded px-1 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                  >
                    <ChevronRight
                      className={cn(
                        "size-3 transition-transform duration-[120ms] ease-[var(--ease)]",
                        showCommand && "rotate-90",
                      )}
                      strokeWidth={1.5}
                    />
                    {t("stream.cmd.details")}
                  </button>
                </div>
                <div className="ui-disclosure" data-open={showCommand}>
                  <div className="ui-disclosure-inner">
                    <code className="block pt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11.5px] text-[var(--fg)]">
                      <span className="mr-1.5 text-[var(--tone-bash)] select-none">$</span>
                      {bashCommand}
                    </code>
                  </div>
                </div>
              </div>
            ) : (
              <code className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11.5px] text-[var(--fg)]">
                <span className="mr-1.5 text-[var(--tone-bash)] select-none">$</span>
                {bashCommand}
              </code>
            )}
            <div className="flex shrink-0 items-center gap-1.5">
              {outputInfo.text.startsWith("[background:") && (
                <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--brand)]">
                  {/^\[background:([^\]]+)\]/.exec(outputInfo.text)?.[1] ?? "bg"}
                </span>
              )}
              {outputInfo.text.startsWith("[service:") && (
                <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--success)]">
                  {/^\[service:([^\s\]]+)/.exec(outputInfo.text)?.[1] ?? "service"}
                </span>
              )}
              {outputLines.length > 0 && !isDuplicateErrorOutput && (
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                  {isRunning && (
                    <span className="size-1.5 rounded-full bg-[var(--tone-bash)] status-breathe" />
                  )}
                  {isRunning
                    ? t("stream.bashRunningLine", { count: outputLines.length })
                    : t("code.lines", { count: outputLines.length })}
                </span>
              )}
              {outputInfo.exitCode !== undefined && outputInfo.exitCode !== 0 && (
                <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--danger)] tabular-nums">
                  exit {outputInfo.exitCode}
                </span>
              )}
              {rtkInfo && (
                <Tooltip content={t("stream.rtkCompactedHint")}>
                  <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--success)] tabular-nums">
                    {rtkInfo.savedTokens
                      ? t("stream.rtkCompactedSaved", {
                          saved: rtkInfo.savedTokens.toLocaleString(),
                          pct: rtkInfo.savingsPct ?? 0,
                        })
                      : t("stream.rtkCompacted")}
                  </span>
                </Tooltip>
              )}
              <CopyMiniButton text={bashCommand} />
            </div>
          </div>
          {outputInfo.kind !== "empty" && !isDuplicateErrorOutput && (
            <div className="relative">
              <div
                ref={bashScrollRef}
                className="max-h-60 overflow-auto py-1.5 font-mono text-[11.5px] leading-[17.5px] text-[var(--fg-muted)]"
              >
                {visibleBashLines.map((line, idx) => {
                  const lineNo = bashVisibleStartIdx + idx + 1;
                  const isCurrentLast = isRunning && lineNo === outputLines.length;
                  return (
                    <div
                      key={lineNo}
                      className={cn(
                        "flex items-stretch px-2.5",
                        isCurrentLast && "bg-[var(--hover)] text-[var(--fg)]",
                      )}
                    >
                      <span
                        style={{ width: `${bashLineNumWidth + 1}ch` }}
                        className="mr-2 shrink-0 text-right text-[10.5px] text-[var(--fg-subtle)]/65 tabular-nums select-none"
                      >
                        {lineNo}
                      </span>
                      <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {line ? (
                          isCurrentLast ? (
                            line
                          ) : (
                            <InlineRichText text={line} cwd={cwd} mode="terminal" runtime={inlineRuntime} />
                          )
                        ) : (
                          " "
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
              {isOutputTruncated && (
                <div className="border-t border-[var(--border)] px-3 py-1">
                  <button
                    type="button"
                    onClick={() => setShowAllOutput(true)}
                    className="cursor-pointer text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                  >
                    {t("stream.showAllLines", { count: outputLines.length })}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Edit unified diff via DiffViewer (Core hashline edit) — no nested card wrapper */}
      {parsedUnifiedEditDiff && (
        <div className="max-h-72 overflow-auto">
          <DiffViewer
            filePath={parsedUnifiedEditDiff.path || fileTarget?.rawPath || "file"}
            diff={parsedUnifiedEditDiff}
            cwd={cwd}
            inline
          />
        </div>
      )}

      {/* Edit / Write syntax-highlighted inline diff card */}
      {!parsedUnifiedEditDiff && editInfo && editInfo.lines.length > 0 && (
        <InlineEditDiffCard editInfo={editInfo} cwd={cwd} />
      )}

      {/* Read tool syntax-highlighted code preview */}
      {isReadWithCode && fileTarget && (
        <ReadCodePreviewCard
          filePath={fileTarget.rawPath}
          displayPath={fileTarget.displayPath}
          text={outputInfo.text}
          startLine={fileTarget.startLine}
          cwd={cwd}
        />
      )}
      {readImage && (
        <ReadImagePreviewCard
          image={readImage}
          displayPath={shortenWorkspacePath(readImage.path, cwd)}
          cwd={cwd}
        />
      )}

      {/* Compact key-value arguments (skip redundant args when a read preview is shown or when hidden into result card) */}
      {hasExternalArgsRow && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1">
          <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
            {showRaw
              ? rawArgsContent
              : presentation.args.map((arg) => (
                  <span
                    key={arg.key}
                    className="inline-flex max-w-full items-baseline gap-1.5 text-[12px]"
                  >
                    <span className="shrink-0 font-sans text-[11.5px] text-[var(--fg-subtle)]">
                      {arg.label}
                    </span>
                    <span
                      className={cn(
                        "truncate text-[var(--fg-muted)]",
                        arg.monospace ? "font-mono text-[11.5px]" : "font-sans text-[12px]",
                      )}
                    >
                      {arg.value}
                    </span>
                  </span>
                ))}
          </div>
          {!hasResultCard && rawToggleButton}
        </div>
      )}

      {rawFallbackInput && rawFallbackInput !== "{}" && (
        <pre className="max-h-40 overflow-auto rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)] p-3 font-mono text-[12px] leading-[19px] text-[var(--fg-muted)]">
          {rawFallbackInput}
        </pre>
      )}

      {/* Formatted readable summary for orchestration tools (wait / report_outcome) */}
      {hasFormattedSpecialCard && formattedSpecialOutput && (
        <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
          <div className="flex h-7 items-center justify-between gap-2 border-b border-[var(--border)] px-3 text-[11px] text-[var(--fg-subtle)]">
            <span>{t("stream.resultSummary")}</span>
            <div className="flex items-center gap-1">
              {rawToggleButton}
              <CopyMiniButton text={formattedSpecialOutput} />
            </div>
          </div>
          <div className="max-h-52 overflow-auto px-3 py-2 font-sans text-[12.5px] leading-[19px] text-[var(--fg-muted)] whitespace-pre-wrap [overflow-wrap:anywhere]">
            <InlineRichText text={formattedSpecialOutput} cwd={cwd} mode="prose" runtime={inlineRuntime} />
          </div>
        </div>
      )}

      {/* Other non-bash, non-read, non-unified-edit tool outputs (task batch JSON is skipped when AgentBatchCard renders it) */}
      {hasStandardOutputCard && (
        <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
          <div className="flex h-7 items-center justify-between gap-2 border-b border-[var(--border)] px-3 text-[11px] text-[var(--fg-subtle)]">
            <span className="tabular-nums">
              {(splitOutput || jsonRows) && !showRaw
                ? t("stream.resultSummary")
                : t("stream.toolOutputLines", { count: outputInfo.lineCount })}
            </span>
            <div className="flex items-center gap-1">
              {rawToggleButton}
              <CopyMiniButton
                text={splitOutput && !showRaw ? splitOutput.summary : outputInfo.text}
              />
            </div>
          </div>
          {showRawArgsInsideCard && (
            <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1 border-b border-[var(--border)] px-3 py-1.5">
              {rawArgsContent}
            </div>
          )}
          {jsonRows && !showRaw ? (
            <div className="space-y-1 px-3 py-2">
              {jsonRows.map((row) => (
                <div key={row.label} className="flex items-baseline gap-2 text-[12px]">
                  <span className="shrink-0 text-[11.5px] text-[var(--fg-subtle)]">{row.label}</span>
                  <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--fg-muted)]">
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
          ) : splitOutput && !showRaw ? (
            <div className="px-3 py-2 font-sans text-[12.5px] leading-[19px] text-[var(--fg-muted)] whitespace-pre-wrap [overflow-wrap:anywhere]">
              <InlineRichText text={splitOutput.summary} cwd={cwd} mode="prose" runtime={inlineRuntime} />
            </div>
          ) : (
            <>
              <pre className="max-h-64 overflow-auto px-3 py-2 font-mono text-[11.5px] leading-[18.5px] text-[var(--fg-muted)] whitespace-pre-wrap [overflow-wrap:anywhere]">
                {isRunning ? (
                  visibleOutput
                ) : (
                  <InlineRichText text={visibleOutput} cwd={cwd} mode="terminal" runtime={inlineRuntime} />
                )}
              </pre>
              {isOutputTruncated && (
                <div className="border-t border-[var(--border)] px-3 py-1">
                  <button
                    type="button"
                    onClick={() => setShowAllOutput(true)}
                    className="cursor-pointer text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                  >
                    {t("stream.showAllLines", { count: outputLines.length })}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {rejection && (
        <DispatchRejectionNote
          disclosureId={`detail:${tool.id}`}
          rejection={rejection}
          defaultOpen={!rejection.technical}
        />
      )}

      {/* Error box */}
      {tool.error && !rejection && (
        <div
          style={{
            background: "color-mix(in srgb, var(--danger) 8%, transparent)",
            borderColor: "color-mix(in srgb, var(--danger) 24%, var(--border))",
          }}
          className="flex items-start gap-2 rounded-[10px] border px-3 py-2 text-[12px] text-[var(--fg)]"
        >
          <AlertCircle
            className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
            strokeWidth={1.5}
          />
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono">
            {tool.error}
          </span>
        </div>
      )}
    </div>
  );
});
