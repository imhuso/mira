import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
  Clock,
  FolderDown,
  Loader2,
  MessageSquare,
} from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { dispatchDeepLinkUri } from "../../lib/app-navigator.ts";
import { cn } from "../../lib/cn.ts";
import { activeHeavyWait, formatHeavyWaitAhead } from "../../lib/heavy-wait.ts";
import { HeavyWaitDetails } from "../agent-hub/HeavyWaitDetails.tsx";
import {
  prefetchWorkspaceFile,
  requestOpenFile,
} from "../../lib/diff-parser.ts";
import {
  classifyTool,
  extractBashProgress,
  extractToolEditInfo,
  extractToolFileTarget,
  extractToolOutput,
  extractToolSessionTarget,
  formatCompactWorkDuration,
  formatDuration,
  type ReadImageInfo,
} from "../../lib/tool-display.ts";
import { resolveToolPresentation } from "../../lib/tool-presentation.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import { useSessionStore, type ToolCallItem } from "../../store/session-store.ts";
import { useToolMetadataStore } from "../../store/tool-metadata-store.ts";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { useCommandIndex } from "./use-command-index.ts";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import {
  AgentBatchCard,
  buildAgentBatchEntries,
} from "./AgentBatchCard.tsx";
import {
  TeamPlanStreamCard,
  isTeamPlanWriteTool,
} from "./TeamPlanStreamCard.tsx";
import { SubagentCard, type SubagentCardData } from "./SubagentCard.tsx";
import { extractWebSearchData } from "../../lib/web-search-display.ts";
import { LazyToolDetail } from "./LazyToolDetail.tsx";
import { DispatchRejectionNote } from "./DispatchRejectionNote.tsx";
import { resolveDispatchRejection } from "./dispatch-rejection.ts";
import { ReadImageStrip } from "./ReadImageStrip.tsx";
import { ToolKindIcon } from "./ToolKindIcon.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";

function openSubagentSession(sid: string): void {
  void useSessionStore.getState().selectSession(sid);
}

export type WorkTraceEntry =
  | {
      readonly kind: "thinking";
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly startedAt?: number;
      readonly endedAt?: number;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly tool: ToolCallItem;
    };

import {
  compactSingleLine,
  formatLineRangeTag,
  resolveReadImage,
  shortenDisambiguatingDir,
  summarizeWork,
} from "./tool-group-helpers.ts";

