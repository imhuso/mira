import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type { ToolContext, ToolDefinition, ToolResult } from "@mira/tool-api";
import { buildFileOutlineText } from "./code-outline.ts";
import { defaultSessionFileLedger } from "./file-ledger.ts";
import { computeContentTag, formatHashLine } from "./hashline.ts";
import { parseInternalUrl, readInternalUrl } from "./internal-url.ts";
import { isReadPathConfinedToWorktree } from "../secretary/external-intake-guard.ts";
import { tryReadRichFormat } from "./rich-read.ts";
import { defaultWorkspaceFileIndex } from "./workspace-index.ts";

export const DEFAULT_MAX_READ_LINES = 500;
export const DEFAULT_MAX_READ_BYTES = 50 * 1024;
export const MAX_DIR_ENTRIES = 500;
export const URL_FETCH_TIMEOUT_MS = 15_000;
const MIN_LINES_FOR_UNCHANGED_DEDUPE = 40;

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

export interface LineRangeSelector {
  /** 1-indexed inclusive start line. */
  readonly start: number;
  /** 1-indexed inclusive end line (`Infinity` means EOF). */
  readonly end: number;
}

export interface ParsedReadTarget {
  readonly target: string;
  readonly isUrl: boolean;
  readonly raw: boolean;
  readonly outline?: boolean;
  readonly ranges: readonly LineRangeSelector[];
}

export function isHttpUrl(raw: string): boolean {
  return /^https?:\/\//i.test(raw.trim());
}

/**
 * Parse `read` path selector suffixes:
 * - `src/a.ts:50-80`
 * - `src/a.ts:-60` (lines 1..60)
 * - `src/a.ts:50-` (lines 50..EOF)
 * - `src/a.ts:5-16,960-973`
 * - `src/a.ts:outline` or `src/a.ts:symbols`
 * - `src/a.ts:raw` or `src/a.ts:50-80:raw`
 */
export function parseReadTarget(rawInput: string): ParsedReadTarget {
  const trimmed = rawInput.trim();
  if (isHttpUrl(trimmed)) {
    return { target: trimmed, isUrl: true, raw: false, ranges: [] };
  }

  let working = trimmed;
  let raw = false;
  let outline = false;

  if (/:raw$/i.test(working)) {
    raw = true;
    working = working.slice(0, -4);
  } else if (/:(?:outline|symbols)$/i.test(working)) {
    outline = true;
    working = working.replace(/:(?:outline|symbols)$/i, "");
  }

  // Match trailing `:selector` where selector consists of digits, commas, and dashes.
  // Avoids splitting Windows drive letters like `C:\foo`.
  const selectorMatch = /:([0-9,\-]+)$/.exec(working);
  if (!selectorMatch || selectorMatch.index <= 1) {
    return {
      target: working,
      isUrl: false,
      raw,
      ...(outline ? { outline: true } : {}),
      ranges: [],
    };
  }

  const candidatePath = working.slice(0, selectorMatch.index);
  const selectorStr = selectorMatch[1]!;
  const segments = selectorStr.split(",").filter((s) => s.length > 0);
  const ranges: LineRangeSelector[] = [];

  for (const seg of segments) {
    const m = /^(\d*)-(\d*)$/.exec(seg);
    if (m) {
      const startStr = m[1]!;
      const endStr = m[2]!;
      if (!startStr && !endStr) {
        return {
          target: working,
          isUrl: false,
          raw,
          ...(outline ? { outline: true } : {}),
          ranges: [],
        };
      }
      const start = startStr ? Math.max(1, Number.parseInt(startStr, 10)) : 1;
      const end = endStr
        ? Math.max(start, Number.parseInt(endStr, 10))
        : Number.POSITIVE_INFINITY;
      ranges.push({ start, end });
      continue;
    }
    if (/^\d+$/.test(seg)) {
      const line = Math.max(1, Number.parseInt(seg, 10));
      ranges.push({ start: line, end: line });
      continue;
    }
    return {
      target: working,
      isUrl: false,
      raw,
      ...(outline ? { outline: true } : {}),
      ranges: [],
    };
  }

  return {
    target: candidatePath,
    isUrl: false,
    raw,
    ...(outline ? { outline: true } : {}),
    ranges,
  };
}

