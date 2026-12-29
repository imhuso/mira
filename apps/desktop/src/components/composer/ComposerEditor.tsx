import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  placeholder as cmPlaceholder,
  type DecorationSet,
} from "@codemirror/view";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import { cn } from "../../lib/cn.ts";
import type { ComposerInlineToken } from "./composer-tokens.ts";

export interface ComposerEditorHandle {
  focus: () => void;
  setSelectionRange: (start: number, end: number) => void;
  getSelection: () => { readonly start: number; readonly end: number };
  /** Edits the text like typing does and puts the caret after `insert`, before the next key. */
  replaceRange: (from: number, to: number, insert: string) => void;
}

export interface ComposerEditorProps {
  readonly value: string;
  readonly placeholder: string;
  readonly ghostText?: string;
  readonly ghostHintLabel?: string;
  /** Gray text shown at the caret, not part of the value. */
  readonly completion?: { readonly at: number; readonly text: string };
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly tokens: readonly ComposerInlineToken[];
  readonly skillClickHint?: string;
  readonly fileClickHint?: string;
  readonly gitClickHint?: string;
  readonly className?: string;
  readonly onChange: (nextText: string, nextCursor: number) => void;
  readonly onSelectionChange: (cursor: number) => void;
  readonly onCompositionChange: (composing: boolean) => void;
  readonly onKeyDown: (e: KeyboardEvent) => boolean;
  readonly onPaste: (
    e: ClipboardEvent,
    selection: { readonly start: number; readonly end: number },
  ) => boolean;
  readonly onTokenClick: (token: ComposerInlineToken) => void;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createIconSvg(kind: ComposerInlineToken["kind"]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("cm-composer-token-icon");

  const addPath = (d: string) => {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  };

  if (kind === "command") {
    // Lucide Terminal (>_) for built-in slash commands
    addPath("m4 17 6-6-6-6");
    addPath("M12 19h8");
  } else if (kind === "skill") {
    // Lucide BookOpen
    addPath("M12 7v14");
    addPath(
      "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
    );
  } else if (kind === "git") {
    // Lucide GitBranch
    addPath("M6 3v12");
    const c1 = document.createElementNS(SVG_NS, "circle");
    c1.setAttribute("cx", "18");
    c1.setAttribute("cy", "6");
    c1.setAttribute("r", "3");
    svg.appendChild(c1);
    const c2 = document.createElementNS(SVG_NS, "circle");
    c2.setAttribute("cx", "6");
    c2.setAttribute("cy", "18");
    c2.setAttribute("r", "3");
    svg.appendChild(c2);
    addPath("M18 9a9 9 0 0 1-9 9");
  } else if (kind === "folder") {
    // Lucide Folder
    addPath(
      "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
    );
  } else if (kind === "file") {
    // Lucide FileCode2
    addPath("M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4");
    addPath("M14 2v4a2 2 0 0 0 2 2h4");
    addPath("m5 12-3 3 3 3");
    addPath("m9 18 3-3-3-3");
  } else {
    // Lucide Blocks (tool / MCP)
    const r = document.createElementNS(SVG_NS, "rect");
    r.setAttribute("width", "7");
    r.setAttribute("height", "7");
    r.setAttribute("x", "14");
    r.setAttribute("y", "3");
    r.setAttribute("rx", "1");
    svg.appendChild(r);
    addPath(
      "M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3",
    );
  }

  return svg;
}

class ComposerTokenWidget extends WidgetType {
  constructor(
    private readonly token: ComposerInlineToken,
    private readonly hint: string | undefined,
    private readonly onClickRef: {
      current: (token: ComposerInlineToken) => void;
    },
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    if (!(other instanceof ComposerTokenWidget)) return false;
    return (
      other.token.kind === this.token.kind &&
      other.token.raw === this.token.raw &&
      other.token.label === this.token.label &&
      other.token.clickable === this.token.clickable &&
      other.hint === this.hint
    );
  }

  override toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = cn(
      "cm-composer-token",
      `cm-composer-token-${this.token.kind}`,
      this.token.clickable && "cm-composer-token-clickable",
    );
    el.dataset.tokenKind = this.token.kind;
    el.dataset.tokenRaw = this.token.raw;
    if (this.token.clickable) {
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "-1");
      el.setAttribute("aria-label", this.hint ?? this.token.label);
    }

    el.appendChild(createIconSvg(this.token.kind));

    const label = document.createElement("span");
    label.className = "cm-composer-token-label";
    label.textContent = this.token.label;
    el.appendChild(label);

    if (this.token.clickable) {
      el.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
      });
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onClickRef.current(this.token);
      });
    }

    return el;
  }

  override ignoreEvent(event: Event): boolean {
    if (!this.token.clickable) return false;
    return event.type === "mousedown" || event.type === "click";
  }
}

