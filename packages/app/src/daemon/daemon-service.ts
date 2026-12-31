import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { ServiceSupervisor } from "@mira/supervisor-api";
import type {
  DaemonMode,
  DaemonRestartResult,
  DaemonRollbackResult,
  DaemonStatus,
  DaemonUpgradeResult,
  DaemonVersionsResult,
} from "@mira/ui-api";
import { resolveMiraProductVersionFromEnv } from "@mira/model-api";
import {
  NOTIFICATION_SERVICE_NAME,
  type NotificationService,
} from "../notification-service.ts";
import {
  POWER_CHANGED_TOPIC,
  type PowerService,
} from "../power/power-service.ts";
import {
  SESSION_ACTIVITY_TOPIC,
  SESSION_QUEUE_UPDATED_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionService,
} from "../session-service.ts";
import {
  CORE_BINARY_FILENAME,
  atomicPointVersionSymlink,
  clearPendingUpgradeFiles,
  computeFileSha256Short,
  consumeRollbackNotice,
  coreCurrentBinaryPath,
  coreCurrentLinkPath,
  coreEntryPath,
  corePreviousBinaryPath,
  corePreviousLinkPath,
  coreVersionsDir,
  pendingUpgradeFilePath,
  pruneVersionDirectories,
  readPendingUpgrade,
  readVersionsSnapshot,
  resolveUpgradeSourceBinary,
  resolveVersionSymlinkId,
  sanitizeVersionToken,
  stageCoreBinary,
  toPublicPendingUpgradeInfo,
  upgradeAttemptsFilePath,
  writeJsonAtomic,
  type PendingUpgradeRecord,
  type StoredVersionManifest,
} from "./version-layout.ts";

declare const __MIRA_BUILD_VERSION__: string | undefined;
declare const __MIRA_BUILD_COMMIT__: string | undefined;

/**
 * Copy the `desktop-dist/` front-end bundle sitting next to a Core binary into a
 * staged version directory so `/app/*` keeps serving the matching UI after upgrade.
 */
function copySiblingDesktopDist(binaryPath: string, stagingDir: string): void {
  const src = path.join(path.dirname(binaryPath), "desktop-dist");
  try {
    if (!fs.statSync(src).isDirectory()) return;
  } catch {
    return;
  }
  fs.cpSync(src, path.join(stagingDir, "desktop-dist"), { recursive: true });
}

export const DAEMON_SERVICE_NAME = "daemon";
export const DAEMON_CHANGED_TOPIC = "daemon.changed";
export const DEFAULT_DAEMON_IDLE_WAIT_TIMEOUT_MS = 30 * 60_000;
/**
 * Upgrade drain deadline: after it, cut over and let interrupted turns auto-resume. Short, because
 * new messages are held meanwhile; it only lets turns that are about to end finish cleanly.
 */
export const DEFAULT_DAEMON_DRAIN_TIMEOUT_MS = 10_000;
/** Commands running at least this long are worth waiting for; younger ones are cheap to rerun. */
export const DAEMON_LONG_COMMAND_MS = 30_000;
/** Longest an upgrade waits for running commands. New turns still start meanwhile. */
export const DAEMON_COMMAND_WAIT_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_DAEMON_CONFIRM_SECONDS = 60;
export const DEFAULT_DAEMON_KEEP_VERSIONS = 3;
export const DEFAULT_MIRA_CORE_VERSION = "0.0.1";

const BUNDLED_CORE_PATTERN = /\.app\/Contents\/MacOS\/mira-core$/i;

const LOG_TRIM_INTERVAL_MS = 60_000;
const LOG_MAX_BYTES = 50 * 1024 * 1024;
const LOG_KEEP_BYTES = 1024 * 1024;

/**
 * Cuts a log over `maxBytes` down to its last `keepBytes`. The file is truncated in place
 * because the service manager keeps it open for appending; replacing it would lose later output.
 */
export function trimLogFile(
  logPath: string,
  maxBytes = LOG_MAX_BYTES,
  keepBytes = LOG_KEEP_BYTES,
): boolean {
  const { size } = fs.statSync(logPath);
  if (size <= maxBytes) return false;
  const tail = Buffer.alloc(Math.min(size, keepBytes));
  const fd = fs.openSync(logPath, "r");
  let read = 0;
  try {
    read = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
  } finally {
    fs.closeSync(fd);
  }
  const firstLineEnd = tail.subarray(0, read).indexOf(0x0a);
  fs.truncateSync(logPath, 0);
  fs.appendFileSync(logPath, tail.subarray(firstLineEnd + 1, read));
  return true;
}

/** Source runs (dev/CLI/tests) read the release version from the desktop package. */
const DESKTOP_PACKAGE_SOURCE_URL = new URL(
  "../../../../apps/desktop/package.json",
  import.meta.url,
);

function readSourceVersion(): string | undefined {
  try {
    const conf = JSON.parse(
      fs.readFileSync(DESKTOP_PACKAGE_SOURCE_URL, "utf8"),
    ) as { version?: unknown };
    if (typeof conf.version === "string" && conf.version.trim().length > 0) {
      return conf.version.trim();
    }
  } catch {
    // Bundled builds carry `__MIRA_BUILD_VERSION__` instead.
  }
  return undefined;
}

export function resolveDefaultCoreVersion(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveMiraProductVersionFromEnv(env, {
    buildVersion:
      typeof __MIRA_BUILD_VERSION__ === "string"
        ? __MIRA_BUILD_VERSION__
        : undefined,
    fallbackVersion: readSourceVersion() ?? DEFAULT_MIRA_CORE_VERSION,
  });
}

export function resolveDefaultCoreCommit(): string | undefined {
  const envVal = process.env.MIRA_CORE_COMMIT?.trim();
  if (envVal) {
    return envVal;
  }
  if (
    typeof __MIRA_BUILD_COMMIT__ === "string" &&
    __MIRA_BUILD_COMMIT__.trim().length > 0
  ) {
    return __MIRA_BUILD_COMMIT__.trim();
  }
  return undefined;
}

export interface DaemonSelfCheckOutput {
  readonly ok: boolean;
  readonly version: string;
  readonly commit?: string;
  readonly error?: string;
  readonly timedOut?: boolean;
}

