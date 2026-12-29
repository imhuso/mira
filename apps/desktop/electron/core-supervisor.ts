import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import type { BrowserHostCoreInfo } from "./browser/host-client.ts";
import type { CoreCrashedPayload, CoreInfo } from "./contracts.ts";
import {
  isDefaultMiraHome,
  resolveCoreRunFilePath,
  resolveMiraHomeDir,
  resolveUserHomeDir,
} from "./helpers.ts";

const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 3_000;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
const STABLE_UPTIME_THRESHOLD_MS = 10_000;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
const HEALTH_POLL_INTERVAL_MS = 3_000;
const LAUNCHD_LABEL = "app.mira.core";

interface CoreRunFile {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly wsUrl: string;
  readonly token: string;
  lastExternalFocusAt: number;
}

interface CoreHealthProbe {
  readonly lastExternalFocusAt: number;
  readonly pid: number | null;
}

interface CoreReadyLine {
  readonly event?: string;
  readonly wsUrl?: string;
  readonly token?: string;
}

type CoreLaunchSpec =
  | { readonly kind: "binary"; readonly path: string }
  | { readonly kind: "bun"; readonly entryPath: string };

export interface CoreSupervisorCallbacks {
  readonly onReady: (info: CoreInfo) => void;
  readonly onCrashed: (payload: CoreCrashedPayload) => void;
  readonly onUiFocus: () => void;
}

export interface CoreSupervisorOptions {
  readonly isPackaged: boolean;
  readonly resourcesPath?: string;
  readonly execDir: string;
  readonly electronDistDir: string;
  readonly callbacks: CoreSupervisorCallbacks;
}

function readCoreRunFile(filePath: string): CoreRunFile | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CoreRunFile> | null;
    if (
      !parsed ||
      typeof parsed.pid !== "number" ||
      typeof parsed.host !== "string" ||
      typeof parsed.port !== "number" ||
      parsed.port <= 0 ||
      typeof parsed.wsUrl !== "string" ||
      parsed.wsUrl.length === 0 ||
      typeof parsed.token !== "string" ||
      parsed.token.length === 0
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      host: parsed.host,
      port: parsed.port,
      wsUrl: parsed.wsUrl,
      token: parsed.token,
      lastExternalFocusAt: 0,
    };
  } catch {
    return null;
  }
}

function normalizeConnectHost(host: string): string {
  if (host.length === 0 || host === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (host === "::") {
    return "::1";
  }
  return host;
}

function probeCoreHttpHealth(host: string, port: number): Promise<CoreHealthProbe | null> {
  const connectHost = normalizeConnectHost(host);
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: connectHost,
        port,
        path: "/health",
        timeout: HEALTH_PROBE_TIMEOUT_MS,
        headers: { Connection: "close" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (body.length < 4096) {
            body += chunk;
          }
        });
        res.on("end", () => {
          if (!body.includes('"ok"')) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(body) as {
              status?: unknown;
              pid?: unknown;
              lastExternalFocusAt?: unknown;
            };
            if (parsed.status !== "ok") {
              resolve(null);
              return;
            }
            resolve({
              lastExternalFocusAt:
                typeof parsed.lastExternalFocusAt === "number" ? parsed.lastExternalFocusAt : 0,
              pid: typeof parsed.pid === "number" ? parsed.pid : null,
            });
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.once("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.once("error", () => {
      resolve(null);
    });
  });
}

async function tryProbeRunningCore(): Promise<CoreRunFile | null> {
  const runPath = resolveCoreRunFilePath();
  if (!runPath) {
    return null;
  }
  const info = readCoreRunFile(runPath);
  if (!info) {
    return null;
  }
  const probe = await probeCoreHttpHealth(info.host, info.port);
  if (!probe) {
    return null;
  }
  info.lastExternalFocusAt = probe.lastExternalFocusAt;
  return info;
}

