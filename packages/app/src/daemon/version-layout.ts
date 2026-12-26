import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  DaemonPendingUpgradeInfo,
  DaemonVersionEntry,
  DaemonVersionsResult,
} from "@mira/ui-api";

export const CORE_BINARY_FILENAME =
  process.platform === "win32" ? "mira-core.exe" : "mira-core";

/** macOS helper app that gives Core a name and icon in system settings. */
export const CORE_HELPER_BUNDLE_NAME = "Mira Core.app";
const CORE_HELPER_SUFFIX = path.join(
  path.sep,
  CORE_HELPER_BUNDLE_NAME,
  "Contents",
  "MacOS",
  CORE_BINARY_FILENAME,
);

/**
 * Maps the executable inside the helper app to the stable `mira-core` link that points at it:
 * `Mira.app/Contents/MacOS/mira-core`, or `mira-core` in a version directory.
 * `process.execPath` has that link resolved. Any other path is returned unchanged.
 */
export function coreEntryPath(execPath: string): string {
  if (!execPath.endsWith(CORE_HELPER_SUFFIX)) return execPath;
  const parent = execPath.slice(0, -CORE_HELPER_SUFFIX.length);
  const dir =
    path.basename(parent) === "Helpers"
      ? path.join(path.dirname(parent), "MacOS")
      : parent;
  return path.join(dir, CORE_BINARY_FILENAME);
}

/** Copies Core, with its helper app when it has one, and returns the staged `mira-core` path. */
export function stageCoreBinary(sourceBinary: string, stagingDir: string): string {
  const stagedBin = path.join(stagingDir, CORE_BINARY_FILENAME);
  const realSource = fs.realpathSync(sourceBinary);
  if (realSource.endsWith(CORE_HELPER_SUFFIX)) {
    const bundle = path.resolve(realSource, "..", "..", "..");
    fs.cpSync(bundle, path.join(stagingDir, CORE_HELPER_BUNDLE_NAME), {
      recursive: true,
      verbatimSymlinks: true,
    });
    fs.symlinkSync(CORE_HELPER_SUFFIX.slice(path.sep.length), stagedBin);
  } else {
    fs.copyFileSync(realSource, stagedBin);
    fs.chmodSync(stagedBin, 0o755);
  }
  return stagedBin;
}

export interface StoredVersionManifest {
  readonly id: string;
  readonly version: string;
  readonly commit?: string;
  readonly sha256Short?: string;
  readonly installedAt: string;
  readonly sourcePath?: string;
}

export interface PendingUpgradeRecord {
  readonly from: string;
  readonly fromVersion: string;
  readonly to: string;
  readonly toVersion: string;
  readonly startedAt: string;
  readonly deadlineMs: number;
  readonly confirmSeconds: number;
  readonly baselineRuns?: number;
  readonly maxCrashes: number;
  readonly logPath: string;
  /** Skip the notification that confirms the upgrade. */
  readonly quiet?: boolean;
}

export interface UpgradeAttemptsRecord {
  readonly to: string;
  readonly attempts: number;
}

export interface RollbackNoticeRecord {
  readonly from: string;
  readonly fromVersion: string;
  readonly to: string;
  readonly toVersion: string;
  readonly crashes: number;
  readonly reason: "crash_limit" | "deadline_exceeded" | "watchdog_crash_limit" | "watchdog_deadline";
  readonly rolledBackAt: string;
  readonly logPath: string;
}

export function coreRootDir(miraHome: string): string {
  return path.join(miraHome, "core");
}

export function coreVersionsDir(miraHome: string): string {
  return path.join(coreRootDir(miraHome), "versions");
}

export function coreCurrentLinkPath(miraHome: string): string {
  return path.join(coreRootDir(miraHome), "current");
}

export function corePreviousLinkPath(miraHome: string): string {
  return path.join(coreRootDir(miraHome), "previous");
}

