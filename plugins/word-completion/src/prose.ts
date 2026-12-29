/** Which words of a prompt are plain prose, as opposed to code, paths, markup and commands. */

const MAX_TEXT = 20_000;
const MAX_LINE = 1_000;

const WORDS = /[\p{L}\p{M}']+/gu;
const CODE_CHARACTERS = /[\\/@_=:{}[\]<>\d]|\p{Ll}\p{Lu}/u;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const TAG = /<(?:!--|(\/?)([A-Za-z][A-Za-z0-9-]*)((?:"[^"]*"|'[^']*'|[^"'<>])*)>)/y;

export interface WordSpan {
  readonly start: number;
  readonly end: number;
}

/** The text with code blocks, inline code and markup replaced by spaces of the same length. */
export function maskNonProse(text: string): string {
  if (!/[`<]|~~~/.test(text)) return text;
  return maskInline(maskFences(text));
}

const blank = (text: string) => text.replace(/[^\n]/g, " ");

function maskFences(text: string): string {
  let fence = "";
  return text
    .split("\n")
    .map((line) => {
      const [, , marker = "", rest = ""] = FENCE.exec(line) ?? [];
      if (fence) {
        if (marker.startsWith(fence) && !rest.trim()) fence = "";
        return blank(line);
      }
      if (!marker || (marker[0] === "`" && rest.includes("`"))) return line;
      fence = marker;
      return blank(line);
    })
    .join("\n");
}

function maskInline(text: string): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const next = text.slice(at).search(/[`<]/);
    if (next < 0) break;
    out += text.slice(at, at + next);
    at += next;
    const end = text[at] === "`" ? codeEnd(text, at) : tagEnd(text, at);
    if (end > at) {
      out += blank(text.slice(at, end));
      at = end;
    } else {
      const run = /^(?:`+|<)/.exec(text.slice(at))![0];
      out += run;
      at += run.length;
    }
  }
  return out + text.slice(at);
}

/** End of the inline code starting at `at`, or `at` when it is never closed. */
function codeEnd(text: string, at: number): number {
  const runs = /`+/g;
  runs.lastIndex = at;
  const length = runs.exec(text)![0].length;
  for (let run = runs.exec(text); run; run = runs.exec(text)) {
    if (run[0].length === length) return runs.lastIndex;
  }
  return at;
}

/** End of the tag at `at` and, for an opening tag, of its content; `at` when there is no tag. */
function tagEnd(text: string, at: number): number {
  TAG.lastIndex = at;
  const tag = TAG.exec(text);
  if (!tag) return at;
  const end = TAG.lastIndex;
  const [, closing, name, attributes] = tag;
  if (!name) {
    const close = text.indexOf("-->", end);
    return close < 0 ? text.length : close + 3;
  }
  if (closing || attributes?.endsWith("/")) return end;
  let depth = 1;
  for (let next = text.indexOf("<", end); next >= 0; ) {
    TAG.lastIndex = next;
    const inner = TAG.exec(text);
    const innerEnd = inner ? TAG.lastIndex : next + 1;
    if (inner?.[2]?.toLowerCase() === name.toLowerCase()) {
      if (inner[1]) depth--;
      else if (!inner[3]?.endsWith("/")) depth++;
      if (depth === 0) return innerEnd;
    }
    next = text.indexOf("<", innerEnd);
  }
  return end;
}

function isCommandLine(line: string): boolean {
  return line.trimStart().startsWith("/") || line.startsWith("->") || line.startsWith("=>");
}

/** Whether the whitespace-separated token around the word looks like a path, identifier or number. */
function inCodeToken(line: string, start: number, end: number): boolean {
  const before = /\S*$/.exec(line.slice(0, start))![0];
  const after = /^\S*/.exec(line.slice(end))![0];
  return CODE_CHARACTERS.test(before + line.slice(start, end) + after);
}

export function proseWords(text: string): WordSpan[] {
  const spans: WordSpan[] = [];
  if (text.length > MAX_TEXT) return spans;
  const masked = maskNonProse(text);
  let offset = 0;
  for (const line of text.split("\n")) {
    if (line.length <= MAX_LINE && !isCommandLine(line)) {
      for (const match of masked.slice(offset, offset + line.length).matchAll(WORDS)) {
        const start = match.index;
        const end = start + match[0].length;
        if (!inCodeToken(line, start, end)) spans.push({ start: offset + start, end: offset + end });
      }
    }
    offset += line.length + 1;
  }
  return spans;
}

/** The prose word that ends the text, if the user is typing one. */
export function wordAtEnd(text: string): WordSpan | null {
  const start = text.search(/[\p{L}\p{M}']+$/u);
  if (start < 0 || text.length > MAX_TEXT || /^\s*(?:!|\$\$?(?:\s|$))/.test(text)) return null;
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  if (line.length > MAX_LINE || isCommandLine(line)) return null;
  const masked = maskNonProse(text);
  // An unclosed backtick means the caret is inside code the user is still typing.
  if (!masked.slice(start).trim() || masked.slice(lineStart).includes("`")) return null;
  return inCodeToken(line, start - lineStart, line.length) ? null : { start, end: text.length };
}

/** `typed`: written by hand. `long`: long but probably still written by hand. `pasted`: anything else. */
export function promptKind(text: string): "typed" | "long" | "pasted" {
  const lines = text.split("\n");
  if (
    text.length < 8 ||
    text.length > 5_000 ||
    lines.length > 25 ||
    lines.some((line) => line.length > 600) ||
    text.trimStart().startsWith("/")
  ) {
    return "pasted";
  }
  const visible = (value: string) => value.replace(/\s/g, "").length;
  if (visible(maskNonProse(text)) < 0.6 * visible(text)) return "pasted";
  return text.length <= 1_500 ? "typed" : "long";
}