const ToolRow = memo(function ToolRow({
  tool,
  cwd,
  duplicateBasenames,
  defaultExpanded,
}: {
  readonly tool: ToolCallItem;
  readonly cwd?: string;
  readonly duplicateBasenames: ReadonlySet<string>;
  readonly defaultExpanded?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { open: expanded, toggle: toggleExpanded } = useStreamDisclosureItem(
    `tool:${tool.id}`,
    defaultExpanded,
  );
  const detailPresence = useDisclosurePresence(expanded);
  const toolRegistry = useToolMetadataStore((s) => s.byName);
  const commandIndex = useCommandIndex();

  const lowerName = useMemo(() => tool.name.trim().toLowerCase(), [tool.name]);
  const classified = useMemo(() => classifyTool(tool.name), [tool.name]);
  const fileTarget = useMemo(
    () => extractToolFileTarget(tool.name, tool.input, cwd, tool.output),
    [tool.name, tool.input, cwd, tool.output],
  );
  const sessionTarget = useMemo(
    () => extractToolSessionTarget(tool.name, tool.input),
    [tool.name, tool.input],
  );
  const targetSession = useSessionStore((s) =>
    sessionTarget
      ? (s.sessionsById[sessionTarget.sessionId] ??
        s.sessions.find((x) => x.id === sessionTarget.sessionId))
      : undefined,
  );
  const targetSessionTitle = useSessionStore((s) =>
    sessionTarget ? s.sessionTitles[sessionTarget.sessionId] : undefined,
  );
  const resolvedTargetSessionLabel = sessionTarget
    ? (targetSessionTitle ?? targetSession?.title ?? "").trim() ||
      sessionTarget.sessionId.slice(0, 8)
    : null;
  const heavyWait = activeHeavyWait(tool);
  const isRunning = tool.status === "running" && !heavyWait;
  const isError = tool.status === "error";
  const isInterrupted = tool.status === "interrupted";
  const presentation = useMemo(
    () =>
      resolveToolPresentation(tool.name, tool.input, {
        locale: i18n.language,
        t,
        cwd,
        output: tool.output,
        registry: toolRegistry,
        running: isRunning || Boolean(heavyWait),
        interrupted: isInterrupted,
        commandIndex,
        ...(fileTarget ? { kindOverride: fileTarget.kind } : {}),
      }),
    [
      commandIndex,
      tool.name,
      tool.input,
      i18n.language,
      t,
      cwd,
      tool.output,
      toolRegistry,
      isRunning,
      heavyWait,
      isInterrupted,
      fileTarget,
    ],
  );
  const preview = useMemo(
    () => compactSingleLine(presentation.summary),
    [presentation.summary],
  );
  const editInfo = useMemo(
    () => extractToolEditInfo(tool.name, tool.input, tool.output),
    [tool.name, tool.input, tool.output],
  );
  const webSearchInfo = useMemo(
    () => extractWebSearchData(tool.name, tool.input, tool.output, i18n.language),
    [tool.name, tool.input, tool.output, i18n.language],
  );
  const bashProgress = useMemo(() => {
    if (classified.kind !== "bash" || lowerName === "eval") return null;
    if (
      tool.status === "error" &&
      tool.error &&
      extractToolOutput(tool.output, "bash").text.trim() === tool.error.trim()
    ) {
      return null;
    }
    return extractBashProgress(tool.output, 1);
  }, [classified.kind, lowerName, tool.error, tool.output, tool.status]);
  const durationText =
    tool.startedAt !== undefined &&
    tool.endedAt !== undefined &&
    tool.endedAt >= tool.startedAt
      ? formatDuration(tool.endedAt - tool.startedAt)
      : null;

  const verbLabel = heavyWait ? t("heavyWait.title") : presentation.verb;
  const lineTag = fileTarget ? formatLineRangeTag(fileTarget) : null;
  const fileDisplayLabel = fileTarget
    ? (fileTarget.semanticLabel ?? fileTarget.baseName)
    : "";
  const fileTooltipContent = fileTarget
    ? fileTarget.semanticDescription
      ? `${fileTarget.semanticDescription} · ${fileTarget.displayPath}`
      : fileTarget.displayPath
    : "";
  const showShortDir = Boolean(
    fileTarget?.dirName && duplicateBasenames.has(fileDisplayLabel),
  );

  return (
    <li data-find-unit={tool.id}>
      <div
        className={cn(
          "group/tool flex h-6.5 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[12.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)]",
          presentation.readableCommand?.readOnly &&
            !isError &&
            !isRunning &&
            "text-[var(--fg-subtle)]",
        )}
      >
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] text-[var(--fg-subtle)] select-none">
          {heavyWait ? (
            <Clock className="size-3 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.8} />
          ) : isRunning ? (
            <Loader2
              className="size-3 shrink-0 status-arc-spin text-[var(--brand)]"
              strokeWidth={1.8}
            />
          ) : isError ? (
            <AlertCircle
              className="size-3 shrink-0 text-[var(--danger)]"
              strokeWidth={1.8}
            />
          ) : isInterrupted ? (
            <AlertTriangle
              className="size-3 shrink-0 text-[var(--warning)]"
              strokeWidth={1.8}
            />
          ) : null}
          <span
            className={cn(
              "truncate",
              isError && "text-[var(--danger)]",
              isInterrupted && "text-[var(--warning)]",
            )}
          >
            {verbLabel}
          </span>
        </span>

        {fileTarget ? (
          <>
            <Tooltip content={fileTooltipContent}>
              <button
                type="button"
                onPointerEnter={
                  fileTarget.isDirectory
                    ? undefined
                    : () => prefetchWorkspaceFile(fileTarget.rawPath, cwd)
                }
                onClick={
                  fileTarget.isDirectory
                    ? toggleExpanded
                    : () =>
                        requestOpenFile({
                          path: fileTarget.rawPath,
                          ...(fileTarget.startLine !== undefined
                            ? { startLine: fileTarget.startLine }
                            : {}),
                          ...(fileTarget.endLine !== undefined
                            ? { endLine: fileTarget.endLine }
                            : {}),
                        })
                }
                aria-expanded={fileTarget.isDirectory ? expanded : undefined}
                aria-label={
                  fileTarget.isDirectory
                    ? t("stream.toggleToolDetails")
                    : t("stream.openFile", { path: fileTarget.displayPath })
                }
                className={cn(
                  "group/fchip inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[5px] px-1 py-0.5 text-left transition-colors duration-[120ms]",
                  fileTarget.isDirectory
                    ? "hover:bg-[var(--hover)]"
                    : "hover:bg-[var(--brand-soft)]",
                )}
              >
                {fileTarget.semanticKind ? (
                  <ToolKindIcon
                    kind={fileTarget.kind}
                    icon={fileTarget.semanticKind}
                    className="size-[13.5px] shrink-0"
                  />
                ) : (
                  <FileTypeIcon
                    path={fileTarget.rawPath}
                    isDirectory={fileTarget.isDirectory}
                    className="size-[13.5px] shrink-0"
                  />
                )}
                <span
                  className={cn(
                    "truncate font-sans text-[12.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms]",
                    fileTarget.isDirectory
                      ? "group-hover/fchip:text-[var(--fg)]"
                      : "group-hover/fchip:text-[var(--brand)]",
                  )}
                >
                  {fileDisplayLabel}
                </span>
                {showShortDir && fileTarget.dirName && (
                  <span className="max-w-[140px] truncate font-mono text-[11px] text-[var(--fg-subtle)]/80">
                    {shortenDisambiguatingDir(fileTarget.dirName)}
                  </span>
                )}
                {lineTag && (
                  <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {lineTag}
                  </span>
                )}
              </button>
            </Tooltip>

            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              aria-label={t("stream.toggleToolDetails")}
              className="flex h-full min-w-[24px] flex-1 cursor-pointer items-center justify-end gap-2"
            >
              {editInfo && (editInfo.additions > 0 || editInfo.deletions > 0) && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums">
                  {editInfo.additions > 0 && (
                    <span className="mr-1 text-[var(--success)]">
                      +{editInfo.additions}
                    </span>
                  )}
                  {editInfo.deletions > 0 && (
                    <span className="text-[var(--danger)]">
                      −{editInfo.deletions}
                    </span>
                  )}
                </span>
              )}

              {durationText && (
                <span className="touch-reveal shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]/75 opacity-0 transition-opacity duration-[120ms] group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 tabular-nums">
                  {durationText}
                </span>
              )}

              <ChevronRight
                className={cn(
                  "touch-reveal size-3 shrink-0 text-[var(--fg-subtle)] opacity-0 transition duration-[120ms] ease-[var(--ease)] group-hover/tool:opacity-100 group-focus-within/tool:opacity-100",
                  expanded && "rotate-90 opacity-100",
                )}
                strokeWidth={1.5}
              />
            </button>
          </>
        ) : sessionTarget && resolvedTargetSessionLabel ? (
          <>
            <Tooltip
              content={t("app.backToSessionTooltip", {
                title: resolvedTargetSessionLabel,
              }).replace(/^(?:返回至|Back to)\s*/, "")}
            >
              <button
                type="button"
                onClick={() =>
                  void dispatchDeepLinkUri(sessionTarget.canonicalUri, "ui")
                }
                className="group/schip inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[5px] px-1 py-0.5 text-left transition-colors duration-[120ms] hover:bg-[var(--brand-soft)]"
              >
                {targetSession?.archived ? (
                  <FolderDown
                    className="size-[13px] shrink-0 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                ) : (
                  <MessageSquare
                    className="size-[13px] shrink-0 text-[var(--brand)]"
                    strokeWidth={1.5}
                  />
                )}
                <span className="truncate font-sans text-[12.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] group-hover/schip:text-[var(--brand)]">
                  {resolvedTargetSessionLabel}
                </span>
                {sessionTarget.turnIndex !== undefined && (
                  <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    #{sessionTarget.turnIndex + 1}
                  </span>
                )}
                {targetSession?.archived && (
                  <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                    {t("sessionSwitcher.archived")}
                  </span>
                )}
                <ArrowUpRight
                  className="size-3 shrink-0 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
              </button>
            </Tooltip>

            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              aria-label={t("stream.toggleToolDetails")}
              className="flex h-full min-w-[24px] flex-1 cursor-pointer items-center justify-end gap-2"
            >
              {durationText && (
                <span className="touch-reveal shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]/75 opacity-0 transition-opacity duration-[120ms] group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 tabular-nums">
                  {durationText}
                </span>
              )}

              <ChevronRight
                className={cn(
                  "touch-reveal size-3 shrink-0 text-[var(--fg-subtle)] opacity-0 transition duration-[120ms] ease-[var(--ease)] group-hover/tool:opacity-100 group-focus-within/tool:opacity-100",
                  expanded && "rotate-90 opacity-100",
                )}
                strokeWidth={1.5}
              />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
          >
            <ToolKindIcon
              kind={presentation.kind}
              icon={presentation.icon}
              className="size-[13.5px] shrink-0"
            />

            {preview ? (
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-[12px]",
                  presentation.readableCommand
                    ? cn(
                        "font-sans",
                        presentation.readableCommand.readOnly
                          ? "text-[var(--fg-subtle)]"
                          : "font-medium text-[var(--fg)]",
                      )
                    : "font-mono text-[var(--fg-muted)]",
                )}
              >
                {presentation.serverName ? (
                  <span className="mr-1.5 font-sans font-medium text-[var(--fg)]">
                    {presentation.serverName} · {presentation.title}
                  </span>
                ) : presentation.kind !== "read" &&
                  presentation.kind !== "bash" &&
                  presentation.kind !== "search" &&
                  presentation.kind !== "glob" &&
                  presentation.kind !== "web" &&
                  presentation.kind !== "subagent" &&
                  lowerName !== "wait" &&
                  lowerName !== "report_outcome" ? (
                  <span className="mr-1.5 font-sans font-medium text-[var(--fg-muted)]">
                    {presentation.title}
                  </span>
                ) : null}
                {preview}
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate font-sans text-[12.5px] font-medium text-[var(--fg-muted)]">
                {presentation.serverName
                  ? `${presentation.serverName} · ${presentation.title}`
                  : presentation.title}
              </span>
            )}

            {webSearchInfo && (
              <span className="shrink-0 font-sans text-[11px] text-[var(--fg-subtle)] tabular-nums">
                {webSearchInfo.providerLabel} ·{" "}
                {t("stream.webSearch.sourcesCount", {
                  count: webSearchInfo.sources.length,
                })}
              </span>
            )}

            {heavyWait && (
              <span className="shrink-0 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                {formatHeavyWaitAhead(t, heavyWait)}
              </span>
            )}

            {bashProgress && (
              <span
                className={cn(
                  "shrink-0 font-mono text-[11px] tabular-nums",
                  isRunning
                    ? "text-[var(--tone-bash)]"
                    : "text-[var(--fg-subtle)]/75",
                )}
              >
                {isRunning
                  ? t("stream.bashRunningLine", {
                      count: bashProgress.lineCount,
                    })
                  : t("code.lines", { count: bashProgress.lineCount })}
              </span>
            )}

            {durationText && (
              <span className="touch-reveal shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]/75 opacity-0 transition-opacity duration-[120ms] group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 tabular-nums">
                {durationText}
              </span>
            )}

            <ChevronRight
              className={cn(
                "touch-reveal size-3 shrink-0 text-[var(--fg-subtle)] opacity-0 transition duration-[120ms] ease-[var(--ease)] group-hover/tool:opacity-100 group-focus-within/tool:opacity-100",
                expanded && "rotate-90 opacity-100",
              )}
              strokeWidth={1.5}
            />
          </button>
        )}
      </div>

      <div
        className="ui-disclosure"
        data-open={expanded ? "true" : "false"}
        inert={!expanded || undefined}
      >
        <div className="ui-disclosure-inner">
          {detailPresence.mounted && <LazyToolDetail tool={tool} cwd={cwd} />}
        </div>
      </div>
    </li>
  );
});

