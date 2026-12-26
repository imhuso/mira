import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { PerfDetailPopover } from "../src/components/perf/PerfDetailPopover.tsx";
import {
  buildPerfDiagnosticReport,
  computePerfHealthTone,
  extractLatestTurnStreamPerf,
  formatBytesCompact,
  formatBytesPairCompact,
  formatMsCompact,
  formatUptimeCompact,
} from "../src/components/perf/perf-format.ts";
import {
  computeJankThresholdMs,
  evaluatePerfHealth,
  inferVSyncTargetFpsFromDeltas,
  resolveEffectiveTargetFps,
} from "../src/components/perf/perf-health.ts";
import {
  setPerfClock,
  setPerfCoreClientGetter,
  usePerfStore,
} from "../src/store/perf-store.ts";

describe("Performance HUD formatting & default-off store", () => {
  it("starts disabled by default with empty history", () => {
    const state = usePerfStore.getState();
    expect(state.config.enabled).toBe(false);
    expect(state.config.intervalMs).toBe(1500);
    expect(state.history).toEqual([]);
  });

  it("formats compact bytes, milliseconds, and uptime cleanly", () => {
    expect(formatBytesCompact(0)).toBe("0 B");
    expect(formatBytesCompact(512 * 1024)).toBe("512 KB");
    expect(formatBytesCompact(42.5 * 1024 * 1024)).toBe("42.5 MB");
    expect(formatBytesCompact(256 * 1024 * 1024)).toBe("256 MB");
    expect(formatBytesCompact(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
    expect(
      formatBytesPairCompact(
        1.64 * 1024 * 1024 * 1024,
        1.66 * 1024 * 1024 * 1024,
      ),
    ).toBe("1.64/1.66 GB");
    expect(
      formatBytesPairCompact(900 * 1024 * 1024, 1.2 * 1024 * 1024 * 1024),
    ).toBe("900 MB/1.20 GB");

    expect(formatMsCompact(1.24)).toBe("1.2 ms");
    expect(formatMsCompact(48.6)).toBe("49 ms");
    expect(formatMsCompact(1450)).toBe("1.45 s");

    expect(formatUptimeCompact(45)).toBe("45s");
    expect(formatUptimeCompact(125)).toBe("2m 5s");
    expect(formatUptimeCompact(3720)).toBe("1h 2m");
  });

  it("computes health tone across FPS, IPC RTT, and event loop lag thresholds", () => {
    const baseUi = {
      fps: 60,
      frameTimeP95Ms: 16.7,
      jankFrames: 0,
      longTasks: 0,
      maxStallMs: 0,
      domNodes: 800,
    };
    const baseSnap = {
      config: { enabled: true, intervalMs: 1500 },
      core: {
        pid: 1000,
        uptimeSeconds: 60,
        runtimeEngine: "Bun 1.4",
        rssBytes: 220 * 1024 * 1024,
        heapUsedBytes: 90 * 1024 * 1024,
        heapTotalBytes: 128 * 1024 * 1024,
        externalBytes: 0,
        arrayBuffersBytes: 0,
        cpuPercent: 2.1,
        eventLoopLagMeanMs: 0.9,
        eventLoopLagP95Ms: 1.5,
        eventLoopLagMaxMs: 3.2,
      },
      processTree: {
        shell: { pid: 999, rssBytes: 110 * 1024 * 1024, cpuPercent: 1.0 },
        childrenCount: 1,
        childrenRssBytes: 30 * 1024 * 1024,
        childrenCpuPercent: 0.4,
        totalRssBytes: 360 * 1024 * 1024,
        totalCpuPercent: 3.5,
      },
      system: {
        platform: "darwin",
        arch: "arm64",
        cpuCores: 12,
        loadAvg1m: 1.8,
        totalMemBytes: 32 * 1024 * 1024 * 1024,
        freeMemBytes: 12 * 1024 * 1024 * 1024,
        usedMemPercent: 62.5,
      },
      storage: {
        stateDbBytes: 1024 * 1024,
        stateWalBytes: 64 * 1024,
        totalDbBytes: (1024 + 64) * 1024,
      },
      workload: {
        activeRuntimeId: "pi",
        totalSessions: 4,
        runningSessions: 1,
        waitingApprovals: 0,
        queuedPrompts: 0,
        activeSubagents: 2,
        runningBashJobs: 0,
      },
      sampledAt: Date.now(),
    };

    expect(computePerfHealthTone(baseUi, baseSnap, 1.5, true)).toBe("ok");
    expect(computePerfHealthTone({ ...baseUi, fps: 36 }, baseSnap, 1.5, true)).toBe(
      "waiting",
    );
    expect(computePerfHealthTone({ ...baseUi, fps: 18 }, baseSnap, 1.5, true)).toBe(
      "error",
    );
    expect(computePerfHealthTone(baseUi, baseSnap, 1.5, false)).toBe("error");

    const reportJson = buildPerfDiagnosticReport({
      ui: baseUi,
      ipcRttMs: 1.5,
      ipcP95Ms: 2.1,
      snapshot: baseSnap,
      stream: null,
    });
    const parsed = JSON.parse(reportJson) as {
      ui: { fps: number };
      core: { pid: number };
    };
    expect(parsed.ui.fps).toBe(60);
    expect(parsed.core.pid).toBe(1000);
  });

  it("extracts live streaming throughput and completed turn TTFT", () => {
    const startedAt = 10_000;
    const firstTokenAt = 10_320;
    const livePerf = extractLatestTurnStreamPerf(
      [
        {
          id: "m1",
          role: "assistant",
          text: "x".repeat(360),
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "streaming",
          timestamp: startedAt,
          turnMetrics: {
            startedAt,
            firstTokenAt,
            inputTokens: 1000,
            outputTokens: 0,
            cacheReadTokens: 800,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            steps: 1,
          },
        },
      ],
      12_320,
    );
    expect(livePerf?.isStreaming).toBe(true);
    expect(livePerf?.ttftMs).toBe(320);
    expect(livePerf?.tokensPerSecond).toBe(50);
  });

  it("focuses strictly on Mira's own health (ignoring external OS app RAM) and grades anomalies", () => {
    const ui = {
      fps: 58,
      frameTimeP95Ms: 18,
      jankFrames: 4,
      longTasks: 0,
      maxStallMs: 95,
      domNodes: 1200,
    };
    const snap = {
      config: { enabled: true, intervalMs: 1500 },
      core: {
        pid: 6111,
        uptimeSeconds: 120,
        runtimeEngine: "Bun 1.4",
        rssBytes: 180 * 1024 * 1024,
        heapUsedBytes: 40 * 1024 * 1024,
        heapTotalBytes: 80 * 1024 * 1024,
        externalBytes: 0,
        arrayBuffersBytes: 0,
        cpuPercent: 18,
        eventLoopLagMeanMs: 12,
        eventLoopLagP95Ms: 135,
        eventLoopLagMaxMs: 180,
      },
      processTree: {
        shell: { pid: 47849, rssBytes: 125 * 1024 * 1024, cpuPercent: 3.5 },
        childrenCount: 5,
        childrenRssBytes: 200 * 1024 * 1024,
        childrenCpuPercent: 12,
        totalRssBytes: 505 * 1024 * 1024,
        totalCpuPercent: 33.5,
      },
      system: {
        platform: "darwin",
        arch: "arm64",
        cpuCores: 14,
        loadAvg1m: 14.5,
        totalMemBytes: 64 * 1024 * 1024 * 1024,
        freeMemBytes: 400 * 1024 * 1024,
        usedMemPercent: 99.3,
      },
      storage: {
        stateDbBytes: 640 * 1024,
        stateWalBytes: 32 * 1024,
        totalDbBytes: 672 * 1024,
      },
      workload: {
        activeRuntimeId: "pi",
        totalSessions: 11,
        runningSessions: 1,
        waitingApprovals: 1,
        queuedPrompts: 0,
        activeSubagents: 0,
        runningBashJobs: 0,
      },
      sampledAt: Date.now(),
    };

    const health = evaluatePerfHealth({
      ui,
      snapshot: snap,
      ipcRttMs: 0.6,
      ipcP95Ms: 1.1,
      stream: {
        isStreaming: true,
        ttftMs: 18_200,
        tokensPerSecond: 42,
        outputTokens: 320,
      },
      connected: true,
    });

    // External OS RAM (99.3%) is NOT flagged; Mira's own EventLoop lag (135ms) IS flagged danger
    expect(health.anomalies.some((a) => a.id === "system")).toBe(false);
    expect(health.overallLevel).toBe("danger");
    expect(health.statusTone).toBe("error");
    expect(health.fps.level).toBe("ok");
    expect(health.memory.level).toBe("ok");
    expect(health.ipc.level).toBe("ok");
    expect(health.cpu.level).toBe("danger");
    expect(health.uiRender.level).toBe("warning");
    expect(health.stream.level).toBe("warning");
    expect(health.workload.level).toBe("warning");

    // Danger chips appear before warning chips
    expect(health.anomalies[0]?.level).toBe("danger");
    expect(health.anomalies.map((a) => a.id)).toEqual(
      expect.arrayContaining(["cpu", "stalls", "stream", "workload"]),
    );

    // Completed historical turn with 10.5s thinking TTFT + 95 MB resident SQLite DB does NOT trigger false alerts
    const completedTurnHealth = evaluatePerfHealth({
      ui: { ...ui, jankFrames: 0, maxStallMs: 0 },
      snapshot: {
        ...snap,
        core: { ...snap.core, eventLoopLagP95Ms: 2 },
        storage: {
          stateDbBytes: 92 * 1024 * 1024,
          stateWalBytes: 2.5 * 1024 * 1024,
          totalDbBytes: 94.5 * 1024 * 1024,
        },
        workload: { ...snap.workload, waitingApprovals: 0 },
      },
      ipcRttMs: 2.4,
      ipcP95Ms: 4.1,
      stream: {
        isStreaming: false,
        ttftMs: 10_550,
        tokensPerSecond: 19.9,
        cacheHitPercent: 98,
        outputTokens: 280,
      },
      connected: true,
    });
    expect(completedTurnHealth.sqliteStore.level).toBe("ok");
    expect(completedTurnHealth.stream.level).toBe("ok");
    expect(completedTurnHealth.anomalies).toHaveLength(0);

    // Zero-jitter invariant: PerfDetailPopover keeps strictly 2 top-level children
    // (fixed h-10 header + body) in both healthy and multi-anomaly danger states,
    // never inserting an extra banner row that shifts the popover height/header.
    const healthyHealth = evaluatePerfHealth({
      ui: { ...ui, jankFrames: 0, maxStallMs: 0 },
      snapshot: {
        ...snap,
        core: { ...snap.core, eventLoopLagP95Ms: 2 },
        workload: { ...snap.workload, waitingApprovals: 0 },
      },
      ipcRttMs: 0.6,
      ipcP95Ms: 1.1,
      stream: { isStreaming: false, ttftMs: 400, tokensPerSecond: 50, outputTokens: 200 },
      connected: true,
    });
    expect(healthyHealth.anomalies).toHaveLength(0);

    const commonProps = {
      intervalMs: 1500,
      uiMetrics: ui,
      ipcRttMs: 0.6,
      ipcP95Ms: 1.1,
      snapshot: snap,
      history: [],
      streamPerf: null,
      onChangeInterval: () => {},
      onRefreshNow: () => {},
      onHideHud: () => {},
    };
    const healthyHtml = renderToStaticMarkup(
      createElement(PerfDetailPopover, { ...commonProps, health: healthyHealth }),
    );
    const dangerHtml = renderToStaticMarkup(
      createElement(PerfDetailPopover, { ...commonProps, health }),
    );

    // Count `border-t border-[var(--border)]` structural dividers: must stay identical (3: KPI grid, processes, throughput)
    const countDividers = (s: string) =>
      (s.match(/border-t border-\[var\(--border\)\]/g) ?? []).length;
    expect(countDividers(healthyHtml)).toBe(3);
    expect(countDividers(dangerHtml)).toBe(3);
  });

  it("excludes heavy external tool subprocesses (e.g. 3.69 GB Maven/Java) from Mira app memory & health alerts", () => {
    const ui = {
      fps: 58,
      frameTimeP95Ms: 18,
      jankFrames: 0,
      longTasks: 0,
      maxStallMs: 0,
      domNodes: 1800,
    };
    const coreRss = 225 * 1024 * 1024;
    const shellRss = 117 * 1024 * 1024;
    const childRss = Math.round(3.69 * 1024 * 1024 * 1024);
    const snap = {
      config: { enabled: true, intervalMs: 1500 },
      core: {
        pid: 29413,
        uptimeSeconds: 1499,
        runtimeEngine: "Bun 1.4",
        rssBytes: coreRss,
        heapUsedBytes: 95.8 * 1024 * 1024,
        heapTotalBytes: 180 * 1024 * 1024,
        externalBytes: 0,
        arrayBuffersBytes: 0,
        cpuPercent: 6.2,
        eventLoopLagMeanMs: 0.9,
        eventLoopLagP95Ms: 1.8,
        eventLoopLagMaxMs: 4.0,
      },
      processTree: {
        shell: { pid: 29130, rssBytes: shellRss, cpuPercent: 3.6 },
        childrenCount: 41,
        childrenRssBytes: childRss,
        childrenCpuPercent: 110.6,
        topChildren: [
          { name: "java", count: 2, rssBytes: 722 * 1024 * 1024, cpuPercent: 45.5 },
        ],
        totalRssBytes: coreRss + shellRss,
        totalCpuPercent: 9.8,
      },
      system: {
        platform: "darwin",
        arch: "arm64",
        cpuCores: 12,
        loadAvg1m: 4.2,
        totalMemBytes: 32 * 1024 * 1024 * 1024,
        freeMemBytes: 8 * 1024 * 1024 * 1024,
        usedMemPercent: 75,
      },
      storage: {
        stateDbBytes: 40 * 1024 * 1024,
        stateWalBytes: 3.5 * 1024 * 1024,
        totalDbBytes: 43.5 * 1024 * 1024,
      },
      workload: {
        activeRuntimeId: "pi",
        totalSessions: 24,
        runningSessions: 2,
        waitingApprovals: 0,
        queuedPrompts: 0,
        activeSubagents: 5,
        runningBashJobs: 2,
      },
      sampledAt: Date.now(),
    };

    const health = evaluatePerfHealth({
      ui,
      snapshot: snap,
      ipcRttMs: 16,
      ipcP95Ms: 24,
      stream: {
        isStreaming: true,
        ttftMs: 916,
        tokensPerSecond: 21.3,
        cacheHitPercent: 97,
        outputTokens: 400,
      },
      connected: true,
    });

    expect(health.memory.level).toBe("ok");
    expect(health.cpu.level).toBe("ok");
    expect(health.childProcesses.level).toBe("ok");
    expect(health.overallLevel).toBe("ok");
    expect(health.anomalies).toHaveLength(0);

    const html = renderToStaticMarkup(
      createElement(PerfDetailPopover, {
        health,
        intervalMs: 1500,
        uiMetrics: ui,
        ipcRttMs: 16,
        ipcP95Ms: 24,
        snapshot: snap,
        history: [],
        streamPerf: null,
        onChangeInterval: () => {},
        onRefreshNow: () => {},
        onHideHud: () => {},
      }),
    );
    expect(html).toContain("342 MB");
    expect(html).toContain("9.8%");
    expect(html).toContain("3.69 GB");
    expect(html).not.toContain("4.02 GB");
    expect(html).not.toContain("max-w-[160px]");
  });

  it("subtracts serverDurationMs from perf.snapshot elapsed time so ps sampling never inflates ipcRttMs", async () => {
    let now = 1_000;
    let simulatedElapsedMs = 45;
    let simulatedServerMs = 42;

    usePerfStore.getState().clearHistory();
    setPerfClock(() => now);
    setPerfCoreClientGetter(() => ({
      query: async () => {
        now += simulatedElapsedMs;
        return {
          config: { enabled: true, intervalMs: 1500 },
          core: {
            pid: 1,
            uptimeSeconds: 10,
            runtimeEngine: "Bun 1.4",
            rssBytes: 200 * 1024 * 1024,
            heapUsedBytes: 80 * 1024 * 1024,
            heapTotalBytes: 120 * 1024 * 1024,
            externalBytes: 0,
            arrayBuffersBytes: 0,
            cpuPercent: 1.2,
            eventLoopLagMeanMs: 0.5,
            eventLoopLagP95Ms: 1.0,
            eventLoopLagMaxMs: 2.0,
          },
          processTree: {
            shell: null,
            childrenCount: 0,
            childrenRssBytes: 0,
            childrenCpuPercent: 0,
            totalRssBytes: 200 * 1024 * 1024,
            totalCpuPercent: 1.2,
          },
          system: {
            platform: "darwin",
            arch: "arm64",
            cpuCores: 8,
            loadAvg1m: 1,
            totalMemBytes: 16 * 1024 * 1024 * 1024,
            freeMemBytes: 8 * 1024 * 1024 * 1024,
            usedMemPercent: 50,
          },
          storage: {
            stateDbBytes: 1024,
            stateWalBytes: 0,
            totalDbBytes: 1024,
          },
          workload: {
            activeRuntimeId: "pi",
            totalSessions: 1,
            runningSessions: 0,
            waitingApprovals: 0,
            queuedPrompts: 0,
            activeSubagents: 0,
            runningBashJobs: 0,
          },
          sampledAt: 1_700_000_000_000,
          serverDurationMs: simulatedServerMs,
        } as never;
      },
      dispatch: async () => ({ enabled: false, intervalMs: 1500 }) as never,
      subscribe: () => () => {},
      close: () => {},
    }));

    try {
      await usePerfStore.getState().sampleSnapshot();
      expect(usePerfStore.getState().ipcRttMs).toBe(3);

      simulatedElapsedMs = 40;
      simulatedServerMs = 42;
      await usePerfStore.getState().sampleSnapshot();
      expect(usePerfStore.getState().ipcRttMs).toBe(0.1);
    } finally {
      setPerfClock(null);
      usePerfStore.getState().clearHistory();
    }
  });

  it("flags high background subagent concurrency (runningSessions=0, activeSubagents=9) with non-zero detail", () => {
    const highSubagents: import("@mira/ui-api").PerfSnapshot = {
      config: { enabled: true, intervalMs: 1500 },
      core: {
        pid: 1000,
        uptimeSeconds: 60,
        runtimeEngine: "Bun 1.4",
        rssBytes: 220 * 1024 * 1024,
        heapUsedBytes: 90 * 1024 * 1024,
        heapTotalBytes: 128 * 1024 * 1024,
        externalBytes: 0,
        arrayBuffersBytes: 0,
        cpuPercent: 2.1,
        eventLoopLagMeanMs: 0.9,
        eventLoopLagP95Ms: 1.5,
        eventLoopLagMaxMs: 3.2,
      },
      processTree: {
        shell: { pid: 999, rssBytes: 110 * 1024 * 1024, cpuPercent: 1.0 },
        childrenCount: 22,
        childrenRssBytes: 800 * 1024 * 1024,
        childrenCpuPercent: 355,
        totalRssBytes: 330 * 1024 * 1024,
        totalCpuPercent: 3.1,
      },
      system: {
        platform: "darwin",
        arch: "arm64",
        cpuCores: 14,
        loadAvg1m: 36.37,
        totalMemBytes: 64 * 1024 * 1024 * 1024,
        freeMemBytes: 4 * 1024 * 1024 * 1024,
        usedMemPercent: 94.3,
      },
      storage: {
        stateDbBytes: 40 * 1024 * 1024,
        stateWalBytes: 4 * 1024 * 1024,
        totalDbBytes: 44 * 1024 * 1024,
      },
      workload: {
        activeRuntimeId: "pi",
        totalSessions: 20,
        runningSessions: 0,
        waitingApprovals: 0,
        queuedPrompts: 0,
        activeSubagents: 9,
        runningBashJobs: 1,
        liveRuntimeSessions: 7,
      },
      sampledAt: Date.now(),
    };
    const health = evaluatePerfHealth({
      ui: {
        fps: 60,
        frameTimeP95Ms: 17,
        jankFrames: 0,
        longTasks: 0,
        maxStallMs: 0,
        domNodes: 2349,
      },
      snapshot: highSubagents,
      ipcRttMs: 0.4,
      ipcP95Ms: 6.1,
      stream: null,
      connected: true,
    });
    expect(health.workload.level).toBe("warning");
    const chip = health.anomalies.find((a) => a.id === "workload");
    expect(chip).toBeDefined();
    expect(chip?.detail).toBe("9");
  });

  it("calibrates FPS, frameTimeP95, and jank thresholds to low-refresh displays (e.g. 30Hz 5K) without masking real drops", () => {
    expect(resolveEffectiveTargetFps(30, 30)).toBe(30);
    expect(resolveEffectiveTargetFps(60, 60)).toBe(60);
    expect(resolveEffectiveTargetFps(120, 60)).toBe(60);
    expect(resolveEffectiveTargetFps(120, 118)).toBe(120);

    expect(computeJankThresholdMs(60)).toBe(50);
    expect(computeJankThresholdMs(30)).toBe(83);

    // Steady 30Hz VSync deltas (~33.3ms) with 0 long tasks are inferred as 30Hz
    const steady30HzDeltas = Array.from({ length: 30 }, (_, i) => 33 + (i % 3) * 0.4);
    expect(inferVSyncTargetFpsFromDeltas(steady30HzDeltas, 0)).toBe(30);
    // Genuine 60Hz jank (mixed 16.7ms + stalls or longTasks > 0) must NOT be misclassified as 30Hz
    const janky60HzDeltas = [
      ...Array.from({ length: 15 }, () => 16.7),
      ...Array.from({ length: 15 }, () => 45),
    ];
    expect(inferVSyncTargetFpsFromDeltas(janky60HzDeltas, 0)).toBeUndefined();
    expect(inferVSyncTargetFpsFromDeltas(steady30HzDeltas, 1)).toBeUndefined();

    // Full-speed 30 FPS / 35 ms P95 on a 30Hz display is completely healthy
    const healthy30Hz = evaluatePerfHealth({
      ui: {
        fps: 30,
        refreshRateHz: 30,
        frameTimeP95Ms: 35,
        jankFrames: 0,
        longTasks: 0,
        maxStallMs: 0,
        domNodes: 1309,
      },
      snapshot: null,
      ipcRttMs: 1.3,
      ipcP95Ms: 5.4,
      stream: null,
      connected: true,
    });
    expect(healthy30Hz.fps.level).toBe("ok");
    expect(healthy30Hz.overallLevel).toBe("ok");
    expect(healthy30Hz.anomalies).toEqual([]);

    // Genuine drop to 18 FPS on a 30Hz display still triggers warning; 12 FPS triggers danger
    const warn30Hz = evaluatePerfHealth({
      ui: {
        fps: 18,
        refreshRateHz: 30,
        frameTimeP95Ms: 60,
        jankFrames: 0,
        longTasks: 0,
        maxStallMs: 0,
        domNodes: 1309,
      },
      snapshot: null,
      ipcRttMs: 1.3,
      ipcP95Ms: 5.4,
      stream: null,
      connected: true,
    });
    expect(warn30Hz.fps.level).toBe("warning");

    const danger30Hz = evaluatePerfHealth({
      ui: {
        fps: 12,
        refreshRateHz: 30,
        frameTimeP95Ms: 95,
        jankFrames: 0,
        longTasks: 0,
        maxStallMs: 0,
        domNodes: 1309,
      },
      snapshot: null,
      ipcRttMs: 1.3,
      ipcP95Ms: 5.4,
      stream: null,
      connected: true,
    });
    expect(danger30Hz.fps.level).toBe("danger");

    // Popover shows `30Hz · P95` hint and diagnostic report includes `refreshRateHz`
    const markup = renderToStaticMarkup(
      createElement(PerfDetailPopover, {
        health: healthy30Hz,
        intervalMs: 1500,
        uiMetrics: {
          fps: 30,
          refreshRateHz: 30,
          frameTimeP95Ms: 35,
          jankFrames: 0,
          longTasks: 0,
          maxStallMs: 0,
          domNodes: 1309,
        },
        ipcRttMs: 1.3,
        ipcP95Ms: 5.4,
        snapshot: null,
        history: [],
        streamPerf: null,
        onChangeInterval: () => {},
        onRefreshNow: () => {},
        onHideHud: () => {},
      }),
    );
    expect(markup).toContain("30Hz · P95 35 ms");

    const report = JSON.parse(
      buildPerfDiagnosticReport({
        ui: {
          fps: 30,
          refreshRateHz: 30,
          frameTimeP95Ms: 35,
          jankFrames: 0,
          longTasks: 0,
          maxStallMs: 0,
          domNodes: 1309,
        },
        ipcRttMs: 1.3,
        ipcP95Ms: 5.4,
        snapshot: null,
        stream: null,
      }),
    );
    expect(report.ui.refreshRateHz).toBe(30);
  });

  it("excludes completed and in-flight tool execution intervals from live streaming TPS and suppresses low-TPS warning while waiting on tools", () => {
    const t0 = 1_000_000;
    const now = t0 + 197_745;
    const perf = extractLatestTurnStreamPerf(
      [
        {
          id: "m-stream-tools",
          role: "assistant",
          text: "Done checking.",
          thinking: "",
          toolCalls: [
            {
              id: "tc1",
              name: "bash",
              input: {},
              status: "done",
              startedAt: t0 + 15_000,
              endedAt: t0 + 115_000, // 100s tool run
            },
            {
              id: "tc2",
              name: "bash",
              input: {},
              status: "running",
              startedAt: t0 + 125_000, // 72.745s still running
            },
          ],
          changedFiles: [],
          status: "streaming",
          turnMetrics: {
            startedAt: t0,
            firstTokenAt: t0 + 7_050,
            inputTokens: 1000,
            outputTokens: 671,
            cacheReadTokens: 2000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            steps: 3,
          },
          timestamp: t0,
        },
      ],
      now,
    );

    expect(perf).not.toBeNull();
    expect(perf!.isStreaming).toBe(true);
    expect(perf!.isWaitingOnTools).toBe(true);
    // Net decode time ≈ (197.745 - 7.05) - 100 - 72.745 = 17.95s -> ~37.4 tok/s instead of 3.5 tok/s
    expect(perf!.tokensPerSecond).toBeGreaterThan(30);
    expect(perf!.tokensPerSecond).toBeLessThan(45);

    // Even if TPS were low while a tool is actively running, HUD must not flag model stream warning
    const healthWhileWaiting = evaluatePerfHealth({
      ui: {
        fps: 60,
        frameTimeP95Ms: 16.7,
        jankFrames: 0,
        longTasks: 0,
        maxStallMs: 0,
        domNodes: 1200,
      },
      snapshot: null,
      ipcRttMs: 1.2,
      ipcP95Ms: 2.4,
      stream: {
        isStreaming: true,
        isWaitingOnTools: true,
        ttftMs: 2000,
        tokensPerSecond: 2.1,
        outputTokens: 100,
      },
      connected: true,
    });
    expect(healthWhileWaiting.stream.level).toBe("ok");
  });
});