function sniffImageMime(buf: Uint8Array, ext: string): string | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return IMAGE_EXTENSIONS[ext.toLowerCase()];
}

function isLikelyBinaryBuffer(buf: Uint8Array): boolean {
  if (buf.length === 0) return false;
  if (
    buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) ||
      (buf[0] === 0xfe && buf[1] === 0xff))
  ) {
    return false;
  }
  const sampleLen = Math.min(buf.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!;
    if (b === 0) {
      return true;
    }
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      controlCount++;
    }
  }
  return controlCount / sampleLen > 0.15;
}

function decodeTextBuffer(buf: Uint8Array): {
  text: string;
  encodingNote?: string;
} {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return {
      text: new TextDecoder("utf-16le").decode(buf.subarray(2)),
      encodingNote: "utf-16le",
    };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return {
      text: new TextDecoder("utf-16be").decode(buf.subarray(2)),
      encodingNote: "utf-16be",
    };
  }
  const slice =
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      ? buf.subarray(3)
      : buf;

  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(slice) };
  } catch {
    return {
      text: new TextDecoder("latin1").decode(slice),
      encodingNote: "non-utf8 (decoded as latin1)",
    };
  }
}

export function htmlToReadableText(html: string): string {
  let s = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
    const hashes = "#".repeat(Number(lvl));
    return `\n\n${hashes} ${stripTags(inner).trim()}\n\n`;
  });
  s = s.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href, inner) => {
      const label = stripTags(inner).trim();
      return label ? `[${label}](${href})` : href;
    },
  );
  s = s.replace(
    /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
    (_m, inner) => `\n- ${stripTags(inner).trim()}`,
  );
  s = s.replace(/<(?:p|div|section|article|br|tr)\b[^>]*>/gi, "\n");
  s = s.replace(
    /<\/(?:p|div|section|article|ul|ol|table|pre|blockquote)>/gi,
    "\n",
  );
  s = stripTags(s);
  s = decodeHtmlEntities(s);
  return s
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "");
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}

export const READ_TOOL_DEFINITION: ToolDefinition = {
  name: "read",
  description:
    "Read files, `:outline`, directories, SQLite/ZIP/TAR (`a.zip!/f:10-40`)/PDF/DOCX/ipynb/images, http(s), or `session://`/`git://`/`proc://`/`agent://`/`issue://`/`pr://`. Supports `;`-batching and `:50-80`, `:-60`, `:5-16,960-973`, `:outline`, `:raw`; returns `[path#TAG]` for `edit`.",
  inputSchema: {
    type: "object",
    required: ["path"],
    properties: {
      path: {
        type: "string",
        description: "Path(s) (`;` batch, `:start-end`/`:outline`/`:raw`) or URL.",
      },
      offset: { type: "integer", description: "1-indexed start line." },
      limit: { type: "integer", description: "Max lines." },
      query: { type: "string", description: "Read-only SQL for `.sqlite`/`.db`." },
      full: { type: "boolean", description: "Bypass unchanged-slice dedup." },
    },
  },
  annotations: {
    title: "Read",
    readOnlyHint: true,
  },
  toolClass: (input) => {
    if (typeof input.path !== "string") return "read-only";
    const parts = splitReadTargets(input.path);
    return parts.some((p) => isHttpUrl(p)) ? "network" : "read-only";
  },
};

