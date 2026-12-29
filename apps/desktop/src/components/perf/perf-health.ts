import type { PerfSnapshot } from "@mira/ui-api";
import type { UiFrameMetrics } from "../../store/perf-store.ts";
import type { StatusTone } from "../ui/status-dot.tsx";

export interface ActiveStreamPerfSummary {
  readonly isStreaming: boolean;
  readonly isWaitingOnTools?: boolean;
  readonly ttftMs?: number;
  readonly tokensPerSecond?: number;
  readonly cacheHitPercent?: number;
  readonly durationMs?: number;
  readonly outputTokens: number;
}

export type MetricLevel = "ok" | "warning" | "danger";

export interface MetricCellHealth {
  readonly level: MetricLevel;
  readonly primaryLevel: MetricLevel;
  readonly secondaryLevel: MetricLevel;
}

export interface PerfAnomalyChip {
  readonly id: string;
  readonly level: "warning" | "danger";
  readonly labelKey: string;
  readonly detail: string;
}

/**
 * Evaluates strictly Mira's own runtime, UI rendering, IPC, SQLite, and
 * model-streaming health — never flagging OS memory/CPU consumed by other apps.
 */
export interface PerfHealthEvaluation {
  readonly overallLevel: MetricLevel;
  readonly statusTone: StatusTone;
  readonly fps: MetricCellHealth;
  readonly memory: MetricCellHealth;
  readonly cpu: MetricCellHealth;
  readonly ipc: MetricCellHealth;
  readonly coreProcess: MetricCellHealth;
  readonly shellProcess: MetricCellHealth;
  readonly childProcesses: MetricCellHealth;
  readonly uiRender: MetricCellHealth;
  readonly sqliteStore: MetricCellHealth;
  readonly stream: MetricCellHealth;
  readonly workload: MetricCellHealth;
  readonly anomalies: readonly PerfAnomalyChip[];
}

const MB = 1024 * 1024;
const DEFAULT_TARGET_FPS = 60;

/**
 * Resolves the effective rAF target frame rate for health evaluation:
 * - Low-refresh displays (e.g. 30 Hz 5K monitors or 48/50 Hz modes) evaluate against
 *   their hardware VSync ceiling instead of hardcoding 60 Hz.
 * - High-refresh displays (>= 58 Hz, including 120 Hz ProMotion) default to 60 FPS
 *   because WKWebView caps rAF at 60 Hz unless high-refresh rAF is unlocked (observedFps > 65).
 */
export function resolveEffectiveTargetFps(
  refreshRateHz?: number,
  observedFps?: number,
): number {
  if (
    typeof refreshRateHz === "number" &&
    Number.isFinite(refreshRateHz) &&
    refreshRateHz >= 24 &&
    refreshRateHz <= 240
  ) {
    const rounded = Math.round(refreshRateHz);
    if (rounded < 58) {
      return rounded;
    }
    if (
      typeof observedFps === "number" &&
      Number.isFinite(observedFps) &&
      observedFps > 65
    ) {
      return Math.min(rounded, 120);
    }
    return DEFAULT_TARGET_FPS;
  }
  return DEFAULT_TARGET_FPS;
}

/**
 * Computes the frame-delta jank threshold scaled to the active VSync cadence.
 * On 60 Hz (16.7 ms/frame) this stays 50 ms (~3 frames); on 30 Hz (33.3 ms/frame)
 * it becomes 83 ms (~2.5 frames) so a sub-2-frame jitter is not flagged as a stall.
 */
export function computeJankThresholdMs(targetFps: number): number {
  const safeTarget = Math.max(24, Math.min(240, targetFps || DEFAULT_TARGET_FPS));
  const expectedFrameMs = 1000 / safeTarget;
  return Math.max(50, Math.round(expectedFrameMs * 2.5));
}

/**
 * Conservative browser-shell fallback when native display refresh rate is unavailable:
 * only infers a 30 Hz VSync lock when >= 24 frames are tightly clustered around 33.3 ms
 * with zero long tasks (avoiding masking genuine 60 Hz jank).
 */
