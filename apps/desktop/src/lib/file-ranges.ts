import {
  parseFileLocation,
  parseInlineCodeFileRef,
  type FileLineRange,
  type OpenFileRequest,
} from "./diff-parser.ts";
import { isClosingFenceLine } from "./markdown-utils.ts";
import { toWorkspaceRelativePath } from "./tool-display.ts";

/** Ranges taller than this share of the viewport are anchored by their first line. */
const LONG_RANGE_RATIO = 0.6;
const LONG_RANGE_TOP_RATIO = 0.25;
const LONG_RANGE_CONTEXT_LINES = 4;
/** Used while the editor has no layout yet. */
const FALLBACK_LINE_HEIGHT = 20;
const FALLBACK_VIEWPORT_HEIGHT = 480;

/** Drops invalid entries and duplicates, then sorts by start and end. */
export function normalizeRanges(ranges: readonly FileLineRange[]): readonly FileLineRange[] {
  const byKey = new Map<string, FileLineRange>();
  for (const { start, end } of ranges) {
    if (!Number.isInteger(start) || start < 1) continue;
    const safeEnd = Number.isInteger(end) && end > start ? end : start;
    byKey.set(`${start}-${safeEnd}`, { start, end: safeEnd });
  }
  return [...byKey.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

export function isSameRange(a: FileLineRange | null, b: FileLineRange | null): boolean {
  return a === b || (a !== null && b !== null && a.start === b.start && a.end === b.end);
}

export interface TargetSelection {
  readonly ranges: readonly FileLineRange[];
  readonly activeIndex: number;
  /** Lines the user picked in the gutter; shown instead of the active range until they navigate. */
  readonly picked: FileLineRange | null;
}

export function requestedRange(req: OpenFileRequest): FileLineRange | null {
  return req.startLine ? { start: req.startLine, end: req.endLine ?? req.startLine } : null;
}

export function resolveTargetSelection(target: OpenFileRequest): TargetSelection {
  const own = requestedRange(target);
  const listed = target.ranges ?? [];
  const wanted = listed[target.activeRangeIndex ?? -1] ?? own ?? null;
  const ranges = normalizeRanges(wanted ? [...listed, wanted] : listed);
  const [active] = wanted ? normalizeRanges([wanted]) : [];
  const index = active ? ranges.findIndex((r) => isSameRange(r, active)) : 0;
  return { ranges, activeIndex: Math.max(0, index), picked: null };
}

export function currentRange(selection: TargetSelection): FileLineRange | null {
  return selection.picked ?? selection.ranges[selection.activeIndex] ?? null;
}

/** Gutter click: select a line, clear it when clicked again, or extend from the current one. */
export function pickLine(
  selection: TargetSelection,
  line: number,
  extend: boolean,
): TargetSelection {
  const current = currentRange(selection);
  if (extend && current) {
    const picked = {
      start: Math.min(current.start, line),
      end: Math.max(current.start, line),
    };
    return { ...selection, picked };
  }
  const next = { start: line, end: line };
  return { ...selection, picked: isSameRange(selection.picked, next) ? null : next };
}

export function hasLineTarget(target: OpenFileRequest): boolean {
  return Boolean(target.startLine || target.ranges?.length);
}

/** The part of a range that exists in the file, or `null` when it starts after the last line. */
export function clampRange(range: FileLineRange, totalLines: number): FileLineRange | null {
  if (totalLines < 1 || range.start > totalLines) return null;
  const start = Math.max(1, range.start);
  return { start, end: Math.max(start, Math.min(totalLines, range.end)) };
}

export type RangeScroll =
  | { readonly align: "center" }
  | { readonly align: "start"; readonly yMargin: number };

export function computeRangeScroll(input: {
  readonly lineCount: number;
  readonly viewportHeight: number;
  readonly lineHeight: number;
  /** Measured height; the line count is used when it is missing. */
  readonly rangeHeight?: number;
}): RangeScroll {
  const lineHeight = input.lineHeight > 0 ? input.lineHeight : FALLBACK_LINE_HEIGHT;
  const viewportHeight =
    input.viewportHeight > 0 ? input.viewportHeight : FALLBACK_VIEWPORT_HEIGHT;
  const rangeHeight =
    input.rangeHeight && input.rangeHeight > 0
      ? input.rangeHeight
      : input.lineCount * lineHeight;
  if (input.lineCount <= 1 || rangeHeight <= viewportHeight * LONG_RANGE_RATIO) {
    return { align: "center" };
  }
  return {
    align: "start",
    yMargin: Math.max(
      Math.round(viewportHeight * LONG_RANGE_TOP_RATIO),
      Math.round(lineHeight * LONG_RANGE_CONTEXT_LINES),
    ),
  };
}

/** Line blocks further than `context` lines from every range. */
export function computeHiddenSections(
  ranges: readonly FileLineRange[],
  totalLines: number,
  context = 5,
): readonly FileLineRange[] {
  const visible = normalizeRanges(ranges).flatMap((r) => clampRange(r, totalLines) ?? []);
  if (visible.length === 0) return [];
  const hidden: FileLineRange[] = [];
  let next = 1;
  for (const range of visible) {
    const from = range.start - context;
    if (from > next) hidden.push({ start: next, end: from - 1 });
    next = Math.max(next, range.end + context + 1);
  }
  if (next <= totalLines) hidden.push({ start: next, end: totalLines });
  return hidden;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** Inline code span (1, 2) or link with its destination (3); whichever starts first wins. */
const CODE_OR_LINK_RE =
  /(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)|(?<!!)\[(?:[^[\]]|\[[^[\]]*\]){0,500}\]\(\s*(<[^>\n]*>|(?:[^\s()]|\([^\s()]*\))+)/g;

/** File a Markdown link points to, or `null` for web links, anchors and other schemes. */
export function parseLinkFileRef(href: string): OpenFileRequest | null {
  if (href.startsWith("file://")) return parseFileLocation(href);
  if (!href || /^(?:https?:\/\/|mailto:|javascript:|data:|#)/.test(href)) return null;
  return parseInlineCodeFileRef(href);
}

function pathKey(path: string, cwd?: string): string {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A literal "%" in a file name is not an escape.
  }
  return toWorkspaceRelativePath(decoded, cwd).replace(/^(?:\.\/)+/, "");
}

/** Line ranges per file that inline code and links in a message refer to. */
export function collectFileRanges(
  content: string,
  cwd?: string,
): ReadonlyMap<string, readonly FileLineRange[]> {
  const found = new Map<string, FileLineRange[]>();
  let paragraph: string[] = [];
  let fence: { readonly char: "`" | "~"; readonly len: number } | null = null;

  const flush = () => {
    for (const m of paragraph.join("\n").matchAll(CODE_OR_LINK_RE)) {
      const ref =
        m[2] !== undefined
          ? parseInlineCodeFileRef(m[2])
          : parseLinkFileRef((m[3] ?? "").replace(/^<|>$/g, ""));
      const range = ref && requestedRange(ref);
      if (!ref || !range) continue;
      const key = pathKey(ref.path, cwd);
      const list = found.get(key);
      if (list) list.push(range);
      else found.set(key, [range]);
    }
    paragraph = [];
  };

  for (const line of content.split("\n")) {
    if (fence) {
      if (isClosingFenceLine(line, fence.char, fence.len)) fence = null;
      continue;
    }
    const m = FENCE_RE.exec(line);
    const marker = m?.[1];
    if (marker && !(marker[0] === "`" && m?.[2]?.includes("`"))) {
      flush();
      fence = { char: marker[0] as "`" | "~", len: marker.length };
    } else if (line.trim() === "") {
      flush();
    } else {
      paragraph.push(line);
    }
  }
  flush();

  return new Map([...found].map(([key, ranges]) => [key, normalizeRanges(ranges)]));
}

/** Adds every range the message has for the same file, with the clicked one active. */
export function withMessageRanges(
  ref: OpenFileRequest,
  rangesByPath: ReadonlyMap<string, readonly FileLineRange[]>,
  cwd?: string,
): OpenFileRequest {
  const own = requestedRange(ref);
  const listed = rangesByPath.get(pathKey(ref.path, cwd)) ?? [];
  const ranges = normalizeRanges(own ? [...listed, own] : listed);
  if (ranges.length === 0) return ref;
  if (!own) return { ...ref, ranges };
  const [active] = normalizeRanges([own]);
  const activeRangeIndex = ranges.findIndex((r) => isSameRange(r, active ?? null));
  return { ...ref, ranges, activeRangeIndex };
}
