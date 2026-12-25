#!/usr/bin/env bun
/**
 * Local self-release pipeline (`bun run release:local`):
 * 1. Builds the sidecar & desktop bundle (`bun run build:desktop`, unless `--skip-build`).
 * 2. Quits a running desktop window launched from the install target (force-killing it after a
 *    timeout) so the bundle is never swapped underneath a live process.
 * 3. Atomically installs `Mira.app` into `/Applications` (or `--install-dir <dir>`).
 * 4. Triggers `mira-core daemon upgrade --from <installed Mira.app>` so the resident
 *    background Core stages, self-checks, waits for idle, and hot-swaps with auto-rollback protection.
 * 5. Reopens the desktop window if step 2 closed one.
 * 0. Release gate: clean tree, untagged version, maintainer confirmation
 *    (interactive `y`, or `--yes` when the maintainer already approved in chat);
 *    tags and pushes `vX.Y.Z` after a successful install.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appBackupPath, DESKTOP_BUNDLE_ID, replaceAppBundle } from "../packages/app/src/update/app-bundle.ts";
import { readVersion } from "./version.ts";
import { classifyUpgradeOutcome, type DaemonStatusSnapshot } from "./release-upgrade-outcome.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");

export interface ReleaseLocalOptions {
  readonly skipBuild?: boolean;
  readonly noWaitIdle?: boolean;
  readonly installDir?: string;
  readonly builtAppPath?: string;
  readonly yes?: boolean;
}

export function parseReleaseLocalArgs(
  argv: readonly string[],
): ReleaseLocalOptions {
  let skipBuild = false;
  let noWaitIdle = false;
  let installDir: string | undefined;
  let builtAppPath: string | undefined;
  let yes = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--skip-build") {
      skipBuild = true;
    } else if (arg === "--yes") {
      yes = true;
    } else if (arg === "--no-wait-idle") {
      noWaitIdle = true;
    } else if (arg === "--install-dir") {
      installDir = argv[++i];
      if (!installDir) {
        throw new Error('Missing value for "--install-dir"');
      }
    } else if (arg === "--from-app") {
      builtAppPath = argv[++i];
      if (!builtAppPath) {
        throw new Error('Missing value for "--from-app"');
      }
    } else {
      throw new Error(`Unknown flag "${arg}"`);
    }
  }

  return {
    skipBuild,
    noWaitIdle,
    yes,
    ...(installDir ? { installDir } : {}),
    ...(builtAppPath ? { builtAppPath } : {}),
  };
}

/** Tauri bundles under `CARGO_TARGET_DIR` when set (`bun run release` points it at the main checkout's cache). */
function defaultBuiltMacAppPath(): string {
  const targetDir =
    process.env.CARGO_TARGET_DIR ?? path.join(repoRoot, "apps", "desktop", "src-tauri", "target");
  return path.join(targetDir, "release", "bundle", "macos", "Mira.app");
}

const DESKTOP_QUIT_TIMEOUT_MS = 10_000;

