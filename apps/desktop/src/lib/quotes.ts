import type { QuoteItem } from "./draft-items.ts";

/** Longest single quote, and the most all quotes of one draft may add up to. */
export const MAX_QUOTE_LENGTH = 4000;
export const MAX_QUOTES_LENGTH = 12000;

let quoteSeq = 0;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never leave half of a surrogate pair behind.
  const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "");
  return `${cut}…`;
}

/** Appends `texts` as quotes, shortening or dropping whatever exceeds the caps. */
export function addQuotes(
  quotes: readonly QuoteItem[],
  texts: readonly string[],
): { quotes: readonly QuoteItem[]; truncated: boolean } {
  const next = [...quotes];
  let room = MAX_QUOTES_LENGTH - quotes.reduce((sum, quote) => sum + quote.text.length, 0);
  let truncated = false;
  for (const raw of texts) {
    const text = raw.replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");
    if (!text) continue;
    const max = Math.min(MAX_QUOTE_LENGTH, room);
    if (text.length > max) truncated = true;
    if (max < 2) continue;
    const clipped = clip(text, max);
    room -= clipped.length;
    quoteSeq += 1;
    next.push({ id: `quote-${Date.now().toString(36)}-${quoteSeq}`, text: clipped });
  }
  return { quotes: next, truncated };
}

/** A clipped quote may stop inside a code fence; close it so it cannot swallow what follows. */
function closeFence(text: string): string {
  let open = "";
  for (const line of text.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) continue;
    const [, marks = "", rest = ""] = fence;
    if (!open) open = marks;
    else if (marks[0] === open[0] && marks.length >= open.length && !rest.trim()) open = "";
  }
  return open ? `${text}\n${open}` : text;
}

/** The message as sent: each quote as its own Markdown blockquote, then the typed text. */
export function formatQuotedPrompt(body: string, quotes: readonly QuoteItem[]): string {
  if (quotes.length === 0) return body;
  const blocks = quotes.map((quote) =>
    closeFence(quote.text)
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n"),
  );
  if (body) blocks.push(body);
  return blocks.join("\n\n");
}
