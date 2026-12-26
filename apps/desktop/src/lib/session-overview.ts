import type {
  ChatMessage,
  DesktopModelEntry,
  SessionSummary,
  SessionUsage,
  ToolCallItem,
} from "../store/session/types.ts";
import { isSessionActivelyRunning } from "./project-status.ts";
import {
  classifyTool,
  extractToolFileTarget,
  lookupFileStat,
  summarizeToolTarget,
  toWorkspaceRelativePath,
  type FileDiffStat,
  type ToolFileTarget,
  type ToolKind,
} from "./tool-display.ts";
import { resolveTurnModelInfo } from "./turn-metrics.ts";
import { userPromptCleanText } from "./user-start-display.ts";

const ARTIFACT_PATH_RE = /\.(html?|svg|md|markdown|csv|pdf|png|jpe?g|gif|webp)$/i;

/** Files the session wrote that are meant to be looked at: pages, reports, images. */
export function isArtifactFile(file: OverviewTouchedFile): boolean {
  return file.modified && ARTIFACT_PATH_RE.test(file.path);
}

export interface OverviewTouchedFile {
  readonly path: string;
  readonly modified: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly readCount: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly lastOrder: number;
}

export interface OverviewToolEntry {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly serverName?: string;
  readonly kind: ToolKind;
  readonly input?: unknown;
  readonly target: string | null;
  readonly fileTarget: ToolFileTarget | null;
  readonly status: ToolCallItem["status"];
  readonly error?: string;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface OverviewTurnPoint {
  readonly index: number;
  readonly promptPreview?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
  readonly durationMs: number;
  readonly toolCount: number;
  readonly hasError: boolean;
}

export interface OverviewStepPoint {
  /** 1-based, session-wide continuous step number. */
  readonly index: number;
  /** Turn this step belongs to. */
  readonly turnIndex: number;
  /** 1-based index of this model call inside its turn. */
  readonly step: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  /** input + cacheRead + cacheWrite for this single model call. */
  readonly upstreamTokens: number;
}

export interface OverviewToolMixItem {
  readonly kind: ToolKind;
  readonly count: number;
  readonly errorCount: number;
}

export interface OverviewUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly contextTokens?: number;
  readonly contextWindow?: number;
  readonly contextPercent?: number;
  readonly costUsd: number;
  readonly totalDurationMs: number;
  readonly runningTurnStartedAt?: number;
}

export interface SessionOverviewModel {
  readonly hasActivity: boolean;
  readonly turnCount: number;
  readonly touchedFiles: readonly OverviewTouchedFile[];
  readonly modifiedFileCount: number;
  readonly readOnlyFileCount: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly tools: readonly OverviewToolEntry[];
  readonly toolMix: readonly OverviewToolMixItem[];
  readonly turnSeries: readonly OverviewTurnPoint[];
  /** Per-model-call upstream samples, flattened across turns. */
  readonly stepSeries: readonly OverviewStepPoint[];
  readonly runningToolCount: number;
  readonly errorToolCount: number;
  readonly childSessions: readonly SessionSummary[];
  readonly usage: OverviewUsageSummary;
}

export interface BuildSessionOverviewInput {
  readonly activeSession?: SessionSummary | null;
  readonly sessions: readonly SessionSummary[];
  readonly messages: readonly ChatMessage[];
  readonly scopedMessages: readonly ChatMessage[];
  readonly sessionChangedFiles: readonly string[];
  readonly toolStatsMap: ReadonlyMap<string, FileDiffStat>;
  readonly sessionUsage: SessionUsage;
  readonly modelEntries: readonly DesktopModelEntry[];
  readonly effectiveCwd: string;
}

/**
 * Computes a clean, high-signal, visualization-ready overview model for the
 * right-hand Inspector's Session Overview tab.
 */
