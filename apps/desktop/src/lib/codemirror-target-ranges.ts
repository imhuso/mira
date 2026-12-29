import {
  EditorSelection,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  gutterLineClass,
  type DecorationSet,
} from "@codemirror/view";
import type { FileLineRange } from "./diff-parser.ts";
import { clampRange, computeRangeScroll, normalizeRanges } from "./file-ranges.ts";

type Doc = EditorState["doc"];

export interface TargetHighlight {
  readonly ranges: readonly FileLineRange[];
  readonly active: FileLineRange | null;
  /** Alternate "a" and "b" to replay the landing pulse; `null` shows the resting state. */
  readonly pulse: "a" | "b" | null;
}

export const setTargetHighlight = StateEffect.define<TargetHighlight>();

const NO_HIGHLIGHT: TargetHighlight = { ranges: [], active: null, pulse: null };

class TargetGutterMarker extends GutterMarker {
  override elementClass = "cm-mira-target-gutter";
}
const targetGutterMarker = new TargetGutterMarker();

function buildHighlight(doc: Doc, highlight: TargetHighlight) {
  const lines = new RangeSetBuilder<Decoration>();
  const gutter = new RangeSetBuilder<GutterMarker>();
  const active = highlight.active && clampRange(highlight.active, doc.lines);
  const activeClass = `cm-mira-target-line cm-mira-target-line-active${
    highlight.pulse ? ` cm-mira-target-pulse-${highlight.pulse}` : ""
  }`;
  const restingLine = Decoration.line({ class: "cm-mira-target-line" });
  const activeLine = Decoration.line({ class: activeClass });

  const all = active ? [...highlight.ranges, active] : highlight.ranges;
  let next = 1;
  for (const range of normalizeRanges(all)) {
    const visible = clampRange(range, doc.lines);
    if (!visible) continue;
    for (let n = Math.max(next, visible.start); n <= visible.end; n++) {
      const { from } = doc.line(n);
      const isActive = active !== null && n >= active.start && n <= active.end;
      lines.add(from, from, isActive ? activeLine : restingLine);
      gutter.add(from, from, targetGutterMarker);
    }
    next = Math.max(next, visible.end + 1);
  }
  return { highlight, lines: lines.finish(), gutter: gutter.finish() };
}

const highlightField = StateField.define<ReturnType<typeof buildHighlight>>({
  create: () => ({ highlight: NO_HIGHLIGHT, lines: Decoration.none, gutter: RangeSet.empty }),
  update(value, tr) {
    let highlight = value.highlight;
    for (const effect of tr.effects) {
      if (effect.is(setTargetHighlight)) highlight = effect.value;
    }
    if (highlight === value.highlight && !tr.docChanged) return value;
    return buildHighlight(tr.state.doc, highlight);
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.lines),
    gutterLineClass.from(field, (value) => value.gutter),
  ],
});

interface HiddenSections {
  readonly sections: readonly FileLineRange[];
  readonly label: (lineCount: number) => string;
}

export const setHiddenSections = StateEffect.define<HiddenSections>();
/** Expands every collapsed section that overlaps the range. */
export const revealLines = StateEffect.define<FileLineRange>();

class HiddenSectionWidget extends WidgetType {
  constructor(
    readonly section: FileLineRange,
    readonly text: string,
  ) {
    super();
  }

  override eq(other: HiddenSectionWidget): boolean {
    return (
      other.section.start === this.section.start &&
      other.section.end === this.section.end &&
      other.text === this.text
    );
  }

  override get estimatedHeight(): number {
    return 24;
  }

  override toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-mira-section-fold";
    button.textContent = this.text;
    button.addEventListener("click", () => {
      view.dispatch({ effects: revealLines.of(this.section) });
    });
    return button;
  }
}

function buildSections(doc: Doc, hidden: HiddenSections): {
  readonly hidden: HiddenSections;
  readonly decorations: DecorationSet;
} {
  const builder = new RangeSetBuilder<Decoration>();
  for (const section of hidden.sections) {
    const widget = new HiddenSectionWidget(
      section,
      hidden.label(section.end - section.start + 1),
    );
    builder.add(
      doc.line(section.start).from,
      doc.line(section.end).to,
      Decoration.replace({ widget, block: true }),
    );
  }
  return { hidden, decorations: builder.finish() };
}

const NO_SECTIONS: HiddenSections = { sections: [], label: String };

const hiddenSectionsField = StateField.define<ReturnType<typeof buildSections>>({
  create: () => ({ hidden: NO_SECTIONS, decorations: Decoration.none }),
  update(value, tr) {
    // Line numbers are stale after an edit; the viewer sends new sections for the new text.
    let hidden = tr.docChanged ? NO_SECTIONS : value.hidden;
    const reveal = (range: FileLineRange) => {
      const sections = hidden.sections.filter((s) => s.end < range.start || s.start > range.end);
      if (sections.length !== hidden.sections.length) hidden = { ...hidden, sections };
    };
    for (const effect of tr.effects) {
      if (effect.is(setHiddenSections)) hidden = effect.value;
      else if (effect.is(revealLines)) reveal(effect.value);
    }
    if (tr.isUserEvent("select.search")) {
      const line = tr.state.doc.lineAt(tr.state.selection.main.head).number;
      reveal({ start: line, end: line });
    }
    return hidden === value.hidden ? value : buildSections(tr.state.doc, hidden);
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

export const targetRangesExtension: Extension = [highlightField, hiddenSectionsField];

/** Scrolls so a short range is centered, and a long one shows the requested edge with context. */
export function scrollToRange(
  view: EditorView,
  range: FileLineRange,
  edge: "start" | "end" = "start",
): void {
  const { doc } = view.state;
  const visible = clampRange(range, doc.lines);
  if (!visible) return;
  // Reading a height flushes pending layout, so the block positions below are current.
  view.elementAtHeight(0);
  const first = doc.line(visible.start);
  const last = doc.line(visible.end);
  const scroll = computeRangeScroll({
    lineCount: visible.end - visible.start + 1,
    viewportHeight: view.scrollDOM.clientHeight,
    lineHeight: view.defaultLineHeight,
    rangeHeight: view.lineBlockAt(last.from).bottom - view.lineBlockAt(first.from).top,
  });
  view.dispatch({
    effects:
      scroll.align === "center"
        ? // Line starts only: including a line end would also scroll sideways.
          EditorView.scrollIntoView(EditorSelection.range(first.from, last.from), { y: "center" })
        : EditorView.scrollIntoView(edge === "end" ? last.from : first.from, {
            y: edge,
            yMargin: scroll.yMargin,
          }),
  });
}
