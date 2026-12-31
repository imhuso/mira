import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCoreTranslator } from "./i18n/index.ts";
import {
  expandHomePath,
  externalProjectConfigPath,
  legacyProjectLocalConfigPath,
  normalizeProjectConfigKey,
  parseMiraConfig,
  projectConfigPath,
  resolveDefaultWorktreeDir,
  type MiraConfigStore,
  type StoredProjectConfig,
} from "./mira-config.ts";
import { AppError } from "./errors.ts";
import { killProcessGroup } from "./process-tree.ts";
import { trimDashes } from "./trim-dashes.ts";
import { hardenedGitEnv, markUntrustedWorktree, sessionGitEnv } from "./untrusted-worktree.ts";

export interface GitStatusResult {
  readonly isRepo: boolean;
  readonly branch?: string;
  readonly detached?: boolean;
  readonly head?: string;
  readonly dirty?: boolean;
  readonly dirtyCount?: number;
  readonly stagedCount?: number;
  readonly unstagedCount?: number;
  readonly untrackedCount?: number;
  readonly ahead?: number;
  readonly behind?: number;
}

export interface GitBranchesResult {
  readonly current?: string;
  readonly local: readonly string[];
}

export const WORKTREE_RETAIN_REASONS = [
  "dirty",
  "untracked",
  "unpushed",
  "running",
  "in_use",
  "locked",
  "not_managed",
  "main_checkout",
  "broken_metadata",
  "remove_failed",
] as const;

export type WorktreeRetainReason = (typeof WORKTREE_RETAIN_REASONS)[number];

export interface GitDefaultBranch {
  readonly ref: string;
  readonly localName: string;
}

export interface GitWorktreeEntry {
  readonly path: string;
  readonly branch?: string;
  readonly head: string;
  readonly isMain: boolean;
  readonly locked?: boolean;
  readonly prunable?: boolean;
  readonly managed?: boolean;
  readonly orphan?: boolean;
  readonly retainReason?: WorktreeRetainReason;
}

export interface GitWorktreeListResult {
  readonly worktrees: readonly GitWorktreeEntry[];
}

export interface GitWorktreeInspectResult {
  readonly exists: boolean;
  /** Commit SHA of HEAD; absent on an unborn branch. */
  readonly headSha?: string;
  readonly dirty: boolean;
  readonly untracked: boolean;
  readonly unpushedCommits: number;
  readonly merged: boolean;
  /**
   * HEAD sits on the default branch's first-parent chain: the checkout carries no
   * commits of its own (e.g. a freshly created worktree branch), so there is
   * nothing to merge or deliver yet.
   */
  readonly noOwnCommits?: boolean;
  readonly remoteExists: boolean;
  readonly branch?: string;
  readonly defaultBranch?: string;
  /** Resolved git ref for the default branch (e.g. `origin/main` or `main`). */
  readonly defaultBranchRef?: string;
  readonly remoteUrl?: string;
  /**
   * Repo-root-relative POSIX paths with staged, unstaged, or untracked changes
   * (renames list both sides). Present whenever `git status` succeeded.
   */
  readonly changedFiles?: readonly string[];
  /** Absolute repository top level (`git rev-parse --show-toplevel`). */
  readonly topLevel?: string;
  readonly gitError?: string;
}

export const WORKTREE_TRASH_DIR = ".mira-trash";

export interface GitWorktreeRemoveOptions {
  readonly deleteBranch?: boolean;
  readonly branch?: string;
  readonly inspected?: GitWorktreeInspectResult;
  readonly defaultBranch?: { readonly ref: string; readonly localName: string };
  /**
   * When true, takes a fresh git inspection right before the synchronous
   * `recheck` and removal (as the last async step before removal starts).
   * If the fresh inspection cannot be read or shows dirty/untracked/unpushed
   * content, removal is aborted with the matching retain reason. If HEAD moved
   * since `inspected`, the stale branch-deletion decision is not used.
   */
  readonly verifyCleanBeforeRemove?: boolean;
  /**
   * HEAD commit proven to be in a merged PR. With `verifyCleanBeforeRemove`, commits that
   * look unpushed are accepted only while the freshly read HEAD is exactly this commit.
   */
  readonly approvedHeadSha?: string;
  /**
   * Synchronous final safety check invoked after any async preparation and
   * immediately before worktree removal starts, with no `await` in between (S2).
   * Returning a non-empty reason aborts removal without deleting the worktree.
   */
  readonly recheck?: () => string | undefined;
}

export interface GitWorktreeRemoveResult {
  readonly removed: boolean;
  readonly branchDeleted: boolean;
  readonly branch?: string;
  readonly skippedReason?: string;
  readonly error?: string;
}

export interface GitWorktreePruneResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface GitWorktreeCreateResult {
  readonly path: string;
  readonly branch: string;
}

export type WorktreePathSource = "default" | "global" | "project";

export interface GitWorktreeConfigView {
  readonly repoRoot: string;
  readonly projectName: string;
  /** Effective base worktree directory before appending the project subdirectory. */
  readonly baseDir: string;
  /** Per-project subdirectory (`<baseDir>/<projectSubdir>`) where this project's worktrees live. */
  readonly projectWorktreeDir: string;
  readonly source: WorktreePathSource;
  readonly projectOverride?: string;
  readonly globalDir: string;
  readonly defaultDir: string;
  /** When true, non-isolated subagents cannot directly mutate the main git checkout. */
  readonly strictMainCheckout: boolean;
  /** Effective default for whether new issue / work launches use an isolated Git worktree. */
  readonly defaultUseWorktree: boolean;
  /** Which scope provides `defaultUseWorktree`: default (true), global, or project override. */
  readonly defaultUseWorktreeSource: WorktreePathSource;
  /** Global default for `defaultUseWorktree` (before project override). */
  readonly defaultUseWorktreeGlobal: boolean;
  /** Explicit project-level override for `defaultUseWorktree`, if set. */
  readonly defaultUseWorktreeProjectOverride?: boolean;
  /** Last worktree choice for new chats in this project (false until chosen, or outside Git). */
  readonly newSessionWorktree: boolean;
}

export const GIT_UPDATED_TOPIC = "git.updated";

export interface GitDiffFileEntry {
  readonly path: string;
  readonly status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  readonly additions: number;
  readonly deletions: number;
  readonly staged?: boolean;
  readonly unstaged?: boolean;
  /** True when the file is outside Git tracking (e.g. `.gitignore`d or outside the repository). */
  readonly nonGit?: boolean;
}

export interface GitMutationResult {
  readonly ok: true;
  readonly status: GitStatusResult;
}

export interface GitCommitResult {
  readonly ok: true;
  readonly commit: string;
  readonly message: string;
  readonly status: GitStatusResult;
}

export interface GitCheckoutResult {
  readonly ok: true;
  readonly branch: string;
  readonly status: GitStatusResult;
}

export interface GitDiffResult {
  readonly isRepo: boolean;
  readonly files: readonly GitDiffFileEntry[];
  readonly patch: string;
}

export interface GitCommitInfo {
  readonly hash: string;
  readonly shortHash: string;
  readonly authorName: string;
  /** Author date, strict ISO 8601. */
  readonly date: string;
  readonly subject: string;
  readonly body: string;
  readonly parents: readonly string[];
}

export interface GitLogResult {
  readonly isRepo: boolean;
  readonly commits: readonly GitCommitInfo[];
  readonly hasMore: boolean;
}

export interface GitCommitFileEntry {
  /** Repository-root-relative path (the new path for renames). */
  readonly path: string;
  /** Previous path, present only for renames. */
  readonly oldPath?: string;
  readonly status: "modified" | "added" | "deleted" | "renamed";
  /** Zero for binary files. */
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

export interface GitShowResult {
  readonly isRepo: boolean;
  /** Absent when `isRepo` is false. */
  readonly commit?: GitCommitInfo;
  readonly files: readonly GitCommitFileEntry[];
  /** Unified diff of the requested file; empty when no path was requested. */
  readonly patch: string;
}

export interface GitSnapshotResult {
  readonly isRepo: boolean;
  readonly workTreeRoot?: string;
  readonly snapshotSha?: string;
  readonly headSha?: string;
  readonly branch?: string;
}

export interface GitRestoreSnapshotOptions {
  readonly snapshotSha: string;
  readonly headSha?: string;
  readonly branch?: string;
}

export interface WorkspaceReadFileResult {
  readonly exists: boolean;
  readonly resolvedPath?: string;
  readonly binary?: boolean;
  readonly truncated?: boolean;
  /** True when content was reconstructed from session write/edit history after temp/worktree cleanup. */
  readonly reconstructed?: boolean;
  readonly totalLines: number;
  readonly content: string;
}

interface WorkspaceFileIndex {
  readonly files: readonly string[];
  readonly byBasename: ReadonlyMap<string, readonly string[]>;
  readonly byLowerBasename: ReadonlyMap<string, readonly string[]>;
  readonly fromGit: boolean;
  readonly builtAt: number;
}

const FILE_INDEX_TTL_MS = 30_000;
const FILE_INDEX_MAX_ENTRIES = 16;

function buildWorkspaceFileIndex(
  files: readonly string[],
  fromGit: boolean,
): WorkspaceFileIndex {
  const byBasename = new Map<string, string[]>();
  const byLowerBasename = new Map<string, string[]>();
  for (const file of files) {
    const slash = file.lastIndexOf("/");
    const base = slash === -1 ? file : file.slice(slash + 1);
    const exactList = byBasename.get(base);
    if (exactList) {
      exactList.push(file);
    } else {
      byBasename.set(base, [file]);
    }
    const lowerBase = base.toLowerCase();
    const lowerList = byLowerBasename.get(lowerBase);
    if (lowerList) {
      lowerList.push(file);
    } else {
      byLowerBasename.set(lowerBase, [file]);
    }
  }
  return {
    files,
    byBasename,
    byLowerBasename,
    fromGit,
    builtAt: Date.now(),
  };
}

function queryWorkspaceFileIndex(
  index: WorkspaceFileIndex,
  normQuery: string,
  limit: number,
): readonly string[] {
  if (!normQuery) {
    return index.files.slice(0, limit);
  }
  const lowerQuery = normQuery.toLowerCase();
  const slash = normQuery.lastIndexOf("/");
  const queryBase = slash === -1 ? normQuery : normQuery.slice(slash + 1);
  const lowerQueryBase = queryBase.toLowerCase();

  const rankMatch = (filePath: string): number => {
    if (filePath === normQuery) return 0;
    if (filePath.endsWith(`/${normQuery}`)) return 1;
    const lower = filePath.toLowerCase();
    if (lower === lowerQuery || lower.endsWith(`/${lowerQuery}`)) return 2;
    const fSlash = filePath.lastIndexOf("/");
    const base = fSlash === -1 ? filePath : filePath.slice(fSlash + 1);
    if (queryBase && base === queryBase) return 3;
    if (lowerQueryBase && base.toLowerCase() === lowerQueryBase) return 4;
    if (lower.includes(lowerQuery)) return 5;
    return -1;
  };

  // O(1) fast path: check exact/case-insensitive basename buckets before scanning all files.
  const fastCandidates =
    index.byBasename.get(queryBase) ??
    index.byLowerBasename.get(lowerQueryBase);
  const pool =
    fastCandidates && fastCandidates.length > 0 ? fastCandidates : index.files;

  const scored: Array<{ readonly file: string; readonly rank: number }> = [];
  for (const file of pool) {
    const rank = rankMatch(file);
    if (rank !== -1) {
      scored.push({ file, rank });
    }
  }
  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.file.length !== b.file.length) return a.file.length - b.file.length;
    return a.file.localeCompare(b.file);
  });
  return scored.slice(0, limit).map((s) => s.file);
}

interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly rawStdout: string;
  readonly stderr: string;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: NodeJS.ProcessEnv,
): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...sessionGitEnv(cwd),
          // Prevent read-only commands (`git status`, `git diff`, etc.) from
          // acquiring `.git/.../index.lock` and racing with concurrent git writes.
          GIT_OPTIONAL_LOCKS: "0",
          ...(extraEnv ?? {}),
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            stdout: "",
            rawStdout: "",
            stderr: (stderr ?? error.message ?? "").trim(),
          });
          return;
        }
        resolve({
          ok: true,
          stdout: stdout.trim(),
          rawStdout: stdout,
          stderr: (stderr ?? "").trim(),
        });
      },
    );
  });
}

const FETCH_KILL_GRACE_MS = 1_000;

/**
 * Runs an unattended network git command that can never prompt. Settles with `false` as soon
 * as `signal` aborts; git and its transport helpers are then terminated in the background,
 * with SIGTERM first so git removes its own lock files.
 */
function runGitNetwork(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      stdio: "ignore",
      // Its own group, so ssh / remote helpers die with it and have no terminal to prompt on.
      detached: process.platform !== "win32",
      windowsHide: true,
      env: {
        ...sessionGitEnv(cwd),
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS_REQUIRE: "never",
        GCM_INTERACTIVE: "never",
      },
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (killSignal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        killProcessGroup(child.pid, killSignal);
      } catch {
        // Already gone.
      }
    };
    const onAbort = () => {
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), FETCH_KILL_GRACE_MS);
      resolve(false);
    };
    const finish = (ok: boolean) => {
      signal.removeEventListener("abort", onAbort);
      clearTimeout(killTimer);
      resolve(ok);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0));
  });
}