/**
 * One run of consecutive thinking + tool steps. Collapsed it is a single line
 * saying what is happening (or what was done); expanded it is a step timeline.
 * Subagent and team-plan cards stay visible either way.
 */
export const ToolGroup = memo(function ToolGroup({
  groupId,
  tools,
  entries,
  cwd,
  isActive = false,
  pendingApprovalToolIds,
}: {
  readonly groupId?: string;
  readonly tools: readonly ToolCallItem[];
  readonly entries?: readonly WorkTraceEntry[];
  readonly cwd?: string;
  /** The turn is still streaming and this run is its last block. */
  readonly isActive?: boolean;
  readonly pendingApprovalToolIds?: ReadonlySet<string>;
}) {
  const { t, i18n } = useTranslation();
  const fallbackId = useId();
  const { open, toggle: toggleOpen } = useStreamDisclosureItem(
    `work:${groupId ?? fallbackId}`,
  );
  const disclosure = useDisclosurePresence(open);
  const toolRegistry = useToolMetadataStore((s) => s.byName);
  const commandIndex = useCommandIndex();

  const running = tools.find((x) => x.status === "running");
  const awaitingApproval = Boolean(
    running && pendingApprovalToolIds?.has(running.id),
  );
  const heavyWait = running ? activeHeavyWait(running) : undefined;
  const isThinking = Boolean(
    entries?.some((e) => e.kind === "thinking" && e.streaming),
  );
  const isBusy = isActive || Boolean(running) || isThinking;
  const failedCount = tools.filter((x) => x.status === "error").length;

  // The step named in the header: the running one, or the only one when settled.
  const headlineTool = running ?? (!isBusy && tools.length === 1 ? tools[0] : undefined);
  const headline = useMemo(() => {
    if (!headlineTool) return null;
    const isRunning = headlineTool.status === "running";
    const presentation = resolveToolPresentation(headlineTool.name, headlineTool.input, {
      locale: i18n.language,
      t,
      cwd,
      output: headlineTool.output,
      registry: toolRegistry,
      running: isRunning,
      commandIndex,
    });
    return {
      name: presentation.serverName
        ? `${presentation.serverName} · ${presentation.title}`
        : presentation.title,
      verb: presentation.verb,
      serverName: presentation.serverName,
      isOther: classifyTool(headlineTool.name).kind === "other",
      target: compactSingleLine(presentation.summary),
      file: extractToolFileTarget(
        headlineTool.name,
        headlineTool.input,
        cwd,
        headlineTool.output,
      ),
    };
  }, [headlineTool, i18n.language, t, cwd, toolRegistry, commandIndex]);
  const headlineFile = headline && (running || !open) ? headline.file : null;
  const headlineLineTag = headlineFile ? formatLineRangeTag(headlineFile) : null;

  const { startedAt, durationMs } = useMemo(() => {
    let start = Infinity;
    let end = -Infinity;
    const include = (item: { readonly startedAt?: number; readonly endedAt?: number }) => {
      if (item.startedAt !== undefined) start = Math.min(start, item.startedAt);
      if (item.endedAt !== undefined) end = Math.max(end, item.endedAt);
    };
    tools.forEach(include);
    entries?.forEach((e) => {
      if (e.kind === "thinking") include(e);
    });
    return {
      startedAt: Number.isFinite(start) ? start : null,
      durationMs: end > start ? end - start : 0,
    };
  }, [tools, entries]);

  const mountedAtRef = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  const ticking = isBusy && !awaitingApproval && !heavyWait;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const elapsedMs = isBusy ? now - (startedAt ?? mountedAtRef.current) : durationMs;
  const durationText = elapsedMs >= 1000 ? formatCompactWorkDuration(elapsedMs) : null;

  const label = useMemo(() => {
    if (headline && awaitingApproval) {
      return t("stream.toolAwaitingApproval", { name: headline.name });
    }
    if (heavyWait) return t("heavyWait.title");
    if (headline) {
      if (headline.serverName) return `${headline.verb} ${headline.name}`;
      // Uncategorised tools have only a generic verb, so show their own title.
      return headline.isOther ? headline.name : headline.verb;
    }
    if (isThinking) return t("stream.thinking");
    if (isBusy) return t("stream.working");
    const parts = summarizeWork(tools, cwd);
    return parts.length > 0
      ? parts
          .map((part) => t(`stream.workSummary.${part.kind}`, { count: part.count }))
          .join(" · ")
      : t("stream.toolsDone", { count: tools.length });
  }, [headline, awaitingApproval, heavyWait, isThinking, isBusy, tools, cwd, t]);

  const duplicateBasenames = useMemo(() => {
    const seen = new Map<string, Set<string>>();
    for (const tc of tools) {
      const ft = extractToolFileTarget(tc.name, tc.input, cwd, tc.output);
      if (!ft) continue;
      const key = ft.semanticLabel ?? ft.baseName;
      const dirs = seen.get(key) ?? new Set<string>();
      dirs.add(ft.dirName);
      seen.set(key, dirs);
    }
    const duplicates = new Set<string>();
    for (const [name, dirs] of seen) {
      if (dirs.size > 1) duplicates.add(name);
    }
    return duplicates;
  }, [tools, cwd]);

  const effectiveEntries: readonly WorkTraceEntry[] = useMemo(
    () => entries ?? tools.map((tool) => ({ kind: "tool" as const, id: tool.id, tool })),
    [entries, tools],
  );
  const planTool = tools.findLast((tc) => tc.status !== "error" && isTeamPlanWriteTool(tc));
  const subagentCards = tools
    .filter((tc) => tc.progress?.kind === "subagent" || tc.name === "task")
    .flatMap((tc) => {
      const batchEntries = buildAgentBatchEntries(tc);
      if (batchEntries.length > 0) {
        return [
          <AgentBatchCard
            key={tc.id}
            disclosureId={tc.id}
            entries={batchEntries}
            onOpenSession={openSubagentSession}
          />,
        ];
      }
      // No entries means nothing was dispatched unless progress names a real agent.
      const sub = tc.progress?.kind === "subagent" ? tc.progress : undefined;
      if (!sub || (!sub.agentId && tc.status !== "running")) return [];
      const status: SubagentCardData["status"] =
        sub.status ??
        (tc.status === "running"
          ? "running"
          : tc.status === "error" || tc.status === "interrupted"
            ? "error"
            : "done");
      return [
        <SubagentCard
          key={tc.id}
          agent={{ agentId: sub.agentId ?? tc.id, status }}
          onOpenSession={openSubagentSession}
        />,
      ];
    });
  // A refused dispatch has no teammate card. Its reason sits under the collapsed
  // summary and moves into the step itself once the timeline is open.
  const rejections = tools.flatMap((tool) => {
    const rejection = resolveDispatchRejection(tool, t);
    return rejection ? [{ id: tool.id, rejection }] : [];
  });
  // Images follow the same rule: thumbnails while collapsed, the full card once open.
  const images = useMemo(() => {
    const byVersion = new Map<string, ReadImageInfo>();
    for (const tool of tools) {
      const image = resolveReadImage(tool);
      if (image) byVersion.set(`${image.path}\0${image.size}`, image);
    }
    return [...byVersion.values()];
  }, [tools]);
  const collapsedExtras = useDisclosurePresence(!open);

  return (
    <div>
      <div className="-ml-1.5 flex h-6.5 max-w-full items-center gap-1">
        <button
          type="button"
          onClick={toggleOpen}
          aria-expanded={open}
          className="group/tg inline-flex h-6.5 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-[12.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
        >
          {awaitingApproval ? (
            <Clock className="size-3 shrink-0 text-[var(--warning)]" strokeWidth={1.8} />
          ) : heavyWait ? (
            <Clock className="size-3 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.8} />
          ) : isBusy ? (
            <Loader2
              className="size-3 shrink-0 status-arc-spin text-[var(--brand)]"
              strokeWidth={1.8}
            />
          ) : failedCount > 0 ? (
            <AlertCircle className="size-3 shrink-0 text-[var(--danger)]" strokeWidth={1.8} />
          ) : null}

          <span
            className={cn(
              headline ? "shrink-0" : "min-w-0 truncate",
              ticking && "shimmer-text",
            )}
          >
            {label}
          </span>

          {headline?.target && !headlineFile && !awaitingApproval && (
            <span className="min-w-0 max-w-[320px] truncate font-mono text-[11.5px]">
              {headline.target}
            </span>
          )}

          {failedCount > 0 && (
            <span className="shrink-0 text-[11.5px] text-[var(--danger)] tabular-nums">
              · {t("stream.toolsFailedCount", { count: failedCount })}
            </span>
          )}

          {durationText && (
            <span className="shrink-0 text-[11.5px] tabular-nums">· {durationText}</span>
          )}

          <ChevronRight
            className={cn(
              "size-3 shrink-0 opacity-70 transition duration-[160ms] ease-[var(--ease)] group-hover/tg:opacity-100",
              open && "rotate-90 opacity-100",
            )}
            strokeWidth={1.5}
          />
        </button>

        {headlineFile && (
          <Tooltip
            content={
              headlineFile.semanticDescription
                ? `${headlineFile.semanticDescription} · ${headlineFile.displayPath}`
                : headlineFile.displayPath
            }
          >
            <button
              type="button"
              onPointerEnter={
                headlineFile.isDirectory
                  ? undefined
                  : () => prefetchWorkspaceFile(headlineFile.rawPath, cwd)
              }
              onClick={
                headlineFile.isDirectory
                  ? toggleOpen
                  : () =>
                      requestOpenFile({
                        path: headlineFile.rawPath,
                        ...(headlineFile.startLine !== undefined
                          ? { startLine: headlineFile.startLine }
                          : {}),
                        ...(headlineFile.endLine !== undefined
                          ? { endLine: headlineFile.endLine }
                          : {}),
                      })
              }
              aria-label={
                headlineFile.isDirectory
                  ? t("stream.toggleToolDetails")
                  : t("stream.openFile", { path: headlineFile.displayPath })
              }
              className={cn(
                "inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[12.5px] font-medium transition-colors duration-[120ms]",
                headlineFile.isDirectory
                  ? "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                  : "text-[var(--file-link-fg)] hover:bg-[var(--brand-soft)] hover:text-[var(--brand)]",
              )}
            >
              {headlineFile.semanticKind ? (
                <ToolKindIcon
                  kind={headlineFile.kind}
                  icon={headlineFile.semanticKind}
                  className="size-[13.5px] shrink-0"
                />
              ) : (
                <FileTypeIcon
                  path={headlineFile.rawPath}
                  isDirectory={headlineFile.isDirectory}
                  className="size-[13.5px] shrink-0"
                />
              )}
              <span className="truncate">
                {headlineFile.semanticLabel ?? headlineFile.baseName}
              </span>
              {headlineLineTag && (
                <span className="shrink-0 font-mono text-[11px] font-normal text-[var(--fg-subtle)] tabular-nums">
                  {headlineLineTag}
                </span>
              )}
            </button>
          </Tooltip>
        )}
      </div>

      {/* Visible whether or not the timeline is open, like teammate cards. */}
      {heavyWait && !awaitingApproval && (
        <HeavyWaitDetails
          wait={heavyWait}
          className="ui-fade-in mt-1 rounded-[10px] border border-[var(--border)] px-3 py-2"
        />
      )}

      <div
        className="ui-disclosure"
        data-open={open ? "true" : "false"}
        inert={!open || undefined}
      >
        <div className="ui-disclosure-inner">
          {disclosure.mounted && (
            <ul className="mt-1 ml-1 space-y-0.5 border-l border-[var(--border)] pl-2.5">
              {effectiveEntries.map((entry) =>
                entry.kind === "thinking" ? (
                  <li key={entry.id}>
                    <ThinkingBlock
                      blockId={entry.id}
                      thinking={entry.text}
                      streaming={entry.streaming}
                      startedAt={entry.startedAt}
                      endedAt={entry.endedAt}
                      compact
                      cwd={cwd}
                    />
                  </li>
                ) : (
                  <ToolRow
                    key={entry.id}
                    tool={entry.tool}
                    cwd={cwd}
                    duplicateBasenames={duplicateBasenames}
                    // Failures, single-step runs and images need no second click.
                    defaultExpanded={
                      entry.tool.status === "error" ||
                      tools.length === 1 ||
                      resolveReadImage(entry.tool)
                        ? true
                        : undefined
                    }
                  />
                ),
              )}
            </ul>
          )}
        </div>
      </div>

      {(rejections.length > 0 || images.length > 0) && (
        <div
          className="ui-disclosure"
          data-open={open ? "false" : "true"}
          inert={open || undefined}
        >
          <div className="ui-disclosure-inner">
            {collapsedExtras.mounted && (
              <div className="space-y-1.5 pt-1">
                {images.length > 0 && <ReadImageStrip images={images} cwd={cwd} />}
                {rejections.map(({ id, rejection }) => (
                  <DispatchRejectionNote key={id} disclosureId={id} rejection={rejection} />
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {(planTool || subagentCards.length > 0) && (
        <div className="ui-fade-in mt-1.5 space-y-1.5">
          {planTool && (
            <TeamPlanStreamCard
              key={planTool.id}
              disclosureId={planTool.id}
              toolInput={planTool.input}
              onOpenSession={openSubagentSession}
            />
          )}
          {subagentCards}
        </div>
      )}
    </div>
  );
});
