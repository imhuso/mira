import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const SIDECAR_OUT_DIR_REL = path.join("apps", "desktop", "src-tauri", "binaries");
const SIDECAR_INPUT_DIRS = ["apps/cli/src", "packages", "adapters", "plugins"];
const SIDECAR_INPUT_FILES = [
  "apps/desktop/src-tauri/tauri.conf.json",
  "package.json",
  "bun.lock",
];
const IGNORED_DIR_NAMES: Record<string, true> = {
  node_modules: true,
  dist: true,
  target: true,
};

export interface SidecarArtifactStatus {
  readonly outfile: string;
  readonly staleReason: string | null;
}

export interface EnsureSidecarOptions {
  readonly json?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly triple?: string;
  readonly runBuild?: (repoRoot: string, env: NodeJS.ProcessEnv) => void;
}

export function detectRustTargetTriple(): string {
  const fromEnv = process.env.TAURI_ENV_TARGET_TRIPLE?.trim();
  if (fromEnv) return fromEnv;
  const rustcOut = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host:\s+(\S+)/m.exec(rustcOut);
  if (!match?.[1]) {
    throw new Error("Could not determine host target triple from `rustc -vV`");
  }
  return match[1];
}

export function sidecarBinaryPath(repoRoot: string, triple?: string): string {
  const ext = process.platform === "win32" ? ".exe" : "";
  const resolvedTriple = triple ?? detectRustTargetTriple();
  return path.join(repoRoot, SIDECAR_OUT_DIR_REL, `mira-core-${resolvedTriple}${ext}`);
}

function newestFileMtime(targetPath: string): { mtimeMs: number; path: string } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return null;
  if (!stat.isDirectory()) {
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, path: targetPath } : null;
  }
  let newest: { mtimeMs: number; path: string } | null = null;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.isDirectory() && IGNORED_DIR_NAMES[entry.name]) continue;
    const candidate = newestFileMtime(path.join(targetPath, entry.name));
    if (candidate && (!newest || candidate.mtimeMs > newest.mtimeMs)) {
      newest = candidate;
    }
  }
  return newest;
}

export function inspectSidecarFreshness(
  repoRoot: string,
  options: { readonly triple?: string } = {},
): SidecarArtifactStatus {
  const outfile = sidecarBinaryPath(repoRoot, options.triple);
  let artifactStat: fs.Stats;
  try {
    artifactStat = fs.statSync(outfile);
  } catch {
    return { outfile, staleReason: "missing" };
  }
  if (!artifactStat.isFile()) {
    return { outfile, staleReason: "missing" };
  }

  let newest: { mtimeMs: number; path: string } | null = null;
  for (const rel of [...SIDECAR_INPUT_DIRS, ...SIDECAR_INPUT_FILES]) {
    const candidate = newestFileMtime(path.join(repoRoot, rel));
    if (candidate && (!newest || candidate.mtimeMs > newest.mtimeMs)) {
      newest = candidate;
    }
  }
  if (newest && newest.mtimeMs > artifactStat.mtimeMs) {
    return {
      outfile,
      staleReason: `stale (older than ${path.relative(repoRoot, newest.path)})`,
    };
  }
  return { outfile, staleReason: null };
}

export function ensureSidecarFresh(
  repoRoot: string,
  options: EnsureSidecarOptions = {},
): void {
  const status = inspectSidecarFreshness(repoRoot, { triple: options.triple });
  if (status.staleReason === null) return;

  const env = options.env ?? process.env;
  const log = options.json ? console.error : console.log;
  log(
    `[dev] Sidecar binary ${path.relative(repoRoot, status.outfile)} is ${status.staleReason}; running \`bun run build:sidecar\`...`,
  );

  const runBuild =
    options.runBuild ??
    ((cwd: string, buildEnv: NodeJS.ProcessEnv) => {
      execFileSync("bun", ["run", "build:sidecar"], {
        cwd,
        env: buildEnv,
        stdio: options.json ? ["ignore", 2, 2] : "inherit",
      });
    });
  try {
    runBuild(repoRoot, env);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `[dev] Failed to build sidecar binary via \`bun run build:sidecar\`: ${detail}`,
    );
  }
}
