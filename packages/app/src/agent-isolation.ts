import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { AgentRecord } from "@mira/store-api";
import type { GitService } from "./git-service.ts";
import type { HookHandler, HookInvocation, HookVerdict } from "./hook-service.ts";
import {
  isEnglishUiLanguage,
  resolveDefaultWorktreeDir,
  resolveMiraHomeDir,
  type MiraConfigStore,
} from "./mira-config.ts";
import { loadLayeredRawConfig } from "./parity-config.ts";
import { hasPathGlobMagic, matchPathGlob } from "./path-glob.ts";
import { shellAnalysis } from "./powershell-analysis.ts";
import { isSecretFilePath } from "./tool-permissions.ts";
import { extractEditTargetPaths } from "./tools/edit-tool.ts";

const execFileAsync = promisify(execFile);

export type IsolationApplyPolicy = "patch" | "retain" | "auto";

export type AgentIsolationStatus =
  | "active"
  | "patch_ready"
  | "retained"
  | "applied"
  | "discarded"
  | "conflict"
  | "no_changes";

export interface AgentIsolationInfo {
  readonly mode: "worktree";
  readonly repoRoot: string;
  /** Originating caller/parent checkout path where the isolated agent was spawned (may be a linked worktree). */
  readonly originCwd?: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseCommit: string;
  /** Effective commit baseline used when capturing the patch (equals `HEAD` or reset target when diverged). */
  readonly diffBaseCommit?: string;
  /** True when the isolated worktree HEAD was reset or switched to another branch after creation. */
  readonly headDiverged?: boolean;
  readonly headDivergedReason?: string;
  readonly applyPolicy: IsolationApplyPolicy;
  readonly status: AgentIsolationStatus;
  /** True when Core upgraded an unspecified `isolated` dispatch to protect a strict main checkout. */
  readonly autoIsolated?: boolean;
  readonly patchPath?: string;
  readonly patchSummary?: string;
  readonly changedFiles?: readonly string[];
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
  readonly error?: string;
}

export interface AgentIsolationApplyOptions {
  /** Target checkout directory to apply the patch into (defaults to `originCwd ?? repoRoot`). */
  readonly targetCwd?: string;
  /** Must be explicitly true to allow applying a patch into the repository's main checkout. */
  readonly allowMainCheckout?: boolean;
  /** Allow applying into a target checkout that has uncommitted changes. */
  readonly allowDirty?: boolean;
  /** Override patch size / head-divergence / scope guards. */
  readonly force?: boolean;
  /** Optional max file count threshold (defaults to 50). */
  readonly maxFiles?: number;
  /** Optional max changed lines (added + removed) threshold (defaults to 2000). */
  readonly maxLines?: number;
  /** Optional expected file/directory prefixes; rejects when changed files fall outside scope. */
  readonly expectedPaths?: readonly string[];
}

const DEFAULT_PATCH_MAX_FILES = 50;
const DEFAULT_PATCH_MAX_LINES = 2000;

export interface AgentIsolationActionResult {
  readonly ok: boolean;
  readonly action: "apply" | "discard" | "status";
  readonly agentId: string;
  readonly isolation: AgentIsolationInfo;
  readonly message: string;
  readonly recoveryHint?: string;
}

async function runGitRaw(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? String(err),
    };
  }
}

export function isAgentIsolationInfo(raw: unknown): raw is AgentIsolationInfo {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    r.mode === "worktree" &&
    typeof r.repoRoot === "string" &&
    typeof r.worktreePath === "string" &&
    typeof r.branch === "string"
  );
}

function sanitizeBranchPart(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned.slice(0, 32) || "task";
}

function defaultPatchesDir(configStore?: MiraConfigStore): string {
  const base = configStore
    ? path.dirname(configStore.filePath)
    : resolveMiraHomeDir();
  return path.join(base, "patches");
}

export async function createAgentWorktree(options: {
  readonly git: GitService;
  readonly cwd: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly isolationRoot?: string;
  readonly applyPolicy: IsolationApplyPolicy;
}): Promise<AgentIsolationInfo> {
  const repoInfo = await options.git.resolveRepoRoot(options.cwd);
  if (!repoInfo.isRepo) {
    throw new Error(
      `Cannot create isolated worktree: "${options.cwd}" is not a git repository.`,
    );
  }
  const repoRoot = repoInfo.repoRoot;
  const originCwd = path.resolve(options.cwd);
  const headRes = await runGitRaw(originCwd, ["rev-parse", "HEAD"]);
  const baseCommit = headRes.ok ? headRes.stdout.trim() : "HEAD";

  const shortId = options.agentId.replace(/^agent_/, "").slice(0, 8);
  const slug = sanitizeBranchPart(options.agentName);
  const branch = `mira/agent-${slug}-${shortId}`;

  const created = await options.git.worktreeCreate(
    repoRoot,
    branch,
    options.isolationRoot,
  );
  if (baseCommit !== "HEAD") {
    const wtHead = await runGitRaw(created.path, ["rev-parse", "HEAD"]);
    if (wtHead.ok && wtHead.stdout.trim() !== baseCommit) {
      await runGitRaw(created.path, ["reset", "--hard", baseCommit]);
    }
  }

  return {
    mode: "worktree",
    repoRoot,
    originCwd,
    worktreePath: created.path,
    branch: created.branch,
    baseCommit,
    applyPolicy: options.applyPolicy,
    status: "active",
  };
}

export interface DiffCaptureResult {
  readonly patch: string;
  readonly changedFiles: readonly string[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly diffBaseCommit: string;
  readonly headDiverged: boolean;
  readonly headDivergedReason?: string;
}

/**
 * Resolves the safe diff baseline for an isolated worktree:
 * - Normal case: `baseCommit` is an ancestor of `HEAD` and reflog shows no `reset:` / `checkout:`
 *   to another branch -> diff against `baseCommit` (captures agent commits + uncommitted edits).
 * - Diverged/reset case: agent ran `git reset --hard <other-branch>` or switched branches ->
 *   diff against the post-reset commit (or current `HEAD`) so cross-branch diffs are NEVER
 *   included in the patch, and flag `headDiverged = true`.
 */
async function resolveWorktreeDiffBaseline(
  isolation: AgentIsolationInfo,
): Promise<{
  readonly diffBaseCommit: string;
  readonly headDiverged: boolean;
  readonly headDivergedReason?: string;
}> {
  const baseCommit = isolation.baseCommit || "HEAD";
  // Fetch reflog first: entry 0 (`HEAD@{0}`) already carries current HEAD SHA,
  // saving a separate `git rev-parse HEAD` subprocess on every diff capture.
  const reflogRes = await runGitRaw(isolation.worktreePath, [
    "reflog",
    "--format=%H\t%gs",
    "-n",
    "25",
  ]);
  let currentHead = "";
  if (reflogRes.ok && reflogRes.stdout.trim()) {
    const entries = reflogRes.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const tab = line.indexOf("\t");
        return tab >= 0
          ? { sha: line.slice(0, tab).trim(), msg: line.slice(tab + 1).trim() }
          : { sha: "", msg: line.trim() };
      });
    currentHead = entries[0]?.sha || "";
    for (const entry of entries) {
      if (
        entry.sha === baseCommit &&
        /^(?:branch:\s+Created from|reset:\s+moving to|commit(?:\s*\([^)]*\))?:)/i.test(entry.msg)
      ) {
        break;
      }
      if (entry.sha && entry.sha !== baseCommit && /^(?:reset:|checkout:)/i.test(entry.msg)) {
        // The agent reset/checked out another ref. Use that reset target commit as the
        // baseline so any commits or edits made AFTER the reset are captured without
        // dragging in the entire foreign branch's diff relative to `baseCommit`.
        return {
          diffBaseCommit: entry.sha || currentHead || "HEAD",
          headDiverged: true,
          headDivergedReason: `Isolated worktree HEAD diverged (${entry.msg})`,
        };
      }
    }
  }
  if (!currentHead) {
    const headRes = await runGitRaw(isolation.worktreePath, ["rev-parse", "HEAD"]);
    currentHead = headRes.ok ? headRes.stdout.trim() : "HEAD";
  }

  // Fallback check: if `baseCommit` is not an ancestor of current HEAD, HEAD diverged.
  if (baseCommit !== "HEAD" && currentHead !== baseCommit) {
    const ancestorRes = await runGitRaw(isolation.worktreePath, [
      "merge-base",
      "--is-ancestor",
      baseCommit,
      "HEAD",
    ]);
    if (!ancestorRes.ok) {
      return {
        diffBaseCommit: currentHead,
        headDiverged: true,
        headDivergedReason: `Isolated worktree HEAD (${currentHead.slice(0, 8)}) is no longer a descendant of baseCommit (${baseCommit.slice(0, 8)})`,
      };
    }
  }

  return { diffBaseCommit: baseCommit, headDiverged: false };
}

function tryParseSimpleUnifiedDiffStats(patch: string): {
  readonly changedFiles: string[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
} | null {
  if (!patch) {
    return { changedFiles: [], linesAdded: 0, linesRemoved: 0 };
  }
  // Fall back to `git diff --numstat` when binary patches or C-quoted headers appear.
  if (
    patch.includes("\nGIT binary patch\n") ||
    patch.startsWith("GIT binary patch\n") ||
    patch.includes("\nBinary files ") ||
    /^diff --git "/m.test(patch)
  ) {
    return null;
  }
  const changedFiles: string[] = [];
  let linesAdded = 0;
  let linesRemoved = 0;
  let inHunk = false;
  let curOldFile = "";
  let curNewFile = "";
  let curRenameTo = "";
  let hasHeader = false;

  const flushFile = () => {
    if (!hasHeader) return;
    const chosen = curRenameTo || curNewFile || curOldFile;
    if (chosen) changedFiles.push(chosen);
    curOldFile = "";
    curNewFile = "";
    curRenameTo = "";
    hasHeader = false;
  };

  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flushFile();
      inHunk = false;
      hasHeader = true;
      // Extract default path for mode-only or empty-file diffs without `---`/`+++` hunks
      const rest = line.slice("diff --git ".length);
      const mid = rest.indexOf(" b/");
      if (mid > 2 && rest.startsWith("a/")) {
        const aPath = rest.slice(2, mid);
        const bPath = rest.slice(mid + 3);
        if (aPath === bPath) {
          curNewFile = bPath;
        }
      }
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("rename to ")) {
        curRenameTo = line.slice("rename to ".length).trim();
      } else if (line.startsWith("--- a/")) {
        curOldFile = line.slice(6);
      } else if (line.startsWith("+++ b/")) {
        curNewFile = line.slice(6);
      } else if (line.startsWith("@@ ")) {
        inHunk = true;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      linesAdded += 1;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      linesRemoved += 1;
    }
  }
  flushFile();
  return changedFiles.length > 0
    ? { changedFiles, linesAdded, linesRemoved }
    : null;
}

export async function captureWorktreeDiff(
  isolation: AgentIsolationInfo,
): Promise<DiffCaptureResult> {
  if (!fs.existsSync(isolation.worktreePath)) {
    return {
      patch: "",
      changedFiles: [],
      linesAdded: 0,
      linesRemoved: 0,
      diffBaseCommit: isolation.baseCommit || "HEAD",
      headDiverged: false,
    };
  }

  const baseline = await resolveWorktreeDiffBaseline(isolation);

  // Mark untracked files as intent-to-add so they appear in `git diff` without staging content
  await runGitRaw(isolation.worktreePath, ["add", "-N", "."]);

  const diffTarget = baseline.diffBaseCommit;
  const patchRes = await runGitRaw(isolation.worktreePath, [
    "diff",
    "--binary",
    diffTarget,
  ]);
  const patch = patchRes.ok ? patchRes.stdout : "";
  const fastStats = patchRes.ok ? tryParseSimpleUnifiedDiffStats(patch) : null;

  let changedFiles: string[] = [];
  let linesAdded = 0;
  let linesRemoved = 0;

  if (fastStats) {
    changedFiles = fastStats.changedFiles;
    linesAdded = fastStats.linesAdded;
    linesRemoved = fastStats.linesRemoved;
  } else if (patch.length > 0) {
    const numstatRes = await runGitRaw(isolation.worktreePath, [
      "diff",
      "--numstat",
      diffTarget,
    ]);
    if (numstatRes.ok) {
      for (const line of numstatRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const add = Number.parseInt(parts[0] ?? "0", 10);
        const del = Number.parseInt(parts[1] ?? "0", 10);
        if (Number.isFinite(add)) linesAdded += add;
        if (Number.isFinite(del)) linesRemoved += del;
        const file = parts.slice(2).join("\t").trim();
        if (file) changedFiles.push(file);
      }
    }
  }

  return {
    patch,
    changedFiles,
    linesAdded,
    linesRemoved,
    diffBaseCommit: baseline.diffBaseCommit,
    headDiverged: baseline.headDiverged,
    ...(baseline.headDivergedReason
      ? { headDivergedReason: baseline.headDivergedReason }
      : {}),
  };
}

function buildMergeSummary(
  agentId: string,
  info: AgentIsolationInfo,
): string {
  const files = info.changedFiles ?? [];
  const added = info.linesAdded ?? 0;
  const removed = info.linesRemoved ?? 0;
  const header = `### Isolation Merge Summary`;
  const lines: string[] = [
    header,
    `- Policy: \`${info.applyPolicy}\` · Status: \`${info.status}\``,
    `- Branch: \`${info.branch}\` · Worktree: \`${info.worktreePath}\``,
  ];

  if (files.length === 0) {
    lines.push("- Changes: none (working tree clean)");
  } else {
    const preview = files.slice(0, 12).map((f) => `\`${f}\``).join(", ");
    const suffix = files.length > 12 ? ` (+${files.length - 12} more)` : "";
    lines.push(`- Changes: ${files.length} file(s) (+${added} / -${removed}): ${preview}${suffix}`);
  }

  if (info.patchPath) {
    lines.push(`- Patch: \`${info.patchPath}\``);
  }

  if (info.status === "patch_ready" || info.status === "retained") {
    lines.push(
      `- Actions: run \`mira agents isolation ${agentId} apply\` to apply to main checkout, or \`mira agents isolation ${agentId} discard\` to discard.`,
    );
  } else if (info.status === "conflict") {
    lines.push(`- Conflict: ${info.error ?? "Patch could not be applied cleanly."}`);
    lines.push(
      `- Recovery: inspect \`${info.worktreePath}\` (branch \`${info.branch}\`) or apply manually with \`git apply --3way "${info.patchPath ?? ""}"\`, or run \`mira agents isolation ${agentId} discard\`.`,
    );
  } else if (info.status === "applied") {
    lines.push("- Result: changes were applied cleanly to the target checkout and the worktree baseline was advanced for warm follow-up.");
  }

  return lines.join("\n");
}

