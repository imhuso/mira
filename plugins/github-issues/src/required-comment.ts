import { type BotLoginInput, filterTrustedComments, isTrustedAuthor } from "./external-review.ts";
import type { GithubIssueWorkflowPolicy } from "./policy.ts";

export interface RequiredCommentIssue {
  readonly body: string;
  readonly author: string;
  readonly authorAssociation?: string;
  readonly commentsList?: readonly {
    readonly author: string;
    readonly authorAssociation?: string;
    readonly body: string;
  }[];
}

/**
 * Whether a trusted author wrote a Markdown heading containing the project's required text, in a
 * comment or the body. Untrusted text never counts, so an outside reporter cannot open the gate.
 */
export function hasRequiredComment(
  issue: RequiredCommentIssue,
  policy: Pick<
    GithubIssueWorkflowPolicy,
    "requiredCommentHeading" | "trustedAuthors" | "trustedAuthorExtras"
  >,
  botLogin?: BotLoginInput,
): boolean {
  const wanted = policy.requiredCommentHeading.toLowerCase();
  const recorded = (text: string) =>
    text
      .split("\n")
      .some((line) => /^#{1,6}\s/.test(line) && line.toLowerCase().includes(wanted));
  if (
    recorded(issue.body) &&
    isTrustedAuthor(issue.author, issue.authorAssociation, policy, botLogin)
  ) {
    return true;
  }
  return filterTrustedComments(issue.commentsList ?? [], policy, botLogin).some((comment) =>
    recorded(comment.body),
  );
}