export function coreCurrentBinaryPath(miraHome: string): string {
  return path.join(coreCurrentLinkPath(miraHome), CORE_BINARY_FILENAME);
}

export function corePreviousBinaryPath(miraHome: string): string {
  return path.join(corePreviousLinkPath(miraHome), CORE_BINARY_FILENAME);
}

export function pendingUpgradeFilePath(miraHome: string): string {
  return path.join(coreRootDir(miraHome), "pending-upgrade.json");
}

export function upgradeAttemptsFilePath(miraHome: string): string {
  return path.join(coreRootDir(miraHome), "upgrade-attempts.json");
}

export function rollbackNoticeFilePath(miraHome: string): string {
  return path.join(coreRootDir(miraHome), "rollback-notice.json");
}

export function writeJsonAtomic(
  filePath: string,
  value: unknown,
  mode = 0o600,
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode,
  });
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Atomically points `<miraHome>/core/<linkName>` at `versions/<versionId>` via
 * temp symlink creation + `rename(2)` so `launchd` never observes a missing symlink.
 */
export function atomicPointVersionSymlink(
  miraHome: string,
  linkName: "current" | "previous",
  versionId: string,
): void {
  const root = coreRootDir(miraHome);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const linkPath = path.join(root, linkName);
  const relTarget = path.join("versions", versionId);
  const tmpLink = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.rmSync(tmpLink, { force: true });
  } catch {
    // Ignore missing temp symlink.
  }
  fs.symlinkSync(relTarget, tmpLink);
  fs.renameSync(tmpLink, linkPath);
}

export function resolveVersionSymlinkId(linkPath: string): string | null {
  try {
    const st = fs.lstatSync(linkPath);
    if (!st.isSymbolicLink()) {
      return null;
    }
    const target = fs.readlinkSync(linkPath);
    const resolved = path.resolve(path.dirname(linkPath), target);
    const versionsParent = path.resolve(path.dirname(linkPath), "versions");
    if (path.dirname(resolved) !== versionsParent) {
      return null;
    }
    return path.basename(resolved);
  } catch {
    return null;
  }
}

export function computeFileSha256Short(filePath: string, length = 8): string {
  const buf = fs.readFileSync(filePath);
  return createHash("sha256").update(buf).digest("hex").slice(0, length);
}

export function sanitizeVersionToken(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  return cleaned.length > 0 ? cleaned : "0.0.0";
}

/**
 * Resolves either a direct `mira-core` binary path or a macOS `.app` bundle path
 * (`Mira.app` -> `Mira.app/Contents/MacOS/mira-core`).
 */
export function resolveUpgradeSourceBinary(fromPath: string): string {
  const expanded = path.resolve(fromPath.trim());
  let st: fs.Stats;
  try {
    st = fs.statSync(expanded);
  } catch {
    throw new Error(`Upgrade source does not exist: ${expanded}`);
  }

  if (st.isDirectory()) {
    const macosBin = path.join(
      expanded,
      "Contents",
      "MacOS",
      CORE_BINARY_FILENAME,
    );
    if (fs.existsSync(macosBin) && fs.statSync(macosBin).isFile()) {
      return macosBin;
    }
    const directChild = path.join(expanded, CORE_BINARY_FILENAME);
    if (fs.existsSync(directChild) && fs.statSync(directChild).isFile()) {
      return directChild;
    }
    throw new Error(
      `Directory "${expanded}" does not contain Contents/MacOS/${CORE_BINARY_FILENAME}`,
    );
  }

  if (!st.isFile()) {
    throw new Error(`Upgrade source is not a regular file: ${expanded}`);
  }
  return expanded;
}

