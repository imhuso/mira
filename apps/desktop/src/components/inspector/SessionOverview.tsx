import { copyText } from "../../lib/clipboard.ts";
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  GitBranch,
  MessagesSquare,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../../lib/role-display.ts";
import {
  isArtifactFile,
  type OverviewToolEntry,
  type OverviewTouchedFile,
  type SessionOverviewModel,
} from "../../lib/session-overview.ts";
import { stoppedLabel } from "../../lib/stopped-label.ts";
import type { TaskUsage } from "../../lib/task-usage.ts";
import { formatDuration, type ToolKind } from "../../lib/tool-display.ts";
import { resolveToolPresentation } from "../../lib/tool-presentation.ts";
import type { SessionSummary } from "../../store/session/types.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { useToolMetadataStore } from "../../store/tool-metadata-store.ts";
import { splitFileDisplay } from "../DiffViewer.tsx";
import { ToolKindIcon } from "../stream/ToolKindIcon.tsx";
import { UiSlotHost } from "../UiSlotHost.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { Tooltip, TooltipProvider } from "../ui/tooltip.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import {
  DiffStatBlocks,
  TelemetryVisualCard,
  ToolMixBar,
  TurnActivityChart,
} from "./SessionOverviewCharts.tsx";

type FileFilter = "all" | "artifact" | "modified" | "read";
type ToolFilter = "all" | "error";

export interface SessionOverviewProps {
  readonly activeSession?: SessionSummary | null;
  readonly activeSessionId: string | null;
  /** Root lead session ID when viewing a subagent session. */
  readonly parentSessionId?: string | null;
  readonly parentSessionTitle?: string;
  readonly effectiveCwd: string;
  readonly overview: SessionOverviewModel;
  /** Whole-task consumption (lead + descendant subagent sessions), when available. */
  readonly taskUsage?: TaskUsage | null;
  readonly onOpenFile: (req: {
    readonly path: string;
    readonly startLine?: number;
    readonly endLine?: number;
  }) => void;
  readonly onJumpToDiffFile: (path: string) => void;
  readonly onOpenReviewTab: () => void;
  readonly onSelectSession: (sessionId: string) => void;
}

function sessionStatusTone(session?: SessionSummary | null): StatusTone {
  if (!session) return "idle";
  if (session.status === "running") return "running";
  if (session.status === "error") return "error";
  if (session.interrupted) return "waiting";
  return "idle";
}