function splitReadTargets(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.includes(";") || isHttpUrl(trimmed) || parseInternalUrl(trimmed)) {
    return trimmed ? [trimmed] : [];
  }
  return trimmed
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function executeSingleReadTarget(
  rawPath: string,
  args: Readonly<Record<string, unknown>>,
  ctx: ToolContext | undefined,
  kernel: Kernel | undefined,
  byteBudget: number,
): Promise<ToolResult> {
  if (ctx?.metadata?.untrustedOrigin === true) {
    const baseDirGuard = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();
    const archiveIdx = rawPath.indexOf("!/");
    if (archiveIdx > 0) {
      let inner = rawPath.slice(archiveIdx + 2).trim();
      const selectorMatch = /:([0-9,\-]+|raw|outline|symbols)$/i.exec(inner);
      if (selectorMatch && selectorMatch.index > 0) {
        inner = inner.slice(0, selectorMatch.index);
      }
      const slash = inner.replace(/\\/g, "/");
      if (slash.startsWith("/") || slash.split("/").includes("..")) {
        return {
          content: [{ type: "text", text: "Archive entry path escapes this session's worktree." }],
          isError: true,
        };
      }
    }
    const targetForGuard = parseReadTarget(
      archiveIdx > 0 ? rawPath.slice(0, archiveIdx) : rawPath,
    ).target;
    const preCheck = isReadPathConfinedToWorktree(baseDirGuard, targetForGuard);
    if (!preCheck.ok) {
      return {
        content: [{ type: "text", text: preCheck.reason }],
        isError: true,
      };
    }
  }

  // Handle internal / plugin virtual URL schemes
  const internal = parseInternalUrl(rawPath);
  if (internal) {
    if (internal.scheme === "local") {
      return executeSingleReadTarget(
        internal.rest.replace(/^\/+/, "") || ".",
        args,
        ctx,
        kernel,
        byteBudget,
      );
    }
    const resolved = await readInternalUrl(rawPath, ctx, kernel, {
      full: args.full === true,
    });
    if (resolved) return resolved;
  }

  // Support archive inner-entry syntax: path/to/file.zip!/inner/entry.txt[:10-40]
  const archiveSep = rawPath.indexOf("!/");
  const effectiveRawPath =
    archiveSep > 0 ? rawPath.slice(0, archiveSep) : rawPath;
  const archiveInnerPath =
    archiveSep > 0 ? rawPath.slice(archiveSep + 2) : undefined;

  const parsed = parseReadTarget(effectiveRawPath);

  if (parsed.isUrl) {
    return readUrl(parsed.target, ctx?.signal);
  }

  const baseDir = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();
  const pathResolution = await defaultWorkspaceFileIndex.resolveTargetPath(
    baseDir,
    parsed.target,
    { ...(ctx?.signal ? { signal: ctx.signal } : {}) },
  );

  if (pathResolution.kind === "ambiguous" && pathResolution.candidates) {
    return {
      content: [
        {
          type: "text",
          text: `Ambiguous path "${parsed.target}" matches multiple files:\n${pathResolution.candidates
            .map((c) => `  - ${c}`)
            .join("\n")}\nPass the full workspace-relative path.`,
        },
      ],
      isError: true,
    };
  }

  if (
    pathResolution.kind === "not-found" ||
    !pathResolution.absPath ||
    !pathResolution.displayPath
  ) {
    const absFallback = path.resolve(baseDir, parsed.target);
    const relFallback = path.relative(baseDir, absFallback) || ".";
    const displayFallback = relFallback.startsWith("..")
      ? absFallback
      : relFallback;
    const hint =
      pathResolution.suggestions && pathResolution.suggestions.length > 0
        ? `\nDid you mean:\n${pathResolution.suggestions.map((s) => `  - ${s}`).join("\n")}`
        : "";
    return {
      content: [
        {
          type: "text",
          text: `File or directory not found: ${displayFallback}${hint}`,
        },
      ],
      isError: true,
    };
  }

  const absPath = pathResolution.absPath;
  if (ctx?.metadata?.untrustedOrigin === true) {
    const confined = isReadPathConfinedToWorktree(baseDir, absPath);
    if (!confined.ok) {
      return {
        content: [{ type: "text", text: confined.reason }],
        isError: true,
      };
    }
  }
  const displayPath = pathResolution.displayPath;
  const suffixNotice =
    pathResolution.kind === "unique-suffix"
      ? `(resolved from "${parsed.target}")`
      : undefined;

  const stat = fs.statSync(absPath);

  // Directory listing
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(absPath, { withFileTypes: true });
    const dirs: string[] = [];
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        dirs.push(`${entry.name}/`);
      } else {
        files.push(entry.name);
      }
    }
    dirs.sort((a, b) => a.localeCompare(b));
    files.sort((a, b) => a.localeCompare(b));
    const combined = [...dirs, ...files];
    const truncated = combined.length > MAX_DIR_ENTRIES;
    const shown = truncated ? combined.slice(0, MAX_DIR_ENTRIES) : combined;
    const footer = truncated
      ? `\n... (${combined.length - MAX_DIR_ENTRIES} more entries omitted)`
      : "";
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}/] (${combined.length} entries)\n${shown.join("\n")}${footer}`,
        },
      ],
    };
  }

  const sqlQuery = typeof args.query === "string" ? args.query : undefined;
  const untrusted = ctx?.metadata?.untrustedOrigin === true;
  const richEarly = await tryReadRichFormat(
    {
      absPath,
      displayPath,
      untrusted,
      ...(archiveInnerPath ? { innerPath: archiveInnerPath } : {}),
      ...(sqlQuery ? { sqlQuery } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    },
    kernel,
  );
  if (richEarly) return richEarly;

  const MAX_READ_BYTES = 32 * 1024 * 1024;
  if (stat.size > MAX_READ_BYTES) {
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] File is too large to read in full (${(stat.size / (1024 * 1024)).toFixed(1)} MB > 32 MB limit). Use grep or bash (head/tail/sed) to inspect specific sections.`,
        },
      ],
      isError: true,
    };
  }

  const rawBuf = await fs.promises.readFile(absPath);
  const richWithBuf = await tryReadRichFormat(
    {
      absPath,
      displayPath,
      untrusted,
      rawBuf,
      ...(archiveInnerPath ? { innerPath: archiveInnerPath } : {}),
      ...(sqlQuery ? { sqlQuery } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    },
    kernel,
  );
  if (richWithBuf) return richWithBuf;

  const ext = path.extname(absPath);

  // Image handling
  const imageMime = sniffImageMime(rawBuf, ext);
  if (imageMime && ext.toLowerCase() !== ".svg") {
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] Image file (${imageMime}, ${rawBuf.byteLength} bytes).`,
        },
        {
          type: "image",
          data: rawBuf.toString("base64"),
          mimeType: imageMime,
        },
      ],
    };
  }

  // Binary file detection
  if (isLikelyBinaryBuffer(rawBuf)) {
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}] Binary file (${rawBuf.byteLength} bytes, not displayed as text).`,
        },
      ],
    };
  }

  // Text file decoding
  const { text, encodingNote } = decodeTextBuffer(rawBuf);
  const tag = computeContentTag(text);
  const normalized = text.replace(/\r\n/g, "\n");
  const allLines =
    normalized.length === 0
      ? []
      : (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split(
          "\n",
        );
  const totalLines = allLines.length;
  const sessionId =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;

  // Code / document structural outline mode (`:outline` / `:symbols`)
  if (parsed.outline) {
    const outlineText = buildFileOutlineText(displayPath, tag, allLines);
    return {
      content: [
        {
          type: "text",
          text: suffixNotice ? `${suffixNotice}\n${outlineText}` : outlineText,
        },
      ],
    };
  }

  // Build effective ranges from path selector or offset/limit fallback
  let ranges: LineRangeSelector[] = [...parsed.ranges];
  const hasExplicitSlice =
    parsed.ranges.length > 0 ||
    typeof args.offset === "number" ||
    typeof args.limit === "number";

  if (ranges.length === 0) {
    const offset =
      typeof args.offset === "number" &&
      Number.isFinite(args.offset) &&
      args.offset > 0
        ? Math.floor(args.offset)
        : 1;
    const limit =
      typeof args.limit === "number" &&
      Number.isFinite(args.limit) &&
      args.limit > 0
        ? Math.floor(args.limit)
        : DEFAULT_MAX_READ_LINES;
    ranges = [{ start: offset, end: Math.min(totalLines, offset + limit - 1) }];
  }

  const clampedRanges = ranges.map((r) => ({
    start: Math.max(1, r.start),
    end: Math.min(totalLines, r.end),
  }));

  // Deduplicate redundant full-file re-reads in the same session when content TAG is unchanged
  if (
    sessionId &&
    !hasExplicitSlice &&
    !parsed.raw &&
    args.full !== true &&
    totalLines >= MIN_LINES_FOR_UNCHANGED_DEDUPE &&
    defaultSessionFileLedger.hasSeenExactSlice(
      sessionId,
      absPath,
      tag,
      clampedRanges,
    )
  ) {
    const firstAnchor = formatHashLine(1, allLines[0] ?? "");
    const lastIdx = Math.min(totalLines, DEFAULT_MAX_READ_LINES);
    const lastAnchor = formatHashLine(lastIdx, allLines[lastIdx - 1] ?? "");
    return {
      content: [
        {
          type: "text",
          text: `[${displayPath}#${tag}] (${totalLines} lines — unchanged since earlier read in this session)\n${firstAnchor}\n...\n${lastAnchor}\n(Pass "${displayPath}:<start>-<end>" or \`full: true\` to repeat lines.)`,
        },
      ],
    };
  }

  const maxBytes =
    parsed.ranges.length > 0 ? byteBudget * 2 : byteBudget;

  const headerParts = [`[${displayPath}#${tag}]`];
  if (suffixNotice) headerParts.push(suffixNotice);
  if (encodingNote) headerParts.push(`(${encodingNote})`);
  headerParts.push(`(${totalLines} lines)`);

  const outLines: string[] = [headerParts.join(" ")];
  let byteUsed = Buffer.byteLength(outLines[0]!, "utf8");
  let truncated = false;
  let lastShownLine = 0;
  const actuallyShownRanges: { start: number; end: number }[] = [];

  for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
    const r = ranges[rIdx]!;
    if (rIdx > 0) {
      outLines.push("...");
    }
    const start = Math.max(1, r.start);
    const end = Math.min(totalLines, r.end);
    let segLast = start - 1;
    for (let ln = start; ln <= end; ln++) {
      const lineText = allLines[ln - 1] ?? "";
      const formatted = parsed.raw ? lineText : formatHashLine(ln, lineText);
      const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
      if (byteUsed + lineBytes > maxBytes && lastShownLine > 0) {
        truncated = true;
        break;
      }
      outLines.push(formatted);
      byteUsed += lineBytes;
      lastShownLine = ln;
      segLast = ln;
    }
    if (segLast >= start) {
      actuallyShownRanges.push({ start, end: segLast });
    }
    if (truncated) break;
  }

  if (sessionId && actuallyShownRanges.length > 0) {
    defaultSessionFileLedger.recordSeen({
      sessionId,
      absPath,
      tag,
      totalLines,
      ranges: actuallyShownRanges,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    });
  }

  const lastRangeEnd = ranges[ranges.length - 1]?.end ?? totalLines;
  if (truncated || (parsed.ranges.length === 0 && lastRangeEnd < totalLines)) {
    const nextStart = Math.min(totalLines, (lastShownLine || lastRangeEnd) + 1);
    const nextEnd = Math.min(totalLines, nextStart + DEFAULT_MAX_READ_LINES - 1);
    outLines.push(
      `... truncated (showing up to line ${lastShownLine || lastRangeEnd} of ${totalLines}). Use "${displayPath}:${nextStart}-${nextEnd}" or "${displayPath}:outline" to inspect more.`,
    );
  }

  return {
    content: [{ type: "text", text: outLines.join("\n") }],
  };
}

