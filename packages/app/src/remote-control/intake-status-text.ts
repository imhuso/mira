/** Core's own short status sentences and the proposal card for a group chat. */

import type { ChannelIntakeProposalStatus } from "@mira/ui-api";
import type { createScopedTranslator } from "../i18n/index.ts";
import type { SECRETARY_CATALOGS } from "../secretary/dispatch-service.ts";
import type { ExternalTaskChanges } from "../secretary/external-task-changes.ts";

export type SecretaryTranslator = ReturnType<
  typeof createScopedTranslator<(typeof SECRETARY_CATALOGS)["en"]>
>;

export interface IntakeStatusTextInput {
  readonly status: ChannelIntakeProposalStatus;
  /** Present only when the reader needs it to tell several open projects apart. */
  readonly projectName?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly scope?: string;
  readonly deliveryMode?: "worktree" | "pr";
  readonly prUrl?: string;
  readonly changeSummary?: string;
  readonly checkResult?: string;
}

export function formatDefaultIntakeStatus(t: SecretaryTranslator, input: IntakeStatusTextInput): string {
  const { status, summary, scope } = input;
  const title = input.title || t("intake.status.item");
  const scopeLine = scope ? [t("intake.status.scope", { scope })] : [];
  const prOnlyLine = [t("intake.status.prOnly")];
  const body = ((): readonly string[] => {
    switch (status) {
      case "received":
        return summary
          ? [t("intake.status.received"), t("intake.status.receivedDetails"), summary]
          : [t("intake.status.received")];
      case "investigating":
        return [t("intake.status.investigating")];
      case "conclusion":
        return [summary || t("intake.status.conclusionEmpty")];
      case "submitted":
      case "waiting_approval":
        return [
          input.title
            ? t("intake.status.waitingTitled", { title })
            : t("intake.status.waiting"),
        ];
      case "accepted":
        return [
          t("intake.status.accepted", { title }),
          ...scopeLine,
          ...(input.deliveryMode === "pr" ? prOnlyLine : []),
        ];
      case "started":
        return [t("intake.status.started", { title }), ...scopeLine, ...prOnlyLine];
      case "pr_opened":
        return [
          t("intake.status.prOpened", { title }),
          ...(input.prUrl ? [input.prUrl] : []),
          t("intake.status.prChanges", {
            text: input.changeSummary?.trim() || t("intake.status.prChangesUnknown"),
          }),
          t("intake.status.prChecks", {
            text: input.checkResult?.trim() || t("intake.status.prChecksUnknown"),
          }),
        ];
      default:
        return [t(`intake.status.${status}`, { title })];
    }
  })();
  return [
    ...body,
    ...(input.projectName
      ? [
          ...(status === "conclusion" ? [""] : []),
          t("intake.status.project", { project: input.projectName }),
        ]
      : []),
  ].join("\n");
}

const MAX_LISTED_FILES = 10;
const MAX_FILE_NAME_CHARS = 120;

/** What a finished task did. Only `summary` was written by the model, and it must be one line. */
export function formatCompletionDetails(
  t: SecretaryTranslator,
  result: {
    readonly summary?: string;
    /** Absent when the changes could not be determined. */
    readonly changes?: Pick<ExternalTaskChanges, "files" | "omittedFiles">;
    readonly commandSucceeded: boolean;
  },
): readonly string[] {
  const { summary, changes } = result;
  const files = changes?.files ?? [];
  const total = files.length + (changes?.omittedFiles ?? 0);
  const listed = files.slice(0, MAX_LISTED_FILES).map((file) => {
    const name = file.replace(/[\p{C}\p{Z}\s]+/gu, " ").trim();
    return `- ${name.length > MAX_FILE_NAME_CHARS ? `${name.slice(0, MAX_FILE_NAME_CHARS)}…` : name}`;
  });
  return [
    ...(summary ? [t("intake.outcome.summary", { text: summary })] : []),
    ...(!changes
      ? [t("intake.outcome.filesUnknown")]
      : total === 0
        ? [t("intake.outcome.noFiles")]
        : [t("intake.outcome.files", { total }), ...listed]),
    ...(total > listed.length
      ? [t("intake.outcome.moreFiles", { more: total - listed.length })]
      : []),
    ...(result.commandSucceeded ? [] : [t("intake.outcome.noChecks")]),
    ...(changes && total === 0 ? [] : [t("intake.outcome.localOnly")]),
  ];
}

