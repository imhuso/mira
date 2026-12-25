import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { usePerfStore } from "../store/perf-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import {
  extractLatestTurnStreamPerf,
  formatBytesCompact,
  formatMsCompact,
} from "./perf/perf-format.ts";
import {
  computeJankThresholdMs,
  evaluatePerfHealth,
  inferVSyncTargetFpsFromDeltas,
  resolveEffectiveTargetFps,
} from "./perf/perf-health.ts";
import { metricValueClass } from "./perf/PerfMetricPrimitives.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { StatusDot } from "./ui/status-dot.tsx";

const PerfDetailPopover = lazy(() =>
  import("./perf/PerfDetailPopover.tsx").then((m) => ({
    default: m.PerfDetailPopover,
  })),
);

const STALL_WINDOW_MS = 30_000;
const POS_STORAGE_KEY = "mira.desktop.perf.pos.v1";
const DEFAULT_RIGHT = 12;
const DEFAULT_BOTTOM = 8;

interface HudOffset {
  readonly right: number;
  readonly bottom: number;
}

interface TimestampedStall {
  readonly at: number;
  readonly durationMs: number;
}

function loadSavedOffset(): HudOffset {
  if (typeof window === "undefined" || !window.localStorage) {
    return { right: DEFAULT_RIGHT, bottom: DEFAULT_BOTTOM };
  }
  try {
    const raw = window.localStorage.getItem(POS_STORAGE_KEY);
    if (!raw) return { right: DEFAULT_RIGHT, bottom: DEFAULT_BOTTOM };
    const parsed = JSON.parse(raw) as Partial<HudOffset>;
    if (
      typeof parsed.right === "number" &&
      Number.isFinite(parsed.right) &&
      typeof parsed.bottom === "number" &&
      Number.isFinite(parsed.bottom)
    ) {
      return {
        right: Math.max(6, Math.round(parsed.right)),
        bottom: Math.max(6, Math.round(parsed.bottom)),
      };
    }
  } catch {
    // ignore
  }
  return { right: DEFAULT_RIGHT, bottom: DEFAULT_BOTTOM };
}

function saveOffset(offset: HudOffset): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    if (offset.right === DEFAULT_RIGHT && offset.bottom === DEFAULT_BOTTOM) {
      window.localStorage.removeItem(POS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(offset));
    }
  } catch {
    // ignore
  }
}

/**
 * Pure `fixed` floating Performance HUD.
 *
 * Occupies zero document-flow space (never shifts Composer or StatusLine),
 * supports drag-to-reposition, and attaches zero observers/timers when disabled.
 */
export const PerfHud = memo(function PerfHud() {
  const enabled = usePerfStore((s) => s.config.enabled);
  if (!enabled) {
    return null;
  }
  return <PerfHudActive />;
});

