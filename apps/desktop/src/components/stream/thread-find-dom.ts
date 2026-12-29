import { foldCase, type FindMatch } from "./thread-find.ts";

const ALL = "thread-find";
const CURRENT = "thread-find-current";

const SUPPORTS_HIGHLIGHTS =
  typeof Highlight === "function" && typeof CSS !== "undefined" && "highlights" in CSS;

/** Ranges of the query in the visible text under `root`, across inline elements. */
function rangesIn(root: Element, needle: string): Range[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("[inert]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: { readonly node: Text; readonly start: number }[] = [];
  let text = "";
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    nodes.push({ node, start: text.length });
    text += node.data;
  }
  const haystack = foldCase(text);
  const ranges: Range[] = [];
  let first = 0;
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + needle.length)
  ) {
    const end = at + needle.length;
    while (nodes[first + 1] && nodes[first + 1]!.start <= at) first++;
    let last = first;
    while (nodes[last + 1] && nodes[last + 1]!.start < end) last++;
    const range = document.createRange();
    range.setStart(nodes[first]!.node, at - nodes[first]!.start);
    range.setEnd(nodes[last]!.node, end - nodes[last]!.start);
    ranges.push(range);
  }
  return ranges;
}

/** The on-screen range of one match, if its row is mounted and its block open. */
export function locateMatch(
  scroller: Element,
  rowIndex: number,
  match: FindMatch,
  query: string,
): Range | null {
  const row = scroller.querySelector(`[data-index="${rowIndex}"]`);
  if (!row) return null;
  const unit = row.querySelector(`[data-find-unit="${CSS.escape(match.unitId)}"]`);
  const ranges = rangesIn(unit ?? row, foldCase(query));
  return ranges[Math.min(match.ordinal, ranges.length - 1)] ?? null;
}

export function paintMatches(scroller: Element, query: string, current: Range | null): void {
  if (!SUPPORTS_HIGHLIGHTS) {
    // Without custom highlights the text selection still marks the current match.
    const selection = window.getSelection();
    if (current && selection) {
      selection.removeAllRanges();
      selection.addRange(current.cloneRange());
    }
    return;
  }
  const needle = foldCase(query);
  const ranges = [...scroller.querySelectorAll("[data-index]")].flatMap((row) =>
    rangesIn(row, needle),
  );
  CSS.highlights.set(ALL, new Highlight(...ranges));
  if (current) {
    const highlight = new Highlight(current);
    highlight.priority = 1;
    CSS.highlights.set(CURRENT, highlight);
  } else CSS.highlights.delete(CURRENT);
}

export function clearMatches(): void {
  if (!SUPPORTS_HIGHLIGHTS) return;
  CSS.highlights.delete(ALL);
  CSS.highlights.delete(CURRENT);
}

/** Centre the range in the thread and in any scrolling box around it. */
export function scrollRangeIntoView(range: Range, scroller: HTMLElement): void {
  for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
    const scrolls =
      el === scroller ||
      (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY));
    if (scrolls) {
      const rect = range.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      if (rect.top < box.top + 48 || rect.bottom > box.bottom - 24) {
        el.scrollTop += rect.top - box.top - el.clientHeight / 2;
      }
    }
    if (el === scroller) return;
  }
}
