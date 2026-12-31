import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { fallbackIssueBoardT, type IssueBoardTranslate } from "./i18n.ts";

const execFileAsync = promisify(execFile);

export interface PathOverlapConflict {
  readonly source: "worktree";
  readonly label: string;
  readonly files: readonly string[];
}

export interface PathOverlapReport {
  readonly checkedPrefixes: readonly string[];
  readonly hasOverlap: boolean;
  readonly conflicts: readonly PathOverlapConflict[];
}

export function parsePathsInput(raw: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        items.push(...item.split(","));
      }
    }
  } else if (typeof raw === "string") {
    items.push(...raw.split(","));
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    const cleaned = entry
      .trim()
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
  }
  return normalized;
}

function matchesAnyPrefix(filePath: string, prefixes: readonly string[]): boolean {
  const cleanFile = filePath.replace(/^\.\//, "");
  return prefixes.some(
    (prefix) => cleanFile === prefix || cleanFile.startsWith(`${prefix}/`),
  );
}

function safeRealpath(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

async function tryExecGitAsync(
  args: readonly string[],
  cwd: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

const BASE_BRANCH_NAMES = new Set(["main", "dev", "master"]);

async function resolveTrackingRefForBaseBranch(
  dir: string,
): Promise<string | null> {
  const currentBranch = (
    (await tryExecGitAsync(["branch", "--show-current"], dir)) ?? ""
  ).trim();
  if (!BASE_BRANCH_NAMES.has(currentBranch)) return null;

  const upstream = (
    (await tryExecGitAsync(
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
      dir,
    )) ?? ""
  ).trim();
  if (upstream && !upstream.startsWith("-")) {
    return upstream;
  }
  const originBranch = `origin/${currentBranch}`;
  const rev = await tryExecGitAsync(["rev-parse", "--verify", originBranch], dir);
  if (rev?.trim()) return originBranch;
  return null;
}

async function detectLocalBaseRef(
  cwd: string,
  primaryWorktree?: string,
): Promise<string | null> {
  const cwdRef = await resolveTrackingRefForBaseBranch(cwd);
  if (cwdRef) return cwdRef;

  if (primaryWorktree && fs.existsSync(primaryWorktree)) {
    const primaryRef = await resolveTrackingRefForBaseBranch(primaryWorktree);
    if (primaryRef) return primaryRef;
  }

  for (const candidate of [
    "origin/HEAD",
    "origin/main",
    "origin/dev",
    "origin/master",
    "main",
    "dev",
    "master",
  ]) {
    const rev = await tryExecGitAsync(["rev-parse", "--verify", candidate], cwd);
    if (rev?.trim()) return candidate;
  }
  return null;
}

/**
 * Extract candidate change-path prefixes from an Issue body for overlap checks.
 * Accepts backticked code and plain `dir/sub/...` tokens; only tokens whose first
 * segment is a real top-level directory of the repository checkout are kept.
 */
export function parseIssueBodyCandidatePaths(
  body: string,
  cwd: string | undefined,
): string[] {
  if (!body || !cwd) return [];
  let topLevel: Set<string>;
  try {
    if (!fs.statSync(cwd).isDirectory()) return [];
    topLevel = new Set(
      fs
        .readdirSync(cwd, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
  } catch {
    return [];
  }
  if (topLevel.size === 0) return [];
  const selected: string[] = [];
  const tokenPattern = /(?:\.\/)?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@*-]+)+/g;
  for (const match of body.matchAll(tokenPattern)) {
    let token = match[0].trim();
    token = token.replace(/^\.\//, "");
    token = token.replace(/[.,;:]+$/, "");
    token = token.replace(/\/+$/, "");
    if (!token) continue;
    const rawSegments = token.split("/");
    const wildcardIndex = rawSegments.findIndex((segment) => segment.includes("*"));
    const segments = wildcardIndex >= 0 ? rawSegments.slice(0, wildcardIndex) : rawSegments;
    if (segments.length < 2) continue;
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      continue;
    }
    if (!topLevel.has(segments[0]!)) continue;
    selected.push(segments.join("/"));
  }
  return parsePathsInput(selected);
}

export function collectPathPrefixes(
  body: string | undefined,
  cwd: string | undefined,
  explicitPaths?: readonly string[] | string,
): string[] {
  const merged = [
    ...parsePathsInput(explicitPaths),
    ...parseIssueBodyCandidatePaths(body ?? "", cwd),
  ];
  return parsePathsInput(merged);
}

/**
 * Checks local git worktrees for unmerged commits and uncommitted edits touching
 * the given prefixes. Works for every issue provider; remote PR scanning stays
 * provider-specific.
 */
export async function checkPathOverlap(options: {
  readonly prefixes: readonly string[] | string;
  readonly cwd?: string;
  readonly excludeWorktree?: string;
  readonly baseBranch?: string;
  /** Shares one worktree scan across many checks. */
  readonly loadChanges?: () => Promise<readonly WorktreeChange[]>;
}): Promise<PathOverlapReport> {
  const prefixes = parsePathsInput(options.prefixes);
  if (prefixes.length === 0) {
    return { checkedPrefixes: [], hasOverlap: false, conflicts: [] };
  }

  const changes = await (options.loadChanges?.() ?? collectWorktreeChanges(options));
  const conflicts: PathOverlapConflict[] = [];
  for (const change of changes) {
    const matched = change.files.filter((file) => matchesAnyPrefix(file, prefixes)).sort();
    if (matched.length > 0) {
      conflicts.push({ source: "worktree", label: change.label, files: matched });
    }
  }
  return {
    checkedPrefixes: prefixes,
    hasOverlap: conflicts.length > 0,
    conflicts,
  };
}

export interface WorktreeChange {
  readonly label: string;
  readonly files: readonly string[];
}

/** Unmerged and uncommitted files of every in-flight worktree of the repository. */
export async function collectWorktreeChanges(options: {
  readonly cwd?: string;
  readonly excludeWorktree?: string;
  readonly baseBranch?: string;
}): Promise<readonly WorktreeChange[]> {
  const changes: WorktreeChange[] = [];
  if (options.cwd && fs.existsSync(options.cwd)) {
    const excluded = options.excludeWorktree
      ? safeRealpath(options.excludeWorktree)
      : undefined;
    const wtRaw = await tryExecGitAsync(
      ["worktree", "list", "--porcelain"],
      options.cwd,
    );
    if (wtRaw) {
      const worktrees: string[] = [];
      for (const line of wtRaw.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          worktrees.push(line.slice("worktree ".length).trim());
        }
      }
      const detectedBase =
        options.baseBranch?.trim() ||
        (await detectLocalBaseRef(options.cwd, worktrees[0]));
      for (const wt of worktrees) {
        if (!wt || !fs.existsSync(wt)) continue;
        const realWt = safeRealpath(wt);
        if (excluded && realWt === excluded) continue;

        const branch = (
          (await tryExecGitAsync(["branch", "--show-current"], realWt)) ?? ""
        ).trim();
        if (
          branch === "main" ||
          branch === "master" ||
          branch === "dev" ||
          (options.baseBranch && branch === options.baseBranch.trim())
        ) {
          continue;
        }

        const candidateFiles = new Set<string>();
        if (detectedBase && !detectedBase.startsWith("-")) {
          const aheadRaw = (
            (await tryExecGitAsync(
              ["rev-list", "--count", `${detectedBase}..HEAD`],
              realWt,
            )) ?? ""
          ).trim();
          const aheadCount = Number.parseInt(aheadRaw, 10);
          if (Number.isFinite(aheadCount) && aheadCount > 0) {
            const branchChanged = (
              (await tryExecGitAsync(
                ["diff", "--name-only", `${detectedBase}...HEAD`, "--"],
                realWt,
              )) ?? ""
            )
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            const stillDiffFromBase = new Set(
              ((await tryExecGitAsync(
                ["diff", "--name-only", detectedBase, "--"],
                realWt,
              )) ?? "")
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean),
            );
            for (const file of branchChanged) {
              if (stillDiffFromBase.has(file)) candidateFiles.add(file);
            }
          }
        }

        const statusLines = (
          (await tryExecGitAsync(["status", "--porcelain"], realWt)) ?? ""
        ).split(/\r?\n/);
        for (const line of statusLines) {
          if (line.length < 4) continue;
          const rawFile = line.slice(3).trim();
          const arrowIdx = rawFile.indexOf(" -> ");
          const targetFile =
            arrowIdx >= 0 ? rawFile.slice(arrowIdx + 4).trim() : rawFile;
          if (targetFile) candidateFiles.add(targetFile);
        }

        if (candidateFiles.size > 0) {
          changes.push({
            label: `Worktree ${realWt}${branch ? ` [${branch}]` : ""}`,
            files: [...candidateFiles],
          });
        }
      }
    }
  }

  return changes;
}

export async function checkIssuePathOverlap(options: {
  readonly key: string;
  readonly body?: string;
  readonly cwd?: string;
  readonly explicitPaths?: readonly string[] | string;
  readonly excludeWorktree?: string;
  readonly baseBranch?: string;
  readonly loadChanges?: () => Promise<readonly WorktreeChange[]>;
  readonly t?: IssueBoardTranslate;
}): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "path_overlap";
      readonly message: string;
      readonly conflicts?: readonly PathOverlapConflict[];
    }
> {
  const t = options.t ?? fallbackIssueBoardT;
  const prefixes = collectPathPrefixes(
    options.body,
    options.cwd,
    options.explicitPaths,
  );
  if (prefixes.length === 0) return { ok: true };
  const overlap = await checkPathOverlap({
    prefixes,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.excludeWorktree ? { excludeWorktree: options.excludeWorktree } : {}),
    ...(options.baseBranch ? { baseBranch: options.baseBranch } : {}),
    ...(options.loadChanges ? { loadChanges: options.loadChanges } : {}),
  }).catch(() => undefined);
  if (!overlap?.hasOverlap) return { ok: true };
  const sources = overlap.conflicts
    .map((conflict) => conflict.label)
    .join(t("common.semicolonSeparator"));
  return {
    ok: false,
    code: "path_overlap",
    message: t("error.pathOverlap", { key: options.key, sources }),
    conflicts: overlap.conflicts,
  };
}
