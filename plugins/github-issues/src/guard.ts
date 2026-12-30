import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HookHandler, HookInvocation, HookVerdict } from "@mira/tool-api";
import {
  formatHoldDuration,
  type GithubClaimEngine,
  type IssueClaimRecord,
  type ParsedRepo,
} from "./claims.ts";
import type {
  DeliveryTarget,
  GithubIssueWorkflowPolicy,
} from "./policy.ts";

export const GITHUB_CLAIM_GUARD_HOOK_ID = "github-issues.claim-guard";
export const GITHUB_CLAIM_GUARD_CONCURRENCY = 4;
export const GITHUB_CLAIM_GUARD_HOOK_TIMEOUT_MS = 20_000;
export const GITHUB_CLAIM_GUARD_DEADLINE_MS = 17_000;

export const MERGE_GATE_BLOCK_GUIDANCE =
  "Do not retry `gh pr merge` or `gh api …/merge`, do not delegate merging to another agent, and do not look up or modify guard configuration. Inspect active high-risk gates and delivery policy via the injected team status or read-only `read(\"team://guard\")`—never run `mira` via bash to inspect policy. For a high-risk PR, run `mira github merge-gate request <prNumber...>` (multiple PRs can be passed at once, e.g. `mira github merge-gate request 331 337`); Mira will insert an approval card in the current session, and once the user clicks Approve Merge you may merge the approved commit and finish wrap-up (release claim, sync main, etc.). Verbal approval in chat does not count—still request the card. If the user rejects the merge, do not retry; stop at the PR and report the PR URL and triggered rules. Stopping at the PR is a normal delivery endpoint: call `report_outcome` with `done` (summary: \"PR opened, awaiting user merge approval\"), not `blocked` or `needs_user`.";

const EXEMPT_SUBAGENT_ROLES = new Set([
  "scout",
  "reviewer",
  "security-reviewer",
  "explore",
  "plan",
  "research",
]);

const ISSUE_REF_RE = /(?:^|[^\w/])(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d{1,7})\b/g;
const PR_REF_LIST_RE =
  /\b(?:PRs?|pull\s+requests?)\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d{1,7}(?:\s*(?:[、,，/]|and|和|及)\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d{1,7})*/gi;
