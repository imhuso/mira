/**
 * What the agent's browser tool shows of a page: a bounded full view, the changes
 * since the view a session last received, or the elements matching a filter.
 */
import {
  scrubSensitiveUrl,
  type PageSnapshotOutput,
  type SnapshotElementRef,
} from "./action-engine.ts";

/** Element lines in a full view before the rest is summarised. */
const MAX_LISTED = 60;
/** Same-named elements from this count on share one entry. */
const GROUP_FROM = 4;
const MAX_LISTED_PER_GROUP = 12;
const MAX_FILTERED = 200;
/** A diff this large next to the full view is not worth reading as a diff. */
const FULL_VIEW_RATIO = 0.6;
/** Largest changed region compared line by line. */
const MAX_DIFF_CELLS = 4_000_000;

/** One session's last view of one tab. */
export interface PageView {
  readonly url: string;
  /** The loaded document, or the URL where the browser names none. */
  readonly documentKey: string;
  readonly title: string;
  readonly lines: readonly string[];
  readonly elements: ReadonlyMap<string, string>;
}

export function formatElementLine(el: SnapshotElementRef, withContext = false): string {
  const labelPart = el.name ? ` "${el.name}"` : "";
  const contextPart = withContext && el.context ? ` [in: ${el.context}]` : "";
  const valPart = el.value !== undefined ? ` value=${JSON.stringify(el.value)}` : "";
  const hrefPart = el.href ? ` -> ${scrubSensitiveUrl(el.href)}` : "";
  const flags = [
    el.disabled ? "disabled" : "",
    el.isPassword ? "password" : "",
    el.isCaptcha ? "captcha" : "",
  ]
    .filter(Boolean)
    .join(",");
  const flagPart = flags ? ` (${flags})` : "";
  return `@${el.ref} [${el.role}]${labelPart}${contextPart}${valPart}${hrefPart}${flagPart}`;
}

const groupKey = (el: SnapshotElementRef) => `${el.role}\u0000${el.name}`;

function countNames(elements: readonly SnapshotElementRef[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const el of elements) counts.set(groupKey(el), (counts.get(groupKey(el)) ?? 0) + 1);
  return counts;
}

/** Visible elements first; repeats of one name are folded into an entry that tells them apart by row. */
function listElements(elements: readonly SnapshotElementRef[]): string {
  const ordered = [...elements].sort((a, b) => Number(!!a.offscreen) - Number(!!b.offscreen));
  const counts = countNames(ordered);
  const lines: string[] = [];
  const groups = new Set<string>();
  let listed = 0;
  for (const el of ordered) {
    if (listed >= MAX_LISTED) break;
    const key = groupKey(el);
    const count = counts.get(key)!;
    if (count < GROUP_FROM) {
      lines.push(`  ${formatElementLine(el, count > 1)}`);
      listed += 1;
      continue;
    }
    if (groups.has(key)) continue;
    groups.add(key);
    const shown = ordered
      .filter((other) => groupKey(other) === key)
      .slice(0, Math.min(MAX_LISTED_PER_GROUP, MAX_LISTED - listed));
    listed += shown.length;
    const rows = shown.map((m) => {
      const value = m.value !== undefined ? ` value=${JSON.stringify(m.value)}` : "";
      const href = m.href ? ` -> ${scrubSensitiveUrl(m.href)}` : "";
      return `    @${m.ref}${m.context ? ` ${m.context}` : ""}${value}${href}${m.disabled ? " (disabled)" : ""}`;
    });
    const rest = count - shown.length;
    lines.push(
      `  [${el.role}]${el.name ? ` "${el.name}"` : ""} x${count}, by row:`,
      ...rows,
      ...(rest > 0 ? [`    … ${rest} more like this`] : []),
    );
  }
  const omitted = elements.length - listed;
  if (omitted > 0) {
    lines.push(
      `  ${omitted} element(s) not listed; their refs still work. List them with action="snapshot" and text="<name or row text>".`,
    );
  }
  return lines.join("\n");
}

const header = (snap: PageSnapshotOutput) =>
  `[browser: ${scrubSensitiveUrl(snap.url)}] ${snap.title ? `${snap.title} — ` : ""}${snap.elements.length} interactive element(s)`;

