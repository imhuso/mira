#!/usr/bin/env bun
/**
 * Isolated Electron development launcher (`bun run desktop:dev`).
 *
 * Isolation defaults (per Electron shell contract):
 *   - MIRA_HOME=~/.mira-electron-dev
 *   - MIRA_CORE_PORT=43291
 *   - Vite port 1520
 *   - userData=~/.mira-electron-dev/electron-user-data
 *   - appId=dev.mira.desktop.electron-dev
 *
 * `scripts/dev.ts` runs it with the home, ports and app ID of the `~/.mira-dev` instance.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DESKTOP_DIR = path.join(REPO_ROOT, "apps", "desktop");
const ELECTRON_SRC_DIR = path.join(DESKTOP_DIR, "electron");
const ELECTRON_OUT_DIR = path.join(DESKTOP_DIR, "dist", "electron");

const VITE_PORT = Number(process.env.MIRA_ELECTRON_VITE_PORT?.trim() || "1520");
const DEV_ORIGIN = `http://localhost:${VITE_PORT}`;
const DEV_MIRA_HOME =
  process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira-electron-dev");
const DEV_CORE_PORT = process.env.MIRA_CORE_PORT?.trim() || "43291";
const DEV_USER_DATA =
  process.env.MIRA_ELECTRON_USER_DATA?.trim() || path.join(DEV_MIRA_HOME, "electron-user-data");
const DEV_APP_ID = process.env.MIRA_ELECTRON_APP_ID?.trim() || "dev.mira.desktop.electron-dev";

function runBuild(args: readonly string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("bun", ["build", ...args], {
      cwd,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`bun build failed with exit code ${String(code)}`));
      }
    });
  });
}

async function buildElectronShell(): Promise<void> {
  fs.mkdirSync(ELECTRON_OUT_DIR, { recursive: true });
  await runBuild(
    [
      path.join(ELECTRON_SRC_DIR, "main.ts"),
      "--target=node",
      "--format=esm",
      "--external=electron",
      `--outfile=${path.join(ELECTRON_OUT_DIR, "main.js")}`,
    ],
    DESKTOP_DIR,
  );
  await runBuild(
    [
      path.join(ELECTRON_SRC_DIR, "preload.ts"),
      "--target=node",
      "--format=cjs",
      "--external=electron",
      `--outfile=${path.join(ELECTRON_OUT_DIR, "preload.cjs")}`,
    ],
    DESKTOP_DIR,
  );
}

async function waitForHttpReady(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) {
        return;
      }
    } catch {
      // Server still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for Vite dev server at ${url}`);
}

function resolveElectronExecutable(): string {
  const binPath = path.join(DESKTOP_DIR, "node_modules", ".bin", "electron");
  if (fs.existsSync(binPath)) {
    return binPath;
  }
  const macApp = path.join(
    DESKTOP_DIR,
    "node_modules",
    "electron",
    "dist",
    "Electron.app",
    "Contents",
    "MacOS",
    "Electron",
  );
  if (fs.existsSync(macApp)) {
    return macApp;
  }
  throw new Error("Electron binary not found under apps/desktop/node_modules");
}

function stopChild(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Already exited.
  }
}

function stopChildAndWait(child: ChildProcess | null, timeoutMs = 2_000): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

const forwardedArgs = process.argv.slice(2);
await buildElectronShell();

const sharedEnv: NodeJS.ProcessEnv = {
  ...process.env,
  MIRA_HOME: DEV_MIRA_HOME,
  MIRA_CORE_PORT: DEV_CORE_PORT,
  MIRA_ELECTRON_DEV_URL: DEV_ORIGIN,
  MIRA_ELECTRON_USER_DATA: DEV_USER_DATA,
  MIRA_ELECTRON_APP_ID: DEV_APP_ID,
  ...(path.basename(DEV_MIRA_HOME) === ".mira-electron-dev" ||
  path.basename(DEV_MIRA_HOME) === ".mira-dev"
    ? { MIRA_DEEPLINK_SCHEME: "mira-dev" }
    : {}),
};
// Ensure Electron boots as a GUI app even if the caller shell set ELECTRON_RUN_AS_NODE.
delete sharedEnv.ELECTRON_RUN_AS_NODE;

console.info(
  `[electron:dev] MIRA_HOME=${DEV_MIRA_HOME} MIRA_CORE_PORT=${DEV_CORE_PORT} VITE=${DEV_ORIGIN} APP_ID=${DEV_APP_ID}`,
);

const viteBin = path.join(DESKTOP_DIR, "node_modules", ".bin", "vite");
let viteProc: ChildProcess | null = null;
let electronProc: ChildProcess | null = null;
let shuttingDown = false;

const cleanup = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopChildAndWait(electronProc, 4_000);
  await stopChildAndWait(viteProc, 2_000);
};

const handleTerminationSignal = (signal: NodeJS.Signals, fallbackExitCode: number) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  if (electronProc && electronProc.exitCode === null && electronProc.signalCode === null) {
    const forceTimer = setTimeout(() => {
      try {
        electronProc?.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      void stopChildAndWait(viteProc, 1_500).finally(() => process.exit(fallbackExitCode));
    }, 6_000);
    forceTimer.unref?.();
    electronProc.once("exit", () => {
      clearTimeout(forceTimer);
      void stopChildAndWait(viteProc, 2_000).finally(() => process.exit(fallbackExitCode));
    });
    try {
      electronProc.kill(signal);
    } catch {
      clearTimeout(forceTimer);
      void stopChildAndWait(viteProc, 2_000).finally(() => process.exit(fallbackExitCode));
    }
    return;
  }
  void stopChildAndWait(viteProc, 2_000).finally(() => process.exit(fallbackExitCode));
};

process.on("SIGINT", () => handleTerminationSignal("SIGINT", 130));
process.on("SIGTERM", () => handleTerminationSignal("SIGTERM", 143));

// Vite allows one dev server per project; instances here differ by port and get their own cache.
viteProc = spawn(viteBin, ["--port", String(VITE_PORT), "--strictPort", "--bypass-lock"], {
  cwd: DESKTOP_DIR,
  env: { ...sharedEnv, MIRA_VITE_CACHE_DIR: `node_modules/.vite-${VITE_PORT}` },
  stdio: "inherit",
});
viteProc.once("exit", (code) => {
  if (!shuttingDown && code !== null && code !== 0) {
    console.error(`[electron:dev] Vite exited with code ${code}`);
    stopChild(electronProc);
    process.exit(code);
  }
});

try {
  await waitForHttpReady(DEV_ORIGIN, 30_000);
} catch (err) {
  await cleanup();
  throw err;
}

const electronBin = resolveElectronExecutable();
electronProc = spawn(
  electronBin,
  [path.join(ELECTRON_OUT_DIR, "main.js"), ...forwardedArgs],
  {
    cwd: DESKTOP_DIR,
    env: sharedEnv,
    stdio: "inherit",
  },
);

const exitCode = await new Promise<number>((resolve) => {
  electronProc!.once("error", (err) => {
    console.error("[electron:dev] Failed to launch Electron:", err);
    resolve(1);
  });
  electronProc!.once("exit", (code) => {
    resolve(code ?? 0);
  });
});

await cleanup();
process.exit(exitCode);