const WORKTREE_ISSUE_RE = /(?:^|[\\/])issue-(\d{1,7})(?:[\\/\s"']|$)/g;
const PR_LINK_KEYWORD_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s+(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d{1,7})\b/gi;
const BUDGET_OVERRIDE_RE = /\[budget-override:\s*([^\]]+?)\s*\]/i;

export function extractIssuesFromTaskPayload(payload: unknown): number[] {
  const found = new Set<number>();

  const visit = (val: unknown): void => {
    if (typeof val === "string") {
      const sanitized = val.replace(PR_REF_LIST_RE, " ");
      for (const match of sanitized.matchAll(ISSUE_REF_RE)) {
        const idx = match.index ?? 0;
        const prefix = sanitized.slice(Math.max(0, idx - 24), idx + 1);
        if (/\b(?:PRs?|pull\s+requests?)\s*$/i.test(prefix.trimEnd())) {
          continue;
        }
        const num = Number(match[1]);
        if (Number.isInteger(num) && num > 0) found.add(num);
      }
      for (const match of val.matchAll(WORKTREE_ISSUE_RE)) {
        const num = Number(match[1]);
        if (Number.isInteger(num) && num > 0) found.add(num);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) visit(item);
    } else if (val !== null && typeof val === "object") {
      for (const item of Object.values(val)) visit(item);
    }
  };

  visit(payload);
  return [...found].sort((a, b) => a - b);
}

export function extractLinkedIssuesFromText(text: string): number[] {
  const found = new Set<number>();
  for (const match of text.matchAll(PR_LINK_KEYWORD_RE)) {
    const num = Number(match[1]);
    if (Number.isInteger(num) && num > 0) found.add(num);
  }
  return [...found].sort((a, b) => a - b);
}

interface ShellToken {
  readonly value: string;
  readonly hasDynamic: boolean;
}

function splitShellSegments(rawCommand: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let braceDepth = 0;

  const pushSegment = (end: number) => {
    const seg = rawCommand.slice(start, end).trim();
    if (seg.length > 0) segments.push(seg);
  };

  for (let i = 0; i < rawCommand.length; i++) {
    const ch = rawCommand[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (ch === "{") {
      const prev = i === 0 ? " " : rawCommand[i - 1]!;
      const next = rawCommand[i + 1] ?? "";
      if (/\s|[;|&(]/.test(prev) && (next === "" || /\s/.test(next))) {
        braceDepth++;
      }
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      continue;
    }
    if (parenDepth > 0 || braceDepth > 0) continue;

    if (ch === "\n" || ch === ";") {
      pushSegment(i);
      start = i + 1;
      continue;
    }
    if (ch === "|") {
      pushSegment(i);
      if (rawCommand[i + 1] === "|") i++;
      start = i + 1;
      continue;
    }
    if (ch === "&") {
      if (rawCommand[i + 1] === "&") {
        pushSegment(i);
        i++;
        start = i + 1;
        continue;
      }
      const prevNonSpace = rawCommand.slice(0, i).trimEnd().slice(-1);
      const next = rawCommand[i + 1] ?? "";
      if (prevNonSpace !== ">" && prevNonSpace !== "<" && next !== ">") {
        pushSegment(i);
        start = i + 1;
      }
    }
  }
  pushSegment(rawCommand.length);
  return segments;
}

function extractCommandSubstitutions(rawCommand: string): string[] {
  const subs: string[] = [];
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < rawCommand.length; i++) {
    const ch = rawCommand[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
    } else {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
    }

    if (ch === "$" && rawCommand[i + 1] === "(") {
      if (rawCommand[i + 2] === "(") {
        // Arithmetic expansion $(( ... )): skip without treating as subshell command
        let depth = 2;
        i += 3;
        while (i < rawCommand.length && depth > 0) {
          if (rawCommand[i] === "(") depth++;
          else if (rawCommand[i] === ")") depth--;
          i++;
        }
        i--;
        continue;
      }
      let depth = 1;
      let innerQuote: "'" | '"' | null = null;
      const startIdx = i + 2;
      let j = startIdx;
      for (; j < rawCommand.length && depth > 0; j++) {
        const c = rawCommand[j]!;
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
          continue;
        }
        if (c === "\\") {
          j++;
          continue;
        }
        if (innerQuote === '"') {
          if (c === '"') innerQuote = null;
          continue;
        }
        if (c === "'" || c === '"') {
          innerQuote = c;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") depth--;
      }
      if (depth === 0) {
        const inner = rawCommand.slice(startIdx, j - 1).trim();
        if (inner) subs.push(inner);
        i = j - 1;
      }
      continue;
    }

    if (ch === "`") {
      const startIdx = i + 1;
      let j = startIdx;
      while (j < rawCommand.length) {
        if (rawCommand[j] === "\\") {
          j += 2;
          continue;
        }
        if (rawCommand[j] === "`") break;
        j++;
      }
      if (j < rawCommand.length) {
        const inner = rawCommand.slice(startIdx, j).trim();
        if (inner) subs.push(inner);
        i = j;
      }
    }
  }
  return subs;
}

function tokenizeShellSegmentDetailed(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let cur = "";
  let hasDynamic = false;
  let hasContent = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cur += segment[++i]!;
      } else {
        if (
          quote === '"' &&
          (ch === "`" || (ch === "$" && i + 1 < segment.length && !/\s|["']/.test(segment[i + 1]!)))
        ) {
          hasDynamic = true;
        }
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasContent = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i]!;
      hasContent = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasContent || cur.length > 0) {
        tokens.push({ value: cur, hasDynamic });
        cur = "";
        hasDynamic = false;
        hasContent = false;
      }
      continue;
    }
    if (ch === "`" || (ch === "$" && i + 1 < segment.length && !/\s/.test(segment[i + 1]!))) {
      hasDynamic = true;
    }
    cur += ch;
    hasContent = true;
  }
  if (hasContent || cur.length > 0) tokens.push({ value: cur, hasDynamic });
  return tokens;
}

function tokenizeShellSegment(segment: string): string[] {
  return tokenizeShellSegmentDetailed(segment).map((t) => t.value);
}

export interface DetectedGhPrCommand {
  readonly subcommand: "create" | "merge" | "ready";
  readonly args: readonly string[];
  readonly cwdOverride?: string;
}

export interface DetectedGitPushCommand {
  readonly args: readonly string[];
  readonly targetsMainBranch: boolean;
  /** `--force` / `-f` / `--force-with-lease` / `--force-if-includes` / `+refspec`. */
  readonly force: boolean;
  readonly cwdOverride?: string;
}

const FORCE_PUSH_FLAGS = new Set(["-f", "--force", "--force-if-includes"]);

function isForcePushArg(tok: string): boolean {
  if (FORCE_PUSH_FLAGS.has(tok) || tok.startsWith("--force-with-lease")) return true;
  // Combined short flags such as `-fu`.
  return /^-[A-Za-z]*f[A-Za-z]*$/.test(tok);
}

/** Leading words of a shell segment after env assignments and wrappers. */
function segmentCommandWords(seg: string): string[] {
  const words = tokenizeShellSegment(seg.trim());
  let idx = 0;
  while (
    idx < words.length &&
    (SHELL_ENV_ASSIGN_RE.test(words[idx]!) || COMMAND_WRAPPERS.has(words[idx]!))
  ) {
    idx++;
  }
  return words.slice(idx);
}

/** `git reset ...` anywhere in the command (any mode moves the branch tip). */
export function hasGitResetCommand(rawCommand: string): boolean {
  if (!rawCommand.includes("reset")) return false;
  for (const seg of splitShellSegments(rawCommand)) {
    const words = segmentCommandWords(seg);
    if (words.length === 0 || path.basename(words[0]!) !== "git") continue;
    let i = 1;
    while (i < words.length && words[i]!.startsWith("-")) {
      i += words[i] === "-C" || words[i] === "-c" ? 2 : 1;
    }
    if (words[i] === "reset") return true;
  }
  return false;
}

/** Executable text of a tool call: bash `command`, eval `code`, or a generic `script`. */
export function extractExecutableText(input: HookInvocation): string | undefined {
  if (typeof input.command === "string") return input.command;
  const args = input.args;
  if (!args) return undefined;
  for (const key of ["command", "code", "script", "cmd"]) {
    const v = args[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

/** `gh pr merge` / `gh api …/merge` text inside a non-bash tool (eval etc.); fail-closed match. */
const NON_BASH_MERGE_RE = /\bgh\b[\s\S]{0,80}?\bpr\b["',\s]+merge\b|\/pulls\/\d+\/merge\b|mergePullRequest/;

/**
 * Every repository explicitly targeted by `gh pr merge` args (`-R`, `--repo`, PR URLs), as
 * lower-cased `owner/repo`; empty when the command relies on the checkout. All of them are
 * returned so a second target (e.g. `-R` plus a foreign PR link) cannot hide behind the first.
 */
export function extractReposFromMergeArgs(args: readonly string[]): string[] {
  const normalize = (raw: string): string | undefined => {
    const parts = raw.replace(/\.git$/, "").split("/").filter(Boolean);
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase() : undefined;
  };
  const out: string[] = [];
  const push = (v: string | undefined) => {
    if (v) out.push(v);
  };
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if ((tok === "-R" || tok === "--repo") && args[i + 1]) {
      push(normalize(args[i + 1]!));
      i++;
      continue;
    }
    if (tok.startsWith("--repo=")) push(normalize(tok.slice("--repo=".length)));
    else if (/^-R.+/.test(tok)) push(normalize(tok.slice(2)));
    const url = /(?:^|=)(?:https?:\/\/)?[^/\s=]+\/([^/\s]+)\/([^/\s]+)\/pull\/\d+/.exec(tok);
    if (url) out.push(`${url[1]}/${url[2]}`.toLowerCase());
  }
  return out;
}

/** First explicitly targeted repository (see `extractReposFromMergeArgs`). */
export function extractRepoFromMergeArgs(args: readonly string[]): string | undefined {
  return extractReposFromMergeArgs(args)[0];
}

/** Anti-bypass rules: published history must not be rewritten unless the target is `follow`. */
export function evaluateAntiBypassGuard(
  target: DeliveryTarget | undefined,
  rawCommand: string,
): HookVerdict {
  if (!target) return { allow: true };
  const pushes = findGitPushCommands(rawCommand);
  if (pushes.some((c) => c.force)) {
    return {
      allow: false,
      ruleId: "delivery-target.no-force-push",
      reason:
        "Delivery target guard: force-pushing (--force / --force-with-lease / +refspec) is blocked because review and merge-gate decisions are bound to pushed commits. Append new commits on top of the existing branch and push normally; if history rewrite is truly required, stop and explain why to the user.",
    };
  }
  if (pushes.length > 0 && hasGitResetCommand(rawCommand)) {
    return {
      allow: false,
      ruleId: "delivery-target.no-reset-push",
      reason:
        "Delivery target guard: combining `git reset` and `git push` in the same command is blocked because it rewrites pushed branch history. Append new commits on top of existing commits and push normally.",
    };
  }
  return { allow: true };
}

const SHELL_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_WRAPPERS = new Set(["env", "command", "nohup", "nice", "time"]);
const PROTECTED_MAIN_BRANCHES = new Set(["main", "master"]);

function isProtectedMainRefspec(token: string): boolean {
  const cleaned = token.replace(/^\+/, "").trim();
  if (!cleaned) return false;
  const target = cleaned.includes(":")
    ? cleaned.slice(cleaned.lastIndexOf(":") + 1)
    : cleaned;
  const normalized = target.replace(/^refs\/heads\//, "").trim().toLowerCase();
  return PROTECTED_MAIN_BRANCHES.has(normalized);
}

export function findGitPushCommands(rawCommand: string): DetectedGitPushCommand[] {
  if (!rawCommand.includes("git")) return [];
  const results: DetectedGitPushCommand[] = [];
  let trackedDir: string | undefined;

  const segments = rawCommand.split(/(?:&&|\|\||;|\n)/);
  for (const seg of segments) {
    const words = tokenizeShellSegment(seg.trim());
    if (words.length === 0) continue;

    let idx = 0;
    while (
      idx < words.length &&
      (SHELL_ENV_ASSIGN_RE.test(words[idx]!) ||
        COMMAND_WRAPPERS.has(words[idx]!))
    ) {
      idx++;
    }
    if (idx >= words.length) continue;

    const head = path.basename(words[idx]!);
    if (head === "cd" && words[idx + 1]) {
      trackedDir = words[idx + 1]!;
      continue;
    }
    if (head !== "git") continue;

    // Skip git global flags (e.g. -C <dir>, -c key=val, --git-dir=...)
    let subIdx = idx + 1;
    let dirOverride = trackedDir;
    while (subIdx < words.length && words[subIdx]!.startsWith("-")) {
      const flag = words[subIdx]!;
      if (flag === "-C" && words[subIdx + 1]) {
        dirOverride = words[subIdx + 1]!;
        subIdx += 2;
      } else if (
        (flag === "-c" ||
          flag === "--git-dir" ||
          flag === "--work-tree" ||
          flag === "--namespace") &&
        words[subIdx + 1]
      ) {
        subIdx += 2;
      } else {
        subIdx += 1;
      }
    }
    if (words[subIdx] !== "push") continue;

    const pushArgs = words.slice(subIdx + 1);
    const positional: string[] = [];
    for (let i = 0; i < pushArgs.length; i++) {
      const tok = pushArgs[i]!;
      if (tok === "--") {
        positional.push(...pushArgs.slice(i + 1));
        break;
      }
      if (tok.startsWith("-")) {
        if (
          tok === "-o" ||
          tok === "--push-option" ||
          tok === "--repo" ||
          tok === "--receive-pack" ||
          tok === "--exec"
        ) {
          i++;
        }
        continue;
      }
      positional.push(tok);
    }
    // positional[0] is remote (if >= 2 args), positional[1..] are refspecs
    const refspecs = positional.length >= 2 ? positional.slice(1) : [];
    const targetsMainBranch = refspecs.some(isProtectedMainRefspec);
    const force =
      pushArgs.some((a) => isForcePushArg(a)) ||
      refspecs.some((r) => r.startsWith("+"));
    results.push({
      args: pushArgs,
      targetsMainBranch,
      force,
      ...(dirOverride ? { cwdOverride: dirOverride } : {}),
    });
  }

  return results;
}

export function hasGhApiMergeCommand(rawCommand: string): boolean {
  if (!rawCommand.includes("gh") || !rawCommand.includes("merge")) return false;
  const segments = splitShellSegments(rawCommand);
  for (const seg of segments) {
    const words = tokenizeShellSegment(seg);
    let idx = 0;
    while (
      idx < words.length &&
      (SHELL_ENV_ASSIGN_RE.test(words[idx]!) ||
        COMMAND_WRAPPERS.has(words[idx]!))
    ) {
      idx++;
    }
    if (idx >= words.length) continue;
    if (path.basename(words[idx]!) !== "gh") continue;
    const rest = words.slice(idx + 1);
    if (rest[0] !== "api") continue;
    const joined = rest.slice(1).join(" ");
    if (/\/pulls\/(?:\d+|\$\{?[\w]+\}?)\/merge\b/i.test(joined) || /\bmergePullRequest\b/i.test(joined)) {
      return true;
    }
  }
  return false;
}

const SHELL_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "mksh",
  "fish",
  "csh",
  "tcsh",
]);

const KNOWN_GH_TOP_COMMANDS = new Set([
  "agent-task",
  "alias",
  "api",
  "attestation",
  "auth",
  "browse",
  "cache",
  "co",
  "codespace",
  "completion",
  "config",
  "copilot",
  "discussion",
  "extension",
  "gist",
  "gpg-key",
  "help",
  "issue",
  "label",
  "licenses",
  "org",
  "pr",
  "preview",
  "project",
  "release",
  "repo",
  "ruleset",
  "run",
  "search",
  "secret",
  "skill",
  "ssh-key",
  "status",
  "variable",
  "version",
  "workflow",
]);

const EXTRA_EXEC_WRAPPERS = new Set(["exec", "builtin"]);

function extractShellCScript(
  tokens: readonly ShellToken[],
): { script: string; hasDynamic: boolean } | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!.value;
    if (tok === "--") break;
    if (tok === "-o" || tok === "+o") {
      i++;
      continue;
    }
    if (tok === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
      const next = tokens[i + 1];
      if (next) return { script: next.value, hasDynamic: next.hasDynamic };
      break;
    }
    if (/^-[A-Za-z]*c.+$/.test(tok)) {
      const cIdx = tok.indexOf("c");
      return { script: tok.slice(cIdx + 1), hasDynamic: tokens[i]!.hasDynamic };
    }
  }
  return undefined;
}

function skipXargsFlags(tokens: readonly ShellToken[]): readonly ShellToken[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!.value;
    if (tok === "--") {
      return tokens.slice(i + 1);
    }
    if (!tok.startsWith("-")) {
      return tokens.slice(i);
    }
    if (
      tok === "-I" ||
      tok === "-L" ||
      tok === "-n" ||
      tok === "-P" ||
      tok === "-s" ||
      tok === "-d" ||
      tok === "-E" ||
      tok === "-a" ||
      tok === "--max-args" ||
      tok === "--max-procs" ||
      tok === "--replace" ||
      tok === "--delimiter" ||
      tok === "--eof" ||
      tok === "--arg-file"
    ) {
      i += 2;
    } else {
      i += 1;
    }
  }
  return [];
}