const scanNote = (snap: PageSnapshotOutput) =>
  snap.moreElements
    ? "The page has more elements than were scanned; target the others with a CSS selector."
    : "";

export function renderFullView(snap: PageSnapshotOutput, maxChars: number): string {
  const text =
    snap.text.length > maxChars
      ? `${snap.text.slice(0, maxChars)}\n... (truncated ${snap.text.length - maxChars} chars)`
      : snap.text || "(empty page text)";
  const parts = [header(snap), text];
  if (snap.elements.length > 0) parts.push(`Interactive elements:\n${listElements(snap.elements)}`);
  const note = scanNote(snap);
  if (note) parts.push(note);
  return parts.join("\n\n");
}

/** Every element whose name, row, value or link contains `filter`. */
export function renderMatchingElements(snap: PageSnapshotOutput, filter: string): string {
  const want = filter.toLowerCase();
  const found = snap.elements.filter((el) =>
    [el.name, el.context, el.value, el.href].some((v) => v?.toLowerCase().includes(want)),
  );
  const lines = found.slice(0, MAX_FILTERED).map((el) => `  ${formatElementLine(el, true)}`);
  if (found.length > MAX_FILTERED) {
    lines.push(`  ${found.length - MAX_FILTERED} more match; use a narrower text.`);
  }
  return [`${header(snap)}\n${found.length} element(s) match "${filter}".`, ...lines, scanNote(snap)]
    .filter(Boolean)
    .join("\n");
}

export function toPageView(snap: PageSnapshotOutput): PageView {
  const counts = countNames(snap.elements);
  return {
    url: snap.url,
    documentKey: snap.documentId ?? snap.url.split("#")[0]!,
    title: snap.title,
    lines: snap.text ? snap.text.split("\n") : [],
    elements: new Map(
      snap.elements.map((el) => [el.ref, formatElementLine(el, counts.get(groupKey(el))! > 1)]),
    ),
  };
}

/** `-`/`+` lines between two texts, or `undefined` when they differ too much to compare. */
function diffLines(before: readonly string[], after: readonly string[]): string[] | undefined {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  if (a.length * b.length > MAX_DIFF_CELLS) return undefined;

  // Longest common subsequence, filled from the end so it can be walked forwards.
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        a[i] === b[j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
      out.push(`- ${a[i++]}`);
    } else {
      out.push(`+ ${b[j++]}`);
    }
  }
  return out;
}

/**
 * The changes since `last`, or the full view when there is nothing to compare
 * with, the page was navigated, or the change is large.
 */
export function renderPageUpdate(
  snap: PageSnapshotOutput,
  last: PageView | undefined,
  maxChars: number,
): string {
  const next = toPageView(snap);
  if (!last || last.documentKey !== next.documentKey) return renderFullView(snap, maxChars);
  const text = diffLines(last.lines, next.lines);
  if (!text) return renderFullView(snap, maxChars);

  const elements: string[] = [];
  for (const [ref, line] of next.elements) {
    const before = last.elements.get(ref);
    if (before === undefined) elements.push(`+ ${line}`);
    else if (before !== line) elements.push(`~ ${line}`);
  }
  for (const [ref, line] of last.elements) {
    if (!next.elements.has(ref)) elements.push(`- ${line}`);
  }

  if (text.length === 0 && elements.length === 0 && last.title === next.title && last.url === next.url) {
    return `[browser: ${scrubSensitiveUrl(snap.url)}] No change in page text or elements since your last view. Use action="snapshot" for the full page.`;
  }
  const parts = [
    `${header(snap)}\nChanges since your last view (+ added, - removed, ~ changed; action="snapshot" for the full page):`,
  ];
  if (text.length > 0) parts.push(`Text:\n${text.join("\n")}`);
  if (elements.length > 0) parts.push(`Elements:\n${elements.join("\n")}`);
  const diff = parts.join("\n\n");
  const full = renderFullView(snap, maxChars);
  return diff.length < full.length * FULL_VIEW_RATIO ? diff : full;
}