export function buildSessionOverview(
  input: BuildSessionOverviewInput,
): SessionOverviewModel {
  const {
    activeSession,
    sessions,
    messages,
    scopedMessages,
    sessionChangedFiles,
    toolStatsMap,
    sessionUsage,
    modelEntries,
    effectiveCwd,
  } = input;

  let turnCount = 0;
  let metricsInputTokens = 0;
  let metricsOutputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let metricsCost = 0;
  let totalDurationMs = 0;
  let runningTurnStartedAt: number | undefined;
  let latestContextTokens: number | undefined;
  let latestServedModel: string | undefined;

  const isSessionRunning =
    activeSession === undefined ? true : activeSession?.status === "running";

  const turnSeries: OverviewTurnPoint[] = [];
  const stepSeries: OverviewStepPoint[] = [];
  let currentTurnIdx = 0;
  let currentPromptPreview: string | undefined;

  for (const msg of messages) {
    if (msg.role === "user") {
      turnCount += 1;
      currentTurnIdx = turnCount;
      const firstLine = userPromptCleanText(msg)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      currentPromptPreview = firstLine
        ? firstLine.length > 64
          ? `${firstLine.slice(0, 63).trimEnd()}…`
          : firstLine
        : undefined;
      continue;
    }
    if (msg.servedModel) {
      latestServedModel = msg.servedModel;
    }
    const m = msg.turnMetrics;
    const msgDuration =
      m && m.endedAt !== undefined && m.endedAt >= m.startedAt
        ? m.endedAt - m.startedAt
        : 0;
    if (
      isSessionRunning &&
      msg.status === "streaming" &&
      m &&
      m.endedAt === undefined &&
      m.startedAt > 0
    ) {
      runningTurnStartedAt = m.startedAt;
    }
    const msgInput = m ? Math.max(0, m.inputTokens) : 0;
    const msgOutput = m ? Math.max(0, m.outputTokens) : 0;
    const msgCacheRead = m ? Math.max(0, m.cacheReadTokens) : 0;
    const msgCacheWrite = m ? Math.max(0, m.cacheWriteTokens) : 0;
    const msgReasoning = m ? Math.max(0, m.reasoningTokens) : 0;

    if (m) {
      metricsInputTokens += msgInput;
      metricsOutputTokens += msgOutput;
      cacheReadTokens += msgCacheRead;
      cacheWriteTokens += msgCacheWrite;
      reasoningTokens += msgReasoning;
      if (m.cost && m.cost > 0) {
        metricsCost += m.cost;
      }
      totalDurationMs += msgDuration;
      if (m.contextTokens !== undefined && m.contextTokens > 0) {
        latestContextTokens = m.contextTokens;
      }
    }

    const msgHasError =
      msg.status === "error" ||
      msg.toolCalls.some((tc) => tc.status === "error");
    const msgTotalTokens = msgInput + msgOutput + msgCacheRead + msgCacheWrite;

    if (msgTotalTokens > 0 || msgDuration > 0 || msg.toolCalls.length > 0) {
      const idx = currentTurnIdx > 0 ? currentTurnIdx : turnSeries.length + 1;
      const last = turnSeries[turnSeries.length - 1];
      if (last && last.index === idx) {
        turnSeries[turnSeries.length - 1] = {
          index: idx,
          ...(last.promptPreview
            ? { promptPreview: last.promptPreview }
            : currentPromptPreview
              ? { promptPreview: currentPromptPreview }
              : {}),
          inputTokens: last.inputTokens + msgInput,
          outputTokens: last.outputTokens + msgOutput,
          cacheReadTokens: last.cacheReadTokens + msgCacheRead,
          totalTokens: last.totalTokens + msgTotalTokens,
          durationMs: last.durationMs + msgDuration,
          toolCount: last.toolCount + msg.toolCalls.length,
          hasError: last.hasError || msgHasError,
        };
      } else {
        turnSeries.push({
          index: idx,
          ...(currentPromptPreview ? { promptPreview: currentPromptPreview } : {}),
          inputTokens: msgInput,
          outputTokens: msgOutput,
          cacheReadTokens: msgCacheRead,
          totalTokens: msgTotalTokens,
          durationMs: msgDuration,
          toolCount: msg.toolCalls.length,
          hasError: msgHasError,
        });
      }
    }

    const stepUsages = m?.stepUsages;
    if (stepUsages && stepUsages.length > 0) {
      const stepTurnIdx =
        currentTurnIdx > 0
          ? currentTurnIdx
          : (turnSeries[turnSeries.length - 1]?.index ?? 1);
      for (const s of stepUsages) {
        const stepInput = Math.max(0, s.inputTokens);
        const stepCacheRead = Math.max(0, s.cacheReadTokens);
        const stepCacheWrite = Math.max(0, s.cacheWriteTokens);
        stepSeries.push({
          index: stepSeries.length + 1,
          turnIndex: stepTurnIdx,
          step: s.step,
          inputTokens: stepInput,
          cacheReadTokens: stepCacheRead,
          cacheWriteTokens: stepCacheWrite,
          outputTokens: Math.max(0, s.outputTokens),
          upstreamTokens: stepInput + stepCacheRead + stepCacheWrite,
        });
      }
    }
  }

  const inputTokens = Math.max(sessionUsage.inputTokens, metricsInputTokens);
  const outputTokens = Math.max(sessionUsage.outputTokens, metricsOutputTokens);
  const costUsd = Math.max(sessionUsage.cost, metricsCost);

  const modelInfo = resolveTurnModelInfo(
    modelEntries,
    activeSession?.model,
    latestServedModel ?? activeSession?.servedModel?.id,
  );
  const contextWindow =
    modelInfo?.contextWindow && modelInfo.contextWindow > 0
      ? modelInfo.contextWindow
      : undefined;
  const contextPercent =
    latestContextTokens !== undefined && contextWindow !== undefined
      ? Math.min(100, Math.round((latestContextTokens / contextWindow) * 100))
      : undefined;

  // Build deduplicated touched files (modified + read) from scoped messages.
  const fileMap = new Map<
    string,
    {
      modified: boolean;
      additions: number;
      deletions: number;
      readCount: number;
      startLine?: number;
      endLine?: number;
      lastOrder: number;
    }
  >();

  let orderCounter = 0;

  for (const rawPath of sessionChangedFiles) {
    const norm = toWorkspaceRelativePath(rawPath, effectiveCwd);
    if (!norm || norm === ".") continue;
    const stat = lookupFileStat(toolStatsMap, norm);
    orderCounter += 1;
    fileMap.set(norm, {
      modified: true,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      readCount: 0,
      lastOrder: orderCounter,
    });
  }

  for (const msg of scopedMessages) {
    for (const tc of msg.toolCalls) {
      const cls = classifyTool(tc.name);
      if (
        cls.kind !== "read" &&
        cls.kind !== "edit" &&
        cls.kind !== "write" &&
        cls.kind !== "delete"
      ) {
        continue;
      }
      const target = extractToolFileTarget(tc.name, tc.input, effectiveCwd, tc.output);
      if (!target || target.isDirectory) continue;
      const norm = toWorkspaceRelativePath(target.rawPath, effectiveCwd);
      if (!norm || norm === ".") continue;

      orderCounter += 1;
      const isMod =
        cls.kind === "edit" || cls.kind === "write" || cls.kind === "delete";
      const existing = fileMap.get(norm);
      if (existing) {
        existing.modified = existing.modified || isMod;
        if (cls.kind === "read") {
          existing.readCount += 1;
        }
        if (target.startLine !== undefined) {
          existing.startLine = target.startLine;
          existing.endLine = target.endLine;
        }
        existing.lastOrder = orderCounter;
      } else {
        const stat = isMod ? lookupFileStat(toolStatsMap, norm) : undefined;
        fileMap.set(norm, {
          modified: isMod,
          additions: stat?.additions ?? 0,
          deletions: stat?.deletions ?? 0,
          readCount: cls.kind === "read" ? 1 : 0,
          startLine: target.startLine,
          endLine: target.endLine,
          lastOrder: orderCounter,
        });
      }
    }
  }

  const touchedFiles: OverviewTouchedFile[] = Array.from(fileMap.entries())
    .map(([path, meta]) => ({
      path,
      modified: meta.modified,
      additions: meta.additions,
      deletions: meta.deletions,
      readCount: meta.readCount,
      startLine: meta.startLine,
      endLine: meta.endLine,
      lastOrder: meta.lastOrder,
    }))
    .sort((a, b) => {
      if (a.modified !== b.modified) return a.modified ? -1 : 1;
      return b.lastOrder - a.lastOrder;
    });

  let modifiedFileCount = 0;
  let readOnlyFileCount = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of touchedFiles) {
    if (f.modified) {
      modifiedFileCount += 1;
      totalAdditions += f.additions;
      totalDeletions += f.deletions;
    } else {
      readOnlyFileCount += 1;
    }
  }

  // Reverse-chronological tool activity + per-kind mix distribution.
  const allToolCalls = messages.flatMap((m) => m.toolCalls);
  let runningToolCount = 0;
  let errorToolCount = 0;
  const tools: OverviewToolEntry[] = [];
  const mixMap = new Map<ToolKind, { count: number; errorCount: number }>();

  for (let i = allToolCalls.length - 1; i >= 0; i -= 1) {
    const tc = allToolCalls[i]!;
    if (tc.status === "running") runningToolCount += 1;
    if (tc.status === "error") errorToolCount += 1;
    const cls = classifyTool(tc.name);

    const prevMix = mixMap.get(cls.kind);
    if (prevMix) {
      prevMix.count += 1;
      if (tc.status === "error") prevMix.errorCount += 1;
    } else {
      mixMap.set(cls.kind, {
        count: 1,
        errorCount: tc.status === "error" ? 1 : 0,
      });
    }

    const target = summarizeToolTarget(tc.name, tc.input, effectiveCwd);
    const fileTarget = extractToolFileTarget(tc.name, tc.input, effectiveCwd, tc.output);
    const durationMs =
      tc.startedAt !== undefined &&
      tc.endedAt !== undefined &&
      tc.endedAt >= tc.startedAt
        ? tc.endedAt - tc.startedAt
        : undefined;
    tools.push({
      id: tc.id,
      name: tc.name,
      displayName: cls.displayName,
      serverName: cls.serverName,
      kind: cls.kind,
      input: tc.input,
      target,
      fileTarget,
      status: tc.status,
      error: tc.error,
      durationMs,
      startedAt: tc.startedAt,
      endedAt: tc.endedAt,
    });
  }

  const toolMix: OverviewToolMixItem[] = Array.from(mixMap.entries())
    .map(([kind, stats]) => ({
      kind,
      count: stats.count,
      errorCount: stats.errorCount,
    }))
    .sort((a, b) => b.count - a.count);

  const childSessions = activeSession
    ? sessions
        .filter((s) => s.parentSessionId === activeSession.id)
        .sort((a, b) => {
          const aRunning = isSessionActivelyRunning(a);
          const bRunning = isSessionActivelyRunning(b);
          if (aRunning !== bRunning) {
            return Number(bRunning) - Number(aRunning);
          }
          if (aRunning) {
            return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
          }
          return (
            (b.lastActiveAt ?? b.createdAt) - (a.lastActiveAt ?? a.createdAt) ||
            b.createdAt - a.createdAt ||
            a.id.localeCompare(b.id)
          );
        })
    : [];

  const hasActivity =
    turnCount > 0 ||
    tools.length > 0 ||
    touchedFiles.length > 0 ||
    childSessions.length > 0 ||
    inputTokens > 0 ||
    outputTokens > 0;

  return {
    hasActivity,
    turnCount,
    touchedFiles,
    modifiedFileCount,
    readOnlyFileCount,
    totalAdditions,
    totalDeletions,
    tools,
    toolMix,
    turnSeries,
    stepSeries,
    runningToolCount,
    errorToolCount,
    childSessions,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      contextTokens: latestContextTokens,
      contextWindow,
      contextPercent,
      costUsd,
      totalDurationMs,
      ...(runningTurnStartedAt !== undefined ? { runningTurnStartedAt } : {}),
    },
  };
}
