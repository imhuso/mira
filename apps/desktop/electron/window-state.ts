import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserWindow, screen as ElectronScreen } from "electron";
import type { PersistedWindowState } from "./contracts.ts";

export const DEFAULT_WINDOW_WIDTH = 1240;
export const DEFAULT_WINDOW_HEIGHT = 820;
export const MIN_WINDOW_WIDTH = 840;
export const MIN_WINDOW_HEIGHT = 580;
/**
 * Symmetric safety bounds used only when clamping persisted/corrupted window state
 * without known monitor bounds. Never passed to `setMaximumSize`, so portrait,
 * 5K/6K, and ultrawide displays can enter native fullscreen freely.
 */
export const MAX_WINDOW_WIDTH = 8192;
export const MAX_WINDOW_HEIGHT = 8192;

export const WINDOW_STATE_FILE_NAME = "window-state.json";
const SAVE_DEBOUNCE_MS = 300;

export interface MonitorWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function defaultWindowState(): PersistedWindowState {
  return {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    maximized: false,
  };
}

/**
 * Matches `window_state.rs::find_target_monitor_bounds`.
 * Finds the logical work area `[width, height]` of the monitor with the largest
 * overlap with `(x, y, width, height)`, requiring at least `100x60` logical pixels
 * of visible overlap.
 */
export function findTargetMonitorBounds(
  x: number,
  y: number,
  width: number,
  height: number,
  monitors: readonly MonitorWorkArea[],
): readonly [number, number] | null {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  const minVisibleW = Math.min(100, width);
  const minVisibleH = Math.min(60, height);
  let bestArea = -1;
  let bestBounds: readonly [number, number] | null = null;

  for (const m of monitors) {
    if (
      !Number.isFinite(m.x) ||
      !Number.isFinite(m.y) ||
      !Number.isFinite(m.width) ||
      !Number.isFinite(m.height)
    ) {
      continue;
    }
    const overlapW = Math.min(x + width, m.x + m.width) - Math.max(x, m.x);
    const overlapH = Math.min(y + height, m.y + m.height) - Math.max(y, m.y);
    if (overlapW >= minVisibleW && overlapH >= minVisibleH) {
      const area = overlapW * overlapH;
      if (area > bestArea) {
        bestArea = area;
        bestBounds = [m.width, m.height];
      }
    }
  }
  return bestBounds;
}

/**
 * Matches `window_state.rs::clamp_window_size`.
 */
export function clampWindowSize(
  width: number,
  height: number,
  monitorLogicalBounds: readonly [number, number] | null,
): readonly [number, number] {
  const rawW = Number.isFinite(width) && width > 0 ? width : DEFAULT_WINDOW_WIDTH;
  const rawH = Number.isFinite(height) && height > 0 ? height : DEFAULT_WINDOW_HEIGHT;

  let effMaxW = MAX_WINDOW_WIDTH;
  let effMaxH = MAX_WINDOW_HEIGHT;
  if (
    monitorLogicalBounds &&
    Number.isFinite(monitorLogicalBounds[0]) &&
    Number.isFinite(monitorLogicalBounds[1])
  ) {
    effMaxW = Math.max(monitorLogicalBounds[0], MIN_WINDOW_WIDTH);
    effMaxH = Math.max(monitorLogicalBounds[1], MIN_WINDOW_HEIGHT);
  }

  const clampedW = Math.round(Math.min(Math.max(rawW, MIN_WINDOW_WIDTH), effMaxW));
  const clampedH = Math.round(Math.min(Math.max(rawH, MIN_WINDOW_HEIGHT), effMaxH));
  return [clampedW, clampedH];
}

export function loadWindowStateFromPath(filePath: string): PersistedWindowState | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedWindowState> | null;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const rawWidth = typeof parsed.width === "number" ? parsed.width : Number.NaN;
    const rawHeight = typeof parsed.height === "number" ? parsed.height : Number.NaN;
    if (typeof parsed.width !== "number" || typeof parsed.height !== "number") {
      return null;
    }
    const [width, height] = clampWindowSize(rawWidth, rawHeight, null);
    const state: PersistedWindowState = {
      width,
      height,
      maximized: parsed.maximized === true,
    };
    if (typeof parsed.x === "number" && Number.isFinite(parsed.x)) {
      state.x = parsed.x;
    }
    if (typeof parsed.y === "number" && Number.isFinite(parsed.y)) {
      state.y = parsed.y;
    }
    return state;
  } catch {
    return null;
  }
}

export function writeWindowStateToPath(filePath: string, state: PersistedWindowState): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload: Record<string, unknown> = {
    width: state.width,
    height: state.height,
  };
  if (state.x !== undefined && Number.isFinite(state.x)) {
    payload.x = state.x;
  }
  if (state.y !== undefined && Number.isFinite(state.y)) {
    payload.y = state.y;
  }
  payload.maximized = state.maximized;
  const json = JSON.stringify(payload, null, 2);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, json, "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * Resolves where Tauri stores `window-state.json` (`app_data_dir()/window-state.json`)
 * so packaged Electron can migrate window geometry on first launch without touching Tauri's file.
 */
