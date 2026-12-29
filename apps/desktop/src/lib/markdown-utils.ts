export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";

const CALLOUT_TAG_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)/i;

export interface ParsedCallout {
  readonly kind: CalloutKind;
  readonly restFirstText: string;
}

export function matchCalloutPrefix(text: string): ParsedCallout | null {
  const m = CALLOUT_TAG_RE.exec(text);
  if (!m?.[1]) return null;
  const kind = m[1].toLowerCase() as CalloutKind;
  const restFirstText = text.slice(m[0].length);
  return { kind, restFirstText };
}

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;

/** Fast pure-string check for CommonMark closing fence lines (avoids compiling RegExp per line). */
export function isClosingFenceLine(
  line: string,
  fenceChar: "`" | "~",
  minLen: number,
): boolean {
  let i = 0;
  const len = line.length;
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i++;
  let count = 0;
  const targetCode = fenceChar.charCodeAt(0);
  while (i < len && line.charCodeAt(i) === targetCode) {
    count++;
    i++;
  }
  if (count < minLen) return false;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
    i++;
  }
  return true;
}

/**
 * Gently closes trailing incomplete Markdown constructs ONLY while a message is
 * actively streaming so partial tokens do not flicker between raw syntax and
 * formatted blocks. Completed messages must pass `streaming = false` (no-op).
 */
export function healStreamingMarkdown(content: string, streaming = true): string {
  if (!streaming || !content) {
    return content;
  }

  const lines = content.split("\n");
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  for (const line of lines) {
    if (openFenceChar === null) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m?.[1]) {
        const marker = m[1];
        const info = m[2] ?? "";
        // In CommonMark, backtick fences cannot contain backticks in their info string.
        if (marker[0] === "`" && info.includes("`")) {
          continue;
        }
        openFenceChar = marker[0] as "`" | "~";
        openFenceLen = marker.length;
      }
    } else {
      if (isClosingFenceLine(line, openFenceChar, openFenceLen)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
    }
  }

  // 1. Inside an unclosed fenced code block -> close the fence cleanly.
  if (openFenceChar !== null) {
    const closing = openFenceChar.repeat(openFenceLen);
    return content.endsWith("\n") ? `${content}${closing}` : `${content}\n${closing}`;
  }

  // 2. Inspect trailing line for dangling fence opener or unclosed inline code.
  let out = content;
  const lastNewline = out.lastIndexOf("\n");
  const prefix = lastNewline === -1 ? "" : out.slice(0, lastNewline + 1);
  let lastLine = lastNewline === -1 ? out : out.slice(lastNewline + 1);

  // Strip a lone trailing "`" or "``" at the very end of the line (user/model just started typing code)
  const danglingTicks = /^(.*?)((?<!`)`{1,2})$/.exec(lastLine);
  if (danglingTicks && !hasUnclosedInlineCode(danglingTicks[1] ?? "")) {
    lastLine = danglingTicks[1] ?? "";
    out = prefix + lastLine;
  } else {
    const unclosedTickRun = getUnclosedInlineCodeDelimiter(lastLine);
    if (unclosedTickRun) {
      return `${out}${unclosedTickRun}`;
    }
  }

  // 3. Outside inline code: heal trailing incomplete `[label](url...` so raw URLs don't flash.
  const incompleteLinkRe = /\[([^\][]+)\]\(([^)\s]*)$/;
  const linkMatch = incompleteLinkRe.exec(lastLine);
  if (linkMatch && !isInsideInlineCode(lastLine, linkMatch.index)) {
    lastLine = `${lastLine.slice(0, linkMatch.index)}${linkMatch[1]}`;
    out = prefix + lastLine;
  }

  // Intentionally do NOT speculatively close `**` or `~~` during streaming:
  // speculative bolding flips text between 600 and 400 weight when `*` is used
  // for globs (`**/src`), math (`a * b`), or bullets.
  return out;
}

const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u3040-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;

/**
 * Zero-width character placed outside a `**` marker. Micromark classifies characters with
 * `/\s/`, which matches U+FEFF but not U+200B, so only the former counts as the space that
 * CommonMark's flanking rule asks for.
 */