export function SessionOverview({
  activeSession,
  activeSessionId,
  parentSessionId = null,
  parentSessionTitle,
  effectiveCwd,
  overview,
  onOpenFile,
  onJumpToDiffFile,
  onOpenReviewTab,
  onSelectSession,
  taskUsage = null,
}: SessionOverviewProps) {
  const { t } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const [copiedId, setCopiedId] = useState(false);
  const [fileFilter, setFileFilter] = useState<FileFilter>("all");
  const [toolFilter, setToolFilter] = useState<ToolFilter>("all");
  const [selectedToolKind, setSelectedToolKind] = useState<ToolKind | null>(
    null,
  );
  const [expandedToolIds, setExpandedToolIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [agentsExpanded, setAgentsExpanded] = useState(false);

  // Reset local disclosure/filter state when switching sessions.
  useEffect(() => {
    setFileFilter("all");
    setToolFilter("all");
    setSelectedToolKind(null);
    setExpandedToolIds(new Set());
    setCopiedId(false);
    setFilesExpanded(false);
    setAgentsExpanded(false);
  }, [activeSessionId]);

  useEffect(() => {
    if (toolFilter === "error" && overview.errorToolCount === 0) {
      setToolFilter("all");
    }
  }, [toolFilter, overview.errorToolCount]);

  const handleCopySessionId = () => {
    if (!activeSession?.id) return;
    void copyText(activeSession.id);
    setCopiedId(true);
    window.setTimeout(() => setCopiedId(false), 1500);
  };

  const hasArtifacts = useMemo(
    () => overview.touchedFiles.some(isArtifactFile),
    [overview.touchedFiles],
  );

  const filteredFiles = useMemo(() => {
    if (fileFilter === "artifact") {
      return overview.touchedFiles.filter(isArtifactFile);
    }
    if (fileFilter === "modified") {
      return overview.touchedFiles.filter((f) => f.modified);
    }
    if (fileFilter === "read") {
      return overview.touchedFiles.filter((f) => !f.modified);
    }
    return overview.touchedFiles;
  }, [overview.touchedFiles, fileFilter]);

  const filteredTools = useMemo(() => {
    return overview.tools.filter((tc) => {
      if (toolFilter === "error" && tc.status !== "error") return false;
      if (selectedToolKind !== null && tc.kind !== selectedToolKind) return false;
      return true;
    });
  }, [overview.tools, toolFilter, selectedToolKind]);

  const toggleToolExpand = (id: string) => {
    setExpandedToolIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const { usage } = overview;
  const hasUsageStats =
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.costUsd > 0 ||
    usage.totalDurationMs > 0 ||
    usage.runningTurnStartedAt !== undefined ||
    usage.contextTokens !== undefined;

  const statusLabel = activeSession
    ? activeSession.status === "running"
      ? t("status.running")
      : activeSession.status === "error"
        ? t("status.error")
        : activeSession.interrupted
          ? activeSession.interruptReason === "restart"
            ? t("inspector.overviewInterruptedRestart")
            : activeSession.interruptReason === "system"
              ? t("inspector.overviewInterruptedSystem")
              : activeSession.interruptReason === "user"
                ? stoppedLabel(activeSession.interruptedBy, t)
                : t("inspector.overviewInterrupted")
          : t("inspector.overviewReady")
    : t("inspector.overviewDraft");

  const hasRecap = Boolean(activeSession?.recap?.text?.trim());
  const taskSubagentCount = Math.max(
    overview.childSessions.length,
    taskUsage?.descendantSessionCount ?? 0,
    parentSessionId ? 1 : 0,
  );
  const isEmpty = !overview.hasActivity && !hasRecap;

  const handleFileClick = (file: OverviewTouchedFile) => {
    if (fileFilter === "artifact") {
      onOpenFile({ path: file.path });
    } else if (file.modified) {
      onJumpToDiffFile(file.path);
    } else {
      onOpenFile({
        path: file.path,
        startLine: file.startLine,
        endLine: file.endLine,
      });
    }
  };

  return (
    <TooltipProvider delayDuration={80} skipDelayDuration={240}>
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 py-3 text-[12px]">
      {parentSessionId && (
        <div className="mb-2.5 flex shrink-0 items-center">
          <button
            type="button"
            data-testid="overview-back-to-lead"
            onClick={() => onSelectSession(parentSessionId)}
            className="-mx-1.5 flex h-7 max-w-[calc(100%+12px)] cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 text-left text-[12px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
          >
            <ArrowLeft className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span className="shrink-0 font-medium text-[var(--fg)]">
              {t("inspector.overviewBackToLead")}
            </span>
            {parentSessionTitle && (
              <span className="min-w-0 truncate text-[11.5px] text-[var(--fg-subtle)]">
                · {parentSessionTitle}
              </span>
            )}
          </button>
        </div>
      )}
      {isEmpty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-14 text-center">
          <Activity
            className="size-5 text-[var(--fg-subtle)] opacity-65"
            strokeWidth={1.5}
          />
          <p className="max-w-[240px] text-[12.5px] leading-[19px] text-[var(--fg-subtle)]">
            {t("inspector.overviewEmpty")}
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3.5">
          {/* Compact Session Header Meta */}
          <div className="flex shrink-0 items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--fg-muted)]">
              <StatusDot
                tone={sessionStatusTone(activeSession)}
                variant={
                  activeSession?.status === "running" ? "indicator" : "dot"
                }
                size="sm"
              />
              <span className="font-medium tracking-[-0.01em] text-[var(--fg)]">
                {statusLabel}
              </span>
              {overview.turnCount > 0 && (
                <span className="inline-flex shrink-0 items-center gap-1 tabular-nums text-[var(--fg-subtle)]">
                  <MessagesSquare className="size-3 opacity-75" strokeWidth={1.5} />
                  {t("inspector.overviewTurns", { count: overview.turnCount })}
                </span>
              )}
              {activeSession?.worktree?.enabled &&
                activeSession.worktree.branch && (
                  <span className="inline-flex h-[18px] min-w-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] text-[var(--fg-muted)]">
                    <GitBranch
                      className="size-2.5 shrink-0 text-[var(--fg-subtle)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate">
                      {activeSession.worktree.branch}
                    </span>
                  </span>
                )}
              {activeSession?.worktree?.path && (
                <OpenInControl
                  targetPath={activeSession.worktree.path}
                  isWorktree
                  worktreeBranch={activeSession.worktree.branch}
                  variant="icon"
                  align="start"
                />
              )}
            </div>

            {activeSession?.id && (
              <IconButton
                small
                label={
                  copiedId
                    ? t("inspector.overviewCopiedId")
                    : t("inspector.overviewCopyId")
                }
                onClick={handleCopySessionId}
              >
                {copiedId ? (
                  <Check
                    className="size-3.5 text-[var(--success)]"
                    strokeWidth={1.8}
                  />
                ) : (
                  <Copy className="size-3.5" strokeWidth={1.5} />
                )}
              </IconButton>
            )}
          </div>

          {/* Session Recap (shown only when Core generated a summary) */}
          {hasRecap && activeSession?.recap?.text && (
            <section className="shrink-0 rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2.5">
              <MarkdownContent
                content={activeSession.recap.text}
                className="mira-prose-muted text-[12.5px] leading-[19px] text-[var(--fg-muted)]"
              />
            </section>
          )}

          {/* Hero SVG Ring Gauge + Token Composition Visual Card */}
          {(hasUsageStats || taskSubagentCount > 0) && (
            <TelemetryVisualCard
              usage={usage}
              taskUsage={taskUsage}
              childSessionCount={taskSubagentCount}
              activeSessionId={activeSessionId}
              onSelectSession={onSelectSession}
            />
          )}

          {/* Per-turn Interactive Sparkbar Chart (shown when >= 2 turns) */}
          <TurnActivityChart
            key={activeSession?.id ?? "draft"}
            series={overview.turnSeries}
            stepSeries={overview.stepSeries}
          />

          {/* Touched Files (Modified + Read) with Diffstat Micro-Bars */}
          {overview.touchedFiles.length > 0 && (
            <section className="shrink-0">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12px] font-medium tracking-[-0.01em] text-[var(--fg-muted)]">
                    {t("inspector.overviewFiles")}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {overview.touchedFiles.length}
                  </span>
                  {(overview.totalAdditions > 0 ||
                    overview.totalDeletions > 0) && (
                    <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums">
                      {overview.totalAdditions > 0 && (
                        <span className="text-[var(--success)]">
                          +{overview.totalAdditions}
                        </span>
                      )}
                      {overview.totalDeletions > 0 && (
                        <span className="text-[var(--danger)]">
                          −{overview.totalDeletions}
                        </span>
                      )}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  {filteredFiles.length > COLLAPSED_ROWS && (
                    <ListExpandToggle
                      expanded={filesExpanded}
                      onToggle={() => setFilesExpanded((v) => !v)}
                    />
                  )}
                  {(hasArtifacts ||
                    (overview.modifiedFileCount > 0 &&
                      overview.readOnlyFileCount > 0)) && (
                      <SegmentedControl<FileFilter>
                        size="sm"
                        ariaLabel={t("inspector.overviewFiles")}
                        value={fileFilter}
                        onValueChange={setFileFilter}
                        options={[
                          {
                            value: "all",
                            label: t("inspector.overviewFilterAll"),
                          },
                          ...(hasArtifacts
                            ? [
                                {
                                  value: "artifact" as const,
                                  label: t("inspector.overviewFilterArtifacts"),
                                },
                              ]
                            : []),
                          {
                            value: "modified",
                            label: t("inspector.overviewFilterModified"),
                          },
                          {
                            value: "read",
                            label: t("inspector.overviewFilterRead"),
                          },
                        ]}
                      />
                    )}
                  {overview.modifiedFileCount > 0 && (
                    <button
                      type="button"
                      onClick={onOpenReviewTab}
                      className="inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                    >
                      <span>{t("inspector.tabReview")}</span>
                      <ChevronRight className="size-3" strokeWidth={1.5} />
                    </button>
                  )}
                </div>
              </div>

              <div className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)]">
                <ul
                  className={cn(
                    "divide-y divide-[var(--border)] overflow-y-auto transition-[max-height] duration-[180ms] ease-[var(--ease)]",
                    filesExpanded ? "max-h-[70vh]" : "max-h-[228px]",
                  )}
                >
                  {filteredFiles.map((file) => {
                    const { baseName, dirName } = splitFileDisplay(file.path);
                    return (
                      <li key={file.path}>
                        <Tooltip side="top" content={file.path}>
                          <button
                            type="button"
                            onClick={() => handleFileClick(file)}
                            className="group/fitem flex h-8 w-full cursor-pointer items-center justify-between gap-2 px-2.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]"
                          >
                          <span className="flex min-w-0 items-center gap-2">
                            <FileTypeIcon
                              path={file.path}
                              className="size-3.5 shrink-0"
                            />
                            <span className="truncate font-mono text-[12px] font-medium text-[var(--fg)]">
                              {baseName}
                            </span>
                            {dirName && (
                              <span className="truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                                {dirName}
                              </span>
                            )}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                            {file.modified ? (
                              file.additions > 0 || file.deletions > 0 ? (
                                <>
                                  <DiffStatBlocks
                                    additions={file.additions}
                                    deletions={file.deletions}
                                  />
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
                                </>
                              ) : (
                                <span className="text-[var(--fg-subtle)]">
                                  {t("inspector.overviewModifiedTag")}
                                </span>
                              )
                            ) : (
                              <span className="text-[var(--fg-subtle)]">
                                {file.readCount > 1
                                  ? `×${file.readCount}`
                                  : t("inspector.overviewReadTag")}
                              </span>
                            )}
                            <ArrowUpRight
                              className="size-3 text-[var(--fg-subtle)] opacity-40 transition-opacity duration-[120ms] group-hover/fitem:opacity-100"
                              strokeWidth={1.5}
                            />
                          </span>
                          </button>
                        </Tooltip>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </section>
          )}

          {/* Child Subagent Sessions */}
          {overview.childSessions.length > 0 && (
            <section className="shrink-0">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12px] font-medium tracking-[-0.01em] text-[var(--fg-muted)]">
                    {t("inspector.overviewSubagents")}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {overview.childSessions.length}
                  </span>
                </div>
                {overview.childSessions.length > COLLAPSED_ROWS && (
                  <ListExpandToggle
                    expanded={agentsExpanded}
                    onToggle={() => setAgentsExpanded((v) => !v)}
                  />
                )}
              </div>

              <div className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)]">
              <ul
                className={cn(
                  "divide-y divide-[var(--border)] overflow-y-auto transition-[max-height] duration-[180ms] ease-[var(--ease)]",
                  agentsExpanded ? "max-h-[70vh]" : "max-h-[228px]",
                )}
              >
                {overview.childSessions.map((child) => {
                  const agentName =
                    typeof child.metadata?.agentName === "string" &&
                    child.metadata.agentName.trim().length > 0
                      ? child.metadata.agentName.trim()
                      : undefined;
                  const roleName =
                    typeof child.metadata?.role === "string" &&
                    child.metadata.role.trim().length > 0
                      ? child.metadata.role.trim()
                      : undefined;
                  const roleDisplay = roleName
                    ? getLocalizedRoleLabel(roleName, t, roleLabels)
                    : undefined;
                  const displayAgentName =
                    agentName && roleDisplay
                      ? stripRedundantRolePrefix(agentName, roleDisplay)
                      : agentName;
                  const taskTitle = child.title || child.id.slice(0, 8);
                  const subagentTooltip = (
                    <div className="max-w-[280px] space-y-1 text-[11px]">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-[var(--fg)]">
                          {displayAgentName ?? taskTitle}
                        </span>
                        {roleDisplay && (
                          <span className="rounded-[4px] bg-[var(--surface)] px-1 py-0.5 text-[10.5px] text-[var(--fg-muted)]">
                            {roleDisplay}
                          </span>
                        )}
                      </div>
                      {agentName && child.title && (
                        <div className="line-clamp-3 text-[var(--fg-muted)]">
                          {child.title}
                        </div>
                      )}
                    </div>
                  );
                  return (
                    <li key={child.id}>
                      <Tooltip side="top" rich content={subagentTooltip}>
                        <button
                          type="button"
                          onClick={() => onSelectSession(child.id)}
                          className="group/sub flex h-8 w-full cursor-pointer items-center justify-between gap-2 px-2.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <StatusDot
                              tone={sessionStatusTone(child)}
                              variant={
                                child.status === "running" ? "indicator" : "dot"
                              }
                              size="sm"
                            />
                            {roleDisplay && (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-muted)]">
                                {roleDisplay}
                              </span>
                            )}
                            {displayAgentName ? (
                              <>
                                <span className="shrink-0 text-[12px] font-medium text-[var(--fg)]">
                                  {displayAgentName}
                                </span>
                                {child.title && (
                                  <span className="truncate text-[11.5px] text-[var(--fg-subtle)]">
                                    {child.title}
                                  </span>
                                )}
                              </>
                            ) : (
                              <span className="truncate text-[12px] font-medium text-[var(--fg)]">
                                {taskTitle}
                              </span>
                            )}
                          </span>
                          <ChevronRight
                            className="size-3.5 shrink-0 text-[var(--fg-subtle)] opacity-50 transition-opacity duration-[120ms] group-hover/sub:opacity-100"
                            strokeWidth={1.5}
                          />
                        </button>
                      </Tooltip>
                    </li>
                  );
                })}
              </ul>
              </div>
            </section>
          )}

          {/* Tool Mix Bar + Reverse-chronological Interactive Activity Log (fills remaining height) */}
          {overview.tools.length > 0 && (
            <section className="flex min-h-[180px] flex-1 flex-col">
              <div className="mb-1.5 flex shrink-0 items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12px] font-medium tracking-[-0.01em] text-[var(--fg-muted)]">
                    {t("inspector.toolRuns")}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {overview.tools.length}
                  </span>
                  {overview.runningToolCount > 0 && (
                    <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 font-mono text-[10.5px] font-medium text-[var(--warning)] tabular-nums">
                      {t("inspector.overviewRunningBadge", {
                        count: overview.runningToolCount,
                      })}
                    </span>
                  )}
                  {overview.errorToolCount > 0 && (
                    <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] px-1.5 font-mono text-[10.5px] font-medium text-[var(--danger)] tabular-nums">
                      {t("inspector.overviewErrorBadge", {
                        count: overview.errorToolCount,
                      })}
                    </span>
                  )}
                </div>

                {overview.errorToolCount > 0 && (
                  <SegmentedControl<ToolFilter>
                    size="sm"
                    ariaLabel={t("inspector.toolRuns")}
                    value={toolFilter}
                    onValueChange={setToolFilter}
                    options={[
                      { value: "all", label: t("inspector.overviewFilterAll") },
                      {
                        value: "error",
                        label: t("inspector.overviewFilterErrors"),
                      },
                    ]}
                  />
                )}
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)]">
                {overview.toolMix.length > 1 && (
                  <div className="shrink-0">
                    <ToolMixBar
                      mix={overview.toolMix}
                      selectedKind={selectedToolKind}
                      onSelectKind={setSelectedToolKind}
                    />
                  </div>
                )}

                {filteredTools.length === 0 ? (
                  <div className="flex flex-1 items-center justify-between px-3 py-4 text-[11.5px] text-[var(--fg-subtle)]">
                    <span>{t("inspector.overviewNoMatchingTools")}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setToolFilter("all");
                        setSelectedToolKind(null);
                      }}
                      className="cursor-pointer rounded-[5px] px-1.5 py-0.5 font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                    >
                      {t("inspector.overviewResetFilter")}
                    </button>
                  </div>
                ) : (
                  <ul className="min-h-0 flex-1 divide-y divide-[var(--border)] overflow-y-auto">
                    {filteredTools.map((entry) => (
                      <OverviewToolRow
                        key={entry.id}
                        entry={entry}
                        cwd={effectiveCwd}
                        expanded={expandedToolIds.has(entry.id)}
                        onToggleExpand={() => toggleToolExpand(entry.id)}
                        onOpenFile={onOpenFile}
                      />
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}
        </div>
      )}

      <div className="shrink-0 empty:hidden pt-3.5">
        <UiSlotHost
          slot="ui.panel"
          slotProps={{ cwd: effectiveCwd, sessionId: activeSessionId }}
        />
      </div>
    </div>
    </TooltipProvider>
  );
}