export function resolveLegacyWindowStatePath(
  bundleId: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly homeDir?: string;
    readonly appDataDir?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? env.USERPROFILE ?? "";
  if (platform === "darwin") {
    const base =
      options.appDataDir?.trim() ||
      (homeDir ? path.join(homeDir, "Library", "Application Support") : "");
    return base ? path.join(base, bundleId, WINDOW_STATE_FILE_NAME) : null;
  }
  if (platform === "win32") {
    const base =
      env.APPDATA?.trim() ||
      options.appDataDir?.trim() ||
      (homeDir ? path.win32.join(homeDir, "AppData", "Roaming") : "");
    return base ? path.win32.join(base, bundleId, WINDOW_STATE_FILE_NAME) : null;
  }
  if (platform === "linux") {
    const base =
      env.XDG_DATA_HOME?.trim() || (homeDir ? path.posix.join(homeDir, ".local", "share") : "");
    return base ? path.posix.join(base, bundleId, WINDOW_STATE_FILE_NAME) : null;
  }
  return null;
}

/**
 * Copies valid legacy window geometry into `targetPath` on first launch while leaving
 * `legacyPath` untouched. Returns `true` when migration wrote `targetPath`.
 */
export function migrateLegacyWindowStateIfNeeded(
  targetPath: string,
  legacyPath: string | null,
): boolean {
  if (!legacyPath || path.resolve(targetPath) === path.resolve(legacyPath)) {
    return false;
  }
  if (fs.existsSync(targetPath) || !fs.existsSync(legacyPath)) {
    return false;
  }
  const legacyState = loadWindowStateFromPath(legacyPath);
  if (!legacyState) {
    return false;
  }
  try {
    writeWindowStateToPath(targetPath, legacyState);
    return true;
  } catch (err) {
    console.warn("[mira:electron] Failed to migrate legacy window state:", err);
    return false;
  }
}

export class WindowStateManager {
  private readonly statePath: string | null;
  private state: PersistedWindowState;
  private dirty = false;
  private restoring = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly screenApi: typeof ElectronScreen;

  constructor(statePath: string | null, screenApi: typeof ElectronScreen) {
    this.statePath = statePath;
    this.screenApi = screenApi;
    this.state = (statePath && loadWindowStateFromPath(statePath)) || defaultWindowState();
  }

  getInitialSize(): readonly [number, number] {
    return clampWindowSize(this.state.width, this.state.height, null);
  }

  restoreMainWindow(win: BrowserWindow, showWindow: boolean): void {
    this.restoring = true;
    try {
      win.setMinimumSize(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
      win.setMaximumSize(0, 0);

      const saved = { ...this.state };
      const [sanitizedW, sanitizedH] = clampWindowSize(saved.width, saved.height, null);
      const monitors = this.screenApi.getAllDisplays().map((d) => d.workArea);
      const targetMonitorBounds =
        saved.x !== undefined && saved.y !== undefined
          ? findTargetMonitorBounds(saved.x, saved.y, sanitizedW, sanitizedH, monitors)
          : null;

      let fallbackMonitorBounds: readonly [number, number] | null = null;
      if (!targetMonitorBounds) {
        const display = this.screenApi.getDisplayMatching(win.getBounds());
        fallbackMonitorBounds = [display.workArea.width, display.workArea.height];
      }

      const [width, height] = clampWindowSize(
        saved.width,
        saved.height,
        targetMonitorBounds ?? fallbackMonitorBounds,
      );
      this.state.width = width;
      this.state.height = height;

      if (saved.x !== undefined && saved.y !== undefined && targetMonitorBounds) {
        win.setBounds({
          x: Math.round(saved.x),
          y: Math.round(saved.y),
          width,
          height,
        });
      } else {
        win.setSize(width, height);
        win.center();
      }

      if (saved.maximized) {
        win.maximize();
      }
      if (showWindow) {
        win.show();
      }
    } finally {
      this.restoring = false;
    }
  }

  onMoved(win: BrowserWindow): void {
    if (this.restoring || win.isDestroyed()) {
      return;
    }
    if (win.isMinimized() || win.isFullScreen() || win.isMaximized()) {
      return;
    }
    const [rawX, rawY] = win.getPosition();
    if (rawX === undefined || rawY === undefined) {
      return;
    }
    const x = Math.round(rawX);
    const y = Math.round(rawY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }
    if (this.state.x === x && this.state.y === y) {
      return;
    }
    this.state.x = x;
    this.state.y = y;
    this.dirty = true;
    this.scheduleDebouncedSave();
  }

  onResized(win: BrowserWindow): void {
    if (this.restoring || win.isDestroyed()) {
      return;
    }
    if (win.isMinimized() || win.isFullScreen()) {
      return;
    }
    const isMaximized = win.isMaximized();
    if (isMaximized) {
      if (this.state.maximized) {
        return;
      }
      this.state.maximized = true;
      this.dirty = true;
      this.scheduleDebouncedSave();
      return;
    }

    const [rawW, rawH] = win.getSize();
    if (!rawW || !rawH) {
      return;
    }
    const [width, height] = clampWindowSize(rawW, rawH, null);
    if (
      this.state.width === width &&
      this.state.height === height &&
      this.state.maximized === false
    ) {
      return;
    }
    this.state.width = width;
    this.state.height = height;
    this.state.maximized = false;
    this.dirty = true;
    this.scheduleDebouncedSave();
  }

  private scheduleDebouncedSave(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushIfDirty();
    }, SAVE_DEBOUNCE_MS);
  }

  flushIfDirty(): void {
    if (!this.dirty) {
      return;
    }
    this.flushNow();
  }

  flushNow(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.dirty = false;
    if (!this.statePath) {
      return;
    }
    try {
      writeWindowStateToPath(this.statePath, this.state);
    } catch (err) {
      console.error("[mira:electron] Failed to persist window state:", err);
    }
  }
}
