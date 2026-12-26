import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { monitorEventLoopDelay, performance, type IntervalHistogram } from "node:perf_hooks";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import {
  PERF_CONFIG_CHANGED_TOPIC,
  type PerfChildProcessGroup,
  type PerfCoreMetrics,
  type PerfHudConfig,
  type PerfHudConfigPatch,
  type PerfProcessSummary,
  type PerfProcessTreeMetrics,
  type PerfSnapshot,
  type PerfStorageMetrics,
  type PerfSystemMetrics,
  type PerfWorkloadMetrics,
} from "@mira/ui-api";
import type { AgentService } from "./agent-service.ts";
import { AppError } from "./errors.ts";
import {
  DEFAULT_PERF_ENABLED,
  DEFAULT_PERF_INTERVAL_MS,
  inferMiraHomeDir,
  MAX_PERF_INTERVAL_MS,
  MIN_PERF_INTERVAL_MS,
  resolveDefaultMiraConfigPath,
  type MiraConfigStore,
  type StoredPerfConfig,
} from "./mira-config.ts";
import type { RuntimeService } from "./runtime-service.ts";
import type { SessionService } from "./session-service.ts";

export { PERF_CONFIG_CHANGED_TOPIC };

const PROCESS_TREE_CACHE_TTL_MS = 5000;
const PROCESS_TREE_MAX_STALE_MS = 15_000;
const ON_DEMAND_HISTOGRAM_TTL_MS = 15_000;

const ATTACHED_SHELL_COMM_PATTERN =
  /(?:^|[\\/])(?:mira-desktop(?:\.exe)?|Mira\.app\/Contents\/MacOS\/Mira)$/i;
const CARGO_DEV_BINARY_PATTERN = /(?:^|[\\/])target[\\/](?:debug|release)[\\/]/i;

interface PsRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssBytes: number;
  readonly cpuPercent: number;
  readonly comm: string;
}

export interface ProcessTreeSample {
  readonly shell: PerfProcessSummary | null;
  readonly childrenCount: number;
  readonly childrenRssBytes: number;
  readonly childrenCpuPercent: number;
  readonly topChildren: readonly PerfChildProcessGroup[];
}

export interface ProcessTreeSampleOptions {
  readonly allowAttachedShell?: boolean;
}

export type ProcessTreeSampler = (
  corePid: number,
  parentPid: number,
  options?: ProcessTreeSampleOptions,
) => Promise<ProcessTreeSample>;

export interface SystemMemorySample {
  readonly freeMemBytes: number;
  readonly usedMemPercent: number;
}

export type SystemMemorySampler = (
  totalMemBytes: number,
) => Promise<SystemMemorySample | null>;

export interface PerfServiceOptions {
  readonly configStore?: MiraConfigStore;
  readonly sessions?: SessionService;
  readonly agents?: AgentService;
  readonly runtimes?: RuntimeService;
  readonly miraHomeDir?: string;
  readonly processTreeSampler?: ProcessTreeSampler;
  readonly systemMemorySampler?: SystemMemorySampler;
}