const EMPHASIS_GUARD = "\uFEFF";

/** A line that starts a new block, so an unclosed `**` above it cannot continue into it. */
const BLOCK_START_RE = /^ {0,3}(?:#{1,6}\s|>|\||[-*+]\s|\d+[.)]\s)/;
const LINK_DESTINATION_RE = /\]\((?:<[^>\n]*>|(?:[^\s()]|\([^\s()]*\))*)/y;

/**
 * Works around CommonMark's flanking delimiter rule for CJK text where `**`
 * wraps text starting or ending with punctuation (e.g. `**会话流（foo）**说明`,
 * `这是**「重点」**内容` or bold file references such as "见**`a.ts:1`**处理")
 * without ASCII spaces around the markers. Leaves fenced code blocks, inline
 * code spans and link destinations untouched.
 * `remarkStripEmphasisGuards` removes the inserted characters after parsing.
 */
export function normalizeCjkEmphasis(content: string): string {
  if (!content?.includes("**")) {
    return content;
  }

  const out: string[] = [];
  let paragraph: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join("\n");
    out.push(text.includes("**") ? normalizeCjkEmphasisParagraph(text) : text);
    paragraph = [];
  };

  for (const line of content.split("\n")) {
    if (openFenceChar !== null) {
      if (isClosingFenceLine(line, openFenceChar, openFenceLen)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      out.push(line);
      continue;
    }
    const m = FENCE_OPEN_RE.exec(line);
    const marker = m?.[1];
    if (marker && !(marker[0] === "`" && (m?.[2] ?? "").includes("`"))) {
      flushParagraph();
      openFenceChar = marker[0] as "`" | "~";
      openFenceLen = marker.length;
      out.push(line);
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      out.push(line);
      continue;
    }
    if (BLOCK_START_RE.test(line)) flushParagraph();
    paragraph.push(line);
  }
  flushParagraph();

  return out.join("\n");
}

/** Index just past the code span opened by `run` backticks at `start`, or -1 when it never closes. */
function findCodeSpanEnd(text: string, start: number, run: number): number {
  let i = start + run;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    const from = i;
    while (text[i] === "`") i++;
    if (i - from === run) return i;
  }
  return -1;
}

function normalizeCjkEmphasisParagraph(text: string): string {
  const isTableRow = text.trimStart().startsWith("|");
  let out = "";
  let i = 0;
  let strongOpen = false;

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const end = findCodeSpanEnd(text, i, run);
      const next = end === -1 ? i + run : end;
      out += text.slice(i, next);
      i = next;
      continue;
    }

    if (ch === "]" && text[i + 1] === "(") {
      LINK_DESTINATION_RE.lastIndex = i;
      const destination = LINK_DESTINATION_RE.exec(text)?.[0] ?? ch;
      out += destination;
      i += destination.length;
      continue;
    }

    if (ch === "*" && text[i + 1] === "*") {
      let run = 2;
      while (text[i + run] === "*") run++;
      const stars = text.slice(i, i + run);
      const prev = i > 0 ? text[i - 1]! : "";
      const next = text[i + run] ?? "";
      i += run;
      if (run !== 2) {
        out += stars;
        continue;
      }

      const spaceBefore = prev === "" || /\s/.test(prev);
      const spaceAfter = next === "" || /\s/.test(next);
      const punctBefore = UNICODE_PUNCT_RE.test(prev);
      const punctAfter = UNICODE_PUNCT_RE.test(next);
      const nearCjk = CJK_OR_FULLWIDTH_RE.test(prev) || CJK_OR_FULLWIDTH_RE.test(next);

      // Pair markers the way CommonMark does: close an open run first, open one otherwise.
      if (strongOpen && !spaceBefore) {
        const blocked = punctBefore && !punctAfter && !spaceAfter;
        if (!blocked || nearCjk) strongOpen = false;
        out += blocked && nearCjk ? stars + EMPHASIS_GUARD : stars;
      } else if (!spaceAfter) {
        const blocked = punctAfter && !punctBefore && !spaceBefore;
        if (!blocked || nearCjk) strongOpen = true;
        out += blocked && nearCjk ? EMPHASIS_GUARD + stars : stars;
      } else {
        out += stars;
      }
      continue;
    }

    // Table cells are parsed separately, so bold never spans a cell border.
    if (ch === "|" && isTableRow) strongOpen = false;
    out += ch;
    i++;
  }

  return out;
}