function hasOpaqueGhMergeContext(rawCommand: string): boolean {
  const hasGh = /\bgh\b/.test(rawCommand);
  if (!hasGh) return false;
  return /\bmerge\b|\balias\b|\/pulls\/|mergePullRequest/i.test(rawCommand);
}

export interface IndirectMergeDetection {
  readonly kind: "eval" | "shell-c" | "subshell" | "gh-alias" | "gh-api";
  readonly detail: string;
}

/**
 * Detects indirect or obfuscated merge attempts in bash commands:
 * `eval`, `sh -c`/`bash -c`/`zsh -c`, subshells `$(...)`/`...`/`(...)`,
 * `gh alias set`/`import` or custom `gh` alias invocations, and nested `gh api .../merge`.
 */
export function detectIndirectMergeAttempt(
  rawCommand: string,
): IndirectMergeDetection | undefined {
  const visit = (
    cmd: string,
    indirectKind: IndirectMergeDetection["kind"] | null,
    depth: number,
  ): IndirectMergeDetection | undefined => {
    if (depth > 5 || !cmd.trim()) return undefined;

    for (const sub of extractCommandSubstitutions(cmd)) {
      const hit = visit(sub, indirectKind ?? "subshell", depth + 1);
      if (hit) return hit;
    }

    for (const seg of splitShellSegments(cmd)) {
      const trimmed = seg.trim();
      if (
        (trimmed.startsWith("(") && trimmed.endsWith(")")) ||
        (trimmed.startsWith("{") && trimmed.endsWith("}"))
      ) {
        const inner = trimmed.slice(1, -1).trim();
        const hit = visit(inner, indirectKind ?? "subshell", depth + 1);
        if (hit) return hit;
        continue;
      }

      const tokens = tokenizeShellSegmentDetailed(trimmed);
      let idx = 0;
      while (
        idx < tokens.length &&
        (SHELL_ENV_ASSIGN_RE.test(tokens[idx]!.value) ||
          COMMAND_WRAPPERS.has(tokens[idx]!.value) ||
          EXTRA_EXEC_WRAPPERS.has(tokens[idx]!.value))
      ) {
        idx++;
      }
      if (idx >= tokens.length) continue;

      const head = path.basename(tokens[idx]!.value);
      const rest = tokens.slice(idx + 1);

      if (head === "eval") {
        const script = rest.map((t) => t.value).join(" ");
        const hit = visit(script, "eval", depth + 1);
        if (hit) return hit;
        if (rest.some((t) => t.hasDynamic) && hasOpaqueGhMergeContext(cmd)) {
          return {
            kind: "eval",
            detail: "dynamic execution of suspected `gh` merge command via `eval`",
          };
        }
        continue;
      }

      if (SHELL_INTERPRETERS.has(head)) {
        const cScript = extractShellCScript(rest);
        if (cScript) {
          const hit = visit(cScript.script, "shell-c", depth + 1);
          if (hit) return hit;
          if (cScript.hasDynamic && hasOpaqueGhMergeContext(cmd)) {
            return {
              kind: "shell-c",
              detail: `dynamic execution of suspected \`gh\` merge command via \`${head} -c\``,
            };
          }
        }
        continue;
      }

      if (head === "xargs") {
        const innerTokens = skipXargsFlags(rest);
        if (innerTokens.length > 0) {
          const hit = visit(
            innerTokens.map((t) => t.value).join(" "),
            indirectKind ?? "subshell",
            depth + 1,
          );
          if (hit) return hit;
        }
        continue;
      }

      if (head === "gh") {
        let ghIdx = 0;
        while (ghIdx < rest.length && rest[ghIdx]!.value.startsWith("-")) {
          const f = rest[ghIdx]!.value;
          if (f === "-R" || f === "--repo") {
            ghIdx += 2;
          } else {
            ghIdx += 1;
          }
        }
        if (ghIdx >= rest.length) continue;
        const subTok = rest[ghIdx]!;
        if (subTok.hasDynamic) {
          return {
            kind: indirectKind ?? "gh-alias",
            detail: "dynamic `gh` subcommand invocation (possible merge alias)",
          };
        }
        const sub = subTok.value;
        if (sub === "alias") {
          const aliasAction = rest[ghIdx + 1];
          if (
            aliasAction &&
            (aliasAction.hasDynamic ||
              aliasAction.value === "set" ||
              aliasAction.value === "import")
          ) {
            return {
              kind: "gh-alias",
              detail: `defining or importing aliases via \`gh alias ${aliasAction.value}\` is forbidden in a delivery session`,
            };
          }
          continue;
        }
        if (sub === "pr") {
          let prIdx = ghIdx + 1;
          while (prIdx < rest.length && rest[prIdx]!.value.startsWith("-")) {
            prIdx++;
          }
          const prSub = rest[prIdx];
          if (prSub?.hasDynamic) {
            return {
              kind: indirectKind ?? "subshell",
              detail: "dynamic `gh pr` subcommand invocation",
            };
          }
          if (prSub?.value === "merge" && indirectKind) {
            return {
              kind: indirectKind,
              detail: `indirect execution of \`gh pr merge\` (${indirectKind}) is forbidden`,
            };
          }
          continue;
        }
        if (sub === "api") {
          const apiJoined = rest
            .slice(ghIdx + 1)
            .map((t) => t.value)
            .join(" ");
          if (
            /\/pulls\/(?:\d+|\$\{?[\w]+\}?)\/merge\b/i.test(apiJoined) ||
            /\bmergePullRequest\b/i.test(apiJoined)
          ) {
            return {
              kind: indirectKind ?? "gh-api",
              detail: "merging PRs via `gh api` is forbidden",
            };
          }
          continue;
        }
        if (!KNOWN_GH_TOP_COMMANDS.has(sub)) {
          return {
            kind: "gh-alias",
            detail: `unrecognized \`gh\` subcommand or alias \`gh ${sub}\` is blocked (fail-closed)`,
          };
        }
      }
    }

    return undefined;
  };

  return visit(rawCommand, null, 0);
}