export function readPendingUpgrade(
  miraHome: string,
): PendingUpgradeRecord | null {
  const parsed = readJsonSafe<Partial<PendingUpgradeRecord>>(
    pendingUpgradeFilePath(miraHome),
  );
  if (
    parsed &&
    typeof parsed.from === "string" &&
    typeof parsed.to === "string" &&
    typeof parsed.deadlineMs === "number" &&
    Number.isFinite(parsed.deadlineMs)
  ) {
    return {
      from: parsed.from,
      fromVersion:
        typeof parsed.fromVersion === "string"
          ? parsed.fromVersion
          : parsed.from,
      to: parsed.to,
      toVersion:
        typeof parsed.toVersion === "string" ? parsed.toVersion : parsed.to,
      startedAt:
        typeof parsed.startedAt === "string"
          ? parsed.startedAt
          : new Date().toISOString(),
      deadlineMs: parsed.deadlineMs,
      confirmSeconds:
        typeof parsed.confirmSeconds === "number" && parsed.confirmSeconds > 0
          ? parsed.confirmSeconds
          : 60,
      ...(typeof parsed.baselineRuns === "number"
        ? { baselineRuns: parsed.baselineRuns }
        : {}),
      maxCrashes:
        typeof parsed.maxCrashes === "number" && parsed.maxCrashes >= 1
          ? parsed.maxCrashes
          : 2,
      logPath: typeof parsed.logPath === "string" ? parsed.logPath : "",
      ...(parsed.quiet === true ? { quiet: true } : {}),
    };
  }
  return null;
}

export function toPublicPendingUpgradeInfo(
  rec: PendingUpgradeRecord | null,
): DaemonPendingUpgradeInfo | null {
  if (!rec) {
    return null;
  }
  return {
    from: rec.from,
    fromVersion: rec.fromVersion,
    to: rec.to,
    toVersion: rec.toVersion,
    startedAt: rec.startedAt,
    deadline: new Date(rec.deadlineMs).toISOString(),
  };
}

export function clearPendingUpgradeFiles(miraHome: string): void {
  for (const fp of [
    pendingUpgradeFilePath(miraHome),
    upgradeAttemptsFilePath(miraHome),
  ]) {
    try {
      fs.rmSync(fp, { force: true });
    } catch {
      // Ignore missing files.
    }
  }
}

export function performAtomicRollbackFromPending(
  miraHome: string,
  pending: PendingUpgradeRecord,
  meta: {
    readonly crashes: number;
    readonly reason: RollbackNoticeRecord["reason"];
    readonly nowIso?: string;
  },
): boolean {
  const prevDir = path.join(coreVersionsDir(miraHome), pending.from);
  const prevBin = path.join(prevDir, CORE_BINARY_FILENAME);
  if (!fs.existsSync(prevBin)) {
    clearPendingUpgradeFiles(miraHome);
    return false;
  }

  atomicPointVersionSymlink(miraHome, "current", pending.from);
  const notice: RollbackNoticeRecord = {
    from: pending.from,
    fromVersion: pending.fromVersion,
    to: pending.to,
    toVersion: pending.toVersion,
    crashes: meta.crashes,
    reason: meta.reason,
    rolledBackAt: meta.nowIso ?? new Date().toISOString(),
    logPath: pending.logPath,
  };
  writeJsonAtomic(rollbackNoticeFilePath(miraHome), notice);
  clearPendingUpgradeFiles(miraHome);
  return true;
}

/**
 * Early startup check invoked at the top of `mira serve` (before loading plugins or SQLite).
 * Increments the boot attempt counter for an in-flight `pending-upgrade.json` and
 * atomically rolls `current` back to `previous` if the candidate has crashed >= `maxCrashes` times.
 */
