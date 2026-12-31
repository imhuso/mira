import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type {
  AgentVerdict,
  AgentVerdictFinding,
  AgentVerdictKind,
  AgentVerdictOutcome,
} from "@mira/store-api";
import { sessionGitEnv } from "./untrusted-worktree.ts";

const execFileAsync = promisify(execFile);

export interface ParsedRawVerdict {
  readonly outcome: AgentVerdictOutcome;
  readonly commit?: string;
  readonly findings: readonly AgentVerdictFinding[];
}

export type ParseVerdictResult =
  | { readonly ok: true; readonly verdict: ParsedRawVerdict }
  | { readonly ok: false; readonly error: string };

const VALID_OUTCOMES = new Set<string>(["pass", "changes_requested", "fail"]);

const OUTCOME_ALIASES: Readonly<Record<string, AgentVerdictOutcome>> = {
  pass: "pass",
  passed: "pass",
  approve: "pass",
  approved: "pass",
  accept: "pass",
  accepted: "pass",
  lgtm: "pass",
  ok: "pass",
  green: "pass",
  success: "pass",
  succeeded: "pass",
  verified: "pass",
  changes_requested: "changes_requested",
  change_requested: "changes_requested",
  changes: "changes_requested",
  request_changes: "changes_requested",
  requested_changes: "changes_requested",
  needs_changes: "changes_requested",
  need_changes: "changes_requested",
  changes_needed: "changes_requested",
  needs_revision: "changes_requested",
  revision_required: "changes_requested",
  revisions_requested: "changes_requested",
  fix_required: "changes_requested",
  revise: "changes_requested",
  fail: "fail",
  failed: "fail",
  failure: "fail",
  reject: "fail",
  rejected: "fail",
  blocked: "fail",
  deny: "fail",
  denied: "fail",
  disapproved: "fail",
  not_approved: "fail",
  red: "fail",
};

