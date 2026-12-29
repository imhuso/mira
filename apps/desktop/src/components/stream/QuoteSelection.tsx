import { useCallback, useEffect, useState, type RefObject } from "react";
import { TextQuote } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Tooltip } from "../ui/tooltip.tsx";
import { requestComposerFocus } from "../../lib/composer-focus.ts";
import { draftScopeFor, updateDraft } from "../../lib/composer-drafts.ts";
import {
  ariaKeyshortcuts,
  formatKeybindingDisplay,
  matchesKeybindingEvent,
} from "../../lib/keybindings.ts";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import { addQuotes } from "../../lib/quotes.ts";
import { toast } from "../../store/toast-store.ts";
import { selectedMessageTexts } from "./quote-selection-dom.ts";

interface Picked {
  readonly texts: readonly string[];
  readonly sessionId: string;
  readonly top: number;
  readonly left: number;
}

const BUTTON_WIDTH = 120;
const BUTTON_HEIGHT = 28;

/** The "Quote" entry that follows a text selection inside the message stream. */
export function QuoteSelection({
  scrollRef,
  sessionId,
}: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly sessionId: string | null;
}) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<Picked | null>(null);
  const chord = useKeybindingsStore((s) => s.bindings.quoteSelection);

  const read = useCallback((): Picked | null => {
    const root = scrollRef.current;
    const selection = document.getSelection();
    if (!root || !sessionId || !selection) return null;
    const texts = selectedMessageTexts(root, selection);
    if (texts.length === 0) return null;
    // Below the selection, clear of the system's own selection menu above it.
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect?.();
    const box = root.getBoundingClientRect();
    const bottom = rect ? rect.bottom - box.top + 6 : 0;
    const right = rect ? rect.right - box.left : 0;
    return {
      texts,
      sessionId,
      top: Math.max(4, Math.min(bottom, box.height - BUTTON_HEIGHT - 4)),
      left: Math.max(8, Math.min(right - BUTTON_WIDTH / 2, box.width - BUTTON_WIDTH - 8)),
    };
  }, [scrollRef, sessionId]);

  const quote = useCallback((from: Picked) => {
    let truncated = false;
    updateDraft(draftScopeFor(from.sessionId, ""), "quotes", (prev) => {
      const added = addQuotes(prev, from.texts);
      truncated = added.truncated;
      return added.quotes;
    });
    if (truncated) toast.message(t("composer.quoteTruncated"));
    document.getSelection()?.removeAllRanges();
    setPicked(null);
    requestComposerFocus();
  }, [t]);

  useEffect(() => {
    const root = scrollRef.current;
    const refresh = () => setPicked(read());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || !matchesKeybindingEvent(event, chord)) return;
      const current = read();
      if (!current) return;
      event.preventDefault();
      quote(current);
    };
    refresh();
    document.addEventListener("selectionchange", refresh);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", refresh);
    root?.addEventListener("scroll", refresh, { passive: true });
    return () => {
      document.removeEventListener("selectionchange", refresh);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", refresh);
      root?.removeEventListener("scroll", refresh);
    };
  }, [scrollRef, read, quote, chord]);

  if (!picked || picked.sessionId !== sessionId) return null;
  return (
    <Tooltip content={chord ? formatKeybindingDisplay(chord) : t("stream.quote")} side="bottom">
      <button
        type="button"
        data-testid="quote-selection"
        aria-keyshortcuts={ariaKeyshortcuts(chord)}
        // Pressing must not collapse the selection being quoted.
        onPointerDown={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => quote(picked)}
        className="ui-fade-in touch-target absolute z-20 inline-flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[12px] font-medium text-[var(--fg)] shadow-md transition-colors duration-[120ms] hover:bg-[var(--hover)]"
        style={{ top: picked.top, left: picked.left }}
      >
        <TextQuote className="size-3.5" strokeWidth={1.5} />
        {t("stream.quote")}
      </button>
    </Tooltip>
  );
}