/** Rows a collapsed list shows before it scrolls (7 × 32px rows ≈ 228px). */
const COLLAPSED_ROWS = 7;

/** Grows a capped list to most of the viewport so long lists are readable without inner scrolling. */
function ListExpandToggle({
  expanded,
  onToggle,
}: {
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation();
  const label = expanded
    ? t("inspector.overviewCollapseList")
    : t("inspector.overviewExpandList");
  const Icon = expanded ? ChevronsDownUp : ChevronsUpDown;
  return (
    <IconButton small label={label} aria-expanded={expanded} onClick={onToggle}>
      <Icon className="size-3.5" strokeWidth={1.5} />
    </IconButton>
  );
}

function OverviewToolRow({
  entry,
  cwd,
  expanded,
  onToggleExpand,
  onOpenFile,
}: {
  readonly entry: OverviewToolEntry;
  readonly cwd?: string;
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  readonly onOpenFile: (req: {
    readonly path: string;
    readonly startLine?: number;
    readonly endLine?: number;
  }) => void;
}) {
  const { t, i18n } = useTranslation();
  const toolRegistry = useToolMetadataStore((s) => s.byName);
  const presentation = useMemo(
    () =>
      resolveToolPresentation(entry.name, entry.input, {
        locale: i18n.language,
        t,
        cwd,
        registry: toolRegistry,
        running: entry.status === "running",
        interrupted: entry.status === "interrupted",
      }),
    [entry.name, entry.input, entry.status, i18n.language, t, cwd, toolRegistry],
  );

  const friendlyTitle = presentation.serverName
    ? `${presentation.serverName} · ${presentation.title}`
    : presentation.title;
  const friendlySummary = presentation.summary ?? entry.target;
  const hasDetails = Boolean(
    entry.error || friendlySummary || presentation.args.length > 0,
  );
  const canOpenFile = entry.fileTarget !== null && !entry.error;

  const handleClick = () => {
    if (canOpenFile && entry.fileTarget) {
      onOpenFile({
        path: entry.fileTarget.rawPath,
        startLine: entry.fileTarget.startLine,
        endLine: entry.fileTarget.endLine,
      });
      return;
    }
    if (hasDetails) {
      onToggleExpand();
    }
  };

  const dur =
    entry.durationMs !== undefined ? formatDuration(entry.durationMs) : null;

  const rowButton = (
    <button
      type="button"
      onClick={handleClick}
      disabled={!canOpenFile && !hasDetails}
      className={cn(
        "group/titem flex h-8 w-full items-center justify-between gap-2 px-3 text-left text-[12px] transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]",
        entry.status === "error" &&
          "bg-[color-mix(in_srgb,var(--danger)_4%,transparent)]",
        canOpenFile || hasDetails
          ? "cursor-pointer hover:bg-[var(--hover)]"
          : "cursor-default",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <ToolKindIcon kind={entry.kind} className="size-3.5 shrink-0" />
        <span className="shrink-0 font-sans font-medium text-[var(--fg)]">
          {friendlyTitle}
        </span>
        {friendlySummary && (
          <span className="truncate font-mono text-[11.5px] text-[var(--fg-subtle)]">
            {friendlySummary}
          </span>
        )}
      </span>

      <span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
        <span
          className={cn(
            "text-[11px]",
            entry.status === "error"
              ? "text-[var(--danger)]"
              : entry.status === "running"
                ? "text-[var(--warning)]"
                : "text-[var(--fg-subtle)]",
          )}
        >
          {entry.status === "error"
            ? t("status.error")
            : entry.status === "running"
              ? t("status.running")
              : (dur ?? t("status.ok"))}
        </span>
        {canOpenFile ? (
          <ArrowUpRight
            className="size-3 text-[var(--fg-subtle)] opacity-40 transition-opacity duration-[120ms] group-hover/titem:opacity-100"
            strokeWidth={1.5}
          />
        ) : hasDetails ? (
          <ChevronDown
            className={cn(
              "size-3 text-[var(--fg-subtle)] opacity-50 transition-transform duration-[160ms] ease-[var(--ease)]",
              expanded && "rotate-180 opacity-100",
            )}
            strokeWidth={1.5}
          />
        ) : null}
      </span>
    </button>
  );

  return (
    <li>
      {!expanded && friendlySummary && friendlySummary.length > 36 ? (
        <Tooltip side="top" content={`${friendlyTitle}: ${friendlySummary}`}>
          {rowButton}
        </Tooltip>
      ) : (
        rowButton
      )}

      {!canOpenFile && hasDetails && (
        <div className="ui-disclosure" data-open={expanded ? "true" : "false"}>
          <div className="ui-disclosure-inner">
            <div className="border-t border-[var(--border)] bg-[var(--bg-sidebar)] px-3 py-2 text-[11.5px] leading-[17px]">
              {presentation.args.length > 0 ? (
                <div className="flex flex-wrap gap-x-3 gap-y-1">
                  {presentation.args.map((arg) => (
                    <span
                      key={arg.key}
                      className="inline-flex max-w-full items-baseline gap-1"
                    >
                      <span className="shrink-0 font-sans text-[11px] text-[var(--fg-subtle)]">
                        {arg.label}
                      </span>
                      <span
                        className={cn(
                          "break-all text-[var(--fg-muted)]",
                          arg.monospace ? "font-mono text-[11px]" : "font-sans text-[11.5px]",
                        )}
                      >
                        {arg.value}
                      </span>
                    </span>
                  ))}
                </div>
              ) : friendlySummary ? (
                <div className="break-all font-mono text-[11px] text-[var(--fg-muted)]">
                  {friendlySummary}
                </div>
              ) : null}
              {entry.error && (
                <div
                  className={cn(
                    "break-words font-mono text-[11px] text-[var(--danger)]",
                    (presentation.args.length > 0 || friendlySummary) && "mt-1",
                  )}
                >
                  {entry.error}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </li>
  );
}
