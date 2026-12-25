import type { PerfSnapshot } from "@mira/ui-api";
import {
  computeTurnMetricsSummary,
  mergeIntervalDurationMs,
} from "../../lib/turn-metrics.ts";
import type { UiFrameMetrics } from "../../store/perf-store.ts";
import type { ChatMessage } from "../../store/session/types.ts";
import type { StatusTone } from "../ui/status-dot.tsx";
import {
  type ActiveStreamPerfSummary,
  evaluatePerfHealth,
} from "./perf-health.ts";

export type { ActiveStreamPerfSummary };

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes >= gb) {
    return `${(bytes / gb).toFixed(2)} GB`;
  }
  if (bytes >= mb) {
    const val = bytes / mb;
    return val >= 100 ? `${Math.round(val)} MB` : `${val.toFixed(1)} MB`;
  }
  if (bytes >= kb) {
    return `${Math.round(bytes / kb)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function formatBytesPairCompact(
  usedBytes: number,
  totalBytes: number,
): string {
  const used = formatBytesCompact(usedBytes);
  const total = formatBytesCompact(totalBytes);
  const usedMatch = /^([\d.]+)\s+([A-Z]+)$/.exec(used);
  const totalMatch = /^([\d.]+)\s+([A-Z]+)$/.exec(total);
  if (usedMatch && totalMatch && usedMatch[2] === totalMatch[2]) {
    return `${usedMatch[1]}/${totalMatch[1]} ${totalMatch[2]}`;
  }
  return `${used}/${total}`;
}

export function formatMsCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 ms";
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)} s`;
  }
  if (ms >= 10) {
    return `${Math.round(ms)} ms`;
  }
  return `${ms.toFixed(1)} ms`;
}

export function formatUptimeCompact(totalSeconds: number): string {
  const secs = Math.max(0, Math.floor(totalSeconds));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

export function computePerfHealthTone(
  ui: UiFrameMetrics,
  snapshot: PerfSnapshot | null,
  ipcRttMs: number,
  connected: boolean,
): StatusTone {
  return evaluatePerfHealth({
    ui,
    snapshot,
    ipcRttMs,
    ipcP95Ms: ipcRttMs,
    stream: null,
    connected,
  }).statusTone;
}

export function extractLatestTurnStreamPerf(
  messages: readonly ChatMessage[] | undefined,
  nowMs: number,
): ActiveStreamPerfSummary | null {
  if (!messages || messages.length === 0) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const isStreaming = msg.status === "streaming";
    const summary = computeTurnMetricsSummary(msg);
    const tm = msg.turnMetrics;

    let ttftMs = summary?.ttftMs;
    if (
      ttftMs === undefined &&
      tm?.startedAt &&
      tm?.firstTokenAt &&
      tm.firstTokenAt >= tm.startedAt
    ) {
      ttftMs = tm.firstTokenAt - tm.startedAt;
    }

    const hasRunningTool =
      isStreaming &&
      msg.toolCalls.some(
        (tc) =>
          tc.status === "running" ||
          (typeof tc.startedAt === "number" && tc.endedAt === undefined),
      );

    let tokensPerSecond = summary?.tokensPerSecond;
    if (isStreaming && tokensPerSecond === undefined && tm?.firstTokenAt) {
      const firstTokenAt = tm.firstTokenAt;
      const toolIntervals: [number, number][] = [];
      for (const tc of msg.toolCalls) {
        if (typeof tc.startedAt !== "number" || tc.startedAt <= 0) continue;
        const rawEnd =
          typeof tc.endedAt === "number" && tc.endedAt > tc.startedAt
            ? tc.endedAt
            : tc.status === "running" || tc.endedAt === undefined
              ? nowMs
              : undefined;
        if (rawEnd === undefined) continue;
        const clippedStart = Math.max(tc.startedAt, firstTokenAt);
        const clippedEnd = Math.min(rawEnd, nowMs);
        if (clippedEnd > clippedStart) {
          toolIntervals.push([clippedStart, clippedEnd]);
        }
      }
      const toolMsAfterFirstToken = mergeIntervalDurationMs(toolIntervals);
      const netDecodeMs = Math.max(
        0,
        nowMs - firstTokenAt - toolMsAfterFirstToken,
      );
      const elapsedSec = netDecodeMs / 1000;
      if (elapsedSec > 0.25) {
        const approxChars = msg.text.length + msg.thinking.length;
        const approxTokens =
          tm.outputTokens > 0 ? tm.outputTokens : Math.round(approxChars / 3.6);
        if (approxTokens > 0) {
          tokensPerSecond = Math.round((approxTokens / elapsedSec) * 10) / 10;
        }
      }
    }

    const durationMs =
      summary?.durationMs ??
      (isStreaming && tm?.startedAt ? Math.max(0, nowMs - tm.startedAt) : undefined);

    if (
      !isStreaming &&
      ttftMs === undefined &&
      tokensPerSecond === undefined &&
      durationMs === undefined &&
      (summary?.outputTokens ?? 0) === 0
    ) {
      continue;
    }

    return {
      isStreaming,
      ...(hasRunningTool ? { isWaitingOnTools: true } : {}),
      ttftMs,
      tokensPerSecond,
      cacheHitPercent: summary?.cacheHitPercent,
      durationMs,
      outputTokens: summary?.outputTokens ?? tm?.outputTokens ?? 0,
    };
  }
  return null;
}

export function buildPerfDiagnosticReport(input: {
  readonly ui: UiFrameMetrics;
  readonly ipcRttMs: number;
  readonly ipcP95Ms: number;
  readonly snapshot: PerfSnapshot | null;
  readonly stream: ActiveStreamPerfSummary | null;
}): string {
  const payload = {
    capturedAt: new Date().toISOString(),
    ui: {
      fps: input.ui.fps,
      ...(input.ui.refreshRateHz !== undefined
        ? { refreshRateHz: input.ui.refreshRateHz }
        : {}),
      frameTimeP95Ms: input.ui.frameTimeP95Ms,
      jankFrames30s: input.ui.jankFrames,
      longTasks30s: input.ui.longTasks,
      maxStallMs: input.ui.maxStallMs,
      domNodes: input.ui.domNodes,
      ...(input.ui.jsHeapUsedBytes !== undefined
        ? { jsHeapUsedBytes: input.ui.jsHeapUsedBytes }
        : {}),
    },
    ipc: {
      rttMs: input.ipcRttMs,
      p95Ms: input.ipcP95Ms,
    },
    ...(input.stream ? { stream: input.stream } : {}),
    ...(input.snapshot
      ? {
          core: input.snapshot.core,
          processTree: input.snapshot.processTree,
          system: input.snapshot.system,
          storage: input.snapshot.storage,
          workload: input.snapshot.workload,
        }
      : {}),
  };
  return JSON.stringify(payload, null, 2);
}