export async function finalizeAgentIsolation(options: {
  readonly git: GitService;
  readonly record: AgentRecord;
  readonly configStore?: MiraConfigStore;
}): Promise<{
  readonly isolation: AgentIsolationInfo;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly deliverySection: string;
} | null> {
  if (!isAgentIsolationInfo(options.record.isolation)) {
    return null;
  }

  const prev = options.record.isolation;
  const captured = await captureWorktreeDiff(prev);

  if (captured.changedFiles.length === 0 || captured.patch.trim().length === 0) {
    let cleanedAutoScratch = false;
    let hasIgnoredArtifacts = false;
    if (
      prev.autoIsolated === true &&
      prev.applyPolicy !== "retain" &&
      !captured.headDiverged &&
      fs.existsSync(prev.worktreePath)
    ) {
      hasIgnoredArtifacts = await hasIgnoredOrUntrackedEntries(prev.worktreePath);
      if (!hasIgnoredArtifacts) {
        await cleanupWorktreeAndBranch(options.git, prev).catch(() => {});
        cleanedAutoScratch = !fs.existsSync(prev.worktreePath);
      }
    }
    const updated: AgentIsolationInfo = {
      ...prev,
      diffBaseCommit: captured.diffBaseCommit,
      headDiverged: captured.headDiverged,
      ...(captured.headDivergedReason
        ? { headDivergedReason: captured.headDivergedReason }
        : {}),
      status: prev.applyPolicy === "retain" ? "retained" : "no_changes",
      changedFiles: [],
      linesAdded: 0,
      linesRemoved: 0,
      patchSummary: captured.headDiverged
        ? `No file changes relative to diverged HEAD (${captured.headDivergedReason ?? "branch switched"}).`
        : cleanedAutoScratch
          ? "No file changes detected; auto-isolated empty worktree cleaned up."
          : hasIgnoredArtifacts
            ? "No tracked file changes, but ignored/untracked artifacts remain in isolated worktree; inspect before running discard."
            : "No file changes detected in isolated worktree.",
    };
    return {
      isolation: updated,
      linesAdded: 0,
      linesRemoved: 0,
      deliverySection: buildMergeSummary(options.record.id, updated),
    };
  }

  const patchesDir = defaultPatchesDir(options.configStore);
  fs.mkdirSync(patchesDir, { recursive: true });
  const patchPath = path.join(patchesDir, `${options.record.id}.patch`);
  fs.writeFileSync(patchPath, captured.patch, "utf8");

  const patchSummary = `${captured.changedFiles.length} file(s), +${captured.linesAdded}/-${captured.linesRemoved}`;
  const baseWithDiff: AgentIsolationInfo = {
    ...prev,
    diffBaseCommit: captured.diffBaseCommit,
    headDiverged: captured.headDiverged,
    ...(captured.headDivergedReason
      ? { headDivergedReason: captured.headDivergedReason }
      : {}),
    patchPath,
    patchSummary,
    changedFiles: captured.changedFiles,
    linesAdded: captured.linesAdded,
    linesRemoved: captured.linesRemoved,
  };

  if (prev.applyPolicy === "retain") {
    const retained: AgentIsolationInfo = {
      ...baseWithDiff,
      status: "retained",
    };
    return {
      isolation: retained,
      linesAdded: captured.linesAdded,
      linesRemoved: captured.linesRemoved,
      deliverySection: buildMergeSummary(options.record.id, retained),
    };
  }

  if (prev.applyPolicy === "auto" && !captured.headDiverged) {
    const appliedRes = await applyPatchToRepo(options.git, baseWithDiff);
    return {
      isolation: appliedRes.isolation,
      linesAdded: captured.linesAdded,
      linesRemoved: captured.linesRemoved,
      deliverySection: buildMergeSummary(options.record.id, appliedRes.isolation),
    };
  }

  // Default: "patch" (also used when `auto` is downgraded due to headDiverged)
  const ready: AgentIsolationInfo = {
    ...baseWithDiff,
    status: "patch_ready",
    ...(captured.headDiverged && captured.headDivergedReason
      ? { error: captured.headDivergedReason }
      : {}),
  };
  return {
    isolation: ready,
    linesAdded: captured.linesAdded,
    linesRemoved: captured.linesRemoved,
    deliverySection: buildMergeSummary(options.record.id, ready),
  };
}

/**
 * Returns `true` when `dir` is the repository's primary/main checkout rather than
 * a linked `git worktree`.
 */
export async function isMainGitCheckout(dir: string): Promise<boolean> {
  const res = await runGitRaw(dir, ["rev-parse", "--git-dir", "--git-common-dir"]);
  if (!res.ok) return false;
  const lines = res.stdout.trim().split(/\r?\n/);
  if (lines.length < 2) return false;
  const gitDir = path.resolve(dir, lines[0]!.trim());
  const commonDir = path.resolve(dir, lines[1]!.trim());
  return gitDir === commonDir;
}

