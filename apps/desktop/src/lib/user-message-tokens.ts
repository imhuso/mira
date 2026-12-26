import {
  findComposerInlineTokens,
  type ComposerInlineToken,
} from "../components/composer/composer-tokens.ts";

export type UserMessageSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "token"; readonly token: ComposerInlineToken };

export interface UserMessageTokenCatalog {
  readonly skillNames: ReadonlySet<string>;
  readonly commandNames: ReadonlySet<string>;
}

/**
 * Splits a sent user prompt into plain-text spans and recognized `/skill` /
 * `/command` tokens so the message bubble can render them as inline blocks
 * while keeping the rest of the message in the same whole bubble.
 */
export function splitUserMessageTokens(
  text: string,
  catalog: UserMessageTokenCatalog,
): readonly UserMessageSegment[] {
  if (!text) return [];
  const tokens = findComposerInlineTokens(text, {
    skillNames: catalog.skillNames,
    commandNames: catalog.commandNames,
  });
  if (tokens.length === 0) {
    return [{ kind: "text", text }];
  }
  const segments: UserMessageSegment[] = [];
  let cursor = 0;
  for (const token of tokens) {
    if (token.from > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, token.from) });
    }
    segments.push({ kind: "token", token });
    cursor = token.to;
  }
  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }
  return segments;
}