function launchdPlistPath(): string | null {
  const home = resolveUserHomeDir();
  if (!home) {
    return null;
  }
  return path.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

function isLaunchdDaemonInstalled(): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  if (!isDefaultMiraHome()) {
    return false;
  }
  const plist = launchdPlistPath();
  return plist !== null && fs.existsSync(plist);
}

function runLaunchctl(args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn("/bin/launchctl", [...args], {
        stdio: "ignore",
      });
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

async function kickstartLaunchdDaemon(): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  const uid = process.getuid?.();
  if (uid === undefined) {
    return;
  }
  const domain = `gui/${uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const ok = await runLaunchctl(["kickstart", target]);
  if (!ok) {
    const plist = launchdPlistPath();
    if (plist && fs.existsSync(plist)) {
      await runLaunchctl(["bootstrap", domain, plist]);
      await runLaunchctl(["kickstart", target]);
    }
  }
}

function pushUniquePaths(entries: string[], raw: string): void {
  for (const seg of raw.split(":")) {
    const trimmed = seg.trim();
    if (trimmed.length > 0 && !entries.includes(trimmed)) {
      entries.push(trimmed);
    }
  }
}

function shellPathCacheFile(): string | null {
  const miraHome = resolveMiraHomeDir();
  return miraHome ? path.join(miraHome, "run", "shell-path.cache") : null;
}

function runLoginShellFlag(shell: string, flag: "-lc" | "-ilc"): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (out: string) => {
      if (settled) return;
      settled = true;
      resolve(out);
    };
    let child: ChildProcess;
    try {
      child = spawn(shell, [flag, 'printf %s "$PATH"'], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish("");
      return;
    }
    let output = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      finish("");
    }, 2_000);
    child.stdout?.on("data", (d: Buffer) => {
      output += d.toString("utf8");
    });
    child.once("error", () => {
      clearTimeout(timer);
      finish("");
    });
    child.once("exit", () => {
      clearTimeout(timer);
      finish(output);
    });
  });
}

let cachedLoginPath: string | null = null;
let shellPathRefreshStarted = false;

async function probeLoginShellPath(): Promise<string> {
  const entries: string[] = [];
  const shell = process.env.SHELL || "/bin/zsh";
  for (const flag of ["-lc", "-ilc"] as const) {
    if (entries.length > 0) break;
    const raw = await runLoginShellFlag(shell, flag);
    if (raw) {
      pushUniquePaths(entries, raw);
    }
  }
  if (process.env.PATH) {
    pushUniquePaths(entries, process.env.PATH);
  }
  const home = process.env.HOME ?? "";
  const fallbacks = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    home ? `${home}/.bun/bin` : "",
    home ? `${home}/.cargo/bin` : "",
    home ? `${home}/.local/bin` : "",
    "/usr/bin",
    "/bin",
  ];
  for (const dir of fallbacks) {
    if (dir && !entries.includes(dir)) {
      entries.push(dir);
    }
  }
  const resolved = entries.join(":");
  const cacheFile = shellPathCacheFile();
  if (cacheFile) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, resolved, "utf8");
    } catch {
      // Ignore cache write error.
    }
  }
  cachedLoginPath = resolved;
  return resolved;
}

async function resolveLoginShellPath(): Promise<string> {
  if (process.platform === "win32") {
    return process.env.PATH ?? "";
  }
  if (cachedLoginPath !== null) {
    return cachedLoginPath;
  }
  const cacheFile = shellPathCacheFile();
  if (cacheFile) {
    try {
      const raw = fs.readFileSync(cacheFile, "utf8").trim();
      if (raw.length > 0) {
        cachedLoginPath = raw;
        if (!shellPathRefreshStarted) {
          shellPathRefreshStarted = true;
          void probeLoginShellPath();
        }
        return raw;
      }
    } catch {
      // Cache miss; probe now.
    }
  }
  shellPathRefreshStarted = true;
  return probeLoginShellPath();
}

function sidecarBinaryName(): string {
  return process.platform === "win32" ? "mira-core.exe" : "mira-core";
}

function resolveBundledSidecar(options: CoreSupervisorOptions): string | null {
  const binName = sidecarBinaryName();
  const sibling = path.join(options.execDir, binName);
  if (fs.existsSync(sibling) && fs.statSync(sibling).isFile()) {
    return sibling;
  }
  if (options.resourcesPath) {
    const inRes = path.join(options.resourcesPath, binName);
    if (fs.existsSync(inRes) && fs.statSync(inRes).isFile()) {
      return inRes;
    }
    const inBins = path.join(options.resourcesPath, "binaries", binName);
    if (fs.existsSync(inBins) && fs.statSync(inBins).isFile()) {
      return inBins;
    }
  }
  return null;
}

function resolveDevCliEntry(electronDistDir: string): string | null {
  // Expected compiled path: apps/desktop/dist/electron/main.js -> apps/cli/src/index.ts
  const candidates = [
    path.resolve(electronDistDir, "..", "..", "..", "cli", "src", "index.ts"),
    path.resolve(electronDistDir, "..", "..", "cli", "src", "index.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveCoreLaunchSpec(options: CoreSupervisorOptions): CoreLaunchSpec | null {
  const explicit = process.env.MIRA_CORE_BIN?.trim();
  if (explicit && fs.existsSync(explicit) && fs.statSync(explicit).isFile()) {
    return { kind: "binary", path: explicit };
  }
  if (!options.isPackaged) {
    const devEntry = resolveDevCliEntry(options.electronDistDir);
    if (devEntry) {
      return { kind: "bun", entryPath: devEntry };
    }
    const bundled = resolveBundledSidecar(options);
    if (bundled) {
      return { kind: "binary", path: bundled };
    }
  } else {
    const bundled = resolveBundledSidecar(options);
    if (bundled) {
      return { kind: "binary", path: bundled };
    }
    const devEntry = resolveDevCliEntry(options.electronDistDir);
    if (devEntry) {
      return { kind: "bun", entryPath: devEntry };
    }
  }
  return null;
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    const args = ["/PID", String(pid), "/T"];
    if (signal === "SIGKILL") {
      args.push("/F");
    }
    try {
      spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
    } catch {
      // Ignore.
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already dead.
    }
  }
}

export class CoreSupervisor {
  private readonly options: CoreSupervisorOptions;
  private readonly launchedAtMs: number;
  private readonly readyListeners = new Set<() => void>();

  private wsUrl: string | null = null;
  private token: string | null = null;
  private startupMs: number | null = null;
  private childPid: number | null = null;
  private activeChild: ChildProcess | null = null;
  private childExitedWaiter: Promise<void> | null = null;

  private shuttingDown = false;
  private started = false;
  private sleepCancel: (() => void) | null = null;

  constructor(options: CoreSupervisorOptions, launchedAtMs = Date.now()) {
    this.options = options;
    this.launchedAtMs = launchedAtMs;
  }

  onCoreReady(cb: () => void): () => void {
    this.readyListeners.add(cb);
    return () => {
      this.readyListeners.delete(cb);
    };
  }

  getBrowserCoreInfo(): BrowserHostCoreInfo | null {
    if (!this.wsUrl) {
      return null;
    }
    return {
      wsUrl: this.wsUrl,
      token: this.token ?? "",
    };
  }

  async getCoreInfo(): Promise<CoreInfo> {
    const current: CoreInfo = {
      ws_url: this.wsUrl,
      token: this.token,
      startup_ms: this.startupMs,
    };
    if (this.childPid === null) {
      const runPath = resolveCoreRunFilePath();
      if (runPath) {
        const fresh = readCoreRunFile(runPath);
        if (fresh) {
          const needsSync = current.ws_url !== fresh.wsUrl || current.token !== fresh.token;
          if (needsSync && (await probeCoreHttpHealth(fresh.host, fresh.port)) !== null) {
            if (this.childPid === null) {
              this.wsUrl = fresh.wsUrl;
              this.token = fresh.token;
              for (const listener of this.readyListeners) {
                try {
                  listener();
                } catch (err) {
                  console.error("[mira:electron] onCoreReady listener error:", err);
                }
              }
            }
            return {
              ws_url: fresh.wsUrl,
              token: fresh.token,
              startup_ms: current.startup_ms,
            };
          }
        }
      }
    }
    return current;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    void this.superviseLoop();
  }

  private emitReady(info: CoreInfo): void {
    this.options.callbacks.onReady(info);
    for (const listener of this.readyListeners) {
      try {
        listener();
      } catch (err) {
        console.error("[mira:electron] onCoreReady listener error:", err);
      }
    }
  }

  private sleepWithShutdown(ms: number): Promise<boolean> {
    if (this.shuttingDown) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.sleepCancel === cancel) {
          this.sleepCancel = null;
        }
        resolve(!this.shuttingDown);
      }, ms);
      const cancel = () => {
        clearTimeout(timer);
        if (this.sleepCancel === cancel) {
          this.sleepCancel = null;
        }
        resolve(false);
      };
      this.sleepCancel = cancel;
    });
  }

  private async tryKickstartLaunchdAndWait(): Promise<CoreRunFile | null> {
    if (process.platform !== "darwin") {
      return null;
    }
    await kickstartLaunchdDaemon();
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (this.shuttingDown) {
        return null;
      }
      const info = await tryProbeRunningCore();
      if (info) {
        return info;
      }
      if (!(await this.sleepWithShutdown(120))) {
        return null;
      }
    }
    return null;
  }

  private async superviseLoop(): Promise<void> {
    let backoffMs = INITIAL_BACKOFF_MS;
    let firstAttempt = true;

    while (!this.shuttingDown) {
      let attached = await tryProbeRunningCore();
      if (!attached && isLaunchdDaemonInstalled()) {
        attached = await this.tryKickstartLaunchdAndWait();
      }

      if (attached) {
        let active = attached;
        const elapsedMs = firstAttempt ? Math.max(0, Date.now() - this.launchedAtMs) : 0;
        firstAttempt = false;

        this.childPid = null;
        this.wsUrl = active.wsUrl;
        this.token = active.token;
        this.startupMs = elapsedMs;
        let seenFocusAt = active.lastExternalFocusAt;

        this.emitReady({
          ws_url: active.wsUrl,
          token: active.token,
          startup_ms: elapsedMs,
        });
        backoffMs = INITIAL_BACKOFF_MS;

        while (await this.sleepWithShutdown(HEALTH_POLL_INTERVAL_MS)) {
          const probe = await probeCoreHttpHealth(active.host, active.port);
          if (probe && (probe.pid === null || probe.pid === active.pid)) {
            if (probe.lastExternalFocusAt > seenFocusAt) {
              seenFocusAt = probe.lastExternalFocusAt;
              this.options.callbacks.onUiFocus();
            }
            continue;
          }

          const fresh = await tryProbeRunningCore();
          if (fresh) {
            if (fresh.lastExternalFocusAt > seenFocusAt) {
              seenFocusAt = fresh.lastExternalFocusAt;
              this.options.callbacks.onUiFocus();
            }
            if (
              fresh.token !== active.token ||
              fresh.wsUrl !== active.wsUrl ||
              fresh.pid !== active.pid
            ) {
              seenFocusAt = fresh.lastExternalFocusAt;
              active = fresh;
              this.childPid = null;
              this.wsUrl = active.wsUrl;
              this.token = active.token;
              this.emitReady({
                ws_url: active.wsUrl,
                token: active.token,
                startup_ms: 0,
              });
            }
            continue;
          }

          // Give launchd / restart handoff a brief window to recover quietly.
          let recovered = false;
          for (let i = 0; i < 10; i++) {
            if (!(await this.sleepWithShutdown(200))) {
              break;
            }
            const retryFresh = await tryProbeRunningCore();
            if (retryFresh) {
              const changed =
                retryFresh.token !== active.token ||
                retryFresh.wsUrl !== active.wsUrl ||
                retryFresh.pid !== active.pid;
              if (!changed && retryFresh.lastExternalFocusAt > seenFocusAt) {
                seenFocusAt = retryFresh.lastExternalFocusAt;
                this.options.callbacks.onUiFocus();
              }
              active = retryFresh;
              if (changed) {
                seenFocusAt = retryFresh.lastExternalFocusAt;
                this.childPid = null;
                this.wsUrl = active.wsUrl;
                this.token = active.token;
                this.emitReady({
                  ws_url: active.wsUrl,
                  token: active.token,
                  startup_ms: 0,
                });
              }
              recovered = true;
              break;
            }
          }
          if (!recovered && !this.shuttingDown) {
            this.options.callbacks.onCrashed({
              code: null,
              retry_in_ms: INITIAL_BACKOFF_MS,
            });
            break;
          }
        }
        continue;
      }

      const launchSpec = resolveCoreLaunchSpec(this.options);
      if (!launchSpec) {
        console.error(
          "[mira:electron] Could not locate bundled mira-core binary or apps/cli/src/index.ts",
        );
        return;
      }

      const spawnStartedMs = firstAttempt ? this.launchedAtMs : Date.now();
      firstAttempt = false;

      const env: NodeJS.ProcessEnv = { ...process.env };
      if (process.env.MIRA_HOME?.trim()) {
        env.MIRA_HOME = process.env.MIRA_HOME.trim();
      }
      if (process.env.MIRA_CORE_PORT?.trim()) {
        env.MIRA_CORE_PORT = process.env.MIRA_CORE_PORT.trim();
      }
      if (env.MIMALLOC_PURGE_DELAY === undefined) {
        env.MIMALLOC_PURGE_DELAY = "100";
      }
      if (env.MIMALLOC_PURGE_DECOMMITS === undefined) {
        env.MIMALLOC_PURGE_DECOMMITS = "1";
      }
      const mergedPath = await resolveLoginShellPath();
      if (mergedPath.length > 0) {
        env.PATH = mergedPath;
      }

      if (this.shuttingDown) {
        break;
      }

      let cmd = launchSpec.kind === "binary" ? launchSpec.path : "bun";
      if (launchSpec.kind === "bun" && mergedPath.length > 0) {
        const sep = process.platform === "win32" ? ";" : ":";
        const binName = process.platform === "win32" ? "bun.exe" : "bun";
        for (const dir of mergedPath.split(sep)) {
          if (!dir) continue;
          const candidate = path.join(dir, binName);
          try {
            if (fs.statSync(candidate).isFile()) {
              cmd = candidate;
              break;
            }
          } catch {
            // Continue searching merged PATH.
          }
        }
      }
      const args =
        launchSpec.kind === "binary"
          ? ["serve", "--watch-stdin"]
          : [launchSpec.entryPath, "serve", "--watch-stdin"];

      let child: ChildProcess;
      try {
        child = spawn(cmd, args, {
          env,
          stdio: ["pipe", "pipe", "inherit"],
          detached: process.platform !== "win32",
          // Child processes of Core share its hidden console, so they open no window either.
          windowsHide: true,
        });
      } catch (err) {
        console.error("[mira:electron] Failed to spawn Mira Core sidecar:", err);
        this.options.callbacks.onCrashed({
          code: null,
          retry_in_ms: backoffMs,
        });
        if (!(await this.sleepWithShutdown(backoffMs))) {
          break;
        }
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        continue;
      }

      this.activeChild = child;
      // Hold stdin open for `--watch-stdin` keepalive; ignore EPIPE if sidecar exits first.
      child.stdin?.on("error", () => {});
      this.childPid = child.pid ?? null;
      this.wsUrl = null;
      this.token = null;
      this.startupMs = null;

      let readySeen = false;
      let stdoutRemainder = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdoutRemainder += chunk;
        while (true) {
          const nl = stdoutRemainder.indexOf("\n");
          if (nl < 0) break;
          const line = stdoutRemainder.slice(0, nl).replace(/\r$/, "");
          stdoutRemainder = stdoutRemainder.slice(nl + 1);
          this.handleSidecarStdoutLine(
            line,
            spawnStartedMs,
            () => {
              readySeen = true;
            },
            () => readySeen,
          );
        }
      });

      const exitCodePromise = new Promise<number | null>((resolve) => {
        child.once("error", (err) => {
          console.error("[mira:electron] Mira Core sidecar error:", err);
          resolve(null);
        });
        child.once("exit", (code) => {
          resolve(code);
        });
      });
      this.childExitedWaiter = exitCodePromise.then(() => {});
      const exitCode = await exitCodePromise;
      const uptimeMs = Date.now() - spawnStartedMs;

      this.activeChild = null;
      this.childPid = null;
      this.wsUrl = null;
      this.token = null;
      this.childExitedWaiter = null;

      if (this.shuttingDown) {
        break;
      }

      if (
        exitCode === 0 &&
        ((await tryProbeRunningCore()) !== null || isLaunchdDaemonInstalled())
      ) {
        backoffMs = INITIAL_BACKOFF_MS;
        continue;
      }

      if (uptimeMs >= STABLE_UPTIME_THRESHOLD_MS) {
        backoffMs = INITIAL_BACKOFF_MS;
      }

      console.error(
        `[mira:electron] Mira Core sidecar exited unexpectedly (code=${String(exitCode)}); restarting in ${backoffMs}ms`,
      );
      this.options.callbacks.onCrashed({
        code: exitCode,
        retry_in_ms: backoffMs,
      });

      if (!(await this.sleepWithShutdown(backoffMs))) {
        break;
      }
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    }
  }

  private handleSidecarStdoutLine(
    line: string,
    spawnStartedMs: number,
    markReadySeen: () => void,
    isReadySeen: () => boolean,
  ): void {
    if (line.trimStart().startsWith("{")) {
      try {
        const parsed = JSON.parse(line) as CoreReadyLine;
        if (parsed.event === "ui.focus") {
          this.options.callbacks.onUiFocus();
          return;
        }
        if (!isReadySeen() && parsed.event === "core.ready" && typeof parsed.wsUrl === "string") {
          markReadySeen();
          const elapsedMs = Math.max(0, Date.now() - spawnStartedMs);
          this.wsUrl = parsed.wsUrl;
          this.token = typeof parsed.token === "string" ? parsed.token : null;
          this.startupMs = elapsedMs;
          this.emitReady({
            ws_url: this.wsUrl,
            token: this.token,
            startup_ms: elapsedMs,
          });
          return;
        }
      } catch {
        // Not structured JSON; fall through to log output.
      }
    }
    console.error(`[mira:core] ${line}`);
  }

  async stop(): Promise<void> {
    this.shuttingDown = true;
    this.sleepCancel?.();

    const pid = this.childPid;
    const waiter = this.childExitedWaiter;
    if (pid === null) {
      return;
    }

    if (process.platform === "win32") {
      // Without a console window taskkill cannot ask Core to exit; `--watch-stdin` can.
      this.activeChild?.stdin?.end();
    } else {
      signalProcessGroup(pid, "SIGTERM");
    }

    const exitedGracefully = await this.waitForExit(waiter, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    if (!exitedGracefully) {
      console.error("[mira:electron] Core sidecar did not exit after SIGTERM; sending SIGKILL");
      signalProcessGroup(pid, "SIGKILL");
      await this.waitForExit(waiter, 1_000);
    }

    try {
      this.activeChild?.stdin?.end();
    } catch {
      // Ignore.
    }

    if (process.platform === "darwin" && isLaunchdDaemonInstalled()) {
      await kickstartLaunchdDaemon();
    }
  }

  private waitForExit(waiter: Promise<void> | null, timeoutMs: number): Promise<boolean> {
    if (!waiter) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, timeoutMs);
      void waiter.then(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      });
    });
  }
}
