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
/** A diff this large next to a full view that shows everything is not worth reading as a diff. */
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

/**
 * Visible elements first; repeats of one name are folded into an entry that tells them apart by
 * row. `plain` keeps one line per element without row context, for RPC and CLI results.
 */
function listElements(
  elements: readonly SnapshotElementRef[],
  plain: boolean,
): { readonly text: string; readonly listed: ReadonlySet<string> } {
  const ordered = [...elements].sort((a, b) => Number(!!a.offscreen) - Number(!!b.offscreen));
  const counts = countNames(ordered);
  const lines: string[] = [];
  const groups = new Set<string>();
  const listed = new Set<string>();
  for (const el of ordered) {
    if (listed.size >= MAX_LISTED) break;
    const key = groupKey(el);
    const count = counts.get(key)!;
    if (plain || count < GROUP_FROM) {
      lines.push(`  ${formatElementLine(el, !plain && count > 1)}`);
      listed.add(el.ref);
      continue;
    }
    if (groups.has(key)) continue;
    groups.add(key);
    const shown = ordered
      .filter((other) => groupKey(other) === key)
      .slice(0, Math.min(MAX_LISTED_PER_GROUP, MAX_LISTED - listed.size));
    for (const m of shown) listed.add(m.ref);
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
  const omitted = elements.length - listed.size;
  if (omitted > 0) {
    const how = plain
      ? "target them with a CSS selector."
      : 'their refs still work. List them with action="snapshot" and text="<name or row text>".';
    lines.push(`  ${omitted} element(s) not listed; ${how}`);
  }
  const text = lines.join("\n");
  if (plain && omitted > 0) {
    // For a few elements over the limit, the note would be longer than the lines it replaces.
    const all = ordered.map((el) => `  ${formatElementLine(el)}`).join("\n");
    if (all.length <= text.length) return { text: all, listed: new Set(ordered.map((el) => el.ref)) };
  }
  return { text, listed };
}

const header = (snap: PageSnapshotOutput) =>
  `[browser: ${scrubSensitiveUrl(snap.url)}] ${snap.title ? `${snap.title} — ` : ""}${snap.elements.length} interactive element(s)`;

const scanNote = (snap: PageSnapshotOutput) =>
  snap.moreElements
    ? "The page has more elements than were scanned; target the others with a CSS selector."
    : "";

const pendingNote = (snap: PageSnapshotOutput) =>
  snap.requestsPending
    ? 'Requests from this action have not returned; the page may still change. Check again with action="wait" or "snapshot".'
    : "";

export function renderFullView(snap: PageSnapshotOutput, maxChars: number, plain = false) {
  const text =
    snap.text.length > maxChars
      ? `${snap.text.slice(0, maxChars)}\n... (truncated ${snap.text.length - maxChars} chars)`
      : snap.text || "(empty page text)";
  const parts = [header(snap), text];
  const list = listElements(snap.elements, plain);
  if (snap.elements.length > 0) parts.push(`Interactive elements:\n${list.text}`);
  parts.push(...[scanNote(snap), pendingNote(snap)].filter(Boolean));
  return {
    text: parts.join("\n\n"),
    listed: list.listed,
    /** Whether all of the page's text and elements are in `text`. */
    complete: snap.text.length <= maxChars && list.listed.size === snap.elements.length,
  };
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
  return [
    `${header(snap)}\n${found.length} element(s) match "${filter}".`,
    ...lines,
    scanNote(snap),
    pendingNote(snap),
  ]
    .filter(Boolean)
    .join("\n");
}

function toPageView(snap: PageSnapshotOutput): PageView {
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

interface LineOp {
  readonly kind: " " | "+" | "-";
  readonly line: string;
  /** Line number in the new text, for a removed line that of its successor. */
  readonly at: number;
}

/** How `before` turns into `after`, line by line, unchanged lines included. */
function diffLines(before: readonly string[], after: readonly string[]): LineOp[] {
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
  const out: LineOp[] = [];
  let i = 0;
  let j = 0;
  const same = () => {
    out.push({ kind: " ", line: b[j]!, at: start + j + 1 });
    j += 1;
  };
  const added = () => {
    out.push({ kind: "+", line: b[j]!, at: start + j + 1 });
    j += 1;
  };
  const removed = () => out.push({ kind: "-", line: a[i++]!, at: start + j + 1 });
  for (let k = 0; k < start; k += 1) out.push({ kind: " ", line: after[k]!, at: k + 1 });

  if (a.length * b.length > MAX_DIFF_CELLS) {
    // Too large to align: compare as bags of lines, so moved lines do not count.
    const unmatched = new Map<string, number>();
    for (const line of b) unmatched.set(line, (unmatched.get(line) ?? 0) + 1);
    const kept = new Map<string, number>();
    while (i < a.length) {
      const line = a[i]!;
      const left = unmatched.get(line) ?? 0;
      if (left === 0) {
        removed();
        continue;
      }
      unmatched.set(line, left - 1);
      kept.set(line, (kept.get(line) ?? 0) + 1);
      i += 1;
    }
    while (j < b.length) {
      const left = kept.get(b[j]!) ?? 0;
      if (left === 0) added();
      else {
        kept.set(b[j]!, left - 1);
        same();
      }
    }
  } else {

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
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        i += 1;
        same();
      } else if (j >= b.length || (i < a.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
        removed();
      } else {
        added();
      }
    }
  }
  for (let k = endAfter; k < after.length; k += 1) out.push({ kind: " ", line: after[k]!, at: k + 1 });
  return out;
}

interface ElementChange {
  readonly kind: "+" | "~" | "-";
  readonly ref: string;
  readonly line: string;
}

function diffElements(before: PageView["elements"], after: PageView["elements"]): ElementChange[] {
  const out: ElementChange[] = [];
  for (const [ref, line] of after) {
    const old = before.get(ref);
    if (old === undefined) out.push({ kind: "+", ref, line });
    else if (old !== line) out.push({ kind: "~", ref, line });
  }
  for (const [ref, line] of before) {
    if (!after.has(ref)) out.push({ kind: "-", ref, line });
  }
  return out;
}

/**
 * The changes that fit in `budget`, additions before removals, as printed lines.
 * One change is always taken, so that repeated results get through all of them.
 */
function takeChanges<T extends { readonly kind: string; readonly line: string }>(
  changes: readonly T[],
  budget: number,
): Map<T, string> {
  const taken = new Map<T, string>();
  let left = budget;
  const byPriority = [...changes].sort((a, b) => Number(a.kind === "-") - Number(b.kind === "-"));
  for (const change of byPriority) {
    let printed = `${change.kind} ${change.line}`;
    if (printed.length >= left) {
      if (taken.size > 0) break;
      if (printed.length > budget) {
        printed = `${printed.slice(0, budget)}... (line cut, ${printed.length - budget} more chars; pass a larger maxChars)`;
      }
    }
    taken.set(change, printed);
    left -= printed.length + 1;
  }
  return taken;
}

/**
 * Prints the changes of `ops` and `elements` within `maxChars`, and returns `next`
 * as the reader then knows it: what was left out stays as `last` had it, so that a
 * later result reports it.
 */
function renderChanges(
  last: PageView,
  next: PageView,
  ops: readonly LineOp[],
  elements: readonly ElementChange[],
  maxChars: number,
): { readonly sections: string[]; readonly view: PageView } {
  const changedLines = ops.filter((op) => op.kind !== " ");
  const shownElements = takeChanges(elements, changedLines.length > 0 ? maxChars / 2 : maxChars);
  let used = 0;
  for (const printed of shownElements.values()) used += printed.length + 1;
  const shownLines = takeChanges(changedLines, maxChars - used);

  const sections: string[] = [];
  if (shownLines.size > 0) {
    sections.push(`Text:\n${changedLines.flatMap((op) => shownLines.get(op) ?? []).join("\n")}`);
  }
  if (shownElements.size > 0) {
    sections.push(`Elements:\n${elements.flatMap((c) => shownElements.get(c) ?? []).join("\n")}`);
  }

  const hiddenLines = changedLines.filter((op) => !shownLines.has(op));
  const hiddenElements = elements.filter((c) => !shownElements.has(c));
  if (hiddenLines.length === 0 && hiddenElements.length === 0) return { sections, view: next };
  const omitted = [
    hiddenLines.length > 0
      ? `${hiddenLines.length} more changed line(s) not shown (page text lines ${hiddenLines[0]!.at}-${hiddenLines.at(-1)!.at}).`
      : "",
    hiddenElements.length > 0 ? `${hiddenElements.length} more element change(s) not shown.` : "",
    'Call action="snapshot" to get the next part.',
  ];
  sections.push(omitted.filter(Boolean).join(" "));

  const lines = ops.flatMap((op) => {
    if (op.kind === " " || (op.kind === "+" && shownLines.has(op))) return [op.line];
    return op.kind === "-" && !shownLines.has(op) ? [op.line] : [];
  });
  const known = new Map(next.elements);
  for (const change of hiddenElements) {
    if (change.kind === "+") known.delete(change.ref);
    else known.set(change.ref, last.elements.get(change.ref)!);
  }
  return { sections, view: { ...next, lines, elements: known } };
}

/**
 * What to show of a page and what the reader then knows of it. With nothing to
 * compare with, or after a navigation, that is the full view. Otherwise it is the
 * changes since `last`, or with `full` the full view followed by the changes it cuts off.
 */
export function renderPageUpdate(
  snap: PageSnapshotOutput,
  last: PageView | undefined,
  maxChars: number,
  full = false,
): { readonly text: string; readonly view: PageView } {
  const next = toPageView(snap);
  const whole = renderFullView(snap, maxChars);
  if (!last || last.documentKey !== next.documentKey) return { text: whole.text, view: next };
  const ops = diffLines(last.lines, next.lines);
  const elements = diffElements(last.elements, next.elements);

  if (full) {
    // Lines of the new text that are printed in full above.
    const printed =
      snap.text.length > maxChars ? snap.text.slice(0, maxChars).split("\n").length - 1 : next.lines.length;
    const cutOps = ops
      .filter((op) => op.kind !== "-" || op.at > printed)
      .map((op) => (op.at > printed ? op : { ...op, kind: " " as const }));
    const rest = renderChanges(
      last,
      next,
      cutOps,
      elements.filter((c) => !whole.listed.has(c.ref)),
      maxChars,
    );
    const text =
      rest.sections.length > 0
        ? `${whole.text}\n\nChanges since your last view that are not shown above:\n${rest.sections.join("\n\n")}`
        : whole.text;
    return { text, view: rest.view };
  }

  const changed = elements.length > 0 || ops.some((op) => op.kind !== " ");
  if (!changed && last.title === next.title && last.url === next.url) {
    return {
      text: [
        `[browser: ${scrubSensitiveUrl(snap.url)}] No change in page text or elements since your last view. Use action="snapshot" for the full page.`,
        pendingNote(snap),
      ]
        .filter(Boolean)
        .join("\n"),
      view: next,
    };
  }
  const changes = renderChanges(last, next, ops, elements, maxChars);
  const text = [
    `${header(snap)}\nChanges since your last view (+ added, - removed, ~ changed; action="snapshot" for the full page):`,
    ...changes.sections,
    scanNote(snap),
    pendingNote(snap),
  ]
    .filter(Boolean)
    .join("\n\n");
  if (whole.complete && text.length >= whole.text.length * FULL_VIEW_RATIO) {
    return { text: whole.text, view: next };
  }
  return { text, view: changes.view };
}
