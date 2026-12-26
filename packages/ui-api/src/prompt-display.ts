export interface PromptDisplaySkill {
  readonly name: string;
  readonly description?: string;
}

export interface PromptDisplayComment {
  readonly author: string;
  readonly body: string;
  readonly createdAt?: string;
}

export interface PromptDisplayIssue {
  readonly key: string;
  readonly number: string;
  readonly title: string;
  readonly labels?: readonly string[];
  readonly url?: string;
  readonly body?: string;
  readonly comments?: readonly PromptDisplayComment[];
  readonly providerLabel?: string;
}

export interface UserPromptDisplay {
  readonly kind: "start-work";
  readonly skills?: readonly PromptDisplaySkill[];
  readonly issues?: readonly PromptDisplayIssue[];
  readonly instructions?: string;
  readonly extraPrompt?: string;
  readonly promptText?: string;
}

const LEADING_SKILL_OPEN_RE = /^<skill name="([^"\r\n]+)" location="([^"\r\n]+)">(?:\r?\n)/;
const STANDALONE_SKILL_CLOSE_RE = /(?:^|\r?\n)<\/skill>(?:\r?\n|$)/;

/**
 * Minimal structural type guard for `UserPromptDisplay`.
 * Field completeness is guaranteed by producers.
 */
export function isUserPromptDisplay(value: unknown): value is UserPromptDisplay {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { readonly kind?: unknown }).kind === "start-work"
  );
}

/**
 * Parse a well-formed system `<skill name="..." location="...">...</skill>` block
 * located strictly at index 0 of `text`.
 *
 * Returns `{ skill: { name }, rest }` with `location` intentionally omitted so
 * local filesystem paths never leak into UI display data.
 */
export function parseLeadingSkillBlock(
  text: string,
): { readonly skill: PromptDisplaySkill; readonly rest: string } | null {
  const openMatch = LEADING_SKILL_OPEN_RE.exec(text);
  if (!openMatch) return null;

  const name = openMatch[1];
  const location = openMatch[2];
  if (!name?.trim() || !location?.trim()) {
    return null;
  }

  const afterOpen = text.slice(openMatch[0].length);
  const closeMatch = STANDALONE_SKILL_CLOSE_RE.exec(afterOpen);
  if (!closeMatch || closeMatch.index === undefined) {
    return null;
  }

  const body = afterOpen.slice(0, closeMatch.index);
  if (body.trim().length === 0) {
    return null;
  }

  const afterClose = afterOpen.slice(closeMatch.index + closeMatch[0].length);
  const rest = afterClose.replace(/^(?:\r?\n)+/, "");

  return {
    skill: { name },
    rest,
  };
}

/**
 * Strip a well-formed leading system `<skill>` block, returning the remaining text.
 * Returns `text` unchanged if no valid leading skill block is present.
 */
export function stripLeadingSkillBlock(text: string): string {
  const parsed = parseLeadingSkillBlock(text);
  return parsed ? parsed.rest : text;
}

/**
 * Format compact plain-text summary for copying, list previews, and basic search.
 * Intentionally excludes instructions, issue bodies, comments, skill body, and local paths.
 */
export function formatUserPromptDisplaySummary(display: UserPromptDisplay): string {
  const lines: string[] = [];

  if (display.skills) {
    for (const skill of display.skills) {
      const normalizedName = skill.name.trim().replace(/^\/+/, "");
      if (normalizedName) {
        lines.push(`/${normalizedName}`);
      }
    }
  }

  if (display.issues) {
    for (const issue of display.issues) {
      const head = [issue.number.trim(), issue.title.trim()].filter(Boolean).join(" ");
      const labels = (issue.labels ?? []).map((label) => label.trim()).filter(Boolean);
      const suffix = labels.length > 0 ? ` [${labels.join(", ")}]` : "";
      const line = `${head}${suffix}`.trim();
      if (line) {
        lines.push(line);
      }
    }
  }

  const extra = display.extraPrompt?.trim();
  if (extra) {
    lines.push(extra);
  }

  return lines.join("\n");
}

/**
 * Format plain text for copy/search indexing.
 * When `includeDetails` is true, appends instructions, issue bodies, and comments,
 * while still excluding any skill body or local filesystem paths.
 */
export function formatUserPromptDisplayPlainText(
  display: UserPromptDisplay,
  options?: { readonly includeDetails?: boolean },
): string {
  const summary = formatUserPromptDisplaySummary(display);
  if (options?.includeDetails !== true) {
    return summary;
  }

  const parts: string[] = [];
  if (summary) {
    parts.push(summary);
  }

  const instructions = display.instructions?.trim();
  if (instructions) {
    parts.push(instructions);
  }

  if (display.issues) {
    for (const issue of display.issues) {
      const body = issue.body?.trim();
      if (body) {
        parts.push(body);
      }
      if (issue.comments) {
        for (const comment of issue.comments) {
          const author = comment.author.trim();
          const commentBody = comment.body.trim();
          const createdAt = comment.createdAt?.trim();
          if (!author && !commentBody) continue;
          const prefix = author
            ? createdAt
              ? `${author} (${createdAt})`
              : author
            : createdAt
              ? `(${createdAt})`
              : "";
          parts.push(prefix ? `${prefix}: ${commentBody}` : commentBody);
        }
      }
    }
  }

  return parts.join("\n");
}