export async function executeReadTool(
  args: Readonly<Record<string, unknown>>,
  ctx?: ToolContext,
  kernel?: Kernel,
): Promise<ToolResult> {
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath) {
    return {
      content: [{ type: "text", text: 'Missing required parameter "path".' }],
      isError: true,
    };
  }

  const targets = splitReadTargets(rawPath);
  if (targets.length === 1) {
    return executeSingleReadTarget(
      targets[0]!,
      args,
      ctx,
      kernel,
      DEFAULT_MAX_READ_BYTES,
    );
  }

  const perTargetBudget = Math.max(
    12 * 1024,
    Math.floor((DEFAULT_MAX_READ_BYTES * 1.6) / targets.length),
  );
  const results = await Promise.all(
    targets.map((target) =>
      executeSingleReadTarget(target, args, ctx, kernel, perTargetBudget),
    ),
  );

  const combinedBlocks: ToolResult["content"][number][] = [];
  const textParts: string[] = [];
  let allErrored = true;

  for (const res of results) {
    if (!res.isError) allErrored = false;
    for (const block of res.content) {
      if (block.type === "text") {
        textParts.push(block.text);
      } else {
        combinedBlocks.push(block);
      }
    }
  }

  return {
    content: [
      ...(textParts.length > 0
        ? [{ type: "text" as const, text: textParts.join("\n\n") }]
        : []),
      ...combinedBlocks,
    ],
    ...(allErrored ? { isError: true } : {}),
  };
}