export function evaluateEarlyBootPendingUpgrade(
  miraHome: string,
  nowMs: number = Date.now(),
): {
  readonly action: "none" | "proceed" | "rolled_back";
  readonly attempts?: number;
  readonly from?: string;
  readonly to?: string;
} {
  const pending = readPendingUpgrade(miraHome);
  if (!pending) {
    return { action: "none" };
  }
  const currentId = resolveVersionSymlinkId(coreCurrentLinkPath(miraHome));
  if (currentId !== pending.to) {
    return { action: "none" };
  }

  const attemptsFile = upgradeAttemptsFilePath(miraHome);
  const existing = readJsonSafe<Partial<UpgradeAttemptsRecord>>(attemptsFile);
  const prevAttempts =
    existing && existing.to === pending.to && typeof existing.attempts === "number"
      ? existing.attempts
      : 0;
  const attempts = prevAttempts + 1;
  writeJsonAtomic(attemptsFile, {
    to: pending.to,
    attempts,
  } satisfies UpgradeAttemptsRecord);

  const priorCrashes = attempts - 1;
  const exceededCrashLimit = priorCrashes >= pending.maxCrashes;
  const exceededDeadlineAfterCrash =
    nowMs > pending.deadlineMs && priorCrashes >= 1;

  if (exceededCrashLimit || exceededDeadlineAfterCrash) {
    const rolledBack = performAtomicRollbackFromPending(miraHome, pending, {
      crashes: priorCrashes,
      reason: exceededCrashLimit ? "crash_limit" : "deadline_exceeded",
      nowIso: new Date(nowMs).toISOString(),
    });
    if (rolledBack) {
      return {
        action: "rolled_back",
        attempts,
        from: pending.from,
        to: pending.to,
      };
    }
  }

  return {
    action: "proceed",
    attempts,
    from: pending.from,
    to: pending.to,
  };
}

export function consumeRollbackNotice(
  miraHome: string,
): RollbackNoticeRecord | null {
  const fp = rollbackNoticeFilePath(miraHome);
  const notice = readJsonSafe<RollbackNoticeRecord>(fp);
  if (!notice || typeof notice.from !== "string" || typeof notice.to !== "string") {
    return null;
  }
  try {
    fs.rmSync(fp, { force: true });
  } catch {
    // Ignore unlink failure.
  }
  return notice;
}

export function readVersionsSnapshot(miraHome: string): DaemonVersionsResult {
  const versionsRoot = coreVersionsDir(miraHome);
  const currentId = resolveVersionSymlinkId(coreCurrentLinkPath(miraHome));
  const previousId = resolveVersionSymlinkId(corePreviousLinkPath(miraHome));
  const pending = readPendingUpgrade(miraHome);

  if (!fs.existsSync(versionsRoot)) {
    return {
      current: currentId,
      previous: previousId,
      pendingUpgrade: toPublicPendingUpgradeInfo(pending),
      versions: [],
    };
  }

  const entries: DaemonVersionEntry[] = [];
  for (const dirent of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.includes(".staging-")) {
      continue;
    }
    const dir = path.join(versionsRoot, dirent.name);
    const binPath = path.join(dir, CORE_BINARY_FILENAME);
    if (!fs.existsSync(binPath)) {
      continue;
    }
    const manifest = readJsonSafe<Partial<StoredVersionManifest>>(
      path.join(dir, "version.json"),
    );
    let fallbackTime = new Date(0).toISOString();
    try {
      fallbackTime = fs.statSync(binPath).mtime.toISOString();
    } catch {
      // Ignore stat error.
    }
    entries.push({
      id: dirent.name,
      version:
        typeof manifest?.version === "string" ? manifest.version : dirent.name,
      ...(typeof manifest?.commit === "string" && manifest.commit.length > 0
        ? { commit: manifest.commit }
        : {}),
      current: dirent.name === currentId,
      previous: dirent.name === previousId,
      installedAt:
        typeof manifest?.installedAt === "string"
          ? manifest.installedAt
          : fallbackTime,
      binaryPath: binPath,
    });
  }

  entries.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    if (a.previous !== b.previous) return a.previous ? -1 : 1;
    return b.installedAt.localeCompare(a.installedAt);
  });

  return {
    current: currentId,
    previous: previousId,
    pendingUpgrade: toPublicPendingUpgradeInfo(pending),
    versions: entries,
  };
}

