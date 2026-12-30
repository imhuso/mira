import { createHash } from "node:crypto";
import { defaultTranslate, type PluginTranslator } from "./i18n.ts";
import type { GithubIssueWorkflowPolicy, TrustedAuthorMode } from "./policy.ts";

/** GitHub `author_association` values treated as trusted maintainers/collaborators. */
export const TRUSTED_AUTHOR_ASSOCIATIONS: ReadonlySet<string> = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

/** Dedicated markers wrapping a reviewed specification block. */
export const MIRA_SPEC_BEGIN = "<!-- mira:spec:begin -->";
export const MIRA_SPEC_END = "<!-- mira:spec:end -->";

/** Legacy label kept strictly for transition-period recognition & migration. */
export const LEGACY_AUTO_START_LABEL = "mira:auto";

export type ExternalReviewVerdict = "accepted" | "invalid" | "duplicate" | "harmful";
export type ExternalReviewRisk = "low" | "medium" | "high";
export type ExternalReviewScope = "small" | "medium" | "large";

export interface ExternalReviewResult {
  readonly verdict: ExternalReviewVerdict;
  readonly summary: string;
  readonly duplicateOf?: number;
  readonly risk?: ExternalReviewRisk;
  readonly scope?: ExternalReviewScope;
  readonly goal?: string;
  readonly inScope?: readonly string[];
  readonly acceptance?: readonly string[];
}

export interface ParsedSpecBlock {
  /** Raw inner Markdown between the `mira:spec:begin` and `mira:spec:end` markers. */
  readonly content: string;
  /** SHA-256 hex digest of normalized `content` for anti-forgery verification. */
  readonly hash: string;
  readonly risk?: ExternalReviewRisk;
  readonly scope?: ExternalReviewScope;
  readonly source: "body" | "comment";
}

export interface ReviewCommentLike {
  readonly author?: string;
  readonly authorAssociation?: string;
  readonly body: string;
}

export interface ReviewIssueLike {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: string;
  readonly authorAssociation?: string;
  readonly labels: readonly string[];
  readonly assignees?: readonly string[];
}

export interface MaintainerSourceIssue {
  readonly author?: string;
  readonly authorAssociation?: string;
  readonly commentsList?: readonly ReviewCommentLike[];
}

export type BotLoginInput = string | readonly string[] | undefined;

export interface StoredIssueReviewState {
  readonly specHash?: string;
  readonly verdict?: ExternalReviewVerdict;
  readonly risk?: ExternalReviewRisk;
  readonly scope?: ExternalReviewScope;
  readonly approvedAt?: number;
  readonly approvedBy?: string;
  readonly reviewedAt?: number;
}

/**
 * Returns whether a raw GitHub login string uses an explicit bot form
 * (`app/<slug>` from `gh` CLI or `<slug>[bot]` from GitHub REST/GraphQL).
 */
export function isBotLoginFormat(login?: string): boolean {
  const trimmed = (login ?? "").trim().replace(/^@+/, "");
  return /^app\//i.test(trimmed) || /\[bot\]$/i.test(trimmed);
}

/**
 * Normalizes a GitHub login for case-insensitive comparison:
 * trims whitespace, strips leading `@`, optional `app/` prefix (case-insensitive),
 * and trailing `[bot]` suffix (case-insensitive), then lowercases.
 */
