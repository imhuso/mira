import { copyText } from "../../lib/clipboard.ts";
import type { PerfSnapshot } from "@mira/ui-api";
import { Check, Copy, EyeOff, RefreshCw } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import {
  PERF_TOGGLE_SHORTCUT,
  type PerfHistoryPoint,
  type UiFrameMetrics,
} from "../../store/perf-store.ts";
import { toast } from "../../store/toast-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../ui/segmented-control.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Tooltip, TooltipProvider } from "../ui/tooltip.tsx";
import {
  type ActiveStreamPerfSummary,
  buildPerfDiagnosticReport,
  formatBytesCompact,
  formatBytesPairCompact,
  formatMsCompact,
  formatUptimeCompact,
} from "./perf-format.ts";
import {
  type MetricLevel,
  type PerfHealthEvaluation,
  resolveEffectiveTargetFps,
} from "./perf-health.ts";
import { PerfDetailRow, PerfKpiCell } from "./PerfMetricPrimitives.tsx";

export { PERF_TOGGLE_SHORTCUT };

type IntervalPreset = "500" | "1500" | "3000";

export interface PerfDetailPopoverProps {
  readonly health: PerfHealthEvaluation;
  readonly intervalMs: number;
  readonly uiMetrics: UiFrameMetrics;
  readonly ipcRttMs: number;
  readonly ipcP95Ms: number;
  readonly snapshot: PerfSnapshot | null;
  readonly history: readonly PerfHistoryPoint[];
  readonly streamPerf: ActiveStreamPerfSummary | null;
  readonly onChangeInterval: (ms: number) => void;
  readonly onRefreshNow: () => void;
  readonly onHideHud: () => void;
}