export function findGhPrCommands(rawCommand: string): DetectedGhPrCommand[] {
  if (!rawCommand.includes("gh")) return [];
  const results: DetectedGhPrCommand[] = [];
  let trackedDir: string | undefined;

  const segments = splitShellSegments(rawCommand);
  for (const seg of segments) {
    const words = tokenizeShellSegment(seg);
    if (words.length === 0) continue;

    let idx = 0;
    while (
      idx < words.length &&
      (SHELL_ENV_ASSIGN_RE.test(words[idx]!) ||
        COMMAND_WRAPPERS.has(words[idx]!))
    ) {
      idx++;
    }
    if (idx >= words.length) continue;

    const head = path.basename(words[idx]!);
    if (head === "cd" && words[idx + 1]) {
      trackedDir = words[idx + 1]!;
      continue;
    }
    if (head !== "gh") continue;

    const rest = words.slice(idx + 1);
    const prIdx = rest.indexOf("pr");
    if (prIdx === -1) continue;
    const sub = rest[prIdx + 1];
    if (sub === "create" || sub === "merge" || sub === "ready") {
      results.push({
        subcommand: sub,
        args: rest.slice(prIdx + 2),
        ...(trackedDir ? { cwdOverride: trackedDir } : {}),
      });
    }
  }

  return results;
}

export function hasDynamicGhPrMergeArgs(rawCommand: string): boolean {
  for (const seg of splitShellSegments(rawCommand)) {
    const tokens = tokenizeShellSegmentDetailed(seg);
    let idx = 0;
    while (
      idx < tokens.length &&
      (SHELL_ENV_ASSIGN_RE.test(tokens[idx]!.value) ||
        COMMAND_WRAPPERS.has(tokens[idx]!.value) ||
        EXTRA_EXEC_WRAPPERS.has(tokens[idx]!.value))
    ) {
      idx++;
    }
    if (idx >= tokens.length) continue;
    if (path.basename(tokens[idx]!.value) !== "gh") continue;
    const rest = tokens.slice(idx + 1);
    const prIdx = rest.findIndex((t) => t.value === "pr");
    if (prIdx === -1 || rest[prIdx + 1]?.value !== "merge") continue;
    if (rest.slice(prIdx + 2).some((t) => t.hasDynamic)) {
      return true;
    }
  }
  return false;
}

