import type { PromptDisplayComment, PromptDisplayIssue } from "@mira/ui-api";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { formatArchivedFullDateTime } from "../archived/archived-helpers.ts";
import { IssueOriginIcon } from "../issues/IssueOriginIcon.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { StartDisclosure } from "./StartDisclosure.tsx";

export const START_CARD_CLASS =
  "w-full min-w-0 overflow-hidden rounded-[14px] border border-[var(--border)] bg-[var(--surface)] text-left shadow-[var(--shadow-control)]";

export const START_DETAILS_CLASS =
  "max-h-[360px] overflow-y-auto overscroll-contain border-t border-[var(--border)] px-3.5 py-2.5 select-text";

const DETAILS_PROSE_CLASS = "text-[12.5px] leading-[19px] text-[var(--fg)]";

function CommentItem({
  comment,
  cwd,
}: {
  readonly comment: PromptDisplayComment;
  readonly cwd?: string;
}) {
  const { i18n } = useTranslation();
  const createdAt = comment.createdAt?.trim();
  const createdAtLabel = createdAt
    ? formatArchivedFullDateTime(Date.parse(createdAt), i18n.language) || createdAt
    : "";

  return (
    <article className="min-w-0">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2 text-[11.5px]">
        <span className="min-w-0 font-medium break-words text-[var(--fg)]">{comment.author}</span>
        {createdAtLabel && (
          <time dateTime={createdAt} className="tabular-nums text-[var(--fg-subtle)]">
            {createdAtLabel}
          </time>
        )}
      </div>
      <MarkdownContent content={comment.body} cwd={cwd} className={DETAILS_PROSE_CLASS} />
    </article>
  );
}

function IssueNumber({ issue }: { readonly issue: PromptDisplayIssue }) {
  const { t } = useTranslation();
  const url = issue.url?.trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    return (
      <span className="shrink-0 tabular-nums text-[var(--fg-subtle)]">{issue.number}</span>
    );
  }
  const label = t("stream.startPrompt.openIssue", { number: issue.number });
  return (
    <Tooltip content={label} side="top">
      <button
        type="button"
        aria-label={label}
        onClick={() => void openExternalUrl(url)}
        className="touch-target shrink-0 cursor-pointer rounded-[4px] font-medium tabular-nums text-[var(--brand)] transition-opacity duration-[120ms] ease-[var(--ease)] hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
      >
        {issue.number}
      </button>
    </Tooltip>
  );
}

/** One issue the session was started from; description and comments stay collapsed. */
export function StartIssueCard({
  messageId,
  issue,
  cwd,
}: {
  readonly messageId: string;
  readonly issue: PromptDisplayIssue;
  readonly cwd?: string;
}) {
  const { t } = useTranslation();
  const body = issue.body?.trim() ?? "";
  const comments = (issue.comments ?? []).filter((comment) => comment.body.trim().length > 0);
  const labels = (issue.labels ?? []).filter((label) => label.trim().length > 0);
  const hasDetails = body.length > 0 || comments.length > 0;

  return (
    <section data-testid="start-issue-card" className={START_CARD_CLASS}>
      <div className="px-3.5 py-2.5">
        <div className="flex min-w-0 items-baseline gap-2 text-[13px] leading-[19px]">
          <span className="flex h-[19px] shrink-0 items-center self-start">
            <IssueOriginIcon url={issue.url} providerLabel={issue.providerLabel} />
          </span>
          <IssueNumber issue={issue} />
          <span
            data-find-unit={`${messageId}:issue:${issue.key}:title`}
            className="min-w-0 flex-1 font-medium break-words [overflow-wrap:anywhere] text-[var(--fg)] select-text"
          >
            {issue.title}
          </span>
        </div>
        {labels.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {labels.map((label) => (
              <span
                key={label}
                className="inline-flex max-w-full items-center rounded-full border border-[var(--border)] bg-[var(--bg-muted)] px-2 py-0.5 text-[11px] leading-[14px] text-[var(--fg-muted)]"
              >
                <span className="truncate">{label}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      {hasDetails && (
        <StartDisclosure
          id={`start-issue:${messageId}:${issue.key}`}
          showLabel={t("stream.startPrompt.showIssueDetails")}
          hideLabel={t("stream.startPrompt.hideIssueDetails")}
          triggerClassName="mx-2.5 mb-1 -mt-1 self-start px-1"
        >
          <div data-find-unit={`${messageId}:issue:${issue.key}`} className={START_DETAILS_CLASS}>
            {body && <MarkdownContent content={body} cwd={cwd} className={DETAILS_PROSE_CLASS} />}
            {comments.length > 0 && (
              <div className={body ? "mt-3 border-t border-[var(--border)] pt-2.5" : undefined}>
                <p className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                  {t("stream.startPrompt.comments")}
                </p>
                <div className="space-y-3">
                  {comments.map((comment, index) => (
                    <CommentItem
                      key={`${index}-${comment.createdAt ?? comment.author}`}
                      comment={comment}
                      cwd={cwd}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </StartDisclosure>
      )}
    </section>
  );
}