export const PerfDetailPopover = memo(function PerfDetailPopover({
  health,
  intervalMs,
  uiMetrics,
  ipcRttMs,
  ipcP95Ms,
  snapshot,
  history,
  streamPerf,
  onChangeInterval,
  onRefreshNow,
  onHideHud,
}: PerfDetailPopoverProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const activePreset: IntervalPreset =
    intervalMs <= 750 ? "500" : intervalMs >= 2500 ? "3000" : "1500";
  const intervalOptions: readonly SegmentedOption<IntervalPreset>[] = [
    { value: "500", label: "0.5s" },
    { value: "1500", label: "1.5s" },
    { value: "3000", label: "3s" },
  ];

  const { fpsSeries, rssSeries, cpuSeries, ipcSeries } = useMemo(
    () => ({
      fpsSeries: history.map((h) => h.fps),
      rssSeries: history.map((h) => h.totalRssMb),
      cpuSeries: history.map((h) => h.totalCpuPercent),
      ipcSeries: history.map((h) => h.ipcRttMs),
    }),
    [history],
  );
  const targetFps = resolveEffectiveTargetFps(
    uiMetrics.refreshRateHz,
    uiMetrics.fps,
  );

  const core = snapshot?.core;
  const tree = snapshot?.processTree;
  const storage = snapshot?.storage;
  const workload = snapshot?.workload;
  const totalRssBytes = (tree?.shell?.rssBytes ?? 0) + (core?.rssBytes ?? 0);
  const totalCpu = (tree?.shell?.cpuPercent ?? 0) + (core?.cpuPercent ?? 0);

  const badgeForLevel = (level: MetricLevel): string | undefined => {
    if (level === "danger") return t("perf.levelDanger");
    if (level === "warning") return t("perf.levelWarning");
    return undefined;
  };

  const handleCopyReport = () => {
    const text = buildPerfDiagnosticReport({
      ui: uiMetrics,
      ipcRttMs,
      ipcP95Ms,
      snapshot,
      stream: streamPerf,
    });
    void copyText(text).then(() => {
      setCopied(true);
      toast.success(t("perf.copiedSnapshot"));
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  const anomalyCount = health.anomalies.length;
  const dangerCount = health.anomalies.filter((a) => a.level === "danger").length;
  const warningCount = anomalyCount - dangerCount;
  const statusBadgeText =
    dangerCount > 0 && warningCount > 0
      ? t("perf.mixedAnomalyBadge", {
          danger: dangerCount,
          warning: warningCount,
        })
      : dangerCount > 0
        ? t("perf.anomalyCountBadge", { count: dangerCount })
        : warningCount > 0
          ? t("perf.warningCountBadge", { count: warningCount })
          : t("perf.allHealthyBadge");

  const statusBadge = (
    <span
      data-testid="perf-header-status-badge"
      className={cn(
        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium tabular-nums transition-colors duration-[120ms]",
        anomalyCount > 0 && "cursor-default",
        health.overallLevel === "danger"
          ? "bg-[color-mix(in_srgb,var(--danger)_15%,transparent)] text-[var(--danger)]"
          : health.overallLevel === "warning"
            ? "bg-[color-mix(in_srgb,var(--warning)_15%,transparent)] text-[var(--warning)]"
            : "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]",
      )}
    >
      {statusBadgeText}
    </span>
  );

  return (
    <TooltipProvider delayDuration={80} skipDelayDuration={240}>
    <div
      data-testid="perf-detail-popover"
      className="flex max-h-[var(--radix-popover-content-available-height,calc(100vh-44px))] w-[min(464px,calc(100vw-24px))] flex-col select-none text-[var(--fg)]"
    >
      {/* Pinned Single-Row Header (constant height regardless of warning state) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 px-3.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <StatusDot tone={health.statusTone} size="sm" />
          <span className="truncate text-[12.5px] font-medium tracking-[-0.01em]">
            {t("perf.title")}
          </span>
          {anomalyCount > 0 ? (
            <Tooltip
              side="bottom"
              align="start"
              rich
              content={
                <div className="flex max-w-[320px] flex-wrap items-center gap-1.5">
                  {health.anomalies.map((item) => (
                    <span
                      key={item.id}
                      className={cn(
                        "inline-flex h-[18px] items-center gap-1 rounded-[5px] px-1.5 font-mono text-[10.5px] font-medium tabular-nums",
                        item.level === "danger"
                          ? "bg-[color-mix(in_srgb,var(--danger)_15%,transparent)] text-[var(--danger)]"
                          : "bg-[color-mix(in_srgb,var(--warning)_15%,transparent)] text-[var(--warning)]",
                      )}
                    >
                      <span className="font-sans">{t(item.labelKey)}</span>
                      <span>{item.detail}</span>
                    </span>
                  ))}
                </div>
              }
            >
              {statusBadge}
            </Tooltip>
          ) : (
            statusBadge
          )}
          {core && (
            <span className="hidden h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] font-medium text-[var(--fg-subtle)] tabular-nums min-[390px]:inline-flex">
              {formatUptimeCompact(core.uptimeSeconds)}
            </span>
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <SegmentedControl
            size="sm"
            value={activePreset}
            ariaLabel={t("perf.intervalLabel")}
            options={intervalOptions}
            onValueChange={(val) => onChangeInterval(Number(val))}
          />
          <IconButton
            small
            label={t("perf.refreshNow")}
            onClick={onRefreshNow}
          >
            <RefreshCw className="size-3.5" strokeWidth={1.5} />
          </IconButton>
          <IconButton
            small
            label={t("perf.copySnapshot")}
            onClick={handleCopyReport}
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--success)]" strokeWidth={1.75} />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
          <IconButton
            small
            label={t("perf.hideHud")}
            shortcut={formatKeybindingDisplay(PERF_TOGGLE_SHORTCUT)}
            onClick={onHideHud}
          >
            <EyeOff className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>
      </div>

      {/* Body: fits completely with zero scrollbar on normal windows; scrolls only if OS window is ultra-short */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {/* 2x2 Sparkline KPI Grid */}
        <div className="grid grid-cols-2 border-t border-[var(--border)] max-[360px]:grid-cols-1">
          <PerfKpiCell
            label={t("perf.kpiFps")}
            primaryValue={String(uiMetrics.fps)}
            primaryUnit="FPS"
            secondaryValue={
              targetFps < 55
                ? `${targetFps}Hz · P95 ${formatMsCompact(uiMetrics.frameTimeP95Ms)}`
                : `P95 ${formatMsCompact(uiMetrics.frameTimeP95Ms)}`
            }
            series={fpsSeries}
            min={0}
            max={Math.max(targetFps + 5, uiMetrics.fps + 5)}
            health={health.fps}
            healthySparkTone="success"
            className="border-r border-b border-[var(--border)] max-[360px]:border-r-0"
          />
          <PerfKpiCell
            label={t("perf.kpiMemory")}
            primaryValue={formatBytesCompact(totalRssBytes)}
            secondaryValue={`Heap ${formatBytesCompact(core?.heapUsedBytes ?? 0)}`}
            series={rssSeries}
            health={health.memory}
            className="border-b border-[var(--border)]"
          />
          <PerfKpiCell
            label={t("perf.kpiCpu")}
            primaryValue={`${totalCpu.toFixed(1)}%`}
            secondaryValue={`Loop ${formatMsCompact(core?.eventLoopLagP95Ms ?? 0)}`}
            series={cpuSeries}
            min={0}
            health={health.cpu}
            className="border-r border-[var(--border)] max-[360px]:border-r-0 max-[360px]:border-b"
          />
          <PerfKpiCell
            label={t("perf.kpiIpc")}
            primaryValue={formatMsCompact(ipcRttMs)}
            secondaryValue={`P95 ${formatMsCompact(ipcP95Ms)}`}
            series={ipcSeries}
            min={0}
            health={health.ipc}
          />
        </div>

        {/* Mira Process, WebView & SQLite Breakdown */}
        <div className="space-y-0.5 border-t border-[var(--border)] px-1.5 py-2">
          <div className="px-2 pb-0.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
            {t("perf.sectionProcesses")}
          </div>
          {core && (
            <PerfDetailRow
              label={`Mira Core (PID ${core.pid})`}
              subvalue={`${core.cpuPercent.toFixed(1)}% · Heap ${formatBytesPairCompact(core.heapUsedBytes, core.heapTotalBytes)}`}
              value={formatBytesCompact(core.rssBytes)}
              health={health.coreProcess}
              badgeLabel={badgeForLevel(health.coreProcess.level)}
            />
          )}
          {tree?.shell && (
            <PerfDetailRow
              label={`${t("perf.desktopShell")} (PID ${tree.shell.pid})`}
              subvalue={`${tree.shell.cpuPercent.toFixed(1)}%`}
              value={formatBytesCompact(tree.shell.rssBytes)}
              health={health.shellProcess}
              badgeLabel={badgeForLevel(health.shellProcess.level)}
            />
          )}
          {tree && (() => {
            const row = (
              <PerfDetailRow
                label={t("perf.childProcesses", { count: tree.childrenCount })}
                subvalue={`${tree.childrenCpuPercent.toFixed(1)}% · ${t("perf.childrenExcludedHint")}`}
                value={formatBytesCompact(tree.childrenRssBytes)}
                health={health.childProcesses}
              />
            );
            if (!tree.topChildren || tree.topChildren.length === 0) {
              return row;
            }
            return (
              <Tooltip
                side="top"
                align="end"
                rich
                content={
                  <div className="min-w-[210px] space-y-1">
                    <div className="text-[10.5px] font-medium text-[var(--fg-subtle)]">
                      {t("perf.childrenTopTitle")}
                    </div>
                    {tree.topChildren.map((group) => (
                      <div
                        key={group.name}
                        className="flex items-center justify-between gap-3 font-mono text-[10.5px] tabular-nums"
                      >
                        <span className="truncate text-[var(--fg)]">
                          {group.name}
                          {group.count > 1 ? ` ×${group.count}` : ""}
                        </span>
                        <span className="shrink-0 text-[var(--fg-muted)]">
                          {formatBytesCompact(group.rssBytes)}
                          {group.cpuPercent > 0
                            ? ` · ${group.cpuPercent.toFixed(1)}%`
                            : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                }
              >
                <div>{row}</div>
              </Tooltip>
            );
          })()}
          <PerfDetailRow
            label={t("perf.uiRenderHealth")}
            subvalue={
              uiMetrics.maxStallMs > 0
                ? `Max ${formatMsCompact(uiMetrics.maxStallMs)}`
                : undefined
            }
            value={t("perf.uiDomAndStalls", {
              nodes: uiMetrics.domNodes,
              stalls: uiMetrics.jankFrames + uiMetrics.longTasks,
            })}
            health={health.uiRender}
            badgeLabel={badgeForLevel(health.uiRender.level)}
          />
          {storage && (
            <PerfDetailRow
              label={t("perf.sqliteStore")}
              subvalue={
                storage.stateWalBytes > 0
                  ? `WAL ${formatBytesCompact(storage.stateWalBytes)}`
                  : undefined
              }
              value={formatBytesCompact(storage.totalDbBytes)}
              health={health.sqliteStore}
              badgeLabel={badgeForLevel(health.sqliteStore.level)}
            />
          )}
        </div>

        {/* Model Streaming & Session Concurrency */}
        <div className="space-y-0.5 border-t border-[var(--border)] px-1.5 py-2">
          <div className="px-2 pb-0.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
            {t("perf.sectionThroughput")}
          </div>
          <PerfDetailRow
            label={
              streamPerf?.isStreaming
                ? t("perf.modelStreamingLive")
                : t("perf.modelLastTurn")
            }
            subvalue={
              streamPerf?.ttftMs !== undefined
                ? `TTFT ${formatMsCompact(streamPerf.ttftMs)}${streamPerf.cacheHitPercent !== undefined ? ` · Cache ${Math.round(streamPerf.cacheHitPercent)}%` : ""}`
                : undefined
            }
            value={
              streamPerf?.tokensPerSecond !== undefined
                ? `${streamPerf.tokensPerSecond.toFixed(1)} tok/s`
                : streamPerf?.durationMs !== undefined
                  ? formatMsCompact(streamPerf.durationMs)
                  : "—"
            }
            health={health.stream}
            badgeLabel={badgeForLevel(health.stream.level)}
            infoAccent={Boolean(streamPerf?.isStreaming)}
          />
          {workload && (
            <PerfDetailRow
              label={t("perf.activeWorkload")}
              subvalue={
                workload.waitingApprovals > 0 || workload.queuedPrompts > 0
                  ? t("perf.approvalsAndQueue", {
                      approvals: workload.waitingApprovals,
                      queued: workload.queuedPrompts,
                    })
                  : undefined
              }
              value={t("perf.workloadCounts", {
                running: workload.runningSessions,
                total: workload.totalSessions,
                agents: workload.activeSubagents,
                jobs: workload.runningBashJobs,
              })}
              health={health.workload}
              badgeLabel={badgeForLevel(health.workload.level)}
            />
          )}
        </div>
      </div>
    </div>
    </TooltipProvider>
  );
});
