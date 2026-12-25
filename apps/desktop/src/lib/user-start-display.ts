import {
  formatUserPromptDisplaySummary,
  isUserPromptDisplay,
  parseLeadingSkillBlock,
  stripLeadingSkillBlock,
  type PromptDisplaySkill,
  type UserPromptDisplay,
} from "@mira/ui-api";

export interface UserStartPromptInput {
  readonly text: string;
  readonly display?: UserPromptDisplay;
  readonly programmatic?: boolean;
}

export type ResolvedUserStartPrompt =
  | { readonly kind: "structured"; readonly display: UserPromptDisplay }
  | {
      readonly kind: "legacy";
      readonly skill: PromptDisplaySkill;
      readonly restText: string;
      /** Original message text; only for the explicit "view full prompt" panel. */
      readonly fullPrompt: string;
    };

function hasDisplayContent(display: UserPromptDisplay): boolean {
  return Boolean(
    display.skills?.length ||
      display.issues?.length ||
      display.instructions?.trim() ||
      display.extraPrompt?.trim(),
  );
}

export function normalizeSkillName(name: string): string {
  return name.trim().replace(/^\/+/, "");
}

/**
 * Decides whether a user message is a start-work prompt. Messages recorded before
 * structured display data existed are only recognized when Core sent them, so a
 * `<skill>` block typed by the user always renders verbatim.
 */
export function resolveUserStartPrompt(
  input: UserStartPromptInput,
): ResolvedUserStartPrompt | null {
  if (isUserPromptDisplay(input.display) && hasDisplayContent(input.display)) {
    return { kind: "structured", display: input.display };
  }
  if (input.programmatic !== true) return null;
  const parsed = parseLeadingSkillBlock(input.text);
  if (!parsed) return null;
  return {
    kind: "legacy",
    skill: parsed.skill,
    restText: parsed.rest,
    fullPrompt: input.text,
  };
}

function structuredText(display: UserPromptDisplay, text: string): string {
  return formatUserPromptDisplaySummary(display) || stripLeadingSkillBlock(text);
}

/** Copy text of a user message; never contains the skill body or its file location. */
export function userStartPromptCopyText(input: UserStartPromptInput): string {
  const resolved = resolveUserStartPrompt(input);
  if (!resolved) return input.text;
  if (resolved.kind === "structured") {
    return structuredText(resolved.display, input.text);
  }
  const token = `/${normalizeSkillName(resolved.skill.name)}`;
  return resolved.restText.trim() ? `${token}\n${resolved.restText}` : token;
}

/**
 * Text of a message for previews and menus: the summary for structured prompts,
 * the remaining text for older start prompts, and the original text otherwise.
 */
export function userPromptCleanText(input: UserStartPromptInput): string {
  const resolved = resolveUserStartPrompt(input);
  if (!resolved) return input.text;
  if (resolved.kind === "structured") {
    return structuredText(resolved.display, input.text);
  }
  return resolved.restText.trim()
    ? resolved.restText
    : `/${normalizeSkillName(resolved.skill.name)}`;
}
