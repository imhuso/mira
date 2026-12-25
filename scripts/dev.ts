#!/usr/bin/env bun
/**
 * Mira development instance lifecycle manager (`scripts/dev.ts`).
 *
 * Supports both manual developer startup (`nr dev` / `bun run dev` in foreground)
 * and autonomous coding-agent management in the background:
 *   - `bun scripts/dev.ts`            Foreground `tauri dev` (auto-stops background daemon first)
 *   - `bun scripts/dev.ts ensure`     Ensure `desktop:dev` + Core are running in background
 *   - `bun scripts/dev.ts reload`     Zero-window-restart Core sidecar reload (idle-safe)
 *   - `bun scripts/dev.ts restart`    Full background `desktop:dev` restart (idle-safe)
 *   - `bun scripts/dev.ts stop`       Stop background `desktop:dev` daemon
 *   - `bun scripts/dev.ts status`     Show running status (`--json` supported)
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { ensureSidecarFresh } from "./dev-sidecar.ts";
import { seedDevHome } from "./dev-seed.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "apps", "cli", "src", "index.ts");
const TAURI_DEV_CONFIG_REL = "src-tauri/tauri.dev.conf.json";
const DEV_MIRA_HOME =
  process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira-dev");
const DEV_CORE_PORT = process.env.MIRA_CORE_PORT?.trim() || "43191";
const MIRA_RUN_DIR = path.join(DEV_MIRA_HOME, "run");
const CORE_RUN_FILE =
  process.env.MIRA_RUN_FILE?.trim() || path.join(MIRA_RUN_DIR, "core.json");
const DAEMON_STATE_FILE = path.join(MIRA_RUN_DIR, "dev-daemon.json");
const DAEMON_LOG_FILE = path.join(MIRA_RUN_DIR, "desktop-dev.log");
const VITE_DEV_PORT = 1420;
const MAX_LOG_BYTES = 10 * 1024 * 1024;

const DEV_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  MIRA_HOME: DEV_MIRA_HOME,
  MIRA_CORE_PORT: DEV_CORE_PORT,
  ...(path.basename(DEV_MIRA_HOME) === ".mira-dev"
    ? { MIRA_DEEPLINK_SCHEME: "mira-dev" }
    : {}),
};

function formatDisplayHome(homePath: string): string {
  const userHome = os.homedir();
  if (homePath === userHome) return "~";
  if (homePath.startsWith(`${userHome}/`)) {
    return `~/${homePath.slice(userHome.length + 1)}`;
  }
  return homePath;
}

const CLI_HINT = `MIRA_HOME=${formatDisplayHome(DEV_MIRA_HOME)} mira`;

interface CoreRunInfo {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly startedAt: string;
}

interface DevDaemonState {
  readonly pid: number;
  readonly pgid: number;
  readonly repoRoot: string;
  readonly startedAt: string;
  readonly logPath: string;
}

interface DevStatusSnapshot {
  readonly mode: "daemon" | "manual" | "stopped";
  readonly healthy: boolean;
  readonly miraHome: string;
  readonly daemonPid: number | null;
  readonly desktopShellPid: number | null;
  readonly viteListening: boolean;
  readonly core: {
    readonly healthy: boolean;
    readonly pid: number | null;
    readonly url: string | null;
    readonly startedAt: string | null;
  };
  readonly runningSessionIds: readonly string[];
  readonly logPath: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function tryConnectHost(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(400);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function isPortListening(port: number): Promise<boolean> {
  if (await tryConnectHost(port, "127.0.0.1")) return true;
  return tryConnectHost(port, "::1");
}

async function checkCoreHealth(info: CoreRunInfo | null): Promise<boolean> {
  if (!info || !isPidAlive(info.pid) || typeof info.url !== "string") {
    return false;
  }
  try {
    const res = await fetch(`${info.url}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function findRepoDesktopShellPid(): number | null {
  if (process.platform === "win32") return null;
  try {
    const out = execFileSync("ps", ["-Ao", "pid=,command="], {
      encoding: "utf8",
    });
    for (const rawLine of out.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const cmd = match[2]!;
      if (pid !== process.pid && cmd.includes("target/debug/mira-desktop")) {
        return pid;
      }
    }
  } catch {
    // Ignore ps lookup failures.
  }
  return null;
}

function findRepoOrphanVitePids(): number[] {
  if (process.platform === "win32") return [];
  const pids: number[] = [];
  try {
    const out = execFileSync("ps", ["-Ao", "pid=,command="], {
      encoding: "utf8",
    });
    const desktopDir = path.join(REPO_ROOT, "apps", "desktop");
    for (const rawLine of out.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const cmd = match[2]!;
      if (
        pid !== process.pid &&
        cmd.includes(desktopDir) &&
        (cmd.includes("/.bin/vite") || cmd.includes("/vite/bin/vite.js"))
      ) {
        pids.push(pid);
      }
    }
  } catch {
    // Ignore ps lookup failures.
  }
  return pids;
}

function findRepoTauriDevRootPids(): number[] {
  if (process.platform === "win32") return [];
  const pids: number[] = [];
  try {
    const out = execFileSync("ps", ["-Ao", "pid=,command="], {
      encoding: "utf8",
    });
    const desktopTauriBin = path.join(
      REPO_ROOT,
      "apps",
      "desktop",
      "node_modules",
      ".bin",
      "tauri",
    );
    for (const rawLine of out.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const cmd = match[2]!;
      if (
        pid !== process.pid &&
        (cmd.includes(`${desktopTauriBin} dev`) ||
          cmd.includes("bun run --filter @mira/desktop tauri dev"))
      ) {
        pids.push(pid);
      }
    }
  } catch {
    // Ignore ps lookup failures.
  }
  return pids;
}

function listRunningSessionIds(): string[] {
  try {
    const out = execFileSync("bun", [CLI_ENTRY, "session", "list", "--json"], {
      cwd: REPO_ROOT,
      env: DEV_ENV,
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is { id: string; status?: string } =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { id?: unknown }).id === "string" &&
          (item as { status?: unknown }).status === "running",
      )
      .map((item) => item.id);
  } catch {
    return [];
  }
}

async function getStatus(): Promise<DevStatusSnapshot> {
  const [daemon, coreInfo, viteListening] = await Promise.all([
    readJsonFile<DevDaemonState>(DAEMON_STATE_FILE),
    readJsonFile<CoreRunInfo>(CORE_RUN_FILE),
    isPortListening(VITE_DEV_PORT),
  ]);
  const daemonAlive = Boolean(daemon && isPidAlive(daemon.pid));
  const desktopShellPid = findRepoDesktopShellPid();
  const coreHealthy = await checkCoreHealth(coreInfo);
  const runningSessionIds = coreHealthy ? listRunningSessionIds() : [];

  const mode: DevStatusSnapshot["mode"] = daemonAlive
    ? "daemon"
    : desktopShellPid !== null || (viteListening && coreHealthy)
      ? "manual"
      : "stopped";

  return {
    mode,
    healthy: Boolean(desktopShellPid !== null && coreHealthy),
    miraHome: DEV_MIRA_HOME,
    daemonPid: daemonAlive && daemon ? daemon.pid : null,
    desktopShellPid,
    viteListening,
    core: {
      healthy: coreHealthy,
      pid: coreInfo && isPidAlive(coreInfo.pid) ? coreInfo.pid : null,
      url: coreHealthy && coreInfo ? coreInfo.url : null,
      startedAt: coreInfo?.startedAt ?? null,
    },
    runningSessionIds,
    logPath: DAEMON_LOG_FILE,
  };
}

function signalProcessGroupOrPid(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct PID if not a process group leader.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

async function stopDaemon(options: { includeManual?: boolean } = {}): Promise<void> {
  const daemon = await readJsonFile<DevDaemonState>(DAEMON_STATE_FILE);
  const targetPids = new Set<number>();

  const hadDaemon = Boolean(daemon && isPidAlive(daemon.pid));
  if (hadDaemon && daemon) {
    targetPids.add(daemon.pid);
  }
  if (options.includeManual || hadDaemon) {
    for (const pid of findRepoTauriDevRootPids()) {
      targetPids.add(pid);
    }
    const shellPid = findRepoDesktopShellPid();
    if (shellPid) targetPids.add(shellPid);
    for (const pid of findRepoOrphanVitePids()) {
      targetPids.add(pid);
    }
  }

  for (const pid of targetPids) {
    signalProcessGroupOrPid(pid, "SIGTERM");
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const anyAlive = [...targetPids].some((pid) => isPidAlive(pid));
    const portBusy = await isPortListening(VITE_DEV_PORT);
    if (!anyAlive && (!options.includeManual || !portBusy)) {
      break;
    }
    await sleep(150);
  }

  for (const pid of targetPids) {
    if (isPidAlive(pid)) {
      signalProcessGroupOrPid(pid, "SIGKILL");
    }
  }

  try {
    await fsp.unlink(DAEMON_STATE_FILE);
  } catch {
    // Already removed.
  }
}

async function cleanupOrphanViteIfAny(): Promise<void> {
  const shellPid = findRepoDesktopShellPid();
  if (shellPid !== null) return;
  const orphanVitePids = findRepoOrphanVitePids();
  if (orphanVitePids.length === 0) return;

  for (const pid of orphanVitePids) {
    signalProcessGroupOrPid(pid, "SIGTERM");
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && (await isPortListening(VITE_DEV_PORT))) {
    await sleep(100);
  }
}

async function readLogTail(lines = 40): Promise<string> {
  try {
    const content = await fsp.readFile(DAEMON_LOG_FILE, "utf8");
    return content.split(/\r?\n/).slice(-lines).join("\n").trim();
  } catch {
    return "(no log output)";
  }
}

async function prepareDaemonLogFd(): Promise<number> {
  await fsp.mkdir(MIRA_RUN_DIR, { recursive: true, mode: 0o700 });
  try {
    const stat = await fsp.stat(DAEMON_LOG_FILE);
    if (stat.size > MAX_LOG_BYTES) {
      await fsp.writeFile(DAEMON_LOG_FILE, "", { mode: 0o600 });
    }
  } catch {
    // Log file does not exist yet.
  }
  return fs.openSync(DAEMON_LOG_FILE, "a", 0o600);
}

async function waitForIdleSessions(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const running = listRunningSessionIds();
    if (running.length === 0) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Mira Core has running session(s) [${running.join(", ")}]; wait for completion or pass --force`,
      );
    }
    console.error(
      `[dev] Waiting for ${running.length} running session(s) to finish before reload...`,
    );
    await sleep(1000);
  }
}

async function ensureSeededOnFirstRun(options: { json?: boolean } = {}): Promise<void> {
  if (fs.existsSync(DEV_MIRA_HOME)) {
    return;
  }
  const prodHome = path.join(os.homedir(), ".mira");
  if (path.resolve(DEV_MIRA_HOME) === path.resolve(prodHome)) {
    return;
  }
  if (!options.json) {
    console.log(
      `[dev] ${formatDisplayHome(DEV_MIRA_HOME)} does not exist yet; seeding initial config from ~/.mira (read-only)...`,
    );
  }
  const res = await seedDevHome({ targetHome: DEV_MIRA_HOME });
  if (!options.json) {
    console.log(
      `[dev] Seeded ${res.copiedFiles.length} file(s) and ${res.copiedSecrets.length} keychain secret(s) into ${formatDisplayHome(DEV_MIRA_HOME)}.`,
    );
  }
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Registers a lightweight background-only (`LSUIElement`) macOS URL-scheme
 * handler bundle under `<MIRA_HOME>/run/MiraDevURLHandler.app` so `mira-dev://`
 * links work natively across macOS even when `Mira Dev` runs as an unbundled
 * `tauri dev` debug binary.
 */
