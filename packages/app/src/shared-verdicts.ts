/**
 * Cross-host shared verdicts.
 *
 * A verdict is published as `refs/verdicts/<target>/<kind>-<id>` on `origin`, where `<target>` is
 * the reviewed commit SHA or frozen tree hash. The ref points to a commit object (empty tree)
 * whose message is `key=value` lines. Pushing a new ref is the atomic "write once" step: a second
 * writer with a different object is rejected as non-fast-forward. Any tool with git access can
 * read and write these refs; Mira only depends on the protocol, never on another tool's code.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentVerdict, AgentVerdictKind, AgentVerdictOutcome } from "@mira/store-api";
import type { VerdictCandidate } from "./team-rigor.ts";
import { sessionGitEnv } from "./untrusted-worktree.ts";

const execFileAsync = promisify(execFile);

export const SHARED_VERDICT_REF_PREFIX = "refs/verdicts/";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const OUTCOMES: Record<AgentVerdictOutcome, true> = { pass: true, changes_requested: true, fail: true };
const KINDS: Record<AgentVerdictKind, true> = { gate: true, review: true };
const SAFE_SEGMENT = /[^A-Za-z0-9._-]+/g;

export interface SharedVerdictIdentity {
  /** Stable id of the verifier instance (agent id); becomes part of the ref name. */
  readonly id: string;
  /**
   * Ref slot override. A verifier that yields again (continuation) must not reuse its first
   * ref: `origin` rejects the non-fast-forward update. Defaults to `id`.
   */
  readonly slot?: string;
  readonly name: string;
  /** Producing tool, e.g. `mira`, `omp`. */
  readonly tool: string;
}

export type PublishSharedVerdictResult =
  | { readonly status: "published"; readonly ref: string }
  | { readonly status: "skipped"; readonly reason: "no_target" | "no_origin" }
  | { readonly status: "failed"; readonly reason: string };

async function runGitDetailed(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly error: string }> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 20_000,
      env: { ...sessionGitEnv(cwd), GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, stdout };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    const reason = (e.stderr ?? e.message ?? "git failed").trim().split("\n")[0] ?? "git failed";
    return { ok: false, error: reason };
  }
}

async function git(cwd: string, args: readonly string[]): Promise<string | undefined> {
  const res = await runGitDetailed(cwd, args);
  return res.ok ? res.stdout : undefined;
}

export function sharedVerdictRef(verdict: AgentVerdict, id: string): string | undefined {
  const target = (verdict.commit ?? verdict.treeHash)?.trim().toLowerCase();
  const safeId = id.replace(SAFE_SEGMENT, "-").replace(/^-+|-+$/g, "");
  if (!target || !safeId) return undefined;
  return `${SHARED_VERDICT_REF_PREFIX}${target}/${verdict.kind}-${safeId}`;
}

/** One `key=value` per line; values are single-line (newlines collapsed). */
export function formatSharedVerdictMessage(
  verdict: AgentVerdict,
  identity: SharedVerdictIdentity,
): string {
  const line = (k: string, v: string | number | undefined): string =>
    v === undefined || v === "" ? "" : `${k}=${String(v).replace(/\s*\n\s*/g, " ")}\n`;
  return (
    `verdict ${verdict.kind} ${verdict.outcome}\n\n` +
    line("kind", verdict.kind) +
    line("outcome", verdict.outcome) +
    line("commit", verdict.commit) +
    line("treeHash", verdict.treeHash) +
    line("role", verdict.role) +
    line("vendor", verdict.vendor) +
    line("servedModel", verdict.servedModel) +
    line("id", identity.id) +
    line("name", identity.name) +
    line("tool", identity.tool) +
    line("at", new Date(verdict.at).toISOString()) +
    line("findings", verdict.findings.length)
  );
}

