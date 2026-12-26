import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { defaultExternalPluginsDir, type Kernel } from "@mira/kernel";

export const PLUGIN_FILES_CHANGED_TOPIC = "plugin.files.changed";
export const PLUGIN_RELOADED_TOPIC = "plugin.reloaded";

export interface PluginUpdateWatcherState {
  readonly dirty: boolean;
  readonly changedPaths: readonly string[];
  readonly detectedAt?: number;
}

export interface PluginUpdateWatcherOptions {
  readonly watchDirs?: readonly string[];
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

function scanMtimes(dirs: readonly string[]): Map<string, number> {
  const result = new Map<string, number>();
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          result.set(fullPath, stat.mtimeMs);
        } catch {
          // File disappeared mid-scan
        }
      }
    }
  };
  for (const dir of dirs) {
    if (dir && fs.existsSync(dir)) {
      walk(path.resolve(dir), 0);
    }
  }
  return result;
}

async function scanMtimesAsync(dirs: readonly string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.stat(fullPath);
          result.set(fullPath, stat.mtimeMs);
        } catch {
          // File disappeared mid-scan
        }
      }
    }
  };
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      await fsp.access(dir);
      await walk(path.resolve(dir), 0);
    } catch {
      // Directory doesn't exist
    }
  }
  return result;
}

/**
 * E14: Watches plugin directories for file mtime changes and emits
 * `plugin.files.changed` so the UI can display a non-intrusive reload banner.
 */
export class PluginUpdateWatcher {
  private static readonly WATCH_FALLBACK_POLL_MS = 60_000;
  private static readonly WATCH_DEBOUNCE_MS = 250;
  private readonly kernel: Kernel;
  private readonly watchDirs: readonly string[];
  private readonly pollIntervalMs: number;
  private readonly explicitPollInterval: boolean;
  private readonly now: () => number;

  private baseline = new Map<string, number>();
  private dirty = false;
  private changedPaths = new Set<string>();
  private detectedAt?: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private fsWatchers: fs.FSWatcher[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private scanning = false;

  constructor(kernel: Kernel, options?: PluginUpdateWatcherOptions) {
    this.kernel = kernel;
    this.watchDirs = options?.watchDirs ?? [defaultExternalPluginsDir()];
    this.explicitPollInterval = options?.pollIntervalMs !== undefined;
    this.pollIntervalMs = options?.pollIntervalMs ?? 3000;
    this.now = options?.now ?? (() => Date.now());
    this.baseline = scanMtimes(this.watchDirs);
  }

  private scheduleDebouncedCheck(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.checkAsync();
    }, PluginUpdateWatcher.WATCH_DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  private attachNativeWatchers(): boolean {
    if (this.fsWatchers.length > 0) return true;
    let attachedAny = false;
    let allAttached = this.watchDirs.length > 0;
    for (const dir of this.watchDirs) {
      if (!fs.existsSync(dir)) {
        allAttached = false;
        continue;
      }
      try {
        const watcher = fs.watch(dir, { recursive: true }, () => {
          this.scheduleDebouncedCheck();
        });
        watcher.on("error", () => {
          // Best-effort; fallback poll covers watch errors
        });
        watcher.unref?.();
        this.fsWatchers.push(watcher);
        attachedAny = true;
      } catch {
        allAttached = false;
      }
    }
    return attachedAny && allAttached;
  }

  start(): void {
    if (this.timer) return;
    // Prefer native OS watchers (FSEvents on macOS / ReadDirectoryChanges on Windows)
    // and back off fallback polling to 60s when not explicitly overridden by callers/tests.
    const nativeAttached = !this.explicitPollInterval && this.attachNativeWatchers();
    const effectiveIntervalMs = nativeAttached
      ? Math.max(this.pollIntervalMs, PluginUpdateWatcher.WATCH_FALLBACK_POLL_MS)
      : this.explicitPollInterval
        ? this.pollIntervalMs
        : Math.max(this.pollIntervalMs, 30_000);
    this.timer = setInterval(() => {
      void this.checkAsync();
    }, effectiveIntervalMs);
    this.timer.unref?.();
  }

  private applyScan(current: Map<string, number>): PluginUpdateWatcherState {
    const newlyChanged: string[] = [];

    for (const [filePath, mtime] of current) {
      const prev = this.baseline.get(filePath);
      if (prev === undefined || Math.abs(prev - mtime) > 1) {
        newlyChanged.push(filePath);
      }
    }
    for (const filePath of this.baseline.keys()) {
      if (!current.has(filePath)) {
        newlyChanged.push(filePath);
      }
    }

    this.baseline = current;

    if (newlyChanged.length > 0) {
      this.dirty = true;
      for (const p of newlyChanged) {
        this.changedPaths.add(p);
      }
      this.detectedAt = this.now();
      const state = this.getState();
      this.kernel.events.emit(PLUGIN_FILES_CHANGED_TOPIC, state);
      return state;
    }

    return this.getState();
  }

  async checkAsync(): Promise<PluginUpdateWatcherState> {
    if (this.scanning) {
      return this.getState();
    }
    this.scanning = true;
    try {
      const current = await scanMtimesAsync(this.watchDirs);
      return this.applyScan(current);
    } finally {
      this.scanning = false;
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const watcher of this.fsWatchers) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    this.fsWatchers = [];
  }

  getState(): PluginUpdateWatcherState {
    return {
      dirty: this.dirty,
      changedPaths: [...this.changedPaths],
      ...(this.detectedAt !== undefined ? { detectedAt: this.detectedAt } : {}),
    };
  }

  checkNow(): PluginUpdateWatcherState {
    return this.applyScan(scanMtimes(this.watchDirs));
  }

  markReloaded(): PluginUpdateWatcherState {
    this.baseline = scanMtimes(this.watchDirs);
    this.dirty = false;
    this.changedPaths.clear();
    this.detectedAt = undefined;
    const state = this.getState();
    this.kernel.events.emit(PLUGIN_RELOADED_TOPIC, state);
    return state;
  }
}