async function ensureMacosDevUrlHandler(): Promise<void> {
  if (process.platform !== "darwin") return;
  const prodHome = path.join(os.homedir(), ".mira");
  if (path.resolve(DEV_MIRA_HOME) === path.resolve(prodHome)) return;

  await fsp.mkdir(MIRA_RUN_DIR, { recursive: true });
  const appPath = path.join(MIRA_RUN_DIR, "MiraDevURLHandler.app");
  const stampPath = path.join(MIRA_RUN_DIR, "mira-dev-urlhandler.json");
  const lsregisterBin =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  const desiredStamp = JSON.stringify({
    version: 1,
    bunPath: process.execPath,
    cliEntry: CLI_ENTRY,
    miraHome: DEV_MIRA_HOME,
  });

  try {
    const prevStamp = await fsp.readFile(stampPath, "utf8").catch(() => "");
    if (prevStamp !== desiredStamp || !fs.existsSync(appPath)) {
      await fsp.rm(appPath, { recursive: true, force: true });
      const script = [
        "on open location this_URL",
        `  set cmd to "MIRA_HOME=" & quoted form of "${escapeAppleScriptString(DEV_MIRA_HOME)}" & " MIRA_NO_HEADLESS_FALLBACK=1 " & quoted form of "${escapeAppleScriptString(process.execPath)}" & " " & quoted form of "${escapeAppleScriptString(CLI_ENTRY)}" & " open " & quoted form of this_URL & " >/dev/null 2>&1 &"`,
        "  do shell script cmd",
        "end open location",
      ].join("\n");
      execFileSync("/usr/bin/osacompile", ["-o", appPath, "-e", script], {
        stdio: "ignore",
      });

      const plistPath = path.join(appPath, "Contents", "Info.plist");
      const plistBuddy = (cmd: string, allowFail = false) => {
        try {
          execFileSync("/usr/libexec/PlistBuddy", ["-c", cmd, plistPath], {
            stdio: "ignore",
          });
        } catch (err) {
          if (!allowFail) throw err;
        }
      };
      plistBuddy("Delete :CFBundleIdentifier", true);
      plistBuddy("Add :CFBundleIdentifier string dev.mira.desktop.dev.urlhandler");
      plistBuddy("Delete :LSUIElement", true);
      plistBuddy("Add :LSUIElement bool true");
      plistBuddy("Delete :CFBundleURLTypes", true);
      plistBuddy("Add :CFBundleURLTypes array");
      plistBuddy("Add :CFBundleURLTypes:0 dict");
      plistBuddy("Add :CFBundleURLTypes:0:CFBundleURLName string Mira Dev Deep Link");
      plistBuddy("Add :CFBundleURLTypes:0:CFBundleURLSchemes array");
      plistBuddy("Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string mira-dev");

      // Re-sign ad-hoc after Info.plist mutation so Apple Silicon macOS accepts the applet.
      execFileSync(
        "/usr/bin/codesign",
        ["--force", "--deep", "--sign", "-", appPath],
        { stdio: "ignore" },
      );
      await fsp.writeFile(stampPath, desiredStamp, { mode: 0o600 });
    }

    if (fs.existsSync(lsregisterBin)) {
      execFileSync(lsregisterBin, ["-f", appPath], { stdio: "ignore" });
    }
  } catch {
    // Non-fatal: HTTP `/open/...` jump links still work if OS scheme registration fails.
  }
}