export function parseSharedVerdictMessage(
  message: string,
): { readonly candidate: VerdictCandidate; readonly tool?: string } | undefined {
  const kv = new Map<string, string>();
  for (const raw of message.split("\n")) {
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    kv.set(raw.slice(0, eq).trim(), raw.slice(eq + 1).trim());
  }
  const kind = kv.get("kind") as AgentVerdictKind | undefined;
  const outcome = kv.get("outcome") as AgentVerdictOutcome | undefined;
  const id = kv.get("id");
  const role = kv.get("role");
  const commit = kv.get("commit");
  const treeHash = kv.get("treeHash");
  const at = Date.parse(kv.get("at") ?? "");
  if (!kind || !Object.hasOwn(KINDS, kind) || !outcome || !Object.hasOwn(OUTCOMES, outcome)) {
    return undefined;
  }
  if (!id || !role || (!commit && !treeHash) || !Number.isFinite(at)) return undefined;
  const vendor = kv.get("vendor");
  const servedModel = kv.get("servedModel");
  const tool = kv.get("tool");
  return {
    candidate: {
      agentId: id,
      agentName: kv.get("name") ?? id,
      role,
      verdict: {
        outcome,
        kind,
        ...(commit ? { commit } : {}),
        ...(treeHash ? { treeHash } : {}),
        findings: [],
        role,
        ...(vendor ? { vendor } : {}),
        ...(servedModel ? { servedModel } : {}),
        at,
      },
    },
    ...(tool ? { tool } : {}),
  };
}

/**
 * Publishes `verdict` to `origin`. Returns the ref on success, `undefined` when the repo has no
 * origin, the verdict has no target, or the push was rejected (ref already holds another object).
 */
/**
 * Publishes `verdict` to `origin` with structured status so callers can distinguish expected skips
 * (no target commit/tree or no `origin` remote) from genuine push failures.
 */
export async function publishSharedVerdictDetailed(
  cwd: string,
  verdict: AgentVerdict,
  identity: SharedVerdictIdentity,
): Promise<PublishSharedVerdictResult> {
  const ref = sharedVerdictRef(verdict, identity.slot ?? identity.id);
  if (!ref) return { status: "skipped", reason: "no_target" };
  if ((await git(cwd, ["remote", "get-url", "origin"])) === undefined) {
    return { status: "skipped", reason: "no_origin" };
  }
  const commitRes = await runGitDetailed(cwd, [
    "commit-tree",
    EMPTY_TREE,
    "-m",
    formatSharedVerdictMessage(verdict, identity),
  ]);
  const sha = commitRes.ok ? commitRes.stdout.trim() : "";
  if (!commitRes.ok || !sha) {
    return { status: "failed", reason: commitRes.ok ? "empty commit-tree sha" : commitRes.error };
  }
  const pushRes = await runGitDetailed(cwd, ["push", "--quiet", "origin", `${sha}:${ref}`]);
  if (!pushRes.ok) {
    return { status: "failed", reason: pushRes.error };
  }
  return { status: "published", ref };
}

export async function publishSharedVerdict(
  cwd: string,
  verdict: AgentVerdict,
  identity: SharedVerdictIdentity,
): Promise<string | undefined> {
  const res = await publishSharedVerdictDetailed(cwd, verdict, identity);
  return res.status === "published" ? res.ref : undefined;
}

/** Reads shared verdicts on `origin` for each target (commit SHA / tree hash). */
export async function fetchSharedVerdicts(
  cwd: string,
  targets: readonly (string | undefined)[],
): Promise<VerdictCandidate[]> {
  const wanted = Array.from(
    new Set(targets.map((t) => t?.trim().toLowerCase()).filter((t): t is string => Boolean(t))),
  );
  if (wanted.length === 0) return [];
  const refspecs = wanted.map((t) => `+${SHARED_VERDICT_REF_PREFIX}${t}/*:${SHARED_VERDICT_REF_PREFIX}${t}/*`);
  if ((await git(cwd, ["fetch", "--quiet", "--no-tags", "origin", ...refspecs])) === undefined) {
    return [];
  }
  const out = await git(cwd, [
    "for-each-ref",
    "--format=%(contents)%00",
    ...wanted.map((t) => `${SHARED_VERDICT_REF_PREFIX}${t}/`),
  ]);
  const result: VerdictCandidate[] = [];
  for (const chunk of out?.split("\0") ?? []) {
    const parsed = parseSharedVerdictMessage(chunk);
    if (parsed) result.push(parsed.candidate);
  }
  return result;
}
