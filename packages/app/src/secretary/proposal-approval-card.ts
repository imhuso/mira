import type { AttentionItem, SecretaryProposalView } from "@mira/ui-api";
import { formatProposalCard, type SecretaryTranslator } from "../remote-control/intake-status-text.ts";
import { parseSupplementEntries, type StoredIntakeSupplementEntry } from "./dispatch-service.ts";

/** Longer cards could be cut or split by a chat, so they are not approvable there. */
const MAX_CARD_CHARS = 3_500;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The card for the owner's own chats: everything the approval covers, or marked incomplete. */
export function buildProposalApprovalCard(
  t: SecretaryTranslator,
  view: SecretaryProposalView,
  storedSupplements: readonly StoredIntakeSupplementEntry[],
): NonNullable<AttentionItem["card"]> {
  const p = view.payload;
  const { origin, kind } = view;
  const isSession = kind === "session_create";
  const entries =
    kind === "session_supplement" ? parseSupplementEntries([p.supplement]) : storedSupplements;
  const supplements = entries.map((entry) => ({
    sender: entry.senderName?.trim() || entry.senderKey,
    text: entry.text,
  }));
  const prOnly = isSession && p.deliveryMode === "pr";
  const goal = text(p.goal);
  const options =
    isSession && !origin
      ? [
          ...(text(p.title) && goal && goal !== text(p.title) ? [["goal", goal]] : []),
          ...(p.model ? [["model", p.model]] : []),
          ...(p.worktree !== undefined ? [["worktree", p.worktree]] : []),
          ...(p.launch && typeof p.launch === "object" ? Object.entries(p.launch) : []),
        ].map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`)
      : [];
  const imageCount = view.images?.length ?? 0;
  const notes = [
    ...(kind === "session_supplement" ? [t("proposal.sessionSupplementNotice")] : []),
    ...(text(p.investigationConclusion)
      ? [t("proposal.externalConclusion", { text: text(p.investigationConclusion) })]
      : []),
    ...(options.length > 0 ? [t("intake.card.options", { text: options.join(", ") })] : []),
    ...(imageCount > 0 ? [t("intake.card.images", { count: imageCount })] : []),
  ];
  const card = {
    title: isSession || kind === "session_supplement" ? text(p.title) || goal || view.title : view.summary,
    description: isSession
      ? (origin && text(p.description)) || text(p.prompt)
      : kind === "profile_update"
        ? text(p.instructions)
        : "",
    ...(isSession && origin ? { original: origin.originalText.trim() } : {}),
    ...(isSession && text(p.issueContent) ? { issue: text(p.issueContent) } : {}),
    ...(view.projectName ? { project: view.projectName } : {}),
    ...(prOnly
      ? { repo: { slug: text(p.repoSlug), branch: text(p.targetBranch) || "main" } }
      : {}),
    ...(origin ? { submitter: origin.senderName || origin.senderId || origin.senderKey || "" } : {}),
    supplements,
    notes,
    prOnly,
  };
  const full = formatProposalCard(t, { ...card, approval: "elsewhere" });
  const complete =
    p.originalTruncated !== true &&
    p.descriptionTruncated !== true &&
    p.issueTruncated !== true &&
    full.length <= MAX_CARD_CHARS;
  return {
    complete,
    body: complete
      ? full
      : formatProposalCard(t, { ...card, notes: [], approval: "elsewhere", clipped: true }),
  };
}
