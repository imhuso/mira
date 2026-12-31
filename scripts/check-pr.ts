#!/usr/bin/env bun
/**
 * Fails when the PR description leaves the architecture section unanswered, or when a branch of
 * this repository is not the branch that claims the linked issue.
 * CI runs this file on its own, taken from the base commit, so it cannot import from the repository.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const FIELDS = ["Scope", "Layers changed", "Core or contract changes", "Default state"];

const LAYERS: readonly (readonly [RegExp, string])[] = [
  [/^packages\/[^/]+-api\//, "Contract"],
  [/^packages\//, "Core"],
  [/^adapters\//, "Adapter"],
  [/^plugins\//, "Plugin"],
  [/^apps\//, "App"],
];

/** HTML comments, fenced blocks and inline code, whichever starts first. */
const HIDDEN =
  /<!--[\s\S]*?(?:-->|(?![\s\S]))|^[ \t]*(?:(`{3,})[^`\n]*$|(~{3,}).*$)(?:[\s\S]*?^[ \t]*(?:\1`*|\2~*)[ \t]*$|[\s\S]*)|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\3(?!`)/gm;

const REFERENCE =
  /(?<![\w-])(close[sd]?|fix(?:es|ed)?|resolve[sd]?|refs)(?:[ \t]*:[ \t]*|[ \t]+)([\w.-]+\/[\w.-]+)?#(\d+)(?!\w)/gi;

export interface IssueLinks {
  readonly closes: readonly string[];
  readonly refs: readonly string[];
}

/** Issue numbers of `repo` that the description closes or refers to. */
export function linkedIssues(body: string, repo: string): IssueLinks {
  const closes = new Set<string>();
  const refs = new Set<string>();
  let blank = true;
  let list = false;
  let code = false;
  const visible = body.replace(/\r\n?/g, "\n").replace(HIDDEN, " ").split("\n");
  for (const line of visible) {
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const indented = /^(?: {4}|\t)/.test(line);
    code = indented && (code || (blank && !list));
    if (!indented) {
      list = /^ {0,3}(?:[-*+]|\d+[.)])\s/.test(line) || (list && (!blank || /^\s/.test(line)));
    }
    blank = false;
    if (code) continue;
    for (const [, keyword = "", owner, issue = ""] of line.matchAll(REFERENCE)) {
      if (owner && owner.toLowerCase() !== repo.toLowerCase()) continue;
      (keyword.toLowerCase() === "refs" ? refs : closes).add(issue);
    }
  }
  return { closes: [...closes], refs: [...refs] };
}

export type Git = (args: readonly string[]) => {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
};

export type Claim =
  | { readonly state: "claimed"; readonly branch: string | undefined }
  | { readonly state: "unclaimed" }
  | { readonly state: "unreadable"; readonly reason: string };

const runGit: Git = (args) => {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.error?.message ?? result.stderr ?? "",
  };
};

function readClaimOnce(issue: string, git: Git): Claim {
  const ref = `refs/claims/issue-${issue}`;
  const listed = git(["ls-remote", "origin", ref]);
  if (!listed.ok) return { state: "unreadable", reason: listed.stderr };
  const sha = listed.stdout.split("\n").find((line) => line.endsWith(`\t${ref}`))?.split("\t")[0];
  if (!sha) return { state: "unclaimed" };
  const fetched = git(["fetch", "--no-tags", "--no-write-fetch-head", "origin", ref]);
  if (!fetched.ok) return { state: "unreadable", reason: fetched.stderr };
  const commit = git(["cat-file", "commit", sha]);
  if (!commit.ok) return { state: "unreadable", reason: commit.stderr };
  // The record is the commit message. Only the branch is read; the rest stays out of the log.
  const message = commit.stdout.slice(commit.stdout.indexOf("\n\n") + 2);
  return { state: "claimed", branch: /^branch=(.*)$/m.exec(message)?.[1]?.trim() || undefined };
}