interface TokenPayload {
  readonly tokens: readonly ComposerInlineToken[];
  readonly hints: {
    readonly skill?: string;
    readonly file?: string;
    readonly git?: string;
  };
}

const setTokensEffect = StateEffect.define<TokenPayload>();

function buildTokenDecorations(
  docLength: number,
  payload: TokenPayload,
  onClickRef: { current: (token: ComposerInlineToken) => void },
): DecorationSet {
  if (payload.tokens.length === 0 || docLength === 0) {
    return Decoration.none;
  }
  const builder = new RangeSetBuilder<Decoration>();
  let lastEnd = 0;
  for (const token of payload.tokens) {
    if (
      token.from < lastEnd ||
      token.from < 0 ||
      token.to > docLength ||
      token.from >= token.to
    ) {
      continue;
    }
    const hint =
      token.kind === "skill"
        ? payload.hints.skill
        : token.kind === "file"
          ? payload.hints.file
          : token.kind === "git"
            ? payload.hints.git
            : undefined;
    builder.add(
      token.from,
      token.to,
      Decoration.replace({
        widget: new ComposerTokenWidget(token, hint, onClickRef),
      }),
    );
    lastEnd = token.to;
  }
  return builder.finish();
}

class CompletionWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return other instanceof CompletionWidget && other.text === this.text;
  }

  override toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-composer-completion";
    el.setAttribute("aria-hidden", "true");
    el.textContent = this.text;
    return el;
  }
}

const setCompletionEffect = StateEffect.define<{ at: number; text: string } | null>();

/** Any edit or caret move removes the text until the next `completion` arrives. */
const completionField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setCompletionEffect)) continue;
      const next = effect.value;
      const { main } = tr.state.selection;
      if (!next || !main.empty || main.head !== next.at) return Decoration.none;
      return Decoration.set(
        Decoration.widget({ widget: new CompletionWidget(next.text), side: 1 }).range(next.at),
      );
    }
    return tr.docChanged || tr.selection ? Decoration.none : decos;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function buildPlaceholderContent(
  placeholder: string,
  ghostText?: string,
  ghostHintLabel?: string,
): string | HTMLElement {
  const ghost = ghostText?.trim();
  if (!ghost) return placeholder;

  const wrapper = document.createElement("span");
  wrapper.className = "cm-ghost-suggestion";

  const textEl = document.createElement("span");
  textEl.className = "cm-ghost-suggestion-text";
  textEl.textContent = ghost;
  wrapper.appendChild(textEl);

  const kbd = document.createElement("kbd");
  kbd.className = "cm-ghost-suggestion-kbd";
  kbd.textContent = ghostHintLabel || "Tab";
  wrapper.appendChild(kbd);

  return wrapper;
}

export const ComposerEditor = forwardRef<
  ComposerEditorHandle,
  ComposerEditorProps
