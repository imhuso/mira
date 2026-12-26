import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";

export interface SleepInhibitor {
  acquire(reason: string): Promise<void>;
  release(): Promise<void>;
  readonly supported: boolean;
  readonly unsupportedReason?: string;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface PlatformInhibitorOptions {
  readonly platform?: NodeJS.Platform;
  readonly pid?: number;
  readonly spawn?: SpawnFn;
  readonly warn?: (message: string) => void;
}

function waitForProcessExit(child: ChildProcess, timeoutMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(done, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    child.once("exit", done);
    child.once("close", done);
  });
}

function waitForSpawnOrError(
  child: ChildProcess,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: Error }> {
  return new Promise((resolve) => {
    let settled = false;
    const onSpawn = () => {
      if (!settled) {
        settled = true;
        child.off("error", onError);
        resolve({ ok: true });
      }
    };
    const onError = (err: Error) => {
      if (!settled) {
        settled = true;
        child.off("spawn", onSpawn);
        resolve({ ok: false, error: err });
      }
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

function killChildSafely(child: ChildProcess): void {
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
  } catch {
    // Ignore ESRCH or already-exited child errors.
  }
}

/**
 * macOS sleep inhibitor using `caffeinate -i -w <corePid>`.
 * Prevents idle system sleep only (does not prevent display sleep), and
 * automatically releases the assertion if Core terminates unexpectedly.
 */
export class MacOsSleepInhibitor implements SleepInhibitor {
  private readonly pid: number;
  private readonly spawnFn: SpawnFn;
  private readonly warn: (msg: string) => void;
  private child: ChildProcess | null = null;
  private _supported = true;
  private _unsupportedReason?: string;

  constructor(options?: Omit<PlatformInhibitorOptions, "platform">) {
    this.pid = options?.pid ?? process.pid;
    this.spawnFn = options?.spawn ?? nodeSpawn;
    this.warn = options?.warn ?? ((msg) => console.warn(msg));
  }

  get supported(): boolean {
    return this._supported;
  }

  get unsupportedReason(): string | undefined {
    return this._unsupportedReason;
  }

  async acquire(_reason: string): Promise<void> {
    if (!this._supported) {
      return;
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return;
    }

    let child: ChildProcess;
    try {
      child = this.spawnFn("caffeinate", ["-i", "-w", String(this.pid)], {
        stdio: "ignore",
      });
    } catch (err: unknown) {
      this.markUnsupported(err instanceof Error ? err.message : String(err));
      return;
    }

    const res = await waitForSpawnOrError(child);
    if (!res.ok) {
      this.markUnsupported(res.error.message);
      return;
    }

    this.child = child;
    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
      }
    });
  }

  async release(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }
    killChildSafely(child);
    await waitForProcessExit(child, 500);
  }

  private markUnsupported(detail: string): void {
    this._supported = false;
    this._unsupportedReason = `caffeinate unavailable: ${detail}`;
    this.warn(`[power] Failed to acquire macOS sleep assertion: ${detail}`);
  }
}

/**
 * Linux sleep inhibitor using `systemd-inhibit --what=idle:sleep --why=... --mode=block sleep infinity`.
 * Falls back to `supported=false` (fail open) when systemd-inhibit or logind is unavailable.
 */
export class LinuxSleepInhibitor implements SleepInhibitor {
  private readonly spawnFn: SpawnFn;
  private readonly warn: (msg: string) => void;
  private child: ChildProcess | null = null;
  private _supported = true;
  private _unsupportedReason?: string;

  constructor(options?: Omit<PlatformInhibitorOptions, "platform" | "pid">) {
    this.spawnFn = options?.spawn ?? nodeSpawn;
    this.warn = options?.warn ?? ((msg) => console.warn(msg));
  }

  get supported(): boolean {
    return this._supported;
  }

  get unsupportedReason(): string | undefined {
    return this._unsupportedReason;
  }