const COMMIT_FIELD_COUNT = 7;
const COMMIT_LOG_ARGS = [
  "log",
  "-z",
  "--no-show-signature",
  "--format=%H%x00%h%x00%an%x00%aI%x00%P%x00%s%x00%b",
] as const;

/** Commit messages cannot contain NUL, so the output is a flat list of fields. */
function parseCommitLog(raw: string): GitCommitInfo[] {
  const fields = raw.split("\0");
  const commits: GitCommitInfo[] = [];
  for (let i = 0; i + COMMIT_FIELD_COUNT <= fields.length; i += COMMIT_FIELD_COUNT) {
    commits.push({
      hash: fields[i]!,
      shortHash: fields[i + 1]!,
      authorName: fields[i + 2]!,
      date: fields[i + 3]!,
      parents: fields[i + 4] ? fields[i + 4]!.split(" ") : [],
      subject: fields[i + 5]!,
      body: fields[i + 6]!.trimEnd(),
    });
  }
  return commits;
}

/** Parse `diff-tree -z --raw --numstat`: all raw records first, then numstat records. */
function parseCommitFiles(raw: string): GitCommitFileEntry[] {
  const fields = raw.split("\0");
  const statusByPath = new Map<string, GitCommitFileEntry["status"]>();
  const files: GitCommitFileEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field.startsWith(":")) {
      const code = field[field.lastIndexOf(" ") + 1];
      // Renames carry the old path before the new one.
      if (code === "R") i += 1;
      statusByPath.set(
        fields[++i]!,
        code === "A" ? "added" : code === "D" ? "deleted" : code === "R" ? "renamed" : "modified",
      );
      continue;
    }
    if (!field) continue;
    const addEnd = field.indexOf("\t");
    const delEnd = field.indexOf("\t", addEnd + 1);
    const additions = field.slice(0, addEnd);
    const binary = additions === "-";
    let filePath = field.slice(delEnd + 1);
    let oldPath: string | undefined;
    if (!filePath) {
      oldPath = fields[++i]!;
      filePath = fields[++i]!;
    }
    files.push({
      path: filePath,
      ...(oldPath !== undefined ? { oldPath } : {}),
      status: statusByPath.get(filePath) ?? "modified",
      additions: binary ? 0 : Number(additions),
      deletions: binary ? 0 : Number(field.slice(addEnd + 1, delEnd)),
      binary,
    });
  }
  return files;
}

function gitQueryError(message: string): AppError {
  return new AppError("GIT_OPERATION_FAILED", -32000, message);
}

interface PorcelainV2Status {
  readonly headSha?: string;
  readonly dirty: boolean;
  readonly untracked: boolean;
  readonly branch?: string;
  readonly upstream?: string;
  readonly ahead?: number;
  readonly changedFiles: readonly string[];
}

/**
 * Parse `git status --porcelain=v2 --branch -z --untracked-files=all` output.
 * With `-z`, records are NUL-separated and unquoted; rename/copy (`2`) records
 * are followed by an extra record holding the original path.
 */
function parsePorcelainV2Status(rawStdout: string): PorcelainV2Status {
  let dirty = false;
  let untracked = false;
  let headSha: string | undefined;
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead: number | undefined;
  const changedFiles: string[] = [];
  const records = rawStdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const line = records[i]!;
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      if (oid && oid !== "(initial)") headSha = oid;
    } else if (line.startsWith("# branch.head ")) {
      const headName = line.slice("# branch.head ".length).trim();
      if (headName && headName !== "(detached)") {
        branch = headName;
      }
    } else if (line.startsWith("# branch.upstream ")) {
      const up = line.slice("# branch.upstream ".length).trim();
      if (up) upstream = up;
    } else if (line.startsWith("# branch.ab ")) {
      const m = /^\+(\d+)\s+-(\d+)/.exec(line.slice("# branch.ab ".length).trim());
      if (m) {
        ahead = Number.parseInt(m[1]!, 10);
      }
    } else if (line.startsWith("? ")) {
      untracked = true;
      changedFiles.push(line.slice(2));
    } else if (line.startsWith("# ") || line.startsWith("! ")) {
      continue;
    } else {
      dirty = true;
      // Fields before the path: `1` has 8, `2` has 9, `u` has 10.
      const fieldCount = line[0] === "2" ? 9 : line[0] === "u" ? 10 : 8;
      changedFiles.push(line.split(" ").slice(fieldCount).join(" "));
      if (line[0] === "2") {
        const original = records[++i];
        if (original) changedFiles.push(original);
      }
    }
  }
  return {
    dirty,
    untracked,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(upstream !== undefined ? { upstream } : {}),
    ...(ahead !== undefined ? { ahead } : {}),
    changedFiles,
  };
}

export interface GitDirtyFilesSnapshot {
  /** Absolute repository top level (`git rev-parse --show-toplevel`). */
  readonly topLevel: string;
  /** Repo-root-relative POSIX paths with staged, unstaged, or untracked changes. */
  readonly files: readonly string[];
}

function sanitizeWorktreeDirSlug(branch: string): string {
  return trimDashes(branch.trim().replace(/[^a-zA-Z0-9._-]+/g, "-")) || "worktree";
}

function resolveConfiguredBaseDir(raw: string, relativeAnchor: string): string {
  const expanded = expandHomePath(raw);
  if (path.isAbsolute(expanded)) {
    return path.resolve(expanded);
  }
  return path.resolve(relativeAnchor, expanded);
}