/** Remark plugin dropping the characters `normalizeCjkEmphasis` added, so copied text stays clean. */
export function remarkStripEmphasisGuards() {
  const visit = (node: MdastParentLike): void => {
    // Any literal node: indented code is not recognized before parsing.
    if (node.value?.includes(EMPHASIS_GUARD)) {
      node.value = node.value.replaceAll(EMPHASIS_GUARD, "");
    }
    node.children?.forEach(visit);
  };
  return visit;
}

function getUnclosedInlineCodeDelimiter(line: string): string | null {
  let i = 0;
  let openLen = 0;
  while (i < line.length) {
    if (line[i] === "\\" && openLen === 0) {
      i += 2;
      continue;
    }
    if (line[i] === "`") {
      let run = 0;
      while (i < line.length && line[i] === "`") {
        run++;
        i++;
      }
      if (openLen === 0) {
        openLen = run;
      } else if (run === openLen) {
        openLen = 0;
      }
      continue;
    }
    i++;
  }
  return openLen > 0 ? "`".repeat(openLen) : null;
}

function hasUnclosedInlineCode(line: string): boolean {
  return getUnclosedInlineCodeDelimiter(line) !== null;
}

function isInsideInlineCode(text: string, targetIndex: number): boolean {
  return hasUnclosedInlineCode(text.slice(0, targetIndex));
}

const LANG_ALIASES: Readonly<Record<string, string>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  json5: "json5",
  jsonl: "jsonl",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  shellscript: "bash",
  console: "bash",
  ps1: "powershell",
  psm1: "powershell",
  powershell: "powershell",
  py: "python",
  pyi: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "ini",
  properties: "ini",
  env: "dotenv",
  dotenv: "dotenv",
  sql: "sql",
  diff: "diff",
  patch: "diff",
  c: "c",
  h: "c",
  cpp: "cpp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  "c#": "csharp",
  csharp: "csharp",
  java: "java",
  swift: "swift",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  groovy: "groovy",
  gradle: "groovy",
  scala: "scala",
  sbt: "scala",
  rb: "ruby",
  ruby: "ruby",
  php: "php",
  dart: "dart",
  lua: "lua",
  zig: "zig",
  ex: "elixir",
  exs: "elixir",
  elixir: "elixir",
  r: "r",
  pl: "perl",
  perl: "perl",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  makefile: "make",
  make: "make",
  mk: "make",
  cmake: "cmake",
  nginx: "nginx",
  graphql: "graphql",
  gql: "graphql",
  proto: "proto",
  protobuf: "proto",
  prisma: "prisma",
  tf: "terraform",
  tfvars: "terraform",
  terraform: "terraform",
  hcl: "hcl",
  csv: "csv",
  tsv: "tsv",
};