export type DaemonSelfCheckRunner = (
  stagedBinaryPath: string,
  env: NodeJS.ProcessEnv,
) => Promise<DaemonSelfCheckOutput>;

export interface DaemonClock {
  readonly now: () => number;
  readonly setTimeout: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface DaemonServiceOptions {
  readonly supervisor?: ServiceSupervisor;
  readonly sessions?: SessionService;
  readonly power?: PowerService;
  readonly notifications?: NotificationService;
  /** Defaults to `process.execPath`. */
  readonly execPath?: string;
  /** Optional explicit binary path to seed/install from. */
  readonly binaryPath?: string;
  /** Defaults to `os.homedir()`. */
  readonly homeDir?: string;
  /** Defaults to `process.env.MIRA_HOME` or `~/.mira`. */
  readonly miraHome?: string;
  /** Allows isolated tests with a non-default `miraHome` to exercise `install`/`upgrade`/`rollback`. */
  readonly allowNonDefaultMiraHome?: boolean;
  /** Hosting mode of the current Core process (`launchd` | `sidecar` | `foreground`). */
  readonly mode?: DaemonMode;
  /** True when running inside a one-shot headless CLI fallback rather than a persistent Core server. */
  readonly headless?: boolean;
  /** Core version string. */
  readonly version?: string;
  /** Optional Git short commit SHA baked into this Core build. */
  readonly commit?: string;
  /** ISO timestamp when this Core instance started. */
  readonly startedAt?: string;
  /** Current Core process ID (defaults to `process.pid`). */
  readonly pid?: number;
  /** Default seconds a newly upgraded Core must run healthily before confirming (defaults to 60). */
  readonly defaultConfirmSeconds?: number;
  /** Extra environment variables passed to `supervisor.install` / watchdog. */
  readonly supervisorEnv?: Readonly<Record<string, string>>;
  /** Injectable `--self-check` runner for deterministic unit testing. */
  readonly selfCheckRunner?: DaemonSelfCheckRunner;
  /** Injectable clock for deterministic unit testing. */
  readonly clock?: DaemonClock;
  /** Callback that initiates an orderly shutdown of the current Core server process. */
  readonly requestSelfShutdown?: () => void;
}

export class DaemonError extends Error {}

/** The candidate version did not start correctly; nothing was switched. */
export class DaemonSelfCheckError extends DaemonError {
  readonly timedOut: boolean;