async function ensureDaemonRunning(options: { json?: boolean } = {}): Promise<DevStatusSnapshot> {
  await ensureMacosDevUrlHandler();
  const initial = await getStatus();
  if (initial.healthy) {
    if (options.json) {
      console.log(JSON.stringify({ action: "noop", ...initial }, null, 2));
    } else {
      console.log(
        `[dev] Mira Dev is already running (${initial.mode}, shell PID ${initial.desktopShellPid}, Core ${initial.core.url}, home ${formatDisplayHome(DEV_MIRA_HOME)})`,
      );
      console.log(`[dev] CLI: ${CLI_HINT} <command>`);
    }
    return initial;
  }

  // Clean up any half-dead daemon or stale tauri dev/Vite holding port 1420 before starting.
  if (initial.daemonPid !== null || initial.viteListening) {
    await stopDaemon({ includeManual: true });
  }
  await cleanupOrphanViteIfAny();
  await ensureSeededOnFirstRun({ json: options.json });
  ensureSidecarFresh(REPO_ROOT, { json: options.json, env: DEV_ENV });

  const logFd = await prepareDaemonLogFd();
  fs.writeSync(
    logFd,
    `\n=== [mira dev daemon] starting at ${new Date().toISOString()} (MIRA_HOME=${DEV_MIRA_HOME}, MIRA_CORE_PORT=${DEV_CORE_PORT}) ===\n`,
  );

  const child = spawn(
    "bun",
    [
      "run",
      "--filter",
      "@mira/desktop",
      "tauri",
      "dev",
      "--config",
      TAURI_DEV_CONFIG_REL,
    ],
    {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: DEV_ENV,
    },
  );
  fs.closeSync(logFd);

  if (!child.pid) {
    throw new Error("Failed to spawn background `tauri dev` process");
  }
  child.unref();

  const state: DevDaemonState = {
    pid: child.pid,
    pgid: child.pid,
    repoRoot: REPO_ROOT,
    startedAt: new Date().toISOString(),
    logPath: DAEMON_LOG_FILE,
  };
  await fsp.writeFile(DAEMON_STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
  });

  if (!options.json) {
    console.log(
      `[dev] Spawned background Mira dev (PID ${child.pid}); waiting for Core & WebView...`,
    );
  }

  const startupDeadline = Date.now() + 90_000;
  while (Date.now() < startupDeadline) {
    if (!isPidAlive(child.pid)) {
      const tail = await readLogTail(40);
      throw new Error(
        `Background \`tauri dev\` exited prematurely.\n--- ${DAEMON_LOG_FILE} ---\n${tail}`,
      );
    }
    const snap = await getStatus();
    if (snap.healthy && snap.viteListening) {
      if (options.json) {
        console.log(JSON.stringify({ action: "started", ...snap }, null, 2));
      } else {
        console.log(
          `[dev] Ready (Mira Dev, shell PID ${snap.desktopShellPid}, Core PID ${snap.core.pid} at ${snap.core.url}, home ${formatDisplayHome(DEV_MIRA_HOME)})`,
        );
        console.log(`[dev] CLI: ${CLI_HINT} <command>`);
      }
      return snap;
    }
    await sleep(300);
  }

  const tail = await readLogTail(40);
  throw new Error(
    `Timed out waiting for Mira dev to become ready.\n--- ${DAEMON_LOG_FILE} ---\n${tail}`,
  );
}