export function inferVSyncTargetFpsFromDeltas(
  sortedDeltas: readonly number[],
  longTaskCount: number,
): number | undefined {
  if (longTaskCount > 0 || sortedDeltas.length < 24) {
    return undefined;
  }
  const at = (q: number) => {
    const idx = Math.min(
      sortedDeltas.length - 1,
      Math.max(0, Math.floor((sortedDeltas.length - 1) * q)),
    );
    return sortedDeltas[idx] ?? 0;
  };
  const p15 = at(0.15);
  const p25 = at(0.25);
  const p50 = at(0.5);
  const p75 = at(0.75);
  if (p15 >= 29 && p50 >= 31 && p50 <= 36 && p75 - p25 <= 4) {
    return 30;
  }
  return undefined;
}

export function maxMetricLevel(a: MetricLevel, b: MetricLevel): MetricLevel {
  if (a === "danger" || b === "danger") return "danger";
  if (a === "warning" || b === "warning") return "warning";
  return "ok";
}

function makeCell(
  primaryLevel: MetricLevel,
  secondaryLevel: MetricLevel = "ok",
): MetricCellHealth {
  return {
    level: maxMetricLevel(primaryLevel, secondaryLevel),
    primaryLevel,
    secondaryLevel,
  };
}

function gradeHigh(val: number, warnAt: number, dangerAt: number): MetricLevel {
  if (val >= dangerAt) return "danger";
  if (val >= warnAt) return "warning";
  return "ok";
}

function gradeLow(val: number, warnBelow: number, dangerBelow: number): MetricLevel {
  if (val < dangerBelow) return "danger";
  if (val < warnBelow) return "warning";
  return "ok";
}

