/** Reads the GitHub issues an external request links to; the approved session has no network. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactSecrets } from "./sanitize.ts";

const execFileAsync = promisify(execFile);

/** Maximum issue characters shown for approval and forwarded to execution, over all linked issues. */
export const EXTERNAL_PROPOSAL_ISSUE_MAX_CHARS = 6_000;
export const EXTERNAL_PROPOSAL_MAX_ISSUES = 3;
const READ_TIMEOUT_MS = 8_000;
const ISSUE_LINK_RE =
  /\bhttps?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d{1,10})(?!\d)/gi;

export interface ExternalIssue {
  readonly title: string;
  readonly body: string;
  /** Anyone can read it, so a group chat may show it. */
  readonly isPublic: boolean;
}

/** Throws when the issue cannot be read. */
export type ExternalIssueReader = (repoSlug: string, issueNumber: number) => Promise<ExternalIssue>;

/** Numbers of the linked issues that belong to the project's own repository. */
export function findLinkedIssues(text: string, repoSlug: string): readonly number[] {
  const numbers = new Set<number>();
  for (const [, slug, number] of text.matchAll(ISSUE_LINK_RE)) {
    if (slug!.toLowerCase() === repoSlug.toLowerCase()) numbers.add(Number(number));
  }
  return [...numbers];
}

/** The issue text the submitter gave in reply to `question`; undefined when there is only a link. */
export function findSubmittedIssueText(
  originalText: string,
  question: string,
): string | undefined {
  const askedAt = originalText.lastIndexOf(question);
  if (askedAt < 0) return undefined;
  const reply = originalText.slice(askedAt + question.length);
  const answerAt = reply.indexOf("\nA: ");
  if (answerAt < 0) return undefined;
  const answer = visibleText(reply.slice(answerAt + "\nA: ".length));
  const ownWords = answer.replace(/https?:\/\/\S+/gi, "").replace(/@[\w.-]+/g, "");
  return /[\p{L}\p{N}]/u.test(ownWords) ? answer : undefined;
}

function parseIssue(
  raw: unknown,
  repoSlug: string,
  issueNumber: number,
): Omit<ExternalIssue, "isPublic"> {
  const { title, body, html_url: url } = (raw ?? {}) as Record<string, unknown>;
  // A transferred issue is answered from its new repository, which was never allowed.
  const expected = `https://github.com/${repoSlug}/issues/${issueNumber}`;
  if (typeof url !== "string" || url.toLowerCase() !== expected.toLowerCase()) {
    throw new Error("The issue does not belong to this repository.");
  }
  if (typeof title !== "string") throw new Error("Unexpected issue response.");
  return { title, body: typeof body === "string" ? body : "" };
}

/** Reads anonymously first: only what that returns is known to be public. */
export const defaultExternalIssueReader: ExternalIssueReader = async (repoSlug, issueNumber) => {
  const apiPath = `repos/${repoSlug}/issues/${issueNumber}`;
  const res = await fetch(`https://api.github.com/${apiPath}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "mira" },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  }).catch(() => undefined);
  if (res?.ok) {
    return { ...parseIssue(await res.json(), repoSlug, issueNumber), isPublic: true };
  }
  const { stdout } = await execFileAsync("gh", ["api", "--hostname", "github.com", apiPath], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: READ_TIMEOUT_MS,
  });
  return { ...parseIssue(JSON.parse(stdout), repoSlug, issueNumber), isPublic: false };
};

/** Drops invisible characters, so the owner sees everything the session will read. */
function visibleText(raw: string): string {
  return redactSecrets(raw.replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, "")).trim();
}

export function clipIssueText(full: string): { readonly text: string; readonly truncated: boolean } {
  return {
    text: full.slice(0, EXTERNAL_PROPOSAL_ISSUE_MAX_CHARS).trim(),
    truncated: full.length > EXTERNAL_PROPOSAL_ISSUE_MAX_CHARS,
  };
}

export interface LinkedIssueContent {
  readonly text: string;
  readonly truncated: boolean;
  readonly isPublic: boolean;
}

export async function readLinkedIssues(
  reader: ExternalIssueReader,
  repoSlug: string,
  issueNumbers: readonly number[],
): Promise<LinkedIssueContent> {
  const issues = await Promise.all(issueNumbers.map((n) => reader(repoSlug, n)));
  const full = issues
    .map((issue, i) => {
      const title = visibleText(issue.title).replace(/\s+/g, " ");
      return `#${issueNumbers[i]} ${title}\n\n${visibleText(issue.body)}`.trim();
    })
    .join("\n\n");
  return { ...clipIssueText(full), isPublic: issues.every((issue) => issue.isPublic) };
}