async function reloadCoreSidecar(options: {
  force?: boolean;
  timeoutMs?: number;
  json?: boolean;
}): Promise<DevStatusSnapshot> {
  await ensureMacosDevUrlHandler();
  const current = await getStatus();
  if (!current.healthy || current.desktopShellPid === null || current.core.pid === null) {
    return ensureDaemonRunning({ json: options.json });
  }

  if (!options.force) {
    await waitForIdleSessions(options.timeoutMs ?? 30_000);
  }

  const prevCorePid = current.core.pid;
  const prevStartedAt = current.core.startedAt;

  if (!options.json) {
    console.log(
      `[dev] Reloading Mira Core sidecar (PID ${prevCorePid}) under desktop shell PID ${current.desktopShellPid}...`,
    );
  }

  try {
    process.kill(prevCorePid, "SIGTERM");
  } catch {
    // Already exited; supervisor will respawn.
  }

  const reloadDeadline = Date.now() + 12_000;
  while (Date.now() < reloadDeadline) {
    await sleep(120);
    const info = await readJsonFile<CoreRunInfo>(CORE_RUN_FILE);
    if (
      info &&
      (info.pid !== prevCorePid || info.startedAt !== prevStartedAt) &&
      (await checkCoreHealth(info))
    ) {
      const updated = await getStatus();
      if (options.json) {
        console.log(JSON.stringify({ action: "reloaded_core", ...updated }, null, 2));
      } else {
        console.log(
          `[dev] Core reloaded (PID ${prevCorePid} -> ${updated.core.pid}, ${updated.core.url})`,
        );
      }
      return updated;
    }
    if (findRepoDesktopShellPid() === null) {
      break;
    }
  }

  // Fallback if desktop shell exited during reload.
  return ensureDaemonRunning({ json: options.json });
}