export function evaluatePerfHealth(input: {
  readonly ui: UiFrameMetrics;
  readonly snapshot: PerfSnapshot | null;
  readonly ipcRttMs: number;
  readonly ipcP95Ms: number;
  readonly stream: ActiveStreamPerfSummary | null;
  readonly connected: boolean;
}): PerfHealthEvaluation {
  const { ui, snapshot, ipcRttMs, ipcP95Ms, stream, connected } = input;
  const anomalies: PerfAnomalyChip[] = [];

  const pushAnomaly = (
    id: string,
    level: MetricLevel,
    labelKey: string,
    detail: string,
  ) => {
    if (level === "warning" || level === "danger") {
      anomalies.push({ id, level, labelKey, detail });
    }
  };

  // 1. UI FPS & Frame P95 (calibrated to active display / VSync target refresh rate)
  const targetFps = resolveEffectiveTargetFps(ui.refreshRateHz, ui.fps);
  const expectedFrameMs = 1000 / targetFps;
  const fpsWarnBelow = Math.round(targetFps * 0.8);
  const fpsDangerBelow = Math.round(targetFps * 0.47);
  const p95WarnAt = Math.round(expectedFrameMs * 1.5);
  const p95DangerAt = Math.round(expectedFrameMs * 2.7);
  const fpsPrimary = gradeLow(ui.fps, fpsWarnBelow, fpsDangerBelow);
  const fpsSecondary = gradeHigh(ui.frameTimeP95Ms, p95WarnAt, p95DangerAt);
  const fps = makeCell(fpsPrimary, fpsSecondary);
  pushAnomaly(
    "fps",
    fps.level,
    "perf.anomalyLabels.fps",
    fpsPrimary !== "ok" ? `${ui.fps} FPS` : `P95 ${Math.round(ui.frameTimeP95Ms)}ms`,
  );

  // 2. Mira App Actual Memory (Desktop Shell + Core, excluding external tool subprocesses) & Core JS Heap
  const appRssBytes = snapshot
    ? (snapshot.processTree.shell?.rssBytes ?? 0) + snapshot.core.rssBytes
    : 0;
  const appRssMb = appRssBytes / MB;
  const coreHeapMb = (snapshot?.core.heapUsedBytes ?? 0) / MB;
  const memPrimary = snapshot ? gradeHigh(appRssMb, 1100, 1800) : "ok";
  const memSecondary = snapshot ? gradeHigh(coreHeapMb, 512, 1024) : "ok";
  const memory = makeCell(memPrimary, memSecondary);
  pushAnomaly(
    "memory",
    memory.level,
    "perf.anomalyLabels.memory",
    memPrimary !== "ok"
      ? `${(appRssMb / 1024).toFixed(2)} GB`
      : `Heap ${Math.round(coreHeapMb)} MB`,
  );

  // 3. Mira App Actual CPU (Desktop Shell + Core) & Core Event Loop Lag
  const appCpu = snapshot
    ? (snapshot.processTree.shell?.cpuPercent ?? 0) + snapshot.core.cpuPercent
    : 0;
  const loopLag = snapshot?.core.eventLoopLagP95Ms ?? 0;
  const cpuPrimary = snapshot ? gradeHigh(appCpu, 110, 200) : "ok";
  const cpuSecondary = snapshot ? gradeHigh(loopLag, 30, 100) : "ok";
  const cpu = makeCell(cpuPrimary, cpuSecondary);
  pushAnomaly(
    "cpu",
    cpu.level,
    cpuSecondary !== "ok" && cpuPrimary === "ok"
      ? "perf.anomalyLabels.eventLoop"
      : "perf.anomalyLabels.cpu",
    cpuSecondary !== "ok" && cpuPrimary === "ok"
      ? `${Math.round(loopLag)}ms`
      : `${appCpu.toFixed(0)}%`,
  );

  // 4. WebSocket IPC RTT & P95
  const ipcPrimary: MetricLevel = !connected
    ? "danger"
    : gradeHigh(ipcRttMs, 50, 180);
  const ipcSecondary: MetricLevel = !connected
    ? "danger"
    : gradeHigh(ipcP95Ms, 90, 250);
  const ipc = makeCell(ipcPrimary, ipcSecondary);
  pushAnomaly(
    "ipc",
    ipc.level,
    "perf.anomalyLabels.ipc",
    !connected ? "offline" : `${Math.round(Math.max(ipcRttMs, ipcP95Ms))}ms`,
  );

  // 5. Mira Core Process
  const coreRssMb = (snapshot?.core.rssBytes ?? 0) / MB;
  const coreCpu = snapshot?.core.cpuPercent ?? 0;
  const corePrimary = snapshot ? gradeHigh(coreRssMb, 800, 1500) : "ok";
  const coreSecondary = snapshot
    ? maxMetricLevel(gradeHigh(coreCpu, 90, 170), memSecondary)
    : "ok";
  const coreProcess = makeCell(corePrimary, coreSecondary);
  if (memory.level === "ok" && cpu.level === "ok") {
    pushAnomaly(
      "core",
      coreProcess.level,
      "perf.anomalyLabels.core",
      corePrimary !== "ok"
        ? `${Math.round(coreRssMb)} MB`
        : `${coreCpu.toFixed(0)}%`,
    );
  }

  // 6. Mira Desktop Shell
  const shellRssMb = (snapshot?.processTree.shell?.rssBytes ?? 0) / MB;
  const shellCpu = snapshot?.processTree.shell?.cpuPercent ?? 0;
  const shellProcess = snapshot?.processTree.shell
    ? makeCell(gradeHigh(shellRssMb, 400, 800), gradeHigh(shellCpu, 35, 80))
    : makeCell("ok", "ok");
  pushAnomaly(
    "shell",
    shellProcess.level,
    "perf.anomalyLabels.shell",
    shellProcess.primaryLevel !== "ok"
      ? `${Math.round(shellRssMb)} MB`
      : `${shellCpu.toFixed(0)}%`,
  );

  // 7. External Subprocesses & Tools (informational only — excluded from Mira app health)
  const childProcesses = makeCell("ok", "ok");

  // 8. UI DOM & Frame Stalls
  const totalStalls = ui.jankFrames + ui.longTasks;
  const stallPrimary = maxMetricLevel(
    gradeHigh(totalStalls, 3, 9),
    gradeHigh(ui.domNodes, 5000, 10000),
  );
  const stallSecondary = gradeHigh(ui.maxStallMs, 120, 300);
  const uiRender = makeCell(stallPrimary, stallSecondary);
  pushAnomaly(
    "stalls",
    uiRender.level,
    "perf.anomalyLabels.uiRender",
    stallSecondary !== "ok" ? `${ui.maxStallMs}ms` : `${totalStalls}`,
  );

  // 9. Mira SQLite State Store. Size alone does not slow Mira down, since reads go through
  // indexes, so only an unusually large file counts. A large WAL does slow reads.
  const dbMb = (snapshot?.storage.totalDbBytes ?? 0) / MB;
  const walMb = (snapshot?.storage.stateWalBytes ?? 0) / MB;
  const sqliteStore = snapshot
    ? makeCell(gradeHigh(dbMb, 1024, 3072), gradeHigh(walMb, 32, 96))
    : makeCell("ok", "ok");
  pushAnomaly(
    "sqlite",
    sqliteStore.level,
    "perf.anomalyLabels.sqlite",
    sqliteStore.secondaryLevel !== "ok"
      ? `WAL ${Math.round(walMb)} MB`
      : `${Math.round(dbMb)} MB`,
  );

  // 10. Model Stream Throughput & TTFT (only active streaming turns affect live health;
  // completed turns and tool-execution waits remain informational so tool latency or
  // slow thinking prefill never falsely flags low token throughput)
  const isLiveStream = Boolean(stream?.isStreaming);
  const tpsLevel =
    isLiveStream &&
    !stream?.isWaitingOnTools &&
    stream?.tokensPerSecond !== undefined &&
    stream.tokensPerSecond > 0 &&
    stream.outputTokens >= 12
      ? gradeLow(stream.tokensPerSecond, 8, 3)
      : "ok";
  const ttftLevel =
    isLiveStream && stream?.ttftMs !== undefined
      ? gradeHigh(stream.ttftMs, 15_000, 35_000)
      : "ok";
  const streamHealth = makeCell(tpsLevel, ttftLevel);
  pushAnomaly(
    "stream",
    streamHealth.level,
    ttftLevel !== "ok" ? "perf.anomalyLabels.ttft" : "perf.anomalyLabels.tps",
    ttftLevel !== "ok" && stream?.ttftMs !== undefined
      ? `${(stream.ttftMs / 1000).toFixed(1)}s`
      : `${stream?.tokensPerSecond?.toFixed(1) ?? "0"} tok/s`,
  );

  // 11. Mira Session, Subagent & Background Job Concurrency + Pending Queue
  const wl = snapshot?.workload;
  const activeStreams = wl ? wl.runningSessions + wl.activeSubagents : 0;
  const wlPrimary = wl
    ? maxMetricLevel(
        gradeHigh(wl.runningSessions, 5, 10),
        maxMetricLevel(
          gradeHigh(wl.activeSubagents, 8, 14),
          gradeHigh(activeStreams, 9, 16),
        ),
      )
    : "ok";
  const wlSecondary = wl
    ? maxMetricLevel(
        gradeHigh(wl.waitingApprovals, 1, 3),
        maxMetricLevel(
          gradeHigh(wl.queuedPrompts, 3, 8),
          gradeHigh(wl.runningBashJobs, 6, 12),
        ),
      )
    : "ok";
  const workload = makeCell(wlPrimary, wlSecondary);
  const workloadDetail = !wl
    ? "0"
    : wl.waitingApprovals > 0
      ? `${wl.waitingApprovals}`
      : wl.queuedPrompts >= 3
        ? `${wl.queuedPrompts}`
        : wl.runningSessions > 0 && wl.activeSubagents > 0
          ? `${wl.runningSessions}+${wl.activeSubagents}`
          : wl.activeSubagents > 0
            ? `${wl.activeSubagents}`
            : wl.runningSessions > 0
              ? `${wl.runningSessions}`
              : wl.queuedPrompts > 0
                ? `${wl.queuedPrompts}`
                : `${wl.runningBashJobs}`;
  pushAnomaly(
    "workload",
    workload.level,
    "perf.anomalyLabels.workload",
    workloadDetail,
  );

  anomalies.sort((a, b) => {
    if (a.level === b.level) return 0;
    return a.level === "danger" ? -1 : 1;
  });

  const allLevels: readonly MetricLevel[] = [
    fps.level,
    memory.level,
    cpu.level,
    ipc.level,
    coreProcess.level,
    shellProcess.level,
    childProcesses.level,
    uiRender.level,
    sqliteStore.level,
    streamHealth.level,
    workload.level,
  ];
  const overallLevel = allLevels.reduce<MetricLevel>(maxMetricLevel, "ok");

  const statusTone: StatusTone = !connected
    ? "error"
    : !snapshot
      ? "idle"
      : overallLevel === "danger"
        ? "error"
        : overallLevel === "warning"
          ? "waiting"
          : "ok";

  return {
    overallLevel,
    statusTone,
    fps,
    memory,
    cpu,
    ipc,
    coreProcess,
    shellProcess,
    childProcesses,
    uiRender,
    sqliteStore,
    stream: streamHealth,
    workload,
    anomalies,
  };
}
