/**
 * L2 Zero-Dependency OS Background Service Supervisor Contract.
 *
 * Isolates host daemon supervisors (macOS `launchd`, future Linux `systemd --user`
 * and Windows Task Scheduler / Service) behind a platform-neutral interface.
 */

export interface SupervisorInstallSpec {
  /** Absolute path to the Core executable (e.g. `Mira.app/Contents/MacOS/mira-core`). */
  readonly binaryPath: string;
  /** Arguments passed to the Core executable (defaults to `["serve"]`). */
  readonly args?: readonly string[];
  /** Optional working directory for the supervised Core process. */
  readonly workingDirectory?: string;
  /** Standard output log file path. */
  readonly stdoutPath: string;
  /** Standard error log file path. */
  readonly stderrPath: string;
  /** Extra environment variables injected into the service manifest. */
  readonly env?: Readonly<Record<string, string>>;
  /** Minimum respawn interval in seconds after an unexpected exit (defaults to 10). */
  readonly throttleIntervalSeconds?: number;
}

export interface SupervisorStatus {
  /** Whether the current OS platform supports this supervisor adapter. */
  readonly supported: boolean;
  /** Whether the service manifest (e.g. LaunchAgent plist) is present on disk. */
  readonly installed: boolean;
  /** Whether the OS supervisor reports the service job as currently running. */
  readonly running: boolean;
  /** Process ID reported by the OS supervisor when running, otherwise `null`. */
  readonly pid: number | null;
  /** Service identifier / label (e.g. `app.mira.core`). */
  readonly label: string;
  /** Path to the service manifest file on disk. */
  readonly manifestPath: string;
  /** Configured executable path parsed from the installed manifest, when present. */
  readonly binaryPath?: string;
  /** Cumulative run count reported by the OS supervisor (e.g. `launchctl print` `runs = N`). */
  readonly runs?: number;
  /** Last exit code reported by the OS supervisor when available. */
  readonly lastExitCode?: number | null;
}

export interface SupervisorWatchdogSpec {
  /** Path to the known-good previous Core binary used to watch the candidate upgrade. */
  readonly binaryPath: string;
  /** Arguments passed to the watchdog executable (e.g. `["serve", "--watch-upgrade"]`). */
  readonly args: readonly string[];
  /** Extra environment variables injected into the one-shot watchdog job. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface SupervisorInstallOptions {
  /**
   * Whether to register and start the service immediately (`true`, default).
   * Pass `false` to write the manifest and log directories without starting yet
   * (used when an active sidecar hands off after releasing `core.lock`).
   */
  readonly start?: boolean;
}

export interface SupervisorHandoffOptions {
  /**
   * Optional PID to wait for termination before invoking the OS supervisor action,
   * ensuring sockets, SQLite WAL, and `core.lock` are released cleanly first.
   */
  readonly waitForPidExit?: number;
  /**
   * When `true`, spawns a detached helper process so an in-process RPC handler can
   * flush its response and shut down cleanly before the supervisor acts.
   */
  readonly detached?: boolean;
  /**
   * When `true`, registers the service again instead of only restarting its process, so
   * nothing the OS remembers about the old manifest or executable applies to the new one.
   * Use it whenever the executable was replaced. It resets the reported `runs` count.
   * From inside the supervised process, combine with `detached`.
   */
  readonly reloadManifest?: boolean;
  /**
   * When `true`, kills any existing job instance when kickstarting (`kickstart -k`).
   */
  readonly forceRestart?: boolean;
}

export interface ServiceSupervisor {
  readonly id: string;
  readonly supported: boolean;
  readonly label: string;
  readonly manifestPath: string;
  status(): Promise<SupervisorStatus>;
  install(
    spec: SupervisorInstallSpec,
    options?: SupervisorInstallOptions,
  ): Promise<SupervisorStatus>;
  uninstall(options?: {
    readonly waitForPidExit?: number;
    readonly detached?: boolean;
    readonly manifestOnly?: boolean;
  }): Promise<void>;
  restart(options?: SupervisorHandoffOptions): Promise<void>;
  /**
   * Optional independent one-shot watchdog launcher used during self-upgrade cutover
   * so total binary startup failures (e.g. `exit 1` before JS runtime entry) still roll back.
   */
  spawnUpgradeWatchdog?(spec: SupervisorWatchdogSpec): Promise<void>;
}