const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;
const QUOTE_MARK = "│ ";
const QUOTE_MARK_AT_LINE_START = /(^|[\n\r\v\f\u0085\u2028\u2029])│ /g;

/** Marks continuation lines, so that quoted text cannot pass for one of the card's own lines. */
function markContinuation(text: string): string {
  return text.replace(LINE_BREAK, (lineBreak) => `${lineBreak}${QUOTE_MARK}`);
}

/** The card text without what was added for display; used to check that nothing is missing. */
export function stripCardMarks(rendered: string): string {
  return rendered.replaceAll("\u2060", "").replace(QUOTE_MARK_AT_LINE_START, "$1");
}

export interface ProposalCardInput {
  readonly headline?: string;
  readonly title: string;
  readonly description: string;
  readonly original?: string;
  /** Text of the linked issues, part of what is approved. */
  readonly issue?: string;
  readonly project?: string;
  readonly repo?: { readonly slug?: string; readonly branch: string };
  readonly submitter?: string;
  readonly supplements: readonly { readonly sender: string; readonly text: string }[];
  readonly notes?: readonly string[];
  readonly prOnly: boolean;
  /**
   * `reply`: can be approved by replying to this message. `elsewhere`: the surrounding card says
   * how. Otherwise why it cannot be approved here.
   */
  readonly approval: "reply" | "elsewhere" | "truncated" | "hidden";
  /** Leaves out the longer parts. Defaults to `approval === "truncated"`. */
  readonly clipped?: boolean;
}

const CLIPPED_DESCRIPTION_CHARS = 600;

export function formatProposalCard(t: SecretaryTranslator, card: ProposalCardInput): string {
  const quote = (text: string) => `${QUOTE_MARK}${markContinuation(text)}`;
  const clipped = card.clipped ?? card.approval === "truncated";
  const description =
    clipped && card.description.length > CLIPPED_DESCRIPTION_CHARS
      ? `${card.description.slice(0, CLIPPED_DESCRIPTION_CHARS).trimEnd()}…`
      : card.description;
  const where = [
    card.project,
    card.repo &&
      (card.repo.slug
        ? t("intake.card.repo", { repo: card.repo.slug, branch: card.repo.branch })
        : card.repo.branch),
  ].filter(Boolean);
  const footer = [
    ...(card.approval === "reply" ? [t("intake.card.approve")] : []),
    ...(card.approval === "truncated" ? [t("intake.scopeTruncatedNotice")] : []),
    ...(card.approval === "hidden" ? [t("intake.scopeHiddenNotice")] : []),
    ...(card.prOnly ? [t("intake.status.prOnly")] : []),
  ];
  return [
    ...(card.headline ? [card.headline, ""] : []),
    t("intake.card.what", { title: markContinuation(card.title) }),
    ...(description && description !== card.title ? [quote(description)] : []),
    ...(card.issue && !clipped ? [t("intake.card.issue"), quote(card.issue)] : []),
    "",
    ...(card.original && !clipped ? [t("intake.card.original"), quote(card.original)] : []),
    ...(where.length > 0 ? [t("intake.card.where", { where: where.join(" · ") })] : []),
    ...(card.submitter ? [t("intake.card.who", { name: card.submitter })] : []),
    ...(card.supplements.length > 0 && !clipped
      ? [
          t("intake.supplementsInlineHeader"),
          ...card.supplements.map((entry) => quote(t("proposal.externalSupplementLine", entry))),
        ]
      : []),
    ...(card.notes ?? []),
    ...(footer.length > 0 ? ["", ...footer] : []),
  ]
    .join("\n")
    .trimEnd();
}