function round1(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

export function resolveEffectivePerfConfig(
  stored?: StoredPerfConfig,
): PerfHudConfig {
  const enabled =
    typeof stored?.enabled === "boolean"
      ? stored.enabled
      : DEFAULT_PERF_ENABLED;
  const intervalMs =
    typeof stored?.intervalMs === "number" &&
    Number.isInteger(stored.intervalMs) &&
    stored.intervalMs >= MIN_PERF_INTERVAL_MS &&
    stored.intervalMs <= MAX_PERF_INTERVAL_MS
      ? stored.intervalMs
      : DEFAULT_PERF_INTERVAL_MS;
  return { enabled, intervalMs };
}

export function parsePosixPsOutput(
  stdout: string,
  corePid: number,
  parentPid: number,
  options?: ProcessTreeSampleOptions,
): ProcessTreeSample {
  const rows: PsRow[] = [];
  const lines = stdout.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKb = Number(match[3]);
    const cpu = Number(match[4]);
    const comm = match[5]!.trim();
    if (
      !Number.isInteger(pid) ||
      !Number.isInteger(ppid) ||
      !Number.isFinite(rssKb)
    ) {
      continue;
    }
    rows.push({
      pid,
      ppid,
      rssBytes: Math.max(0, Math.round(rssKb * 1024)),
      cpuPercent: Number.isFinite(cpu) ? Math.max(0, cpu) : 0,
      comm,
    });
  }

  let shell: PerfProcessSummary | null = null;
  if (parentPid > 1) {
    const parentRow = rows.find((r) => r.pid === parentPid);
    if (parentRow && /mira/i.test(parentRow.comm)) {
      shell = {
        pid: parentRow.pid,
        rssBytes: parentRow.rssBytes,
        cpuPercent: round1(parentRow.cpuPercent),
      };
    }
  } else if (options?.allowAttachedShell) {
    // Resident background daemon mode: Core has ppid <= 1 (launchd/systemd)
    // while the packaged Desktop Shell attaches over WebSocket as an independent client.
    const candidates = rows.filter(
      (r) =>
        r.pid !== corePid &&
        ATTACHED_SHELL_COMM_PATTERN.test(r.comm) &&
        !CARGO_DEV_BINARY_PATTERN.test(r.comm),
    );
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.rssBytes - a.rssBytes || b.pid - a.pid);
      const attached = candidates[0]!;
      shell = {
        pid: attached.pid,
        rssBytes: attached.rssBytes,
        cpuPercent: round1(attached.cpuPercent),
      };
    }
  }

  const byParent = new Map<number, PsRow[]>();
  for (const row of rows) {
    const bucket = byParent.get(row.ppid);
    if (bucket) {
      bucket.push(row);
    } else {
      byParent.set(row.ppid, [row]);
    }
  }

  const visited = new Set<number>([corePid]);
  const queue: number[] = [corePid];
  let childrenCount = 0;
  let childrenRssBytes = 0;
  let childrenCpuPercent = 0;
  const childGroups = new Map<
    string,
    { count: number; rssBytes: number; cpuPercent: number }
  >();

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const kids = byParent.get(cur);
    if (!kids) continue;
    for (const kid of kids) {
      if (visited.has(kid.pid)) continue;
      visited.add(kid.pid);
      childrenCount += 1;
      childrenRssBytes += kid.rssBytes;
      childrenCpuPercent += kid.cpuPercent;
      const baseName = path.basename(kid.comm) || kid.comm;
      const existing = childGroups.get(baseName);
      if (existing) {
        existing.count += 1;
        existing.rssBytes += kid.rssBytes;
        existing.cpuPercent += kid.cpuPercent;
      } else {
        childGroups.set(baseName, {
          count: 1,
          rssBytes: kid.rssBytes,
          cpuPercent: kid.cpuPercent,
        });
      }
      queue.push(kid.pid);
    }
  }

  const topChildren: PerfChildProcessGroup[] = [...childGroups.entries()]
    .map(([name, agg]) => ({
      name,
      count: agg.count,
      rssBytes: agg.rssBytes,
      cpuPercent: round1(agg.cpuPercent),
    }))
    .sort((a, b) => b.rssBytes - a.rssBytes || b.cpuPercent - a.cpuPercent)
    .slice(0, 4);

  return {
    shell,
    childrenCount,
    childrenRssBytes,
    childrenCpuPercent: round1(childrenCpuPercent),
    topChildren,
  };
}

function defaultProcessTreeSampler(
  corePid: number,
  parentPid: number,
  options?: ProcessTreeSampleOptions,
): Promise<ProcessTreeSample> {
  if (process.platform === "win32") {
    return Promise.resolve({
      shell: null,
      childrenCount: 0,
      childrenRssBytes: 0,
      childrenCpuPercent: 0,
      topChildren: [],
    });
  }
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid=,rss=,%cpu=,comm="],
      { timeout: 800, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || typeof stdout !== "string" || !stdout.trim()) {
          resolve({
            shell: null,
            childrenCount: 0,
            childrenRssBytes: 0,
            childrenCpuPercent: 0,
            topChildren: [],
          });
          return;
        }
        // Prepend a synthetic header line because `pid=` suppresses ps header
        resolve(
          parsePosixPsOutput(
            `PID PPID RSS %CPU COMM\n${stdout}`,
            corePid,
            parentPid,
            options,
          ),
        );
      },
    );
  });
}

