import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { HeavyTaskHolder, HeavyTaskWaitInfo } from "@mira/tool-api";
import type { LayeredConfigService } from "./config/index.ts";
import { classifyHeavyCommand } from "./heavy-task-classifier.ts";
import {
  resolveCanonicalProjectRoot,
  resolveMiraHomeDir,
  type MiraConfigStore,
} from "./mira-config.ts";

export const HEAVY_TASKS_SERVICE_NAME = "heavyTasks";
export const HEAVY_TASKS_CHANGED_TOPIC = "heavyTasks.changed";
export const HEAVY_SLOT_TOKEN_ENV_VAR = "MIRA_HEAVY_SLOT_TOKEN";
export const DEFAULT_HEAVY_TASK_SLOTS = 3;
export const MIN_HEAVY_TASK_SLOTS = 1;
export const MAX_HEAVY_TASK_SLOTS = 64;
export const MAX_HEAVY_COMMAND_CHARS = 200;

const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_EMIT_THROTTLE_MS = 150;
const ADMIT_LOCK_FILE = ".admit.lock";
const ADMIT_LOCK_STALE_MS = 30_000;
const TEMP_FILE_GC_AGE_MS = 60_000;
const START_TIME_CACHE_TTL_MS = 30_000;
const SLOT_FILE_PREFIX = "slot-";
const SLOT_FILE_SUFFIX = ".json";

export interface HeavyTaskAcquireOptions {
  readonly sessionId: string;
  readonly command: string;
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly parentToken?: string;
  readonly onWait?: (info: HeavyTaskWaitInfo | null) => void;
}

export interface HeavyTaskLease {
  readonly token: string;
  attachPid(pid: number): void;
  release(): void;
}

export interface HeavyTaskWaitingEntry {
  readonly sessionId: string;
  readonly command: string;
  readonly wait: HeavyTaskWaitInfo;
}

export interface HeavyTaskStatusSnapshot {
  readonly enabled: boolean;
  readonly limit: number;
  readonly holders: HeavyTaskHolder[];
  readonly waiting: HeavyTaskWaitingEntry[];
}

export interface HeavyTasksResolvedConfig {
  readonly enabled: boolean;
  readonly slots: number;
  readonly patterns: readonly string[];
  readonly exclude: readonly string[];
}

export type ProcessStartTimeProbe =
  | { readonly state: "alive"; readonly startTime: string | null }
  | { readonly state: "dead" }
  | { readonly state: "unknown" };

export interface ProcessInspector {
  isAlive(pid: number): boolean;
  probeStartTime(pid: number): ProcessStartTimeProbe;
}

export interface HeavyTaskServiceOptions {
  readonly kernel?: Kernel;
  /** Override the shared slot directory (used in tests so the real OS temp dir is untouched). */
  readonly slotDir?: string;
  /** Override this Core's MIRA_HOME identifier (used to scope clickable sessionIds across prod/dev Cores). */
  readonly miraHome?: string;
  /** Poll interval while at least one waiter is queued (default 250ms). */
  readonly pollIntervalMs?: number;
  /** Minimum interval between `heavyTasks.changed` broadcasts (default 150ms). */
  readonly emitThrottleMs?: number;
  /** Optional config provider override (defaults to reading `config.layered` via kernel). */
  readonly getConfig?: (cwd?: string) => Partial<HeavyTasksResolvedConfig>;
  /** Optional process inspector override for deterministic liveness / PID-reuse tests. */
  readonly processInspector?: ProcessInspector;
  /** Optional logger for one-time warnings (defaults to console.warn). */
  readonly warn?: (message: string) => void;
  /** Optional holder metadata resolver override (sessionTitle / projectName). */
  readonly resolveHolderMeta?: (
    sessionId: string,
    cwd: string,
  ) => { readonly sessionTitle?: string; readonly projectName?: string };
}

interface SlotRecordFile {
  readonly version: 1;
  readonly token: string;
  readonly corePid: number;
  readonly coreStartTime: string | null;
  readonly miraHome?: string;
  readonly childPid?: number;
  readonly childStartTime?: string | null;
  readonly holder: HeavyTaskHolder;
  readonly createdAt: number;
}

interface AdmitLockPayload {
  readonly pid: number;
  readonly startTime: string | null;
  readonly nonce: string;
  readonly createdAt: number;
}

interface WaiterEntry {
  readonly sessionId: string;
  readonly command: string;
  readonly truncatedCommand: string;
  readonly cwd: string;
  readonly since: number;
  readonly onWait?: (info: HeavyTaskWaitInfo | null) => void;
  readonly signal?: AbortSignal;
  readonly abortListener?: () => void;
  readonly resolve: (lease: HeavyTaskLease) => void;
  readonly reject: (err: Error) => void;
  lastWaitFingerprint?: string;
  settled: boolean;
}

interface LocalLeaseEntry {
  readonly token: string;
  readonly filePath: string;
  record: SlotRecordFile;
  released: boolean;
}

