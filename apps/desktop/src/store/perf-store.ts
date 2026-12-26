import type {
  PerfHudConfig,
  PerfHudConfigPatch,
  PerfSnapshot,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";

const STORAGE_KEY = "mira.desktop.perf.v1";
export const MAX_PERF_HISTORY = 30;
export const PERF_TOGGLE_SHORTCUT = "Mod+Shift+M";

export interface UiFrameMetrics {
  readonly fps: number;
  readonly refreshRateHz?: number;
  readonly frameTimeP95Ms: number;
  readonly jankFrames: number;
  readonly longTasks: number;
  readonly maxStallMs: number;
  readonly domNodes: number;
  readonly jsHeapUsedBytes?: number;
}

export interface PerfHistoryPoint {
  readonly at: number;
  readonly fps: number;
  readonly totalRssMb: number;
  readonly totalCpuPercent: number;
  readonly ipcRttMs: number;
  readonly loopLagP95Ms: number;
}

const DEFAULT_CONFIG: PerfHudConfig = {
  enabled: false,
  intervalMs: 1500,
};

const DEFAULT_UI_METRICS: UiFrameMetrics = {
  fps: 60,
  frameTimeP95Ms: 16.7,
  jankFrames: 0,
  longTasks: 0,
  maxStallMs: 0,
  domNodes: 0,
};

let coreClientGetter: (() => UiClient) | null = null;
const defaultPerfClock = () => performance.now();
let perfClock: () => number = defaultPerfClock;

export function setPerfCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

export function setPerfClock(clock: (() => number) | null): void {
  perfClock = clock ?? defaultPerfClock;
}

function loadCachedPerfConfig(): PerfHudConfig {
  if (typeof window === "undefined" || !window.localStorage) {
    return DEFAULT_CONFIG;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<PerfHudConfig>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
      intervalMs:
        typeof parsed.intervalMs === "number" &&
        Number.isInteger(parsed.intervalMs) &&
        parsed.intervalMs >= 500 &&
        parsed.intervalMs <= 10000
          ? parsed.intervalMs
          : 1500,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function saveCachedPerfConfig(config: PerfHudConfig): void {
  if (typeof window === "undefined" || !window.localStorage) {
    return;
  }
  try {
    if (!config.enabled && config.intervalMs === 1500) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

function computePercentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round((sorted[idx] ?? 0) * 10) / 10;
}

export interface PerfStoreState {
  readonly config: PerfHudConfig;
  readonly loaded: boolean;
  readonly snapshot: PerfSnapshot | null;
  readonly uiMetrics: UiFrameMetrics;
  readonly ipcRttMs: number;
  readonly ipcP95Ms: number;
  readonly ipcSamples: readonly number[];
  readonly history: readonly PerfHistoryPoint[];
  fetchConfig: () => Promise<void>;
  updateConfig: (patch: PerfHudConfigPatch) => Promise<void>;
  togglePerf: () => Promise<boolean>;
  applyRemoteConfig: (config: PerfHudConfig) => void;
  recordUiMetrics: (metrics: UiFrameMetrics) => void;
  sampleSnapshot: () => Promise<void>;
  clearHistory: () => void;
}

export const usePerfStore = create<PerfStoreState>((set, get) => ({
  config: loadCachedPerfConfig(),
  loaded: false,
  snapshot: null,
  uiMetrics: DEFAULT_UI_METRICS,
  ipcRttMs: 0,
  ipcP95Ms: 0,
  ipcSamples: [],
  history: [],

  async fetchConfig() {
    if (!coreClientGetter) return;
    try {
      const cfg = await coreClientGetter().query<
        Record<string, never>,
        PerfHudConfig
      >({
        name: "perf.get",
        params: {},
      });
      if (cfg && typeof cfg.enabled === "boolean") {
        saveCachedPerfConfig(cfg);
        set((s) => ({
          config: cfg,
          loaded: true,
          ...(cfg.enabled ? {} : { snapshot: null, history: [], ipcSamples: [] }),
          uiMetrics: cfg.enabled ? s.uiMetrics : DEFAULT_UI_METRICS,
        }));
      }
    } catch {
      // Ignore transient disconnect errors during startup.
    }
  },

  async updateConfig(patch) {
    const prev = get().config;
    const optimistic: PerfHudConfig = {
      enabled: patch.enabled ?? prev.enabled,
      intervalMs: patch.intervalMs ?? prev.intervalMs,
    };
    saveCachedPerfConfig(optimistic);
    set({
      config: optimistic,
      ...(optimistic.enabled
        ? {}
        : { snapshot: null, history: [], ipcSamples: [] }),
    });

    if (!coreClientGetter) return;
    try {
      const next = await coreClientGetter().dispatch<
        PerfHudConfigPatch,
        PerfHudConfig
      >({
        name: "perf.set",
        payload: patch,
      });
      if (next && typeof next.enabled === "boolean") {
        saveCachedPerfConfig(next);
        set({ config: next, loaded: true });
      }
    } catch {
      saveCachedPerfConfig(prev);
      set({ config: prev });
    }
  },

  async togglePerf() {
    const nextEnabled = !get().config.enabled;
    await get().updateConfig({ enabled: nextEnabled });
    return get().config.enabled;
  },

  applyRemoteConfig(config) {
    if (!config || typeof config.enabled !== "boolean") return;
    saveCachedPerfConfig(config);
    set({
      config,
      loaded: true,
      ...(config.enabled
        ? {}
        : {
            snapshot: null,
            history: [],
            ipcSamples: [],
            uiMetrics: DEFAULT_UI_METRICS,
          }),
    });
  },

  recordUiMetrics(metrics) {
    const prev = get().uiMetrics;
    if (
      prev.fps === metrics.fps &&
      prev.refreshRateHz === metrics.refreshRateHz &&
      prev.frameTimeP95Ms === metrics.frameTimeP95Ms &&
      prev.jankFrames === metrics.jankFrames &&
      prev.longTasks === metrics.longTasks &&
      prev.maxStallMs === metrics.maxStallMs &&
      prev.domNodes === metrics.domNodes &&
      prev.jsHeapUsedBytes === metrics.jsHeapUsedBytes
    ) {
      return;
    }
    set({ uiMetrics: metrics });
  },

  async sampleSnapshot() {
    if (!coreClientGetter) return;
    const started = perfClock();
    try {
      const snap = await coreClientGetter().query<
        Record<string, never>,
        PerfSnapshot
      >({
        name: "perf.snapshot",
        params: {},
      });
      const elapsedMs = perfClock() - started;
      if (!snap?.core) return;
      const serverMs =
        typeof snap.serverDurationMs === "number" &&
        Number.isFinite(snap.serverDurationMs) &&
        snap.serverDurationMs >= 0
          ? snap.serverDurationMs
          : 0;
      const rtt = Math.max(
        0.1,
        Math.round(Math.max(0.1, elapsedMs - serverMs) * 10) / 10,
      );
      set((s) => {
        const nextIpcSamples = [...s.ipcSamples.slice(-(MAX_PERF_HISTORY - 1)), rtt];
        const ipcP95Ms = computePercentile(nextIpcSamples, 95);
        const appRssBytes =
          (snap.processTree.shell?.rssBytes ?? 0) + snap.core.rssBytes;
        const appCpuPercent =
          Math.round(
            ((snap.processTree.shell?.cpuPercent ?? 0) + snap.core.cpuPercent) *
              10,
          ) / 10;
        const point: PerfHistoryPoint = {
          at: snap.sampledAt,
          fps: s.uiMetrics.fps,
          totalRssMb: Math.round((appRssBytes / (1024 * 1024)) * 10) / 10,
          totalCpuPercent: appCpuPercent,
          ipcRttMs: rtt,
          loopLagP95Ms: snap.core.eventLoopLagP95Ms,
        };
        const nextHistory = [...s.history.slice(-(MAX_PERF_HISTORY - 1)), point];
        return {
          snapshot: snap,
          ipcRttMs: rtt,
          ipcP95Ms,
          ipcSamples: nextIpcSamples,
          history: nextHistory,
        };
      });
    } catch {
      // Ignore transient WS reconnect failures.
    }
  },

  clearHistory() {
    set({ history: [], ipcSamples: [] });
  },
}));
