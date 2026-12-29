/** Turns a selection in the message stream into the text to quote, one entry per message. */

const ROW = "[data-message-id]";
// Buttons are chrome, except the inline references that are part of the sentence.
const SKIPPED =
  "button:not([class*='mira-'], [data-slash-token], .underline), [aria-hidden='true'], [role='separator'], .select-none, .sr-only";
/** Separated from their neighbours by a blank line. */
const PARAGRAPH_TAG = /^(P|UL|OL|TABLE|BLOCKQUOTE|H[1-6])$/;
const LINE_TAG = /^(DIV|LI|TR)$/;

const elementOf = (node: Node): Element | null =>
  node instanceof Element ? node : node.parentElement;

function fenced(code: string): string {
  const body = code.replace(/^\n+|\n+$/g, "");
  const longest = Math.max(2, ...Array.from(body.matchAll(/`+/g), (run) => run[0].length));
  const marks = "`".repeat(longest + 1);
  return `${marks}\n${body}\n${marks}`;
}

function serialize(roots: Iterable<Node>, preformatted: boolean): string {
  let out = "";
  const breakLine = (count: number) => {
    if (!out) return;
    const have = out.length - out.replace(/\n+$/, "").length;
    out += "\n".repeat(Math.max(0, count - have));
  };
  const walk = (node: Node, pre: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      // Newlines the renderer puts between blocks are layout, not content.
      if (pre || value.trim() || !value.includes("\n")) out += value;
      return;
    }
    if (!(node instanceof Element)) {
      for (const child of node.childNodes) walk(child, pre);
      return;
    }
    if (node.matches(SKIPPED)) return;
    if (node.classList.contains("katex")) {
      const tex = node.querySelector("annotation")?.textContent;
      if (tex) {
        out += `$${tex}$`;
        return;
      }
    }
    if (node.tagName === "BR") {
      out += "\n";
      return;
    }
    if (node.tagName === "PRE") {
      breakLine(2);
      out += fenced(serialize(node.childNodes, true));
      breakLine(2);
      return;
    }
    // Code lines are block-level spans.
    const gap = PARAGRAPH_TAG.test(node.tagName)
      ? 2
      : LINE_TAG.test(node.tagName) || node.classList.contains("block")
        ? 1
        : 0;
    if (gap) breakLine(gap);
    if ((node.tagName === "TD" || node.tagName === "TH") && node.previousElementSibling) {
      out += "\t";
    }
    const inner = pre || node.matches("[class*='whitespace-pre']");
    for (const child of node.childNodes) walk(child, inner);
    if (gap) breakLine(gap);
  };
  for (const root of roots) walk(root, preformatted);
  return out.replace(/^\n+|\s+$/g, "");
}

export function selectedMessageTexts(root: HTMLElement, selection: Selection | null): string[] {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return [];
  const range = selection.getRangeAt(0);
  // An end outside every message means the list moved under the selection (rows unmount
  // while scrolling), so what it covers is no longer what was picked.
  const inRow = (node: Node) => root.contains(node) && Boolean(elementOf(node)?.closest(ROW));
  if (!inRow(range.startContainer)) return [];
  if (!inRow(range.endContainer) && !(range.endOffset === 0 && root.contains(range.endContainer))) {
    return [];
  }
  const texts: string[] = [];
  for (const row of root.querySelectorAll(ROW)) {
    if (!range.intersectsNode(row)) continue;
    const part = range.cloneRange();
    if (!row.contains(part.startContainer)) part.setStart(row, 0);
    if (!row.contains(part.endContainer)) part.setEnd(row, row.childNodes.length);
    const context = elementOf(part.commonAncestorContainer);
    if (context?.closest(SKIPPED)) continue;
    const inPre = Boolean(context?.closest("pre"));
    let text = serialize(
      [part.cloneContents()],
      inPre || Boolean(context?.closest("[class*='whitespace-pre']")),
    );
    if (inPre && text) text = fenced(text);
    if (text) texts.push(text);
  }
  return texts;
}