/**
 * Parses macOS `vm_stat` output into Activity-Monitor-aligned memory usage:
 * `used = (Anonymous - Purgeable) + Wired + Compressor`, avoiding `os.freemem()`
 * misreporting reclaimable file cache as 99%+ memory exhaustion on Darwin.
 */
export function parseDarwinVmStatOutput(
  stdout: string,
  totalMemBytes: number,
): SystemMemorySample | null {
  if (!stdout.trim() || !Number.isFinite(totalMemBytes) || totalMemBytes <= 0) {
    return null;
  }
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(stdout);
  const pageSize = pageSizeMatch
    ? Number(pageSizeMatch[1])
    : process.arch === "arm64"
      ? 16384
      : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) {
    return null;
  }

  const readPages = (label: string): number | null => {
    const re = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, "mi");
    const m = re.exec(stdout);
    if (!m) return null;
    const val = Number(m[1]);
    return Number.isFinite(val) && val >= 0 ? val : null;
  };

  const wired = readPages("Pages wired down") ?? 0;
  const compressor = readPages("Pages occupied by compressor") ?? 0;
  const purgeable = readPages("Pages purgeable") ?? 0;
  const anonymous = readPages("Anonymous pages");
  const active = readPages("Pages active");

  let usedPages: number;
  if (anonymous !== null) {
    usedPages = Math.max(0, anonymous - purgeable) + wired + compressor;
  } else if (active !== null) {
    usedPages = active + wired + compressor;
  } else {
    return null;
  }

  const usedBytes = Math.min(totalMemBytes, Math.max(0, usedPages * pageSize));
  const freeMemBytes = Math.max(0, totalMemBytes - usedBytes);
  const usedMemPercent = round1((usedBytes / totalMemBytes) * 100);
  return { freeMemBytes, usedMemPercent };
}

function defaultSystemMemorySampler(
  totalMemBytes: number,
): Promise<SystemMemorySample | null> {
  if (process.platform !== "darwin") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    execFile(
      "vm_stat",
      [],
      { timeout: 600, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || typeof stdout !== "string") {
          resolve(null);
          return;
        }
        resolve(parseDarwinVmStatOutput(stdout, totalMemBytes));
      },
    );
  });
}