/** PIDs of desktop windows running from `appPath` (other installs/dev builds are left alone). */
function runningDesktopPids(appPath: string): number[] {
  const exe = path.join(appPath, "Contents", "MacOS", "mira-desktop");
  try {
    return execFileSync("/usr/bin/pgrep", ["-f", `^${exe}`], { encoding: "utf8" })
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Quits the desktop window running from `appPath`; returns whether one was running. */
function quitRunningDesktop(appPath: string): boolean {
  const pids = runningDesktopPids(appPath);
  if (pids.length === 0) return false;
  console.log(`[release:local] Quitting running Mira window (PID ${pids.join(", ")}) before install...`);
  try {
    execFileSync("/usr/bin/osascript", ["-e", `tell application id "${DESKTOP_BUNDLE_ID}" to quit`], {
      stdio: "ignore",
      timeout: DESKTOP_QUIT_TIMEOUT_MS,
    });
  } catch {
    // Hung app or AppleScript denied: fall through to the force kill below.
  }
  const deadline = Date.now() + DESKTOP_QUIT_TIMEOUT_MS;
  while (pids.some(isAlive) && Date.now() < deadline) {
    execFileSync("/bin/sleep", ["0.2"]);
  }
  for (const pid of pids.filter(isAlive)) {
    console.log(`[release:local] Mira window PID ${pid} did not quit in time; force-killing.`);
    process.kill(pid, "SIGKILL");
  }
  return true;
}

/**
 * Ship the desktop front-end build next to the Core executable as `desktop-dist/`
 * so the remote listener can host it under `/app/*` for the iOS shell.
 */
function bundleDesktopDist(
  appPath: string,
  options?: { readonly preserveExisting?: boolean },
): void {
  const target = path.join(appPath, "Contents", "MacOS", "desktop-dist");
  if (
    options?.preserveExisting &&
    fs.existsSync(path.join(target, "index.html"))
  ) {
    console.log(`[release:local] Preserving bundled front-end in ${target}`);
    return;
  }
  const distDir = path.join(repoRoot, "apps", "desktop", "dist");
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    console.log("[release:local] Building desktop front-end (`bun run --cwd apps/desktop build`)...");
    execFileSync("bun", ["run", "--cwd", path.join(repoRoot, "apps", "desktop"), "build"], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(distDir, target, { recursive: true });
  console.log(`[release:local] Bundled front-end -> ${target}`);
}

function git(args: readonly string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

/** Every formal release is a fresh, maintainer-approved `vX.Y.Z` tag. */
function releaseGate(yes: boolean | undefined): string {
  const version = readVersion();
  const tag = `v${version}`;
  if (git(["status", "--porcelain"]) !== "") {
    throw new Error("Working tree is dirty; release only from a clean, merged commit");
  }
  if (git(["tag", "--list", tag]) !== "") {
    throw new Error(`${tag} already released; bump first (\`bun run version:bump\`)`);
  }
  const head = git(["log", "-1", "--format=%h %s"]);
  console.log(`[release:local] Release ${tag} from ${head}`);
  if (!yes) {
    const answer = prompt(`Confirm formal release ${tag}? [y/N]`);
    if (answer?.trim().toLowerCase() !== "y") {
      throw new Error("Release not confirmed by maintainer");
    }
  }
  return tag;
}

// A formal release always targets the production instance: a leftover
// MIRA_HOME (e.g. from isolated tests) must not redirect upgrade or status.
const PRODUCTION_CORE_ENV = (() => {
  const { MIRA_HOME: _ignored, ...rest } = process.env;
  return rest;
})();

function readDaemonStatus(coreBin: string): DaemonStatusSnapshot | undefined {
  try {
    const status = JSON.parse(
      execFileSync(coreBin, ["daemon", "status", "--json"], {
        encoding: "utf8",
        env: PRODUCTION_CORE_ENV,
      }),
    ) as DaemonStatusSnapshot;
    const versionsDir = path.join(os.homedir(), ".mira", "core", "versions");
    const stagedVersionIds = fs.existsSync(versionsDir) ? fs.readdirSync(versionsDir) : [];
    return { ...status, stagedVersionIds };
  } catch {
    return undefined;
  }
}

function main(argv: readonly string[]): void {
  if (process.platform !== "darwin") {
    throw new Error("`release:local` is currently supported on macOS only");
  }

  const opts = parseReleaseLocalArgs(argv);
  const tag = releaseGate(opts.yes);

  if (!opts.skipBuild) {
    console.log("[release:local] Building desktop bundle (`bun run build:desktop`)...");
    execFileSync("bun", ["run", "build:desktop"], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }

  const sourceApp = path.resolve(opts.builtAppPath ?? defaultBuiltMacAppPath());
  if (!fs.existsSync(sourceApp)) {
    throw new Error(`Built app bundle not found at ${sourceApp}`);
  }

  const installDir = path.resolve(opts.installDir ?? "/Applications");
  fs.mkdirSync(installDir, { recursive: true });
  const destApp = path.join(installDir, "Mira.app");

  const reopenDesktop = quitRunningDesktop(destApp);

  console.log(`[release:local] Staging ${sourceApp} -> ${destApp}...`);
  replaceAppBundle({
    sourceApp,
    destApp,
    prepare: (stagedApp) =>
      bundleDesktopDist(stagedApp, { preserveExisting: Boolean(opts.builtAppPath) }),
  });
  fs.rmSync(appBackupPath(destApp), { recursive: true, force: true });

  // Reopen the desktop right after the bundle swap: the background upgrade drains
  // in-flight turns and may take minutes; the app must stay usable meanwhile.
  if (reopenDesktop) {
    console.log("[release:local] Reopening Mira...");
    execFileSync("/usr/bin/open", [destApp], { stdio: "inherit" });
  }

  const installedCoreBin = path.join(
    destApp,
    "Contents",
    "MacOS",
    "mira-core",
  );
  const upgradeArgs = ["daemon", "upgrade", "--from", destApp];
  if (opts.noWaitIdle) {
    upgradeArgs.push("--no-wait-idle");
  }

  console.log(
    `[release:local] Upgrading resident background service via ${installedCoreBin}...`,
  );
  try {
    execFileSync(installedCoreBin, upgradeArgs, {
      stdio: "inherit",
      env: PRODUCTION_CORE_ENV,
    });
    console.log("[release:local] Upgrade done.");
  } catch (err) {
    // The CLI call can exit non-zero while Core keeps the staged version and
    // waits for sessions to go idle. Tag in that case; fail otherwise.
    const outcome = classifyUpgradeOutcome(
      readDaemonStatus(installedCoreBin),
      readVersion(),
    );
    if (outcome === "failed") {
      throw err;
    }
    console.log(
      outcome === "switched"
        ? "[release:local] Upgrade command exited non-zero, but the background service already runs the new version."
        : "[release:local] New version is staged; the background service will switch once in-flight turns finish.",
    );
  }
  git(["tag", "-a", tag, "-m", `Mira ${tag}`]);
  // `bun run release` builds from an unpushed version commit on top of origin/main: publish it
  // with the tag atomically, so main never carries a version that was not installed.
  const unpushed = git(["rev-list", "--count", "origin/main..HEAD"]) !== "0";
  try {
    git(["push", "--atomic", "origin", ...(unpushed ? ["HEAD:refs/heads/main"] : []), tag]);
  } catch (err) {
    // e.g. main moved during the build: drop the local tag so a rerun is not blocked by the gate.
    git(["tag", "-d", tag]);
    throw err;
  }
  console.log(`[release:local] Done. Tagged and pushed ${tag}${unpushed ? " with the version commit to main" : ""}.`);
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