function PerfHudActive() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const lastDomNodesRef = useRef(0);
  const [offset, setOffset] = useState<HudOffset>(() => loadSavedOffset());
  const pillRef = useRef<HTMLButtonElement>(null);
  const dragMovedRef = useRef(false);

  const intervalMs = usePerfStore((s) => s.config.intervalMs);
  const snapshot = usePerfStore((s) => s.snapshot);
  const uiMetrics = usePerfStore((s) => s.uiMetrics);
  const ipcRttMs = usePerfStore((s) => s.ipcRttMs);
  const ipcP95Ms = usePerfStore((s) => s.ipcP95Ms);
  const history = usePerfStore((s) => s.history);
  const sampleSnapshot = usePerfStore((s) => s.sampleSnapshot);
  const recordUiMetrics = usePerfStore((s) => s.recordUiMetrics);
  const updateConfig = usePerfStore((s) => s.updateConfig);

  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  // Avoid subscribing PerfHud to 30fps `messagesBySession` delta mutations; react only to
  // turn count or streaming state transitions and sample full turn metrics on HUD cadence.
  const activeStreamKey = useSessionStore((s) => {
    if (!s.activeSessionId) return "none";
    const list = s.messagesBySession[s.activeSessionId];
    if (!list || list.length === 0) return "0";
    const last = list[list.length - 1];
    return `${list.length}:${last?.id ?? ""}:${last?.status ?? ""}`;
  });

  const frameDeltasRef = useRef<number[]>([]);
  const jankEventsRef = useRef<TimestampedStall[]>([]);
  const longTaskEventsRef = useRef<TimestampedStall[]>([]);
  const nativeRefreshRateRef = useRef<number | undefined>(undefined);
  const effectiveTargetFpsRef = useRef<number>(60);

  // Query native monitor refresh rate from Tauri shell (re-checked on window move/resize/focus)
  useEffect(() => {
    let cancelled = false;
    let lastQueryAt = 0;

    const queryRefreshRate = () => {
      const now = Date.now();
      if (now - lastQueryAt < 1000) return;
      lastQueryAt = now;
      if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
        return;
      }
      void import("@tauri-apps/api/core")
        .then(({ invoke }) =>
          invoke<number | null>("get_display_refresh_rate_hz"),
        )
        .then((hz) => {
          if (cancelled) return;
          if (
            typeof hz === "number" &&
            Number.isFinite(hz) &&
            hz >= 24 &&
            hz <= 240
          ) {
            nativeRefreshRateRef.current = Math.round(hz);
            effectiveTargetFpsRef.current = resolveEffectiveTargetFps(hz);
          }
        })
        .catch(() => {
          // Ignore outside desktop shell or older shell binary
        });
    };

    queryRefreshRate();
    window.addEventListener("resize", queryRefreshRate);
    window.addEventListener("focus", queryRefreshRate);
    return () => {
      cancelled = true;
      window.removeEventListener("resize", queryRefreshRate);
      window.removeEventListener("focus", queryRefreshRate);
    };
  }, []);

  // Clamp saved offset when viewport shrinks
  useEffect(() => {
    const clampToViewport = () => {
      const pillW = pillRef.current?.offsetWidth ?? 200;
      const pillH = pillRef.current?.offsetHeight ?? 24;
      const maxRight = Math.max(6, window.innerWidth - pillW - 6);
      const maxBottom = Math.max(6, window.innerHeight - pillH - 6);
      setOffset((cur) => {
        const nextRight = Math.min(maxRight, Math.max(6, cur.right));
        const nextBottom = Math.min(maxBottom, Math.max(6, cur.bottom));
        return nextRight === cur.right && nextBottom === cur.bottom
          ? cur
          : { right: nextRight, bottom: nextBottom };
      });
    };
    clampToViewport();
    window.addEventListener("resize", clampToViewport);
    return () => window.removeEventListener("resize", clampToViewport);
  }, []);

  // 1. WebView rAF FPS + frame stall + LongTask observer:
  //    - Runs continuously while the detail popover is open, a stream is active,
  //      or user interaction happened recently (<2s).
  //    - When completely idle with the popover collapsed, pauses 60Hz rAF and
  //      runs a short 450ms burst every `intervalMs` so WKWebView can sleep.
  //    - Skips the first 2 frames after focus/visibility resume so OS App Nap
  //      throttling is never misreported as UI jank, and deduplicates rAF jank
  //      against overlapping LongTask entries within ±80ms.
  useEffect(() => {
    let rafId: number | null = null;
    let burstTimer: ReturnType<typeof window.setInterval> | null = null;
    let lastFrameTs = performance.now();
    let windowStartTs = lastFrameTs;
    let framesInWindow = 0;
    let skipFrames = 0;
    let lastActivityTs = lastFrameTs;
    let burstEndTs = lastFrameTs + 1200;
    let windowFocused =
      typeof document.hasFocus === "function" ? document.hasFocus() : true;

    const pruneStalls = (list: TimestampedStall[], cutoff: number) => {
      while (list.length > 0 && list[0]!.at < cutoff) {
        list.shift();
      }
    };

    const countDeduplicatedJank = (
      janks: readonly TimestampedStall[],
      longTasks: readonly TimestampedStall[],
    ): number => {
      if (janks.length === 0) return 0;
      if (longTasks.length === 0) return janks.length;
      let count = 0;
      for (const j of janks) {
        let overlaps = false;
        for (const lt of longTasks) {
          if (Math.abs(j.at - lt.at) <= 80) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) count += 1;
      }
      return count;
    };

    const commitMetrics = (now: number, fps: number) => {
      const cutoff = now - STALL_WINDOW_MS;
      pruneStalls(jankEventsRef.current, cutoff);
      pruneStalls(longTaskEventsRef.current, cutoff);

      const sortedDeltas = [...frameDeltasRef.current].sort((a, b) => a - b);
      const inferredHz =
        nativeRefreshRateRef.current ??
        inferVSyncTargetFpsFromDeltas(
          sortedDeltas,
          longTaskEventsRef.current.length,
        );
      effectiveTargetFpsRef.current = resolveEffectiveTargetFps(
        inferredHz,
        fps,
      );
      const p95Idx =
        sortedDeltas.length > 0
          ? Math.min(
              sortedDeltas.length - 1,
              Math.max(0, Math.ceil(sortedDeltas.length * 0.95) - 1),
            )
          : 0;
      const p95Frame =
        sortedDeltas.length > 0
          ? Math.round((sortedDeltas[p95Idx] ?? 16.7) * 10) / 10
          : 16.7;

      let maxStall = 0;
      for (const s of jankEventsRef.current) {
        if (s.durationMs > maxStall) maxStall = s.durationMs;
      }
      for (const s of longTaskEventsRef.current) {
        if (s.durationMs > maxStall) maxStall = s.durationMs;
      }

      const perfWithMem = performance as Performance & {
        readonly memory?: { readonly usedJSHeapSize?: number };
      };
      const jsHeapUsedBytes = perfWithMem.memory?.usedJSHeapSize;
      const dedupedJankFrames = countDeduplicatedJank(
        jankEventsRef.current,
        longTaskEventsRef.current,
      );

      // Defer DOM node traversal off the rAF callback so the HUD never
      // introduces a frame stall during measurement, and only walk the DOM
      // when the detail popover is actually open.
      window.setTimeout(() => {
        const domNodes = openRef.current
          ? document.getElementsByTagName("*").length
          : lastDomNodesRef.current;
        lastDomNodesRef.current = domNodes;
        recordUiMetrics({
          fps,
          ...(inferredHz !== undefined ? { refreshRateHz: inferredHz } : {}),
          frameTimeP95Ms: p95Frame,
          jankFrames: dedupedJankFrames,
          longTasks: longTaskEventsRef.current.length,
          maxStallMs: Math.round(maxStall),
          domNodes,
          ...(typeof jsHeapUsedBytes === "number" ? { jsHeapUsedBytes } : {}),
        });
      }, 0);
    };

    const isStreamingNow = () => Boolean(activeStreamKey);

    const shouldKeepContinuousRaf = (now: number) =>
      openRef.current || isStreamingNow() || now - lastActivityTs < 2000;

    const tick = (now: number) => {
      if (document.visibilityState === "hidden" || !windowFocused) {
        rafId = null;
        return;
      }
      const delta = now - lastFrameTs;
      lastFrameTs = now;

      if (skipFrames > 0) {
        skipFrames -= 1;
        windowStartTs = now;
        framesInWindow = 0;
      } else if (delta > 0 && delta < 5000) {
        framesInWindow += 1;
        const deltas = frameDeltasRef.current;
        if (deltas.length >= 120) deltas.shift();
        deltas.push(delta);
        const jankThresholdMs = computeJankThresholdMs(
          effectiveTargetFpsRef.current,
        );
        if (delta > jankThresholdMs) {
          jankEventsRef.current.push({ at: now, durationMs: delta });
        }
      }

      const continuous = shouldKeepContinuousRaf(now);
      const windowTargetMs = continuous ? 1000 : 400;
      if (now - windowStartTs >= windowTargetMs && framesInWindow > 0) {
        const elapsedSec = (now - windowStartTs) / 1000;
        const fps = Math.min(
          240,
          Math.max(0, Math.round(framesInWindow / elapsedSec)),
        );
        windowStartTs = now;
        framesInWindow = 0;
        commitMetrics(now, fps);
        if (!continuous && now >= burstEndTs) {
          rafId = null;
          return;
        }
      }

      if (!continuous && now >= burstEndTs) {
        rafId = null;
        return;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = (skipInitialFrames = 0) => {
      if (document.visibilityState === "hidden" || !windowFocused) return;
      if (rafId === null) {
        lastFrameTs = performance.now();
        windowStartTs = lastFrameTs;
        framesInWindow = 0;
        skipFrames = Math.max(skipFrames, skipInitialFrames);
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const markActive = () => {
      lastActivityTs = performance.now();
      startLoop();
    };

    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        stopLoop();
      } else {
        lastActivityTs = performance.now();
        burstEndTs = lastActivityTs + 600;
        startLoop(2);
      }
    };

    const handleBlur = () => {
      windowFocused = false;
      stopLoop();
    };

    const handleFocus = () => {
      windowFocused = true;
      lastActivityTs = performance.now();
      burstEndTs = lastActivityTs + 600;
      startLoop(2);
    };

    let observer: PerformanceObserver | null = null;
    if (
      typeof PerformanceObserver !== "undefined" &&
      Array.isArray(PerformanceObserver.supportedEntryTypes) &&
      PerformanceObserver.supportedEntryTypes.includes("longtask")
    ) {
      try {
        observer = new PerformanceObserver((list) => {
          const now = performance.now();
          for (const entry of list.getEntries()) {
            if (entry.duration >= 50) {
              longTaskEventsRef.current.push({
                at: now,
                durationMs: entry.duration,
              });
            }
          }
        });
        observer.observe({ entryTypes: ["longtask"] });
      } catch {
        observer = null;
      }
    }

    startLoop();
    // Periodic low-duty burst while idle so the pill stays fresh without burning 60Hz rAF.
    burstTimer = window.setInterval(() => {
      if (document.visibilityState === "hidden" || !windowFocused) return;
      if (rafId !== null) return;
      const now = performance.now();
      burstEndTs = now + 450;
      startLoop(1);
    }, Math.max(1500, intervalMs));

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("pointerdown", markActive, { passive: true });
    window.addEventListener("keydown", markActive, { passive: true });
    window.addEventListener("wheel", markActive, { passive: true });
    return () => {
      stopLoop();
      if (burstTimer !== null) {
        window.clearInterval(burstTimer);
      }
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("pointerdown", markActive);
      window.removeEventListener("keydown", markActive);
      window.removeEventListener("wheel", markActive);
      observer?.disconnect();
    };
  }, [recordUiMetrics, intervalMs, open, activeStreamKey]);

  // 2. Periodic Core & process-tree snapshot sampling
  useEffect(() => {
    if (connectionState !== "connected") return;
    void sampleSnapshot();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void sampleSnapshot();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [connectionState, intervalMs, sampleSnapshot]);

  const connected = connectionState === "connected";
  const streamPerf = useMemo(() => {
    const activeMessages = activeSessionId
      ? useSessionStore.getState().messagesBySession[activeSessionId]
      : undefined;
    return extractLatestTurnStreamPerf(
      activeMessages,
      snapshot?.sampledAt ?? Date.now(),
    );
  }, [activeSessionId, activeStreamKey, snapshot?.sampledAt]);

  const health = useMemo(
    () =>
      evaluatePerfHealth({
        ui: uiMetrics,
        snapshot,
        ipcRttMs,
        ipcP95Ms,
        stream: streamPerf,
        connected,
      }),
    [uiMetrics, snapshot, ipcRttMs, ipcP95Ms, streamPerf, connected],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      dragMovedRef.current = false;
      const startX = e.clientX;
      const startY = e.clientY;
      const startRight = offset.right;
      const startBottom = offset.bottom;
      const pillW = pillRef.current?.offsetWidth ?? 200;
      const pillH = pillRef.current?.offsetHeight ?? 24;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!dragMovedRef.current && Math.hypot(dx, dy) < 5) {
          return;
        }
        dragMovedRef.current = true;
        const maxRight = Math.max(6, window.innerWidth - pillW - 6);
        const maxBottom = Math.max(6, window.innerHeight - pillH - 6);
        const next: HudOffset = {
          right: Math.min(maxRight, Math.max(6, Math.round(startRight - dx))),
          bottom: Math.min(maxBottom, Math.max(6, Math.round(startBottom - dy))),
        };
        setOffset(next);
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (dragMovedRef.current) {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          const maxRight = Math.max(6, window.innerWidth - pillW - 6);
          const maxBottom = Math.max(6, window.innerHeight - pillH - 6);
          const finalOffset: HudOffset = {
            right: Math.min(maxRight, Math.max(6, Math.round(startRight - dx))),
            bottom: Math.min(maxBottom, Math.max(6, Math.round(startBottom - dy))),
          };
          setOffset(finalOffset);
          saveOffset(finalOffset);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [offset.bottom, offset.right],
  );

  const handleClick = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    if (dragMovedRef.current) {
      e.preventDefault();
      e.stopPropagation();
      dragMovedRef.current = false;
    }
  }, []);

  const handleDoubleClick = useCallback(() => {
    const reset = { right: DEFAULT_RIGHT, bottom: DEFAULT_BOTTOM };
    setOffset(reset);
    saveOffset(reset);
  }, []);

  const handleChangeInterval = useCallback(
    (ms: number) => {
      void updateConfig({ intervalMs: ms });
    },
    [updateConfig],
  );

  const handleRefreshNow = useCallback(() => {
    void sampleSnapshot();
  }, [sampleSnapshot]);

  const handleHideHud = useCallback(() => {
    setOpen(false);
    void updateConfig({ enabled: false });
  }, [updateConfig]);

  const appRssBytes = snapshot
    ? (snapshot.processTree.shell?.rssBytes ?? 0) + snapshot.core.rssBytes
    : 0;
  const appCpuPercent = snapshot
    ? (snapshot.processTree.shell?.cpuPercent ?? 0) + snapshot.core.cpuPercent
    : 0;
  const totalRssText = snapshot ? formatBytesCompact(appRssBytes) : "—";
  const totalCpuText = snapshot ? `${appCpuPercent.toFixed(1)}%` : "—";
  const ipcText = ipcRttMs > 0 ? formatMsCompact(ipcRttMs) : "—";

  return (
    <div
      style={{ right: `${offset.right}px`, bottom: `${offset.bottom}px` }}
      className="pointer-events-none fixed z-[74] flex max-w-[calc(100vw-16px)] items-center justify-end"
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            ref={pillRef}
            type="button"
            aria-label={t("perf.pillAriaLabel")}
            onPointerDown={handlePointerDown}
            onClick={handleClick}
            onDoubleClick={handleDoubleClick}
            className={cn(
              "ui-fade-up ui-menu-surface pointer-events-auto inline-flex h-[24px] max-w-full cursor-grab items-center gap-1.5 overflow-hidden rounded-full border px-2.5 font-mono text-[11px] text-[var(--fg-muted)] tabular-nums select-none transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--surface-raised)] hover:text-[var(--fg)] focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] focus-visible:outline-none active:cursor-grabbing",
              health.overallLevel === "danger"
                ? "border-[color-mix(in_srgb,var(--danger)_42%,var(--border-strong))]"
                : health.overallLevel === "warning"
                  ? "border-[color-mix(in_srgb,var(--warning)_40%,var(--border-strong))]"
                  : "border-[var(--border-strong)]",
              open && "bg-[var(--surface-raised)] text-[var(--fg)]",
            )}
          >
            <StatusDot tone={health.statusTone} size="sm" variant="dot" />

            <span
              className={cn(
                "min-w-[42px] shrink-0 text-right font-medium",
                metricValueClass(health.fps.level, "text-[var(--fg)]"),
              )}
            >
              {uiMetrics.fps} FPS
            </span>

            <span
              aria-hidden="true"
              className="shrink-0 text-[var(--fg-subtle)] max-[440px]:hidden"
            >
              ·
            </span>
            <span
              className={cn(
                "min-w-[38px] shrink-0 text-right max-[440px]:hidden",
                metricValueClass(health.cpu.level, "text-[var(--fg-muted)]"),
              )}
            >
              {totalCpuText}
            </span>

            <span aria-hidden="true" className="shrink-0 text-[var(--fg-subtle)]">
              ·
            </span>
            <span
              className={cn(
                "min-w-[48px] shrink-0 text-right",
                metricValueClass(health.memory.level, "text-[var(--fg)]"),
              )}
            >
              {totalRssText}
            </span>

            <span
              aria-hidden="true"
              className="shrink-0 text-[var(--fg-subtle)] max-[560px]:hidden"
            >
              ·
            </span>
            <span
              className={cn(
                "min-w-[40px] shrink-0 text-right max-[560px]:hidden",
                metricValueClass(health.ipc.level, "text-[var(--fg-muted)]"),
              )}
            >
              {ipcText}
            </span>

            {streamPerf?.isStreaming &&
              streamPerf.tokensPerSecond !== undefined && (
                <>
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-[var(--fg-subtle)] max-[500px]:hidden"
                  >
                    ·
                  </span>
                  <span
                    className={cn(
                      "min-w-[54px] shrink-0 text-right max-[500px]:hidden",
                      health.stream.level !== "ok"
                        ? metricValueClass(health.stream.level)
                        : "text-[var(--info)]",
                    )}
                  >
                    {streamPerf.tokensPerSecond.toFixed(0)} tok/s
                  </span>
                </>
              )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          sideOffset={8}
          avoidCollisions
          collisionPadding={12}
          sticky="always"
          className="max-w-[calc(100vw-24px)] w-auto p-0"
        >
          <Suspense fallback={<div className="h-48 w-80" />}>
            <PerfDetailPopover
              health={health}
              intervalMs={intervalMs}
              uiMetrics={uiMetrics}
              ipcRttMs={ipcRttMs}
              ipcP95Ms={ipcP95Ms}
              snapshot={snapshot}
              history={history}
              streamPerf={streamPerf}
              onChangeInterval={handleChangeInterval}
              onRefreshNow={handleRefreshNow}
              onHideHud={handleHideHud}
            />
          </Suspense>
        </PopoverContent>
      </Popover>
    </div>
  );
}
