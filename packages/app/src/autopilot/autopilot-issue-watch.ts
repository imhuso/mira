import { createHash } from "node:crypto";
import type { AutopilotIssueSnapshotRecord } from "@mira/store-api";

/** What the board reports for an issue a managed session is working on. */
export interface WatchedIssue {
  readonly status: "open" | "blocked" | "closed";
  readonly contentHash: string;
  readonly comments: readonly { readonly author: string; readonly at: number }[];
  readonly prMerged: boolean;
}

export interface IssueChange {
  readonly contentChanged: boolean;
  readonly commentAuthors: readonly string[];
  /** Status moved to this value since the previous check, by someone other than the session. */
  readonly status?: WatchedIssue["status"];
}

/** Tolerates clock skew against the issue host and its one-second timestamps. */
const CLOCK_SLACK_MS = 10_000;
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["bash", "eval", "run_command"]);
const ISSUE_COMMAND = /\bissue|\bgh\s+api\b|\bgh\s+pr\s+merge\b/i;
const WRITE_VERB =
  /\b(?:comment|edit|close|reopen|label|status|update|done|start|block|blocked|merge|mutation|patch|post)\b/i;

/** Whether a tool call may write to the issue tracker (the session often shares the user's account). */
export function isIssueWriteCall(name: string, input: unknown): boolean {
  if (/^(?:github_)?issue_/.test(name)) return true;
  if (!COMMAND_TOOLS.has(name)) return false;
  const text = JSON.stringify(input) ?? "";
  return ISSUE_COMMAND.test(text) && WRITE_VERB.test(text);
}

export function parseWatchedIssue(raw: unknown): WatchedIssue | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const issue = raw as Record<string, unknown>;
  if (typeof issue.status !== "string" || typeof issue.body !== "string") return undefined;
  const comments = (Array.isArray(issue.comments) ? issue.comments : []).flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { author, createdAt } = entry as Record<string, unknown>;
    const at = typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;
    return Number.isNaN(at) ? [] : [{ author: typeof author === "string" ? author : "unknown", at }];
  });
  const linkedPr = issue.linkedPr as { readonly state?: unknown } | undefined;
  return {
    status:
      issue.status === "done"
        ? "closed"
        : issue.status === "blocked" || typeof issue.blockingLabel === "string"
          ? "blocked"
          : "open",
    contentHash: createHash("sha256")
      .update(`${String(issue.title ?? "")}\n${issue.body}`)
      .digest("hex"),
    comments,
    prMerged: linkedPr?.state === "merged",
  };
}

/** Compares with the previous check and drops everything the session did itself. */
export function diffIssue(
  previous: AutopilotIssueSnapshotRecord,
  issue: WatchedIssue,
): IssueChange {
  const ownAt = (at: number): boolean =>
    previous.ownWrites.some(
      ([start, end]) =>
        at >= start - CLOCK_SLACK_MS && (end === null || at <= end + CLOCK_SLACK_MS),
    );
  // Edits carry no timestamp, so any own write since the previous check claims them.
  const wroteSinceCheck = previous.ownWrites.some(
    ([, end]) => end === null || end + CLOCK_SLACK_MS >= previous.checkedAt,
  );
  return {
    contentChanged: !wroteSinceCheck && issue.contentHash !== previous.contentHash,
    commentAuthors: [
      ...new Set(
        issue.comments
          .filter(({ at }) => at > previous.lastCommentAt && !ownAt(at))
          .map(({ author }) => author),
      ),
    ],
    ...(!wroteSinceCheck && issue.status !== previous.status ? { status: issue.status } : {}),
  };
}

export function nextIssueSnapshot(
  issue: WatchedIssue,
  checkedAt: number,
  previous?: AutopilotIssueSnapshotRecord,
): AutopilotIssueSnapshotRecord {
  return {
    status: issue.status,
    contentHash: issue.contentHash,
    lastCommentAt: Math.max(previous?.lastCommentAt ?? 0, ...issue.comments.map(({ at }) => at)),
    checkedAt,
    // Older writes can no longer explain a change that was not seen yet.
    ownWrites: (previous?.ownWrites ?? []).filter(
      ([, end]) => end === null || end + CLOCK_SLACK_MS >= checkedAt,
    ),
    ...(previous?.held ? { held: true } : {}),
  };
}
