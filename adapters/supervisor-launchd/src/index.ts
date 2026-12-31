import { execFile, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ServiceSupervisor,
  SupervisorHandoffOptions,
  SupervisorInstallOptions,
  SupervisorInstallSpec,
  SupervisorStatus,
  SupervisorWatchdogSpec,
} from "@mira/supervisor-api";

export const DEFAULT_LAUNCHD_LABEL = "app.mira.core";
const LAUNCHCTL_BIN = "/bin/launchctl";
/** `bootstrap` fails while the old process is still exiting (launchd allows it 20s by default). */
const BOOTSTRAP_ATTEMPTS = 120;
const BOOTSTRAP_RETRY_MS = 250;

export interface LaunchctlExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type LaunchctlRunner = (
  args: readonly string[],
) => Promise<LaunchctlExecResult>;

export type DetachedShellRunner = (script: string) => void;

export interface LaunchdSupervisorOptions {
  /** Defaults to `app.mira.core`. */
  readonly label?: string;
  /** Defaults to `~/Library/LaunchAgents/<label>.plist`. */
  readonly plistPath?: string;
  /** Defaults to `os.homedir()`. */
  readonly homeDir?: string;
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Defaults to `process.getuid?.() ?? 501`. */
  readonly uid?: number;
  /** Optional explicit PATH override (skips interactive shell probe in tests). */
  readonly resolvedPath?: string;
  /** Optional injectable `launchctl` command runner for unit testing. */
  readonly runLaunchctl?: LaunchctlRunner;
  /** Optional injectable detached shell runner for unit testing. */
  readonly runDetachedShell?: DetachedShellRunner;
  /** Optional override for bounded `launchctl bootstrap` retry attempts. */
  readonly bootstrapAttempts?: number;
  /** Optional override for delay (ms) between `launchctl bootstrap` retries. */
  readonly bootstrapRetryMs?: number;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveRichDaemonPath(
  homeDir: string = os.homedir(),
  currentPath: string = process.env.PATH ?? "",
  probeLoginShell = true,
): string {
  const entries: string[] = [];
  const pushList = (raw: string) => {
    for (const seg of raw.split(":")) {
      const s = seg.trim();
      if (s.length > 0 && !entries.includes(s)) {
        entries.push(s);
      }
    }
  };

  if (probeLoginShell && process.platform === "darwin") {
    const shell = process.env.SHELL?.trim() || "/bin/zsh";
    try {
      const out = execFileSync(shell, ["-ilc", 'printf %s "$PATH"'], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      pushList(out);
    } catch {
      // Fall back to current PATH + standard user tool directories.
    }
  }

  pushList(currentPath);

  const fallbacks = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".cargo", "bin"),
    path.join(homeDir, ".local", "bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  for (const dir of fallbacks) {
    if (dir && !entries.includes(dir)) {
      entries.push(dir);
    }
  }
  return entries.join(":");
}

export function renderLaunchdPlist(params: {
  readonly label: string;
  readonly spec: SupervisorInstallSpec;
  readonly homeDir: string;
  readonly resolvedPath: string;
}): string {
  const { label, spec, homeDir, resolvedPath } = params;
  const programArgs = [spec.binaryPath, ...(spec.args ?? ["serve"])];
  const throttle = spec.throttleIntervalSeconds ?? 10;

  const envMap: Record<string, string> = {
    HOME: homeDir,
    PATH: resolvedPath,
    MIRA_DAEMON_MODE: "launchd",
    MIMALLOC_PURGE_DELAY: "100",
    MIMALLOC_PURGE_DECOMMITS: "1",
    ...(spec.env ?? {}),
  };

  const argsXml = programArgs
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");

  const envEntriesXml = Object.entries(envMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([k, v]) =>
        `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`,
    )
    .join("\n");

  const workingDirXml = spec.workingDirectory
    ? `  <key>WorkingDirectory</key>\n  <string>${escapeXml(spec.workingDirectory)}</string>\n`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
${workingDirXml}  <key>EnvironmentVariables</key>
  <dict>
${envEntriesXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>${Math.max(1, Math.trunc(throttle))}</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${escapeXml(spec.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(spec.stderrPath)}</string>
</dict>
</plist>
`;
}

export function extractPlistBinaryPath(plistXml: string): string | undefined {
  const match =
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/m.exec(
      plistXml,
    );
  return match?.[1] ? unescapeXml(match[1].trim()) : undefined;
}

export function parseLaunchctlPrint(output: string): {
  readonly running: boolean;
  readonly pid: number | null;
  readonly runs?: number;
  readonly lastExitCode?: number | null;
} {
  const stateMatch = /^\s*state\s*=\s*([^\r\n]+)/m.exec(output);
  const pidMatch = /^\s*pid\s*=\s*(\d+)/m.exec(output);
  const runsMatch = /^\s*runs\s*=\s*(\d+)/m.exec(output);
  const lastExitMatch = /^\s*last exit code\s*=\s*(-?\d+)/m.exec(output);
  const state = stateMatch?.[1]?.trim().toLowerCase();
  const parsedPid = pidMatch?.[1] ? Number(pidMatch[1]) : null;
  const pid =
    parsedPid !== null && Number.isInteger(parsedPid) && parsedPid > 0
      ? parsedPid
      : null;
  const parsedRuns = runsMatch?.[1] ? Number(runsMatch[1]) : undefined;
  const runs =
    parsedRuns !== undefined && Number.isInteger(parsedRuns) && parsedRuns >= 0
      ? parsedRuns
      : undefined;
  const parsedLastExit = lastExitMatch?.[1] ? Number(lastExitMatch[1]) : null;
  const lastExitCode =
    parsedLastExit !== null && Number.isInteger(parsedLastExit)
      ? parsedLastExit
      : null;
  const running = state === "running" && pid !== null;
  return {
    running,
    pid: running ? pid : null,
    ...(runs !== undefined ? { runs } : {}),
    lastExitCode,
  };
}

function defaultRunLaunchctl(
  args: readonly string[],
): Promise<LaunchctlExecResult> {
  return new Promise((resolve) => {
    execFile(
      LAUNCHCTL_BIN,
      [...args],
      { encoding: "utf8", timeout: 10_000 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: unknown }).code === "number"
            ? ((err as { code: number }).code ?? 1)
            : err
              ? 1
              : 0;
        resolve({
          code,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        });
      },
    );
  });
}

function defaultRunDetachedShell(script: string): void {
  const child = spawn("/bin/sh", ["-c", script], {
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
}

function ensureFileAndDir(filePath: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, "", { mode: 0o600 });
  }
}

export class LaunchdSupervisor implements ServiceSupervisor {
  readonly id = "launchd";
  readonly supported: boolean;
  readonly label: string;
  readonly manifestPath: string;

  private readonly homeDir: string;
  private readonly uid: number;
  private readonly explicitPath?: string;
  private readonly runLaunchctl: LaunchctlRunner;
  private readonly runDetachedShell: DetachedShellRunner;
  private readonly bootstrapAttempts: number;
  private readonly bootstrapRetryMs: number;

  constructor(options: LaunchdSupervisorOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.supported = platform === "darwin";
    this.homeDir = options.homeDir ?? os.homedir();
    this.label = options.label ?? DEFAULT_LAUNCHD_LABEL;
    this.manifestPath =
      options.plistPath ??
      path.join(this.homeDir, "Library", "LaunchAgents", `${this.label}.plist`);
    this.uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
    this.explicitPath = options.resolvedPath;
    this.runLaunchctl = options.runLaunchctl ?? defaultRunLaunchctl;
    this.runDetachedShell = options.runDetachedShell ?? defaultRunDetachedShell;
    this.bootstrapAttempts = Math.max(
      1,
      Math.floor(options.bootstrapAttempts ?? BOOTSTRAP_ATTEMPTS),
    );
    this.bootstrapRetryMs = Math.max(
      0,
      Math.floor(options.bootstrapRetryMs ?? BOOTSTRAP_RETRY_MS),
    );
  }

  private async bootstrapWithRetry(plistPath: string): Promise<LaunchctlExecResult> {
    let lastRes: LaunchctlExecResult = { code: 1, stdout: "", stderr: "" };
    for (let attempt = 0; attempt < this.bootstrapAttempts; attempt++) {
      lastRes = await this.runLaunchctl(["bootstrap", this.domain, plistPath]);
      if (lastRes.code === 0) {
        return lastRes;
      }
      if (attempt + 1 < this.bootstrapAttempts && this.bootstrapRetryMs > 0) {
        await sleep(this.bootstrapRetryMs);
      }
    }
    return lastRes;
  }

  private get domain(): string {
    return `gui/${this.uid}`;
  }

  private get serviceTarget(): string {
    return `${this.domain}/${this.label}`;
  }

  async status(): Promise<SupervisorStatus> {
    if (!this.supported) {
      return {
        supported: false,
        installed: false,
        running: false,
        pid: null,
        label: this.label,
        manifestPath: this.manifestPath,
      };
    }

    let installed = false;
    let binaryPath: string | undefined;
    try {
      const xml = fs.readFileSync(this.manifestPath, "utf8");
      installed = true;
      binaryPath = extractPlistBinaryPath(xml);
    } catch {
      installed = false;
    }

    const res = await this.runLaunchctl(["print", this.serviceTarget]);
    const parsed =
      res.code === 0
        ? parseLaunchctlPrint(res.stdout)
        : { running: false, pid: null, lastExitCode: null };

    return {
      supported: true,
      installed,
      running: parsed.running,
      pid: parsed.pid,
      label: this.label,
      manifestPath: this.manifestPath,
      ...(binaryPath ? { binaryPath } : {}),
      ...(parsed.runs !== undefined ? { runs: parsed.runs } : {}),
      ...(parsed.lastExitCode !== undefined
        ? { lastExitCode: parsed.lastExitCode }
        : {}),
    };
  }

  async install(
    spec: SupervisorInstallSpec,
    options: SupervisorInstallOptions = {},
  ): Promise<SupervisorStatus> {
    if (!this.supported) {
      throw new Error("macOS launchd supervisor is only supported on darwin");
    }

    ensureFileAndDir(spec.stdoutPath);
    ensureFileAndDir(spec.stderrPath);
    fs.mkdirSync(path.dirname(this.manifestPath), { recursive: true });

    const resolvedPath =
      this.explicitPath ?? resolveRichDaemonPath(this.homeDir);
    const plistXml = renderLaunchdPlist({
      label: this.label,
      spec,
      homeDir: this.homeDir,
      resolvedPath,
    });

    const tmpPath = `${this.manifestPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, plistXml, { encoding: "utf8", mode: 0o644 });
    fs.renameSync(tmpPath, this.manifestPath);

    if (options.start !== false) {
      // Unload any stale definition first, then bootstrap (with bounded retry while old process exits) and kickstart immediately.
      await this.runLaunchctl(["bootout", this.serviceTarget]);
      const bootRes = await this.bootstrapWithRetry(this.manifestPath);
      if (bootRes.code !== 0) {
        const current = await this.runLaunchctl(["print", this.serviceTarget]);
        if (current.code !== 0) {
          throw new Error(
            `launchctl bootstrap failed (exit ${bootRes.code}): ${(bootRes.stderr || bootRes.stdout).trim()}`,
          );
        }
      }
      await this.runLaunchctl(["kickstart", "-k", this.serviceTarget]);
    }

    return this.status();
  }

  async uninstall(
    options: {
      readonly waitForPidExit?: number;
      readonly detached?: boolean;
      readonly manifestOnly?: boolean;
    } = {},
  ): Promise<void> {
    if (!this.supported) {
      return;
    }

    try {
      fs.rmSync(this.manifestPath, { force: true });
    } catch {
      // Ignore missing manifest.
    }

    if (options.manifestOnly) {
      return;
    }

    if (options.detached) {
      const waitLoop =
        typeof options.waitForPidExit === "number" && options.waitForPidExit > 0
          ? `for i in $(seq 1 80); do kill -0 ${Math.trunc(options.waitForPidExit)} 2>/dev/null || break; sleep 0.05; done; `
          : "sleep 0.1; ";
      this.runDetachedShell(
        `${waitLoop}${shQuote(LAUNCHCTL_BIN)} bootout ${shQuote(this.serviceTarget)} >/dev/null 2>&1 || true`,
      );
      return;
    }

    await this.runLaunchctl(["bootout", this.serviceTarget]);
  }

  async restart(options: SupervisorHandoffOptions = {}): Promise<void> {
    if (!this.supported) {
      throw new Error("macOS launchd supervisor is only supported on darwin");
    }

    const forceFlag = options.forceRestart !== false ? " -k" : "";
    const launchctl = shQuote(LAUNCHCTL_BIN);
    const target = shQuote(this.serviceTarget);
    if (options.detached) {
      const waitLoop =
        typeof options.waitForPidExit === "number" && options.waitForPidExit > 0
          ? `for i in $(seq 1 80); do kill -0 ${Math.trunc(options.waitForPidExit)} 2>/dev/null || break; sleep 0.05; done; `
          : "sleep 0.1; ";
      // A fresh registration already starts the job (RunAtLoad); `-k` would kill it again.
      const reloadSteps = options.reloadManifest
        ? `${launchctl} bootout ${target} >/dev/null 2>&1; for i in $(seq 1 ${BOOTSTRAP_ATTEMPTS}); do ${launchctl} bootstrap ${shQuote(this.domain)} ${shQuote(this.manifestPath)} >/dev/null 2>&1 && exit 0; sleep ${BOOTSTRAP_RETRY_MS / 1000}; done; `
        : "";
      this.runDetachedShell(
        `${waitLoop}${reloadSteps}${launchctl} kickstart${forceFlag} ${target} >/dev/null 2>&1 || true`,
      );
      return;
    }

    if (options.reloadManifest) {
      await this.runLaunchctl(["bootout", this.serviceTarget]);
      const bootRes = await this.bootstrapWithRetry(this.manifestPath);
      if (bootRes.code === 0) {
        return;
      }
    }
    const args =
      options.forceRestart !== false
        ? ["kickstart", "-k", this.serviceTarget]
        : ["kickstart", this.serviceTarget];
    const res = await this.runLaunchctl(args);
    if (res.code !== 0) {
      throw new Error(
        `launchctl kickstart failed (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
  }

  async spawnUpgradeWatchdog(spec: SupervisorWatchdogSpec): Promise<void> {
    if (!this.supported) {
      return;
    }
    const watchdogLabel = `${this.label}.watchdog`;
    const watchdogTarget = `${this.domain}/${watchdogLabel}`;
    const safeFileName = watchdogLabel.replace(/[^a-zA-Z0-9._-]/g, "_");
    const plistPath = path.join(
      os.tmpdir(),
      `${safeFileName}.${this.uid}.plist`,
    );
    const resolvedPath =
      this.explicitPath ?? resolveRichDaemonPath(this.homeDir);
    const programArgs = [spec.binaryPath, ...spec.args];
    const envMap: Record<string, string> = {
      HOME: this.homeDir,
      PATH: resolvedPath,
      MIRA_WATCHDOG_LABEL: watchdogLabel,
      MIRA_WATCHDOG_PLIST: plistPath,
      MIRA_SUPERVISOR_LABEL: this.label,
      ...(spec.env ?? {}),
    };
    const argsXml = programArgs
      .map((arg) => `    <string>${escapeXml(arg)}</string>`)
      .join("\n");
    const envXml = Object.entries(envMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([k, v]) =>
          `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`,
      )
      .join("\n");

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(watchdogLabel)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>AbandonProcessGroup</key>
  <true/>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, xml, { encoding: "utf8", mode: 0o600 });
    await this.runLaunchctl(["bootout", watchdogTarget]);
    const bootRes = await this.bootstrapWithRetry(plistPath);
    if (bootRes.code !== 0) {
      throw new Error(
        `launchctl bootstrap failed for upgrade watchdog (exit ${bootRes.code}): ${(bootRes.stderr || bootRes.stdout).trim()}`,
      );
    }
  }
}

export function createLaunchdSupervisor(
  options?: LaunchdSupervisorOptions,
): LaunchdSupervisor {
  return new LaunchdSupervisor(options);
}