function readRepoConfigStrictMainCheckout(repoRoot: string): boolean | undefined {
  for (const cfgFile of [
    externalProjectConfigPath(repoRoot),
    legacyProjectLocalConfigPath(repoRoot),
    projectConfigPath(repoRoot),
  ]) {
    try {
      if (fs.existsSync(cfgFile)) {
        const raw = fs.readFileSync(cfgFile, "utf8");
        if (/^\s*strictMainCheckout\s*:\s*true\b/m.test(raw)) {
          return true;
        }
        if (/^\s*strictMainCheckout\s*:\s*false\b/m.test(raw)) {
          return false;
        }
        if (/^\s*checkoutIsolation\s*:\s*["']?strict["']?\b/m.test(raw)) {
          return true;
        }
      }
    } catch {
      // Ignore unreadable repo-level config files.
    }
  }
  return undefined;
}

function readRepoConfigWorktreeDir(repoRoot: string): string | undefined {
  for (const cfgFile of [
    externalProjectConfigPath(repoRoot),
    legacyProjectLocalConfigPath(repoRoot),
    projectConfigPath(repoRoot),
  ]) {
    try {
      if (fs.existsSync(cfgFile)) {
        const parsed = parseMiraConfig(fs.readFileSync(cfgFile, "utf8"));
        if (parsed.worktreeDir && parsed.worktreeDir.trim().length > 0) {
          return parsed.worktreeDir.trim();
        }
      }
    } catch {
      // Ignore unreadable repo-level config files.
    }
  }
  return undefined;
}

export class GitService {
  private readonly configStoreProvider?: () => MiraConfigStore | undefined;
  private readonly fileIndexCache = new Map<string, WorkspaceFileIndex>();
  private readonly fileIndexInflight = new Map<string, Promise<WorkspaceFileIndex>>();
  private readonly walkIndexCache = new Map<string, WorkspaceFileIndex>();
  private readonly walkIndexInflight = new Map<string, Promise<WorkspaceFileIndex>>();

  constructor(
    configStoreOrProvider?:
      | MiraConfigStore
      | (() => MiraConfigStore | undefined),
  ) {
    if (typeof configStoreOrProvider === "function") {
      this.configStoreProvider = configStoreOrProvider;
    } else if (configStoreOrProvider) {
      this.configStoreProvider = () => configStoreOrProvider;
    }
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return this.configStoreProvider?.();
  }

  private readonly repoRootCache = new Map<
    string,
    { readonly isRepo: boolean; readonly repoRoot: string; readonly at: number }
  >();
  private readonly repoRootInflight = new Map<
    string,
    Promise<{ readonly isRepo: boolean; readonly repoRoot: string }>
  >();

  private setRepoRootCache(
    key: string,
    entry: { readonly isRepo: boolean; readonly repoRoot: string; readonly at: number },
  ): void {
    if (this.repoRootCache.has(key)) {
      this.repoRootCache.delete(key);
    } else if (this.repoRootCache.size >= 256) {
      const oldest = this.repoRootCache.keys().next().value;
      if (oldest !== undefined) this.repoRootCache.delete(oldest);
    }
    this.repoRootCache.set(key, entry);
  }

  async resolveRepoRoot(cwd: string): Promise<{
    readonly isRepo: boolean;
    readonly repoRoot: string;
  }> {
    const fallbackRoot = normalizeProjectConfigKey(cwd || ".");
    const now = Date.now();
    const cached = this.repoRootCache.get(fallbackRoot);
    if (cached && now - cached.at < 30_000) {
      return { isRepo: cached.isRepo, repoRoot: cached.repoRoot };
    }
    const inflight = this.repoRootInflight.get(fallbackRoot);
    if (inflight) {
      return inflight;
    }
    const task = this.resolveRepoRootUncached(cwd, fallbackRoot, now).finally(() => {
      this.repoRootInflight.delete(fallbackRoot);
    });
    this.repoRootInflight.set(fallbackRoot, task);
    return task;
  }

  private async resolveRepoRootUncached(
    cwd: string,
    fallbackRoot: string,
    now: number,
  ): Promise<{
    readonly isRepo: boolean;
    readonly repoRoot: string;
  }> {
    const revRes = await runGit(cwd, [
      "rev-parse",
      "--git-common-dir",
      "--show-toplevel",
    ]);
    if (!revRes.ok || !revRes.stdout) {
      this.setRepoRootCache(fallbackRoot, {
        isRepo: false,
        repoRoot: fallbackRoot,
        at: now,
      });
      return { isRepo: false, repoRoot: fallbackRoot };
    }
    const lines = revRes.rawStdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const commonDir = lines[0];
    const topLevel = lines[1];
    if (!topLevel) {
      return { isRepo: false, repoRoot: fallbackRoot };
    }
    let mainRepoRoot = topLevel;
    if (commonDir) {
      const resolvedCommon = path.resolve(cwd, commonDir);
      if (path.basename(resolvedCommon) === ".git") {
        mainRepoRoot = path.dirname(resolvedCommon);
      }
    }
    const normalizedRoot = normalizeProjectConfigKey(mainRepoRoot);
    if (this.repoRootCache.size >= 256) {
      const oldest = this.repoRootCache.keys().next().value;
      if (oldest !== undefined) this.repoRootCache.delete(oldest);
    }
    this.repoRootCache.set(fallbackRoot, {
      isRepo: true,
      repoRoot: normalizedRoot,
      at: now,
    });
    return {
      isRepo: true,
      repoRoot: normalizedRoot,
    };
  }

  async getWorktreeConfig(cwd: string): Promise<GitWorktreeConfigView> {
    if (!cwd || typeof cwd !== "string") {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Missing working directory path",
      );
    }
    const { isRepo, repoRoot } = await this.resolveRepoRoot(cwd);
    const projectName = path.basename(repoRoot) || "project";
    const projectSubdir = sanitizeWorktreeDirSlug(projectName);

    const defaultWorktreeDir = resolveDefaultWorktreeDir();
    const cfg = this.getConfigStore()?.read() ?? {};
    const globalRaw = cfg.worktreeDir?.trim();
    const globalDir = globalRaw
      ? resolveConfiguredBaseDir(globalRaw, os.homedir())
      : defaultWorktreeDir;

    const storedProject = cfg.projects?.[repoRoot];
    const storedProjectRaw = storedProject?.worktreeDir?.trim();
    const repoFileRaw = readRepoConfigWorktreeDir(repoRoot);
    const projectRaw = storedProjectRaw || repoFileRaw;

    const strictMainCheckout =
      typeof storedProject?.strictMainCheckout === "boolean"
        ? storedProject.strictMainCheckout
        : (readRepoConfigStrictMainCheckout(repoRoot) ?? false);

    const globalUseWorktreeRaw = cfg.defaultUseWorktree;
    const defaultUseWorktreeGlobal =
      typeof globalUseWorktreeRaw === "boolean" ? globalUseWorktreeRaw : true;
    const projectUseWorktreeRaw = storedProject?.defaultUseWorktree;
    let defaultUseWorktreeSource: WorktreePathSource;
    let defaultUseWorktree: boolean;
    if (typeof projectUseWorktreeRaw === "boolean") {
      defaultUseWorktreeSource = "project";
      defaultUseWorktree = projectUseWorktreeRaw;
    } else if (typeof globalUseWorktreeRaw === "boolean") {
      defaultUseWorktreeSource = "global";
      defaultUseWorktree = globalUseWorktreeRaw;
    } else {
      defaultUseWorktreeSource = "default";
      defaultUseWorktree = true;
    }

    let source: WorktreePathSource;
    let baseDir: string;
    if (projectRaw) {
      source = "project";
      baseDir = resolveConfiguredBaseDir(projectRaw, repoRoot);
    } else if (
      globalRaw &&
      path.resolve(globalDir) !== path.resolve(defaultWorktreeDir)
    ) {
      source = "global";
      baseDir = globalDir;
    } else {
      source = "default";
      baseDir = defaultWorktreeDir;
    }

    return {
      repoRoot,
      projectName,
      baseDir,
      projectWorktreeDir: path.join(baseDir, projectSubdir),
      source,
      ...(projectRaw ? { projectOverride: projectRaw } : {}),
      globalDir,
      defaultDir: defaultWorktreeDir,
      strictMainCheckout,
      defaultUseWorktree,
      defaultUseWorktreeSource,
      defaultUseWorktreeGlobal,
      ...(typeof projectUseWorktreeRaw === "boolean"
        ? { defaultUseWorktreeProjectOverride: projectUseWorktreeRaw }
        : {}),
      newSessionWorktree: isRepo && storedProject?.newSessionWorktree === true,
    };
  }

  async setProjectWorktreeConfig(
    cwd: string,
    options: {
      readonly worktreeDir?: string | null;
      readonly strictMainCheckout?: boolean | null;
      readonly defaultUseWorktree?: boolean | null;
      readonly newSessionWorktree?: boolean | null;
    },
  ): Promise<GitWorktreeConfigView> {
    if (!cwd || typeof cwd !== "string") {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Missing working directory path",
      );
    }
    const store = this.getConfigStore();
    if (!store) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32004,
        "Configuration store is not available",
      );
    }
    const { repoRoot } = await this.resolveRepoRoot(cwd);

    store.update((cur) => {
      const nextProjects: Record<string, StoredProjectConfig> = {
        ...(cur.projects ?? {}),
      };
      const prevEntry = nextProjects[repoRoot] ?? {};
      const nextWorktreeDir =
        options.worktreeDir !== undefined
          ? typeof options.worktreeDir === "string" && options.worktreeDir.trim().length > 0
            ? options.worktreeDir.trim()
            : undefined
          : prevEntry.worktreeDir;
      const nextStrict =
        options.strictMainCheckout !== undefined
          ? options.strictMainCheckout === null
            ? undefined
            : Boolean(options.strictMainCheckout)
          : prevEntry.strictMainCheckout;
      const nextDefaultUseWorktree =
        options.defaultUseWorktree !== undefined
          ? options.defaultUseWorktree === null
            ? undefined
            : Boolean(options.defaultUseWorktree)
          : prevEntry.defaultUseWorktree;
      const nextNewSessionWorktree =
        options.newSessionWorktree !== undefined
          ? (options.newSessionWorktree ?? undefined)
          : prevEntry.newSessionWorktree;

      if (
        nextWorktreeDir ||
        nextStrict !== undefined ||
        nextDefaultUseWorktree !== undefined ||
        nextNewSessionWorktree !== undefined
      ) {
        nextProjects[repoRoot] = {
          ...(nextWorktreeDir ? { worktreeDir: nextWorktreeDir } : {}),
          ...(nextStrict !== undefined ? { strictMainCheckout: nextStrict } : {}),
          ...(nextDefaultUseWorktree !== undefined
            ? { defaultUseWorktree: nextDefaultUseWorktree }
            : {}),
          ...(nextNewSessionWorktree !== undefined
            ? { newSessionWorktree: nextNewSessionWorktree }
            : {}),
        };
      } else {
        delete nextProjects[repoRoot];
      }
      return {
        ...cur,
        projects:
          Object.keys(nextProjects).length > 0 ? nextProjects : undefined,
      };
    });

    return this.getWorktreeConfig(repoRoot);
  }

  async setProjectWorktreeDir(
    cwd: string,
    worktreeDir: string | null | undefined,
  ): Promise<GitWorktreeConfigView> {
    return this.setProjectWorktreeConfig(cwd, {
      worktreeDir: typeof worktreeDir === "string" ? worktreeDir : null,
    });
  }

  /**
   * Asynchronous snapshot of the checkout's dirty file paths. Used to bracket
   * opaque shell tool calls on a shared checkout before/after the command runs
   * without blocking the event loop. Returns undefined when git
   * cannot report status.
   */
  async dirtyFilesSnapshot(
    cwd: string,
  ): Promise<GitDirtyFilesSnapshot | undefined> {
    if (!cwd || typeof cwd !== "string") return undefined;
    const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (!top.ok || !top.stdout) return undefined;
    const status = await runGit(cwd, [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
    ]);
    if (!status.ok) return undefined;
    return {
      topLevel: top.stdout,
      files: parsePorcelainV2Status(status.rawStdout).changedFiles,
    };
  }

  private readonly statusInflight = new Map<string, Promise<GitStatusResult>>();

  async status(cwd: string): Promise<GitStatusResult> {
    if (!cwd || typeof cwd !== "string") {
      return { isRepo: false };
    }
    const existing = this.statusInflight.get(cwd);
    if (existing) {
      return existing;
    }
    const task = this.statusUncached(cwd).finally(() => {
      this.statusInflight.delete(cwd);
    });
    this.statusInflight.set(cwd, task);
    return task;
  }

  private async statusUncached(cwd: string): Promise<GitStatusResult> {
    // Single git invocation returns branch, HEAD oid, ahead/behind, and porcelain status
    const res = await runGit(cwd, ["status", "--porcelain=v2", "--branch"]);
    if (!res.ok) {
      return { isRepo: false };
    }

    let branch: string | undefined;
    let head: string | undefined;
    let ahead: number | undefined;
    let behind: number | undefined;
    let dirtyCount = 0;
    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;

    for (const line of res.rawStdout.split(/\r?\n/)) {
      if (line.length === 0) continue;
      if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length).trim();
        if (oid && oid !== "(initial)") {
          head = oid.slice(0, 7);
        }
      } else if (line.startsWith("# branch.head ")) {
        const name = line.slice("# branch.head ".length).trim();
        if (name && name !== "(detached)") {
          branch = name;
        }
      } else if (line.startsWith("# branch.ab ")) {
        const parts = line.slice("# branch.ab ".length).trim().split(/\s+/);
        const parsedAhead = Number(parts[0]?.replace(/^\+/, ""));
        const parsedBehind = Number(parts[1]?.replace(/^-/, ""));
        if (Number.isFinite(parsedAhead) && parsedAhead >= 0) {
          ahead = parsedAhead;
        }
        if (Number.isFinite(parsedBehind) && parsedBehind >= 0) {
          behind = parsedBehind;
        }
      } else if (line.startsWith("? ")) {
        dirtyCount++;
        untrackedCount++;
      } else if (
        (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) &&
        line.length >= 4
      ) {
        dirtyCount++;
        const x = line[2];
        const y = line[3];
        if (x && x !== ".") {
          stagedCount++;
        }
        if (y && y !== ".") {
          unstagedCount++;
        }
      }
    }

    const detached = branch === undefined && head !== undefined;
    const dirty = dirtyCount > 0;

    return {
      isRepo: true,
      ...(branch !== undefined ? { branch } : {}),
      detached,
      ...(head !== undefined ? { head } : {}),
      dirty,
      ...(dirtyCount > 0 ? { dirtyCount } : {}),
      ...(stagedCount > 0 ? { stagedCount } : {}),
      ...(unstagedCount > 0 ? { unstagedCount } : {}),
      ...(untrackedCount > 0 ? { untrackedCount } : {}),
      ...(ahead !== undefined && ahead > 0 ? { ahead } : {}),
      ...(behind !== undefined && behind > 0 ? { behind } : {}),
    };
  }

  async branches(cwd: string): Promise<GitBranchesResult> {
    if (!cwd || typeof cwd !== "string") {
      return { local: [] };
    }

    const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (!inside.ok || inside.stdout !== "true") {
      return { local: [] };
    }

    const [currentRes, refsRes] = await Promise.all([
      runGit(cwd, ["branch", "--show-current"]),
      runGit(cwd, [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)",
        "refs/heads",
      ]),
    ]);

    const current =
      currentRes.ok && currentRes.stdout.length > 0
        ? currentRes.stdout
        : undefined;
    const local =
      refsRes.ok && refsRes.stdout.length > 0
        ? refsRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
        : [];

    return {
      ...(current !== undefined ? { current } : {}),
      local,
    };
  }

  async worktreeList(cwd: string): Promise<GitWorktreeListResult> {
    if (!cwd || typeof cwd !== "string") {
      throw new AppError("GIT_NOT_REPO", -32004, "Working directory is not a git repository");
    }

    const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (!inside.ok || inside.stdout !== "true") {
      throw new AppError(
        "GIT_NOT_REPO",
        -32004,
        `"${cwd}" is not inside a git repository`,
        { cwd },
      );
    }

    const listRes = await runGit(cwd, ["worktree", "list", "--porcelain"]);
    if (!listRes.ok) {
      throw new AppError(
        "GIT_WORKTREE_FAILED",
        -32004,
        listRes.stderr || "Failed to list git worktrees",
        { cwd },
      );
    }

    const blocks = listRes.rawStdout
      .trim()
      .split(/\r?\n\r?\n/)
      .filter((b) => b.trim().length > 0);

    const worktrees: GitWorktreeEntry[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i]!.split(/\r?\n/);
      let wtPath = "";
      let head = "";
      let branch: string | undefined;
      let locked = false;
      let prunable = false;

      for (const line of lines) {
        if (line.startsWith("worktree ")) {
          wtPath = line.slice("worktree ".length).trim();
        } else if (line.startsWith("HEAD ")) {
          head = line.slice("HEAD ".length).trim().slice(0, 12);
        } else if (line.startsWith("branch ")) {
          const ref = line.slice("branch ".length).trim();
          branch = ref.startsWith("refs/heads/")
            ? ref.slice("refs/heads/".length)
            : ref;
        } else if (line === "locked" || line.startsWith("locked ")) {
          locked = true;
        } else if (line === "prunable" || line.startsWith("prunable ")) {
          prunable = true;
        }
      }

      if (wtPath) {
        worktrees.push({
          path: wtPath,
          ...(branch !== undefined ? { branch } : {}),
          head,
          isMain: i === 0,
          ...(locked ? { locked: true } : {}),
          ...(prunable ? { prunable: true } : {}),
        });
      }
    }

    return { worktrees };
  }

  async ensureWorktreeForBranch(
    cwd: string,
    requestedBranch: string,
    options?: { readonly untrusted?: boolean },
  ): Promise<GitWorktreeCreateResult> {
    const t = createCoreTranslator(this.getConfigStore()?.read()?.language);
    if (!cwd || typeof cwd !== "string") {
      throw new AppError("GIT_NOT_REPO", -32004, t("git.notRepo"));
    }
    const { isRepo, repoRoot: mainRepoRoot } = await this.resolveRepoRoot(cwd);
    if (!isRepo) {
      throw new AppError("GIT_NOT_REPO", -32004, t("git.pathNotInRepo", { cwd }), { cwd });
    }
    const branch = requestedBranch.trim();
    if (!branch) {
      throw new AppError("INVALID_WORKTREE_BRANCH", -32602, t("git.emptyBranch"));
    }
    const checkRef = await runGit(mainRepoRoot, [
      "check-ref-format",
      "--branch",
      branch,
    ]);
    if (!checkRef.ok) {
      throw new AppError(
        "INVALID_WORKTREE_BRANCH",
        -32602,
        t("git.invalidBranch", { branch }),
        { branch },
      );
    }

    const list = await this.worktreeList(mainRepoRoot);
    const mainMatch = list.worktrees.find(
      (wt) => wt.isMain && wt.branch?.trim() === branch,
    );
    if (mainMatch) {
      throw new AppError(
        "WORKTREE_BRANCH_IN_MAIN",
        -32004,
        t("git.branchInMain", { branch, path: mainMatch.path }),
        { branch, path: mainMatch.path },
      );
    }

    const existingLinked = list.worktrees.find((wt) => {
      if (wt.isMain || wt.prunable || wt.branch?.trim() !== branch) {
        return false;
      }
      try {
        const dotGit = path.join(wt.path, ".git");
        return fs.existsSync(dotGit) && fs.statSync(dotGit).isFile();
      } catch {
        return false;
      }
    });
    if (existingLinked) {
      if (options?.untrusted) markUntrustedWorktree(existingLinked.path);
      return {
        path: existingLinked.path,
        branch,
      };
    }

    return this.worktreeCreate(mainRepoRoot, branch, undefined, options);
  }

  /** `untrusted`: the files are written by a session seeded from untrusted content. */
  async worktreeCreate(
    cwd: string,
    requestedBranch?: string,
    baseDirOverride?: string,
    options?: { readonly untrusted?: boolean },
  ): Promise<GitWorktreeCreateResult> {
    const t = createCoreTranslator(this.getConfigStore()?.read()?.language);
    if (!cwd || typeof cwd !== "string") {
      throw new AppError("GIT_NOT_REPO", -32004, t("git.notRepo"));
    }

    const { isRepo, repoRoot: mainRepoRoot } = await this.resolveRepoRoot(cwd);
    if (!isRepo) {
      throw new AppError("GIT_NOT_REPO", -32004, t("git.pathNotInRepo", { cwd }), { cwd });
    }

    const branch =
      requestedBranch && requestedBranch.trim().length > 0
        ? requestedBranch.trim()
        : `mira/${Date.now().toString(36)}`;

    const hasBaseDirOverride = Boolean(
      baseDirOverride && baseDirOverride.trim().length > 0,
    );
    const [checkRef, branchExists, wtConfig] = await Promise.all([
      runGit(cwd, ["check-ref-format", "--branch", branch]),
      runGit(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]),
      hasBaseDirOverride
        ? Promise.resolve(null)
        : this.getWorktreeConfig(mainRepoRoot),
    ]);
    if (!checkRef.ok) {
      throw new AppError(
        "INVALID_WORKTREE_BRANCH",
        -32602,
        t("git.invalidBranch", { branch }),
        { branch },
      );
    }

    const projectSubdir = sanitizeWorktreeDirSlug(path.basename(mainRepoRoot));
    const slug = sanitizeWorktreeDirSlug(branch);
    const worktreeRoot = hasBaseDirOverride
      ? path.join(
          resolveConfiguredBaseDir(baseDirOverride!.trim(), mainRepoRoot),
          projectSubdir,
        )
      : wtConfig!.projectWorktreeDir;
    const targetPath = path.join(worktreeRoot, slug);

    if (fs.existsSync(targetPath)) {
      throw new AppError(
        "WORKTREE_EXISTS",
        -32004,
        t("git.worktreeExists", { path: targetPath }),
        { path: targetPath, branch },
      );
    }

    fs.mkdirSync(worktreeRoot, { recursive: true });

    const addArgs = branchExists.ok
      ? ["worktree", "add", targetPath, branch]
      : ["worktree", "add", "-b", branch, targetPath, "HEAD"];

    const addRes = await runGit(cwd, addArgs, options?.untrusted ? hardenedGitEnv() : undefined);
    if (!addRes.ok) {
      throw new AppError(
        "GIT_WORKTREE_FAILED",
        -32004,
        addRes.stderr || t("git.worktreeCreateFailed", { path: targetPath }),
        { cwd, path: targetPath, branch },
      );
    }
    if (options?.untrusted) markUntrustedWorktree(targetPath);

    return {
      path: targetPath,
      branch,
    };
  }

  /** Commit history reachable from `ref` (default `HEAD`), newest first. */
  async log(
    cwd: string,
    options: { readonly ref?: string; readonly limit: number; readonly skip: number },
  ): Promise<GitLogResult> {
    const ref = options.ref ?? "HEAD";
    if (ref.startsWith("-")) {
      throw gitQueryError(`Invalid ref "${ref}"`);
    }
    const res = await runGit(cwd, [
      ...COMMIT_LOG_ARGS,
      `--max-count=${options.limit + 1}`,
      `--skip=${options.skip}`,
      ref,
      "--",
    ]);
    if (!res.ok) {
      if (!(await runGit(cwd, ["rev-parse", "--git-dir"])).ok) {
        return { isRepo: false, commits: [], hasMore: false };
      }
      // A repository without any commit has no HEAD yet.
      if (ref === "HEAD" && !(await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])).ok) {
        return { isRepo: true, commits: [], hasMore: false };
      }
      throw gitQueryError(res.stderr || `git log failed for "${ref}"`);
    }
    const commits = parseCommitLog(res.rawStdout);
    const hasMore = commits.length > options.limit;
    if (hasMore) commits.pop();
    return { isRepo: true, commits, hasMore };
  }

  /** One commit compared with its first parent (or the empty tree for a root commit). */
  async show(
    cwd: string,
    options: { readonly hash: string; readonly path?: string },
  ): Promise<GitShowResult> {
    if (!/^[0-9a-f]{4,64}$/i.test(options.hash)) {
      throw gitQueryError(`Invalid commit hash "${options.hash}"`);
    }
    const found = await runGit(cwd, [...COMMIT_LOG_ARGS, "--max-count=1", options.hash, "--"]);
    const commit = found.ok ? parseCommitLog(found.rawStdout)[0] : undefined;
    if (!commit) {
      if (!(await runGit(cwd, ["rev-parse", "--git-dir"])).ok) {
        return { isRepo: false, files: [], patch: "" };
      }
      throw gitQueryError(found.stderr || `Commit "${options.hash}" not found`);
    }
    const parent = commit.parents[0];
    const trees = parent ? [parent, commit.hash] : [commit.hash];
    const diffArgs = [
      // Keep non-ASCII paths readable in patch headers.
      "-c",
      "core.quotePath=false",
      "diff-tree",
      "-r",
      "-M",
      "--root",
      "--no-commit-id",
    ];
    const list = await runGit(cwd, [...diffArgs, "-z", "--raw", "--numstat", ...trees]);
    if (!list.ok) {
      throw gitQueryError(list.stderr || "git diff-tree failed");
    }
    const files = parseCommitFiles(list.rawStdout);
    const file = options.path ? files.find((f) => f.path === options.path) : undefined;
    let patch = "";
    if (file) {
      // Both sides of a rename are needed, otherwise it shows up as an added file.
      const paths = file.oldPath !== undefined ? [file.oldPath, file.path] : [file.path];
      const res = await runGit(cwd, [
        ...diffArgs,
        "-p",
        "--unified=3",
        ...trees,
        "--",
        ...paths.map((p) => `:(top,literal)${p}`),
      ]);
      patch = res.ok ? res.rawStdout : "";
    }
    return { isRepo: true, commit, files, patch };
  }

  private readonly inflightDiff = new Map<string, Promise<GitDiffResult>>();

  async diff(
    cwd: string,
    options?: { readonly path?: string; readonly staged?: boolean },
  ): Promise<GitDiffResult> {
    if (!cwd || typeof cwd !== "string") {
      return { isRepo: false, files: [], patch: "" };
    }
    const targetPath =
      typeof options?.path === "string" && options.path.trim().length > 0
        ? options.path.trim()
        : undefined;
    const staged = options?.staged === true;
    const key = `${cwd}\0${staged ? "1" : "0"}\0${targetPath ?? ""}`;
    const existing = this.inflightDiff.get(key);
    if (existing) {
      return existing;
    }
    const task = this.diffUncached(cwd, targetPath, staged).finally(() => {
      this.inflightDiff.delete(key);
    });
    this.inflightDiff.set(key, task);
    return task;
  }

  private async diffUncached(
    cwd: string,
    targetPath: string | undefined,
    staged: boolean,
  ): Promise<GitDiffResult> {
    const pathSpec = targetPath ? ["--", targetPath] : [];
    // Single `status --porcelain=v2 --branch -z --untracked-files=all` replaces
    // `rev-parse --is-inside-work-tree`, `rev-parse --verify HEAD`,
    // `ls-files --others --exclude-standard`, and `status --porcelain` (4 -> 1 spawn).
    const porcelainV2 = await runGit(cwd, [
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--untracked-files=all",
      ...pathSpec,
    ]);
    if (!porcelainV2.ok) {
      return { isRepo: false, files: [], patch: "" };
    }

    let hasHead = false;
    let hasStagedTracked = false;
    let hasUnstagedTracked = false;
    const untrackedPaths: string[] = [];
    const stageStateByPath = new Map<
      string,
      { readonly staged: boolean; readonly unstaged: boolean }
    >();

    const records = porcelainV2.rawStdout.split("\0");
    for (let i = 0; i < records.length; i++) {
      const entry = records[i]!;
      if (entry.length === 0) continue;
      if (entry.startsWith("# branch.oid ")) {
        const oid = entry.slice("# branch.oid ".length).trim();
        if (oid && oid !== "(initial)") {
          hasHead = true;
        }
        continue;
      }
      if (entry.startsWith("# ")) continue;
      if (entry.startsWith("? ")) {
        const rel = entry.slice(2);
        if (rel) {
          stageStateByPath.set(rel, { staged: false, unstaged: true });
          if (!staged) {
            untrackedPaths.push(rel);
          }
        }
        continue;
      }
      if (entry.startsWith("1 ")) {
        const x = entry[2] ?? ".";
        const y = entry[3] ?? ".";
        let spaces = 0;
        let pos = 0;
        while (pos < entry.length && spaces < 8) {
          if (entry.charCodeAt(pos) === 32) spaces++;
          pos++;
        }
        const rel = entry.slice(pos);
        if (rel) {
          const isStaged = x !== "." && x !== " ";
          const isUnstaged = y !== "." && y !== " ";
          if (isStaged) hasStagedTracked = true;
          if (isUnstaged) hasUnstagedTracked = true;
          stageStateByPath.set(rel, { staged: isStaged, unstaged: isUnstaged });
        }
        continue;
      }
      if (entry.startsWith("2 ")) {
        const x = entry[2] ?? ".";
        const y = entry[3] ?? ".";
        let spaces = 0;
        let pos = 0;
        while (pos < entry.length && spaces < 9) {
          if (entry.charCodeAt(pos) === 32) spaces++;
          pos++;
        }
        const rel = entry.slice(pos);
        if (rel) {
          const isStaged = x !== "." && x !== " ";
          const isUnstaged = y !== "." && y !== " ";
          if (isStaged) hasStagedTracked = true;
          if (isUnstaged) hasUnstagedTracked = true;
          stageStateByPath.set(rel, { staged: isStaged, unstaged: isUnstaged });
        }
        // Skip NUL-terminated origPath record that immediately follows a type-2 entry
        i += 1;
        continue;
      }
      if (entry.startsWith("u ")) {
        let spaces = 0;
        let pos = 0;
        while (pos < entry.length && spaces < 10) {
          if (entry.charCodeAt(pos) === 32) spaces++;
          pos++;
        }
        const rel = entry.slice(pos);
        if (rel) {
          hasStagedTracked = true;
          hasUnstagedTracked = true;
          stageStateByPath.set(rel, { staged: true, unstaged: true });
        }
      }
    }

    const needsTrackedDiff = staged
      ? hasStagedTracked
      : hasStagedTracked || hasUnstagedTracked;
    // Fast path: clean working tree (or no staged changes when staged=true) needs 0 `git diff` spawns!
    if (!needsTrackedDiff && (staged || untrackedPaths.length === 0)) {
      return { isRepo: true, files: [], patch: "" };
    }

    const baseArgs = staged
      ? ["--cached"]
      : hasHead
        ? ["HEAD"]
        : [];
    const emptyGitRes: GitExecResult = {
      ok: true,
      stdout: "",
      rawStdout: "",
      stderr: "",
    };

    const [numstatRes, nameStatusRes, patchRes] = needsTrackedDiff
      ? await Promise.all([
          runGit(cwd, ["diff", "--numstat", ...baseArgs, ...pathSpec]),
          runGit(cwd, ["diff", "--name-status", ...baseArgs, ...pathSpec]),
          runGit(cwd, ["diff", "--no-color", "--unified=3", ...baseArgs, ...pathSpec]),
        ])
      : [emptyGitRes, emptyGitRes, emptyGitRes];

    const statusByPath = new Map<string, GitDiffFileEntry["status"]>();
    if (nameStatusRes.ok && nameStatusRes.stdout) {
      for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const code = parts[0]?.[0] ?? "M";
        const filePath =
          code === "R" ? (parts[2] ?? parts[1] ?? "") : (parts[1] ?? "");
        if (!filePath) continue;
        statusByPath.set(
          filePath,
          code === "A"
            ? "added"
            : code === "D"
              ? "deleted"
              : code === "R"
                ? "renamed"
                : "modified",
        );
      }
    }

    const files: GitDiffFileEntry[] = [];
    const seen = new Set<string>();
    if (numstatRes.ok && numstatRes.stdout) {
      for (const line of numstatRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const addRaw = parts[0]!;
        const delRaw = parts[1]!;
        const filePath = parts.slice(2).join("\t");
        const additions = addRaw === "-" ? 0 : Number.parseInt(addRaw, 10) || 0;
        const deletions = delRaw === "-" ? 0 : Number.parseInt(delRaw, 10) || 0;
        seen.add(filePath);
        const st = stageStateByPath.get(filePath);
        files.push({
          path: filePath,
          status: statusByPath.get(filePath) ?? "modified",
          additions,
          deletions,
          staged: staged ? true : (st?.staged ?? false),
          unstaged: staged ? false : (st?.unstaged ?? true),
        });
      }
    }

    let extraUntrackedPatch = "";
    const pendingUntracked = !staged
      ? untrackedPaths.filter((s) => s.length > 0 && !seen.has(s))
      : [];
    if (pendingUntracked.length > 0) {
      const untrackedResults = await Promise.all(
        pendingUntracked.map(async (relPath) => {
          const fullPath = path.resolve(cwd, relPath);
          let lineCount = 0;
          let previewBody = "";
          try {
            const stat = await fs.promises.stat(fullPath);
            if (stat.isFile() && stat.size <= 256 * 1024) {
              const content = await fs.promises.readFile(fullPath, "utf8");
              if (!content.includes("\0")) {
                const rawLines = content.split(/\r?\n/);
                if (rawLines[rawLines.length - 1] === "") {
                  rawLines.pop();
                }
                lineCount = rawLines.length;
                if (targetPath || pendingUntracked.length <= 10) {
                  const body = rawLines.map((l) => `+${l}`).join("\n");
                  previewBody =
                    `diff --git a/${relPath} b/${relPath}\n` +
                    `new file mode 100644\n` +
                    `--- /dev/null\n` +
                    `+++ b/${relPath}\n` +
                    `@@ -0,0 +1,${rawLines.length} @@\n` +
                    (body ? `${body}\n` : "");
                }
              }
            }
          } catch {
            // Ignore unreadable untracked file
          }
          return { relPath, lineCount, previewBody };
        }),
      );

      for (const { relPath, lineCount, previewBody } of untrackedResults) {
        files.push({
          path: relPath,
          status: "untracked",
          additions: lineCount,
          deletions: 0,
          staged: false,
          unstaged: true,
        });
        if (previewBody) {
          extraUntrackedPatch += previewBody;
        }
      }
    }

    const patch = (patchRes.ok ? patchRes.rawStdout : "") + extraUntrackedPatch;
    return {
      isRepo: true,
      files,
      patch,
    };
  }

  /**
   * Returns the set of repository-relative paths tracked in the Git index at `cwd`,
   * or `null` when `cwd` is not a live Git working tree.
   */
  async listTrackedFiles(cwd: string): Promise<ReadonlySet<string> | null> {
    if (!cwd || typeof cwd !== "string" || !fs.existsSync(cwd)) {
      return null;
    }
    const res = await runGit(cwd, ["ls-files", "-z"]);
    if (!res.ok) {
      return null;
    }
    const set = new Set<string>();
    for (const raw of res.rawStdout.split("\0")) {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        set.add(trimmed);
      }
    }
    return set;
  }

  private async walkWorkspaceFiles(
    cwd: string,
    maxFiles: number,
  ): Promise<readonly string[]> {
    const skipDirs = new Set([
      ".git",
      "node_modules",
      "target",
      "dist",
      "build",
      ".next",
      ".turbo",
      ".cache",
      ".idea",
      ".gradle",
      "out",
    ]);
    const out: string[] = [];
    const queue: string[] = [""];
    let head = 0;
    let dirsVisited = 0;
    while (head < queue.length && out.length < maxFiles) {
      const relDir = queue[head++]!;
      const absDir = relDir ? path.join(cwd, relDir) : cwd;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name === ".DS_Store") continue;
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) {
            queue.push(relPath);
          }
        } else if (entry.isFile()) {
          out.push(relPath);
          if (out.length >= maxFiles) break;
        }
      }
      dirsVisited++;
      if (dirsVisited % 32 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return out;
  }

  private rememberIndex(
    cache: Map<string, WorkspaceFileIndex>,
    cwd: string,
    index: WorkspaceFileIndex,
  ): void {
    cache.set(cwd, index);
    if (cache.size > FILE_INDEX_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
  }

  private async getWorkspaceFileIndex(cwd: string): Promise<WorkspaceFileIndex> {
    const cached = this.fileIndexCache.get(cwd);
    if (cached && Date.now() - cached.builtAt < FILE_INDEX_TTL_MS) {
      return cached;
    }
    const inflight = this.fileIndexInflight.get(cwd);
    if (inflight) {
      return inflight;
    }
    const task = (async () => {
      const lsRes = await runGit(cwd, [
        "ls-files",
        "-co",
        "--exclude-standard",
        "-z",
      ]);
      const files = lsRes.ok
        ? lsRes.rawStdout
            .split("\0")
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : await this.walkWorkspaceFiles(cwd, 60_000);
      const index = buildWorkspaceFileIndex(files, lsRes.ok);
      this.rememberIndex(this.fileIndexCache, cwd, index);
      return index;
    })().finally(() => {
      this.fileIndexInflight.delete(cwd);
    });
    this.fileIndexInflight.set(cwd, task);
    return task;
  }

  private async getWorkspaceWalkIndex(cwd: string): Promise<WorkspaceFileIndex> {
    const cached = this.walkIndexCache.get(cwd);
    if (cached && Date.now() - cached.builtAt < FILE_INDEX_TTL_MS) {
      return cached;
    }
    const inflight = this.walkIndexInflight.get(cwd);
    if (inflight) {
      return inflight;
    }
    const task = (async () => {
      const files = await this.walkWorkspaceFiles(cwd, 60_000);
      const index = buildWorkspaceFileIndex(files, false);
      this.rememberIndex(this.walkIndexCache, cwd, index);
      return index;
    })().finally(() => {
      this.walkIndexInflight.delete(cwd);
    });
    this.walkIndexInflight.set(cwd, task);
    return task;
  }

  async listWorkspaceFiles(
    rawCwd: string,
    maxFiles = 800,
    query?: string,
  ): Promise<{ readonly files: readonly string[] }> {
    const cwd = path.resolve(expandHomePath(rawCwd));
    const clampedMax = Math.max(1, Math.min(2000, Math.floor(maxFiles)));
    if (!fs.existsSync(cwd)) {
      return { files: [] };
    }

    const normQuery = (query ?? "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/^\/+/, "");

    const index = await this.getWorkspaceFileIndex(cwd);
    if (!normQuery) {
      return { files: index.files.slice(0, clampedMax) };
    }

    const matched = queryWorkspaceFileIndex(index, normQuery, clampedMax);
    if (matched.length > 0 || !index.fromGit) {
      return { files: matched };
    }

    // Fall back to cached filesystem walk when a targeted query found no match in
    // the root git index (e.g. nested git repos, submodules, or non-indexed sources).
    const walkIndex = await this.getWorkspaceWalkIndex(cwd);
    return {
      files: queryWorkspaceFileIndex(walkIndex, normQuery, clampedMax),
    };
  }

  /**
   * Safely reads a UTF-8 text file strictly confined inside `rawCwd` (up to 512 KB)
   * for diff syntax highlighting and context expansion. When `options.resolve` is
   * enabled and the direct path does not exist, resolves via the cached O(1)
   * workspace file index in a single RPC roundtrip.
   */
  async readWorkspaceFile(
    rawCwd: string,
    relFilePath: string,
    options?: { readonly resolve?: boolean },
  ): Promise<WorkspaceReadFileResult> {
    if (!rawCwd || !relFilePath) {
      return { exists: false, totalLines: 0, content: "" };
    }
    const cwd = resolveConfiguredBaseDir(rawCwd, os.homedir());
    let realRoot: string;
    try {
      realRoot = await fs.promises.realpath(cwd);
    } catch {
      return { exists: false, totalLines: 0, content: "" };
    }
    const pathExists = (p: string): Promise<boolean> =>
      fs.promises.access(p).then(
        () => true,
        () => false,
      );
    const validateWithinRoot = (targetRel: string): string => {
      const cand = path.resolve(realRoot, targetRel);
      const rel = path.relative(realRoot, cand);
      if (
        !rel ||
        rel.startsWith("..") ||
        path.isAbsolute(rel) ||
        rel.split(path.sep).includes(".git")
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          "File path must stay within the workspace directory",
          { path: targetRel },
        );
      }
      return cand;
    };

    let effectiveRel = relFilePath;
    let candidate = validateWithinRoot(effectiveRel);

    if (!(await pathExists(candidate)) && options?.resolve) {
      const { files } = await this.listWorkspaceFiles(cwd, 5, relFilePath);
      const matched = files[0];
      if (matched) {
        effectiveRel = matched;
        candidate = validateWithinRoot(effectiveRel);
      }
    }

    let realTarget: string;
    try {
      realTarget = await fs.promises.realpath(candidate);
    } catch {
      return { exists: false, totalLines: 0, content: "" };
    }
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Resolved symlink escapes the workspace directory",
        { path: effectiveRel },
      );
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(realTarget);
    } catch {
      return { exists: false, totalLines: 0, content: "" };
    }
    if (!stat.isFile()) {
      return { exists: false, totalLines: 0, content: "" };
    }

    const maxBytes = 512 * 1024;
    const truncated = stat.size > maxBytes;
    let buf: Buffer;
    if (truncated) {
      const fh = await fs.promises.open(realTarget, "r");
      try {
        buf = Buffer.alloc(maxBytes);
        const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
        buf = buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    } else {
      buf = await fs.promises.readFile(realTarget);
    }

    const normalizedResolvedPath = realRel.split(path.sep).join("/");
    if (buf.includes(0)) {
      return {
        exists: true,
        resolvedPath: normalizedResolvedPath,
        binary: true,
        totalLines: 0,
        content: "",
      };
    }

    const content = buf.toString("utf8");
    const rawLines = content.split(/\r?\n/);
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }
    return {
      exists: true,
      resolvedPath: normalizedResolvedPath,
      ...(truncated ? { truncated: true } : {}),
      totalLines: rawLines.length,
      content,
    };
  }

  /**
   * Captures a complete, non-intrusive working-tree snapshot (tracked edits,
   * deletions, and non-ignored untracked files) using an isolated temporary
   * `GIT_INDEX_FILE`. Never touches `.git/index`, `HEAD`, or branch history.
   */
  async createSnapshot(
    cwd: string,
    pin?: { readonly sessionId: string; readonly turnIndex: number },
  ): Promise<GitSnapshotResult> {
    if (!cwd || typeof cwd !== "string") {
      return { isRepo: false };
    }
    // Single parallel round-trip gets toplevel + index path + HEAD/branch/dirty paths
    const [revRes, statusRes] = await Promise.all([
      runGit(cwd, ["rev-parse", "--show-toplevel", "--git-path", "index"]),
      runGit(cwd, ["status", "--porcelain=v2", "--branch", "-z"]),
    ]);
    if (!revRes.ok || !revRes.stdout) {
      return { isRepo: false };
    }
    const revLines = revRes.rawStdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const workTreeRoot = revLines[0];
    const indexRelPath = revLines[1];
    if (!workTreeRoot) {
      return { isRepo: false };
    }

    let headSha: string | undefined;
    let branch: string | undefined;
    let isDirty = false;
    let hasComplexEntries = false;
    const dirtyPaths = new Set<string>();
    if (statusRes.ok) {
      const records = statusRes.rawStdout.split("\0");
      for (let i = 0; i < records.length; i++) {
        const entry = records[i]!;
        if (entry.length === 0) continue;
        if (entry.startsWith("# branch.oid ")) {
          const oid = entry.slice("# branch.oid ".length).trim();
          if (oid && oid !== "(initial)") {
            headSha = oid;
          }
        } else if (entry.startsWith("# branch.head ")) {
          const name = entry.slice("# branch.head ".length).trim();
          if (name && name !== "(detached)") {
            branch = name;
          }
        } else if (!entry.startsWith("# ")) {
          isDirty = true;
          if (entry.startsWith("? ")) {
            const rel = entry.slice(2);
            if (rel) dirtyPaths.add(rel);
          } else if (entry.startsWith("1 ")) {
            // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
            let spaces = 0;
            let pos = 0;
            while (pos < entry.length && spaces < 8) {
              if (entry.charCodeAt(pos) === 32) spaces++;
              pos++;
            }
            const rel = entry.slice(pos);
            if (rel) dirtyPaths.add(rel);
          } else if (entry.startsWith("2 ")) {
            // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>`
            let spaces = 0;
            let pos = 0;
            while (pos < entry.length && spaces < 9) {
              if (entry.charCodeAt(pos) === 32) spaces++;
              pos++;
            }
            const rel = entry.slice(pos);
            if (rel) dirtyPaths.add(rel);
            const origPath = records[i + 1];
            if (origPath) {
              dirtyPaths.add(origPath);
              i += 1;
            }
          } else {
            hasComplexEntries = true;
          }
        }
      }
    } else {
      isDirty = true;
      hasComplexEntries = true;
    }

    // Fast path: clean working tree with an existing HEAD commit needs zero temp index / write-tree / commit-tree spawns.
    if (!isDirty && headSha) {
      if (pin) {
        const sessionSlug = sanitizeWorktreeDirSlug(pin.sessionId);
        await runGit(workTreeRoot, [
          "update-ref",
          `refs/mira/checkpoints/${sessionSlug}/${Math.max(0, Math.floor(pin.turnIndex))}`,
          headSha,
        ]);
      }
      return {
        isRepo: true,
        workTreeRoot,
        snapshotSha: headSha,
        headSha,
        ...(branch ? { branch } : {}),
      };
    }

    const tmpIndex = path.join(os.tmpdir(), `mira-ckpt-${randomUUID()}.idx`);
    try {
      let copiedBaseIndex = false;
      if (indexRelPath) {
        const realIndex = path.resolve(cwd, indexRelPath);
        if (fs.existsSync(realIndex)) {
          await fs.promises.copyFile(realIndex, tmpIndex);
          copiedBaseIndex = true;
        }
      }
      const addArgs =
        copiedBaseIndex &&
        !hasComplexEntries &&
        dirtyPaths.size > 0 &&
        dirtyPaths.size <= 128
          ? ["add", "-A", "--", ...dirtyPaths]
          : ["add", "-A"];
      const addRes = await runGit(workTreeRoot, addArgs, {
        GIT_INDEX_FILE: tmpIndex,
      });
      if (!addRes.ok) {
        return { isRepo: false };
      }
      const treeRes = await runGit(workTreeRoot, ["write-tree"], {
        GIT_INDEX_FILE: tmpIndex,
      });
      if (!treeRes.ok || !treeRes.stdout) {
        return { isRepo: false };
      }

      const commitRes = await runGit(
        workTreeRoot,
        ["commit-tree", treeRes.stdout, "-m", "mira-checkpoint"],
        {
          GIT_AUTHOR_NAME: "Mira",
          GIT_AUTHOR_EMAIL: "checkpoint@mira.local",
          GIT_COMMITTER_NAME: "Mira",
          GIT_COMMITTER_EMAIL: "checkpoint@mira.local",
        },
      );
      const snapshotSha =
        commitRes.ok && commitRes.stdout ? commitRes.stdout : treeRes.stdout;

      if (pin && commitRes.ok && commitRes.stdout) {
        const sessionSlug = sanitizeWorktreeDirSlug(pin.sessionId);
        await runGit(workTreeRoot, [
          "update-ref",
          `refs/mira/checkpoints/${sessionSlug}/${Math.max(0, Math.floor(pin.turnIndex))}`,
          snapshotSha,
        ]);
      }

      return {
        isRepo: true,
        workTreeRoot,
        snapshotSha,
        ...(headSha ? { headSha } : {}),
        ...(branch ? { branch } : {}),
      };
    } finally {
      try {
        fs.rmSync(tmpIndex, { force: true });
        fs.rmSync(`${tmpIndex}.lock`, { force: true });
      } catch {
        // Ignore temp index cleanup failure.
      }
    }
  }

  /**
   * Restores the working tree at `cwd` back to `opts.snapshotSha` while keeping
   * `.gitignore`d files untouched and preserving the user's real `.git/index`.
   */
  async restoreSnapshot(
    cwd: string,
    opts: GitRestoreSnapshotOptions,
  ): Promise<void> {
    if (!cwd || typeof cwd !== "string") {
      throw new AppError(
        "GIT_NOT_REPO",
        -32004,
        "Working directory is not a git repository",
      );
    }
    const topRes = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (!topRes.ok || !topRes.stdout) {
      throw new AppError(
        "GIT_NOT_REPO",
        -32004,
        `"${cwd}" is not inside a git repository`,
        { cwd },
      );
    }
    const workTreeRoot = path.resolve(topRes.stdout);
    const verifySnap = await runGit(workTreeRoot, [
      "cat-file",
      "-e",
      `${opts.snapshotSha}^{tree}`,
    ]);
    if (!verifySnap.ok) {
      throw new AppError(
        "GIT_SNAPSHOT_FAILED",
        -32004,
        "Checkpoint snapshot is no longer available in git object store",
        { snapshotSha: opts.snapshotSha },
      );
    }

    if (opts.headSha) {
      const [curHeadRes, curBranchRes] = await Promise.all([
        runGit(workTreeRoot, ["rev-parse", "--verify", "HEAD"]),
        runGit(workTreeRoot, ["branch", "--show-current"]),
      ]);
      if (
        curHeadRes.ok &&
        curHeadRes.stdout &&
        curHeadRes.stdout !== opts.headSha &&
        (!opts.branch || curBranchRes.stdout === opts.branch)
      ) {
        const isAnc = await runGit(workTreeRoot, [
          "merge-base",
          "--is-ancestor",
          opts.headSha,
          curHeadRes.stdout,
        ]);
        if (isAnc.ok) {
          await runGit(workTreeRoot, ["reset", "--mixed", opts.headSha]);
        }
      }
    }

    const splitNull = (raw: string): string[] =>
      raw.split("\0").filter((entry) => entry.length > 0);

    const [snapFilesRes, trackedRes, untrackedRes, headFilesRes] =
      await Promise.all([
        runGit(workTreeRoot, [
          "ls-tree",
          "-r",
          "--name-only",
          "-z",
          opts.snapshotSha,
        ]),
        runGit(workTreeRoot, ["ls-files", "-z"]),
        runGit(workTreeRoot, [
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
        ]),
        runGit(workTreeRoot, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]),
      ]);

    const snapSet = new Set(
      snapFilesRes.ok ? splitNull(snapFilesRes.rawStdout) : [],
    );
    const headSet = new Set(
      headFilesRes.ok ? splitNull(headFilesRes.rawStdout) : [],
    );
    const trackedList = trackedRes.ok ? splitNull(trackedRes.rawStdout) : [];
    const trackedSet = new Set(trackedList);
    const untrackedList = untrackedRes.ok
      ? splitNull(untrackedRes.rawStdout)
      : [];

    const tmpIndex = path.join(os.tmpdir(), `mira-restore-${randomUUID()}.idx`);
    try {
      const readTreeRes = await runGit(
        workTreeRoot,
        ["read-tree", opts.snapshotSha],
        { GIT_INDEX_FILE: tmpIndex },
      );
      if (!readTreeRes.ok) {
        throw new AppError(
          "GIT_SNAPSHOT_FAILED",
          -32004,
          readTreeRes.stderr || "Failed to read checkpoint tree",
          { snapshotSha: opts.snapshotSha },
        );
      }
      if (snapSet.size > 0) {
        const checkoutRes = await runGit(
          workTreeRoot,
          ["checkout-index", "-a", "-f"],
          { GIT_INDEX_FILE: tmpIndex },
        );
        if (!checkoutRes.ok) {
          throw new AppError(
            "GIT_SNAPSHOT_FAILED",
            -32004,
            checkoutRes.stderr || "Failed to restore files from checkpoint",
            { snapshotSha: opts.snapshotSha },
          );
        }
      }
    } finally {
      try {
        fs.rmSync(tmpIndex, { force: true });
        fs.rmSync(`${tmpIndex}.lock`, { force: true });
      } catch {
        // Ignore temp index cleanup failure.
      }
    }

    const candidatesToRemove = new Set<string>();
    for (const rel of trackedList) {
      if (!snapSet.has(rel)) {
        candidatesToRemove.add(rel);
      }
    }
    for (const rel of untrackedList) {
      if (!snapSet.has(rel)) {
        candidatesToRemove.add(rel);
      }
    }

    const removeFromIndex: string[] = [];
    for (const relPath of candidatesToRemove) {
      const fullPath = path.resolve(workTreeRoot, relPath);
      const relCheck = path.relative(workTreeRoot, fullPath);
      if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        continue;
      }
      fs.rmSync(fullPath, { force: true });

      let dir = path.dirname(fullPath);
      while (dir !== workTreeRoot && dir.startsWith(`${workTreeRoot}${path.sep}`)) {
        try {
          if (fs.readdirSync(dir).length === 0) {
            fs.rmdirSync(dir);
            dir = path.dirname(dir);
          } else {
            break;
          }
        } catch {
          break;
        }
      }

      if (!headSet.has(relPath) && trackedSet.has(relPath)) {
        removeFromIndex.push(relPath);
      }
    }

    if (removeFromIndex.length > 0) {
      await runGit(workTreeRoot, [
        "rm",
        "--cached",
        "-f",
        "--ignore-unmatch",
        "--",
        ...removeFromIndex,
      ]);
    }
  }

  async cleanupSessionSnapshots(cwd: string, sessionId: string): Promise<void> {
    if (!cwd || !sessionId) {
      return;
    }
    const sessionSlug = sanitizeWorktreeDirSlug(sessionId);
    const refsRes = await runGit(cwd, [
      "for-each-ref",
      "--format=%(refname)",
      `refs/mira/checkpoints/${sessionSlug}`,
    ]);
    if (!refsRes.ok || !refsRes.stdout) {
      return;
    }
    const refs = refsRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("refs/mira/checkpoints/"));
    await Promise.all(
      refs.map((ref) => runGit(cwd, ["update-ref", "-d", ref])),
    );
  }

  private async requireWorkTreeRoot(cwd: string): Promise<string> {
    if (!cwd || typeof cwd !== "string") {
      throw new AppError(
        "GIT_NOT_REPO",
        -32004,
        "Working directory is not a git repository",
      );
    }
    const topRes = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (!topRes.ok || !topRes.stdout) {
      throw new AppError(
        "GIT_NOT_REPO",
        -32004,
        `"${cwd}" is not inside a git repository`,
        { cwd },
      );
    }
    return path.resolve(topRes.stdout);
  }

  private sanitizeRepoRelativePaths(
    workTreeRoot: string,
    rawPaths: readonly string[],
  ): string[] {
    const cleaned: string[] = [];
    for (const raw of rawPaths) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const full = path.resolve(workTreeRoot, trimmed);
      const rel = path.relative(workTreeRoot, full);
      if (
        !rel ||
        rel === ".git" ||
        rel.startsWith(`.git${path.sep}`) ||
        rel.startsWith("..") ||
        path.isAbsolute(rel)
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid repository-relative path: "${raw}"`,
          { path: raw },
        );
      }
      cleaned.push(rel.split(path.sep).join("/"));
    }
    return cleaned;
  }

  async stage(
    cwd: string,
    paths?: readonly string[],
  ): Promise<GitMutationResult> {
    const workTreeRoot = await this.requireWorkTreeRoot(cwd);
    const relPaths =
      paths && paths.length > 0
        ? this.sanitizeRepoRelativePaths(workTreeRoot, paths)
        : [];
    const args =
      relPaths.length > 0 ? ["add", "-A", "--", ...relPaths] : ["add", "-A"];
    const res = await runGit(workTreeRoot, args);
    if (!res.ok) {
      throw new AppError(
        "GIT_OPERATION_FAILED",
        -32004,
        res.stderr || "Failed to stage changes",
        { cwd },
      );
    }
    return { ok: true, status: await this.status(workTreeRoot) };
  }

  async unstage(
    cwd: string,
    paths?: readonly string[],
  ): Promise<GitMutationResult> {
    const workTreeRoot = await this.requireWorkTreeRoot(cwd);
    const relPaths =
      paths && paths.length > 0
        ? this.sanitizeRepoRelativePaths(workTreeRoot, paths)
        : [];
    const hasHead = await runGit(workTreeRoot, [
      "rev-parse",
      "--verify",
      "HEAD",
    ]);
    const args = hasHead.ok
      ? relPaths.length > 0
        ? ["reset", "HEAD", "--", ...relPaths]
        : ["reset", "HEAD"]
      : relPaths.length > 0
        ? ["rm", "--cached", "-r", "--ignore-unmatch", "--", ...relPaths]
        : ["rm", "--cached", "-r", "--ignore-unmatch", "."];
    const res = await runGit(workTreeRoot, args);
    if (!res.ok) {
      throw new AppError(
        "GIT_OPERATION_FAILED",
        -32004,
        res.stderr || "Failed to unstage changes",
        { cwd },
      );
    }
    return { ok: true, status: await this.status(workTreeRoot) };
  }

  async discard(
    cwd: string,
    options: { readonly paths?: readonly string[]; readonly all?: boolean },
  ): Promise<GitMutationResult> {
    const workTreeRoot = await this.requireWorkTreeRoot(cwd);
    const relPaths =
      options.paths && options.paths.length > 0
        ? this.sanitizeRepoRelativePaths(workTreeRoot, options.paths)
        : [];
    if (relPaths.length === 0 && options.all !== true) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        'Specify file "paths" or set "all": true to discard changes',
      );
    }

    const hasHead = await runGit(workTreeRoot, [
      "rev-parse",
      "--verify",
      "HEAD",
    ]);

    if (relPaths.length === 0 && options.all === true) {
      if (hasHead.ok) {
        const resetRes = await runGit(workTreeRoot, ["reset", "--hard", "HEAD"]);
        if (!resetRes.ok) {
          throw new AppError(
            "GIT_OPERATION_FAILED",
            -32004,
            resetRes.stderr || "Failed to reset working tree",
            { cwd },
          );
        }
      } else {
        await runGit(workTreeRoot, [
          "rm",
          "--cached",
          "-r",
          "-f",
          "--ignore-unmatch",
          ".",
        ]);
      }
      const cleanRes = await runGit(workTreeRoot, ["clean", "-fd"]);
      if (!cleanRes.ok) {
        throw new AppError(
          "GIT_OPERATION_FAILED",
          -32004,
          cleanRes.stderr || "Failed to clean untracked files",
          { cwd },
        );
      }
      return { ok: true, status: await this.status(workTreeRoot) };
    }

    for (const relPath of relPaths) {
      const inHead =
        hasHead.ok &&
        (
          await runGit(workTreeRoot, [
            "cat-file",
            "-e",
            `HEAD:${relPath}`,
          ])
        ).ok;
      const inIndex = (
        await runGit(workTreeRoot, [
          "ls-files",
          "--error-unmatch",
          "--",
          relPath,
        ])
      ).ok;

      if (inHead) {
        const co = await runGit(workTreeRoot, [
          "checkout",
          "HEAD",
          "--",
          relPath,
        ]);
        if (!co.ok) {
          throw new AppError(
            "GIT_OPERATION_FAILED",
            -32004,
            co.stderr || `Failed to discard changes in "${relPath}"`,
            { cwd, path: relPath },
          );
        }
      } else {
        if (inIndex) {
          await runGit(workTreeRoot, [
            "rm",
            "-f",
            "--ignore-unmatch",
            "--",
            relPath,
          ]);
        }
        const fullPath = path.resolve(workTreeRoot, relPath);
        if (
          fullPath.startsWith(`${workTreeRoot}${path.sep}`) &&
          fs.existsSync(fullPath)
        ) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      }
    }

    return { ok: true, status: await this.status(workTreeRoot) };
  }

  async commit(
    cwd: string,
    options: { readonly message: string; readonly stageAll?: boolean },
  ): Promise<GitCommitResult> {
    const workTreeRoot = await this.requireWorkTreeRoot(cwd);
    const message = options.message?.trim() ?? "";
    if (!message) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Commit message must not be empty",
      );
    }

    if (options.stageAll) {
      await this.stage(workTreeRoot);
    }

    const preStatus = await this.status(workTreeRoot);
    if ((preStatus.stagedCount ?? 0) === 0) {
      throw new AppError(
        "GIT_NOTHING_STAGED",
        -32004,
        "No staged changes to commit",
        { cwd },
      );
    }

    const commitRes = await runGit(workTreeRoot, ["commit", "-m", message]);
    if (!commitRes.ok) {
      throw new AppError(
        "GIT_OPERATION_FAILED",
        -32004,
        commitRes.stderr || commitRes.stdout || "Git commit failed",
        { cwd },
      );
    }

    const shaRes = await runGit(workTreeRoot, ["rev-parse", "--short", "HEAD"]);
    return {
      ok: true,
      commit: shaRes.stdout || "HEAD",
      message,
      status: await this.status(workTreeRoot),
    };
  }

  async checkout(
    cwd: string,
    options: { readonly branch: string; readonly create?: boolean },
  ): Promise<GitCheckoutResult> {
    const workTreeRoot = await this.requireWorkTreeRoot(cwd);
    const branch = options.branch?.trim() ?? "";
    if (!branch) {
      throw new AppError(
        "INVALID_WORKTREE_BRANCH",
        -32602,
        "Branch name must not be empty",
      );
    }
    const checkRef = await runGit(workTreeRoot, [
      "check-ref-format",
      "--branch",
      branch,
    ]);
    if (!checkRef.ok) {
      throw new AppError(
        "INVALID_WORKTREE_BRANCH",
        -32602,
        `Invalid git branch name "${branch}"`,
        { branch },
      );
    }
    const args = options.create
      ? ["checkout", "-b", branch]
      : ["checkout", branch];
    const res = await runGit(workTreeRoot, args);
    if (!res.ok) {
      throw new AppError(
        "GIT_OPERATION_FAILED",
        -32004,
        res.stderr || `Failed to switch to branch "${branch}"`,
        { cwd, branch },
      );
    }
    return {
      ok: true,
      branch,
      status: await this.status(workTreeRoot),
    };
  }

  private readonly realpathCache = new Map<
    string,
    { readonly real: string; readonly at: number }
  >();
  private readonly repoWriteLocks = new Map<string, Promise<void>>();
  private readonly activeTrashDeletions = new Set<string>();
  private readonly pendingTrashPromises = new Set<Promise<void>>();

  private async withRepoGitWriteLock<T>(
    repoRoot: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = this.safeRealpath(repoRoot);
    const prev = this.repoWriteLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.repoWriteLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoWriteLocks.get(key) === chained) {
        this.repoWriteLocks.delete(key);
      }
    }
  }

  private canUseFastTrashRemove(repoRoot: string, worktreePath: string): boolean {
    try {
      if (!fs.statSync(worktreePath).isDirectory()) {
        return false;
      }
      if (this.safeRealpath(worktreePath) === this.safeRealpath(repoRoot)) {
        return false;
      }
      const gitFilePath = path.join(worktreePath, ".git");
      if (!fs.statSync(gitFilePath).isFile()) {
        return false;
      }
      const content = fs.readFileSync(gitFilePath, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
      if (!match?.[1]) {
        return false;
      }
      const gitDir = path.resolve(worktreePath, match[1]);
      if (!fs.statSync(gitDir).isDirectory()) {
        return false;
      }
      if (path.basename(path.dirname(gitDir)) !== "worktrees") {
        return false;
      }
      if (!fs.existsSync(path.join(gitDir, "gitdir"))) {
        return false;
      }
      if (fs.existsSync(path.join(gitDir, "locked"))) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private scheduleBackgroundTrashDelete(
    trashPath: string,
    trashRoot: string,
  ): void {
    this.activeTrashDeletions.add(trashPath);
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        await fs.promises
          .rm(trashPath, { recursive: true, force: true })
          .catch(() => {});
        await fs.promises.rmdir(trashRoot).catch(() => {});
      } finally {
        this.activeTrashDeletions.delete(trashPath);
        this.pendingTrashPromises.delete(promise);
      }
    })();
    this.pendingTrashPromises.add(promise);
  }

  async drainPendingTrashDeletions(): Promise<void> {
    while (this.pendingTrashPromises.size > 0) {
      await Promise.allSettled([...this.pendingTrashPromises]);
    }
  }

  async sweepWorktreeTrash(baseDirs: readonly string[]): Promise<number> {
    const trashRoots = new Set<string>();
    for (const baseDir of baseDirs) {
      if (!baseDir) continue;
      try {
        if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
          continue;
        }
        const rootTrash = path.join(baseDir, WORKTREE_TRASH_DIR);
        if (fs.existsSync(rootTrash)) {
          trashRoots.add(rootTrash);
        }
        for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name === WORKTREE_TRASH_DIR) {
            continue;
          }
          const projectTrash = path.join(baseDir, entry.name, WORKTREE_TRASH_DIR);
          if (fs.existsSync(projectTrash)) {
            trashRoots.add(projectTrash);
          }
        }
      } catch {
        // Best-effort sweep.
      }
    }

    let swept = 0;
    for (const trashRoot of trashRoots) {
      try {
        for (const entry of fs.readdirSync(trashRoot, { withFileTypes: true })) {
          const entryPath = path.join(trashRoot, entry.name);
          if (this.activeTrashDeletions.has(entryPath)) {
            continue;
          }
          await fs.promises
            .rm(entryPath, { recursive: true, force: true })
            .catch(() => {});
          swept += 1;
        }
        await fs.promises.rmdir(trashRoot).catch(() => {});
      } catch {
        // Best-effort sweep.
      }
    }
    return swept;
  }

  private safeRealpath(targetPath: string): string {
    const resolved = path.resolve(expandHomePath(targetPath));
    const now = Date.now();
    const cached = this.realpathCache.get(resolved);
    if (cached && now - cached.at < 10_000) {
      return cached.real;
    }
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      real = resolved;
    }
    if (this.realpathCache.size >= 2048 && !this.realpathCache.has(resolved)) {
      const oldest = this.realpathCache.keys().next().value;
      if (oldest !== undefined) this.realpathCache.delete(oldest);
    }
    this.realpathCache.set(resolved, { real, at: now });
    return real;
  }

  private isPathStrictlyInside(parentDir: string, candidate: string): boolean {
    const rel = path.relative(parentDir, candidate);
    return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  async createManagedWorktreeChecker(
    repoRoot: string,
  ): Promise<(candidatePath: string) => boolean> {
    if (!repoRoot) {
      return () => false;
    }
    const wtConfig = await this.getWorktreeConfig(repoRoot);
    const repoRootReal = this.safeRealpath(wtConfig.repoRoot);
    const managedRoots = [
      ...new Set<string>([
        this.safeRealpath(wtConfig.projectWorktreeDir),
        this.safeRealpath(resolveDefaultWorktreeDir()),
        this.safeRealpath(wtConfig.globalDir),
      ]),
    ];
    return (candidatePath: string): boolean => {
      if (!candidatePath) return false;
      const candidateReal = this.safeRealpath(candidatePath);
      if (candidateReal === repoRootReal) return false;
      for (const root of managedRoots) {
        if (this.isPathStrictlyInside(root, candidateReal)) {
          return true;
        }
      }
      return false;
    };
  }

  async isManagedWorktreePath(
    repoRoot: string,
    candidatePath: string,
  ): Promise<boolean> {
    if (!repoRoot || !candidatePath) {
      return false;
    }
    const check = await this.createManagedWorktreeChecker(repoRoot);
    return check(candidatePath);
  }

  async resolveSharedWorktreeInspectContext(repoRoot: string): Promise<{
    readonly defaultBranch?: { readonly ref: string; readonly localName: string };
    readonly remoteUrl?: string;
  }> {
    const [defaultBranch, remoteUrlRes] = await Promise.all([
      this.resolveDefaultBranchRef(repoRoot),
      runGit(repoRoot, ["remote", "get-url", "origin"]),
    ]);
    return {
      ...(defaultBranch ? { defaultBranch } : {}),
      ...(remoteUrlRes.ok && remoteUrlRes.stdout
        ? { remoteUrl: remoteUrlRes.stdout }
        : {}),
    };
  }

  private async resolveDefaultBranchRef(
    cwd: string,
  ): Promise<{ readonly ref: string; readonly localName: string } | undefined> {
    const originHead = await runGit(cwd, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    if (originHead.ok && originHead.stdout) {
      const ref = originHead.stdout;
      const localName = ref.startsWith("origin/")
        ? ref.slice("origin/".length)
        : ref;
      return { ref, localName };
    }

    const candidates: readonly { readonly ref: string; readonly localName: string }[] =
      [
        { ref: "refs/heads/main", localName: "main" },
        { ref: "refs/heads/master", localName: "master" },
        { ref: "refs/remotes/origin/main", localName: "main" },
        { ref: "refs/remotes/origin/master", localName: "master" },
      ];
    for (const candidate of candidates) {
      const check = await runGit(cwd, [
        "show-ref",
        "--verify",
        "--quiet",
        candidate.ref,
      ]);
      if (check.ok) {
        return candidate;
      }
    }

    const listRes = await runGit(cwd, ["worktree", "list", "--porcelain"]);
    if (listRes.ok && listRes.rawStdout.trim()) {
      const firstBlock = listRes.rawStdout.trim().split(/\r?\n\r?\n/)[0] ?? "";
      for (const line of firstBlock.split(/\r?\n/)) {
        if (line.startsWith("branch refs/heads/")) {
          const localName = line.slice("branch refs/heads/".length).trim();
          if (localName) {
            return { ref: `refs/heads/${localName}`, localName };
          }
        }
      }
    }

    return undefined;
  }

  /**
   * Fetches origin's default branch into its remote-tracking ref and returns that ref, or
   * `undefined` when there is no origin or the fetch failed or was aborted. Local branches,
   * checkouts, tags and `FETCH_HEAD` are left alone.
   */
  async refreshOriginDefaultBranch(
    repoRoot: string,
    signal: AbortSignal,
  ): Promise<GitDefaultBranch | undefined> {
    const { defaultBranch, remoteUrl } =
      await this.resolveSharedWorktreeInspectContext(repoRoot);
    if (!defaultBranch || !remoteUrl) return undefined;
    const { localName } = defaultBranch;
    const ref = `refs/remotes/origin/${localName}`;
    const fetched = await runGitNetwork(
      repoRoot,
      [
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        // Ignore configured refspecs: a mirror-style one would also move local branches.
        "--refmap=",
        "origin",
        `+refs/heads/${localName}:${ref}`,
      ],
      signal,
    );
    return fetched ? { ref, localName } : undefined;
  }

  private async isBranchSafeToDelete(
    repoRoot: string,
    branch: string,
    defaultBranch?: { readonly ref: string; readonly localName: string },
  ): Promise<boolean> {
    if (!branch || branch === defaultBranch?.localName) {
      return false;
    }
    const localRef = `refs/heads/${branch}`;
    const exists = await runGit(repoRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      localRef,
    ]);
    if (!exists.ok) {
      return false;
    }

    if (defaultBranch) {
      const mergedRes = await runGit(repoRoot, [
        "merge-base",
        "--is-ancestor",
        localRef,
        defaultBranch.ref,
      ]);
      if (mergedRes.ok) {
        return true;
      }
    }

    const upstreamRes = await runGit(repoRoot, [
      "for-each-ref",
      "--format=%(upstream:short)",
      localRef,
    ]);
    let remoteRef =
      upstreamRes.ok && upstreamRes.stdout ? upstreamRes.stdout : undefined;
    if (remoteRef) {
      const verify = await runGit(repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        remoteRef,
      ]);
      if (!verify.ok) {
        remoteRef = undefined;
      }
    }
    if (!remoteRef) {
      const originCandidate = `refs/remotes/origin/${branch}`;
      const verify = await runGit(repoRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        originCandidate,
      ]);
      if (verify.ok) {
        remoteRef = originCandidate;
      }
    }
    if (!remoteRef) {
      return false;
    }
    const aheadRes = await runGit(repoRoot, [
      "rev-list",
      "--count",
      `${remoteRef}..${localRef}`,
    ]);
    if (!aheadRes.ok) {
      return false;
    }
    const ahead = Number.parseInt(aheadRes.stdout, 10);
    return Number.isFinite(ahead) && ahead === 0;
  }

  /** HEAD is the tip of `ref` or reached from it by first parents only. */
  private async isOnFirstParentChain(cwd: string, ref: string): Promise<boolean> {
    const res = await runGit(cwd, ["rev-list", "--first-parent", ref, "^HEAD"]);
    if (!res.ok) return false;
    const commits = res.stdout.split("\n").filter(Boolean);
    const oldest = commits.at(-1);
    if (!oldest) return true;
    const [parentRes, headRes] = await Promise.all([
      runGit(cwd, ["rev-parse", "--verify", "--quiet", `${oldest}^1`]),
      runGit(cwd, ["rev-parse", "HEAD"]),
    ]);
    return parentRes.ok && headRes.ok && parentRes.stdout === headRes.stdout;
  }

  async worktreeInspect(
    worktreePath: string,
    sharedRepoInfo?: {
      readonly defaultBranch?: { readonly ref: string; readonly localName: string };
      readonly remoteUrl?: string;
    },
  ): Promise<GitWorktreeInspectResult> {
    if (!worktreePath) {
      return {
        exists: false,
        dirty: false,
        untracked: false,
        unpushedCommits: 0,
        merged: false,
        remoteExists: false,
      };
    }
    try {
      if (!fs.existsSync(worktreePath) || !fs.statSync(worktreePath).isDirectory()) {
        return {
          exists: false,
          dirty: false,
          untracked: false,
          unpushedCommits: 0,
          merged: false,
          remoteExists: false,
        };
      }
    } catch {
      return {
        exists: false,
        dirty: false,
        untracked: false,
        unpushedCommits: 0,
        merged: false,
        remoteExists: false,
      };
    }

    const [statusRes, defaultBranch, remoteUrl, topRes] = await Promise.all([
      runGit(worktreePath, [
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "--untracked-files=all",
      ]),
      sharedRepoInfo && "defaultBranch" in sharedRepoInfo
        ? Promise.resolve(sharedRepoInfo.defaultBranch)
        : this.resolveDefaultBranchRef(worktreePath),
      sharedRepoInfo && "remoteUrl" in sharedRepoInfo
        ? Promise.resolve(sharedRepoInfo.remoteUrl)
        : runGit(worktreePath, ["remote", "get-url", "origin"]).then((r) =>
            r.ok && r.stdout ? r.stdout : undefined,
          ),
      runGit(worktreePath, ["rev-parse", "--show-toplevel"]),
    ]);

    if (!statusRes.ok) {
      return {
        exists: true,
        dirty: false,
        untracked: false,
        unpushedCommits: 0,
        merged: false,
        remoteExists: false,
        gitError: statusRes.stderr || statusRes.stdout || "git status failed",
      };
    }

    let dirty = false;
    let untracked = false;
    let headSha: string | undefined;
    let branch: string | undefined;
    let upstreamFromStatus: string | undefined;
    let aheadFromStatus: number | undefined;
    let changedFiles: readonly string[] = [];
    if (statusRes.ok && statusRes.rawStdout) {
      const parsed = parsePorcelainV2Status(statusRes.rawStdout);
      dirty = parsed.dirty;
      untracked = parsed.untracked;
      headSha = parsed.headSha;
      branch = parsed.branch;
      upstreamFromStatus = parsed.upstream;
      aheadFromStatus = parsed.ahead;
      changedFiles = parsed.changedFiles;
    }
    const topLevel = topRes.ok && topRes.stdout ? topRes.stdout : undefined;

    let merged = false;
    let noOwnCommits = false;
    if (defaultBranch) {
      const mergedRes = await runGit(worktreePath, [
        "merge-base",
        "--is-ancestor",
        "HEAD",
        defaultBranch.ref,
      ]);
      // A branch with no commits of its own (e.g. a fresh worktree branch) also has
      // HEAD as an ancestor of the default branch. Real merges land HEAD off the
      // default branch's first-parent chain (as a merge parent); a HEAD sitting on
      // that chain was never diverged work, so it is not "merged".
      if (mergedRes.ok) {
        noOwnCommits = await this.isOnFirstParentChain(worktreePath, defaultBranch.ref);
        merged = !noOwnCommits;
      }
    }

    let remoteRef: string | undefined;
    let remoteExists = false;
    if (upstreamFromStatus && aheadFromStatus !== undefined) {
      remoteRef = upstreamFromStatus;
      remoteExists = true;
    } else if (upstreamFromStatus) {
      const verify = await runGit(worktreePath, [
        "rev-parse",
        "--verify",
        "--quiet",
        upstreamFromStatus,
      ]);
      if (verify.ok) {
        remoteRef = upstreamFromStatus;
        remoteExists = true;
      }
    }
    if (!remoteExists && branch) {
      const originCandidate = `refs/remotes/origin/${branch}`;
      const verify = await runGit(worktreePath, [
        "show-ref",
        "--verify",
        "--quiet",
        originCandidate,
      ]);
      if (verify.ok) {
        remoteRef = originCandidate;
        remoteExists = true;
      }
    }

    let unpushedCommits = 0;
    if (remoteRef && remoteExists) {
      if (remoteRef === upstreamFromStatus && aheadFromStatus !== undefined) {
        unpushedCommits = aheadFromStatus;
      } else {
        const countRes = await runGit(worktreePath, [
          "rev-list",
          "--count",
          `${remoteRef}..HEAD`,
        ]);
        if (countRes.ok) {
          const parsed = Number.parseInt(countRes.stdout, 10);
          unpushedCommits = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        }
      }
    } else if (!merged && !noOwnCommits) {
      if (defaultBranch) {
        const countRes = await runGit(worktreePath, [
          "rev-list",
          "--count",
          `${defaultBranch.ref}..HEAD`,
        ]);
        const parsed = countRes.ok ? Number.parseInt(countRes.stdout, 10) : NaN;
        unpushedCommits = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
      } else {
        const countRes = await runGit(worktreePath, [
          "rev-list",
          "--count",
          "HEAD",
        ]);
        const parsed = countRes.ok ? Number.parseInt(countRes.stdout, 10) : NaN;
        unpushedCommits = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      }
    }

    return {
      exists: true,
      dirty,
      untracked,
      unpushedCommits,
      merged,
      noOwnCommits,
      remoteExists,
      ...(headSha !== undefined ? { headSha } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(defaultBranch?.localName ? { defaultBranch: defaultBranch.localName } : {}),
      ...(defaultBranch?.ref ? { defaultBranchRef: defaultBranch.ref } : {}),
      ...(remoteUrl ? { remoteUrl } : {}),
      changedFiles,
      ...(topLevel ? { topLevel } : {}),
    };
  }

  /**
   * Whether the branch's whole diff already landed on the default branch as one squash
   * commit. Squash merges leave HEAD unreachable from the default branch, so once the remote
   * branch is deleted the commits look unpushed although their content is merged.
   */
  async isSquashMerged(
    worktreePath: string,
    inspected: GitWorktreeInspectResult,
  ): Promise<boolean> {
    const baseRef = inspected.defaultBranchRef;
    if (!baseRef || inspected.remoteExists) return false;
    const mergeBase = await runGit(worktreePath, ["merge-base", baseRef, "HEAD"]);
    if (!mergeBase.ok || !mergeBase.stdout) return false;
    const squashed = await runGit(
      worktreePath,
      ["commit-tree", "HEAD^{tree}", "-p", mergeBase.stdout, "-m", "squash probe"],
      {
        GIT_AUTHOR_NAME: "mira",
        GIT_AUTHOR_EMAIL: "mira@localhost",
        GIT_COMMITTER_NAME: "mira",
        GIT_COMMITTER_EMAIL: "mira@localhost",
      },
    );
    if (!squashed.ok || !squashed.stdout) return false;
    const cherry = await runGit(worktreePath, ["cherry", baseRef, squashed.stdout]);
    return cherry.ok && cherry.stdout === `- ${squashed.stdout}`;
  }

  /**
   * Repo-root-relative POSIX paths changed on HEAD since its merge-base with
   * `baseRef` (`git diff --name-only -z --no-renames <baseRef>...HEAD`).
   * Returns `undefined` when git cannot compute the diff.
   */
  async branchChangedFiles(
    worktreePath: string,
    baseRef: string,
  ): Promise<readonly string[] | undefined> {
    if (!worktreePath || !baseRef) return undefined;
    const res = await runGit(worktreePath, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      `${baseRef}...HEAD`,
    ]);
    if (!res.ok) return undefined;
    if (!res.rawStdout) return [];
    const seen = new Set<string>();
    const files: string[] = [];
    for (const part of res.rawStdout.split("\0")) {
      if (!part || seen.has(part)) continue;
      seen.add(part);
      files.push(part);
    }
    return files;
  }

  async worktreePrune(repoRoot: string): Promise<GitWorktreePruneResult> {
    if (!repoRoot) {
      return { ok: false, error: "Missing repository root" };
    }
    const res = await runGit(repoRoot, ["worktree", "prune"]);
    if (!res.ok) {
      return {
        ok: false,
        error: res.stderr || res.stdout || "git worktree prune failed",
      };
    }
    return { ok: true };
  }

  async worktreeRemove(
    repoRoot: string,
    worktreePath: string,
    options?: GitWorktreeRemoveOptions,
  ): Promise<GitWorktreeRemoveResult> {
    if (!repoRoot || !worktreePath) {
      return { removed: false, branchDeleted: false, error: "Invalid path" };
    }

    let targetBranch = options?.branch?.trim() || undefined;
    let canDeleteBranch = false;
    let defaultBranch:
      | { readonly ref: string; readonly localName: string }
      | undefined;

    if (options?.verifyCleanBeforeRemove) {
      defaultBranch =
        options.defaultBranch ?? (await this.resolveDefaultBranchRef(repoRoot));
      const fresh = await this.worktreeInspect(
        worktreePath,
        defaultBranch ? { defaultBranch } : undefined,
      );
      if (!targetBranch && fresh.branch) {
        targetBranch = fresh.branch;
      }
      if (!fresh.exists || fresh.gitError) {
        return {
          removed: false,
          branchDeleted: false,
          ...(targetBranch ? { branch: targetBranch } : {}),
          skippedReason: "remove_failed",
          ...(fresh.gitError ? { error: fresh.gitError } : {}),
        };
      }
      if (fresh.dirty) {
        return {
          removed: false,
          branchDeleted: false,
          ...(targetBranch ? { branch: targetBranch } : {}),
          skippedReason: "dirty",
        };
      }
      if (fresh.untracked) {
        return {
          removed: false,
          branchDeleted: false,
          ...(targetBranch ? { branch: targetBranch } : {}),
          skippedReason: "untracked",
        };
      }
      if (
        fresh.unpushedCommits > 0 &&
        !(
          options.approvedHeadSha !== undefined &&
          fresh.headSha === options.approvedHeadSha
        ) &&
        !(await this.isSquashMerged(worktreePath, fresh))
      ) {
        return {
          removed: false,
          branchDeleted: false,
          ...(targetBranch ? { branch: targetBranch } : {}),
          skippedReason: "unpushed",
        };
      }
      const headMoved =
        options.inspected?.headSha !== undefined &&
        fresh.headSha !== options.inspected.headSha;
      if (
        options.deleteBranch &&
        !headMoved &&
        targetBranch &&
        targetBranch !== defaultBranch?.localName
      ) {
        canDeleteBranch =
          fresh.merged ||
          fresh.noOwnCommits === true ||
          (fresh.remoteExists && fresh.unpushedCommits === 0);
      }
    } else if (options?.deleteBranch) {
      defaultBranch =
        options.defaultBranch ?? (await this.resolveDefaultBranchRef(repoRoot));
      const inspected =
        options.inspected ?? (await this.worktreeInspect(worktreePath));
      if (!targetBranch && inspected.branch) {
        targetBranch = inspected.branch;
      }
      if (targetBranch && targetBranch !== defaultBranch?.localName) {
        if (inspected.exists) {
          canDeleteBranch =
            inspected.merged ||
            inspected.noOwnCommits === true ||
            (inspected.remoteExists && inspected.unpushedCommits === 0);
        } else {
          canDeleteBranch = await this.isBranchSafeToDelete(
            repoRoot,
            targetBranch,
            defaultBranch,
          );
        }
      }
    }

    // Final synchronous recheck right before removal starts (zero awaits until renameSync/runGit).
    const skippedReason = options?.recheck?.();
    if (skippedReason) {
      return {
        removed: false,
        branchDeleted: false,
        ...(targetBranch ? { branch: targetBranch } : {}),
        skippedReason,
      };
    }

    if (this.canUseFastTrashRemove(repoRoot, worktreePath)) {
      const resolvedWt = path.resolve(worktreePath);
      const trashRoot = path.join(path.dirname(resolvedWt), WORKTREE_TRASH_DIR);
      const trashPath = path.join(
        trashRoot,
        `${path.basename(resolvedWt)}-${randomUUID().slice(0, 8)}`,
      );
      let moved = false;
      try {
        fs.mkdirSync(trashRoot, { recursive: true });
        fs.renameSync(resolvedWt, trashPath);
        moved = true;
      } catch {
        // Fall back to `git worktree remove --force` (e.g. EXDEV, EBUSY, EPERM).
      }
      if (moved) {
        this.scheduleBackgroundTrashDelete(trashPath, trashRoot);
        const branchDeleted = await this.withRepoGitWriteLock(
          repoRoot,
          async () => {
            await runGit(repoRoot, ["worktree", "prune"]);
            if (options?.deleteBranch && targetBranch && canDeleteBranch) {
              const delRes = await runGit(repoRoot, [
                "branch",
                "-D",
                targetBranch,
              ]);
              return delRes.ok;
            }
            return false;
          },
        );
        return {
          removed: true,
          branchDeleted,
          ...(targetBranch ? { branch: targetBranch } : {}),
        };
      }
    }

    const res = await runGit(repoRoot, [
      "worktree",
      "remove",
      "--force",
      worktreePath,
    ]);
    if (!res.ok) {
      return {
        removed: false,
        branchDeleted: false,
        ...(targetBranch ? { branch: targetBranch } : {}),
        error: res.stderr || res.stdout || "git worktree remove failed",
      };
    }

    let branchDeleted = false;
    if (options?.deleteBranch && targetBranch && canDeleteBranch) {
      branchDeleted = await this.withRepoGitWriteLock(repoRoot, async () => {
        const delRes = await runGit(repoRoot, ["branch", "-D", targetBranch]);
        return delRes.ok;
      });
    }

    return {
      removed: true,
      branchDeleted,
      ...(targetBranch ? { branch: targetBranch } : {}),
    };
  }
}