async function runForeground(options: { restart?: boolean } = {}): Promise<number> {
  const status = await getStatus();

  if (status.mode === "daemon") {
    console.log(
      `[dev] Stopping background dev daemon (PID ${status.daemonPid}) before starting interactive dev...`,
    );
    await stopDaemon({ includeManual: true });
  } else if (options.restart && status.mode === "manual") {
    console.log("[dev] Stopping existing manual dev instance...");
    await stopDaemon({ includeManual: true });
  } else if (status.mode === "manual") {
    console.error(
      `[dev] Mira dev is already running (shell PID ${status.desktopShellPid}, Core ${status.core.url}).\n` +
        "      Pass `--restart` (`nr dev --restart`) to replace it, or use `bun run dev:reload` to hot-reload Core.",
    );
    return 1;
  } else {
    await cleanupOrphanViteIfAny();
  }

  await ensureSeededOnFirstRun();
  await ensureMacosDevUrlHandler();
  ensureSidecarFresh(REPO_ROOT, { env: DEV_ENV });
  console.log(
    `[dev] Starting Mira Dev (MIRA_HOME=${formatDisplayHome(DEV_MIRA_HOME)}, preferred port ${DEV_CORE_PORT})`,
  );
  console.log(`[dev] CLI: ${CLI_HINT} <command>`);

  return new Promise<number>((resolve) => {
    const child = spawn(
      "bun",
      [
        "run",
        "--filter",
        "@mira/desktop",
        "tauri",
        "dev",
        "--config",
        TAURI_DEV_CONFIG_REL,
      ],
      {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: DEV_ENV,
      },
    );

    const forwardSignal = (sig: NodeJS.Signals) => {
      if (child.pid) {
        try {
          child.kill(sig);
        } catch {
          // Ignore if already exited.
        }
      }
    };
    process.on("SIGINT", () => forwardSignal("SIGINT"));
    process.on("SIGTERM", () => forwardSignal("SIGTERM"));

    child.on("exit", (code, signal) => {
      if (signal) {
        resolve(0);
      } else {
        resolve(code ?? 0);
      }
    });
  });
}