async function applyPatchToRepo(
  git: GitService,
  isolation: AgentIsolationInfo,
  applyOpts?: AgentIsolationApplyOptions,
): Promise<{
  readonly ok: boolean;
  readonly isolation: AgentIsolationInfo;
  readonly message: string;
  readonly recoveryHint?: string;
}> {
  const patchPath = isolation.patchPath;
  if (!patchPath || !fs.existsSync(patchPath)) {
    return {
      ok: false,
      isolation: {
        ...isolation,
        status: "conflict",
        error: "Patch file not found; inspect worktree directly.",
      },
      message: "Patch file not found.",
      recoveryHint: `Inspect worktree at ${isolation.worktreePath} (branch ${isolation.branch}).`,
    };
  }

  const targetCwd = path.resolve(
    applyOpts?.targetCwd ?? isolation.originCwd ?? isolation.repoRoot,
  );
  if (!fs.existsSync(targetCwd)) {
    return {
      ok: false,
      isolation: {
        ...isolation,
        status: "conflict",
        error: `Target checkout does not exist: ${targetCwd}`,
      },
      message: `Target checkout does not exist: ${targetCwd}`,
      recoveryHint: `Pass --target <worktree-path> or inspect source worktree at ${isolation.worktreePath}.`,
    };
  }

  // Guard 1: refuse applying into the repository's main checkout by default
  if (!applyOpts?.allowMainCheckout && (await isMainGitCheckout(targetCwd))) {
    const errText = `Refused to apply isolated patch to main checkout (${targetCwd}).`;
    return {
      ok: false,
      isolation: {
        ...isolation,
        status: "conflict",
        error: errText,
      },
      message: errText,
      recoveryHint: `Apply into a feature worktree via --target <worktree-path>, or pass --allow-main if writing to the main checkout is intentional. Source worktree preserved at ${isolation.worktreePath}.`,
    };
  }

  // Guard 2: refuse when target checkout has uncommitted changes
  if (!applyOpts?.allowDirty) {
    const statusRes = await runGitRaw(targetCwd, ["status", "--porcelain"]);
    if (statusRes.ok && statusRes.stdout.trim().length > 0) {
      const errText = `Refused to apply isolated patch: target checkout (${targetCwd}) has uncommitted changes.`;
      return {
        ok: false,
        isolation: {
          ...isolation,
          status: "conflict",
          error: errText,
        },
        message: errText,
        recoveryHint: `Commit or stash changes in ${targetCwd} first, or pass --allow-dirty. Source worktree preserved at ${isolation.worktreePath}.`,
      };
    }
  }

  // Guard 3: refuse when isolated worktree HEAD was reset/switched to another branch
  if (isolation.headDiverged && !applyOpts?.force) {
    const errText =
      isolation.headDivergedReason ??
      "Refused to apply isolated patch: isolated worktree HEAD diverged from baseCommit.";
    return {
      ok: false,
      isolation: {
        ...isolation,
        status: "conflict",
        error: errText,
      },
      message: errText,
      recoveryHint: `Inspect branch "${isolation.branch}" at ${isolation.worktreePath} and patch "${patchPath}", then pass --force if verified safe.`,
    };
  }

  // Guard 4: refuse when patch size exceeds safe thresholds
  const maxFiles = applyOpts?.maxFiles ?? DEFAULT_PATCH_MAX_FILES;
  const maxLines = applyOpts?.maxLines ?? DEFAULT_PATCH_MAX_LINES;
  const fileCount = isolation.changedFiles?.length ?? 0;
  const totalLines = (isolation.linesAdded ?? 0) + (isolation.linesRemoved ?? 0);
  if (!applyOpts?.force && (fileCount > maxFiles || totalLines > maxLines)) {
    const errText = `Refused to apply oversized isolated patch (${fileCount} files, ${totalLines} lines; limits: ${maxFiles} files / ${maxLines} lines).`;
    return {
      ok: false,
      isolation: {
        ...isolation,
        status: "conflict",
        error: errText,
      },
      message: errText,
      recoveryHint: `Review patch "${patchPath}" in ${isolation.worktreePath}; pass --force if this scale is expected.`,
    };
  }

  // Guard 5: refuse when changed files fall outside declared expectedPaths
  if (
    !applyOpts?.force &&
    applyOpts?.expectedPaths &&
    applyOpts.expectedPaths.length > 0 &&
    isolation.changedFiles &&
    isolation.changedFiles.length > 0
  ) {
    const normalizedExpected = applyOpts.expectedPaths
      .map((p) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
      .filter(Boolean);
    if (normalizedExpected.length > 0) {
      const outOfScope = isolation.changedFiles.filter((file) => {
        const norm = file.replace(/\\/g, "/");
        return !normalizedExpected.some(
          (prefix) => norm === prefix || norm.startsWith(`${prefix}/`),
        );
      });
      if (outOfScope.length > 0) {
        const errText = `Refused to apply isolated patch: ${outOfScope.length} file(s) outside expected scope (${outOfScope.slice(0, 5).join(", ")}).`;
        return {
          ok: false,
          isolation: {
            ...isolation,
            status: "conflict",
            error: errText,
          },
          message: errText,
          recoveryHint: `Inspect "${patchPath}" in ${isolation.worktreePath} or pass --force if the extra files are intended.`,
        };
      }
    }
  }

  const patchContent = fs.readFileSync(patchPath, "utf8");
  if (!patchContent.trim()) {
    const nextBase = await advanceWorktreeBaselineCommit(isolation);
    return {
      ok: true,
      isolation: {
        ...isolation,
        baseCommit: nextBase,
        diffBaseCommit: nextBase,
        headDiverged: false,
        headDivergedReason: undefined,
        status: "applied",
        error: undefined,
      },
      message: "No changes to apply; retained worktree for warm follow-up.",
    };
  }

  // First try clean `git apply --check`, then `git apply` into `targetCwd`
  const checkRes = await runGitRaw(targetCwd, ["apply", "--check", patchPath]);
  const applyRes = checkRes.ok
    ? await runGitRaw(targetCwd, ["apply", patchPath])
    : await runGitRaw(targetCwd, ["apply", "--3way", patchPath]);

  if (!applyRes.ok) {
    const errText = (applyRes.stderr || checkRes.stderr || "git apply failed").trim();
    const conflictInfo: AgentIsolationInfo = {
      ...isolation,
      status: "conflict",
      error: errText,
    };
    return {
      ok: false,
      isolation: conflictInfo,
      message: `Failed to apply isolated patch: ${errText}`,
      recoveryHint: `Resolve conflicts manually with \`git apply --3way "${patchPath}"\` in \`${targetCwd}\` or inspect branch \`${isolation.branch}\` at \`${isolation.worktreePath}\`.`,
    };
  }

  // Retain worktree for warm rework and advance its diff baseline commit;
  // worktree cleanup is deferred until teammate retirement (expired/killed/team off) or LRU cap.
  const nextBase = await advanceWorktreeBaselineCommit(isolation);
  const appliedInfo: AgentIsolationInfo = {
    ...isolation,
    baseCommit: nextBase,
    diffBaseCommit: nextBase,
    headDiverged: false,
    headDivergedReason: undefined,
    status: "applied",
    error: undefined,
  };
  return {
    ok: true,
    isolation: appliedInfo,
    message: `Applied ${isolation.changedFiles?.length ?? 0} file(s) to ${targetCwd} and advanced worktree baseline for warm follow-up.`,
  };
}

async function advanceWorktreeBaselineCommit(
  isolation: AgentIsolationInfo,
): Promise<string> {
  if (!fs.existsSync(isolation.worktreePath)) {
    return isolation.diffBaseCommit ?? isolation.baseCommit;
  }
  await runGitRaw(isolation.worktreePath, ["add", "-A"]);
  await runGitRaw(isolation.worktreePath, [
    "-c",
    "user.name=Mira",
    "-c",
    "user.email=mira@local",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "--no-verify",
    "-m",
    "chore(mira): advance isolation baseline after patch apply",
  ]);
  const headRes = await runGitRaw(isolation.worktreePath, ["rev-parse", "HEAD"]);
  const nextSha = headRes.ok ? headRes.stdout.trim() : "";
  return nextSha || isolation.diffBaseCommit || isolation.baseCommit;
}

export async function hasIgnoredOrUntrackedEntries(
  worktreePath: string,
): Promise<boolean> {
  try {
    const status = await runGitRaw(worktreePath, [
      "status",
      "--porcelain",
      "--ignored=matching",
      "-uall",
    ]);
    return !status.ok || status.stdout.trim().length > 0;
  } catch {
    return true;
  }
}

export async function cleanupWorktreeAndBranch(
  git: GitService,
  isolation: AgentIsolationInfo,
): Promise<void> {
  invalidateGitWorktreeCache(isolation.worktreePath);
  if (fs.existsSync(isolation.worktreePath)) {
    await git.worktreeRemove(isolation.repoRoot, isolation.worktreePath).catch(() => {});
  }
  invalidateGitWorktreeCache(isolation.worktreePath);
  await runGitRaw(isolation.repoRoot, ["branch", "-D", isolation.branch]).catch(() => {});
}

export async function applyAgentIsolation(options: {
  readonly git: GitService;
  readonly record: AgentRecord;
  readonly configStore?: MiraConfigStore;
  readonly applyOptions?: AgentIsolationApplyOptions;
}): Promise<AgentIsolationActionResult> {
  if (!isAgentIsolationInfo(options.record.isolation)) {
    throw new Error(`Agent "${options.record.id}" does not have an isolated worktree.`);
  }
  let info = options.record.isolation;

  if (info.status === "applied") {
    return {
      ok: true,
      action: "apply",
      agentId: options.record.id,
      isolation: info,
      message: "Isolation patch was already applied.",
    };
  }
  if (info.status === "discarded") {
    throw new Error(`Agent "${options.record.id}" isolation was already discarded.`);
  }

  // Refresh patch if worktree still exists and patch hasn't been written yet
  if ((!info.patchPath || !fs.existsSync(info.patchPath)) && fs.existsSync(info.worktreePath)) {
    const captured = await captureWorktreeDiff(info);
    const patchesDir = defaultPatchesDir(options.configStore);
    fs.mkdirSync(patchesDir, { recursive: true });
    const patchPath = path.join(patchesDir, `${options.record.id}.patch`);
    fs.writeFileSync(patchPath, captured.patch, "utf8");
    info = {
      ...info,
      diffBaseCommit: captured.diffBaseCommit,
      headDiverged: captured.headDiverged,
      ...(captured.headDivergedReason
        ? { headDivergedReason: captured.headDivergedReason }
        : {}),
      patchPath,
      changedFiles: captured.changedFiles,
      linesAdded: captured.linesAdded,
      linesRemoved: captured.linesRemoved,
      patchSummary: `${captured.changedFiles.length} file(s), +${captured.linesAdded}/-${captured.linesRemoved}`,
    };
  }

  const res = await applyPatchToRepo(options.git, info, options.applyOptions);
  return {
    ok: res.ok,
    action: "apply",
    agentId: options.record.id,
    isolation: res.isolation,
    message: res.message,
    ...(res.recoveryHint ? { recoveryHint: res.recoveryHint } : {}),
  };
}

export async function discardAgentIsolation(options: {
  readonly git: GitService;
  readonly record: AgentRecord;
}): Promise<AgentIsolationActionResult> {
  if (!isAgentIsolationInfo(options.record.isolation)) {
    throw new Error(`Agent "${options.record.id}" does not have an isolated worktree.`);
  }
  const info = options.record.isolation;
  await cleanupWorktreeAndBranch(options.git, info);
  if (info.patchPath && fs.existsSync(info.patchPath)) {
    try {
      fs.unlinkSync(info.patchPath);
    } catch {
      // ignore
    }
  }
  const discarded: AgentIsolationInfo = {
    ...info,
    status: "discarded",
    error: undefined,
  };
  return {
    ok: true,
    action: "discard",
    agentId: options.record.id,
    isolation: discarded,
    message: `Discarded isolated worktree (${info.worktreePath}) and branch ${info.branch}.`,
  };
}

/**
 * Saves every change in an isolated worktree that is about to be removed (commits on its
 * branch plus uncommitted/untracked files) to `<patches>/<agentId>-discarded-<ts>.patch`
 * Returns the patch path, or `undefined` when there is nothing to save.
 */
export async function snapshotWorktreeBeforeRemoval(options: {
  readonly record: AgentRecord;
  readonly configStore?: MiraConfigStore;
  readonly now?: number;
}): Promise<string | undefined> {
  if (!isAgentIsolationInfo(options.record.isolation)) return undefined;
  const captured = await captureWorktreeDiff(options.record.isolation);
  if (!captured.patch.trim()) return undefined;
  const patchesDir = defaultPatchesDir(options.configStore);
  fs.mkdirSync(patchesDir, { recursive: true });
  const patchPath = path.join(
    patchesDir,
    `${options.record.id}-discarded-${options.now ?? Date.now()}.patch`,
  );
  fs.writeFileSync(patchPath, captured.patch, "utf8");
  return patchPath;
}

/**
 * Checks whether an isolated worktree currently has uncommitted files, new commits
 * relative to `baseCommit`, or a renamed branch since its record was last settled.
 */
export async function inspectLiveWorktreeMutation(
  isolation: AgentIsolationInfo,
): Promise<{ readonly mutated: boolean; readonly branchRenamed: boolean }> {
  if (!fs.existsSync(isolation.worktreePath)) {
    return { mutated: false, branchRenamed: false };
  }
  const [statusRes, headRes, branchRes] = await Promise.all([
    runGitRaw(isolation.worktreePath, ["status", "--porcelain"]),
    runGitRaw(isolation.worktreePath, ["rev-parse", "HEAD"]),
    runGitRaw(isolation.worktreePath, ["symbolic-ref", "--short", "-q", "HEAD"]),
  ]);
  const currentBranch = branchRes.ok ? branchRes.stdout.trim() : "";
  const branchRenamed =
    currentBranch.length > 0 && currentBranch !== isolation.branch;
  const headMoved =
    headRes.ok &&
    Boolean(isolation.baseCommit) &&
    isolation.baseCommit !== "HEAD" &&
    headRes.stdout.trim() !== isolation.baseCommit;
  const dirty = statusRes.ok && statusRes.stdout.trim().length > 0;
  return {
    mutated: branchRenamed || headMoved || dirty,
    branchRenamed,
  };
}

/** True when `candidate` is `root` itself or a path below it. */
export function isSameOrInsidePath(candidate: string, root: string): boolean {
  return isPathInsideRoot(candidate, root);
}

// ---------------------------------------------------------------------------
// Boundary enforcement & strict main-checkout protection hook (T8)
// ---------------------------------------------------------------------------

function tryCanonicalizePath(absPath: string): string {
  const resolved = path.resolve(absPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const trailing: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      trailing.push(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync(cur);
        return path.join(realAncestor, ...trailing.reverse());
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function normalizePathForBoundary(p: string): string {
  const canonical = tryCanonicalizePath(p);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const normRoot = normalizePathForBoundary(rootDir);
  const normTarget = normalizePathForBoundary(candidatePath);
  const rel = path.relative(normRoot, normTarget);
  return (
    rel === "" ||
    (!path.isAbsolute(rel) &&
      rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith("../"))
  );
}

/**
 * Segment-aware check for whether a shell command or code snippet references
 * `targetRoot` (itself or a descendant path), avoiding false positives on
 * sibling directories that share a name prefix (e.g. `demo` vs `demo-worktrees`).
 */
function textReferencesPath(text: string, targetRoot: string): boolean {
  if (!text || !targetRoot) return false;
  const rawNeedles = new Set<string>();
  const resolved = path.resolve(targetRoot);
  rawNeedles.add(resolved);
  const canonical = tryCanonicalizePath(resolved);
  rawNeedles.add(canonical);
  if (process.platform === "win32") {
    rawNeedles.add(resolved.replace(/\\/g, "/"));
    rawNeedles.add(canonical.replace(/\\/g, "/"));
  }
  const haystack = process.platform === "win32" ? text.toLowerCase() : text;
  const prevInvalidRe = /[A-Za-z0-9._\-/\\]/;
  const nextSameSegmentRe = /[A-Za-z0-9._-]/;

  for (const rawNeedle of rawNeedles) {
    const trimmed =
      rawNeedle.length > 1 ? rawNeedle.replace(/[/\\]+$/, "") : rawNeedle;
    if (!trimmed) continue;
    const needle =
      process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    const endsWithSep = needle.endsWith("/") || needle.endsWith("\\");
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, from);
      if (idx === -1) break;
      const prevChar = idx > 0 ? haystack[idx - 1]! : "";
      const nextChar =
        idx + needle.length < haystack.length
          ? haystack[idx + needle.length]!
          : "";
      const prevOk = !prevChar || !prevInvalidRe.test(prevChar);
      const nextOk =
        endsWithSep || !nextChar || !nextSameSegmentRe.test(nextChar);
      if (prevOk && nextOk) {
        return true;
      }
      from = idx + 1;
    }
  }
  return false;
}

const INTERNAL_URL_WRITE_RE =
  /^(?:agent|history|proc|team|local|session|skill|mcp):\/\//i;

export function extractTargetPathsFromToolArgs(
  toolName: string,
  args: Readonly<Record<string, unknown>> | undefined,
  cwd: string,
): readonly string[] {
  if (!args) return [];
  if (toolName === "edit") {
    return extractEditTargetPaths(args, cwd);
  }
  if (toolName === "ast_edit") {
    if (args.apply === false) return [];
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (rawPath && INTERNAL_URL_WRITE_RE.test(rawPath)) return [];
    return [path.resolve(cwd, rawPath || ".")];
  }
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath || INTERNAL_URL_WRITE_RE.test(rawPath)) return [];
  return [path.resolve(cwd, rawPath)];
}

const GIT_ENTRY_CACHE_TTL_MS = 5_000;
const gitEntryKindCache = new Map<
  string,
  { readonly kind: "file" | "dir"; readonly at: number }
>();

export function invalidateGitWorktreeCache(worktreePath?: string): void {
  if (!worktreePath) {
    gitEntryKindCache.clear();
    return;
  }
  const resolved = path.resolve(worktreePath);
  gitEntryKindCache.delete(resolved);
  const prefix = `${resolved}${path.sep}`;
  for (const key of gitEntryKindCache.keys()) {
    if (key.startsWith(prefix)) {
      gitEntryKindCache.delete(key);
    }
  }
}

/**
 * Locate the nearest enclosing git checkout for `targetPath`, distinguishing
 * a main repository checkout (`.git` directory) from a linked worktree (`.git` file).
 */
export function findGitCheckoutInfo(
  targetPath: string,
): { readonly root: string; readonly kind: "main" | "linked" } | undefined {
  let cur = path.resolve(targetPath);
  const now = Date.now();
  for (let depth = 0; depth < 40; depth++) {
    const cached = gitEntryKindCache.get(cur);
    if (cached && now - cached.at < GIT_ENTRY_CACHE_TTL_MS) {
      return {
        root: cur,
        kind: cached.kind === "file" ? "linked" : "main",
      };
    }
    try {
      const gitEntry = path.join(cur, ".git");
      if (fs.existsSync(gitEntry)) {
        const stat = fs.statSync(gitEntry);
        const kind: "file" | "dir" = stat.isFile() ? "file" : "dir";
        if (gitEntryKindCache.size >= 512) {
          const oldest = gitEntryKindCache.keys().next().value;
          if (oldest !== undefined) gitEntryKindCache.delete(oldest);
        }
        gitEntryKindCache.set(cur, { kind, at: now });
        return {
          root: cur,
          kind: kind === "file" ? "linked" : "main",
        };
      }
    } catch {
      // Directory may not exist yet (e.g. creating a new file in an existing checkout); walk up.
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/**
 * If `targetPath` resides inside a linked `git worktree` (whose checkout root
 * contains a `.git` *file* pointing at `gitdir: ...`, rather than a `.git` directory),
 * returns that worktree checkout root directory; otherwise `undefined`.
 */
export function findLinkedGitWorktreeRoot(targetPath: string): string | undefined {
  const info = findGitCheckoutInfo(targetPath);
  return info?.kind === "linked" ? info.root : undefined;
}

function expandUserPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  if (trimmed.startsWith("$TMPDIR/")) {
    return path.join(os.tmpdir(), trimmed.slice("$TMPDIR/".length));
  }
  if (trimmed.startsWith("${TMPDIR}/")) {
    return path.join(os.tmpdir(), trimmed.slice("${TMPDIR}/".length));
  }
  return trimmed;
}

function isNonRepoTempPath(targetPath: string): boolean {
  const resolved = path.resolve(expandUserPath(targetPath));
  const home = os.homedir();
  const tempRoots = [
    os.tmpdir(),
    // POSIX temp directories; on Windows these would name ordinary folders on the current drive.
    ...(process.platform === "win32" ? [] : ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]),
    path.join(home, ".mira", "tmp"),
    path.join(home, ".mira-dev", "tmp"),
    path.join(home, ".cache"),
  ];
  const insideTemp = tempRoots.some(
    (root) => root && isPathInsideRoot(resolved, root),
  );
  if (!insideTemp) return false;
  return findGitCheckoutInfo(resolved) === undefined;
}

function isTargetStrictlyInsideExternalWorktree(
  targetPath: string,
  mainCheckoutDir: string,
): boolean {
  if (isPathInsideRoot(targetPath, mainCheckoutDir)) {
    return false;
  }
  const wtRoot = findLinkedGitWorktreeRoot(targetPath);
  if (!wtRoot) return false;
  return !isPathInsideRoot(wtRoot, mainCheckoutDir);
}

function isStrictMainCheckout(
  cwd: string,
  configStore?: MiraConfigStore,
): boolean {
  const candidates = new Set<string>([path.resolve(cwd)]);
  try {
    candidates.add(fs.realpathSync(cwd));
  } catch {
    // ignore realpath errors
  }

  // 1. Check MiraConfigStore projects.<repoRoot>.strictMainCheckout directly
  if (configStore) {
    const stored = configStore.read();
    if (stored.projects) {
      for (const key of candidates) {
        const entry = stored.projects[key];
        if (entry?.strictMainCheckout === true) {
          return true;
        }
      }
    }
  }

  // 2. Check layered raw config (supports project .mira/config.yml, config.local.yml, and legacy keys)
  const raw = loadLayeredRawConfig(configStore, cwd);
  const gitSection = raw.git as Record<string, unknown> | undefined;
  if (
    gitSection?.strictMainCheckout === true ||
    raw.strictMainCheckout === true
  ) {
    return true;
  }
  const checkoutIsolation =
    gitSection?.checkoutIsolation ??
    gitSection?.strictCheckout ??
    raw.checkoutIsolation;
  if (checkoutIsolation === true || checkoutIsolation === "strict") {
    return true;
  }
  // Check project-level strict flag in ~/.mira/config.yml projects.<cwd>
  const projects = raw.projects as Record<string, Record<string, unknown>> | undefined;
  if (projects) {
    for (const key of candidates) {
      const entry = projects[key];
      if (
        entry &&
        (entry.strictMainCheckout === true ||
          entry.strict === true ||
          entry.checkoutIsolation === "strict")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isMainGitCheckoutDir(cwd: string): boolean {
  // In a git worktree, `.git` is a file (`gitdir: ...`), whereas in the main checkout `.git` is a directory.
  try {
    const gitEntry = path.join(cwd, ".git");
    if (!fs.existsSync(gitEntry)) return false;
    return fs.statSync(gitEntry).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Decide whether a dispatched subagent should be isolated automatically.
 *
 * When the dispatch cwd is the main git checkout of a repository that has strict
 * main-checkout protection enabled, a non read-only subagent would be blocked on its
 * very first write. Unless the caller explicitly opted out with `isolated: false`,
 * such dispatches are upgraded to `isolated: true` up front.
 */
/** True when `worktreeRoot` is an ephemeral subagent auto-isolation directory (`mira-agent-*`). */
export function isEphemeralAgentWorktreeDir(worktreeRoot: string): boolean {
  return /^mira-agent-[a-z0-9._-]+$/i.test(path.basename(worktreeRoot));
}

export function resolveReferencedExternalLinkedWorktree(
  text: string | undefined,
  mainCheckoutDir: string,
): string | undefined {
  if (!text) return undefined;
  const home = os.homedir();
  const matches = text.match(/(?:~\/|\/)[A-Za-z0-9._\-/~]+/g);
  if (!matches) return undefined;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)'"`]+$/g, "");
    const expanded = cleaned.startsWith("~/")
      ? path.join(home, cleaned.slice(2))
      : cleaned;
    if (isPathInsideRoot(expanded, mainCheckoutDir)) continue;
    const wtRoot = findLinkedGitWorktreeRoot(expanded);
    if (
      wtRoot &&
      !isPathInsideRoot(wtRoot, mainCheckoutDir) &&
      !isEphemeralAgentWorktreeDir(wtRoot)
    ) {
      return wtRoot;
    }
  }
  return undefined;
}

function referencesExternalLinkedWorktree(
  text: string | undefined,
  mainCheckoutDir: string,
): boolean {
  return Boolean(resolveReferencedExternalLinkedWorktree(text, mainCheckoutDir));
}

export function shouldAutoIsolateDispatch(options: {
  readonly cwd: string;
  readonly readOnly: boolean;
  readonly isolated?: boolean;
  readonly teamModeOn?: boolean;
  readonly configStore?: MiraConfigStore;
  readonly taskText?: string;
  readonly contextText?: string;
}): boolean {
  if (options.isolated !== undefined) return false;
  if (options.readOnly) return false;
  if (options.teamModeOn === true) {
    return Boolean(findGitCheckoutInfo(options.cwd));
  }
  if (
    !isMainGitCheckoutDir(options.cwd) ||
    !isStrictMainCheckout(options.cwd, options.configStore)
  ) {
    return false;
  }
  if (
    referencesExternalLinkedWorktree(options.taskText, options.cwd) ||
    referencesExternalLinkedWorktree(options.contextText, options.cwd)
  ) {
    return false;
  }
  return true;
}

const BLOCKED_SNIPPET_MAX_CHARS = 80;

/** Single-line, truncated summary of the blocked tool call for error messages. */
export function summarizeBlockedToolCall(
  toolName: string,
  args: Readonly<Record<string, unknown>> | undefined,
  fallback?: string,
): string {
  let raw = "";
  if (toolName === "bash") {
    raw = typeof args?.command === "string" ? args.command : fallback ?? "";
  } else if (toolName === "eval") {
    raw =
      typeof args?.code === "string"
        ? args.code
        : typeof args?.script === "string"
          ? args.script
          : fallback ?? "";
  } else if (typeof args?.path === "string" && args.path.trim()) {
    raw = args.path;
  } else if (typeof args?.patch === "string") {
    raw = args.patch.split("\n", 1)[0] ?? "";
  } else {
    raw = fallback ?? "";
  }
  const oneLine = raw.replace(/\s+/g, " ").trim();
  const body =
    oneLine.length > BLOCKED_SNIPPET_MAX_CHARS
      ? `${oneLine.slice(0, BLOCKED_SNIPPET_MAX_CHARS - 1)}…`
      : oneLine;
  return body ? `${toolName}: ${body}` : toolName;
}

function resolveProjectWorktreeHintDir(
  mainRepoRoot: string,
  configStore?: MiraConfigStore,
): string {
  const cfg = configStore?.read() ?? {};
  const globalRaw = cfg.worktreeDir?.trim();
  const baseDir = globalRaw
    ? globalRaw.startsWith("~/")
      ? path.join(os.homedir(), globalRaw.slice(2))
      : path.resolve(os.homedir(), globalRaw)
    : resolveDefaultWorktreeDir();
  const slug = sanitizeBranchPart(path.basename(mainRepoRoot) || "project");
  return path.join(baseDir, slug);
}

function formatMainCheckoutWriteBlock(options: {
  readonly isEn: boolean;
  readonly mainRepoRoot: string;
  readonly expectedDir?: string;
  readonly fallbackWorktreeDir: string;
  readonly isStrict: boolean;
  readonly agentName: string;
  readonly action: "write" | "bash" | "eval";
  readonly snippet: string;
  readonly hitCount: number;
}): string {
  const {
    isEn,
    mainRepoRoot,
    expectedDir,
    fallbackWorktreeDir,
    isStrict,
    agentName,
    action,
    snippet,
    hitCount,
  } = options;
  const what = isEn
    ? action === "write"
      ? "cannot write directly to the main checkout"
      : action === "bash"
        ? "cannot run mutating bash commands on the main checkout"
        : "cannot mutate the main checkout via eval"
    : action === "write"
      ? "禁止直接写入仓库主检出"
      : action === "bash"
        ? "禁止在仓库主检出执行修改类 bash 命令"
        : "禁止通过 eval 修改仓库主检出";
  const strictPrefixEn = isStrict
    ? `Repository "${mainRepoRoot}" has strict main-checkout protection enabled. `
    : "";
  const targetAdviceEn = expectedDir
    ? `Write to "${expectedDir}" instead (or ask the lead session to re-dispatch with \`isolated: true\`).`
    : `Write to an isolated worktree under "${fallbackWorktreeDir}" instead (the lead session should re-dispatch this task with \`isolated: true\`; otherwise limit yourself to read-only operations).`;
  const targetAdviceZh = expectedDir
    ? `应写到「${expectedDir}」（或请主会话以 \`isolated: true\` 重新派发）。`
    : `应写到独立工作副本目录「${fallbackWorktreeDir}」（请主会话以 \`isolated: true\` 重新派发此任务；否则只做只读操作）。`;
  const base = isEn
    ? `${strictPrefixEn}Subagent "${agentName}" ${what} "${mainRepoRoot}" (blocked: \`${snippet}\`). ${targetAdviceEn}`
    : `队员「${agentName}」${what}「${mainRepoRoot}」（被拦截：\`${snippet}\`）；${targetAdviceZh}`;
  if (hitCount < 2) return base;
  return isEn
    ? `${base} Blocked repeatedly (${hitCount} times): stop all write attempts now and report back to the lead session.`
    : `${base} 已重复拦截 ${hitCount} 次，请立即停止写操作并向主会话汇报。`;
}

const WRITE_TOOL_NAMES = new Set(["write", "edit", "ast_edit"]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  "show",
  "log",
  "diff",
  "status",
  "rev-parse",
  "rev-list",
  "merge-base",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "cat-file",
  "blame",
  "annotate",
  "shortlog",
  "describe",
  "name-rev",
  "for-each-ref",
  "show-ref",
  "symbolic-ref",
  "check-ignore",
  "check-attr",
  "grep",
  "diff-tree",
  "diff-index",
  "diff-files",
  "whatchanged",
  "count-objects",
  "verify-commit",
  "verify-tag",
  "version",
  "help",
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
  "commit",
  "add",
  "checkout",
  "switch",
  "restore",
  "reset",
  "clean",
  "apply",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "rm",
  "mv",
  "am",
  "pull",
  "init",
  "clone",
  "gc",
  "prune",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

const MUTATING_SIMPLE_COMMANDS = new Set([
  "rm",
  "mv",
  "cp",
  "tee",
  "touch",
  "mkdir",
  "rmdir",
  "chmod",
  "chown",
  "ln",
  "dd",
  "truncate",
]);

const SHELL_WRAPPER_COMMANDS = new Set(["env", "command", "time", "nohup"]);

/** Split a shell command into clauses on `&&`, `||`, `;`, `|`, and newlines while respecting quotes. */
function splitShellClauses(cmd: string): string[] {
  const clauses: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    const next = i + 1 < cmd.length ? cmd[i + 1]! : "";
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && next) {
        cur += next;
        i++;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && next) {
      cur += ch + next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      cur += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      cur += ch;
      continue;
    }
    if (parenDepth === 0) {
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (cur.trim()) clauses.push(cur.trim());
        cur = "";
        i++;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n") {
        if (cur.trim()) clauses.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) clauses.push(cur.trim());
  return clauses;
}

/** Tokenize a single shell clause respecting single/double quotes and backslash escapes. */
function tokenizeShellClause(clause: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i]!;
    const next = i + 1 < clause.length ? clause[i + 1]! : "";
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && next) {
        cur += next;
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\\" && next) {
      cur += next;
      hasToken = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

/**
 * Extract file redirect targets (`>`, `>>`, `1>`, `2>`, `&>`, `>|`) from a single
 * shell clause while ignoring quoted text, fd redirects (`>&1`, `2>&1`), and `/dev/*`.
 */
function extractClauseRedirects(clause: string): {
  readonly targets: readonly string[];
  readonly withoutRedirects: string;
} {
  const targets: string[] = [];
  let out = "";
  let quote: "'" | '"' | null = null;
  let i = 0;

  const readUnquotedTarget = (start: number): { target: string; nextIdx: number } => {
    let idx = start;
    while (idx < clause.length && /\s/.test(clause[idx]!)) idx++;
    let target = "";
    let q: "'" | '"' | null = null;
    while (idx < clause.length) {
      const c = clause[idx]!;
      const n = idx + 1 < clause.length ? clause[idx + 1]! : "";
      if (q === "'") {
        if (c === "'") q = null;
        else target += c;
        idx++;
        continue;
      }
      if (q === '"') {
        if (c === "\\" && n) {
          target += n;
          idx += 2;
        } else if (c === '"') {
          q = null;
          idx++;
        } else {
          target += c;
          idx++;
        }
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        idx++;
        continue;
      }
      if (c === "\\" && n) {
        target += n;
        idx += 2;
        continue;
      }
      if (/[\s;|&<>]/.test(c)) break;
      target += c;
      idx++;
    }
    return { target: target.trim(), nextIdx: idx };
  };

  while (i < clause.length) {
    const ch = clause[i]!;
    const next = i + 1 < clause.length ? clause[i + 1]! : "";
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (ch === "\\" && next) {
        out += next;
        i += 2;
      } else {
        if (ch === '"') quote = null;
        i++;
      }
      continue;
    }
    if (ch === "\\" && next) {
      out += ch + next;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    // Detect optional fd/ampersand prefix before `>` (e.g. `2>`, `1>>`, `&>`, `>`, `>>`, `>|`)
    const isPrefixChar = (ch === "&" || (ch >= "0" && ch <= "9")) && next === ">";
    const isBoundary =
      i === 0 || /[\s;|&(]/.test(clause[i - 1]!);
    if ((isPrefixChar && isBoundary) || ch === ">") {
      let opEnd = isPrefixChar ? i + 2 : i + 1;
      if (opEnd < clause.length && (clause[opEnd] === ">" || clause[opEnd] === "|")) {
        opEnd++;
      }
      // Handle fd duplication like `>&1`, `2>&1`, `>&-`
      if (opEnd < clause.length && clause[opEnd] === "&") {
        opEnd++;
        while (opEnd < clause.length && !/[\s;|&<>]/.test(clause[opEnd]!)) {
          opEnd++;
        }
        out += " ";
        i = opEnd;
        continue;
      }
      const { target, nextIdx } = readUnquotedTarget(opEnd);
      if (
        target &&
        !target.startsWith("&") &&
        target !== "/dev/null" &&
        !target.startsWith("/dev/")
      ) {
        targets.push(target);
      }
      out += " ";
      i = nextIdx;
      continue;
    }

    out += ch;
    i++;
  }
  return { targets, withoutRedirects: out.trim() };
}

/** Extract unquoted `$(...)` and backtick command substitutions for conservative mutation checks. */
function extractCommandSubstitutions(clause: string): string[] {
  const subs: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i]!;
    const next = i + 1 < clause.length ? clause[i + 1]! : "";
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && next) {
      i++;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === "'" && !quote) {
      quote = "'";
      continue;
    }
    if (ch === "$" && next === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < clause.length && depth > 0) {
        if (clause[j] === "(") depth++;
        else if (clause[j] === ")") depth--;
        j++;
      }
      const inner = clause.slice(i + 2, j - 1).trim();
      if (inner) subs.push(inner);
      i = j - 1;
      continue;
    }
    if (ch === "`") {
      const end = clause.indexOf("`", i + 1);
      if (end > i + 1) {
        const inner = clause.slice(i + 1, end).trim();
        if (inner) subs.push(inner);
        i = end;
      }
    }
  }
  return subs;
}

function isGitCommandMutating(args: readonly string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const tok = args[idx]!;
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  const sub = (args[idx] ?? "").toLowerCase();
  if (!sub) return false;
  if (READONLY_GIT_SUBCOMMANDS.has(sub)) return false;
  if (MUTATING_GIT_SUBCOMMANDS.has(sub)) return true;

  const rest = args.slice(idx + 1);
  if (sub === "branch") {
    const hasMutatingFlag = rest.some(
      (t) =>
        t === "-d" ||
        t === "-D" ||
        t === "-m" ||
        t === "-M" ||
        t === "-c" ||
        t === "-C" ||
        t === "--delete" ||
        t === "--move" ||
        t === "--copy" ||
        t === "--unset-upstream" ||
        t === "--edit-description" ||
        t.startsWith("--set-upstream-to"),
    );
    if (hasMutatingFlag) return true;
    const hasReadOnlyFlag = rest.some(
      (t) =>
        t === "--list" ||
        t === "-l" ||
        t === "-a" ||
        t === "--all" ||
        t === "-r" ||
        t === "--remotes" ||
        t === "--show-current" ||
        t === "-v" ||
        t === "-vv" ||
        t === "--contains" ||
        t === "--no-contains" ||
        t === "--merged" ||
        t === "--no-merged",
    );
    if (hasReadOnlyFlag) return false;
    const positionals = rest.filter((t) => !t.startsWith("-"));
    return positionals.length > 0;
  }
  if (sub === "tag") {
    const hasMutatingFlag = rest.some(
      (t) =>
        t === "-d" ||
        t === "--delete" ||
        t === "-a" ||
        t === "-s" ||
        t === "-f" ||
        t === "--force",
    );
    if (hasMutatingFlag) return true;
    const hasReadOnlyFlag = rest.some(
      (t) => t === "-l" || t === "--list" || t === "-v" || t === "--verify",
    );
    if (hasReadOnlyFlag) return false;
    const positionals = rest.filter((t) => !t.startsWith("-"));
    return positionals.length > 0;
  }
  if (sub === "stash") {
    const action = (rest.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
    return action !== "list" && action !== "show";
  }
  if (sub === "worktree") {
    const action = (rest.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
    return action !== "list";
  }
  if (sub === "reflog") {
    const action = (rest.find((t) => !t.startsWith("-")) ?? "show").toLowerCase();
    return action === "expire" || action === "delete";
  }
  if (sub === "remote") {
    const action = (rest.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
    return Boolean(action && action !== "show" && action !== "get-url");
  }
  if (sub === "config") {
    return !rest.some(
      (t) =>
        t === "--get" ||
        t === "--get-all" ||
        t === "--get-regexp" ||
        t === "--list" ||
        t === "-l" ||
        t === "--show-origin",
    );
  }
  return false;
}

function isClauseMutating(clauseWithoutRedirects: string): boolean {
  const trimmed = clauseWithoutRedirects.trim();
  if (!trimmed) return false;

  // Check command substitutions inside the clause first
  for (const sub of extractCommandSubstitutions(trimmed)) {
    if (isBashCommandMutating(sub)) return true;
  }

  const tokens = tokenizeShellClause(trimmed);
  let idx = 0;
  // Skip leading env assignments (FOO=bar) and simple wrappers (env, command, time, nohup)
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    if (SHELL_WRAPPER_COMMANDS.has(path.basename(tok).toLowerCase())) {
      idx++;
      continue;
    }
    break;
  }
  const rawCmd = tokens[idx];
  if (!rawCmd) return false;
  const cmdName = path.basename(rawCmd).toLowerCase();
  const args = tokens.slice(idx + 1);

  if (cmdName === "git") {
    return isGitCommandMutating(args);
  }
  if (cmdName === "gh") {
    const positionals = args.filter((a) => !a.startsWith("-"));
    const group = (positionals[0] ?? "").toLowerCase();
    const action = (positionals[1] ?? "").toLowerCase();
    return (
      (group === "pr" && action === "checkout") ||
      (group === "repo" && action === "clone") ||
      (group === "gist" && action === "clone") ||
      ((group === "release" || group === "run") && action === "download")
    );
  }
  if (MUTATING_SIMPLE_COMMANDS.has(cmdName)) {
    return true;
  }
  if (cmdName === "sed") {
    return args.some((a) => a === "-i" || a.startsWith("-i") || a.startsWith("--in-place"));
  }
  if (cmdName === "perl") {
    return args.some((a) => /^-[a-z]*i/i.test(a));
  }
  if (cmdName === "npm") {
    const sub = (args.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    return sub === "install" || sub === "i" || sub === "ci" || sub === "uninstall";
  }
  if (cmdName === "bun") {
    const sub = (args.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    return sub === "add" || sub === "install" || sub === "i" || sub === "remove";
  }
  if (cmdName === "find") {
    return args.some((a) =>
      /^-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)$/.test(a),
    );
  }
  if (cmdName === "xargs") {
    const invoked = args.find((a) => !a.startsWith("-"));
    if (!invoked) return false;
    const base = path.basename(invoked).toLowerCase();
    return (
      MUTATING_SIMPLE_COMMANDS.has(base) ||
      base === "sed" ||
      base === "git" ||
      base === "sh" ||
      base === "bash" ||
      base === "zsh" ||
      base === "node" ||
      base === "python" ||
      base === "python3" ||
      base === "perl"
    );
  }
  return false;
}

function isBashCommandMutating(cmd: string): boolean {
  for (const clause of splitShellClauses(cmd)) {
    const { targets, withoutRedirects } = extractClauseRedirects(clause);
    if (targets.length > 0) return true;
    if (isClauseMutating(withoutRedirects)) return true;
  }
  return false;
}

function resolveClauseGitC(clauseWithoutRedirects: string, fallbackCwd: string): string {
  const tokens = tokenizeShellClause(clauseWithoutRedirects);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || SHELL_WRAPPER_COMMANDS.has(path.basename(tok).toLowerCase())) {
      idx++;
      continue;
    }
    break;
  }
  if (path.basename(tokens[idx] ?? "").toLowerCase() !== "git") {
    return fallbackCwd;
  }
  let cur = fallbackCwd;
  for (let i = idx + 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "-C" && i + 1 < tokens.length) {
      cur = path.resolve(cur, expandUserPath(tokens[i + 1]!));
      i++;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      i++;
      continue;
    }
    if (!tok.startsWith("-")) break;
  }
  return cur;
}

function extractCdTarget(clauseWithoutRedirects: string): string | undefined {
  const tokens = tokenizeShellClause(clauseWithoutRedirects);
  if (tokens.length >= 2 && tokens[0] === "cd") {
    const target = tokens[1]!;
    if (target && target !== "-" && !target.startsWith("-")) {
      return expandUserPath(target);
    }
  }
  return undefined;
}

const EVAL_FS_MUTATION_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|rmdir|renameSync|rename|copyFileSync|copyFile|mkdirSync|mkdir|chmodSync|chmod|chownSync|chown|truncateSync|truncate|createWriteStream|outputFile|outputFileSync|write_text|write_bytes)\s*\(|\bBun\.write\s*\(|\bopen\s*\([^)]*['"`][wax+]|(?:fs\.promises|fsp)\s*\.\s*(?:writeFile|appendFile|unlink|rm|rmdir|rename|copyFile|mkdir|chmod|chown|truncate)\s*\(/i;

const EVAL_SHELL_CALL_RE =
  /\b(?:sh|exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(|\bBun\.spawn(?:Sync)?\s*\(|(?:^|[^\w$])\$\s*`/i;

function extractStringLiteralsFromCode(code: string): readonly string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`/g;
  let m: RegExpExecArray | null = re.exec(code);
  while (m) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val) out.push(val);
    m = re.exec(code);
  }
  return out;
}

function extractShellCallArgsFromCode(code: string): readonly string[] {
  const out: string[] = [];
  const re =
    /\b(?:sh|exec|execSync|execFile|execFileSync)\s*\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/g;
  let m: RegExpExecArray | null = re.exec(code);
  while (m) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val) out.push(shellAnalysis(val).text);
    m = re.exec(code);
  }
  const tplRe = /(?:^|[^\w$])\$\s*`((?:\\.|[^`\\])*)`/g;
  let tm: RegExpExecArray | null = tplRe.exec(code);
  while (tm) {
    const val = (tm[1] ?? "").trim();
    if (val) out.push(shellAnalysis(val).text);
    tm = tplRe.exec(code);
  }
  return out;
}

function extractBashCandidatePaths(cmd: string): readonly string[] {
  const paths: string[] = [];
  // Redirect targets: > file, >> file
  const redirRe = />>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&<>]+))/g;
  let m: RegExpExecArray | null = redirRe.exec(cmd);
  while (m) {
    const p = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (p && !p.startsWith("&") && p !== "/dev/null") paths.push(p);
    m = redirRe.exec(cmd);
  }
  // cd targets and git -C targets
  const cdRe = /\b(?:cd|git\s+-C)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g;
  let cm: RegExpExecArray | null = cdRe.exec(cmd);
  while (cm) {
    const p = (cm[1] ?? cm[2] ?? cm[3] ?? "").trim();
    if (p) paths.push(p);
    cm = cdRe.exec(cmd);
  }
  // File operands of mutating commands (rm/mv/cp/tee/touch/mkdir/sed -i)
  const tokens = cmd.match(/"[^"]*"|'[^']*'|[^\s;|&]+/g) ?? [];
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^["']|["']$/g, "");
    if (!tok || tok.startsWith("-")) continue;
    if (tok.includes("/") || tok.startsWith("..")) {
      paths.push(tok);
    }
  }
  return paths;
}

function stripCommandWrappers(tokens: readonly string[]): {
  readonly cmdName: string;
  readonly args: readonly string[];
} {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    if (SHELL_WRAPPER_COMMANDS.has(path.basename(tok).toLowerCase())) {
      idx++;
      continue;
    }
    break;
  }
  const rawCmd = tokens[idx];
  if (!rawCmd) return { cmdName: "", args: [] };
  return {
    cmdName: path.basename(rawCmd).toLowerCase(),
    args: tokens.slice(idx + 1),
  };
}

function collectPositionals(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
): { readonly positionals: readonly string[]; readonly targetDirs: readonly string[] } {
  const positionals: string[] = [];
  const targetDirs: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok !== "-") {
      if (tok === "-t" || tok === "--target-directory") {
        if (i + 1 < args.length) {
          targetDirs.push(args[i + 1]!);
          i++;
        }
        continue;
      }
      if (tok.startsWith("--target-directory=")) {
        const val = tok.slice("--target-directory=".length).trim();
        if (val) targetDirs.push(val);
        continue;
      }
      if (valueFlags.has(tok) && i + 1 < args.length) {
        i++;
        continue;
      }
      continue;
    }
    positionals.push(tok);
  }
  return { positionals, targetDirs };
}

/**
 * Extracts only the paths that a single mutating shell clause will actually write,
 * modify, delete, or move — avoiding false positives on read-only operands (such as
 * `cp <external-src> <local-dst>`, `git commit -m "fix /a/b"`, `git apply /tmp/x.patch`,
 * or `sed -i 's|/a|/b|g' local.txt`).
 */
function extractClauseWriteTargets(clauseWithoutRedirects: string): {
  readonly targets: readonly string[];
  readonly usedFallback: boolean;
} {
  const trimmed = clauseWithoutRedirects.trim();
  if (!trimmed) return { targets: [], usedFallback: false };

  const targets: string[] = [];
  let usedFallback = false;

  // Inspect command substitutions inside the clause recursively.
  for (const sub of extractCommandSubstitutions(trimmed)) {
    if (isBashCommandMutating(sub)) {
      for (const subClause of splitShellClauses(sub)) {
        const { targets: subRedirs, withoutRedirects: subBody } =
          extractClauseRedirects(subClause);
        targets.push(...subRedirs);
        if (isClauseMutating(subBody)) {
          const nested = extractClauseWriteTargets(subBody);
          targets.push(...nested.targets);
          if (nested.usedFallback) usedFallback = true;
        }
      }
    }
  }

  const tokens = tokenizeShellClause(trimmed);
  const { cmdName, args } = stripCommandWrappers(tokens);
  if (!cmdName) return { targets, usedFallback };

  if (cmdName === "git") {
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if ((tok === "--git-dir" || tok === "--work-tree") && idx + 1 < args.length) {
        targets.push(args[idx + 1]!);
        idx += 2;
        continue;
      }
      if (tok.startsWith("--git-dir=")) {
        const val = tok.slice("--git-dir=".length).trim();
        if (val) targets.push(val);
        idx++;
        continue;
      }
      if (tok.startsWith("--work-tree=")) {
        const val = tok.slice("--work-tree=".length).trim();
        if (val) targets.push(val);
        idx++;
        continue;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx++;
        continue;
      }
      break;
    }
    const sub = (args[idx] ?? "").toLowerCase();
    const rest = args.slice(idx + 1);
    if (sub === "commit") {
      const { positionals } = collectPositionals(
        rest,
        new Set([
          "-m",
          "--message",
          "-F",
          "--file",
          "-C",
          "--reuse-message",
          "-c",
          "--reedit-message",
          "--fixup",
          "--squash",
          "--author",
          "--date",
          "-t",
          "--template",
          "--cleanup",
          "-u",
          "--untracked-files",
          "--trailer",
          "-S",
          "--gpg-sign",
        ]),
      );
      targets.push(...positionals);
    } else if (sub === "apply" || sub === "am") {
      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i]!;
        if (tok === "--directory" && i + 1 < rest.length) {
          targets.push(rest[i + 1]!);
          i++;
        } else if (tok.startsWith("--directory=")) {
          const val = tok.slice("--directory=".length).trim();
          if (val) targets.push(val);
        }
      }
    } else if (sub === "checkout" || sub === "switch" || sub === "reset") {
      const dashIdx = rest.indexOf("--");
      if (dashIdx >= 0) {
        targets.push(...rest.slice(dashIdx + 1));
      }
    } else if (
      sub === "add" ||
      sub === "rm" ||
      sub === "mv" ||
      sub === "restore" ||
      sub === "clean"
    ) {
      const { positionals } = collectPositionals(
        rest,
        new Set(["-s", "--source", "-e", "--exclude", "--pathspec-from-file"]),
      );
      targets.push(...positionals);
    } else if (sub === "worktree") {
      const { positionals } = collectPositionals(
        rest,
        new Set(["-b", "-B", "--reason"]),
      );
      const action = (positionals[0] ?? "").toLowerCase();
      if (action === "add" && positionals[1]) {
        targets.push(positionals[1]);
      } else if (action === "remove" && positionals[1]) {
        targets.push(positionals[1]);
      } else if (action === "move") {
        if (positionals[1]) targets.push(positionals[1]);
        if (positionals[2]) targets.push(positionals[2]);
      } else if (action === "repair") {
        targets.push(...positionals.slice(1));
      }
    } else if (sub === "clone") {
      const { positionals } = collectPositionals(
        rest,
        new Set(["-b", "--branch", "-o", "--origin", "--depth", "-u", "--upload-pack", "--reference"]),
      );
      if (positionals.length >= 2) {
        targets.push(positionals[1]!);
      }
    } else if (sub === "init") {
      const { positionals } = collectPositionals(
        rest,
        new Set(["-b", "--initial-branch", "--template", "--separate-git-dir"]),
      );
      targets.push(...positionals);
    }
    return { targets, usedFallback };
  }

  if (cmdName === "cp") {
    const { positionals, targetDirs } = collectPositionals(
      args,
      new Set(["--backup", "-S", "--suffix", "--preserve", "--no-preserve", "--reflink"]),
    );
    if (targetDirs.length > 0) {
      targets.push(...targetDirs);
    } else if (positionals.length >= 2) {
      targets.push(positionals[positionals.length - 1]!);
    }
    return { targets, usedFallback };
  }

  if (cmdName === "mv") {
    const { positionals, targetDirs } = collectPositionals(
      args,
      new Set(["--backup", "-S", "--suffix"]),
    );
    targets.push(...targetDirs, ...positionals);
    return { targets, usedFallback };
  }

  if (cmdName === "ln") {
    const { positionals, targetDirs } = collectPositionals(
      args,
      new Set(["--backup", "-S", "--suffix"]),
    );
    if (targetDirs.length > 0) {
      targets.push(...targetDirs);
    } else if (positionals.length >= 2) {
      targets.push(positionals[positionals.length - 1]!);
    }
    return { targets, usedFallback };
  }

  if (
    cmdName === "rm" ||
    cmdName === "rmdir" ||
    cmdName === "touch" ||
    cmdName === "mkdir" ||
    cmdName === "truncate"
  ) {
    const { positionals } = collectPositionals(
      args,
      new Set(["-m", "--mode", "-s", "--size", "-r", "--reference", "-t", "-d", "--date"]),
    );
    targets.push(...positionals);
    return { targets, usedFallback };
  }

  if (cmdName === "chmod" || cmdName === "chown") {
    const { positionals } = collectPositionals(args, new Set(["--reference"]));
    const hasReference = args.some((a) => a === "--reference" || a.startsWith("--reference="));
    targets.push(...(hasReference ? positionals : positionals.slice(1)));
    return { targets, usedFallback };
  }

  if (cmdName === "tee") {
    const { positionals } = collectPositionals(args, new Set(["--output-error"]));
    targets.push(...positionals.filter((p) => p !== "-"));
    return { targets, usedFallback };
  }

  if (cmdName === "sed") {
    let hasExplicitScript = false;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const tok = args[i]!;
      if (!afterDoubleDash && tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith("-") && tok !== "-") {
        if (tok === "-e" || tok === "--expression" || tok === "-f" || tok === "--file") {
          hasExplicitScript = true;
          i++;
          continue;
        }
        if (
          tok.startsWith("--expression=") ||
          tok.startsWith("--file=")
        ) {
          hasExplicitScript = true;
          continue;
        }
        if (tok === "-i") {
          // On macOS/BSD `sed -i '' 's/.../' file` takes a separate empty/suffix arg.
          const next = args[i + 1];
          if (next === "" || (next !== undefined && next.startsWith("."))) {
            i++;
          }
          continue;
        }
        continue;
      }
      positionals.push(tok);
    }
    targets.push(...(hasExplicitScript ? positionals : positionals.slice(1)));
    return { targets, usedFallback };
  }

  if (cmdName === "perl") {
    let hasInlineCode = false;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const tok = args[i]!;
      if (!afterDoubleDash && tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith("-") && tok !== "-") {
        if (tok === "-e" || tok === "-E") {
          hasInlineCode = true;
          i++;
          continue;
        }
        if (tok === "-I") {
          i++;
          continue;
        }
        continue;
      }
      positionals.push(tok);
    }
    targets.push(...(hasInlineCode ? positionals : positionals.slice(1)));
    return { targets, usedFallback };
  }

  if (cmdName === "dd") {
    for (const tok of args) {
      if (tok.startsWith("of=")) {
        const val = tok.slice(3).trim();
        if (val) targets.push(val);
      }
    }
    return { targets, usedFallback };
  }

  if (cmdName === "find") {
    const startPaths: string[] = [];
    let seenOption = false;
    let mutatesFoundFiles = false;
    for (let i = 0; i < args.length; i++) {
      const tok = args[i]!;
      if (!seenOption && !tok.startsWith("-") && tok !== "!" && tok !== "(") {
        startPaths.push(tok);
        continue;
      }
      seenOption = true;
      if ((tok === "-fprint" || tok === "-fprintf" || tok === "-fls") && i + 1 < args.length) {
        targets.push(args[i + 1]!);
        i++;
      } else if (/^-(?:delete|exec|execdir|ok|okdir)$/.test(tok)) {
        mutatesFoundFiles = true;
      }
    }
    if (mutatesFoundFiles) {
      targets.push(...startPaths);
    }
    return { targets, usedFallback };
  }

  if (cmdName === "bun" || cmdName === "npm") {
    for (let i = 0; i < args.length; i++) {
      const tok = args[i]!;
      if ((tok === "--cwd" || tok === "--prefix") && i + 1 < args.length) {
        targets.push(args[i + 1]!);
        i++;
      } else if (tok.startsWith("--cwd=")) {
        const val = tok.slice("--cwd=".length).trim();
        if (val) targets.push(val);
      } else if (tok.startsWith("--prefix=")) {
        const val = tok.slice("--prefix=".length).trim();
        if (val) targets.push(val);
      }
    }
    return { targets, usedFallback };
  }

  if (cmdName === "gh") {
    for (let i = 0; i < args.length; i++) {
      const tok = args[i]!;
      if ((tok === "-D" || tok === "--dir") && i + 1 < args.length) {
        targets.push(args[i + 1]!);
        i++;
      } else if (tok.startsWith("--dir=")) {
        const val = tok.slice("--dir=".length).trim();
        if (val) targets.push(val);
      }
    }
    const { positionals } = collectPositionals(args, new Set(["-R", "--repo", "-D", "--dir", "-p", "--pattern"]));
    const group = (positionals[0] ?? "").toLowerCase();
    const action = (positionals[1] ?? "").toLowerCase();
    if ((group === "repo" || group === "gist") && action === "clone" && positionals[3]) {
      targets.push(positionals[3]);
    }
    return { targets, usedFallback };
  }

  // Fallback for other mutating commands (e.g. xargs).
  usedFallback = true;
  targets.push(...extractBashCandidatePaths(trimmed));
  return { targets, usedFallback };
}

function formatBlockedClauseSuffix(clause: string, isEn: boolean): string {
  const compact = clause.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const clipped = compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
  return isEn ? ` [clause: ${clipped}]` : `（触发子句：「${clipped}」）`;
}

function hasOutOfBoundsTarget(
  candidates: readonly string[],
  root: string,
  repoRoot: string,
  baseCwd: string = root,
): string | undefined {
  const resolvedRoot = path.resolve(root);
  const resolvedBase = path.resolve(baseCwd);
  const resolvedRepo = path.resolve(repoRoot);
  for (const raw of candidates) {
    const trimmed = expandUserPath(raw);
    if (!trimmed || /^(https?|agent|history|proc|team|local|session|skill|mcp):\/\//i.test(trimmed)) {
      continue;
    }
    if (trimmed === "/dev/null" || trimmed.startsWith("/dev/")) continue;
    if (trimmed.startsWith("-") || trimmed.startsWith("s/")) continue;
    const resolved = path.resolve(resolvedBase, trimmed);
    if (!isPathInsideRoot(resolved, resolvedRoot)) {
      if (findGitCheckoutInfo(resolved)?.kind === "main") {
        return resolved;
      }
      if (isNonRepoTempPath(resolved)) {
        continue;
      }
      if (
        resolvedRepo !== resolvedRoot &&
        isPathInsideRoot(resolved, resolvedRepo)
      ) {
        return resolved;
      }
      if (path.isAbsolute(trimmed) || trimmed.startsWith("..") || trimmed.includes("..")) {
        return resolved;
      }
    }
  }
  return undefined;
}

function findMainCheckoutCandidate(
  candidates: readonly string[],
  baseCwd: string,
  requirePathLike = false,
): string | undefined {
  for (const raw of candidates) {
    const trimmed = expandUserPath(raw);
    if (
      !trimmed ||
      /^(https?|agent|history|proc|team|local|session|skill|mcp):\/\//i.test(trimmed)
    ) {
      continue;
    }
    if (trimmed === "/dev/null" || trimmed.startsWith("/dev/")) continue;
    if (trimmed.startsWith("-") || trimmed.startsWith("s/")) continue;
    if (
      requirePathLike &&
      !path.isAbsolute(trimmed) &&
      !trimmed.includes("/") &&
      !/^[A-Za-z0-9._-]+\.[A-Za-z0-9]+$/.test(trimmed)
    ) {
      continue;
    }
    const resolved = path.resolve(baseCwd, trimmed);
    const info = findGitCheckoutInfo(resolved);
    if (info?.kind === "main") {
      return info.root;
    }
  }
  return undefined;
}

export function createIsolationBoundaryHook(deps: {
  readonly getAgentByChildSession: (sessionId: string) => AgentRecord | undefined;
  readonly getSessionCwd: (sessionId: string) => string | undefined;
  readonly getExpectedWriteDir?: (agent: AgentRecord) => string | undefined;
  readonly configStore?: MiraConfigStore;
}): HookHandler {
  // Per-agent count of main-checkout hits (in-memory; resets on Core restart).
  const strictHits = new Map<string, number>();
  return {
    id: "core.agent-isolation",
    label: "Agent Isolation & Strict Checkout Guard",
    phase: "tool.before",
    failMode: "closed",
    timeoutMs: 250,
    run(input: HookInvocation): HookVerdict {
      if (!input.sessionId || !input.toolName) return { allow: true };
      const agent = deps.getAgentByChildSession(input.sessionId);
      if (!agent) return { allow: true };

      const toolName = input.toolName.toLowerCase();
      const cwd = deps.getSessionCwd(input.sessionId) ?? process.cwd();
      const isEn = isEnglishUiLanguage(deps.configStore?.read().language);

      // 1. Isolated worktree boundary: reject out-of-bounds and main-checkout writes
      if (isAgentIsolationInfo(agent.isolation)) {
        const root = agent.isolation.worktreePath;
        const effectiveEditCwd = deps.getSessionCwd(input.sessionId) ?? root;
        const repoRoot = path.resolve(agent.isolation.repoRoot);
        const allowExternalLinkedWorktree = agent.isolation.autoIsolated === true;
        if (WRITE_TOOL_NAMES.has(toolName)) {
          const rawPath =
            typeof input.args?.path === "string" ? input.args.path.trim() : "";
          if (
            toolName === "write" &&
            rawPath &&
            INTERNAL_URL_WRITE_RE.test(rawPath)
          ) {
            return { allow: true };
          }
          if (toolName === "ast_edit" && input.args?.apply === false) {
            return { allow: true };
          }
          const targets = extractTargetPathsFromToolArgs(
            toolName,
            input.args,
            effectiveEditCwd,
          );
          for (const target of targets) {
            const targetCheckout = findGitCheckoutInfo(target);
            if (targetCheckout?.kind === "main") {
              return {
                allow: false,
                reason: isEn
                  ? `Isolated agent "${agent.name}" cannot write outside its worktree root "${root}" into main checkout "${targetCheckout.root}" (attempted: "${target}"); write to "${root}" instead.`
                  : `隔离队员「${agent.name}」禁止写入仓库主检出「${targetCheckout.root}」（尝试写入：「${target}」）；应写到「${root}」。`,
              };
            }
            if (!isPathInsideRoot(target, root)) {
              if (isNonRepoTempPath(target)) {
                continue;
              }
              if (
                allowExternalLinkedWorktree &&
                isTargetStrictlyInsideExternalWorktree(target, repoRoot)
              ) {
                continue;
              }
              return {
                allow: false,
                reason: isEn
                  ? `Isolated agent "${agent.name}" cannot write outside its worktree root "${root}" (attempted: "${target}"); write to "${root}" instead.`
                  : `隔离队员「${agent.name}」禁止写入工作副本根目录「${root}」之外的路径（尝试写入：「${target}」）；应写到「${root}」。`,
              };
            }
          }
        }
        if (toolName === "bash") {
          const cmd = shellAnalysis(
            typeof input.args?.command === "string"
              ? input.args.command
              : input.command ?? "",
          ).text;
          if (cmd && isBashCommandMutating(cmd)) {
            let curCwd = effectiveEditCwd;
            for (const clause of splitShellClauses(cmd)) {
              const { targets: redirectTargets, withoutRedirects } =
                extractClauseRedirects(clause);
              const cdTarget = extractCdTarget(withoutRedirects);
              if (cdTarget && redirectTargets.length === 0) {
                curCwd = path.resolve(curCwd, cdTarget);
                continue;
              }
              // 1a. Validate explicit redirect targets against main checkout & worktree root
              const clauseHint = formatBlockedClauseSuffix(clause, isEn);
              for (const rawTarget of redirectTargets) {
                const resolvedTarget = path.resolve(curCwd, expandUserPath(rawTarget));
                const targetCheckout = findGitCheckoutInfo(resolvedTarget);
                if (targetCheckout?.kind === "main") {
                  return {
                    allow: false,
                    reason: isEn
                      ? `Isolated agent "${agent.name}" cannot modify the main checkout "${targetCheckout.root}" from bash; write to "${root}" instead.${clauseHint}`
                      : `隔离队员「${agent.name}」禁止通过 bash 修改仓库主检出「${targetCheckout.root}」；应写到「${root}」。${clauseHint}`,
                  };
                }
                if (!isPathInsideRoot(resolvedTarget, root)) {
                  if (isNonRepoTempPath(resolvedTarget)) {
                    continue;
                  }
                  if (
                    allowExternalLinkedWorktree &&
                    isTargetStrictlyInsideExternalWorktree(resolvedTarget, repoRoot)
                  ) {
                    continue;
                  }
                  return {
                    allow: false,
                    reason: isEn
                      ? `Isolated agent "${agent.name}" cannot modify "${resolvedTarget}" outside its worktree root "${root}" from bash; write to "${root}" instead.${clauseHint}`
                      : `隔离队员「${agent.name}」禁止通过 bash 修改工作副本根目录「${root}」之外的「${resolvedTarget}」；应写到「${root}」。${clauseHint}`,
                  };
                }
              }
              // 1b. Read-only command body (e.g. `git show ... > <worktree>/file`) needs no further check
              if (!isClauseMutating(withoutRedirects)) {
                continue;
              }
              const clauseCwd = resolveClauseGitC(withoutRedirects, curCwd);
              const { targets: clauseCandidates, usedFallback } =
                extractClauseWriteTargets(withoutRedirects);
              const clauseCwdCheckout = findGitCheckoutInfo(clauseCwd);
              const mainHit =
                (clauseCwdCheckout?.kind === "main"
                  ? clauseCwdCheckout.root
                  : undefined) ??
                findMainCheckoutCandidate(clauseCandidates, clauseCwd);
              if (
                mainHit ||
                (usedFallback &&
                  repoRoot !== path.resolve(root) &&
                  textReferencesPath(withoutRedirects, repoRoot))
              ) {
                const blockedRepo = mainHit ?? repoRoot;
                return {
                  allow: false,
                  reason: isEn
                    ? `Isolated agent "${agent.name}" cannot modify the main checkout "${blockedRepo}" from bash; write to "${root}" instead.${clauseHint}`
                    : `隔离队员「${agent.name}」禁止通过 bash 修改仓库主检出「${blockedRepo}」；应写到「${root}」。${clauseHint}`,
                };
              }
              if (
                allowExternalLinkedWorktree &&
                isTargetStrictlyInsideExternalWorktree(clauseCwd, repoRoot)
              ) {
                const extWtRoot = findLinkedGitWorktreeRoot(clauseCwd)!;
                const extOob = hasOutOfBoundsTarget(
                  clauseCandidates,
                  extWtRoot,
                  repoRoot,
                  clauseCwd,
                );
                if (!extOob) {
                  continue;
                }
              }
              if (
                !isPathInsideRoot(clauseCwd, root) &&
                !isNonRepoTempPath(clauseCwd)
              ) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Isolated agent "${agent.name}" cannot modify "${clauseCwd}" outside its worktree root "${root}" from bash; write to "${root}" instead.${clauseHint}`
                    : `隔离队员「${agent.name}」禁止通过 bash 修改工作副本根目录「${root}」之外的「${clauseCwd}」；应写到「${root}」。${clauseHint}`,
                };
              }
              const oob = hasOutOfBoundsTarget(
                clauseCandidates,
                root,
                repoRoot,
                clauseCwd,
              );
              if (oob) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Isolated agent "${agent.name}" cannot modify "${oob}" outside its worktree root "${root}" from bash; write to "${root}" instead.${clauseHint}`
                    : `隔离队员「${agent.name}」禁止通过 bash 修改工作副本根目录「${root}」之外的「${oob}」；应写到「${root}」。${clauseHint}`,
                };
              }
            }
          }
        }
        if (toolName === "eval") {
          const code =
            typeof input.args?.code === "string"
              ? input.args.code
              : typeof input.args?.script === "string"
                ? input.args.script
                : input.command ?? "";
          if (code) {
            const hasFsMutation = EVAL_FS_MUTATION_RE.test(code);
            const hasShellCall = EVAL_SHELL_CALL_RE.test(code);
            if (hasFsMutation || hasShellCall) {
              if (
                repoRoot !== path.resolve(root) &&
                textReferencesPath(code, repoRoot)
              ) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Isolated agent "${agent.name}" cannot modify the main checkout "${repoRoot}" via eval; write to "${root}" instead.`
                    : `隔离队员「${agent.name}」禁止通过 eval 修改仓库主检出「${repoRoot}」；应写到「${root}」。`,
                };
              }
              if (hasShellCall) {
                const shellArgs = extractShellCallArgsFromCode(code);
                for (const shCmd of shellArgs) {
                  if (isBashCommandMutating(shCmd)) {
                    if (
                      repoRoot !== path.resolve(root) &&
                      textReferencesPath(shCmd, repoRoot)
                    ) {
                      return {
                        allow: false,
                        reason: isEn
                          ? `Isolated agent "${agent.name}" cannot modify the main checkout "${repoRoot}" via eval sh(); write to "${root}" instead.`
                          : `隔离队员「${agent.name}」禁止通过 eval sh() 修改仓库主检出「${repoRoot}」；应写到「${root}」。`,
                      };
                    }
                    const oob = hasOutOfBoundsTarget(
                      extractBashCandidatePaths(shCmd),
                      root,
                      repoRoot,
                    );
                    if (oob) {
                      return {
                        allow: false,
                        reason: isEn
                          ? `Isolated agent "${agent.name}" cannot modify "${oob}" outside its worktree root "${root}" via eval sh(); write to "${root}" instead.`
                          : `隔离队员「${agent.name}」禁止通过 eval sh() 修改工作副本根目录「${root}」之外的「${oob}」；应写到「${root}」。`,
                      };
                    }
                  }
                }
              }
              const literals = extractStringLiteralsFromCode(code);
              const oobLiteral = hasOutOfBoundsTarget(literals, root, repoRoot);
              if (oobLiteral) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Isolated agent "${agent.name}" cannot write outside its worktree root "${root}" via eval (attempted: "${oobLiteral}"); write to "${root}" instead.`
                    : `隔离队员「${agent.name}」禁止通过 eval 写入工作副本根目录「${root}」之外的路径（尝试写入：「${oobLiteral}」）；应写到「${root}」。`,
                };
              }
            }
          }
        }
        return { allow: true };
      }

      // 2. Unconditional main-checkout write protection for all non-isolated subagents
      //    (applies regardless of `strictMainCheckout`, covering both relative paths when
      //    `cwd` is a main checkout and absolute paths when `cwd` is a linked worktree).
      const cwdCheckout = findGitCheckoutInfo(cwd);
      const resolveExpectedDir = (mainRepoRoot: string): string | undefined => {
        if (cwdCheckout?.kind === "linked") return cwd;
        const fromDeps = deps.getExpectedWriteDir?.(agent);
        if (fromDeps && findGitCheckoutInfo(fromDeps)?.kind !== "main") {
          return fromDeps;
        }
        return resolveReferencedExternalLinkedWorktree(
          agent.assignment,
          mainRepoRoot,
        );
      };
      const blockMainCheckout = (
        mainRepoRoot: string,
        action: "write" | "bash" | "eval",
        raw?: string,
      ): HookVerdict => {
        const hitCount = (strictHits.get(agent.id) ?? 0) + 1;
        strictHits.set(agent.id, hitCount);
        const expectedDir = resolveExpectedDir(mainRepoRoot);
        return {
          allow: false,
          reason: formatMainCheckoutWriteBlock({
            isEn,
            mainRepoRoot,
            ...(expectedDir ? { expectedDir } : {}),
            fallbackWorktreeDir: resolveProjectWorktreeHintDir(
              mainRepoRoot,
              deps.configStore,
            ),
            isStrict: isStrictMainCheckout(mainRepoRoot, deps.configStore),
            agentName: agent.name,
            action,
            snippet: summarizeBlockedToolCall(toolName, input.args, raw),
            hitCount,
          }),
        };
      };

      if (WRITE_TOOL_NAMES.has(toolName)) {
        const rawPath =
          typeof input.args?.path === "string" ? input.args.path.trim() : "";
        if (
          toolName === "write" &&
          rawPath &&
          INTERNAL_URL_WRITE_RE.test(rawPath)
        ) {
          return { allow: true };
        }
        if (toolName === "ast_edit" && input.args?.apply === false) {
          return { allow: true };
        }
        const targets = extractTargetPathsFromToolArgs(toolName, input.args, cwd);
        if (targets.length === 0 && cwdCheckout?.kind === "main") {
          return blockMainCheckout(cwdCheckout.root, "write");
        }
        for (const target of targets) {
          const targetCheckout = findGitCheckoutInfo(target);
          if (targetCheckout?.kind === "main") {
            return blockMainCheckout(targetCheckout.root, "write");
          }
        }
        return { allow: true };
      }

      if (toolName === "bash") {
        const cmd = shellAnalysis(
          typeof input.args?.command === "string"
            ? input.args.command
            : input.command ?? "",
        ).text;
        if (cmd && isBashCommandMutating(cmd)) {
          let curCwd = cwd;
          for (const clause of splitShellClauses(cmd)) {
            const { targets: redirectTargets, withoutRedirects } =
              extractClauseRedirects(clause);
            const cdTarget = extractCdTarget(withoutRedirects);
            if (cdTarget && redirectTargets.length === 0) {
              curCwd = path.resolve(curCwd, cdTarget);
              continue;
            }
            for (const rawTarget of redirectTargets) {
              const resolvedTarget = path.resolve(curCwd, rawTarget);
              const targetCheckout = findGitCheckoutInfo(resolvedTarget);
              if (targetCheckout?.kind === "main") {
                return blockMainCheckout(targetCheckout.root, "bash", cmd);
              }
            }
            if (!isClauseMutating(withoutRedirects)) {
              continue;
            }
            const clauseCwd = resolveClauseGitC(withoutRedirects, curCwd);
            const clauseCandidates = extractBashCandidatePaths(withoutRedirects);
            const candidateMain = findMainCheckoutCandidate(
              clauseCandidates,
              clauseCwd,
            );
            if (candidateMain) {
              return blockMainCheckout(candidateMain, "bash", cmd);
            }
            const clauseCwdCheckout = findGitCheckoutInfo(clauseCwd);
            if (clauseCwdCheckout?.kind === "main") {
              return blockMainCheckout(clauseCwdCheckout.root, "bash", cmd);
            }
          }
        }
        return { allow: true };
      }

      if (toolName === "eval") {
        const code =
          typeof input.args?.code === "string"
            ? input.args.code
            : typeof input.args?.script === "string"
              ? input.args.script
              : input.command ?? "";
        if (code && (EVAL_FS_MUTATION_RE.test(code) || EVAL_SHELL_CALL_RE.test(code))) {
          const shellArgs = extractShellCallArgsFromCode(code);
          const hasMutatingShell =
            EVAL_SHELL_CALL_RE.test(code) &&
            (shellArgs.length === 0 ||
              shellArgs.some((c) => isBashCommandMutating(c)));
          if (EVAL_FS_MUTATION_RE.test(code) || hasMutatingShell) {
            for (const shCmd of shellArgs) {
              if (isBashCommandMutating(shCmd)) {
                const shMain = findMainCheckoutCandidate(
                  extractBashCandidatePaths(shCmd),
                  cwd,
                );
                if (shMain) {
                  return blockMainCheckout(shMain, "eval", code);
                }
              }
            }
            const literals = extractStringLiteralsFromCode(code);
            const literalMain = findMainCheckoutCandidate(literals, cwd, true);
            if (literalMain) {
              return blockMainCheckout(literalMain, "eval", code);
            }
            if (cwdCheckout?.kind === "main") {
              const pathLikeLiterals = literals.filter(
                (l) => path.isAbsolute(l) || l.includes("/"),
              );
              const onlyNonMainTempWrites =
                !hasMutatingShell &&
                pathLikeLiterals.length > 0 &&
                pathLikeLiterals.every((l) =>
                  isNonRepoTempPath(path.resolve(cwd, l)),
                );
              if (!onlyNonMainTempWrites) {
                return blockMainCheckout(cwdCheckout.root, "eval", code);
              }
            }
          }
        }
      }

      return { allow: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Sanitized pre-apply / post-apply diff & scope inspection
// ---------------------------------------------------------------------------

/** Maximum total lines returned for an unfiltered isolated diff payload before summarizing by file. */
export const AGENT_DIFF_MAX_TOTAL_LINES = 5_000;

export interface SanitizedDiffBlock {
  readonly filePath: string;
  readonly text: string;
  readonly secret: boolean;
  readonly lineCount: number;
}

function unquoteGitDiffPath(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (cleaned.startsWith("b/") || cleaned.startsWith("a/")) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.replace(/^\/+/, "");
}

export function extractFilesFromUnifiedDiff(rawPatch: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of rawPatch.split(/\r?\n/)) {
    const m = /^diff --git (\S+|"(?:[^"\\]|\\.)+") (\S+|"(?:[^"\\]|\\.)+")$/.exec(line);
    if (!m) continue;
    const filePath = unquoteGitDiffPath(m[2]!);
    if (filePath && !seen.has(filePath)) {
      seen.add(filePath);
      files.push(filePath);
    }
  }
  return files;
}

export function splitAndSanitizeUnifiedDiff(
  rawPatch: string,
  repoRoot: string | undefined,
  isEn: boolean,
): readonly SanitizedDiffBlock[] {
  if (!rawPatch.trim()) return [];
  const lines = rawPatch.replace(/\r\n/g, "\n").split("\n");
  const rawBlocks: Array<{ filePath: string; lines: string[] }> = [];
  let current: { filePath: string; lines: string[] } | undefined;

  for (const line of lines) {
    const m = /^diff --git (\S+|"(?:[^"\\]|\\.)+") (\S+|"(?:[^"\\]|\\.)+")$/.exec(line);
    if (m) {
      if (current) rawBlocks.push(current);
      current = {
        filePath: unquoteGitDiffPath(m[2]!),
        lines: [line],
      };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) rawBlocks.push(current);

  return rawBlocks.map((blk) => {
    while (blk.lines.length > 1 && blk.lines[blk.lines.length - 1] === "") {
      blk.lines.pop();
    }
    const secret = isSecretFilePath(blk.filePath, repoRoot);
    if (secret) {
      const placeholder = isEn
        ? `[content hidden: sensitive file "${blk.filePath}"]`
        : `[内容已隐藏：敏感文件 "${blk.filePath}"]`;
      const masked = `diff --git a/${blk.filePath} b/${blk.filePath}\n${placeholder}`;
      return {
        filePath: blk.filePath,
        text: masked,
        secret: true,
        lineCount: 2,
      };
    }
    const text = blk.lines.join("\n");
    return {
      filePath: blk.filePath,
      text,
      secret: false,
      lineCount: blk.lines.length,
    };
  });
}

export function extractOffLimitsPatterns(agent: AgentRecord): string[] {
  const sources = [agent.assignment, agent.context, agent.solutionSpace].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  if (sources.length === 0) return [];
  const combined = sources.join("\n");
  const clauseRe =
    /(?:禁碰(?:路径|目录|文件)?|禁止(?:修改|触碰|改动)|勿(?:改|碰|动)|不要(?:修改|触碰|改动)|不得(?:修改|触碰|改动)|off-limits(?:\s+paths?)?|do\s+not\s+(?:touch|edit|modify))\s*[:：]?\s*([^\n。；;]+)/giu;
  const found = new Set<string>();

  const cleanCandidate = (raw: string): string =>
    raw
      .trim()
      .replace(/^[`"'(（[]+|[`"')）\].,，、:：]+$/g, "")
      .replace(/^\.\//, "")
      .trim();

  for (const match of combined.matchAll(clauseRe)) {
    const clause = match[1]?.trim() ?? "";
    if (!clause) continue;
    const backticked = [...clause.matchAll(/`([^`\s]+)`/g)];
    if (backticked.length > 0) {
      for (const b of backticked) {
        const c = cleanCandidate(b[1] ?? "");
        if (c && (c.includes("/") || c.includes(".") || c.includes("*"))) {
          found.add(c);
        }
      }
      continue;
    }
    for (const token of clause.split(/[,，、\s]+/)) {
      const c = cleanCandidate(token);
      if (
        c &&
        /^[A-Za-z0-9_.*\-/]+$/.test(c) &&
        (c.includes("/") || c.includes(".") || c.includes("*"))
      ) {
        found.add(c);
      }
    }
  }
  return [...found];
}

export function matchesOffLimitsPattern(relPath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  for (const raw of patterns) {
    const p = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (!p) continue;
    if (hasPathGlobMagic(p)) {
      if (matchPathGlob(norm, p, { mode: "prefix", caseInsensitive: false })) {
        return true;
      }
      continue;
    }
    const dirPrefix = p.endsWith("/") ? p : `${p}/`;
    if (norm === p.replace(/\/+$/, "") || norm.startsWith(dirPrefix)) {
      return true;
    }
  }
  return false;
}

export async function loadAgentDiffSnapshot(agent: AgentRecord): Promise<
  | {
      readonly isolation: AgentIsolationInfo;
      readonly patch: string;
      readonly changedFiles: readonly string[];
      readonly linesAdded: number;
      readonly linesRemoved: number;
      readonly headDiverged: boolean;
      readonly headDivergedReason?: string;
    }
  | undefined
> {
  if (!isAgentIsolationInfo(agent.isolation)) return undefined;
  const iso = agent.isolation;
  if (iso.status === "active" && fs.existsSync(iso.worktreePath)) {
    const cap = await captureWorktreeDiff(iso);
    return {
      isolation: iso,
      patch: cap.patch,
      changedFiles: cap.changedFiles,
      linesAdded: cap.linesAdded,
      linesRemoved: cap.linesRemoved,
      headDiverged: cap.headDiverged,
      ...(cap.headDivergedReason ? { headDivergedReason: cap.headDivergedReason } : {}),
    };
  }
  if (iso.patchPath && fs.existsSync(iso.patchPath)) {
    const patch = fs.readFileSync(iso.patchPath, "utf8");
    const files =
      iso.changedFiles && iso.changedFiles.length > 0
        ? iso.changedFiles
        : extractFilesFromUnifiedDiff(patch);
    return {
      isolation: iso,
      patch,
      changedFiles: files,
      linesAdded: iso.linesAdded ?? agent.linesAdded,
      linesRemoved: iso.linesRemoved ?? agent.linesRemoved,
      headDiverged: Boolean(iso.headDiverged),
      ...(iso.headDivergedReason ? { headDivergedReason: iso.headDivergedReason } : {}),
    };
  }
  if (fs.existsSync(iso.worktreePath)) {
    const cap = await captureWorktreeDiff(iso);
    return {
      isolation: iso,
      patch: cap.patch,
      changedFiles: cap.changedFiles,
      linesAdded: cap.linesAdded,
      linesRemoved: cap.linesRemoved,
      headDiverged: cap.headDiverged,
      ...(cap.headDivergedReason ? { headDivergedReason: cap.headDivergedReason } : {}),
    };
  }
  return {
    isolation: iso,
    patch: "",
    changedFiles: iso.changedFiles ?? [],
    linesAdded: iso.linesAdded ?? agent.linesAdded,
    linesRemoved: iso.linesRemoved ?? agent.linesRemoved,
    headDiverged: Boolean(iso.headDiverged),
    ...(iso.headDivergedReason ? { headDivergedReason: iso.headDivergedReason } : {}),
  };
}

export interface SanitizedAgentDiffInspection {
  readonly agentId: string;
  readonly name: string;
  readonly isolationStatus: string;
  readonly branch: string;
  readonly headDiverged: boolean;
  readonly headDivergedReason?: string;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly patch: string;
  readonly files: readonly {
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
    readonly secret: boolean;
    readonly outOfScope: boolean;
  }[];
  readonly outOfScopeFiles: readonly string[];
  readonly secretFiles: readonly string[];
}

export async function inspectSanitizedAgentDiff(
  agent: AgentRecord,
  isEn = true,
): Promise<SanitizedAgentDiffInspection | undefined> {
  const snap = await loadAgentDiffSnapshot(agent);
  if (!snap) return undefined;
  const blocks = splitAndSanitizeUnifiedDiff(
    snap.patch,
    snap.isolation.repoRoot,
    isEn,
  );
  const offLimits = extractOffLimitsPatterns(agent);
  const blockByFile = new Map(blocks.map((b) => [b.filePath, b]));
  const allPaths =
    snap.changedFiles.length > 0
      ? snap.changedFiles
      : blocks.map((b) => b.filePath);

  const files: Array<{
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
    readonly secret: boolean;
    readonly outOfScope: boolean;
  }> = [];
  const outOfScopeFiles: string[] = [];
  const secretFiles: string[] = [];

  for (const fp of allPaths) {
    const blk = blockByFile.get(fp);
    const secret = blk ? blk.secret : isSecretFilePath(fp, snap.isolation.repoRoot);
    const outOfScope = matchesOffLimitsPattern(fp, offLimits);
    let additions = 0;
    let deletions = 0;
    if (blk && !blk.secret) {
      for (const ln of blk.text.split("\n")) {
        if (ln.startsWith("+") && !ln.startsWith("+++")) additions += 1;
        else if (ln.startsWith("-") && !ln.startsWith("---")) deletions += 1;
      }
    }
    if (secret) secretFiles.push(fp);
    if (outOfScope) outOfScopeFiles.push(fp);
    files.push({ path: fp, additions, deletions, secret, outOfScope });
  }

  const totalLines = blocks.reduce((acc, b) => acc + b.lineCount, 0);
  const truncated = totalLines > AGENT_DIFF_MAX_TOTAL_LINES;
  let patch = "";
  if (!truncated) {
    patch = blocks.map((b) => b.text).join("\n");
  } else {
    let used = 0;
    const kept: string[] = [];
    for (const b of blocks) {
      if (used + b.lineCount > AGENT_DIFF_MAX_TOTAL_LINES && kept.length > 0) {
        break;
      }
      kept.push(b.text);
      used += b.lineCount;
    }
    patch = kept.join("\n");
  }

  return {
    agentId: agent.id,
    name: agent.name,
    isolationStatus: snap.isolation.status,
    branch: snap.isolation.branch,
    headDiverged: snap.headDiverged,
    ...(snap.headDivergedReason ? { headDivergedReason: snap.headDivergedReason } : {}),
    linesAdded: snap.linesAdded,
    linesRemoved: snap.linesRemoved,
    totalLines,
    truncated,
    patch,
    files,
    outOfScopeFiles,
    secretFiles,
  };
}

/**
 * Checks whether all files changed by a `patch_ready` isolated teammate have
 * already landed in a dedicated non-main target checkout (e.g. when a lead or
 * merge agent integrated the slice directly via `git` rather than calling
 * `agents.isolation.apply`). Never matches against the shared main checkout.
 */
export async function haveIsolatedChangesLandedInTargetCheckout(
  isolation: AgentIsolationInfo,
  targetCwd: string,
): Promise<boolean> {
  const results = await batchHaveIsolatedChangesLandedInTargetCheckout(
    [isolation],
    targetCwd,
  );
  return results[0] === true;
}

/**
 * Batch variant of `haveIsolatedChangesLandedInTargetCheckout` that inspects
 * `targetCwd` once and deduplicates `merge-base` + `diff --name-only` across
 * teammates sharing the same `baseCommit` (reducing `3 × M` git spawns to `2–3`).
 */
export async function batchHaveIsolatedChangesLandedInTargetCheckout(
  isolations: readonly AgentIsolationInfo[],
  targetCwd: string,
): Promise<readonly boolean[]> {
  if (isolations.length === 0) return [];
  const resolvedTarget = path.resolve(targetCwd);
  if (!fs.existsSync(resolvedTarget) || isMainGitCheckoutDir(resolvedTarget)) {
    return isolations.map(() => false);
  }

  let untrackedSet: Set<string> | undefined;
  const landedByBaseCommit = new Map<string, Set<string> | null>();

  const getUntracked = async (): Promise<Set<string>> => {
    if (untrackedSet) return untrackedSet;
    untrackedSet = new Set<string>();
    const untrackedRes = await runGitRaw(resolvedTarget, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);
    if (untrackedRes.ok) {
      for (const line of untrackedRes.stdout.split(/\r?\n/)) {
        const f = line.trim().replace(/\\/g, "/");
        if (f) untrackedSet.add(f);
      }
    }
    return untrackedSet;
  };

  const getLandedForBase = async (baseCommit: string): Promise<Set<string> | null> => {
    if (landedByBaseCommit.has(baseCommit)) {
      return landedByBaseCommit.get(baseCommit)!;
    }
    const mbRes = await runGitRaw(resolvedTarget, ["merge-base", baseCommit, "HEAD"]);
    const diffBase = mbRes.ok && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseCommit;
    const diffRes = await runGitRaw(resolvedTarget, ["diff", "--name-only", diffBase]);
    if (!diffRes.ok) {
      landedByBaseCommit.set(baseCommit, null);
      return null;
    }
    const landed = new Set(
      diffRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim().replace(/\\/g, "/"))
        .filter(Boolean),
    );
    for (const u of await getUntracked()) {
      landed.add(u);
    }
    landedByBaseCommit.set(baseCommit, landed);
    return landed;
  };

  const out: boolean[] = [];
  for (const isolation of isolations) {
    if (isolation.status !== "patch_ready") {
      out.push(false);
      continue;
    }
    const changedFiles = isolation.changedFiles ?? [];
    if (changedFiles.length === 0) {
      out.push(false);
      continue;
    }
    if (path.resolve(isolation.worktreePath) === resolvedTarget) {
      out.push(false);
      continue;
    }
    const baseCommit = isolation.diffBaseCommit || isolation.baseCommit || "HEAD";
    const landed = await getLandedForBase(baseCommit);
    out.push(
      landed !== null &&
        changedFiles.every((f) => landed.has(f.trim().replace(/\\/g, "/"))),
    );
  }
  return out;
}

export interface CheckoutDiffBaseline {
  readonly cwd: string;
  readonly headCommit: string;
  readonly dirtyByFile: ReadonlyMap<
    string,
    { readonly added: number; readonly removed: number }
  >;
}

async function readCheckoutNumstatByFile(
  cwd: string,
  baseRef: string,
): Promise<Map<string, { readonly added: number; readonly removed: number }> | undefined> {
  const [numstatRes, untrackedRes] = await Promise.all([
    runGitRaw(cwd, ["diff", "--numstat", baseRef]),
    runGitRaw(cwd, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  if (!numstatRes.ok) return undefined;
  const map = new Map<string, { readonly added: number; readonly removed: number }>();
  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = Number.parseInt(parts[0] ?? "0", 10);
    const del = Number.parseInt(parts[1] ?? "0", 10);
    const file = parts.slice(2).join("\t").trim().replace(/\\/g, "/");
    if (!file) continue;
    map.set(file, {
      added: Number.isFinite(add) ? add : 0,
      removed: Number.isFinite(del) ? del : 0,
    });
  }
  if (untrackedRes.ok) {
    for (const raw of untrackedRes.stdout.split(/\r?\n/)) {
      const rel = raw.trim().replace(/\\/g, "/");
      if (!rel || map.has(rel)) continue;
      try {
        const abs = path.join(cwd, rel);
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size > 1_048_576) continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue;
        const text = buf.toString("utf8");
        const lines =
          text.length === 0
            ? 0
            : (text.endsWith("\n") ? text.slice(0, -1) : text).split(/\r?\n/).length;
        map.set(rel, { added: lines, removed: 0 });
      } catch {
        // Ignore transient or unreadable untracked files
      }
    }
  }
  return map;
}

/**
 * Captures a read-only git baseline (never modifying `.git/index`) so non-isolated
 * writable teammates working directly inside a session/external worktree can
 * reconcile exact net `+linesAdded / -linesRemoved` at turn completion.
 */
export async function captureCheckoutDiffBaseline(
  cwd: string,
): Promise<CheckoutDiffBaseline | undefined> {
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved)) return undefined;
  const headRes = await runGitRaw(resolved, ["rev-parse", "HEAD"]);
  const headCommit = headRes.ok ? headRes.stdout.trim() : "";
  if (!headCommit) return undefined;
  const dirtyByFile = await readCheckoutNumstatByFile(resolved, headCommit);
  if (!dirtyByFile) return undefined;
  return { cwd: resolved, headCommit, dirtyByFile };
}

export async function computeCheckoutDiffDelta(
  baseline: CheckoutDiffBaseline,
): Promise<{ readonly linesAdded: number; readonly linesRemoved: number } | undefined> {
  if (!fs.existsSync(baseline.cwd)) return undefined;
  const ancRes = await runGitRaw(baseline.cwd, [
    "merge-base",
    "--is-ancestor",
    baseline.headCommit,
    "HEAD",
  ]);
  if (!ancRes.ok) return undefined;
  const currentByFile = await readCheckoutNumstatByFile(
    baseline.cwd,
    baseline.headCommit,
  );
  if (!currentByFile) return undefined;
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const [file, cur] of currentByFile) {
    const prev = baseline.dirtyByFile.get(file);
    if (!prev) {
      linesAdded += cur.added;
      linesRemoved += cur.removed;
    } else if (cur.added !== prev.added || cur.removed !== prev.removed) {
      linesAdded += Math.max(0, cur.added - prev.added);
      linesRemoved += Math.max(0, cur.removed - prev.removed);
    }
  }
  return { linesAdded, linesRemoved };
}

/**
 * Extracts `+added / -removed` line deltas from `edit` / `write` tool-end outputs
 * so running teammates surface live diff stats before final git reconciliation.
 */
export function extractToolResultLineDelta(output: unknown): {
  readonly linesAdded: number;
  readonly linesRemoved: number;
} {
  let text = "";
  if (typeof output === "string") {
    text = output;
  } else if (output && typeof output === "object") {
    const content = (output as { content?: unknown }).content;
    if (Array.isArray(content)) {
      text = content
        .map((c) =>
          c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string"
            ? (c as { text: string }).text
            : "",
        )
        .join("\n");
    }
  }
  if (!text) return { linesAdded: 0, linesRemoved: 0 };
  let linesAdded = 0;
  let linesRemoved = 0;
  const editRe = /^\[[^\]]+#[0-9A-Fa-f]{4}\]\s*\(\+(\d+)\s+-(\d+)\)/gm;
  let m: RegExpExecArray | null = editRe.exec(text);
  while (m) {
    const add = Number.parseInt(m[1] ?? "0", 10);
    const del = Number.parseInt(m[2] ?? "0", 10);
    if (Number.isFinite(add)) linesAdded += add;
    if (Number.isFinite(del)) linesRemoved += del;
    m = editRe.exec(text);
  }
  const writeCreatedRe =
    /^\[[^\]]+#[0-9A-Fa-f]{4}\]\s*Wrote\s+(\d+)\s+lines\s+\(\d+\s+bytes,\s*created\)\./gm;
  let wm: RegExpExecArray | null = writeCreatedRe.exec(text);
  while (wm) {
    const add = Number.parseInt(wm[1] ?? "0", 10);
    if (Number.isFinite(add)) linesAdded += add;
    wm = writeCreatedRe.exec(text);
  }
  return { linesAdded, linesRemoved };
}