export function extractPrNumberFromMergeArgs(
  args: readonly string[],
): number | undefined {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") continue;
    if (tok.startsWith("-")) {
      // Skip value-bearing flags of `gh pr merge`
      if (
        tok === "-b" ||
        tok === "--body" ||
        tok === "-F" ||
        tok === "--body-file" ||
        tok === "-t" ||
        tok === "--subject" ||
        tok === "-R" ||
        tok === "--repo" ||
        tok === "--match-head-commit" ||
        tok === "--author-email"
      ) {
        i++;
      }
      continue;
    }
    const cleaned = tok.replace(/^#/, "");
    if (/^\d+$/.test(cleaned)) {
      const n = Number(cleaned);
      if (Number.isInteger(n) && n > 0) return n;
    }
    const urlMatch = /\/pull\/(\d+)(?:[/?#]|$)/.exec(tok);
    if (urlMatch?.[1]) {
      const n = Number(urlMatch[1]);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return undefined;
}

export interface MergeGateApprovalCheckResult {
  readonly allow: boolean;
  readonly ruleId?: string;
  readonly reason?: string;
}

/** `GH_REPO=owner/repo` env prefix that retargets every `gh` call in the command. */
function extractGhRepoEnv(rawCommand: string): string | undefined {
  const m = /(?:^|[\s;&|])GH_REPO=["']?([^\s"';&|]+)/.exec(rawCommand);
  if (!m) return undefined;
  const parts = m[1]!.replace(/\.git$/, "").split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase() : undefined;
}

export function evaluateDeliveryTargetGuard(
  target: DeliveryTarget,
  rawCommand: string,
): HookVerdict {
  const prCommands = findGhPrCommands(rawCommand);
  const pushCommands = findGitPushCommands(rawCommand);
  const apiMerge = hasGhApiMergeCommand(rawCommand);
  const indirectMerge = detectIndirectMergeAttempt(rawCommand);

  if (target === "auto") {
    if (pushCommands.some((c) => c.targetsMainBranch)) {
      return {
        allow: false,
        ruleId: "delivery-target.auto.no-main-push",
        reason: `Delivery target guard: session delivery target is "auto"; pushing directly to main/master is blocked. Push to a feature branch and open a PR. ${MERGE_GATE_BLOCK_GUIDANCE}`,
      };
    }
    if (apiMerge) {
      return {
        allow: false,
        ruleId: "delivery-target.auto.no-api-merge",
        reason: `Delivery target guard: session delivery target is "auto"; merging PRs via \`gh api\` is blocked. For non-high-risk PRs, run \`gh pr merge\` directly in bash. ${MERGE_GATE_BLOCK_GUIDANCE}`,
      };
    }
    if (indirectMerge) {
      return {
        allow: false,
        ruleId: "delivery-target.auto.no-indirect-merge",
        reason: `Delivery target guard: session delivery target is "auto"; ${indirectMerge.detail} (blocked fail-closed). For non-high-risk PRs, run \`gh pr merge <prNumber>\` directly with a literal PR number. ${MERGE_GATE_BLOCK_GUIDANCE}`,
      };
    }
    if (prCommands.some((c) => c.subcommand === "merge")) {
      return {
        allow: false,
        ruleId: "delivery-target.auto.require-gate",
        reason: `Delivery target guard: session delivery target is "auto"; PRs must be checked against high-risk merge-gate rules on the latest commit before merging, and the check could not be completed. ${MERGE_GATE_BLOCK_GUIDANCE}`,
      };
    }
    return { allow: true };
  }

  // target === "pr"
  if (indirectMerge) {
    return {
      allow: false,
      ruleId: "delivery-target.pr.no-indirect-merge",
      reason: `Delivery target guard: session delivery target is "pr" (PR only); ${indirectMerge.detail} (blocked). Verify required checks via \`read("team://rigor")\` (strict rigor requires \`qa\` and cross-vendor review), then report the PR URL and verification results to the user for manual merge. ${MERGE_GATE_BLOCK_GUIDANCE}`,
    };
  }
  if (apiMerge || prCommands.some((c) => c.subcommand === "merge")) {
    return {
      allow: false,
      ruleId: "delivery-target.pr.no-merge",
      reason: `Delivery target guard: session delivery target is "pr" (PR only); merging PRs is blocked. Verify required checks via \`read("team://rigor")\` (strict rigor requires \`qa\` and cross-vendor review), then report the PR URL and verification results to the user for manual merge. ${MERGE_GATE_BLOCK_GUIDANCE}`,
    };
  }
  if (pushCommands.some((c) => c.targetsMainBranch)) {
    return {
      allow: false,
      ruleId: "delivery-target.pr.no-main-push",
      reason:
        "Delivery target guard: session delivery target is \"pr\" (PR only); pushing directly to main/master is blocked. Push to a feature branch and submit via PR.",
    };
  }
  return { allow: true };
}

function normalizeRoleName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Mirrors `parseTasksFromArgs` in `@mira/app` (plugins cannot import app internals):
 * item `agent` -> item `role` -> top-level `agent` -> top-level `role` -> `"task"`.
 */
function resolveTopLevelTaskRole(
  args: Readonly<Record<string, unknown>>,
): string | undefined {
  return normalizeRoleName(args.agent) ?? normalizeRoleName(args.role);
}

function resolveTaskItemRole(
  item: unknown,
  topLevelRole: string | undefined,
): string {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const rec = item as Record<string, unknown>;
    const itemRole = normalizeRoleName(rec.agent) ?? normalizeRoleName(rec.role);
    if (itemRole) return itemRole;
  }
  return topLevelRole ?? "task";
}

function extractTaskRoles(args: Readonly<Record<string, unknown>>): string[] {
  const topLevelRole = resolveTopLevelTaskRole(args);
  if (Array.isArray(args.tasks)) {
    return args.tasks.map((t) => resolveTaskItemRole(t, topLevelRole));
  }
  return [topLevelRole ?? "task"];
}

function filterNonExemptTaskPayload(
  args: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (!Array.isArray(args.tasks)) return args;
  const topLevelRole = resolveTopLevelTaskRole(args);
  const nonExemptTasks = args.tasks.filter(
    (item) => !EXEMPT_SUBAGENT_ROLES.has(resolveTaskItemRole(item, topLevelRole)),
  );
  return {
    ...args,
    tasks: nonExemptTasks,
  };
}

interface ClaimGuardRunState {
  readonly pendingIssues: Set<number>;
  timedOut: boolean;
}

function buildClaimGuardTimeoutVerdict(state: ClaimGuardRunState): HookVerdict {
  const deadlineSec = Math.round(GITHUB_CLAIM_GUARD_DEADLINE_MS / 1000);
  const pending = [...state.pendingIssues].sort((a, b) => a - b);
  const pendingList = pending.map((n) => `#${n}`).join(", ");
  const reason =
    pending.length > 0
      ? `Claim guard: timed out after ${deadlineSec}s while checking issue claim status (fail-closed). Pending issue numbers: ${pendingList}. Retry shortly; if the task payload lists many numbers, keep only the issues actually being worked on (write PR numbers as "PR #123" so they are not queried as issues) and ensure each issue is claimed by the current session.`
      : `Claim guard: timed out after ${deadlineSec}s before querying issue numbers (possibly stalled reading repository policy or PR info; fail-closed). Retry shortly; if the task payload lists many numbers, keep only the issues actually being worked on (write PR numbers as "PR #123") and ensure each issue is claimed by the current session.`;
  return {
    allow: false,
    ruleId: "claim-guard.timeout",
    reason,
  };
}

async function checkIssuesConcurrently(
  issueNumbers: readonly number[],
  state: ClaimGuardRunState,
  checkOne: (issueNumber: number) => Promise<HookVerdict>,
  concurrency: number = GITHUB_CLAIM_GUARD_CONCURRENCY,
): Promise<HookVerdict> {
  const sortedIssues = [...new Set(issueNumbers)].sort((a, b) => a - b);
  if (sortedIssues.length === 0) return { allow: true };

  for (const num of sortedIssues) {
    state.pendingIssues.add(num);
  }

  const total = sortedIssues.length;
  const workerCount = Math.max(1, Math.min(concurrency, total));
  const results = new Array<HookVerdict | undefined>(total);
  let nextToDispatch = 0;
  let nextToCommit = 0;
  let firstBlockingIdx = total;
  let stopped = false;
  let settled = false;

  return new Promise<HookVerdict>((resolve, reject) => {
    const finish = (verdict: HookVerdict) => {
      if (settled) return;
      settled = true;
      stopped = true;
      resolve(verdict);
    };

    const fail = (err: unknown) => {
      if (settled || state.timedOut) return;
      settled = true;
      stopped = true;
      reject(err);
    };

    const tryCommit = () => {
      while (nextToCommit < total && results[nextToCommit] !== undefined) {
        const committed = results[nextToCommit]!;
        nextToCommit += 1;
        if (!committed.allow) {
          finish(committed);
          return;
        }
      }
      if (nextToCommit >= total) {
        finish({ allow: true });
      }
    };

    const runWorker = async () => {
      while (!stopped && !state.timedOut) {
        const idx = nextToDispatch;
        if (idx >= firstBlockingIdx) return;
        nextToDispatch += 1;
        const issueNumber = sortedIssues[idx]!;
        let verdict: HookVerdict;
        try {
          verdict = await checkOne(issueNumber);
        } catch (err) {
          fail(err);
          return;
        }
        if (settled || state.timedOut) return;
        if (verdict.allow) {
          state.pendingIssues.delete(issueNumber);
        } else if (idx < firstBlockingIdx) {
          firstBlockingIdx = idx;
        }
        results[idx] = verdict;
        tryCommit();
      }
    };

    for (let i = 0; i < workerCount; i++) {
      void runWorker();
    }
  });
}

interface ClaimLookupResult {
  readonly ok: boolean;
  readonly claim: IssueClaimRecord | null;
  readonly error?: string;
}

export interface ClaimGuardDeps {
  readonly engine: GithubClaimEngine;
  readonly resolveRepo: (cwd?: string) => ParsedRepo | null;
  readonly getEffectivePolicy: (
    repoSlug?: string,
  ) => Promise<GithubIssueWorkflowPolicy>;
  /** Claim tool available in the current plugin composition (issue-board vs legacy GitHub tool). */
  readonly getClaimToolName?: () => string;
  readonly getSessionCwd: (sessionId: string) => string | undefined;
  readonly getBoundIssuesForSession: (rootSessionId: string) => readonly number[];
  readonly getClaim?: (
    repo: ParsedRepo,
    issueNumber: number,
    policy: GithubIssueWorkflowPolicy,
    options?: { readonly fresh?: boolean },
    cwd?: string,
  ) => Promise<ClaimLookupResult>;
  /**
   * Effective delivery target of a root session. Sessions launched without an explicit target
   * (e.g. dispatched by the secretary) resolve to the repo policy target — never "unguarded".
   */
  readonly getSessionDeliveryTarget?: (
    rootSessionId: string,
  ) => Promise<DeliveryTarget | undefined> | DeliveryTarget | undefined;
  readonly verifyMergeGateApproval?: (input: {
    readonly repo: ParsedRepo;
    readonly prNumber?: number;
    readonly checkoutDir?: string;
    /** Root session attempting the merge. */
    readonly sessionId?: string;
  }) => Promise<MergeGateApprovalCheckResult>;
  readonly fetchPrBody?: (
    repo: ParsedRepo,
    prNumber: number,
  ) => Promise<string | null>;
}

const MAX_BLOCK_COUNT_ENTRIES = 2_000;

/** Same rule blocked again in one root session → stop the retry loop. */
function repeatBlockPrefix(n: number): string {
  return `[Repeated hard block] This session has triggered this rule ${n} times. Do not spawn subagents or retry the same operation another way; stop immediately, report the blocker and required user action, and end this turn.\n`;
}

export function createGithubClaimGuardHook(deps: ClaimGuardDeps): HookHandler {
  const blockCounts = new Map<string, number>();
  const recordBlock = (key: string): number => {
    const n = (blockCounts.get(key) ?? 0) + 1;
    if (blockCounts.has(key)) {
      blockCounts.delete(key);
    } else if (blockCounts.size >= MAX_BLOCK_COUNT_ENTRIES) {
      const oldest = blockCounts.keys().next().value;
      if (oldest !== undefined) blockCounts.delete(oldest);
    }
    blockCounts.set(key, n);
    return n;
  };
  const evaluate = async (
    input: HookInvocation,
    state: ClaimGuardRunState,
  ): Promise<HookVerdict> => {
      const toolName = (input.toolName ?? "").trim().toLowerCase();
      const claimToolName = deps.getClaimToolName?.() ?? "github_issue_claim";
      const rawCommand =
        input.command ??
        (typeof input.args?.command === "string" ? input.args.command : undefined);

      const isSubagentDispatch =
        toolName === "task" || toolName === "spawn_agent";
      const isBashTool = (toolName === "bash" || !toolName) && Boolean(rawCommand);
      const rootSessionId = deps.engine.resolveSessionOwnerId(input.sessionId);

      const deliveryTarget =
        isBashTool && rawCommand && rootSessionId
          ? await deps.getSessionDeliveryTarget?.(rootSessionId)
          : undefined;

      if (isBashTool && rawCommand) {
        const bypassVerdict = evaluateAntiBypassGuard(deliveryTarget, rawCommand);
        if (!bypassVerdict.allow) return bypassVerdict;
      }

      // Defence in depth for non-bash executors (eval, etc.): merges must go through bash
      // `gh pr merge` so the merge-gate verifier below sees them.
      if (!isBashTool && !isSubagentDispatch) {
        const code = extractExecutableText(input);
        if (code) {
          if (rootSessionId && NON_BASH_MERGE_RE.test(code)) {
            const target = await deps.getSessionDeliveryTarget?.(rootSessionId);
            if (target === "auto" || target === "pr") {
              return {
                allow: false,
                ruleId: "delivery-target.no-indirect-merge",
                reason: `Delivery target guard: blocked indirect PR merge via ${toolName || "another tool"} (for non-high-risk PRs, run \`gh pr merge\` directly in bash; for high-risk PRs, run \`mira github merge-gate request <prNumber>\`). ${MERGE_GATE_BLOCK_GUIDANCE}`,
              };
            }
          }
        }
      }

      // 0. Session delivery target hard guard (independent of enforceClaimGuard)
      if (isBashTool && rawCommand && rootSessionId && deliveryTarget) {
        if (deliveryTarget === "auto") {
          const indirectMerge = detectIndirectMergeAttempt(rawCommand);
          if (indirectMerge) {
            return {
              allow: false,
              ruleId: "delivery-target.auto.no-indirect-merge",
              reason: `Delivery target guard: session delivery target is "auto"; ${indirectMerge.detail} (blocked fail-closed). For non-high-risk PRs, run \`gh pr merge <prNumber>\` directly with a literal PR number. ${MERGE_GATE_BLOCK_GUIDANCE}`,
            };
          }
          const allPrCmds = findGhPrCommands(rawCommand);
          const mergeCmds = allPrCmds.filter((c) => c.subcommand === "merge");
          if (mergeCmds.length === 0) {
            const deliveryVerdict = evaluateDeliveryTargetGuard(
              deliveryTarget,
              rawCommand,
            );
            if (!deliveryVerdict.allow) {
              return deliveryVerdict;
            }
          } else {
            // Still enforce main-branch push & gh api merge rules if chained
            const pushCmds = findGitPushCommands(rawCommand);
            if (pushCmds.some((c) => c.targetsMainBranch)) {
              return {
                allow: false,
                ruleId: "delivery-target.auto.no-main-push",
                reason: `Delivery target guard: session delivery target is "auto"; pushing directly to main/master is blocked. Push to a feature branch and open a PR. ${MERGE_GATE_BLOCK_GUIDANCE}`,
              };
            }
            if (hasGhApiMergeCommand(rawCommand)) {
              return {
                allow: false,
                ruleId: "delivery-target.auto.no-api-merge",
                reason: `Delivery target guard: session delivery target is "auto"; merging PRs via \`gh api\` is blocked. For non-high-risk PRs, run \`gh pr merge\` directly in bash. ${MERGE_GATE_BLOCK_GUIDANCE}`,
              };
            }
            if (hasDynamicGhPrMergeArgs(rawCommand)) {
              return {
                allow: false,
                ruleId: "delivery-target.auto.dynamic-pr-arg",
                reason: `Delivery target guard: session delivery target is "auto"; variables or dynamic arguments in \`gh pr merge\` are blocked (fail-closed). Pass a literal PR number (e.g. \`gh pr merge 123 --squash\`). ${MERGE_GATE_BLOCK_GUIDANCE}`,
              };
            }

            if (!deps.verifyMergeGateApproval) {
              return {
                allow: false,
                ruleId: "delivery-target.auto.no-verifier",
                reason: `Delivery target guard: session delivery target is "auto"; merge-gate verifier is unavailable (fail-closed), so \`gh pr merge\` is blocked. Stop at the PR and report the PR URL to the user. ${MERGE_GATE_BLOCK_GUIDANCE}`,
              };
            }

            const baseCwd =
              input.cwd ??
              (input.sessionId ? deps.getSessionCwd(input.sessionId) : undefined);

            for (const mergeCmd of mergeCmds) {
              const prNumber = extractPrNumberFromMergeArgs(mergeCmd.args);
              if (prNumber === undefined) {
                return {
                  allow: false,
                  ruleId: "delivery-target.auto.missing-pr-number",
                  reason: `Delivery target guard: session delivery target is "auto"; \`gh pr merge\` must specify an explicit literal PR number (omitting it or using a branch name/variable is blocked fail-closed). Example: \`gh pr merge 123 --squash\`. ${MERGE_GATE_BLOCK_GUIDANCE}`,
                };
              }
              const checkoutDir = mergeCmd.cwdOverride
                ? path.resolve(
                    baseCwd ?? process.cwd(),
                    mergeCmd.cwdOverride.replace(/^~(?=\/)/, os.homedir()),
                  )
                : baseCwd;
              const mergeRepo = deps.resolveRepo(checkoutDir);
              if (!mergeRepo) {
                return {
                  allow: false,
                  ruleId: "delivery-target.auto.unknown-repo",
                  reason: `Delivery target guard: session delivery target is "auto"; target GitHub repository could not be identified (fail-closed), so \`gh pr merge\` is blocked. Stop at the PR and report to the user. ${MERGE_GATE_BLOCK_GUIDANCE}`,
                };
              }
              // `-R` / `--repo` / PR URLs / `GH_REPO` must all name the repo whose gate state is
              // checked; every target is compared, so a second one cannot hide behind the first.
              const explicitRepos = [
                ...extractReposFromMergeArgs(mergeCmd.args),
                ...(extractGhRepoEnv(rawCommand) ? [extractGhRepoEnv(rawCommand)!] : []),
              ];
              const foreignRepo = explicitRepos.find((r) => r !== mergeRepo.slug.toLowerCase());
              if (foreignRepo) {
                return {
                  allow: false,
                  ruleId: "delivery-target.auto.repo-mismatch",
                  reason: `Delivery target guard: \`gh pr merge\` targets repository \`${foreignRepo}\`, which does not match the current checkout repository \`${mergeRepo.slug}\`; merge-gate verification applies only to the latter, so the merge is blocked. Run the merge from a checkout of the target repository. ${MERGE_GATE_BLOCK_GUIDANCE}`,
                };
              }
              try {
                const check = await deps.verifyMergeGateApproval({
                  repo: mergeRepo,
                  prNumber,
                  ...(checkoutDir ? { checkoutDir } : {}),
                  sessionId: rootSessionId,
                });
                if (!check.allow) {
                  return {
                    allow: false,
                    ruleId:
                      check.ruleId ??
                      "delivery-target.auto.not-approved",
                    reason:
                      check.reason ??
                      `Delivery target guard: this PR triggered a high-risk merge-gate rule, so \`gh pr merge\` is blocked. ${MERGE_GATE_BLOCK_GUIDANCE}`,
                  };
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                  allow: false,
                  ruleId: "delivery-target.auto.verify-failed",
                  reason: `Delivery target guard: failed to verify merge-gate status (${msg}), so \`gh pr merge\` is blocked fail-closed. Stop at the PR and report to the user. ${MERGE_GATE_BLOCK_GUIDANCE}`,
                };
              }
            }
          }
        } else if (deliveryTarget === "pr") {
          const deliveryVerdict = evaluateDeliveryTargetGuard(
            deliveryTarget,
            rawCommand,
          );
          if (!deliveryVerdict.allow) {
            return deliveryVerdict;
          }
        }
      }

      const prCommands =
        isBashTool && rawCommand
          ? findGhPrCommands(rawCommand).filter(
              (c) => c.subcommand === "create" || c.subcommand === "merge",
            )
          : [];

      if (!isSubagentDispatch && prCommands.length === 0) {
        return { allow: true };
      }

      if (isSubagentDispatch && input.args) {
        const roles = extractTaskRoles(input.args);
        if (roles.every((r) => EXEMPT_SUBAGENT_ROLES.has(r))) {
          return { allow: true };
        }
      }

      const effectiveCwd =
        input.cwd ??
        (input.sessionId ? deps.getSessionCwd(input.sessionId) : undefined);
      const repo = deps.resolveRepo(effectiveCwd);
      if (!repo) {
        return { allow: true };
      }

      const policy = await deps.getEffectivePolicy(repo.slug);
      if (policy.claimMode === "off" || !policy.enforceClaimGuard) {
        return { allow: true };
      }

      // 1. Subagent dispatch claim & budget verification
      if (isSubagentDispatch && input.args) {
        const payloadForClaimCheck = filterNonExemptTaskPayload(input.args);
        const issues = extractIssuesFromTaskPayload(payloadForClaimCheck);
        if (issues.length === 0) {
          return { allow: true };
        }

        if (!rootSessionId) {
          return {
            allow: false,
            ruleId: "claim-guard.missing-session",
            reason:
              "Claim guard: unable to identify the current session; blocked subagent dispatch referencing an issue.",
          };
        }

        const serializedArgs = JSON.stringify(payloadForClaimCheck);
        const hasBudgetOverride = BUDGET_OVERRIDE_RE.test(serializedArgs);
        const budgetMs =
          policy.claimBudgetMinutes > 0
            ? policy.claimBudgetMinutes * 60_000
            : undefined;

        return checkIssuesConcurrently(issues, state, async (issueNumber) => {
          const lookup: ClaimLookupResult = deps.getClaim
            ? await deps.getClaim(
                repo,
                issueNumber,
                policy,
                undefined,
                deps.getSessionCwd(rootSessionId),
              )
            : await deps.engine.getClaim(repo, issueNumber, policy);
          if (state.timedOut) return { allow: false };
          if (!lookup.ok) {
            if (lookup.error && /未找到\s*Issue\b/i.test(lookup.error)) {
              const issueState = await deps.engine.getIssueState(repo, issueNumber);
              if (issueState.ok && issueState.isPullRequest) {
                return { allow: true };
              }
            }
            return {
              allow: false,
              ruleId: "claim-guard.lookup-failed",
              reason: `Claim guard: failed to check claim status for Issue #${issueNumber} (${lookup.error ?? "unknown error"}); blocked fail-closed.`,
            };
          }
          if (!lookup.claim) {
            const issueState = await deps.engine.getIssueState(repo, issueNumber);
            if (
              issueState.ok &&
              (issueState.state === "closed" || issueState.isPullRequest)
            ) {
              return { allow: true };
            }
            return {
              allow: false,
              ruleId: "claim-guard.unclaimed",
              reason: `Claim guard: Issue #${issueNumber} is not claimed yet. Call \`${claimToolName}\` (\`action: "acquire", issueNumber: ${issueNumber}\`) to acquire the claim lock before dispatching tasks.`,
            };
          }
          if (lookup.claim.sessionId !== rootSessionId) {
            // A closed issue is history, not concurrent work: referencing it
            // (e.g. as a prior fix) must not require owning its stale lock.
            const issueState = await deps.engine.getIssueState(repo, issueNumber);
            if (issueState.ok && issueState.state === "closed") {
              return { allow: true };
            }
            return {
              allow: false,
              ruleId: "claim-guard.foreign-owner",
              reason: `Claim guard: Issue #${issueNumber} is currently claimed by ${lookup.claim.holderLabel} (session ${lookup.claim.sessionId}), not the current session (${rootSessionId}). Stop and inform the user instead of concurrently modifying the same issue.`,
            };
          }

          if (budgetMs !== undefined && !hasBudgetOverride) {
            const sinceMs = Date.parse(lookup.claim.since);
            if (Number.isFinite(sinceMs) && Date.now() - sinceMs >= budgetMs) {
              return {
                allow: false,
                ruleId: "claim-guard.budget-exceeded",
                reason: `Claim duration budget exceeded: Issue #${issueNumber} has been held for ${formatHoldDuration(lookup.claim.since)} (budget: ${policy.claimBudgetMinutes} minutes). Decide whether to split remaining work, hand off for manual verification, or report to the user; if you must continue dispatching, include \`[budget-override: <reason>]\` in the task description.`,
              };
            }
          }

          return { allow: true };
        });
      }

      // 2. Pull Request create/merge claim verification
      if (prCommands.length > 0) {
        const explicitIssues = new Set<number>();

        for (const cmd of prCommands) {
          const checkoutDir = cmd.cwdOverride
            ? path.resolve(
                effectiveCwd ?? process.cwd(),
                cmd.cwdOverride.replace(/^~(?=\/)/, os.homedir()),
              )
            : (effectiveCwd ?? process.cwd());

          if (cmd.subcommand === "create") {
            for (let i = 0; i < cmd.args.length; i++) {
              const flag = cmd.args[i] ?? "";
              const nextVal = cmd.args[i + 1] ?? "";
              if (
                flag === "-b" ||
                flag === "--body" ||
                flag === "-t" ||
                flag === "--title"
              ) {
                for (const n of extractLinkedIssuesFromText(nextVal)) {
                  explicitIssues.add(n);
                }
              } else if (flag.startsWith("--body=")) {
                for (const n of extractLinkedIssuesFromText(flag.slice(7))) {
                  explicitIssues.add(n);
                }
              } else if (flag.startsWith("--title=")) {
                for (const n of extractLinkedIssuesFromText(flag.slice(8))) {
                  explicitIssues.add(n);
                }
              } else if (flag === "-F" || flag === "--body-file") {
                try {
                  const content = fs.readFileSync(
                    path.resolve(checkoutDir, nextVal),
                    "utf8",
                  );
                  for (const n of extractLinkedIssuesFromText(content)) {
                    explicitIssues.add(n);
                  }
                } catch {
                  // Ignore unreadable body file; rely on other sources.
                }
              }
            }
          } else if (cmd.subcommand === "merge" && deps.fetchPrBody) {
            const targetArg = cmd.args.find(
              (a) => /^\d+$/.test(a) || /\/pull\/\d+/.test(a),
            );
            if (targetArg) {
              const prNumMatch = /(\d+)$/.exec(targetArg);
              const prNum = prNumMatch ? Number(prNumMatch[1]) : Number.NaN;
              if (Number.isInteger(prNum) && prNum > 0) {
                const body = await deps.fetchPrBody(repo, prNum);
                if (body) {
                  for (const n of extractLinkedIssuesFromText(body)) {
                    explicitIssues.add(n);
                  }
                }
              }
            }
          }
        }

        const linkedIssues =
          explicitIssues.size > 0
            ? explicitIssues
            : new Set<number>(
                rootSessionId ? deps.getBoundIssuesForSession(rootSessionId) : [],
              );

        if (linkedIssues.size === 0) {
          return { allow: true };
        }

        if (!rootSessionId) {
          return {
            allow: false,
            ruleId: "claim-guard.missing-session",
            reason:
              "PR claim guard: unable to identify the current session; blocked PR create/merge referencing an issue.",
          };
        }

        return checkIssuesConcurrently(
          [...linkedIssues],
          state,
          async (issueNumber) => {
            const lookup: ClaimLookupResult = deps.getClaim
              ? await deps.getClaim(
                  repo,
                  issueNumber,
                  policy,
                  { fresh: true },
                  deps.getSessionCwd(rootSessionId),
                )
              : await deps.engine.getClaim(repo, issueNumber, policy, {
                  fresh: true,
                });
            if (state.timedOut) return { allow: false };
            if (!lookup.ok) {
              return {
                allow: false,
                ruleId: "claim-guard.lookup-failed",
                reason: `PR claim guard: failed to check claim status for Issue #${issueNumber} (${lookup.error ?? "unknown error"}); blocked PR operation fail-closed.`,
              };
            }
            if (!lookup.claim) {
              return {
                allow: false,
                ruleId: "claim-guard.unclaimed",
                reason: `PR claim guard: linked Issue #${issueNumber} is not claimed yet. Call \`${claimToolName}\` (\`action: "acquire", issueNumber: ${issueNumber}\`) before creating or merging a PR.`,
              };
            }
            if (lookup.claim.sessionId !== rootSessionId) {
              return {
                allow: false,
                ruleId: "claim-guard.foreign-owner",
                reason: `PR claim guard: Issue #${issueNumber} is claimed by ${lookup.claim.holderLabel} (session ${lookup.claim.sessionId}), not the current session (${rootSessionId}). Blocked PR operation to prevent duplicate PRs or overwriting another session's work.`,
              };
            }
            return { allow: true };
          },
        );
      }

      return { allow: true };
  };
  return {
    id: GITHUB_CLAIM_GUARD_HOOK_ID,
    label: "GitHub Issue 认领与时长预算守卫",
    phase: "tool.before",
    failMode: "closed",
    // Merge checks chain a PR-body fetch and a fresh remote claim lookup over the
    // network; 5s timed out on healthy PRs and forced users to merge by hand.
    timeoutMs: GITHUB_CLAIM_GUARD_HOOK_TIMEOUT_MS,
    async run(input: HookInvocation): Promise<HookVerdict> {
      // Delivery/claim rules constrain agents; a command the user runs themselves is their call.
      if (input.actor === "user") return { allow: true };
      const state: ClaimGuardRunState = {
        pendingIssues: new Set<number>(),
        timedOut: false,
      };
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutVerdict = new Promise<HookVerdict>((resolve) => {
        deadlineTimer = setTimeout(() => {
          state.timedOut = true;
          resolve(buildClaimGuardTimeoutVerdict(state));
        }, GITHUB_CLAIM_GUARD_DEADLINE_MS);
      });
      const evalPromise = evaluate(input, state);
      // Avoid unhandled rejection if a slow lookup fails after the deadline fires.
      void evalPromise.catch(() => {});
      const verdict = await Promise.race([evalPromise, timeoutVerdict]).finally(
        () => {
          if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer);
            deadlineTimer = undefined;
          }
        },
      );
      if (verdict.allow || !verdict.ruleId) return verdict;
      const root = deps.engine.resolveSessionOwnerId(input.sessionId);
      if (!root) return verdict;
      const key = `${root}\u0000${verdict.ruleId}`;
      const n = recordBlock(key);
      if (n < 2) return verdict;
      return { ...verdict, reason: `${repeatBlockPrefix(n)}${verdict.reason ?? ""}` };
    },
  };
}