function printHelp(): void {
  console.log(`Usage: bun scripts/dev.ts [command] [options]

Commands:
  (default)   Run \`tauri dev\` interactively in foreground (auto-takes over from background daemon)
  ensure      Start \`tauri dev\` in background if not already running, and wait until healthy
  reload      Gracefully reload only the Mira Core sidecar (preserves window, focus, and Vite)
  restart     Full background restart of \`tauri dev\`
  stop        Stop background \`tauri dev\` daemon
  status      Print current dev instance & Core health status

Options:
  --force         Reload/restart immediately without waiting for running sessions
  --timeout <ms>  Max wait time for running sessions before reload/restart (default: 30000)
  --restart       With foreground \`nr dev\`, replace an existing manual dev instance
  --json          Output machine-readable JSON (for ensure / reload / restart / status)
  -h, --help      Show this help`);
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv.includes("-h") || argv.includes("--help")) {
    printHelp();
    return;
  }

  const json = argv.includes("--json");
  const force = argv.includes("--force");
  const restartFlag = argv.includes("--restart");
  const timeoutIdx = argv.indexOf("--timeout");
  const timeoutMs =
    timeoutIdx !== -1 && argv[timeoutIdx + 1]
      ? Number(argv[timeoutIdx + 1])
      : 30_000;

  const positional = argv.filter(
    (arg, i) => !arg.startsWith("-") && (timeoutIdx === -1 || i !== timeoutIdx + 1),
  );
  const subcommand = positional[0] ?? "foreground";

  switch (subcommand) {
    case "foreground": {
      const code = await runForeground({ restart: restartFlag });
      process.exitCode = code;
      return;
    }
    case "ensure": {
      await ensureDaemonRunning({ json });
      return;
    }
    case "reload": {
      await reloadCoreSidecar({ force, timeoutMs, json });
      return;
    }
    case "restart": {
      if (!force) {
        const cur = await getStatus();
        if (cur.core.healthy) {
          await waitForIdleSessions(timeoutMs);
        }
      }
      await stopDaemon({ includeManual: true });
      await ensureDaemonRunning({ json });
      return;
    }
    case "stop": {
      await stopDaemon();
      if (json) {
        console.log(JSON.stringify({ action: "stopped", ...(await getStatus()) }, null, 2));
      } else {
        console.log("[dev] Background Mira dev stopped.");
      }
      return;
    }
    case "seed": {
      const res = await seedDevHome({ targetHome: DEV_MIRA_HOME });
      if (json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[dev] Seeded ${res.copiedFiles.length} file(s) and ${res.copiedSecrets.length} keychain secret(s) into ${formatDisplayHome(res.targetHome)}`,
        );
      }
      return;
    }
    case "status": {
      const snap = await getStatus();
      if (json) {
        console.log(JSON.stringify(snap, null, 2));
      } else {
        console.log(
          [
            `mode:          ${snap.mode}`,
            `healthy:       ${snap.healthy}`,
            `miraHome:      ${formatDisplayHome(snap.miraHome)}`,
            `desktopShell:  ${snap.desktopShellPid ?? "-"}`,
            `daemonPid:     ${snap.daemonPid ?? "-"}`,
            `vite(1420):    ${snap.viteListening ? "listening" : "down"}`,
            `core:          ${snap.core.healthy ? `${snap.core.url} (PID ${snap.core.pid})` : "down"}`,
            `busySessions:  ${snap.runningSessionIds.length > 0 ? snap.runningSessionIds.join(", ") : "none"}`,
            `log:           ${snap.logPath}`,
            `cli:           ${CLI_HINT} <command>`,
          ].join("\n"),
        );
      }
      return;
    }
    default:
      throw new Error(`Unknown subcommand "${subcommand}". Run with --help for usage.`);
  }
}

await main(process.argv.slice(2));