  async acquire(reason: string): Promise<void> {
    if (!this._supported) {
      return;
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return;
    }

    const sanitizedReason =
      reason.replace(/[\r\n]+/g, " ").trim() || "Mira active task";

    let child: ChildProcess;
    try {
      child = this.spawnFn(
        "systemd-inhibit",
        [
          "--what=idle:sleep",
          `--why=${sanitizedReason}`,
          "--mode=block",
          "sleep",
          "infinity",
        ],
        { stdio: "ignore" },
      );
    } catch (err: unknown) {
      this.markUnsupported(err instanceof Error ? err.message : String(err));
      return;
    }

    const res = await waitForSpawnOrError(child);
    if (!res.ok) {
      this.markUnsupported(res.error.message);
      return;
    }

    this.child = child;
    child.once("exit", (code) => {
      if (this.child === child) {
        this.child = null;
        if (typeof code === "number" && code !== 0) {
          this.markUnsupported(`systemd-inhibit exited with code ${code}`);
        }
      }
    });
  }

  async release(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }
    killChildSafely(child);
    await waitForProcessExit(child, 500);
  }

  private markUnsupported(detail: string): void {
    this._supported = false;
    this._unsupportedReason = `systemd-inhibit unavailable: ${detail}`;
    this.warn(`[power] Failed to acquire Linux sleep assertion: ${detail}`);
  }
}

/**
 * Windows sleep inhibitor using a persistent PowerShell helper calling
 * `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` while monitoring
 * the parent Core PID so the assertion is released if Core exits unexpectedly.
 */
export class WindowsSleepInhibitor implements SleepInhibitor {
  private readonly pid: number;
  private readonly spawnFn: SpawnFn;
  private readonly warn: (msg: string) => void;
  private child: ChildProcess | null = null;
  private _supported = true;
  private _unsupportedReason?: string;

  constructor(options?: Omit<PlatformInhibitorOptions, "platform">) {
    this.pid = options?.pid ?? process.pid;
    this.spawnFn = options?.spawn ?? nodeSpawn;
    this.warn = options?.warn ?? ((msg) => console.warn(msg));
  }

  get supported(): boolean {
    return this._supported;
  }

  get unsupportedReason(): string | undefined {
    return this._unsupportedReason;
  }

  async acquire(_reason: string): Promise<void> {
    if (!this._supported) {
      return;
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return;
    }

    const script = [
      "Add-Type -Namespace MiraPower -Name Native -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);';",
      "[MiraPower.Native]::SetThreadExecutionState([uint32]0x80000001) | Out-Null;",
      "try {",
      `  while (Get-Process -Id ${this.pid} -ErrorAction SilentlyContinue) {`,
      "    Start-Sleep -Milliseconds 1000;",
      "  }",
      "} finally {",
      "  [MiraPower.Native]::SetThreadExecutionState([uint32]0x80000000) | Out-Null;",
      "}",
    ].join(" ");

    let child: ChildProcess;
    try {
      child = this.spawnFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        { stdio: "ignore" },
      );
    } catch (err: unknown) {
      this.markUnsupported(err instanceof Error ? err.message : String(err));
      return;
    }

    const res = await waitForSpawnOrError(child);
    if (!res.ok) {
      this.markUnsupported(res.error.message);
      return;
    }

    this.child = child;
    child.once("exit", (code) => {
      if (this.child === child) {
        this.child = null;
        if (typeof code === "number" && code !== 0) {
          this.markUnsupported(`PowerShell helper exited with code ${code}`);
        }
      }
    });
  }

  async release(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }
    killChildSafely(child);
    await waitForProcessExit(child, 500);
  }

  private markUnsupported(detail: string): void {
    this._supported = false;
    this._unsupportedReason = `Windows sleep inhibition unavailable: ${detail}`;
    this.warn(`[power] Failed to acquire Windows sleep assertion: ${detail}`);
  }
}

export class NoopSleepInhibitor implements SleepInhibitor {
  readonly supported = false;
  readonly unsupportedReason: string;

  constructor(reason = "Sleep prevention is not supported on this platform") {
    this.unsupportedReason = reason;
  }

  async acquire(_reason: string): Promise<void> {
    // No-op (fail open).
  }

  async release(): Promise<void> {
    // No-op.
  }
}

export function createPlatformSleepInhibitor(
  options?: PlatformInhibitorOptions,
): SleepInhibitor {
  const platform = options?.platform ?? process.platform;
  if (platform === "darwin") {
    return new MacOsSleepInhibitor(options);
  }
  if (platform === "linux") {
    return new LinuxSleepInhibitor(options);
  }
  if (platform === "win32") {
    return new WindowsSleepInhibitor(options);
  }
  return new NoopSleepInhibitor(`Unsupported platform: ${platform}`);
}