async function statBytesSafeAsync(filePath: string): Promise<number> {
  try {
    const st = await fs.promises.stat(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export class PerfService {
  private readonly kernel: Kernel;
  private readonly explicitConfigStore?: MiraConfigStore;
  private readonly explicitSessions?: SessionService;
  private readonly explicitAgents?: AgentService;
  private readonly explicitRuntimes?: RuntimeService;
  private readonly explicitMiraHomeDir?: string;
  private readonly processTreeSampler: ProcessTreeSampler;
  private readonly systemMemorySampler: SystemMemorySampler;

  private config: PerfHudConfig;
  private emittingConfigUpdate = false;
  private disposed = false;

  private loopHistogram: IntervalHistogram | null = null;
  private histogramActive = false;
  private onDemandIdleTimer: ReturnType<typeof setTimeout> | null = null;

  private lastCpuUsage = process.cpuUsage();
  private lastCpuWallMs = performance.now();
  private lastCpuPercent = 0;

  private cachedProcessTree: {
    readonly at: number;
    readonly sample: ProcessTreeSample;
  } | null = null;
  private inFlightProcessTree: Promise<ProcessTreeSample> | null = null;

  private cachedSystemMem: {
    readonly at: number;
    readonly sample: SystemMemorySample | null;
  } | null = null;
  private inFlightSystemMem: Promise<SystemMemorySample | null> | null = null;

  private readonly unsubs: Unsubscribe[] = [];

  constructor(kernel: Kernel, options?: PerfServiceOptions) {
    this.kernel = kernel;
    this.explicitConfigStore = options?.configStore;
    this.explicitSessions = options?.sessions;
    this.explicitAgents = options?.agents;
    this.explicitRuntimes = options?.runtimes;
    this.explicitMiraHomeDir = options?.miraHomeDir;
    this.processTreeSampler =
      options?.processTreeSampler ?? defaultProcessTreeSampler;
    this.systemMemorySampler =
      options?.systemMemorySampler ?? defaultSystemMemorySampler;

    const initialStored = this.getConfigStore()?.read().perf;
    this.config = resolveEffectivePerfConfig(initialStored);
    if (this.config.enabled) {
      this.ensureHistogramEnabled();
    }

    this.unsubs.push(
      this.kernel.events.on("config.updated", (raw) => {
        if (this.emittingConfigUpdate || this.disposed) {
          return;
        }
        const payload = raw as { readonly key?: string } | undefined;
        if (!payload?.key || payload.key === "perf") {
          const store = this.getConfigStore();
          if (!store) return;
          const fresh = resolveEffectivePerfConfig(store.read().perf);
          this.applyConfigChange(fresh, false);
        }
      }),
    );
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return (
      this.explicitConfigStore ??
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store")
    );
  }

  private getSessions(): SessionService | undefined {
    return (
      this.explicitSessions ??
      this.kernel.services.tryGet<SessionService>("sessions")
    );
  }

  private getAgents(): AgentService | undefined {
    return (
      this.explicitAgents ??
      this.kernel.services.tryGet<AgentService>("agents")
    );
  }

  private getRuntimes(): RuntimeService | undefined {
    return (
      this.explicitRuntimes ??
      this.kernel.services.tryGet<RuntimeService>("runtimes")
    );
  }

  private resolveMiraHome(): string {
    if (this.explicitMiraHomeDir) {
      return this.explicitMiraHomeDir;
    }
    const store = this.getConfigStore();
    if (store?.filePath) {
      return inferMiraHomeDir(store.filePath);
    }
    return inferMiraHomeDir(resolveDefaultMiraConfigPath());
  }

  private isDefaultMiraHome(): boolean {
    const defaultHome = path.resolve(path.join(os.homedir(), ".mira"));
    return path.resolve(this.resolveMiraHome()) === defaultHome;
  }

  private ensureHistogramEnabled(): void {
    if (this.disposed) return;
    if (!this.loopHistogram) {
      this.loopHistogram = monitorEventLoopDelay({ resolution: 10 });
    }
    if (!this.histogramActive) {
      this.loopHistogram.enable();
      this.histogramActive = true;
    }
  }

  private disableHistogramIfIdle(): void {
    if (this.onDemandIdleTimer) {
      clearTimeout(this.onDemandIdleTimer);
      this.onDemandIdleTimer = null;
    }
    if (!this.config.enabled && this.histogramActive && this.loopHistogram) {
      this.loopHistogram.disable();
      this.loopHistogram.reset();
      this.histogramActive = false;
    }
  }

  private touchOnDemandHistogram(): void {
    this.ensureHistogramEnabled();
    if (!this.config.enabled) {
      if (this.onDemandIdleTimer) {
        clearTimeout(this.onDemandIdleTimer);
      }
      this.onDemandIdleTimer = setTimeout(() => {
        this.onDemandIdleTimer = null;
        this.disableHistogramIfIdle();
      }, ON_DEMAND_HISTOGRAM_TTL_MS);
      this.onDemandIdleTimer.unref?.();
    }
  }

  getConfig(): PerfHudConfig {
    return this.config;
  }

  updateConfig(patch: PerfHudConfigPatch): PerfHudConfig {
    if (
      patch.enabled !== undefined &&
      typeof patch.enabled !== "boolean"
    ) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32004,
        'Parameter "enabled" must be a boolean',
      );
    }
    if (patch.intervalMs !== undefined) {
      if (
        typeof patch.intervalMs !== "number" ||
        !Number.isInteger(patch.intervalMs) ||
        patch.intervalMs < MIN_PERF_INTERVAL_MS ||
        patch.intervalMs > MAX_PERF_INTERVAL_MS
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32004,
          `Parameter "intervalMs" must be an integer between ${MIN_PERF_INTERVAL_MS} and ${MAX_PERF_INTERVAL_MS}`,
        );
      }
    }

    const next: PerfHudConfig = {
      enabled: patch.enabled ?? this.config.enabled,
      intervalMs: patch.intervalMs ?? this.config.intervalMs,
    };
    this.applyConfigChange(next, true);
    return this.config;
  }

  toggle(): PerfHudConfig {
    return this.updateConfig({ enabled: !this.config.enabled });
  }

  private applyConfigChange(next: PerfHudConfig, persist: boolean): void {
    const changed =
      next.enabled !== this.config.enabled ||
      next.intervalMs !== this.config.intervalMs;
    this.config = next;

    if (next.enabled) {
      if (this.onDemandIdleTimer) {
        clearTimeout(this.onDemandIdleTimer);
        this.onDemandIdleTimer = null;
      }
      this.ensureHistogramEnabled();
    } else {
      this.disableHistogramIfIdle();
    }

    if (persist) {
      const store = this.getConfigStore();
      if (store) {
        this.emittingConfigUpdate = true;
        try {
          store.update((cur) => ({
            ...cur,
            perf: {
              enabled: next.enabled,
              intervalMs: next.intervalMs,
            },
          }));
          this.kernel.events.emit("config.updated", {
            key: "perf",
            value: next,
          });
        } finally {
          this.emittingConfigUpdate = false;
        }
      }
    }

    if (changed || persist) {
      this.kernel.events.emit(PERF_CONFIG_CHANGED_TOPIC, {
        config: next,
        updatedAt: Date.now(),
      });
    }
  }

  private sampleCoreMetrics(): PerfCoreMetrics {
    this.touchOnDemandHistogram();
    const mem = process.memoryUsage();
    const nowWall = performance.now();
    const elapsedMs = nowWall - this.lastCpuWallMs;
    if (elapsedMs >= 40) {
      const deltaCpu = process.cpuUsage(this.lastCpuUsage);
      this.lastCpuUsage = process.cpuUsage();
      this.lastCpuWallMs = nowWall;
      const cpuMs = (deltaCpu.user + deltaCpu.system) / 1000;
      this.lastCpuPercent = round1(Math.max(0, (cpuMs / elapsedMs) * 100));
    }

    let lagMeanMs = 0;
    let lagP95Ms = 0;
    let lagMaxMs = 0;
    if (this.loopHistogram && this.histogramActive) {
      const rawToMs = (ns: number): number =>
        Number.isFinite(ns) && ns > 0 ? round2(ns / 1_000_000) : 0;
      lagMeanMs = rawToMs(this.loopHistogram.mean);
      lagP95Ms = rawToMs(this.loopHistogram.percentile(95));
      lagMaxMs = rawToMs(this.loopHistogram.max);
      this.loopHistogram.reset();
    }

    const bunVer = (process.versions as Record<string, string | undefined>).bun;
    const runtimeEngine = bunVer ? `Bun ${bunVer}` : `Node ${process.version}`;

    return {
      pid: process.pid,
      uptimeSeconds: Math.max(0, Math.floor(process.uptime())),
      runtimeEngine,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      // On Bun/JSC `memoryUsage().heapUsed` can momentarily exceed `heapTotal`;
      // clamp `heapTotalBytes` so diagnostics never display `used > total`.
      heapTotalBytes: Math.max(mem.heapTotal, mem.heapUsed),
      externalBytes: mem.external ?? 0,
      arrayBuffersBytes: mem.arrayBuffers ?? 0,
      cpuPercent: this.lastCpuPercent,
      eventLoopLagMeanMs: lagMeanMs,
      eventLoopLagP95Ms: lagP95Ms,
      eventLoopLagMaxMs: lagMaxMs,
    };
  }

  private buildProcessTreeMetrics(
    sample: ProcessTreeSample,
    coreMetrics: PerfCoreMetrics,
  ): PerfProcessTreeMetrics {
    return {
      shell: sample.shell,
      childrenCount: sample.childrenCount,
      childrenRssBytes: sample.childrenRssBytes,
      childrenCpuPercent: sample.childrenCpuPercent,
      ...(sample.topChildren.length > 0
        ? { topChildren: sample.topChildren }
        : {}),
      totalRssBytes: (sample.shell?.rssBytes ?? 0) + coreMetrics.rssBytes,
      totalCpuPercent: round1(
        (sample.shell?.cpuPercent ?? 0) + coreMetrics.cpuPercent,
      ),
    };
  }

  private refreshProcessTree(): Promise<ProcessTreeSample> {
    if (!this.inFlightProcessTree) {
      this.inFlightProcessTree = this.processTreeSampler(
        process.pid,
        process.ppid,
        { allowAttachedShell: this.isDefaultMiraHome() },
      )
        .then((sample) => {
          if (!this.disposed) {
            this.cachedProcessTree = { at: Date.now(), sample };
          }
          return sample;
        })
        .finally(() => {
          this.inFlightProcessTree = null;
        });
    }
    return this.inFlightProcessTree;
  }

  private async sampleProcessTree(
    coreMetrics: PerfCoreMetrics,
  ): Promise<PerfProcessTreeMetrics> {
    const now = Date.now();
    if (this.cachedProcessTree) {
      const age = now - this.cachedProcessTree.at;
      if (age < PROCESS_TREE_CACHE_TTL_MS) {
        return this.buildProcessTreeMetrics(
          this.cachedProcessTree.sample,
          coreMetrics,
        );
      }
      // Stale-while-revalidate during active HUD polling so periodic `ps` spawns
      // never block WebSocket RPC responses or inflate IPC latency.
      if (age < PROCESS_TREE_MAX_STALE_MS) {
        void this.refreshProcessTree();
        return this.buildProcessTreeMetrics(
          this.cachedProcessTree.sample,
          coreMetrics,
        );
      }
    }

    const sample = await this.refreshProcessTree();
    return this.buildProcessTreeMetrics(sample, coreMetrics);
  }

  private refreshSystemMemory(
    totalMemBytes: number,
  ): Promise<SystemMemorySample | null> {
    if (!this.inFlightSystemMem) {
      this.inFlightSystemMem = this.systemMemorySampler(totalMemBytes)
        .then((sample) => {
          if (!this.disposed) {
            this.cachedSystemMem = { at: Date.now(), sample };
          }
          return sample;
        })
        .catch(() => null)
        .finally(() => {
          this.inFlightSystemMem = null;
        });
    }
    return this.inFlightSystemMem;
  }

  private async sampleSystemMemoryOverride(
    totalMemBytes: number,
  ): Promise<SystemMemorySample | null> {
    if (
      this.systemMemorySampler === defaultSystemMemorySampler &&
      process.platform !== "darwin"
    ) {
      return null;
    }
    const now = Date.now();
    if (this.cachedSystemMem) {
      const age = now - this.cachedSystemMem.at;
      if (age < PROCESS_TREE_CACHE_TTL_MS) {
        return this.cachedSystemMem.sample;
      }
      if (age < PROCESS_TREE_MAX_STALE_MS) {
        void this.refreshSystemMemory(totalMemBytes);
        return this.cachedSystemMem.sample;
      }
    }
    return this.refreshSystemMemory(totalMemBytes);
  }

  private async sampleSystemMetrics(): Promise<PerfSystemMetrics> {
    const totalMemBytes = os.totalmem();
    const override = await this.sampleSystemMemoryOverride(totalMemBytes);
    const freeMemBytes = override ? override.freeMemBytes : os.freemem();
    const usedMemPercent = override
      ? override.usedMemPercent
      : totalMemBytes > 0
        ? round1(((totalMemBytes - freeMemBytes) / totalMemBytes) * 100)
        : 0;
    const load = os.loadavg();
    return {
      platform: process.platform,
      arch: process.arch,
      cpuCores: Math.max(1, os.cpus().length),
      loadAvg1m: round2(load[0] ?? 0),
      totalMemBytes,
      freeMemBytes,
      usedMemPercent,
    };
  }

  private async sampleStorageMetrics(): Promise<PerfStorageMetrics> {
    const home = this.resolveMiraHome();
    const dbPath = path.join(home, "state.sqlite");
    const [stateDbBytes, walBytes, shmBytes] = await Promise.all([
      statBytesSafeAsync(dbPath),
      statBytesSafeAsync(`${dbPath}-wal`),
      statBytesSafeAsync(`${dbPath}-shm`),
    ]);
    const stateWalBytes = walBytes + shmBytes;
    return {
      stateDbBytes,
      stateWalBytes,
      totalDbBytes: stateDbBytes + stateWalBytes,
    };
  }

  private sampleWorkloadMetrics(): PerfWorkloadMetrics {
    const sessionsService = this.getSessions();
    let totalSessions = 0;
    let runningSessions = 0;
    let queuedPrompts = 0;
    let liveRuntimeSessions: number | undefined;
    if (sessionsService) {
      if (typeof sessionsService.getWorkloadCounts === "function") {
        const counts = sessionsService.getWorkloadCounts();
        totalSessions = counts.totalSessions;
        runningSessions = counts.runningSessions;
        queuedPrompts = counts.queuedPrompts;
        liveRuntimeSessions = counts.liveRuntimeSessions;
      } else {
        const allSessions = sessionsService.listSessions({
          includeArchived: false,
        });
        for (const sess of allSessions) {
          if (!sess.parentSessionId) {
            totalSessions += 1;
          }
          if (sess.status === "running" && !sess.parentSessionId) {
            runningSessions += 1;
          }
          queuedPrompts += sessionsService.getQueue(sess.id).length;
        }
      }
    }

    const waitingApprovals = sessionsService
      ? sessionsService.listPendingApprovals().length
      : 0;

    let activeSubagents = 0;
    const agents = this.getAgents();
    if (agents) {
      try {
        if (typeof agents.getActiveSubagentCount === "function") {
          activeSubagents = agents.getActiveSubagentCount();
        } else {
          activeSubagents = agents
            .listAgents()
            .filter(
              (a) =>
                a.status === "queued" ||
                a.status === "running" ||
                a.status === "waiting_approval",
            ).length;
        }
      } catch {
        activeSubagents = 0;
      }
    }

    let runningBashJobs = 0;
    const bashJobs =
      this.kernel.services.tryGet<{
        listJobs(sessionId?: string): ReadonlyArray<{ readonly status: string }>;
      }>("bashJobs") ??
      this.kernel.services.tryGet<{
        listJobs(sessionId?: string): ReadonlyArray<{ readonly status: string }>;
      }>("bash.jobs");
    if (bashJobs) {
      try {
        runningBashJobs = bashJobs
          .listJobs()
          .filter((j) => j.status === "running").length;
      } catch {
        runningBashJobs = 0;
      }
    }

    const activeRuntime = this.getRuntimes()?.getActiveRuntime();

    return {
      activeRuntimeId: activeRuntime ? activeRuntime.id : null,
      totalSessions,
      runningSessions,
      waitingApprovals,
      queuedPrompts,
      activeSubagents,
      runningBashJobs,
      ...(liveRuntimeSessions !== undefined ? { liveRuntimeSessions } : {}),
    };
  }

  async getSnapshot(): Promise<PerfSnapshot> {
    const started = performance.now();
    const core = this.sampleCoreMetrics();
    const [processTree, system, storage, workload] = await Promise.all([
      this.sampleProcessTree(core),
      this.sampleSystemMetrics(),
      this.sampleStorageMetrics(),
      Promise.resolve(this.sampleWorkloadMetrics()),
    ]);
    const serverDurationMs = round2(Math.max(0, performance.now() - started));
    return {
      config: this.config,
      core,
      processTree,
      system,
      storage,
      workload,
      sampledAt: Date.now(),
      serverDurationMs,
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.onDemandIdleTimer) {
      clearTimeout(this.onDemandIdleTimer);
      this.onDemandIdleTimer = null;
    }
    if (this.loopHistogram) {
      this.loopHistogram.disable();
      this.loopHistogram = null;
    }
    this.histogramActive = false;
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
  }
}