const VALID_SHIKI_LANG_TOKEN_RE = /^[a-z0-9_+#.-]{1,32}$/;

export interface FenceInfo {
  readonly rawLang: string;
  readonly displayLang: string;
  readonly grammar: string | null;
  readonly filePath?: string;
}

export function parseFenceInfo(className?: string): FenceInfo {
  if (!className) {
    return { rawLang: "text", displayLang: "text", grammar: null };
  }
  // Supports `language-ts`, `language-ts:src/app.ts`, or `language-src/app.ts`
  const m = /language-([^\s]+)/.exec(className);
  const token = m?.[1] ?? "text";
  const colonIdx = token.indexOf(":");
  const langPart = (colonIdx !== -1 ? token.slice(0, colonIdx) : token).toLowerCase();
  const pathPart = colonIdx !== -1 ? token.slice(colonIdx + 1).trim() : undefined;

  if (
    langPart === "text" ||
    langPart === "plaintext" ||
    langPart === "txt" ||
    langPart === "ansi" ||
    langPart === "terminal"
  ) {
    return {
      rawLang: langPart,
      displayLang: langPart === "ansi" || langPart === "terminal" ? langPart : "text",
      grammar: null,
      ...(pathPart ? { filePath: pathPart } : {}),
    };
  }

  const grammar =
    LANG_ALIASES[langPart] ??
    (VALID_SHIKI_LANG_TOKEN_RE.test(langPart) ? langPart : null);
  return {
    rawLang: langPart,
    displayLang: langPart,
    grammar,
    ...(pathPart ? { filePath: pathPart } : {}),
  };
}

const MATH_FAST_RE =
  /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([^\n]+?\\\)|(?<!\\)\$(?!\s)[^$\n]{1,200}?(?<!\s)\$/;

/** Fast-path check so messages without LaTeX skip `remark-math` and never load KaTeX. */
export function hasMathSyntax(content: string): boolean {
  if (!content) return false;
  if (!content.includes("$") && !content.includes("\\(") && !content.includes("\\[")) {
    return false;
  }
  return MATH_FAST_RE.test(content);
}

/**
 * Converts standard LaTeX delimiters (`\[...\]` and `\(...\)`) into `$$...$$` / `$...$`
 * for `remark-math`, skipping fenced code blocks and inline code spans.
 */
export function normalizeLatexDelimiters(content: string): string {
  if (!content || (!content.includes("\\(") && !content.includes("\\["))) {
    return content;
  }

  const lines = content.split("\n");
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  const out: string[] = [];
  for (const line of lines) {
    if (openFenceChar === null) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m?.[1]) {
        const marker = m[1];
        const info = m[2] ?? "";
        if (!(marker[0] === "`" && info.includes("`"))) {
          openFenceChar = marker[0] as "`" | "~";
          openFenceLen = marker.length;
          out.push(line);
          continue;
        }
      }
    } else {
      if (isClosingFenceLine(line, openFenceChar, openFenceLen)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      out.push(line);
      continue;
    }

    // Outside fenced code blocks: rewrite \(...\) and \[...\] outside inline backticks.
    out.push(rewriteLineLatexDelimiters(line));
  }

  return out.join("\n");
}