export function normalizeLogin(login?: string): string {
  return (login ?? "")
    .trim()
    .replace(/^@+/, "")
    .replace(/^app\//i, "")
    .replace(/\[bot\]$/i, "")
    .toLowerCase();
}

function toBotLoginList(botLogin?: BotLoginInput): string[] {
  if (!botLogin) return [];
  const raw = typeof botLogin === "string" ? [botLogin] : botLogin;
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function matchesBotLogin(author: string | undefined, botLogin?: BotLoginInput): boolean {
  const authorNorm = normalizeLogin(author);
  if (!authorNorm) return false;
  const authorIsBot = isBotLoginFormat(author);
  for (const bot of toBotLoginList(botLogin)) {
    const botNorm = normalizeLogin(bot);
    if (!botNorm || botNorm !== authorNorm) continue;
    // Anti-impersonation: bot-form logins only match bot-form authors, and regular logins
    // only match regular authors, preventing a human user `foo` from impersonating `foo[bot]`.
    if (isBotLoginFormat(bot) !== authorIsBot) continue;
    return true;
  }
  return false;
}

/**
 * Collects normalized logins of known trusted maintainers from locally synced issues & comments
 * (authors with `OWNER`/`MEMBER`/`COLLABORATOR` association) plus optional `repoOwner` and
 * non-bot `trustedAuthorExtras`. Returns empty when `trustedAuthors === "none"`.
 */
export function collectTrustedMaintainerLogins(
  issues: readonly MaintainerSourceIssue[],
  policy: Pick<GithubIssueWorkflowPolicy, "trustedAuthors" | "trustedAuthorExtras">,
  repoOwner?: string,
): string[] {
  if (policy.trustedAuthors === "none") {
    return [];
  }
  const maintainers = new Set<string>();
  const addHuman = (raw?: string) => {
    if (!raw || isBotLoginFormat(raw)) return;
    const norm = normalizeLogin(raw);
    if (norm) maintainers.add(norm);
  };
  addHuman(repoOwner);
  for (const issue of issues) {
    const assoc = (issue.authorAssociation ?? "").trim().toUpperCase();
    if (assoc && TRUSTED_AUTHOR_ASSOCIATIONS.has(assoc)) {
      addHuman(issue.author);
    }
    for (const comment of issue.commentsList ?? []) {
      const cAssoc = (comment.authorAssociation ?? "").trim().toUpperCase();
      if (cAssoc && TRUSTED_AUTHOR_ASSOCIATIONS.has(cAssoc)) {
        addHuman(comment.author);
      }
    }
  }
  if (policy.trustedAuthors === "association+extra") {
    for (const extra of policy.trustedAuthorExtras) {
      addHuman(extra);
    }
  }
  return [...maintainers];
}

export function hashSpecContent(content: string): string {
  return createHash("sha256").update(content.trim()).digest("hex");
}

/**
 * Determines whether an issue or comment author is trusted under the repository policy.
 * - Missing/unknown `author_association` is treated as untrusted (fail-closed).
 * - The plugin's own GitHub account(s) (`botLogin`) are always trusted for reading specs/comments,
 *   with bot-form matching enforced to prevent human impersonation of `<app>[bot]`.
 */
export function isTrustedAuthor(
  author: string | undefined,
  authorAssociation: string | undefined,
  policy: Pick<GithubIssueWorkflowPolicy, "trustedAuthors" | "trustedAuthorExtras">,
  botLogin?: BotLoginInput,
): boolean {
  if (matchesBotLogin(author, botLogin)) {
    return true;
  }
  if (policy.trustedAuthors === "none") {
    return false;
  }
  const assoc = (authorAssociation ?? "").trim().toUpperCase();
  if (assoc && TRUSTED_AUTHOR_ASSOCIATIONS.has(assoc)) {
    return true;
  }
  const login = normalizeLogin(author);
  if (policy.trustedAuthors === "association+extra" && login) {
    const authorIsBot = isBotLoginFormat(author);
    for (const extra of policy.trustedAuthorExtras) {
      const extraNorm = normalizeLogin(extra);
      if (!extraNorm || extraNorm !== login) continue;
      // Bot-form extras only match bot accounts; plain extras match both plain & bot accounts.
      if (isBotLoginFormat(extra) && !authorIsBot) continue;
      return true;
    }
  }
  return false;
}

/** Filters comments down to those authored by trusted maintainers/collaborators or the plugin account. */
export function filterTrustedComments<T extends ReviewCommentLike>(
  comments: readonly T[],
  policy: Pick<GithubIssueWorkflowPolicy, "trustedAuthors" | "trustedAuthorExtras">,
  botLogin?: BotLoginInput,
): T[] {
  return comments.filter((c) =>
    isTrustedAuthor(c.author, c.authorAssociation, policy, botLogin),
  );
}

/** Extracts the inner spec block from Markdown text, if both markers are present in order. */
export function extractRawSpecBlock(
  text: string,
  source: "body" | "comment",
): ParsedSpecBlock | undefined {
  const startIdx = text.indexOf(MIRA_SPEC_BEGIN);
  if (startIdx < 0) return undefined;
  const contentStart = startIdx + MIRA_SPEC_BEGIN.length;
  const endIdx = text.indexOf(MIRA_SPEC_END, contentStart);
  if (endIdx < 0) return undefined;
  const content = text.slice(contentStart, endIdx).trim();
  if (!content) return undefined;

  const riskMatch = /\brisk\s*[:=]\s*(low|medium|high)\b/i.exec(content);
  const scopeMatch = /\bscope\s*[:=]\s*(small|medium|large)\b/i.exec(content);

  return {
    content,
    hash: hashSpecContent(content),
    ...(riskMatch ? { risk: riskMatch[1]!.toLowerCase() as ExternalReviewRisk } : {}),
    ...(scopeMatch ? { scope: scopeMatch[1]!.toLowerCase() as ExternalReviewScope } : {}),
    source,
  };
}

/**
 * Extracts a trusted specification block for an external issue:
 * - Comments authored by trusted accounts (or the plugin account) are always trusted (latest wins).
 * - A spec block embedded in the issue body is trusted ONLY when either:
 *   (a) the issue author is trusted, OR
 *   (b) its content hash matches the `specHash` recorded locally when the plugin wrote it.
 *   This guarantees an external author cannot forge `<!-- mira:spec:begin -->` in the body or comments.
 */
export function extractTrustedSpec(
  issue: ReviewIssueLike,
  comments: readonly ReviewCommentLike[],
  policy: Pick<GithubIssueWorkflowPolicy, "trustedAuthors" | "trustedAuthorExtras">,
  options: {
    readonly botLogin?: BotLoginInput;
    readonly storedReview?: StoredIssueReviewState;
  } = {},
): ParsedSpecBlock | undefined {
  const trustedComments = filterTrustedComments(comments, policy, options.botLogin);
  for (let i = trustedComments.length - 1; i >= 0; i--) {
    const parsed = extractRawSpecBlock(trustedComments[i]!.body, "comment");
    if (parsed) return parsed;
  }

  const bodyBlock = extractRawSpecBlock(issue.body, "body");
  if (!bodyBlock) return undefined;

  const authorTrusted = isTrustedAuthor(
    issue.author,
    issue.authorAssociation,
    policy,
    options.botLogin,
  );
  if (authorTrusted) {
    return bodyBlock;
  }
  if (options.storedReview?.specHash && options.storedReview.specHash === bodyBlock.hash) {
    return bodyBlock;
  }
  return undefined;
}

/** Renders a structured review result into a canonical `<!-- mira:spec:begin/end -->` block. */
export function renderSpecBlock(
  result: ExternalReviewResult,
  t: PluginTranslator = defaultTranslate,
): string {
  const risk = result.risk ?? "medium";
  const scope = result.scope ?? "medium";
  const lines: string[] = [
    MIRA_SPEC_BEGIN,
    `<!-- risk=${risk} scope=${scope} -->`,
    t("externalReview.spec.heading"),
    "",
    t("externalReview.spec.meta", { risk, scope }),
    t("externalReview.spec.goal", { goal: (result.goal ?? result.summary).trim() }),
  ];
  if (result.inScope && result.inScope.length > 0) {
    lines.push("", t("externalReview.spec.scopeHeading"));
    for (const item of result.inScope) {
      lines.push(`- ${item.trim()}`);
    }
  }
  if (result.acceptance && result.acceptance.length > 0) {
    lines.push("", t("externalReview.spec.acceptanceHeading"));
    for (const item of result.acceptance) {
      lines.push(`- ${item.trim()}`);
    }
  }
  lines.push(MIRA_SPEC_END);
  return lines.join("\n");
}

/** Upserts a `mira:spec` block at the end of an issue body without duplicating existing blocks. */
export function upsertSpecBlockInBody(body: string, block: string): string {
  const startIdx = body.indexOf(MIRA_SPEC_BEGIN);
  if (startIdx >= 0) {
    const endIdx = body.indexOf(MIRA_SPEC_END, startIdx + MIRA_SPEC_BEGIN.length);
    if (endIdx >= 0) {
      const before = body.slice(0, startIdx).trimEnd();
      const after = body.slice(endIdx + MIRA_SPEC_END.length).trimStart();
      return [before, block, after].filter(Boolean).join("\n\n");
    }
  }
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

/** Parses a structured JSON review verdict from model output (fenced or inline JSON). */
export function parseExternalReviewOutput(text: string): ExternalReviewResult | undefined {
  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const verdict = parsed.verdict;
      if (
        verdict !== "accepted" &&
        verdict !== "invalid" &&
        verdict !== "duplicate" &&
        verdict !== "harmful"
      ) {
        continue;
      }
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : "";
      if (!summary) continue;

      const risk =
        parsed.risk === "low" || parsed.risk === "medium" || parsed.risk === "high"
          ? parsed.risk
          : undefined;
      const scope =
        parsed.scope === "small" || parsed.scope === "medium" || parsed.scope === "large"
          ? parsed.scope
          : undefined;
      const duplicateOf =
        typeof parsed.duplicateOf === "number" && Number.isInteger(parsed.duplicateOf) && parsed.duplicateOf > 0
          ? parsed.duplicateOf
          : undefined;
      const goal =
        typeof parsed.goal === "string" && parsed.goal.trim() ? parsed.goal.trim() : undefined;
      const inScope = Array.isArray(parsed.inScope)
        ? parsed.inScope.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;
      const acceptance = Array.isArray(parsed.acceptance)
        ? parsed.acceptance.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;

      return {
        verdict,
        summary,
        ...(duplicateOf !== undefined ? { duplicateOf } : {}),
        ...(risk ? { risk } : {}),
        ...(scope ? { scope } : {}),
        ...(goal ? { goal } : {}),
        ...(inScope && inScope.length > 0 ? { inScope } : {}),
        ...(acceptance && acceptance.length > 0 ? { acceptance } : {}),
      };
    } catch {
      // Try next JSON candidate
    }
  }
  return undefined;
}

export type ExternalIssueGateDecision =
  | {
      readonly allowed: true;
      readonly trusted: true;
    }
  | {
      readonly allowed: true;
      readonly trusted: false;
      readonly spec?: ParsedSpecBlock;
      readonly reason:
        | "relaxed_auto"
        | "maintainer_approved"
        | "legacy_auto_label"
        | "assigned_to_maintainer";
    }
  | {
      readonly allowed: false;
      readonly trusted: false;
      readonly skipReason: "pending_review" | "unauthorized";
      readonly message: string;
    };

/**
 * Evaluates whether an issue may enter auto-start / `github.start` under the external review rules
 * (including maintainer-assignee pass-through).
 */
export function evaluateExternalIssueGate(
  issue: ReviewIssueLike,
  comments: readonly ReviewCommentLike[],
  policy: Pick<
    GithubIssueWorkflowPolicy,
    "trustedAuthors" | "trustedAuthorExtras" | "releaseMode" | "reviewLabels"
  >,
  options: {
    readonly botLogin?: BotLoginInput;
    readonly storedReview?: StoredIssueReviewState;
    readonly repoOwner?: string;
    readonly trustedMaintainers?: readonly string[];
    readonly t?: PluginTranslator;
  } = {},
): ExternalIssueGateDecision {
  const t = options.t ?? defaultTranslate;
  if (isTrustedAuthor(issue.author, issue.authorAssociation, policy, options.botLogin)) {
    return { allowed: true, trusted: true };
  }

  const labelsLower = new Set(issue.labels.map((l) => l.trim().toLowerCase()));
  const spec = extractTrustedSpec(issue, comments, policy, options);

  // Transition-period compatibility: pre-existing issues carrying `mira:auto`
  // are treated as maintainer-confirmed.
  if (labelsLower.has(LEGACY_AUTO_START_LABEL)) {
    return {
      allowed: true,
      trusted: false,
      ...(spec ? { spec } : {}),
      reason: "legacy_auto_label",
    };
  }

  // Reject labels block auto-start immediately.
  const rejectLabels = [
    policy.reviewLabels.invalid,
    policy.reviewLabels.duplicate,
    policy.reviewLabels.harmful,
  ]
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  if (rejectLabels.some((l) => labelsLower.has(l))) {
    return {
      allowed: false,
      trusted: false,
      skipReason: "unauthorized",
      message: t("externalReview.gate.rejected", { number: issue.number }),
    };
  }

  const pendingLabel = policy.reviewLabels.pending.trim().toLowerCase();
  const hasPendingLabel = Boolean(pendingLabel) && labelsLower.has(pendingLabel);

  // Maintainer-assignee pass-through: when an issue is assigned to the repo owner
  // or a known trusted maintainer, allow start unless `trustedAuthors === "none"` or pending review.
  if (
    policy.trustedAuthors !== "none" &&
    !hasPendingLabel &&
    issue.assignees &&
    issue.assignees.length > 0
  ) {
    const allowedMaintainers = new Set<string>();
    const addMaintainer = (raw?: string) => {
      if (!raw || isBotLoginFormat(raw)) return;
      const norm = normalizeLogin(raw);
      if (norm) allowedMaintainers.add(norm);
    };
    addMaintainer(options.repoOwner);
    for (const m of options.trustedMaintainers ?? []) {
      addMaintainer(m);
    }
    if (policy.trustedAuthors === "association+extra") {
      for (const extra of policy.trustedAuthorExtras) {
        addMaintainer(extra);
      }
    }
    const botFormNormalized = new Set(
      toBotLoginList(options.botLogin)
        .filter((b) => isBotLoginFormat(b))
        .map((b) => normalizeLogin(b))
        .filter(Boolean),
    );
    const assignedToMaintainer = issue.assignees.some((assignee) => {
      if (isBotLoginFormat(assignee)) return false;
      const norm = normalizeLogin(assignee);
      if (!norm || botFormNormalized.has(norm)) return false;
      return allowedMaintainers.has(norm);
    });
    if (assignedToMaintainer) {
      return {
        allowed: true,
        trusted: false,
        ...(spec ? { spec } : {}),
        reason: "assigned_to_maintainer",
      };
    }
  }

  if (!spec) {
    return {
      allowed: false,
      trusted: false,
      skipReason: "pending_review",
      message: t("externalReview.gate.missingSpec", { number: issue.number }),
    };
  }

  const approved = Boolean(options.storedReview?.approvedAt);

  if (approved) {
    return { allowed: true, trusted: false, spec, reason: "maintainer_approved" };
  }

  if (policy.releaseMode === "relaxed" && spec.risk === "low" && spec.scope === "small") {
    return { allowed: true, trusted: false, spec, reason: "relaxed_auto" };
  }

  if (hasPendingLabel) {
    return {
      allowed: false,
      trusted: false,
      skipReason: "pending_review",
      message: t("externalReview.gate.pendingLabel", {
        number: issue.number,
        label: policy.reviewLabels.pending,
      }),
    };
  }

  // Maintainer removed the pending label on a reviewed issue → confirmed to start.
  return { allowed: true, trusted: false, spec, reason: "maintainer_approved" };
}

export interface LegacyAutomationMigrationResult {
  readonly changed: boolean;
  readonly labels: readonly string[];
  readonly migratedTrustedAuthors?: TrustedAuthorMode;
  readonly migratedExtraAuthors?: readonly string[];
  readonly removedRequireAutoLabel: boolean;
  readonly notes: readonly string[];
}

/**
 * Idempotent migration for legacy automation source/action configs.
 */
export function migrateLegacyAutomationConfig(
  sourceConfig: Readonly<Record<string, unknown>>,
  actionArgs?: Readonly<Record<string, unknown>>,
  t: PluginTranslator = defaultTranslate,
): LegacyAutomationMigrationResult {
  let changed = false;
  const notes: string[] = [];

  const rawLabels = Array.isArray(sourceConfig.labels)
    ? sourceConfig.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
    : [];
  let labels = rawLabels;
  if (
    rawLabels.length === 1 &&
    rawLabels[0]!.trim().toLowerCase() === LEGACY_AUTO_START_LABEL
  ) {
    labels = [];
    changed = true;
    notes.push(t("externalReview.migration.clearedLegacyLabel"));
  }

  let migratedTrustedAuthors: TrustedAuthorMode | undefined;
  let migratedExtraAuthors: string[] | undefined;
  const rawAuthors = Array.isArray(sourceConfig.authors)
    ? sourceConfig.authors.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];
  if (rawAuthors.length > 0) {
    const extras: string[] = [];
    for (const entry of rawAuthors) {
      const upper = entry.trim().toUpperCase();
      if (!TRUSTED_AUTHOR_ASSOCIATIONS.has(upper)) {
        extras.push(entry.trim().replace(/^@/, ""));
      }
    }
    if (extras.length === 0) {
      migratedTrustedAuthors = "association";
      notes.push(t("externalReview.migration.authorsAssociation"));
    } else {
      migratedTrustedAuthors = "association+extra";
      migratedExtraAuthors = extras;
      notes.push(
        t("externalReview.migration.authorsExtra", { extras: extras.join(", ") }),
      );
    }
    changed = true;
  }

  const removedRequireAutoLabel = actionArgs?.requireAutoLabel !== undefined;
  if (removedRequireAutoLabel) {
    changed = true;
    notes.push(t("externalReview.migration.removedRequireAutoLabel"));
  }

  return {
    changed,
    labels,
    ...(migratedTrustedAuthors ? { migratedTrustedAuthors } : {}),
    ...(migratedExtraAuthors ? { migratedExtraAuthors } : {}),
    removedRequireAutoLabel,
    notes,
  };
}