>(function ComposerEditor(
  {
    value,
    placeholder,
    ghostText,
    ghostHintLabel,
    completion,
    ariaLabel,
    disabled = false,
    tokens,
    skillClickHint,
    fileClickHint,
    gitClickHint,
    className,
    onChange,
    onSelectionChange,
    onCompositionChange,
    onKeyDown,
    onPaste,
    onTokenClick,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const isSyncingPropRef = useRef(false);

  const onChangeRef = useRef(onChange);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const onCompositionChangeRef = useRef(onCompositionChange);
  const onKeyDownRef = useRef(onKeyDown);
  const onPasteRef = useRef(onPaste);
  const onTokenClickRef = useRef(onTokenClick);

  onChangeRef.current = onChange;
  onSelectionChangeRef.current = onSelectionChange;
  onCompositionChangeRef.current = onCompositionChange;
  onKeyDownRef.current = onKeyDown;
  onPasteRef.current = onPaste;
  onTokenClickRef.current = onTokenClick;

  const placeholderCompartmentRef = useRef(new Compartment());
  const editableCompartmentRef = useRef(new Compartment());
  const ariaCompartmentRef = useRef(new Compartment());

  const valueLengthRef = useRef(value.length);
  valueLengthRef.current = value.length;

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        viewRef.current?.focus();
      },
      setSelectionRange(start: number, end: number) {
        const view = viewRef.current;
        if (!view) return;
        const len = view.state.doc.length;
        const clampedStart = Math.max(0, Math.min(len, start));
        const clampedEnd = Math.max(clampedStart, Math.min(len, end));
        view.dispatch({
          selection: EditorSelection.range(clampedStart, clampedEnd),
          scrollIntoView: true,
        });
      },
      getSelection() {
        const view = viewRef.current;
        if (!view) {
          const len = valueLengthRef.current;
          return { start: len, end: len };
        }
        const sel = view.state.selection.main;
        return { start: sel.from, end: sel.to };
      },
      replaceRange(from: number, to: number, insert: string) {
        viewRef.current?.dispatch({
          changes: { from, to, insert },
          selection: EditorSelection.cursor(from + insert.length),
          scrollIntoView: true,
        });
      },
    }),
    [],
  );

  // Mount CodeMirror EditorView once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const tokenField = StateField.define<DecorationSet>({
      create() {
        return Decoration.none;
      },
      update(decos, tr) {
        for (const ef of tr.effects) {
          if (ef.is(setTokensEffect)) {
            return buildTokenDecorations(
              tr.state.doc.length,
              ef.value,
              onTokenClickRef,
            );
          }
        }
        if (tr.docChanged) {
          return decos.map(tr.changes);
        }
        return decos;
      },
      provide: (f) => [
        EditorView.decorations.from(f),
        EditorView.atomicRanges.of((view) => view.state.field(f)),
      ],
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        EditorView.lineWrapping,
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        tokenField,
        completionField,
        placeholderCompartmentRef.current.of(
          cmPlaceholder(
            buildPlaceholderContent(placeholder, ghostText, ghostHintLabel),
          ),
        ),
        editableCompartmentRef.current.of([
          EditorView.editable.of(!disabled),
          EditorState.readOnly.of(disabled),
        ]),
        ariaCompartmentRef.current.of(
          EditorView.contentAttributes.of({
            "aria-label": ariaLabel,
            role: "textbox",
            "aria-multiline": "true",
            spellcheck: "true",
          }),
        ),
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event) {
              return onKeyDownRef.current(event);
            },
            paste(event, view) {
              const sel = view.state.selection.main;
              return onPasteRef.current(event, {
                start: sel.from,
                end: sel.to,
              });
            },
            compositionstart() {
              onCompositionChangeRef.current(true);
              return false;
            },
            compositionend(_event, view) {
              onCompositionChangeRef.current(false);
              onSelectionChangeRef.current(view.state.selection.main.head);
              return false;
            },
          }),
        ),
        EditorView.updateListener.of((update) => {
          if (isSyncingPropRef.current) return;
          if (update.docChanged) {
            onChangeRef.current(
              update.state.doc.toString(),
              update.state.selection.main.head,
            );
          } else if (update.selectionSet) {
            onSelectionChangeRef.current(update.state.selection.main.head);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync controlled `value` into CodeMirror when changed externally.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    isSyncingPropRef.current = true;
    try {
      const nextHead = Math.min(view.state.selection.main.head, value.length);
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        selection: EditorSelection.cursor(nextHead),
      });
    } finally {
      isSyncingPropRef.current = false;
    }
  }, [value]);

  const prevTokensSigRef = useRef<string | null>(null);

  // Sync inline token decorations & atomic ranges only when tokens or hints actually change.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const sig =
      tokens.length === 0
        ? `0|${skillClickHint}|${fileClickHint}|${gitClickHint}`
        : `${tokens.map((tk) => `${tk.kind}:${tk.from}:${tk.to}:${tk.label}`).join(",")}|${skillClickHint}|${fileClickHint}|${gitClickHint}`;
    if (prevTokensSigRef.current === sig) {
      return;
    }
    prevTokensSigRef.current = sig;
    view.dispatch({
      effects: setTokensEffect.of({
        tokens,
        hints: {
          skill: skillClickHint,
          file: fileClickHint,
          git: gitClickHint,
        },
      }),
    });
  }, [tokens, skillClickHint, fileClickHint, gitClickHint]);

  const completionAt = completion?.at;
  const completionText = completion?.text;
  // `value` is a dependency because every edit clears the shown text.
  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: setCompletionEffect.of(
        completionAt !== undefined && completionText
          ? { at: completionAt, text: completionText }
          : null,
      ),
    });
  }, [value, completionAt, completionText]);

  // Sync dynamic placeholder / ghost text / disabled / aria-label without recreating view.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: placeholderCompartmentRef.current.reconfigure(
        cmPlaceholder(
          buildPlaceholderContent(placeholder, ghostText, ghostHintLabel),
        ),
      ),
    });
  }, [placeholder, ghostText, ghostHintLabel]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: editableCompartmentRef.current.reconfigure([
        EditorView.editable.of(!disabled),
        EditorState.readOnly.of(disabled),
      ]),
    });
  }, [disabled]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: ariaCompartmentRef.current.reconfigure(
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel,
          role: "textbox",
          "aria-multiline": "true",
          spellcheck: "true",
        }),
      ),
    });
  }, [ariaLabel]);

  return (
    <div
      ref={hostRef}
      className={cn(
        "cm-composer-host w-full cursor-text",
        disabled && "pointer-events-none opacity-50",
        className,
      )}
      onMouseDown={(e) => {
        // Clicking empty padding around .cm-content should focus the editor naturally.
        if (e.target === hostRef.current) {
          e.preventDefault();
          viewRef.current?.focus();
        }
      }}
    />
  );
});