function createAbortError(message = "Aborted while waiting for heavy-task slot"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function sanitizeUserTag(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  return cleaned || "user";
}

function normalizeHomeId(raw: string): string {
  const resolved = path.resolve(raw);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function sanitizeTokenForFilename(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) return null;
  return trimmed;
}

export function truncateHeavyCommand(command: string): string {
  const collapsed = command.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_HEAVY_COMMAND_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_HEAVY_COMMAND_CHARS - 1)}…`;
}

/**
 * Default machine-wide slot directory shared by every Mira Core instance
 * (production and dev `MIRA_HOME` alike), scoped per OS user.
 */
export function defaultHeavySlotsDir(): string {
  const envOverride = process.env.MIRA_HEAVY_SLOTS_DIR?.trim();
  if (envOverride) {
    return envOverride;
  }
  const baseTmp =
    process.platform !== "win32" && fs.existsSync("/tmp")
      ? "/tmp"
      : os.tmpdir();
  let userScope: string;
  if (typeof process.getuid === "function") {
    userScope = String(process.getuid());
  } else {
    try {
      userScope = sanitizeUserTag(os.userInfo().username);
    } catch {
      userScope = "user";
    }
  }
  return path.join(baseTmp, `mira-heavy-slots-${userScope}`);
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLinuxProcStat(raw: string): ProcessStartTimeProbe {
  const closeParen = raw.lastIndexOf(")");
  if (closeParen === -1) return { state: "unknown" };
  const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
  // Field 3 (index 0 after comm) is state; field 22 (index 19 after comm) is starttime.
  const procState = fields[0];
  const startTicks = fields[19];
  if (procState === "Z" || procState === "X") {
    return { state: "dead" };
  }
  return { state: "alive", startTime: startTicks || null };
}

function defaultProbeProcessStartTime(pid: number): ProcessStartTimeProbe {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { state: "dead" };
  }
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return parseLinuxProcStat(raw);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") {
        return { state: "dead" };
      }
      return { state: "unknown" };
    }
  }
  if (process.platform === "darwin" || process.platform === "freebsd" || process.platform === "openbsd") {
    try {
      const out = execFileSync("ps", ["-o", "state=,lstart=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2_000,
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
      });
      const trimmed = out.trim();
      if (!trimmed) {
        return { state: "dead" };
      }
      const match = /^(\S+)\s+(.+)$/.exec(trimmed);
      if (!match) {
        return { state: "alive", startTime: trimmed };
      }
      const procState = match[1]!;
      const lstart = match[2]!.trim();
      if (procState.startsWith("Z")) {
        return { state: "dead" };
      }
      return { state: "alive", startTime: lstart || null };
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      if (status === 1) {
        return { state: "dead" };
      }
      return { state: "unknown" };
    }
  }
  return { state: "alive", startTime: null };
}

export const defaultProcessInspector: ProcessInspector = {
  isAlive: defaultIsPidAlive,
  probeStartTime: defaultProbeProcessStartTime,
};

let cachedSelfStartTime: string | null | undefined;
function getDefaultSelfStartTime(): string | null {
  if (cachedSelfStartTime !== undefined) {
    return cachedSelfStartTime;
  }
  const probe = defaultProbeProcessStartTime(process.pid);
  cachedSelfStartTime = probe.state === "alive" ? probe.startTime : null;
  return cachedSelfStartTime;
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait for tiny backoff only if SharedArrayBuffer unavailable
    }
  }
}

function normalizeSlotsCount(raw: unknown): number {
  if (typeof raw === "number" && Number.isInteger(raw)) {
    return Math.max(MIN_HEAVY_TASK_SLOTS, Math.min(MAX_HEAVY_TASK_SLOTS, raw));
  }
  return DEFAULT_HEAVY_TASK_SLOTS;
}

function normalizeStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item);
    }
  }
  return out;
}

function createNoopLease(token: string): HeavyTaskLease {
  return {
    token,
    attachPid() {},
    release() {},
  };
}

function parseSlotRecord(raw: string): SlotRecordFile | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SlotRecordFile>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.token !== "string" ||
      !parsed.token ||
      typeof parsed.corePid !== "number" ||
      !Number.isInteger(parsed.corePid) ||
      parsed.corePid <= 0 ||
      !parsed.holder ||
      typeof parsed.holder !== "object" ||
      typeof parsed.holder.command !== "string" ||
      typeof parsed.holder.since !== "number"
    ) {
      return null;
    }
    return {
      version: 1,
      token: parsed.token,
      corePid: parsed.corePid,
      coreStartTime:
        typeof parsed.coreStartTime === "string" ? parsed.coreStartTime : null,
      ...(typeof parsed.miraHome === "string" && parsed.miraHome.length > 0
        ? { miraHome: parsed.miraHome }
        : {}),
      ...(typeof parsed.childPid === "number" &&
      Number.isInteger(parsed.childPid) &&
      parsed.childPid > 0
        ? { childPid: parsed.childPid }
        : {}),
      ...(typeof parsed.childStartTime === "string"
        ? { childStartTime: parsed.childStartTime }
        : parsed.childStartTime === null
          ? { childStartTime: null }
          : {}),
      holder: {
        ...(typeof parsed.holder.sessionId === "string"
          ? { sessionId: parsed.holder.sessionId }
          : {}),
        ...(typeof parsed.holder.sessionTitle === "string"
          ? { sessionTitle: parsed.holder.sessionTitle }
          : {}),
        ...(typeof parsed.holder.projectName === "string"
          ? { projectName: parsed.holder.projectName }
          : {}),
        command: truncateHeavyCommand(parsed.holder.command),
        since: parsed.holder.since,
        ...(typeof parsed.holder.pid === "number"
          ? { pid: parsed.holder.pid }
          : {}),
      },
      createdAt:
        typeof parsed.createdAt === "number"
          ? parsed.createdAt
          : parsed.holder.since,
    };
  } catch {
    return null;
  }
}

function parseAdmitLock(raw: string): AdmitLockPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<AdmitLockPayload>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.nonce !== "string" ||
      !parsed.nonce
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      startTime: typeof parsed.startTime === "string" ? parsed.startTime : null,
      nonce: parsed.nonce,
      createdAt:
        typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function fingerprintWaitInfo(info: HeavyTaskWaitInfo): string {
  return JSON.stringify(info);
}

function fingerprintSnapshot(snap: HeavyTaskStatusSnapshot): string {
  return JSON.stringify(snap);
}

/**
 * Coordinates machine-wide shared execution slots for heavy commands (builds,
 * tests, full static checks) across all Mira Core instances belonging to the
 * current OS user.
 */
export class HeavyTaskService {
  private readonly kernel?: Kernel;
  private readonly slotDir: string;
  private readonly miraHome: string;
  private readonly pollIntervalMs: number;
  private readonly emitThrottleMs: number;
  private readonly getConfigOverride?: (
    cwd?: string,
  ) => Partial<HeavyTasksResolvedConfig>;
  private readonly processInspector: ProcessInspector;
  private readonly hasCustomProcessInspector: boolean;
  private readonly warnFn: (message: string) => void;
  private readonly resolveHolderMetaOverride?: (
    sessionId: string,
    cwd: string,
  ) => { readonly sessionTitle?: string; readonly projectName?: string };

  private readonly localLeases = new Map<string, LocalLeaseEntry>();
  private readonly waitQueue: WaiterEntry[] = [];
  private readonly warnedKeys = new Set<string>();
  private readonly startTimeCache = new Map<
    number,
    { readonly at: number; readonly probe: ProcessStartTimeProbe }
  >();

  private pollTimer?: ReturnType<typeof setInterval>;
  private emitTimer?: ReturnType<typeof setTimeout>;
  private emitPending = false;
  private lastEmitAt = 0;
  private lastEmittedFingerprint?: string;
  private draining = false;
  private drainAgain = false;
  private disposed = false;
  private configUnsub?: Unsubscribe;

  constructor(options: HeavyTaskServiceOptions = {}) {
    this.kernel = options.kernel;
    this.slotDir = options.slotDir ?? defaultHeavySlotsDir();
    const configStorePath =
      options.kernel?.services.tryGet<MiraConfigStore>("mira.config.store")
        ?.filePath;
    this.miraHome = normalizeHomeId(
      options.miraHome ??
        (configStorePath ? path.dirname(configStorePath) : resolveMiraHomeDir()),
    );
    this.pollIntervalMs = Math.max(
      10,
      Math.floor(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    this.emitThrottleMs = Math.max(
      0,
      Math.floor(options.emitThrottleMs ?? DEFAULT_EMIT_THROTTLE_MS),
    );
    this.getConfigOverride = options.getConfig;
    this.hasCustomProcessInspector = Boolean(options.processInspector);
    this.processInspector = options.processInspector ?? defaultProcessInspector;
    this.warnFn =
      options.warn ?? ((msg) => console.warn(`[heavy-tasks] ${msg}`));
    this.resolveHolderMetaOverride = options.resolveHolderMeta;

    if (this.kernel) {
      this.configUnsub = this.kernel.events.on("config.updated", () => {
        if (this.disposed) return;
        this.drainWaitQueue();
        this.scheduleChangedEvent();
      });
    }
  }

  getSlotDir(): string {
    return this.slotDir;
  }

  private warnOnce(key: string, message: string): void {
    if (this.warnedKeys.has(key)) return;
    this.warnedKeys.add(key);
    try {
      this.warnFn(message);
    } catch {
      // never fail on warning output
    }
  }

  private getSelfStartTime(): string | null {
    if (!this.hasCustomProcessInspector) {
      return getDefaultSelfStartTime();
    }
    const probe = this.processInspector.probeStartTime(process.pid);
    return probe.state === "alive" ? probe.startTime : null;
  }

  private getEffectiveHeavyConfig(cwd?: string): HeavyTasksResolvedConfig {
    if (this.getConfigOverride) {
      const raw = this.getConfigOverride(cwd);
      return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
        slots: normalizeSlotsCount(raw.slots),
        patterns: normalizeStringArray(raw.patterns),
        exclude: normalizeStringArray(raw.exclude),
      };
    }

    const cfgSvc =
      this.kernel?.services.tryGet<LayeredConfigService>("config.layered");
    if (!cfgSvc) {
      return {
        enabled: true,
        slots: DEFAULT_HEAVY_TASK_SLOTS,
        patterns: [],
        exclude: [],
      };
    }
    try {
      const ht = cfgSvc.getEffectiveConfig(cwd).heavyTasks;
      return {
        enabled: typeof ht?.enabled === "boolean" ? ht.enabled : true,
        slots: normalizeSlotsCount(ht?.slots),
        patterns: normalizeStringArray(ht?.patterns),
        exclude: normalizeStringArray(ht?.exclude),
      };
    } catch {
      return {
        enabled: true,
        slots: DEFAULT_HEAVY_TASK_SLOTS,
        patterns: [],
        exclude: [],
      };
    }
  }

  classify(command: string, cwd: string): boolean {
    const cfg = this.getEffectiveHeavyConfig(cwd);
    if (!cfg.enabled) {
      return false;
    }
    return classifyHeavyCommand(command, {
      patterns: cfg.patterns,
      exclude: cfg.exclude,
      onInvalidPattern: (pattern, error) => {
        this.warnOnce(
          `invalid-regex:${pattern}`,
          `Ignoring invalid heavyTasks regex "${pattern}": ${error}`,
        );
      },
    });
  }

  /**
   * Returns `true` when `token` currently corresponds to an active, non-stale
   * slot record (either in this Core or in the shared slot directory).
   */
  isTokenHeld(token: string): boolean {
    const clean = sanitizeTokenForFilename(token);
    if (!clean) return false;
    const local = this.localLeases.get(clean);
    if (local && !local.released) {
      return true;
    }
    const filePath = path.join(
      this.slotDir,
      `${SLOT_FILE_PREFIX}${clean}${SLOT_FILE_SUFFIX}`,
    );
    try {
      if (!fs.existsSync(filePath)) return false;
      const raw = fs.readFileSync(filePath, "utf8");
      const rec = parseSlotRecord(raw);
      if (!rec || rec.token !== clean) return false;
      if (this.isRecordStale(rec)) {
        this.reclaimStaleSlotFile(`${SLOT_FILE_PREFIX}${clean}${SLOT_FILE_SUFFIX}`);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  acquire(opts: HeavyTaskAcquireOptions): Promise<HeavyTaskLease> {
    if (opts.parentToken && this.isTokenHeld(opts.parentToken)) {
      return Promise.resolve(createNoopLease(opts.parentToken));
    }

    const cfg = this.getEffectiveHeavyConfig(opts.cwd);
    if (!cfg.enabled) {
      return Promise.resolve(createNoopLease(""));
    }

    if (opts.signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const truncatedCommand = truncateHeavyCommand(opts.command);

    // Preserve strict FIFO inside this Core: if anyone is already queued,
    // enqueue behind them instead of cutting in line.
    let initialHolders: HeavyTaskHolder[] | undefined;
    if (this.waitQueue.length === 0) {
      const immediate = this.tryClaimSlot(
        opts.sessionId,
        truncatedCommand,
        opts.cwd,
        cfg.slots,
      );
      if (immediate.kind === "claimed") {
        this.scheduleChangedEvent();
        return Promise.resolve(immediate.lease);
      }
      if (immediate.kind === "fail_open") {
        return Promise.resolve(createNoopLease(""));
      }
      initialHolders = immediate.holders;
    }

    return new Promise<HeavyTaskLease>((resolve, reject) => {
      const since = Date.now();
      const entry: WaiterEntry = {
        sessionId: opts.sessionId,
        command: opts.command,
        truncatedCommand,
        cwd: opts.cwd,
        since,
        onWait: opts.onWait,
        signal: opts.signal,
        resolve,
        reject,
        settled: false,
      };

      if (opts.signal) {
        const onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          const idx = this.waitQueue.indexOf(entry);
          if (idx !== -1) {
            this.waitQueue.splice(idx, 1);
          }
          try {
            entry.onWait?.(null);
          } catch {
            // isolate callback error
          }
          if (this.waitQueue.length === 0) {
            this.stopPoller();
          } else {
            this.notifyWaitersOfLatestState();
          }
          this.scheduleChangedEvent();
          reject(createAbortError());
        };
        (entry as { abortListener?: () => void }).abortListener = onAbort;
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      const ahead = this.waitQueue.length;
      this.waitQueue.push(entry);

      const holders = initialHolders ?? this.scanSlotRecordsSafe().holders;
      const info = this.buildWaitInfo(entry, ahead, cfg.slots, holders);
      entry.lastWaitFingerprint = fingerprintWaitInfo(info);
      try {
        entry.onWait?.(info);
      } catch {
        // isolate callback error
      }

      this.ensurePollerRunning();
      this.scheduleChangedEvent(holders);
    });
  }

  snapshot(): HeavyTaskStatusSnapshot {
    const scan = this.scanSlotRecordsSafe();
    return this.buildSnapshot(scan.holders);
  }

  private buildSnapshot(holders: readonly HeavyTaskHolder[]): HeavyTaskStatusSnapshot {
    const cfg = this.getEffectiveHeavyConfig();
    const holdersCopy = [...holders];
    const waiting: HeavyTaskWaitingEntry[] = this.waitQueue.map((w, idx) => ({
      sessionId: w.sessionId,
      command: w.truncatedCommand,
      wait: this.buildWaitInfo(w, idx, cfg.slots, holdersCopy),
    }));
    return {
      enabled: cfg.enabled,
      limit: cfg.slots,
      holders: holdersCopy,
      waiting,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.configUnsub?.();
    this.configUnsub = undefined;
    this.stopPoller();
    if (this.emitTimer !== undefined) {
      clearTimeout(this.emitTimer);
      this.emitTimer = undefined;
    }
    this.emitPending = false;

    const pending = this.waitQueue.splice(0, this.waitQueue.length);
    for (const waiter of pending) {
      if (waiter.settled) continue;
      waiter.settled = true;
      if (waiter.signal && waiter.abortListener) {
        waiter.signal.removeEventListener("abort", waiter.abortListener);
      }
      try {
        waiter.onWait?.(null);
      } catch {
        // ignore
      }
      waiter.reject(createAbortError("HeavyTaskService disposed"));
    }

    for (const entry of [...this.localLeases.values()]) {
      this.releaseLocalLease(entry, false);
    }
    this.localLeases.clear();
  }

  private buildWaitInfo(
    waiter: WaiterEntry,
    ahead: number,
    limit: number,
    holders: readonly HeavyTaskHolder[],
  ): HeavyTaskWaitInfo {
    return {
      reason: "heavy_slot",
      since: waiter.since,
      limit,
      ahead,
      holders,
    };
  }

  private resolveHolderMeta(
    sessionId: string,
    cwd: string,
  ): { readonly sessionTitle?: string; readonly projectName?: string } {
    if (this.resolveHolderMetaOverride) {
      return this.resolveHolderMetaOverride(sessionId, cwd);
    }
    let sessionTitle: string | undefined;
    if (sessionId && sessionId !== "default") {
      try {
        const sessions = this.kernel?.services.tryGet<{
          getSession?(id: string): { readonly title?: string } | undefined;
        }>("sessions");
        const title = sessions?.getSession?.(sessionId)?.title?.trim();
        if (title) sessionTitle = title;
      } catch {
        // ignore metadata lookup failure
      }
    }
    let projectName: string | undefined;
    if (cwd) {
      try {
        const canonical = resolveCanonicalProjectRoot(cwd);
        const base = path.basename(canonical || cwd).trim();
        if (base) projectName = base;
      } catch {
        const base = path.basename(cwd).trim();
        if (base) projectName = base;
      }
    }
    return {
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(projectName ? { projectName } : {}),
    };
  }

  private isProcessAlive(pid: number, expectedStartTime: string | null): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    if (pid === process.pid && !this.hasCustomProcessInspector) {
      const selfStart = this.getSelfStartTime();
      if (expectedStartTime !== null && selfStart !== null) {
        return expectedStartTime === selfStart;
      }
      return true;
    }
    if (!this.processInspector.isAlive(pid)) {
      this.startTimeCache.delete(pid);
      return false;
    }
    if (expectedStartTime === null) {
      return true;
    }
    const probe = this.probeStartTimeCached(pid);
    if (probe.state === "dead") {
      return false;
    }
    if (probe.state === "alive" && probe.startTime !== null) {
      return probe.startTime === expectedStartTime;
    }
    return true;
  }

  private probeStartTimeCached(pid: number): ProcessStartTimeProbe {
    if (this.hasCustomProcessInspector) {
      return this.processInspector.probeStartTime(pid);
    }
    const now = Date.now();
    const cached = this.startTimeCache.get(pid);
    if (cached && now - cached.at < START_TIME_CACHE_TTL_MS) {
      return cached.probe;
    }
    const probe = this.processInspector.probeStartTime(pid);
    if (probe.state === "alive") {
      this.startTimeCache.set(pid, { at: now, probe });
      if (this.startTimeCache.size > 256) {
        const oldest = this.startTimeCache.keys().next().value;
        if (oldest !== undefined) this.startTimeCache.delete(oldest);
      }
    } else {
      this.startTimeCache.delete(pid);
    }
    return probe;
  }

  /**
   * A record is stale when its owning Core process is dead AND either no child
   * command was attached or the attached child process has also exited.
   */
  private isRecordStale(record: SlotRecordFile): boolean {
    if (this.isProcessAlive(record.corePid, record.coreStartTime)) {
      return false;
    }
    if (typeof record.childPid === "number" && record.childPid > 0) {
      if (
        this.isProcessAlive(record.childPid, record.childStartTime ?? null)
      ) {
        return false;
      }
    }
    return true;
  }

  private ensureSlotDir(): boolean {
    try {
      fs.mkdirSync(this.slotDir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(this.slotDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        this.warnOnce(
          "fs-error",
          `Heavy-task slot directory "${this.slotDir}" is not a real directory; failing open.`,
        );
        return false;
      }
      if (
        typeof process.getuid === "function" &&
        stat.uid !== process.getuid()
      ) {
        this.warnOnce(
          "fs-error",
          `Heavy-task slot directory "${this.slotDir}" is not owned by the current user; failing open.`,
        );
        return false;
      }
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
        try {
          fs.chmodSync(this.slotDir, 0o700);
        } catch {
          // best effort
        }
      }
      fs.accessSync(this.slotDir, fs.constants.R_OK | fs.constants.W_OK);
      return true;
    } catch (err) {
      this.warnOnce(
        "fs-error",
        `Heavy-task slot directory "${this.slotDir}" is unavailable (${err instanceof Error ? err.message : String(err)}); failing open.`,
      );
      return false;
    }
  }

  private atomicWriteAndLink(targetName: string, content: string): boolean {
    const tmpPath = path.join(
      this.slotDir,
      `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
    );
    const targetPath = path.join(this.slotDir, targetName);
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    try {
      fs.linkSync(tmpPath, targetPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw err;
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Race-free removal of a stale token record. Because each record is named
   * after its unique token (`slot-<token>.json`), `rename` succeeds for at most
   * one reclaimer and can never touch a fresh claim (which uses a new token).
   */
  private reclaimStaleSlotFile(fileName: string): boolean {
    const srcPath = path.join(this.slotDir, fileName);
    const reclaimPath = path.join(
      this.slotDir,
      `.reclaim-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
    );
    try {
      fs.renameSync(srcPath, reclaimPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return false;
      }
      throw err;
    }
    try {
      fs.unlinkSync(reclaimPath);
    } catch {
      // Slot record is already removed from `slot-*.json`; stray `.reclaim-*` will be GC'd.
    }
    return true;
  }

  private tryReclaimStaleAdmitLock(lock: AdmitLockPayload): void {
    const markerName = `.admit-reclaim-${sanitizeTokenForFilename(lock.nonce) ?? "invalid"}`;
    const markerPath = path.join(this.slotDir, markerName);
    const markerPayload = JSON.stringify({
      pid: process.pid,
      startTime: this.getSelfStartTime(),
      createdAt: Date.now(),
    });

    let wonMarker = false;
    try {
      wonMarker = this.atomicWriteAndLink(markerName, markerPayload);
    } catch {
      return;
    }

    if (!wonMarker) {
      // If a previous reclaimer crashed holding the marker, recover once its PID is dead.
      try {
        const raw = fs.readFileSync(markerPath, "utf8");
        const parsed = JSON.parse(raw) as {
          pid?: unknown;
          startTime?: unknown;
          createdAt?: unknown;
        };
        const markerDead =
          typeof parsed.pid !== "number" ||
          !this.isProcessAlive(
            parsed.pid,
            typeof parsed.startTime === "string" ? parsed.startTime : null,
          ) ||
          (typeof parsed.createdAt === "number" &&
            Date.now() - parsed.createdAt > ADMIT_LOCK_STALE_MS);
        if (markerDead) {
          fs.unlinkSync(markerPath);
        }
      } catch {
        // ignore race
      }
      return;
    }

    try {
      const lockPath = path.join(this.slotDir, ADMIT_LOCK_FILE);
      try {
        const currentRaw = fs.readFileSync(lockPath, "utf8");
        const current = parseAdmitLock(currentRaw);
        if (!current || current.nonce === lock.nonce) {
          fs.unlinkSync(lockPath);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          // ignore
        }
      }
    } finally {
      try {
        fs.unlinkSync(markerPath);
      } catch {
        // ignore
      }
    }
  }

  private withAdmitLock<T>(
    fn: () => T,
  ): { readonly status: "ok"; readonly value: T } | { readonly status: "busy" } {
    const nonce = crypto.randomBytes(10).toString("hex");
    const payload = JSON.stringify({
      pid: process.pid,
      startTime: this.getSelfStartTime(),
      nonce,
      createdAt: Date.now(),
    } satisfies AdmitLockPayload);
    const lockPath = path.join(this.slotDir, ADMIT_LOCK_FILE);

    let acquired = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (this.atomicWriteAndLink(ADMIT_LOCK_FILE, payload)) {
        acquired = true;
        break;
      }

      // Inspect existing lock for stale owner.
      try {
        const raw = fs.readFileSync(lockPath, "utf8");
        const existing = parseAdmitLock(raw);
        if (!existing) {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 5_000) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // ignore
            }
          }
        } else {
          const ownerAlive = this.isProcessAlive(
            existing.pid,
            existing.startTime,
          );
          const expired = Date.now() - existing.createdAt > ADMIT_LOCK_STALE_MS;
          if (!ownerAlive || expired) {
            this.tryReclaimStaleAdmitLock(existing);
            continue;
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
      }

      sleepSyncMs(5 + Math.floor(Math.random() * 6));
    }

    if (!acquired) {
      return { status: "busy" };
    }

    try {
      return { status: "ok", value: fn() };
    } finally {
      try {
        const currentRaw = fs.readFileSync(lockPath, "utf8");
        const current = parseAdmitLock(currentRaw);
        if (current?.nonce === nonce) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // ignore
      }
    }
  }

  private scanSlotRecordsLocked(): {
    readonly records: SlotRecordFile[];
    readonly holders: HeavyTaskHolder[];
  } {
    const now = Date.now();
    const entries = fs.readdirSync(this.slotDir);
    const liveRecords: SlotRecordFile[] = [];

    for (const name of entries) {
      if (
        name.startsWith(".tmp-") ||
        name.startsWith(".reclaim-") ||
        name.startsWith(".admit-reclaim-")
      ) {
        try {
          const stat = fs.statSync(path.join(this.slotDir, name));
          if (now - stat.mtimeMs > TEMP_FILE_GC_AGE_MS) {
            fs.unlinkSync(path.join(this.slotDir, name));
          }
        } catch {
          // ignore
        }
        continue;
      }

      if (!name.startsWith(SLOT_FILE_PREFIX) || !name.endsWith(SLOT_FILE_SUFFIX)) {
        continue;
      }

      const fullPath = path.join(this.slotDir, name);
      let raw: string;
      try {
        raw = fs.readFileSync(fullPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw err;
      }

      const rec = parseSlotRecord(raw);
      if (!rec) {
        // Corrupt file (not a valid atomic record): reclaim if older than 5s.
        try {
          const stat = fs.statSync(fullPath);
          if (now - stat.mtimeMs > 5_000) {
            this.reclaimStaleSlotFile(name);
          }
        } catch {
          // ignore
        }
        continue;
      }

      if (this.isRecordStale(rec)) {
        try {
          this.reclaimStaleSlotFile(name);
        } catch {
          // ignore best-effort reclaim failure
        }
        continue;
      }

      liveRecords.push(rec);
    }

    liveRecords.sort((a, b) => a.holder.since - b.holder.since);
    return {
      records: liveRecords,
      holders: liveRecords.map((r) => this.projectHolder(r)),
    };
  }

  private projectHolder(record: SlotRecordFile): HeavyTaskHolder {
    const sameHome =
      typeof record.miraHome === "string" && record.miraHome === this.miraHome;
    if (sameHome || record.holder.sessionId === undefined) {
      return record.holder;
    }
    const { sessionId: _omitted, ...rest } = record.holder;
    return rest;
  }

  private scanSlotRecordsSafe(): {
    readonly holders: HeavyTaskHolder[];
    readonly ok: boolean;
  } {
    if (!fs.existsSync(this.slotDir)) {
      const localHolders = [...this.localLeases.values()]
        .filter((e) => !e.released)
        .map((e) => e.record.holder)
        .sort((a, b) => a.since - b.since);
      return { holders: localHolders, ok: true };
    }
    try {
      const res = this.scanSlotRecordsLocked();
      return { holders: res.holders, ok: true };
    } catch (err) {
      this.warnOnce(
        "fs-error",
        `Failed to scan heavy-task slot directory "${this.slotDir}" (${err instanceof Error ? err.message : String(err)}); failing open.`,
      );
      const localHolders = [...this.localLeases.values()]
        .filter((e) => !e.released)
        .map((e) => e.record.holder)
        .sort((a, b) => a.since - b.since);
      return { holders: localHolders, ok: false };
    }
  }

  private tryClaimSlot(
    sessionId: string,
    truncatedCommand: string,
    cwd: string,
    limit: number,
  ):
    | { readonly kind: "claimed"; readonly lease: HeavyTaskLease }
    | { readonly kind: "full"; readonly holders: HeavyTaskHolder[] }
    | { readonly kind: "fail_open" } {
    if (!this.ensureSlotDir()) {
      return { kind: "fail_open" };
    }

    try {
      // Fast unlocked check first: when all slots are already full, avoid
      // acquiring `.admit.lock` and return the single directory scan's holders.
      const preScan = this.scanSlotRecordsLocked();
      if (preScan.records.length >= limit) {
        return { kind: "full", holders: preScan.holders };
      }

      const lockRes = this.withAdmitLock(() => {
        const scanned = this.scanSlotRecordsLocked();
        if (scanned.records.length >= limit) {
          return { kind: "full" as const, holders: scanned.holders };
        }

        const token = crypto.randomBytes(12).toString("hex");
        const now = Date.now();
        const meta = this.resolveHolderMeta(sessionId, cwd);
        const holder: HeavyTaskHolder = {
          ...(sessionId && sessionId !== "default" ? { sessionId } : {}),
          ...(meta.sessionTitle ? { sessionTitle: meta.sessionTitle } : {}),
          ...(meta.projectName ? { projectName: meta.projectName } : {}),
          command: truncatedCommand,
          since: now,
        };
        const record: SlotRecordFile = {
          version: 1,
          token,
          corePid: process.pid,
          coreStartTime: this.getSelfStartTime(),
          miraHome: this.miraHome,
          holder,
          createdAt: now,
        };
        const fileName = `${SLOT_FILE_PREFIX}${token}${SLOT_FILE_SUFFIX}`;
        const created = this.atomicWriteAndLink(
          fileName,
          JSON.stringify(record),
        );
        if (!created) {
          return { kind: "full" as const, holders: scanned.holders };
        }

        const entry: LocalLeaseEntry = {
          token,
          filePath: path.join(this.slotDir, fileName),
          record,
          released: false,
        };
        this.localLeases.set(token, entry);
        return { kind: "claimed" as const, lease: this.wrapLocalLease(entry) };
      });

      if (lockRes.status === "busy") {
        const scan = this.scanSlotRecordsSafe();
        return { kind: "full", holders: scan.holders };
      }
      return lockRes.value;
    } catch (err) {
      this.warnOnce(
        "fs-error",
        `Heavy-task slot filesystem error in "${this.slotDir}" (${err instanceof Error ? err.message : String(err)}); failing open.`,
      );
      return { kind: "fail_open" };
    }
  }

  private wrapLocalLease(entry: LocalLeaseEntry): HeavyTaskLease {
    return {
      token: entry.token,
      attachPid: (pid: number) => {
        if (entry.released || !Number.isInteger(pid) || pid <= 0) return;
        const probe = this.processInspector.probeStartTime(pid);
        const childStartTime = probe.state === "alive" ? probe.startTime : null;
        const updated: SlotRecordFile = {
          ...entry.record,
          childPid: pid,
          childStartTime,
          holder: {
            ...entry.record.holder,
            pid,
          },
        };
        entry.record = updated;
        const tmpPath = path.join(
          this.slotDir,
          `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
        );
        try {
          fs.writeFileSync(tmpPath, JSON.stringify(updated), {
            encoding: "utf8",
            mode: 0o600,
          });
          if (!entry.released && fs.existsSync(entry.filePath)) {
            fs.renameSync(tmpPath, entry.filePath);
          }
        } catch {
          // Best-effort metadata update; slot remains held.
        } finally {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // ignore
          }
        }
        // Keep in-flight waiters / observers updated with the holder PID.
        this.notifyWaitersOfLatestState();
        this.scheduleChangedEvent();
      },
      release: () => {
        this.releaseLocalLease(entry, true);
      },
    };
  }

  private releaseLocalLease(
    entry: LocalLeaseEntry,
    triggerQueue: boolean,
  ): void {
    if (entry.released) return;
    entry.released = true;
    this.localLeases.delete(entry.token);
    try {
      fs.unlinkSync(entry.filePath);
    } catch {
      // Already removed or dir unavailable
    }
    if (triggerQueue && !this.disposed) {
      this.drainWaitQueue();
      this.scheduleChangedEvent();
    }
  }

  private ensurePollerRunning(): void {
    if (this.pollTimer !== undefined || this.disposed) return;
    this.pollTimer = setInterval(() => {
      if (this.disposed || this.waitQueue.length === 0) {
        this.stopPoller();
        return;
      }
      this.drainWaitQueue();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopPoller(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private drainWaitQueue(): void {
    if (this.disposed) return;
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainAgain = false;
        let stateChanged = false;
        let latestHolders: HeavyTaskHolder[] | undefined;

        while (this.waitQueue.length > 0) {
          const head = this.waitQueue[0]!;
          if (head.settled) {
            this.waitQueue.shift();
            continue;
          }
          const cfg = this.getEffectiveHeavyConfig(head.cwd);
          if (!cfg.enabled) {
            this.waitQueue.shift();
            this.settleWaiter(head, createNoopLease(""));
            stateChanged = true;
            latestHolders = undefined;
            continue;
          }
          const claimed = this.tryClaimSlot(
            head.sessionId,
            head.truncatedCommand,
            head.cwd,
            cfg.slots,
          );
          if (claimed.kind === "claimed") {
            this.waitQueue.shift();
            this.settleWaiter(head, claimed.lease);
            stateChanged = true;
            latestHolders = undefined;
            continue;
          }
          if (claimed.kind === "fail_open") {
            this.waitQueue.shift();
            this.settleWaiter(head, createNoopLease(""));
            stateChanged = true;
            latestHolders = undefined;
            continue;
          }
          // Full: strict FIFO — stop checking later waiters and reuse this scan's holders.
          latestHolders = claimed.holders;
          break;
        }

        let waitersChanged = false;
        if (this.waitQueue.length === 0) {
          this.stopPoller();
        } else {
          waitersChanged = this.notifyWaitersOfLatestState(latestHolders);
        }

        if (stateChanged || waitersChanged) {
          this.scheduleChangedEvent(latestHolders);
        }
      } while (this.drainAgain && !this.disposed);
    } finally {
      this.draining = false;
    }
  }

  private settleWaiter(waiter: WaiterEntry, lease: HeavyTaskLease): void {
    waiter.settled = true;
    if (waiter.signal && waiter.abortListener) {
      waiter.signal.removeEventListener("abort", waiter.abortListener);
    }
    try {
      waiter.onWait?.(null);
    } catch {
      // isolate callback error
    }
    waiter.resolve(lease);
  }

  private notifyWaitersOfLatestState(
    preScannedHolders?: readonly HeavyTaskHolder[],
  ): boolean {
    if (this.waitQueue.length === 0) return false;
    const cfg = this.getEffectiveHeavyConfig();
    const holders = preScannedHolders ?? this.scanSlotRecordsSafe().holders;
    let anyChanged = false;
    for (let i = 0; i < this.waitQueue.length; i++) {
      const waiter = this.waitQueue[i]!;
      if (waiter.settled) continue;
      const info = this.buildWaitInfo(waiter, i, cfg.slots, holders);
      const fp = fingerprintWaitInfo(info);
      if (fp !== waiter.lastWaitFingerprint) {
        waiter.lastWaitFingerprint = fp;
        anyChanged = true;
        try {
          waiter.onWait?.(info);
        } catch {
          // isolate callback error
        }
      }
    }
    return anyChanged;
  }

  private scheduleChangedEvent(
    preScannedHolders?: readonly HeavyTaskHolder[],
  ): void {
    if (!this.kernel || this.disposed) return;
    if (this.emitThrottleMs <= 0) {
      this.emitChangedIfModified(preScannedHolders);
      return;
    }
    const now = Date.now();
    const elapsed = now - this.lastEmitAt;
    if (this.emitTimer === undefined && elapsed >= this.emitThrottleMs) {
      this.emitChangedIfModified(preScannedHolders);
      return;
    }
    this.emitPending = true;
    if (this.emitTimer === undefined) {
      const delay = Math.max(0, this.emitThrottleMs - elapsed);
      this.emitTimer = setTimeout(() => {
        this.emitTimer = undefined;
        if (this.emitPending && !this.disposed) {
          this.emitPending = false;
          this.emitChangedIfModified();
        }
      }, delay);
      this.emitTimer.unref?.();
    }
  }

  private emitChangedIfModified(
    preScannedHolders?: readonly HeavyTaskHolder[],
  ): void {
    if (!this.kernel || this.disposed) return;
    const snap = preScannedHolders
      ? this.buildSnapshot(preScannedHolders)
      : this.snapshot();
    const fp = fingerprintSnapshot(snap);
    if (fp === this.lastEmittedFingerprint) {
      return;
    }
    this.lastEmittedFingerprint = fp;
    this.lastEmitAt = Date.now();
    this.kernel.events.emit(HEAVY_TASKS_CHANGED_TOPIC, snap);
  }
}