function toOutcomeAliasKey(text: string): string {
  return text
    .trim()
    .replace(/^[`"'[\]({<]+|[`"'[\])}>.,!?;:。，！？；：]+$/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export function normalizeVerdictOutcome(raw: unknown): AgentVerdictOutcome | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const direct = OUTCOME_ALIASES[toOutcomeAliasKey(trimmed)];
  if (direct) return direct;

  // Handle annotated outcomes such as "pass (with nits)", "pass: looks good",
  // "changes_requested - 2 issues", or "fail; tests broken".
  const prefixMatch =
    /^([^\s:：;；,，(（—–]+(?:\s+[^\s:：;；,，(（—–-]+)*)\s*(?:[:：;；,，(（—–]|-\s+)/.exec(trimmed);
  if (prefixMatch?.[1]) {
    return OUTCOME_ALIASES[toOutcomeAliasKey(prefixMatch[1])];
  }
  return undefined;
}

function tryParseJsonVerdictString(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();
  if (!unwrapped.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(unwrapped);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to standard validation error.
  }
  return undefined;
}

/** Role whose verdicts count as the quality gate. Not built in: users define it when they want one. */
export const GATE_ROLE = "qa";

export function isGateRole(role: string): boolean {
  return role.trim().toLowerCase() === GATE_ROLE;
}

export function inferVerdictKindForRole(role: string): AgentVerdictKind {
  return isGateRole(role) ? "gate" : "review";
}

export function parseRawVerdictInput(raw: unknown): ParseVerdictResult {
  const normalizedRaw =
    typeof raw === "string" ? (tryParseJsonVerdictString(raw) ?? raw) : raw;
  if (!normalizedRaw || typeof normalizedRaw !== "object" || Array.isArray(normalizedRaw)) {
    return {
      ok: false,
      error:
        'Invalid `verdict`: expected an object `{ outcome: "pass" | "changes_requested" | "fail", commit?, findings: [...] }`. Example: `{ outcome: "pass", findings: [] }`.',
    };
  }
  const rec = normalizedRaw as Record<string, unknown>;
  if (
    rec.outcome === undefined ||
    rec.outcome === null ||
    (typeof rec.outcome === "string" && rec.outcome.trim().length === 0)
  ) {
    return {
      ok: false,
      error:
        'Missing `verdict.outcome`: expected "pass", "changes_requested", or "fail". Example: `{ outcome: "pass", findings: [] }`.',
    };
  }
  if (typeof rec.outcome !== "string") {
    const kind = Array.isArray(rec.outcome) ? "array" : typeof rec.outcome;
    return {
      ok: false,
      error: `Invalid \`verdict.outcome\` type (${kind}): expected a string ("pass", "changes_requested", or "fail"). Example: \`{ outcome: "pass", findings: [] }\`.`,
    };
  }
  const rawOutcome = rec.outcome.trim();
  const outcome = normalizeVerdictOutcome(rawOutcome);
  if (!outcome) {
    return {
      ok: false,
      error: `Invalid \`verdict.outcome\`: "${rawOutcome}". Expected "pass", "changes_requested", or "fail". Example: \`{ outcome: "pass", findings: [] }\`.`,
    };
  }
  const commit =
    typeof rec.commit === "string" && rec.commit.trim().length > 0
      ? rec.commit.trim()
      : undefined;

  const findings: AgentVerdictFinding[] = [];
  if (rec.findings !== undefined) {
    if (!Array.isArray(rec.findings)) {
      return {
        ok: false,
        error: "Invalid `verdict.findings`: expected an array of finding objects.",
      };
    }
    for (let i = 0; i < rec.findings.length; i++) {
      const item = rec.findings[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return {
          ok: false,
          error: `Invalid \`verdict.findings[${i}]\`: expected an object with \`problem\`.`,
        };
      }
      const f = item as Record<string, unknown>;
      const problem = typeof f.problem === "string" ? f.problem.trim() : "";
      if (!problem) {
        return {
          ok: false,
          error: `Invalid \`verdict.findings[${i}].problem\`: expected a non-empty string.`,
        };
      }
      const file =
        typeof f.file === "string" && f.file.trim().length > 0 ? f.file.trim() : undefined;
      const line =
        typeof f.line === "number" && Number.isFinite(f.line) && f.line > 0
          ? Math.floor(f.line)
          : undefined;
      const severity =
        typeof f.severity === "string" && f.severity.trim().length > 0
          ? f.severity.trim()
          : undefined;
      findings.push({
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        problem,
        ...(severity ? { severity } : {}),
      });
    }
  }

  return {
    ok: true,
    verdict: {
      outcome,
      ...(commit ? { commit } : {}),
      findings,
    },
  };
}

/**
 * Detects a verdict-shaped value placed inside `yield.data` instead of the top-level `verdict`
 * argument: `data.verdict` as an object carrying `outcome`, or `data.outcome` itself
 * being a verdict outcome. Legacy string fields such as `data.verdict: "approved"` are not
 * verdict-shaped and stay plain delivery data.
 */
export function isMisplacedVerdictData(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const rec = data as Record<string, unknown>;
  const nested = rec.verdict;
  if (nested && typeof nested === "object" && !Array.isArray(nested) && "outcome" in nested) {
    return true;
  }
  return typeof rec.outcome === "string" && VALID_OUTCOMES.has(rec.outcome.trim());
}

/** Correction text returned when {@link isMisplacedVerdictData} rejects a yield. */
export const MISPLACED_VERDICT_ERROR =
  'Verdict rejected: it was placed inside `data`, where Core does not read it. Pass it as the top-level `verdict` argument of `yield` and call again, e.g. `{ "data": { "summary": "..." }, "verdict": { "outcome": "pass" | "changes_requested" | "fail", "findings": [{ "file": "...", "line": 1, "problem": "..." }] } }`.';

const VERDICT_CHANNEL_SCHEMA_KEYS: Readonly<Record<string, true>> = {
  verdict: true,
  outcome: true,
  findings: true,
};

function isVerdictChannelSchemaKey(key: string): boolean {
  return Object.hasOwn(VERDICT_CHANNEL_SCHEMA_KEYS, key);
}

/**
 * Relaxes top-level verdict-channel keys (`verdict`, `outcome`, `findings`) in a
 * `reviewsPeers` role's `outputSchema` so `outputSchema` never contradicts the
 * top-level `yield.verdict` contract:
 * - Those keys are never required inside `yield.data` (both JSON Schema `required`
 *   and JTD `properties` -> `optionalProperties`).
 * - When the caller supplied a top-level `verdict`, those keys are also omitted from
 *   top-level `properties` / `optionalProperties` so moving the verdict to the top-level
 *   argument (or omitting `data`) passes in a single retry without carrying two copies.
 */
export function relaxOutputSchemaForVerdictChannel(
  schema: Readonly<Record<string, unknown>>,
  options: { readonly hasTopLevelVerdict?: boolean } = {},
): Readonly<Record<string, unknown>> {
  const hasTopLevelVerdict = options.hasTopLevelVerdict === true;
  const rawRequired = Array.isArray(schema.required) ? schema.required : undefined;
  const rawProps =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : undefined;
  const rawOptProps =
    schema.optionalProperties &&
    typeof schema.optionalProperties === "object" &&
    !Array.isArray(schema.optionalProperties)
      ? (schema.optionalProperties as Record<string, unknown>)
      : undefined;

  const isJtdRequiredProps = !rawRequired && !schema.type && Boolean(rawProps);
  const hasVerdictInRequired = Boolean(
    rawRequired?.some((k) => typeof k === "string" && isVerdictChannelSchemaKey(k)),
  );
  const hasVerdictInProps = Boolean(
    rawProps && Object.keys(rawProps).some((k) => isVerdictChannelSchemaKey(k)),
  );
  const hasVerdictInOptProps = Boolean(
    rawOptProps && Object.keys(rawOptProps).some((k) => isVerdictChannelSchemaKey(k)),
  );

  if (
    !hasVerdictInRequired &&
    !(hasVerdictInProps && (hasTopLevelVerdict || isJtdRequiredProps)) &&
    !(hasVerdictInOptProps && hasTopLevelVerdict)
  ) {
    return schema;
  }

  const next: Record<string, unknown> = { ...schema };
  if (rawRequired && hasVerdictInRequired) {
    next.required = rawRequired.filter(
      (k) => !(typeof k === "string" && isVerdictChannelSchemaKey(k)),
    );
  }
  if (rawProps && hasVerdictInProps && (hasTopLevelVerdict || isJtdRequiredProps)) {
    const keptProps: Record<string, unknown> = {};
    const movedOptProps: Record<string, unknown> = rawOptProps ? { ...rawOptProps } : {};
    for (const [k, v] of Object.entries(rawProps)) {
      if (isVerdictChannelSchemaKey(k)) {
        if (!hasTopLevelVerdict && !(k in movedOptProps)) {
          movedOptProps[k] = v;
        }
      } else {
        keptProps[k] = v;
      }
    }
    next.properties = keptProps;
    if (!hasTopLevelVerdict && Object.keys(movedOptProps).length > 0) {
      next.optionalProperties = movedOptProps;
    }
  }
  if (rawOptProps && hasVerdictInOptProps && hasTopLevelVerdict) {
    const keptOptProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawOptProps)) {
      if (!isVerdictChannelSchemaKey(k)) {
        keptOptProps[k] = v;
      }
    }
    next.optionalProperties = keptOptProps;
  }

  return next;
}


/** Non-blocking notice for a reviewsPeers role that yields without any structured verdict. */
export const MISSING_VERDICT_WARNING =
  'No structured verdict was recorded, so merge readiness will not count this delivery. If you verified the work, call `yield` again with the top-level `verdict: { "outcome": "pass" | "changes_requested" | "fail", "findings": [...] }`.';

const DIRTY_VERDICT_FILE_LIMIT = 20;

/** Warning for a verdict recorded while the target working copy was not clean. */
export function dirtyVerdictWarning(
  snapshot: GitTargetSnapshot,
  declaredCommit?: string,
): string {
  const files = snapshot.dirtyFiles ?? [];
  const rest = files.length - DIRTY_VERDICT_FILE_LIMIT;
  const binding = snapshot.treeHash
    ? `This verdict is bound to the current file contents (treeHash ${snapshot.treeHash.slice(0, 12)})`
    : "The current file contents could not be hashed, so this verdict is bound to no version";
  const head = snapshot.headCommit
    ? ` and does not count for the existing HEAD ${snapshot.headCommit.slice(0, 12)}`
    : "";
  return [
    `${declaredCommit ? `The declared commit "${declaredCommit}" was not bound` : "No commit was bound"}: the target working copy has uncommitted or untracked files.`,
    `${binding}${head}.`,
    ...(snapshot.treeHash
      ? ["It will match only a commit with exactly the same contents."]
      : []),
    ...(files.length > 0
      ? [
          `Files: ${files.slice(0, DIRTY_VERDICT_FILE_LIMIT).join(", ")}${rest > 0 ? ` (and ${rest} more)` : ""}.`,
        ]
      : []),
    "Re-verify on a clean merge commit and submit a new verdict.",
  ].join(" ");
}

export interface GitTargetSnapshot {
  readonly isGitRepo: boolean;
  readonly headCommit?: string;
  readonly clean?: boolean;
  readonly treeHash?: string;
  /** `git status` entries (uncommitted and untracked) when the working copy is not clean. */
  readonly dirtyFiles?: readonly string[];
}

export interface ResolvedVerdictTarget {
  readonly cwd: string;
  readonly snapshot: GitTargetSnapshot;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      env: sessionGitEnv(cwd, env),
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15_000,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

/**
 * Computes the authoritative git commit (when working tree is clean) or frozen tree hash
 * (via temporary `GIT_INDEX_FILE` + `git add -A && git write-tree`, when dirty) for `cwd`.
 */
export async function captureGitTargetSnapshot(cwd: string): Promise<GitTargetSnapshot> {
  if (!cwd || !fs.existsSync(cwd)) {
    return { isGitRepo: false };
  }
  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") {
    return { isGitRepo: false };
  }
  const headRaw = await runGit(cwd, ["rev-parse", "HEAD"]);
  const headCommit = headRaw?.trim() || undefined;
  const statusRaw = await runGit(cwd, ["-c", "core.quotePath=false", "status", "--porcelain"]);
  const clean = statusRaw !== undefined && statusRaw.trim().length === 0;
  const dirtyFiles = (statusRaw?.split("\n") ?? [])
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3));
  if (clean && headCommit) {
    return {
      isGitRepo: true,
      headCommit,
      clean: true,
    };
  }
  // Working tree has uncommitted changes (or unborn HEAD): compute frozen treeHash via a temp index.
  const tmpIndex = path.join(os.tmpdir(), `mira-verdict-index-${randomUUID()}`);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    // Seed temp index from HEAD if available so git add -A captures full tree cleanly.
    if (headCommit) {
      await runGit(cwd, ["read-tree", headCommit], env);
    }
    const added = await runGit(cwd, ["add", "-A"], env);
    if (added === undefined) {
      return {
        isGitRepo: true,
        ...(headCommit ? { headCommit } : {}),
        clean: false,
        dirtyFiles,
      };
    }
    const treeRaw = await runGit(cwd, ["write-tree"], env);
    const treeHash = treeRaw?.trim() || undefined;
    return {
      isGitRepo: true,
      ...(headCommit ? { headCommit } : {}),
      clean: false,
      dirtyFiles,
      ...(treeHash ? { treeHash } : {}),
    };
  } finally {
    try {
      fs.unlinkSync(tmpIndex);
    } catch {
      // ignore cleanup error
    }
  }
}