  constructor(result: DaemonSelfCheckOutput) {
    super(`Upgrade self-check failed: ${result.error ?? "candidate binary exited with an error"}`);
    this.timedOut = result.timedOut === true;
  }
}

/** Cold start of a large production instance measured up to ~30s; leave generous headroom. */
const SELF_CHECK_TIMEOUT_MS = 120_000;

/** Names the scratch directory of a `serve --self-check` process. */
export function selfCheckDirPrefix(pid: number): string {
  return `mira-selfcheck-${pid}-`;
}

/** A killed check leaves its copy of the user's data behind. */
function removeSelfCheckDirs(pid: number | undefined): void {
  if (pid === undefined) return;
  const root = os.tmpdir();
  try {
    for (const name of fs.readdirSync(root)) {
      if (name.startsWith(selfCheckDirPrefix(pid))) {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn("[daemon] Could not remove self-check data:", err);
  }
}

export function runSelfCheck(
  stagedBinaryPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = SELF_CHECK_TIMEOUT_MS,
): Promise<DaemonSelfCheckOutput> {
  return new Promise((resolve) => {
    const child = execFile(
      stagedBinaryPath,
      ["serve", "--self-check"],
      { env, encoding: "utf8", timeout: timeoutMs },
      (err, stdout, stderr) => {
        removeSelfCheckDirs(child.pid);
        if (err?.killed) {
          resolve({
            ok: false,
            version: DEFAULT_MIRA_CORE_VERSION,
            timedOut: true,
            error: `did not finish within ${Math.round(timeoutMs / 1000)} seconds`,
          });
          return;
        }
        const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
        for (const rawLine of combined.split(/\r?\n/).reverse()) {
          const line = rawLine.trim();
          if (!line.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(line) as {
              event?: unknown;
              ok?: unknown;
              version?: unknown;
              commit?: unknown;
              error?: unknown;
            };
            if (parsed.event === "core.self_check") {
              if (parsed.ok === true && !err) {
                resolve({
                  ok: true,
                  version:
                    typeof parsed.version === "string" && parsed.version.trim()
                      ? parsed.version.trim()
                      : DEFAULT_MIRA_CORE_VERSION,
                  ...(typeof parsed.commit === "string" && parsed.commit.trim()
                    ? { commit: parsed.commit.trim() }
                    : {}),
                });
                return;
              }
              resolve({
                ok: false,
                version: DEFAULT_MIRA_CORE_VERSION,
                error:
                  typeof parsed.error === "string"
                    ? parsed.error
                    : (stderr || stdout || err?.message || "self-check failed").trim(),
              });
              return;
            }
          } catch {
            // Keep scanning lines.
          }
        }
        resolve({
          ok: false,
          version: DEFAULT_MIRA_CORE_VERSION,
          error: (stderr || stdout || err?.message || "self-check failed").trim(),
        });
      },
    );
  });
}

export class DaemonService {
  private readonly kernel: Kernel;
  private readonly explicitSupervisor?: ServiceSupervisor;
  private readonly explicitSessions?: SessionService;
  private readonly explicitPower?: PowerService;
  private readonly explicitNotifications?: NotificationService;
  private readonly execPath: string;
  private readonly explicitBinaryPath?: string;
  private readonly homeDir: string;
  private readonly miraHome: string;
  private readonly allowNonDefaultMiraHome: boolean;
  private readonly mode: DaemonMode;
  private readonly headless: boolean;
  private readonly version: string;
  private readonly commit?: string;
  private readonly startedAt: string;
  private readonly pid: number;
  private readonly defaultConfirmSeconds: number;
  private readonly supervisorEnv?: Readonly<Record<string, string>>;
  private readonly selfCheckRunner: DaemonSelfCheckRunner;
  private readonly clock: DaemonClock;
  private requestSelfShutdown?: () => void;

  private pendingRestart = false;
  /** Set by `cutoverNow`: the running upgrade stops waiting for in-flight turns. */
  private skipDrainWait = false;
  /** Version ID staged into `core/versions/<id>` while waiting to cut over. */
  private inFlightUpgradeVersionId: string | null = null;
  private pendingHandoffUnsub?: () => void;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  private logTrimTimer: ReturnType<typeof setInterval> | null = null;
  private lifecycleStarted = false;
  private disposed = false;

  constructor(kernel: Kernel, options: DaemonServiceOptions = {}) {
    this.kernel = kernel;
    this.explicitSupervisor = options.supervisor;
    this.explicitSessions = options.sessions;
    this.explicitPower = options.power;
    this.explicitNotifications = options.notifications;
    this.execPath = coreEntryPath(options.execPath ?? process.execPath);
    this.explicitBinaryPath = options.binaryPath;
    this.homeDir = options.homeDir ?? os.homedir();
    this.miraHome =
      options.miraHome ??
      (process.env.MIRA_HOME?.trim() || path.join(this.homeDir, ".mira"));
    this.allowNonDefaultMiraHome = options.allowNonDefaultMiraHome === true;
    this.mode =
      options.mode ??
      (process.env.MIRA_DAEMON_MODE?.trim() === "launchd"
        ? "launchd"
        : "foreground");
    this.headless = options.headless === true;
    this.version = options.version ?? resolveDefaultCoreVersion();
    this.commit = options.commit ?? resolveDefaultCoreCommit();
    this.startedAt = options.startedAt ?? new Date().toISOString();
    this.pid = options.pid ?? process.pid;
    this.defaultConfirmSeconds =
      options.defaultConfirmSeconds ??
      (Number(process.env.MIRA_UPGRADE_CONFIRM_SECONDS) > 0
        ? Number(process.env.MIRA_UPGRADE_CONFIRM_SECONDS)
        : DEFAULT_DAEMON_CONFIRM_SECONDS);
    this.supervisorEnv = options.supervisorEnv;
    this.selfCheckRunner = options.selfCheckRunner ?? runSelfCheck;
    this.clock = options.clock ?? {
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h),
    };
    this.requestSelfShutdown = options.requestSelfShutdown;

    if (!this.headless) {
      this.ensureLogFiles();
    }

    if (!kernel.services.has(DAEMON_SERVICE_NAME)) {
      kernel.services.register(DAEMON_SERVICE_NAME, this, "core");
    }
  }

  setSelfShutdownHandler(handler: (() => void) | undefined): void {
    this.requestSelfShutdown = handler;
  }

  private get logsDir(): string {
    return path.join(this.miraHome, "logs");
  }

  get stdoutLogPath(): string {
    return path.join(this.logsDir, "core.out.log");
  }

  get stderrLogPath(): string {
    return path.join(this.logsDir, "core.err.log");
  }

  private ensureLogFiles(): void {
    try {
      fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(this.stderrLogPath)) {
        fs.writeFileSync(this.stderrLogPath, "", { mode: 0o600 });
      }
    } catch {
      // Non-fatal on read-only or virtual test filesystems.
    }
    this.trimLogs();
  }

  private trimLogs(): void {
    for (const logPath of [this.stdoutLogPath, this.stderrLogPath]) {
      try {
        trimLogFile(logPath);
      } catch {
        // The log may not exist yet.
      }
    }
  }

  private getSupervisor(): ServiceSupervisor | undefined {
    return (
      this.explicitSupervisor ??
      this.kernel.services.tryGet<ServiceSupervisor>("supervisor")
    );
  }

  private getSessions(): SessionService | undefined {
    return (
      this.explicitSessions ??
      this.kernel.services.tryGet<SessionService>("sessions")
    );
  }

  private getPower(): PowerService | undefined {
    return (
      this.explicitPower ?? this.kernel.services.tryGet<PowerService>("power")
    );
  }

  private getNotifications(): NotificationService | undefined {
    return (
      this.explicitNotifications ??
      this.kernel.services.tryGet<NotificationService>(NOTIFICATION_SERVICE_NAME)
    );
  }

  private isDefaultMiraHome(): boolean {
    if (this.allowNonDefaultMiraHome) {
      return true;
    }
    const defaultHome = path.resolve(path.join(this.homeDir, ".mira"));
    return path.resolve(this.miraHome) === defaultHome;
  }

  private resolveTargetBinaryPath(): string | undefined {
    if (this.explicitBinaryPath) {
      return this.explicitBinaryPath;
    }
    if (BUNDLED_CORE_PATTERN.test(this.execPath)) {
      return this.execPath;
    }
    const coreDirPrefix = `${path.join(path.resolve(this.miraHome), "core")}${path.sep}`;
    if (path.resolve(this.execPath).startsWith(coreDirPrefix)) {
      return this.execPath;
    }
    if (fs.existsSync(coreCurrentBinaryPath(this.miraHome))) {
      return coreCurrentBinaryPath(this.miraHome);
    }
    return undefined;
  }

  private isSupported(): boolean {
    const supervisor = this.getSupervisor();
    if (!supervisor?.supported) {
      return false;
    }
    if (!this.isDefaultMiraHome()) {
      return false;
    }
    return this.resolveTargetBinaryPath() !== undefined;
  }

  /**
   * Starts post-boot self-upgrade lifecycle hooks:
   * - Consumes `rollback-notice.json` after an automatic rollback and notifies the user.
   * - Starts the `confirmSeconds` health timer when `pending-upgrade.json` matches `current`.
   */
  startLifecycleChecks(): void {
    if (this.headless || this.lifecycleStarted || this.disposed) {
      return;
    }
    this.lifecycleStarted = true;
    this.logTrimTimer = setInterval(() => this.trimLogs(), LOG_TRIM_INTERVAL_MS);
    this.logTrimTimer.unref?.();

    const rollbackNotice = consumeRollbackNotice(this.miraHome);
    if (rollbackNotice) {
      void this.getNotifications()
        ?.notify({
          source: "daemon",
          tone: "danger",
          title: "后台服务升级失败，已自动回滚",
          message: `新版本 v${rollbackNotice.toVersion} 启动失败，已自动切回 v${rollbackNotice.fromVersion}。日志：${rollbackNotice.logPath}`,
          code: "daemon.upgrade.rolled_back",
          params: {
            fromVersion: rollbackNotice.fromVersion,
            toVersion: rollbackNotice.toVersion,
            crashes: rollbackNotice.crashes,
            logPath: rollbackNotice.logPath,
          },
          systemEvent: "error",
        })
        .catch(() => {});
      void this.emitChanged();
    }

    const pending = readPendingUpgrade(this.miraHome);
    if (!pending) {
      return;
    }
    const currentId = resolveVersionSymlinkId(
      coreCurrentLinkPath(this.miraHome),
    );
    if (currentId !== pending.to) {
      return;
    }

    const confirmDelayMs = Math.max(100, Math.round(pending.confirmSeconds * 1000));
    this.confirmTimer = this.clock.setTimeout(() => {
      this.confirmTimer = null;
      if (this.disposed) {
        return;
      }
      const latest = readPendingUpgrade(this.miraHome);
      if (!latest || latest.to !== pending.to) {
        return;
      }
      clearPendingUpgradeFiles(this.miraHome);
      pruneVersionDirectories(this.miraHome, DEFAULT_DAEMON_KEEP_VERSIONS);
      if (!latest.quiet) void this.getNotifications()
        ?.notify({
          source: "daemon",
          tone: "success",
          title: "后台服务已完成升级",
          message: `Mira 后台已平滑升级至 v${this.version} 并通过健康确认。`,
          code: "daemon.upgrade.confirmed",
          params: {
            version: this.version,
            fromVersion: latest.fromVersion,
          },
          systemEvent: "done",
        })
        .catch(() => {});
      void this.emitChanged();
    }, confirmDelayMs);
  }

  /**
   * Returns `true` when any session is actively running, has queued prompts,
   * or has in-flight background work (subagents / memory flush).
   */
  isBusy(): boolean {
    const sessions = this.getSessions();
    if (sessions) {
      if (sessions.hasBusySessions()) {
        return true;
      }
      for (const summary of sessions.listSessions({ includeArchived: true })) {
        if (summary.status === "running") {
          return true;
        }
      }
    }
    if (this.getPower()?.isBusy()) {
      return true;
    }
    return false;
  }

  /**
   * Resolves once Core has no running or queued session work, or throws `DaemonError`
   * if `timeoutMs` elapses while sessions remain busy.
   */
  async waitForIdle(
    options: {
      readonly timeoutMs?: number;
      /** Busy predicate; defaults to `isBusy()` (any running or queued work). */
      readonly isBusy?: () => boolean;
    } = {},
  ): Promise<boolean> {
    const isBusy = options.isBusy ?? (() => this.isBusy());
    if (!isBusy()) {
      return false;
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_DAEMON_IDLE_WAIT_TIMEOUT_MS;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const unsubs: Unsubscribe[] = [];

      const cleanup = () => {
        for (const unsub of unsubs) {
          try {
            unsub();
          } catch {
            // Ignore unsubscribe errors.
          }
        }
        unsubs.length = 0;
        this.clock.clearTimeout(timeoutHandle);
        this.clock.clearTimeout(pollHandle);
      };

      const check = () => {
        if (settled) {
          return;
        }
        if (this.disposed) {
          settled = true;
          cleanup();
          reject(new DaemonError("Core is shutting down"));
          return;
        }
        if (!isBusy()) {
          settled = true;
          cleanup();
          resolve();
        }
      };

      let pollHandle = this.clock.setTimeout(function tick(this: unknown) {}, 0);
      this.clock.clearTimeout(pollHandle);
      const schedulePoll = () => {
        if (settled) {
          return;
        }
        pollHandle = this.clock.setTimeout(() => {
          check();
          schedulePoll();
        }, 500);
      };

      const timeoutHandle = this.clock.setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(
          new DaemonError(
            `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for running sessions to become idle`,
          ),
        );
      }, timeoutMs);

      for (const topic of [
        SESSION_ACTIVITY_TOPIC,
        SESSION_UPDATED_TOPIC,
        SESSION_QUEUE_UPDATED_TOPIC,
        POWER_CHANGED_TOPIC,
      ]) {
        unsubs.push(this.kernel.events.on(topic, check));
      }
      schedulePoll();
      check();
    });

    return true;
  }

  async getStatus(): Promise<DaemonStatus> {
    const supervisor = this.getSupervisor();
    const canInspectSupervisor =
      Boolean(supervisor?.supported) && this.isDefaultMiraHome();
    const supStatus = canInspectSupervisor ? await supervisor!.status() : null;
    const supported = this.isSupported();
    const installed = supStatus?.installed === true;

    const currentVersionId = canInspectSupervisor
      ? resolveVersionSymlinkId(coreCurrentLinkPath(this.miraHome))
      : null;
    const previousVersionId = canInspectSupervisor
      ? resolveVersionSymlinkId(corePreviousLinkPath(this.miraHome))
      : null;
    const pendingUpgrade = canInspectSupervisor
      ? toPublicPendingUpgradeInfo(readPendingUpgrade(this.miraHome))
      : null;

    if (this.headless) {
      const running = supStatus?.running === true;
      return {
        supported,
        installed,
        running,
        pid: running ? (supStatus?.pid ?? null) : null,
        mode: installed ? "launchd" : "foreground",
        version: this.version,
        ...(this.commit ? { commit: this.commit } : {}),
        startedAt: null,
        logPath: this.stderrLogPath,
        currentVersionId,
        previousVersionId,
        pendingUpgrade,
      };
    }

    return {
      supported,
      installed,
      running: true,
      pid: this.pid,
      mode: this.mode,
      version: this.version,
      ...(this.commit ? { commit: this.commit } : {}),
      startedAt: this.startedAt,
      logPath: this.stderrLogPath,
      currentVersionId,
      previousVersionId,
      pendingUpgrade,
      ...(this.pendingRestart ? { pendingRestart: true } : {}),
    };
  }

  private async emitChanged(
    override?: Partial<DaemonStatus>,
  ): Promise<DaemonStatus> {
    const current = await this.getStatus();
    const merged: DaemonStatus = { ...current, ...override };
    this.kernel.events.emit(DAEMON_CHANGED_TOPIC, merged);
    return merged;
  }

  private scheduleSelfShutdown(delayMs = 40): void {
    const handler = this.requestSelfShutdown;
    if (!handler) {
      return;
    }
    this.clock.setTimeout(() => {
      if (!this.disposed) {
        handler();
      }
    }, delayMs);
  }

  /**
   * Ensures a real executable file is seeded into `<miraHome>/core/versions/<id>/mira-core`
   * and returns its `versionId`. Used during initial `daemon.install` or when upgrading
   * an older installation that pointed directly at `Mira.app/Contents/MacOS/mira-core`.
   */
  private seedBinaryIntoVersionDir(params: {
    readonly binaryPath: string;
    readonly version: string;
    readonly commit?: string;
    readonly avoidId?: string | null;
  }): string {
    const resolvedBin = path.resolve(params.binaryPath);
    const versionsRoot = coreVersionsDir(this.miraHome);
    if (
      resolvedBin.startsWith(`${ path.resolve(versionsRoot) }${path.sep}`) &&
      fs.existsSync(resolvedBin)
    ) {
      return path.basename(path.dirname(resolvedBin));
    }
    if (!fs.existsSync(resolvedBin) || !fs.statSync(resolvedBin).isFile()) {
      // Unit tests with virtual non-existent paths (e.g. `/Applications/Mira.app/...`)
      // fall back without copying when the mock binary file doesn't exist on disk.
      return "";
    }

    const shaShort = computeFileSha256Short(resolvedBin, 8);
    const commitTag = sanitizeVersionToken(params.commit || shaShort);
    let versionId = `${sanitizeVersionToken(params.version)}-${commitTag}`;
    if (params.avoidId && versionId === params.avoidId) {
      versionId = `${versionId}-${shaShort.slice(0, 6)}`;
    }

    fs.mkdirSync(versionsRoot, { recursive: true, mode: 0o700 });
    const targetDir = path.join(versionsRoot, versionId);
    const targetBin = path.join(targetDir, CORE_BINARY_FILENAME);
    if (!fs.existsSync(targetBin)) {
      const stagingDir = path.join(
        versionsRoot,
        `.staging-${process.pid}-${Date.now()}`,
      );
      fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      stageCoreBinary(resolvedBin, stagingDir);
      copySiblingDesktopDist(resolvedBin, stagingDir);
      const manifest: StoredVersionManifest = {
        id: versionId,
        version: params.version,
        ...(params.commit ? { commit: params.commit } : {}),
        sha256Short: shaShort,
        installedAt: new Date(this.clock.now()).toISOString(),
        sourcePath: resolvedBin,
      };
      writeJsonAtomic(path.join(stagingDir, "version.json"), manifest);
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(stagingDir, targetDir);
    }

    return versionId;
  }

  async install(): Promise<DaemonStatus> {
    const supervisor = this.getSupervisor();
    const rawBinaryPath = this.resolveTargetBinaryPath();
    if (!supervisor?.supported || !this.isDefaultMiraHome() || !rawBinaryPath) {
      throw new DaemonError(
        "Background service can only be installed from the packaged Mira app",
      );
    }

    // Stage into `~/.mira/core/versions/<version>-<sha>/` and point `current` at it
    // when the source binary exists on disk.
    let installBinaryPath = rawBinaryPath;
    const seededId = this.seedBinaryIntoVersionDir({
      binaryPath: rawBinaryPath,
      version: this.version,
      commit: this.commit,
    });
    if (seededId) {
      atomicPointVersionSymlink(this.miraHome, "current", seededId);
      installBinaryPath = coreCurrentBinaryPath(this.miraHome);
    }

    const needHandoff = !this.headless && this.mode !== "launchd";
    await supervisor.install(
      {
        binaryPath: installBinaryPath,
        args: ["serve"],
        stdoutPath: this.stdoutLogPath,
        stderrPath: this.stderrLogPath,
        ...(this.supervisorEnv ? { env: this.supervisorEnv } : {}),
      },
      { start: this.headless },
    );

    if (this.headless) {
      return this.emitChanged();
    }

    if (this.mode === "launchd") {
      return this.emitChanged({ installed: true, mode: "launchd" });
    }

    if (needHandoff) {
      if (!this.isBusy() && this.requestSelfShutdown) {
        await supervisor.restart({
          detached: true,
          waitForPidExit: this.pid,
          reloadManifest: true,
          forceRestart: true,
        });
        const next = await this.emitChanged({
          installed: true,
          mode: "launchd",
        });
        this.scheduleSelfShutdown();
        return next;
      }

      if (this.requestSelfShutdown && !this.pendingHandoffUnsub) {
        this.pendingRestart = true;
        let cancelled = false;
        this.pendingHandoffUnsub = () => {
          cancelled = true;
        };
        void this.waitForIdle()
          .then(async () => {
            if (cancelled || this.disposed) {
              return;
            }
            this.pendingHandoffUnsub = undefined;
            this.pendingRestart = false;
            const latest = await supervisor.status();
            if (!latest.installed) {
              return;
            }
            await supervisor.restart({
              detached: true,
              waitForPidExit: this.pid,
              reloadManifest: true,
              forceRestart: true,
            });
            this.scheduleSelfShutdown();
          })
          .catch(() => {
            this.pendingHandoffUnsub = undefined;
            this.pendingRestart = false;
          });
      }
    }

    return this.emitChanged({ installed: true });
  }

  async uninstall(): Promise<DaemonStatus> {
    const supervisor = this.getSupervisor();
    if (!supervisor?.supported || !this.isDefaultMiraHome()) {
      throw new DaemonError(
        "Background service is not available in this Mira instance",
      );
    }

    if (this.pendingHandoffUnsub) {
      this.pendingHandoffUnsub();
      this.pendingHandoffUnsub = undefined;
      this.pendingRestart = false;
    }

    if (!this.headless && this.mode === "launchd") {
      await supervisor.uninstall({ manifestOnly: true });
      const next = await this.emitChanged({ installed: false });
      this.clock.setTimeout(() => {
        if (!this.disposed) {
          void supervisor.uninstall().catch(() => {
            this.requestSelfShutdown?.();
          });
        }
      }, 60);
      return next;
    }

    await supervisor.uninstall();
    return this.emitChanged({ installed: false });
  }

  async restart(
    options: {
      readonly whenIdle?: boolean;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<DaemonRestartResult> {
    const supervisor = this.getSupervisor();
    const canInspectSupervisor =
      Boolean(supervisor?.supported) && this.isDefaultMiraHome();
    const supStatus = canInspectSupervisor ? await supervisor!.status() : null;
    const installed = supStatus?.installed === true;

    if (this.headless) {
      if (!installed || !supervisor) {
        throw new DaemonError("Background service is not installed or running");
      }
      await supervisor.restart({ forceRestart: true });
      const refreshed = await supervisor.status();
      return {
        restarting: true,
        previousPid: supStatus?.pid ?? null,
        pid: refreshed.pid,
        mode: "launchd",
        waitedForIdle: false,
      };
    }

    if (this.mode === "foreground" && !installed) {
      throw new DaemonError(
        "Foreground Core cannot restart itself without a supervisor; install the background service first",
      );
    }

    let waitedForIdle = false;
    if (options.whenIdle && this.isBusy()) {
      waitedForIdle = true;
      this.pendingRestart = true;
      await this.emitChanged();
      try {
        await this.waitForIdle({ timeoutMs: options.timeoutMs });
      } finally {
        this.pendingRestart = false;
        if (!this.disposed) {
          await this.emitChanged();
        }
      }
    }

    if (installed && supervisor) {
      if (this.mode === "launchd") {
        this.clock.setTimeout(() => {
          if (!this.disposed) {
            void supervisor.restart({ forceRestart: true }).catch(() => {
              this.requestSelfShutdown?.();
            });
          }
        }, 60);
      } else {
        await supervisor.restart({
          detached: true,
          waitForPidExit: this.pid,
          reloadManifest: true,
          forceRestart: true,
        });
        this.scheduleSelfShutdown();
      }
      return {
        restarting: true,
        previousPid: this.pid,
        mode: "launchd",
        waitedForIdle,
      };
    }

    if (!this.requestSelfShutdown) {
      throw new DaemonError("Core restart handler is not configured");
    }
    this.scheduleSelfShutdown();
    return {
      restarting: true,
      previousPid: this.pid,
      mode: this.mode,
      waitedForIdle,
    };
  }

  /**
   * Lists stored versions under `<MIRA_HOME>/core/versions/`, pruning older directories
   * beyond the most recent 3 (+ `current` / `previous`).
   */
  listVersions(): DaemonVersionsResult {
    if (!this.isDefaultMiraHome()) {
      return {
        current: null,
        previous: null,
        pendingUpgrade: null,
        versions: [],
      };
    }
    pruneVersionDirectories(this.miraHome, DEFAULT_DAEMON_KEEP_VERSIONS);
    return readVersionsSnapshot(this.miraHome);
  }

  /** Runs a candidate Core binary's `serve --self-check` against this Mira home. */
  selfCheck(binaryPath: string): Promise<DaemonSelfCheckOutput> {
    const checkEnv: NodeJS.ProcessEnv = {
      ...process.env,
      MIRA_HOME: this.miraHome,
      ...(this.supervisorEnv ?? {}),
    };
    if (!this.supervisorEnv?.MIRA_CORE_VERSION) {
      delete checkEnv.MIRA_CORE_VERSION;
    }
    if (!this.supervisorEnv?.MIRA_CORE_COMMIT) {
      delete checkEnv.MIRA_CORE_COMMIT;
    }
    return this.selfCheckRunner(binaryPath, checkEnv);
  }

  /** Version directory staged by an in-flight upgrade waiting to cut over. */
  getInFlightUpgradeVersionId(): string | null {
    return this.inFlightUpgradeVersionId;
  }

  /** Makes a running `upgrade` switch without waiting for in-flight turns, as it does at its deadline. */
  cutoverNow(): void {
    this.skipDrainWait = true;
  }

  /**
   * Waits, without holding new turns, until no long command (such as a test suite) is running.
   * Ends early on `cutoverNow` or at the deadline.
   */
  private async waitForLongCommands(
    sessions: SessionService,
    timeoutMs = DAEMON_COMMAND_WAIT_TIMEOUT_MS,
  ): Promise<boolean> {
    try {
      return await this.waitForIdle({
        timeoutMs,
        isBusy: () => !this.skipDrainWait && sessions.hasLongRunningCommands(DAEMON_LONG_COMMAND_MS),
      });
    } catch (err) {
      if (this.disposed) throw err;
      return true;
    }
  }

  /**
   * Lets long commands and in-flight turns finish before the desktop app that hosts this Core
   * restarts. Ends early on `cutoverNow` or at the deadlines.
   */
  async waitForRunningTurns(): Promise<void> {
    const sessions = this.getSessions();
    if (this.headless || !sessions) return;
    this.skipDrainWait = false;
    await this.waitForLongCommands(sessions);
    sessions.setDraining(true);
    try {
      await this.waitForIdle({
        timeoutMs: DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
        isBusy: () => !this.skipDrainWait && sessions.hasRunningTurns(),
      });
    } catch (err) {
      if (this.disposed) throw err;
      // Deadline reached: interrupted turns resume after the restart.
    } finally {
      sessions.setDraining(false);
    }
  }

  /**
   * Stages, self-checks, drains (no new turns; waits for in-flight turns up to a
   * deadline), atomically switches `previous`/`current`, launches the
   * rollback watchdog, and restarts into the upgraded Core binary.
   */
  async upgrade(options: {
    readonly from: string;
    readonly waitIdle?: boolean;
    readonly timeoutMs?: number;
    readonly confirmSeconds?: number;
    /** Do not notify once the upgrade is confirmed: the caller reports the outcome itself. */
    readonly quiet?: boolean;
    /** The new version passed its self-check; only running turns still hold up the switch. */
    readonly onSelfCheckPassed?: () => void;
  }): Promise<DaemonUpgradeResult> {
    const supervisor = this.getSupervisor();
    if (!supervisor?.supported || !this.isDefaultMiraHome()) {
      throw new DaemonError(
        "Self-upgrade is only supported for the resident background service in the production Mira instance",
      );
    }

    let sourceBinary: string;
    try {
      sourceBinary = resolveUpgradeSourceBinary(options.from);
    } catch (err) {
      throw new DaemonError(err instanceof Error ? err.message : String(err));
    }

    this.skipDrainWait = false;
    const versionsRoot = coreVersionsDir(this.miraHome);
    fs.mkdirSync(versionsRoot, { recursive: true, mode: 0o700 });
    const stagingDir = path.join(
      versionsRoot,
      `.staging-${process.pid}-${Date.now()}`,
    );
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

    let targetVersionId = "";
    let targetVersion = "";

    try {
      // 1. Stage candidate binary and verify executable permissions.
      const stagedBin = stageCoreBinary(sourceBinary, stagingDir);
      copySiblingDesktopDist(sourceBinary, stagingDir);

      // 2. Run `<staged>/mira-core serve --self-check` (config, plugins, SQLite dry-run).
      const checkRes = await this.selfCheck(stagedBin);
      if (!checkRes.ok) {
        throw new DaemonSelfCheckError(checkRes);
      }

      targetVersion = checkRes.version;
      const shaShort = computeFileSha256Short(stagedBin, 8);
      const commitTag = sanitizeVersionToken(checkRes.commit || shaShort);
      const existingCurrentId = resolveVersionSymlinkId(
        coreCurrentLinkPath(this.miraHome),
      );
      targetVersionId = `${sanitizeVersionToken(targetVersion)}-${commitTag}`;
      if (existingCurrentId && targetVersionId === existingCurrentId) {
        targetVersionId = `${targetVersionId}-${shaShort.slice(0, 6)}`;
      }

      const manifest: StoredVersionManifest = {
        id: targetVersionId,
        version: targetVersion,
        ...(checkRes.commit ? { commit: checkRes.commit } : {}),
        sha256Short: shaShort,
        installedAt: new Date(this.clock.now()).toISOString(),
        sourcePath: sourceBinary,
      };
      writeJsonAtomic(path.join(stagingDir, "version.json"), manifest);

      const finalDir = path.join(versionsRoot, targetVersionId);
      this.inFlightUpgradeVersionId = targetVersionId;
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(stagingDir, finalDir);
    } catch (err) {
      if (this.inFlightUpgradeVersionId === targetVersionId) {
        this.inFlightUpgradeVersionId = null;
      }
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw err instanceof DaemonError
        ? err
        : new DaemonError(err instanceof Error ? err.message : String(err));
    }

    try {
      options.onSelfCheckPassed?.();
      // 3. Let long commands finish while work goes on, so a restart does not discard a test run.
      //    Then drain (unless `--no-wait-idle`): start no new turns, let in-flight turns
      //    finish. Prompts/automations/teammates/inbox wait in persistent queues for the
      //    new Core. At the deadline cut over anyway; interrupted turns auto-resume.
      let waitedForIdle = false;
      const sessions = this.getSessions();
      if (!this.headless && options.waitIdle !== false && sessions) {
        if (!this.skipDrainWait && sessions.hasLongRunningCommands(DAEMON_LONG_COMMAND_MS)) {
          this.pendingRestart = true;
          await this.emitChanged();
          waitedForIdle = await this.waitForLongCommands(sessions, options.timeoutMs);
          this.pendingRestart = false;
        }
        sessions.setDraining(true);
        const mustWait = () => !this.skipDrainWait && sessions.hasRunningTurns();
        if (mustWait()) {
          waitedForIdle = true;
          this.pendingRestart = true;
          await this.emitChanged();
          try {
            await this.waitForIdle({
              timeoutMs: options.timeoutMs ?? DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
              isBusy: mustWait,
            });
          } catch (err) {
            if (this.disposed) {
              sessions.setDraining(false);
              throw err;
            }
            if (!options.quiet) void this.getNotifications()
              ?.notify({
                source: "daemon",
                tone: "warning",
                title: "后台升级：部分会话被中断",
                message: `等待当前回合结束超时，已切换至 v${targetVersion}；被中断的会话会自动继续。`,
                code: "daemon.upgrade.drain_timeout",
                params: { toVersion: targetVersion },
              })
              .catch(() => {});
          }
          this.pendingRestart = false;
        }
      }

      // 4. Atomic cutover: `previous <- current`, `current <- new`, write `pending-upgrade.json`.
      //    A failure from here on must lift the drain, or Core would hold all new work forever.
      try {
        return await this.cutoverUpgrade(supervisor, {
          targetVersionId,
          targetVersion,
          waitedForIdle,
          confirmSeconds: options.confirmSeconds,
          quiet: options.quiet === true,
        });
      } catch (err) {
        sessions?.setDraining(false);
        throw err;
      }
    } finally {
      if (this.inFlightUpgradeVersionId === targetVersionId) {
        this.inFlightUpgradeVersionId = null;
      }
    }
  }

  private async cutoverUpgrade(
    supervisor: ServiceSupervisor,
    params: {
      readonly targetVersionId: string;
      readonly targetVersion: string;
      readonly waitedForIdle: boolean;
      readonly confirmSeconds: number | undefined;
      readonly quiet: boolean;
    },
  ): Promise<DaemonUpgradeResult> {
    const { targetVersionId, targetVersion, waitedForIdle } = params;
    const options = { confirmSeconds: params.confirmSeconds };
    let fromId = resolveVersionSymlinkId(coreCurrentLinkPath(this.miraHome));
    if (!fromId) {
      const seedSource = this.resolveTargetBinaryPath();
      if (seedSource) {
        const seeded = this.seedBinaryIntoVersionDir({
          binaryPath: seedSource,
          version: this.version,
          commit: this.commit,
          avoidId: targetVersionId,
        });
        if (seeded) {
          fromId = seeded;
        }
      }
    }

    const beforeSnap = readVersionsSnapshot(this.miraHome);
    const fromEntry = fromId
      ? beforeSnap.versions.find((v) => v.id === fromId)
      : undefined;
    const fromVersion = fromEntry?.version ?? this.version;

    if (fromId && fromId !== targetVersionId) {
      atomicPointVersionSymlink(this.miraHome, "previous", fromId);
    }
    atomicPointVersionSymlink(this.miraHome, "current", targetVersionId);

    const stableCurrentBin = coreCurrentBinaryPath(this.miraHome);
    const supStatus = await supervisor.status();
    const needReloadManifest =
      !supStatus.installed || supStatus.binaryPath !== stableCurrentBin;

    if (needReloadManifest) {
      await supervisor.install(
        {
          binaryPath: stableCurrentBin,
          args: ["serve"],
          stdoutPath: this.stdoutLogPath,
          stderrPath: this.stderrLogPath,
          ...(this.supervisorEnv ? { env: this.supervisorEnv } : {}),
        },
        { start: false },
      );
    }

    const confirmSeconds =
      options.confirmSeconds ?? this.defaultConfirmSeconds;
    if (fromId && fromId !== targetVersionId) {
      const nowMs = this.clock.now();
      const deadlineBufferMs = Math.max(confirmSeconds * 1000 + 30_000, 35_000);
      const pendingRecord: PendingUpgradeRecord = {
        from: fromId,
        fromVersion,
        to: targetVersionId,
        toVersion: targetVersion,
        startedAt: new Date(nowMs).toISOString(),
        deadlineMs: nowMs + deadlineBufferMs,
        confirmSeconds,
        ...(typeof supStatus.runs === "number"
          ? { baselineRuns: supStatus.runs }
          : {}),
        maxCrashes: 2,
        logPath: this.stderrLogPath,
        ...(params.quiet ? { quiet: true } : {}),
      };
      writeJsonAtomic(pendingUpgradeFilePath(this.miraHome), pendingRecord);
      writeJsonAtomic(upgradeAttemptsFilePath(this.miraHome), {
        to: targetVersionId,
        attempts: 0,
      });

      const prevBin = corePreviousBinaryPath(this.miraHome);
      if (supervisor.spawnUpgradeWatchdog && fs.existsSync(prevBin)) {
        await supervisor
          .spawnUpgradeWatchdog({
            binaryPath: prevBin,
            args: ["serve", "--watch-upgrade"],
            env: {
              MIRA_HOME: this.miraHome,
              ...(this.supervisorEnv ?? {}),
            },
          })
          .catch(() => {});
      }
    }

    pruneVersionDirectories(this.miraHome, DEFAULT_DAEMON_KEEP_VERSIONS);
    await this.emitChanged();

    await this.restartIntoCurrent(supervisor);
    if (this.headless) {
      const refreshed = await supervisor.status();
      return {
        upgrading: true,
        from: fromId,
        to: targetVersionId,
        toVersion: targetVersion,
        waitedForIdle,
        pid: refreshed.pid,
      };
    }

    return {
      upgrading: true,
      from: fromId,
      to: targetVersionId,
      toVersion: targetVersion,
      waitedForIdle,
    };
  }

  /**
   * Starts the version `current` now points to. The executable changed, so the service is
   * registered again: the OS may refuse a new executable under the old registration.
   */
  private async restartIntoCurrent(supervisor: ServiceSupervisor): Promise<void> {
    if (this.headless) {
      await supervisor.restart({ reloadManifest: true, forceRestart: true });
      return;
    }
    if (this.mode === "launchd") {
      // Registering again stops this process, so a detached helper has to do it.
      this.clock.setTimeout(() => {
        if (!this.disposed) {
          void supervisor
            .restart({ detached: true, reloadManifest: true, forceRestart: true })
            .catch(() => {
              this.requestSelfShutdown?.();
            });
        }
      }, 60);
      return;
    }
    await supervisor.restart({
      detached: true,
      waitForPidExit: this.pid,
      reloadManifest: true,
      forceRestart: true,
    });
    this.scheduleSelfShutdown();
  }

  /**
   * Manually switches `current` back to `previous`, clears any pending upgrade window,
   * and restarts the resident background service.
   */
  async rollback(): Promise<DaemonRollbackResult> {
    const supervisor = this.getSupervisor();
    if (!supervisor?.supported || !this.isDefaultMiraHome()) {
      throw new DaemonError(
        "Rollback is only supported for the resident background service in the production Mira instance",
      );
    }

    const currentId = resolveVersionSymlinkId(
      coreCurrentLinkPath(this.miraHome),
    );
    const previousId = resolveVersionSymlinkId(
      corePreviousLinkPath(this.miraHome),
    );
    if (!previousId) {
      throw new DaemonError("No previous Core version is available to roll back to");
    }
    if (previousId === currentId) {
      throw new DaemonError(
        `Current version "${currentId}" is already equal to previous`,
      );
    }

    const prevBin = corePreviousBinaryPath(this.miraHome);
    if (!fs.existsSync(prevBin)) {
      throw new DaemonError(
        `Previous Core binary is missing on disk: ${prevBin}`,
      );
    }

    const snap = readVersionsSnapshot(this.miraHome);
    const prevEntry = snap.versions.find((v) => v.id === previousId);
    const toVersion = prevEntry?.version ?? previousId;

    clearPendingUpgradeFiles(this.miraHome);
    atomicPointVersionSymlink(this.miraHome, "current", previousId);
    await this.emitChanged();

    const supStatus = await supervisor.status();
    const stableCurrentBin = coreCurrentBinaryPath(this.miraHome);
    const needReloadManifest =
      !supStatus.installed || supStatus.binaryPath !== stableCurrentBin;

    if (needReloadManifest) {
      await supervisor.install(
        {
          binaryPath: stableCurrentBin,
          args: ["serve"],
          stdoutPath: this.stdoutLogPath,
          stderrPath: this.stderrLogPath,
          ...(this.supervisorEnv ? { env: this.supervisorEnv } : {}),
        },
        { start: false },
      );
    }

    await this.restartIntoCurrent(supervisor);
    if (this.headless) {
      const refreshed = await supervisor.status();
      return {
        rollingBack: true,
        from: currentId,
        to: previousId,
        toVersion,
        pid: refreshed.pid,
      };
    }

    return {
      rollingBack: true,
      from: currentId,
      to: previousId,
      toVersion,
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.logTrimTimer !== null) {
      clearInterval(this.logTrimTimer);
      this.logTrimTimer = null;
    }
    if (this.confirmTimer !== null) {
      this.clock.clearTimeout(this.confirmTimer);
      this.confirmTimer = null;
    }
    if (this.pendingHandoffUnsub) {
      this.pendingHandoffUnsub();
      this.pendingHandoffUnsub = undefined;
    }
    this.pendingRestart = false;
    this.inFlightUpgradeVersionId = null;
  }
}