export interface VersionPruneEntry {
  readonly id: string;
  readonly dir: string;
  readonly version: string;
  readonly installedAt: string;
  readonly installedAtMs: number;
  readonly reason?:
    | "current_version"
    | "previous_version"
    | "pending_upgrade"
    | "in_use"
    | "too_recent";
}

export interface StagingPruneEntry {
  readonly name: string;
  readonly dir: string;
  readonly mtimeMs: number;
}

export interface VersionPruneSelection {
  readonly removable: readonly VersionPruneEntry[];
  readonly kept: readonly VersionPruneEntry[];
  readonly stagingRemovable: readonly StagingPruneEntry[];
  readonly stagingKept: readonly StagingPruneEntry[];
}

const DEFAULT_STAGING_MIN_AGE_MS = 24 * 60 * 60 * 1000;

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "darwin" || process.platform === "win32"
    ? resolved.toLowerCase()
    : resolved;
}

function collectExecPathCandidates(execPath: string | undefined): readonly string[] {
  if (!execPath || !execPath.trim()) {
    return [];
  }
  const out = new Set<string>();
  const resolved = path.resolve(execPath);
  out.add(normalizePathForCompare(resolved));
  try {
    out.add(normalizePathForCompare(fs.realpathSync(resolved)));
  } catch {
    // Exec path may not exist in synthetic unit tests; resolved path still checked.
  }
  return [...out];
}

