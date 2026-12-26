import * as fs from "node:fs";
import * as path from "node:path";
import type {
  StorageFs,
  StorageRemoveOptions,
  StorageRemoveResult,
} from "@mira/storage-api";

const YIELD_BATCH_SIZE = 64;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "darwin" || process.platform === "win32"
    ? resolved.toLowerCase()
    : resolved;
}

function isSameOrInside(parent: string, child: string): boolean {
  const pNorm = normalizeForCompare(parent);
  const cNorm = normalizeForCompare(child);
  if (pNorm === cNorm) return true;
  const rel = path.relative(pNorm, cNorm);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isStrictlyInside(parent: string, child: string): boolean {
  const pNorm = normalizeForCompare(parent);
  const cNorm = normalizeForCompare(child);
  if (pNorm === cNorm) return false;
  const rel = path.relative(pNorm, cNorm);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toPosixLower(relPath: string): string {
  return relPath.split(path.sep).join("/").toLowerCase();
}

/**
 * Exact paths (relative to MIRA_HOME) that must never be deleted via `StorageFs.remove`,
 * either directly, as a descendant, or by deleting an ancestor directory.
 */
const PROTECTED_EXACT_OR_SUBTREE: readonly string[] = [
  "config.yml",
  "config.yaml",
  "plugins.yml",
  "plugins.yaml",
  "trust.yml",
  "secrets.json",
  "secrets",
  "auth.json",
  "credentials",
  "credentials.json",
  "state.sqlite",
  "state.sqlite-wal",
  "state.sqlite-shm",
  "run",
  "memory",
  "plugins",
  "privacy",
  "secretary",
  "projects",
  "sessions",
  "roles",
  "agents",
  "skills",
  "commands",
  "updates",
  "worktrees",
  "core/current",
  "core/previous",
  "core/pending-upgrade.json",
  "browser/snapshots",
  "browser/downloads",
  "browser/screenshots",
];

const PROTECTED_BROWSER_SEGMENTS: ReadonlySet<string> = new Set([
  "cookies",
  "cookies-journal",
  "login data",
  "login data-journal",
  "login data for account",
  "login data for account-journal",
  "web data",
  "web data-journal",
  "local storage",
  "indexeddb",
  "session storage",
  "preferences",
  "local state",
  "storage-cache.json",
  "profile.json",
  "meta.json",
]);

/**
 * Defense-in-depth S1 deny list check for a path strictly inside real MIRA_HOME.
 */
export function isProtectedStorageRelPath(relFromMiraHome: string): boolean {
  const segments = toPosixLower(relFromMiraHome).split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const rel = segments.join("/");

  for (const protectedPath of PROTECTED_EXACT_OR_SUBTREE) {
    // Deny removing the protected path itself, anything inside it, or any ancestor containing it.
    if (
      rel === protectedPath ||
      rel.startsWith(`${protectedPath}/`) ||
      protectedPath.startsWith(`${rel}/`)
    ) {
      return true;
    }
  }

  // Auth and credential files at any depth
  const basename = segments[segments.length - 1]!;
  if (basename === "auth.json" || basename.startsWith("credentials")) {
    return true;
  }

  // Managed runtime binaries: never delete runtimes/<id>/bin or its parent runtimes/<id>
  if (segments[0] === "runtimes") {
    if (segments.length <= 2) {
      return true;
    }
    if (segments[2] === "bin") {
      return true;
    }
  }

  // Browser logins, profiles, and snapshots: only specific regenerable cache subdirs or old chrome engines may be removed.
  if (segments[0] === "browser") {
    if (segments.length === 1) return true;
    if (segments[1] === "profiles") {
      // Never delete profiles root, a profile dir, user-data, or Default / Profile N root.
      if (segments.length <= 4) return true;
      if (
        segments.length === 5 &&
        segments[3] === "user-data" &&
        (segments[4] === "default" || segments[4]!.startsWith("profile "))
      ) {
        return true;
      }
      for (const seg of segments) {
        if (PROTECTED_BROWSER_SEGMENTS.has(seg)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Checks whether any path segment strictly below `realBaseDir` down to `anchoredTarget` is a symlink.
 */
async function hasSymlinkBelowBase(
  realBaseDir: string,
  anchoredTarget: string,
): Promise<boolean> {
  const rel = path.relative(realBaseDir, anchoredTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realBaseDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink()) {
        return true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }
  return false;
}

/**
 * Synchronously checks whether any path segment strictly below `realBaseDir`
 * down to `anchoredTarget` is a symlink.
 */
function hasSymlinkBelowBaseSync(
  realBaseDir: string,
  anchoredTarget: string,
): boolean {
  const rel = path.relative(realBaseDir, anchoredTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realBaseDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        return true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }
  return false;
}

/**
 * Rewrites `candidate` onto `realMiraHome` if it starts with `absMiraHome` (handles macOS `/var` -> `/private/var`).
 */
function anchorToRealMiraHome(
  candidate: string,
  absMiraHome: string,
  realMiraHome: string,
): string {
  const absCandidate = path.resolve(candidate);
  if (isSameOrInside(realMiraHome, absCandidate)) {
    return absCandidate;
  }
  if (isSameOrInside(absMiraHome, absCandidate)) {
    const rel = path.relative(absMiraHome, absCandidate);
    return rel ? path.join(realMiraHome, rel) : realMiraHome;
  }
  return absCandidate;
}

export interface MeasurePathSizeOptions {
  /** Normalized paths (resolved) to skip completely when summing directory trees (prevents double-counting). */
  readonly excludePaths?: ReadonlySet<string>;
}

interface PathMeasurement {
  readonly bytes: number;
  readonly maxMtimeMs?: number;
  readonly incomplete: boolean;
}

async function measurePathStats(
  targetPath: string,
  signal?: AbortSignal,
  options?: MeasurePathSizeOptions,
): Promise<PathMeasurement> {
  if (signal?.aborted) {
    return { bytes: 0, incomplete: false };
  }
  const normalizedExclude = options?.excludePaths;
  const absStart = path.resolve(targetPath);
  if (normalizedExclude?.has(normalizeForCompare(absStart))) {
    return { bytes: 0, incomplete: false };
  }

  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(absStart);
  } catch (err) {
    return {
      bytes: 0,
      incomplete: (err as NodeJS.ErrnoException).code !== "ENOENT",
    };
  }
  if (rootStat.isSymbolicLink()) {
    return { bytes: 0, incomplete: false };
  }
  if (!rootStat.isDirectory()) {
    return {
      bytes: rootStat.size,
      maxMtimeMs: rootStat.mtimeMs,
      incomplete: false,
    };
  }

  let total = 0;
  let maxMtimeMs = rootStat.mtimeMs;
  let incomplete = false;
  let visited = 0;
  const stack: string[] = [absStart];

  while (stack.length > 0) {
    if (signal?.aborted) {
      return { bytes: total, maxMtimeMs, incomplete };
    }
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        incomplete = true;
      }
      continue;
    }
    for (const entry of entries) {
      if (signal?.aborted) {
        return { bytes: total, maxMtimeMs, incomplete };
      }
      visited++;
      if (visited % YIELD_BATCH_SIZE === 0) {
        await yieldEventLoop();
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (normalizedExclude?.has(normalizeForCompare(full))) {
        continue;
      }
      try {
        const st = await fs.promises.lstat(full);
        if (st.isSymbolicLink()) {
          continue;
        }
        if (st.mtimeMs > maxMtimeMs) {
          maxMtimeMs = st.mtimeMs;
        }
        if (st.isDirectory()) {
          stack.push(full);
        } else {
          total += st.size;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          incomplete = true;
        }
      }
    }
  }
  return { bytes: total, maxMtimeMs, incomplete };
}

/**
 * Asynchronous, non-blocking, non-symlink-following path size measurement.
 * Periodically yields to the event loop so scanning large directories never stalls Core (C11).
 */
export async function measurePathSize(
  targetPath: string,
  signal?: AbortSignal,
  options?: MeasurePathSizeOptions,
): Promise<number> {
  const result = await measurePathStats(targetPath, signal, options);
  return result.bytes;
}

export interface CreateStorageFsOptions {
  readonly miraHome: string;
  readonly allowedRoots: readonly string[];
  readonly isPathCurrentlyInUse?: (realPath: string) => boolean;
}

/**
 * Creates a guarded `StorageFs` instance scoped strictly to `allowedRoots` inside `miraHome`.
 * Enforces S4 and C3: never follows symlinks, refuses symlinked targets/parents/roots, refuses
 * deleting any root itself, and enforces the S1 defense-in-depth deny list.
 */
export function createStorageFs(options: CreateStorageFsOptions): StorageFs {
  const absMiraHome = path.resolve(options.miraHome);
  const declaredRoots = options.allowedRoots.map((r) => path.resolve(r));

  return {
    async size(targetPath: string, signal?: AbortSignal): Promise<number> {
      return measurePathSize(targetPath, signal);
    },

    async remove(
      targetPath: string,
      removeOptions?: StorageRemoveOptions,
    ): Promise<StorageRemoveResult> {
      const absTarget = path.resolve(targetPath);

      let realMiraHome: string;
      try {
        realMiraHome = await fs.promises.realpath(absMiraHome);
      } catch {
        return {
          status: "skipped",
          reason: "outside_root",
          detail: "MIRA_HOME does not exist",
        };
      }

      // Check target lstat first: missing => already_gone; symlink => symlink.
      let targetLstat: fs.Stats;
      try {
        targetLstat = await fs.promises.lstat(absTarget);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { status: "skipped", reason: "already_gone" };
        }
        throw err;
      }
      if (targetLstat.isSymbolicLink()) {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Target is a symbolic link",
        };
      }

      // Check if any ancestor segment inside MIRA_HOME (including symlinked parent or root) is a symlink.
      const anchoredTarget = anchorToRealMiraHome(
        absTarget,
        absMiraHome,
        realMiraHome,
      );
      if (
        isSameOrInside(realMiraHome, anchoredTarget) &&
        (await hasSymlinkBelowBase(realMiraHome, anchoredTarget))
      ) {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Path traverses a symbolic link inside MIRA_HOME",
        };
      }

      // Resolve real parent directory and compute effective real target path.
      let realParent: string;
      try {
        realParent = await fs.promises.realpath(path.dirname(absTarget));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { status: "skipped", reason: "already_gone" };
        }
        throw err;
      }
      const effectiveRealTarget = path.join(
        realParent,
        path.basename(absTarget),
      );

      // Must be strictly inside real MIRA_HOME (never MIRA_HOME itself or outside).
      if (!isStrictlyInside(realMiraHome, effectiveRealTarget)) {
        return {
          status: "skipped",
          reason: "outside_root",
          detail: "Target is outside MIRA_HOME",
        };
      }

      // Validate against declared area roots (must be strictly inside a non-symlinked root inside MIRA_HOME).
      let matchedDeclaredRoot: string | undefined;
      let matchedRealRoot: string | undefined;
      let matchedSymlinkedRoot = false;
      for (const declaredRoot of declaredRoots) {
        const anchoredRoot = anchorToRealMiraHome(
          declaredRoot,
          absMiraHome,
          realMiraHome,
        );
        // Check if declared root itself or any segment below MIRA_HOME is a symlink.
        const rootHasSymlink =
          isSameOrInside(realMiraHome, anchoredRoot) &&
          (await hasSymlinkBelowBase(realMiraHome, anchoredRoot));
        if (rootHasSymlink) {
          if (isSameOrInside(anchoredRoot, anchoredTarget)) {
            matchedSymlinkedRoot = true;
          }
          continue;
        }
        let realRoot: string;
        try {
          realRoot = await fs.promises.realpath(declaredRoot);
        } catch {
          continue;
        }
        if (!isSameOrInside(realMiraHome, realRoot)) {
          continue;
        }
        if (isStrictlyInside(realRoot, effectiveRealTarget)) {
          matchedDeclaredRoot = declaredRoot;
          matchedRealRoot = realRoot;
          break;
        }
      }

      if (!matchedDeclaredRoot || !matchedRealRoot) {
        if (matchedSymlinkedRoot) {
          return {
            status: "skipped",
            reason: "symlink",
            detail: "Declared area root is a symbolic link",
          };
        }
        return {
          status: "skipped",
          reason: "outside_root",
          detail: "Target is not strictly inside any valid declared area root",
        };
      }

      // Defense-in-depth S1 deny list.
      const relFromHome = path.relative(realMiraHome, effectiveRealTarget);
      if (isProtectedStorageRelPath(relFromHome)) {
        return {
          status: "skipped",
          reason: "protected",
          detail: "Path is protected by storage safety rules",
        };
      }

      // Active-in-use guard (e.g. log files currently written by Core).
      if (options.isPathCurrentlyInUse?.(effectiveRealTarget)) {
        return {
          status: "skipped",
          reason: "in_use",
          detail: "File is currently in use",
        };
      }

      const measurement = await measurePathStats(effectiveRealTarget);

      // Final synchronous verification block right before removal starts (zero awaits until `rm`):
      // 1. Re-verify MIRA_HOME real path, no parent/root below real MIRA_HOME became a symlink,
      //    and real parent path is still identical.
      let finalRealMiraHome: string;
      try {
        finalRealMiraHome = fs.realpathSync(absMiraHome);
      } catch {
        return {
          status: "skipped",
          reason: "outside_root",
          detail: "MIRA_HOME does not exist",
        };
      }
      if (
        normalizeForCompare(finalRealMiraHome) !==
        normalizeForCompare(realMiraHome)
      ) {
        return {
          status: "skipped",
          reason: "outside_root",
          detail: "MIRA_HOME path changed before removal",
        };
      }

      const anchoredParent = path.dirname(anchoredTarget);
      if (
        isSameOrInside(realMiraHome, anchoredParent) &&
        hasSymlinkBelowBaseSync(realMiraHome, anchoredParent)
      ) {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Parent path became a symbolic link before removal",
        };
      }
      const effectiveParent = path.dirname(effectiveRealTarget);
      if (
        isSameOrInside(realMiraHome, effectiveParent) &&
        hasSymlinkBelowBaseSync(realMiraHome, effectiveParent)
      ) {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Parent path became a symbolic link before removal",
        };
      }

      const anchoredMatchedRoot = anchorToRealMiraHome(
        matchedDeclaredRoot,
        absMiraHome,
        realMiraHome,
      );
      if (
        isSameOrInside(realMiraHome, anchoredMatchedRoot) &&
        hasSymlinkBelowBaseSync(realMiraHome, anchoredMatchedRoot)
      ) {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Declared area root became a symbolic link before removal",
        };
      }
      let finalRealRoot: string;
      try {
        finalRealRoot = fs.realpathSync(matchedDeclaredRoot);
      } catch {
        return {
          status: "skipped",
          reason: "outside_root",
          detail: "Declared area root no longer exists",
        };
      }
      if (
        normalizeForCompare(finalRealRoot) !==
          normalizeForCompare(matchedRealRoot) ||
        !isStrictlyInside(finalRealRoot, effectiveRealTarget)
      ) {
        return {
          status: "skipped",
          reason: "outside_root",
          detail: "Declared area root changed before removal",
        };
      }

      let finalRealParent: string;
      try {
        finalRealParent = fs.realpathSync(path.dirname(absTarget));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { status: "skipped", reason: "already_gone" };
        }
        throw err;
      }
      if (
        normalizeForCompare(finalRealParent) !== normalizeForCompare(realParent)
      ) {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Real parent path changed before removal",
        };
      }

      // 2. Final synchronous target lstat so a symlink swap cannot slip in.
      let finalStat: fs.Stats;
      try {
        finalStat = fs.lstatSync(effectiveRealTarget);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { status: "skipped", reason: "already_gone" };
        }
        throw err;
      }
      if (finalStat.isSymbolicLink()) {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Target became a symbolic link before removal",
        };
      }

      // 3. Final synchronous active-in-use guard.
      if (options.isPathCurrentlyInUse?.(effectiveRealTarget)) {
        return {
          status: "skipped",
          reason: "in_use",
          detail: "File is currently in use",
        };
      }

      // 4. Final synchronous category recheck (returning skipped keeps item; throwing keeps & fails item).
      const freedBytes = finalStat.isDirectory()
        ? measurement.bytes
        : finalStat.size;
      const finalMaxMtimeMs =
        measurement.maxMtimeMs === undefined
          ? finalStat.mtimeMs
          : Math.max(measurement.maxMtimeMs, finalStat.mtimeMs);
      if (removeOptions?.recheck) {
        const recheckSkipped = removeOptions.recheck({
          measuredBytes: freedBytes,
          maxMtimeMs: finalMaxMtimeMs,
          measurementIncomplete: measurement.incomplete,
        });
        if (recheckSkipped !== undefined) {
          return recheckSkipped;
        }
      }

      try {
        await fs.promises.rm(effectiveRealTarget, {
          recursive: true,
          force: false,
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { status: "skipped", reason: "already_gone" };
        }
        throw err;
      }

      return { status: "removed", freedBytes };
    },
  };
}

export { normalizeForCompare, isSameOrInside, isStrictlyInside };