export interface WorkspaceChangeSet {
  /** Commit the change set is measured against (merge-base with `origin/HEAD`, else `HEAD~1`, else `HEAD`). */
  readonly baseRef?: string;
  /** Changed paths relative to the repo root: committed since `baseRef`, uncommitted, and untracked. */
  readonly files: readonly string[];
  /** Tracked-file patch against `baseRef` (omitted when unavailable or over the buffer limit). */
  readonly patch?: string;
}

async function runGitExitZero(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await execFileAsync("git", [...args], {
      cwd,
      env: sessionGitEnv(cwd, env),
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

export interface CollectWorkspaceChangesOptions {
  /** Known baseline commit SHA (e.g. `agent.isolation.diffBaseCommit ?? agent.isolation.baseCommit`). */
  readonly baseRef?: string;
  /** Known baseline branch name (e.g. `main`, `develop`). */
  readonly baseBranch?: string;
  /** Session opening `HEAD` commit: bounds workspace diff to changes made since session open. */
  readonly openingHeadSha?: string;
}

const DEFAULT_TRUNK_BRANCHES = new Set(["main", "master"]);

/**
 * Collects the change set a merge would carry for `cwd`: everything committed since the
 * resolved baseline commit/branch plus the working tree.
 *
 * Resolution priority:
 * 1. Explicit `options.baseRef` (validated commit SHA, e.g. worktree `baseCommit`)
 * 2. Merge-base with explicit `options.baseBranch` / `origin/<baseBranch>`
 * 3. Merge-base with `origin/HEAD`, `origin/main`, or `origin/master`
 * 4. On a non-default feature branch: merge-base with local `main`/`master`, else nearest
 *    merge-base with any other branch ref (e.g. `develop`/`trunk`), else branch root commit
 *    (`rev-list --max-parents=0 HEAD`) so multi-commit feature branches never miss early changes
 * 5. On a local-only trunk branch: `HEAD` when working tree is dirty (avoiding unrelated prior
 *    trunk commits), else `HEAD~1`, else `HEAD`
 */
export async function collectWorkspaceChanges(
  cwd: string,
  options?: CollectWorkspaceChangesOptions,
): Promise<WorkspaceChangeSet> {
  const headSha = (await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]))?.trim() || undefined;
  let baseRef: string | undefined;

  // 1. Explicit known baseline commit (e.g. isolated worktree baseCommit / diffBaseCommit)
  if (options?.baseRef?.trim()) {
    const verified = (
      await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${options.baseRef.trim()}^{commit}`])
    )?.trim();
    if (verified) {
      baseRef = verified;
    }
  }

  // 2. Explicit known baseline branch
  if (!baseRef && options?.baseBranch?.trim()) {
    const branch = options.baseBranch.trim();
    for (const candidate of [branch, `origin/${branch}`]) {
      const mb = (await runGit(cwd, ["merge-base", "HEAD", candidate]))?.trim();
      if (mb) {
        baseRef = mb;
        break;
      }
    }
  }

  // 2.5. Session opening HEAD: bound workspace diff to changes made since
  //      the session opened, unless HEAD moved onto a newer remote default branch tip.
  if (!baseRef && options?.openingHeadSha?.trim()) {
    const openingHead = options.openingHeadSha.trim();
    const mbOpening = (await runGit(cwd, ["merge-base", "HEAD", openingHead]))?.trim();
    if (mbOpening) {
      let chosen = mbOpening;
      for (const candidate of ["origin/HEAD", "origin/main", "origin/master"]) {
        const mbRemote = (await runGit(cwd, ["merge-base", "HEAD", candidate]))?.trim();
        if (!mbRemote) continue;
        if (
          mbRemote !== mbOpening &&
          (await runGitExitZero(cwd, ["merge-base", "--is-ancestor", mbOpening, mbRemote]))
        ) {
          chosen = mbRemote;
        }
        break;
      }
      baseRef = chosen;
    }
  }

  // 3. Remote default branch
  if (!baseRef) {
    baseRef = (await runGit(cwd, ["merge-base", "HEAD", "origin/HEAD"]))?.trim() || undefined;
  }
  if (!baseRef) {
    for (const remoteBase of ["origin/main", "origin/master"]) {
      const mb = (await runGit(cwd, ["merge-base", "HEAD", remoteBase]))?.trim();
      if (mb) {
        baseRef = mb;
        break;
      }
    }
  }

  const currentBranch = (await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() || "";
  const isNamedFeatureBranch =
    Boolean(currentBranch) &&
    currentBranch !== "HEAD" &&
    !DEFAULT_TRUNK_BRANCHES.has(currentBranch);

  // 4. Local main/master when on a feature branch
  if (!baseRef && isNamedFeatureBranch) {
    for (const localBase of ["main", "master"]) {
      const mb = (await runGit(cwd, ["merge-base", "HEAD", localBase]))?.trim();
      if (mb && mb !== headSha) {
        baseRef = mb;
        break;
      }
    }
  }

  // 5. Feature branch without origin/main/master: find nearest branch fork point (e.g. develop/trunk)
  //    or fall back to the root commit so multi-commit branches never drop early strict changes.
  if (!baseRef && isNamedFeatureBranch && headSha) {
    const refsRaw = await runGit(cwd, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
      "refs/remotes",
    ]);
    const otherRefs = (refsRaw?.split("\n") ?? [])
      .map((r) => r.trim())
      .filter((r) => Boolean(r) && r !== currentBranch && !r.endsWith("/HEAD"));
    let bestBase: string | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const ref of otherRefs) {
      const mb = (await runGit(cwd, ["merge-base", "HEAD", ref]))?.trim();
      if (!mb || mb === headSha) continue;
      const distRaw = (await runGit(cwd, ["rev-list", "--count", `${mb}..HEAD`]))?.trim();
      const dist = distRaw ? Number.parseInt(distRaw, 10) : Number.NaN;
      if (Number.isFinite(dist) && dist > 0 && dist < bestDistance) {
        bestDistance = dist;
        bestBase = mb;
      }
    }
    if (bestBase) {
      baseRef = bestBase;
    } else {
      const rootsRaw = await runGit(cwd, ["rev-list", "--max-parents=0", "HEAD"]);
      const rootSha = rootsRaw?.split("\n").map((s) => s.trim()).find(Boolean);
      if (rootSha && rootSha !== headSha) {
        baseRef = rootSha;
      }
    }
  }

  // 6. Local-only trunk (or detached HEAD) fallback
  if (!baseRef) {
    const statusRaw = await runGit(cwd, ["status", "--porcelain"]);
    const hasWorkingTreeChanges = Boolean(statusRaw && statusRaw.trim().length > 0);
    if (hasWorkingTreeChanges && headSha) {
      baseRef = headSha;
    } else {
      baseRef =
        (await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD~1"]))?.trim() ||
        headSha;
    }
  }

  const [namesRaw, untrackedRaw, patchRaw] = await Promise.all([
    baseRef ? runGit(cwd, ["diff", "--name-only", baseRef]) : Promise.resolve(undefined),
    runGit(cwd, ["ls-files", "--others", "--exclude-standard"]),
    baseRef ? runGit(cwd, ["diff", baseRef]) : Promise.resolve(undefined),
  ]);
  const files = new Set<string>();
  for (const raw of [namesRaw, untrackedRaw]) {
    for (const line of raw?.split("\n") ?? []) {
      const f = line.trim();
      if (f) files.add(f);
    }
  }
  return {
    ...(baseRef ? { baseRef } : {}),
    files: Array.from(files),
    ...(patchRaw ? { patch: patchRaw } : {}),
  };
}

export async function resolveCommitTreeHash(
  cwd: string,
  commitSha: string,
): Promise<string | undefined> {
  if (!cwd || !commitSha) return undefined;
  const raw = await runGit(cwd, ["rev-parse", `${commitSha}^{tree}`]);
  return raw?.trim() || undefined;
}

/**
 * Resolves a verifier-declared `commit` against linked git worktrees and branch / PR head refs
 * of the repository containing `cwd`.
 *
 * Only active worktree HEADs and ref tips (`refs/heads/...`, `refs/remotes/...`, `refs/pull/<n>/head`)
 * are accepted — stale ancestor commits or nonexistent SHAs remain rejected.
 */
export async function resolveVerdictCommitInRepo(
  cwd: string,
  providedCommit: string,
): Promise<ResolvedVerdictTarget | undefined> {
  if (!cwd || !providedCommit.trim() || !fs.existsSync(cwd)) return undefined;

  // 1. Linked git worktrees (covers isolated/manual worktrees and detached HEADs).
  const wtRaw = await runGit(cwd, ["worktree", "list", "--porcelain"]);
  if (wtRaw) {
    let curPath: string | undefined;
    let curHead: string | undefined;
    const matchWorktree = async (): Promise<ResolvedVerdictTarget | undefined> => {
      if (
        curPath &&
        curHead &&
        doesProvidedCommitMatchHead(providedCommit, curHead) &&
        fs.existsSync(curPath)
      ) {
        const snapshot = await captureGitTargetSnapshot(curPath);
        if (snapshot.isGitRepo && snapshot.headCommit) {
          return { cwd: curPath, snapshot };
        }
      }
      return undefined;
    };
    for (const rawLine of wtRaw.split("\n")) {
      const line = rawLine.trim();
      if (!line) {
        const hit = await matchWorktree();
        if (hit) return hit;
        curPath = undefined;
        curHead = undefined;
        continue;
      }
      if (line.startsWith("worktree ")) {
        curPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        curHead = line.slice("HEAD ".length).trim();
      }
    }
    const lastHit = await matchWorktree();
    if (lastHit) return lastHit;
  }

  // 2. Branch / remote / PR head refs (`refs/heads/*`, `refs/remotes/*`, `refs/pull/*/head`).
  const refsRaw = await runGit(cwd, [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    "refs/heads",
    "refs/remotes",
    "refs/pull",
  ]);
  if (refsRaw) {
    for (const rawLine of refsRaw.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const sha = line.slice(0, space).trim();
      const refName = line.slice(space + 1).trim();
      const isAllowedRef =
        refName.startsWith("refs/heads/") ||
        refName.startsWith("refs/remotes/") ||
        /^refs\/pull\/[^/]+\/head$/.test(refName);
      if (!isAllowedRef) continue;
      if (doesProvidedCommitMatchHead(providedCommit, sha)) {
        return {
          cwd,
          snapshot: {
            isGitRepo: true,
            headCommit: sha,
            clean: true,
          },
        };
      }
    }
  }

  return undefined;
}

export function doesProvidedCommitMatchHead(provided: string, headSha: string): boolean {
  const a = provided.trim().toLowerCase();
  const b = headSha.trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 7 && b.startsWith(a)) return true;
  return false;
}

export function verdictMatchesCommit(
  verdict: AgentVerdict,
  headSha: string,
  headTreeHash?: string,
): boolean {
  const normalizedHead = headSha.trim().toLowerCase();
  if (verdict.commit && verdict.commit.trim().toLowerCase() === normalizedHead) {
    return true;
  }
  if (
    verdict.treeHash &&
    headTreeHash &&
    verdict.treeHash.trim().toLowerCase() === headTreeHash.trim().toLowerCase()
  ) {
    return true;
  }
  return false;
}