function isAnyPathInsideDir(
  dir: string,
  candidates: readonly string[],
): boolean {
  if (candidates.length === 0) return false;
  const dirCandidates = new Set<string>([normalizePathForCompare(dir)]);
  try {
    dirCandidates.add(normalizePathForCompare(fs.realpathSync(dir)));
  } catch {
    // Ignore missing realpath.
  }
  for (const dirNorm of dirCandidates) {
    for (const candidate of candidates) {
      if (candidate === dirNorm) return true;
      const rel = path.relative(dirNorm, candidate);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure read-only selection of Core version directories and `.staging-*` leftovers.
 * Never mutates the filesystem.
 *
 * Always keeps `current`, `previous`, both `pending-upgrade` endpoints (`from` & `to`),
 * any version referenced by an in-flight switch (`pendingVersionIds`) or `<miraHome>/updates/pending.json`,
 * the directory containing the running process executable (`process.execPath`),
 * plus `keepRecent` most recently installed versions when `keepRecent > 0`.
 * Leftover `.staging-*` directories are only removable when older than `stagingMinAgeMs` (default 24h).
 */
export function selectPrunableVersions(
  miraHome: string,
  options?: {
    readonly keepRecent?: number;
    readonly now?: number;
    readonly stagingMinAgeMs?: number;
    readonly execPath?: string;
    readonly pendingVersionIds?: ReadonlySet<string>;
  },
): VersionPruneSelection {
  const versionsRoot = coreVersionsDir(miraHome);
  if (!fs.existsSync(versionsRoot)) {
    return {
      removable: [],
      kept: [],
      stagingRemovable: [],
      stagingKept: [],
    };
  }
  const keepRecent = Math.max(0, options?.keepRecent ?? 3);
  const now = options?.now ?? Date.now();
  const stagingMinAgeMs = options?.stagingMinAgeMs ?? DEFAULT_STAGING_MIN_AGE_MS;
  const execPathCandidates = collectExecPathCandidates(
    options?.execPath ?? process.execPath,
  );

  const currentId = resolveVersionSymlinkId(coreCurrentLinkPath(miraHome));
  const previousId = resolveVersionSymlinkId(corePreviousLinkPath(miraHome));
  const pending = readPendingUpgrade(miraHome);
  const pendingAppUpdate = readJsonSafe<{
    readonly fromVersion?: unknown;
    readonly toVersion?: unknown;
  }>(path.join(miraHome, "updates", "pending.json"));
  const pendingAppVersions = new Set<string>();
  if (typeof pendingAppUpdate?.fromVersion === "string" && pendingAppUpdate.fromVersion.trim()) {
    pendingAppVersions.add(pendingAppUpdate.fromVersion.trim());
  }
  if (typeof pendingAppUpdate?.toVersion === "string" && pendingAppUpdate.toVersion.trim()) {
    pendingAppVersions.add(pendingAppUpdate.toVersion.trim());
  }
  const extraPendingIds = options?.pendingVersionIds;

  const candidates: Array<{
    readonly id: string;
    readonly dir: string;
    readonly version: string;
    readonly installedAt: string;
    readonly installedAtMs: number;
  }> = [];
  const stagingRemovable: StagingPruneEntry[] = [];
  const stagingKept: StagingPruneEntry[] = [];

  for (const dirent of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) {
      continue;
    }
    const dir = path.join(versionsRoot, dirent.name);
    if (dirent.name.includes(".staging-")) {
      let mtimeMs = now;
      try {
        mtimeMs = fs.lstatSync(dir).mtimeMs;
      } catch {
        mtimeMs = now;
      }
      const entry: StagingPruneEntry = { name: dirent.name, dir, mtimeMs };
      if (now - mtimeMs >= stagingMinAgeMs) {
        stagingRemovable.push(entry);
      } else {
        stagingKept.push(entry);
      }
      continue;
    }

    const manifest = readJsonSafe<Partial<StoredVersionManifest>>(
      path.join(dir, "version.json"),
    );
    let installedAt = "";
    let installedAtMs = 0;
    if (typeof manifest?.installedAt === "string") {
      installedAt = manifest.installedAt;
      const parsedMs = Date.parse(manifest.installedAt);
      installedAtMs = Number.isFinite(parsedMs) ? parsedMs : 0;
    } else {
      try {
        const st = fs.lstatSync(dir);
        installedAt = st.mtime.toISOString();
        installedAtMs = st.mtimeMs;
      } catch {
        installedAt = new Date(0).toISOString();
        installedAtMs = 0;
      }
    }
    candidates.push({
      id: dirent.name,
      dir,
      version:
        typeof manifest?.version === "string" ? manifest.version : dirent.name,
      installedAt,
      installedAtMs,
    });
  }

  candidates.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
  const recentIds = new Set<string>();
  for (const item of candidates.slice(0, keepRecent)) {
    recentIds.add(item.id);
  }

  const removable: VersionPruneEntry[] = [];
  const kept: VersionPruneEntry[] = [];
  for (const item of candidates) {
    if (item.id === currentId) {
      kept.push({ ...item, reason: "current_version" });
    } else if (item.id === previousId) {
      kept.push({ ...item, reason: "previous_version" });
    } else if (
      (pending && (item.id === pending.from || item.id === pending.to)) ||
      extraPendingIds?.has(item.id) ||
      pendingAppVersions.has(item.version)
    ) {
      kept.push({ ...item, reason: "pending_upgrade" });
    } else if (isAnyPathInsideDir(item.dir, execPathCandidates)) {
      kept.push({ ...item, reason: "in_use" });
    } else if (recentIds.has(item.id)) {
      kept.push({ ...item, reason: "too_recent" });
    } else {
      removable.push(item);
    }
  }

  return { removable, kept, stagingRemovable, stagingKept };
}

/**
 * Retains `current`, `previous`, any active `pending-upgrade` endpoints, and the
 * `keepRecent` most recently installed versions (default 3), removing older version directories.
 */
export function pruneVersionDirectories(
  miraHome: string,
  keepRecent = 3,
): string[] {
  const selection = selectPrunableVersions(miraHome, {
    keepRecent: Math.max(1, keepRecent),
  });
  const removed: string[] = [];
  for (const item of selection.removable) {
    try {
      fs.rmSync(item.dir, {
        recursive: true,
        force: true,
      });
      removed.push(item.id);
    } catch {
      // Ignore cleanup errors.
    }
  }
  return removed;
}