const MAX_IMAGE_URL_BYTES = 10 * 1024 * 1024;

async function readUrl(url: string, signal?: AbortSignal): Promise<ToolResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), URL_FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mira/1.0 (+https://github.com/imhuso/mira)",
        Accept: "text/markdown, text/plain, text/html;q=0.9, */*;q=0.8",
      },
    });
    if (!resp.ok) {
      return {
        content: [
          {
            type: "text",
            text: `Failed to fetch ${url}: HTTP ${resp.status} ${resp.statusText}`,
          },
        ],
        isError: true,
      };
    }
    const contentType = resp.headers.get("content-type") ?? "";
    const headerMime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const rawBuf = new Uint8Array(await resp.arrayBuffer());

    const sniffedMime = sniffImageMime(rawBuf, "");
    const headerImageMime =
      headerMime.startsWith("image/") && headerMime !== "image/svg+xml"
        ? headerMime
        : undefined;
    const imageMime = sniffedMime ?? headerImageMime;

    if (imageMime) {
      if (rawBuf.byteLength > MAX_IMAGE_URL_BYTES) {
        return {
          content: [
            {
              type: "text",
              text: `[${url}] Image is too large (${(rawBuf.byteLength / (1024 * 1024)).toFixed(1)} MB > ${MAX_IMAGE_URL_BYTES / (1024 * 1024)} MB limit).`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `[${url}] Image (${imageMime}, ${rawBuf.byteLength} bytes).`,
          },
          {
            type: "image",
            data: Buffer.from(rawBuf).toString("base64"),
            mimeType: imageMime,
          },
        ],
      };
    }

    if (isLikelyBinaryBuffer(rawBuf)) {
      return {
        content: [
          {
            type: "text",
            text: `[${url}] Binary response (${headerMime || "application/octet-stream"}, ${rawBuf.byteLength} bytes, not displayed as text).`,
          },
        ],
      };
    }

    const { text: rawText } = decodeTextBuffer(rawBuf);
    const readable = /html/i.test(contentType)
      ? htmlToReadableText(rawText)
      : rawText;
    const tag = computeContentTag(readable);
    const truncated = readable.length > DEFAULT_MAX_READ_BYTES;
    const body = truncated
      ? `${readable.slice(0, DEFAULT_MAX_READ_BYTES)}\n... truncated (${readable.length} chars total)`
      : readable;
    return {
      content: [{ type: "text", text: `[${url}#${tag}]\n${body}` }],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text",
          text: `Failed to fetch ${url}: ${message}`,
        },
      ],
      isError: true,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