function rewriteLineLatexDelimiters(line: string): string {
  if (!line.includes("\\(") && !line.includes("\\[") && !line.includes("\\]")) {
    return line;
  }
  // Split around inline code spans so we never alter code like `\[a-z\]`.
  const parts = line.split(/(`+[^`]*`+)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(/\\\[/g, () => "$$")
        .replace(/\\\]/g, () => "$$")
        .replace(/\\\(([^)\n]+?)\\\)/g, (_m, inner: string) => `$${inner.trim()}$`);
    })
    .join("");
}

interface MdastParentLike {
  type: string;
  value?: string;
  children?: MdastParentLike[];
}

const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;

/**
 * Remark plugin hiding HTML comments (`<!-- ... -->`), matching GitHub's rendered view.
 * Works on the parsed tree, so code blocks and inline code keep their literal comments;
 * an `html` node made only of comments is removed, any other markup around them is kept.
 */
export function remarkHideHtmlComments() {
  const visit = (node: MdastParentLike): void => {
    const children = node.children;
    if (!children) return;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (child.type === "html" && child.value?.includes("<!--")) {
        const rest = child.value.replace(HTML_COMMENT_RE, "");
        if (rest.trim()) child.value = rest;
        else children.splice(i, 1);
      } else {
        visit(child);
      }
    }
  };
  return visit;
}

export type MarkdownSegment =
  | { readonly kind: "markdown"; readonly content: string }
  | {
      readonly kind: "details";
      readonly summary: string;
      readonly body: string;
      readonly defaultOpen: boolean;
    };

const DETAILS_OPEN_RE =
  /^ {0,3}<details(\s+open(?:\s*=\s*["']?[^"'\s>]*["']?)?)?\s*>(.*)$/i;
const DETAILS_CLOSE_RE = /^ {0,3}<\/details>\s*$/i;
const SUMMARY_INLINE_RE = /<summary[^>]*>([\s\S]*?)<\/summary>/i;

/**
 * Splits top-level `<details><summary>...</summary>...</details>` blocks outside
 * fenced code blocks into safe structured disclosure segments (no raw HTML injection).
 */
export function splitDetailsBlocks(content: string): readonly MarkdownSegment[] | null {
  if (!content?.toLowerCase().includes("<details")) {
    return null;
  }

  const lines = content.split("\n");
  const segments: MarkdownSegment[] = [];
  let mdBuf: string[] = [];

  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let i = 0;
  let foundAny = false;

  const flushMd = () => {
    const joined = mdBuf.join("\n");
    if (joined.trim().length > 0) {
      segments.push({ kind: "markdown", content: joined });
    }
    mdBuf = [];
  };

  const pushDetails = (innerRaw: string, defaultOpen: boolean) => {
    const summaryMatch = SUMMARY_INLINE_RE.exec(innerRaw);
    const summary = summaryMatch?.[1]?.replace(/<[^>]+>/g, "").trim() || "";
    const body = summaryMatch
      ? innerRaw.slice(summaryMatch.index + summaryMatch[0].length).trim()
      : innerRaw.trim();
    segments.push({
      kind: "details",
      summary,
      body,
      defaultOpen,
    });
    foundAny = true;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (openFenceChar === null) {
      const fm = FENCE_OPEN_RE.exec(line);
      if (fm?.[1]) {
        const marker = fm[1];
        const info = fm[2] ?? "";
        if (!(marker[0] === "`" && info.includes("`"))) {
          openFenceChar = marker[0] as "`" | "~";
          openFenceLen = marker.length;
          mdBuf.push(line);
          i++;
          continue;
        }
      }
    } else {
      if (isClosingFenceLine(line, openFenceChar, openFenceLen)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      mdBuf.push(line);
      i++;
      continue;
    }

    const openMatch = DETAILS_OPEN_RE.exec(line);
    if (openMatch) {
      const defaultOpen = Boolean(openMatch[1]);
      const restOfOpenLine = openMatch[2] ?? "";

      // Single-line `<details><summary>...</summary>...</details>`
      const inlineCloseIdx = restOfOpenLine.search(/<\/details>\s*$/i);
      if (inlineCloseIdx !== -1) {
        flushMd();
        pushDetails(restOfOpenLine.slice(0, inlineCloseIdx).trim(), defaultOpen);
        i++;
        continue;
      }

      // Multi-line: find matching closing `</details>` (respecting fences inside details)
      let depth = 1;
      let innerFenceChar: "`" | "~" | null = null;
      let innerFenceLen = 0;
      let j = i + 1;
      while (j < lines.length && depth > 0) {
        const cur = lines[j]!;
        if (innerFenceChar === null) {
          const fm = FENCE_OPEN_RE.exec(cur);
          if (fm?.[1] && !(fm[1][0] === "`" && (fm[2] ?? "").includes("`"))) {
            innerFenceChar = fm[1][0] as "`" | "~";
            innerFenceLen = fm[1].length;
          } else if (DETAILS_OPEN_RE.test(cur)) {
            if (!/<\/details>\s*$/i.test(cur)) {
              depth++;
            }
          } else if (DETAILS_CLOSE_RE.test(cur)) {
            depth--;
            if (depth === 0) break;
          }
        } else {
          if (isClosingFenceLine(cur, innerFenceChar, innerFenceLen)) {
            innerFenceChar = null;
            innerFenceLen = 0;
          }
        }
        j++;
      }

      if (depth === 0 && j < lines.length) {
        flushMd();
        const innerLines = restOfOpenLine.trim()
          ? [restOfOpenLine, ...lines.slice(i + 1, j)]
          : lines.slice(i + 1, j);
        pushDetails(innerLines.join("\n").trim(), defaultOpen);
        i = j + 1;
        continue;
      }
    }

    mdBuf.push(line);
    i++;
  }

  if (!foundAny) return null;
  flushMd();
  return segments;
}