/** Reads the claim of an issue from `origin`, retrying a failed read once. */
export function readClaim(issue: string, git: Git = runGit): Claim {
  const first = readClaimOnce(issue, git);
  return first.state === "unreadable" ? readClaimOnce(issue, git) : first;
}

/** Keeps untrusted text on one line, where the runner cannot read it as a command. */
function printable(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").replaceAll("##[", "## [").trim();
}

function shellWord(text: string): string {
  return /^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

export interface ClaimCheck {
  readonly body: string;
  readonly headRef: string;
  readonly headRepo: string;
  readonly repo: string;
  readonly read?: (issue: string) => Claim;
}

/** Problems with the claims behind a PR; empty when it passes or comes from a fork. */
export function checkClaims({ body, headRef, headRepo, repo, read = readClaim }: ClaimCheck) {
  if (headRepo.toLowerCase() !== repo.toLowerCase()) return [];
  const { closes, refs } = linkedIssues(body, repo);
  const branch = printable(shellWord(headRef));
  if (closes.length === 0 && refs.length === 0) {
    return [
      `The PR description links no issue of this repository. Add "Closes #<N>" or "Refs #<N>" for an issue claimed with: mira github claim acquire <N> --branch ${branch}`,
    ];
  }

  const problem = (issue: string): string | undefined => {
    const claim = read(issue);
    if (claim.state === "unreadable") {
      return `Could not read the claim of issue #${issue} (tried twice): ${printable(claim.reason)}. Rerun this check.`;
    }
    const acquire = `mira github claim acquire ${issue} --branch ${branch}`;
    if (claim.state === "unclaimed") {
      return `Issue #${issue} is not claimed. Run: ${acquire} , then rerun this check.`;
    }
    if (claim.branch === headRef) return undefined;
    const holder = claim.branch
      ? `is claimed by branch ${printable(claim.branch)}, not ${printable(headRef)}`
      : "has a claim that names no branch";
    return `Issue #${issue} ${holder}. If you hold the claim, run: mira github claim handover ${issue} --branch ${branch} ; otherwise, once it is free, run: ${acquire} . Then rerun this check.`;
  };

  if (closes.length > 0) return closes.map(problem).filter((p) => p !== undefined);
  const problems: string[] = [];
  for (const issue of refs) {
    const found = problem(issue);
    if (!found) return [];
    problems.push(found);
  }
  return problems;
}

function main(): void {
  const rawBody = process.env.PR_BODY ?? "";
  // A space keeps the text around a comment from joining into a new one.
  const body = rawBody.replace(/<!--[\s\S]*?-->/g, " ");
  const section = body.split(/^## /m).find((part) => part.startsWith("Architecture")) ?? "";
  const missing = FIELDS.filter((field) => {
    const line = section.split(/\r?\n/).find((l) => l.startsWith(`- ${field}`));
    return !line || !/:\s*\S/.test(line);
  });

  const diff = runGit(["diff", "--name-only", `${process.env.BASE_SHA}...HEAD`]);
  if (!diff.ok) {
    console.error(diff.stderr);
    process.exit(1);
  }
  const counts = new Map<string, number>();
  for (const file of diff.stdout.split("\n").filter(Boolean)) {
    const layer = LAYERS.find(([pattern]) => pattern.test(file))?.[1] ?? "Other";
    counts.set(layer, (counts.get(layer) ?? 0) + 1);
  }
  const summary = [
    "## Layers changed",
    "",
    "| Layer | Files |",
    "|---|---|",
    ...[...counts].map(([layer, count]) => `| ${layer} | ${count} |`),
    "",
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);

  const problems = checkClaims({
    body: rawBody,
    headRef: process.env.HEAD_REF ?? "",
    headRepo: process.env.HEAD_REPO ?? "",
    repo: process.env.GITHUB_REPOSITORY ?? "",
  });
  if (missing.length > 0) {
    problems.unshift(
      `The Architecture section of the PR description is missing: ${missing.join(", ")}`,
    );
  }
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
}

if (import.meta.main) main();
