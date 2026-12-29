import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { matchesKeybindingEvent } from "../../lib/keybindings.ts";
import type { ChatMessage } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { useStreamDetailStore } from "../../store/stream-detail-store.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import {
  clearMatches,
  locateMatch,
  paintMatches,
  scrollRangeIntoView,
} from "./thread-find-dom.ts";
import {
  findMatches,
  indexOfMatch,
  initialMatch,
  stepMatch,
  type FindMatch,
} from "./thread-find.ts";

const QUERY_DELAY_MS = 150;
const STREAM_DELAY_MS = 250;
/** Passes spent waiting for a row to mount and its blocks to finish opening. */
const REVEAL_PASSES = 8;
const REVEAL_INTERVAL_MS = 60;

/** Latest value at most once per `delayMs`, so streaming does not recount every frame. */
function useThrottled<T>(value: T, delayMs: number): T {
  const [shown, setShown] = useState(value);
  const latest = useRef(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  latest.current = value;
  useEffect(() => {
    timer.current ??= setTimeout(() => {
      timer.current = null;
      setShown(latest.current);
    }, delayMs);
  }, [value, delayMs]);
  useEffect(
    () => () => {
      clearTimeout(timer.current ?? undefined);
      timer.current = null;
    },
    [],
  );
  return shown;
}

export interface ThreadFindProps {
  /** Key of the thread's disclosure state. Remount per thread so a search never leaks. */
  readonly sessionKey: string;
  readonly messages: readonly ChatMessage[];
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  /** Index of the first row in view, where a new search starts. */
  readonly firstVisibleIndex: () => number;
  /** Stop following the thread and mount the row at `index`. */
  readonly onJump: (index: number) => void;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  /** Changes whenever an older page arrives. */
  readonly earliestSeq: number | null | undefined;
  readonly onLoadOlder: () => void;
}

/** Find bar for the current thread, opened with Mod+F. */
export function ThreadFind(props: ThreadFindProps) {
  const [open, setOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const returnFocus = useRef<Element | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Places with their own search claim the shortcut before it reaches the window.
      if (event.defaultPrevented || !matchesKeybindingEvent(event, "Mod+F")) return;
      if (useSettingsStore.getState().settingsOpen) return;
      if (document.querySelector('[data-ui-dialog], [role="alertdialog"]')) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".xterm, .cm-editor")) return;
      event.preventDefault();
      if (!target?.closest("[data-thread-find]")) returnFocus.current = document.activeElement;
      setOpen(true);
      setFocusRequest((n) => n + 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!open) return null;
  return (
    <ThreadFindPanel
      {...props}
      focusRequest={focusRequest}
      onClose={() => {
        setOpen(false);
        const previous = returnFocus.current;
        if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
      }}
    />
  );
}

function ThreadFindPanel({
  sessionKey,
  messages,
  scrollerRef,
  firstVisibleIndex,
  onJump,
  hasOlder,
  loadingOlder,
  earliestSeq,
  onLoadOlder,
  focusRequest,
  onClose,
}: ThreadFindProps & { readonly focusRequest: number; readonly onClose: () => void }) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState<FindMatch | null>(null);
  const [reveal, setReveal] = useState<{ readonly match: FindMatch } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusRequest]);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text), QUERY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const searched = useThrottled(messages, STREAM_DELAY_MS);
  const matches = useMemo(() => findMatches(searched, query), [searched, query]);
  const index = indexOfMatch(matches, current);
  const active = index >= 0 ? matches[index]! : null;

  const goTo = (match: FindMatch | null) => {
    setCurrent(match);
    if (match) setReveal({ match });
  };

  const searchedQuery = useRef("");
  const lastIndex = useRef(0);
  useEffect(() => {
    if (index >= 0) lastIndex.current = index;
    const isNewQuery = searchedQuery.current !== query;
    if (!isNewQuery && index >= 0) return;
    if (isNewQuery || !current) {
      searchedQuery.current = query;
      goTo(initialMatch(searched, matches, firstVisibleIndex()));
    } else {
      // The current text changed under us: keep the position without scrolling.
      setCurrent(matches[Math.min(lastIndex.current, matches.length - 1)] ?? null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matches]);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const jumpRef = useRef(onJump);
  jumpRef.current = onJump;

  useEffect(() => {
    if (!reveal) return;
    const { match } = reveal;
    const { setItemOpen } = useStreamDetailStore.getState();
    for (const id of match.open) setItemOpen(sessionKey, id, true);
    let passes = 0;
    let timer: ReturnType<typeof setTimeout>;
    const pass = () => {
      const scroller = scrollerRef.current;
      // Older pages shift rows, so the position is looked up every time.
      const row = messagesRef.current.findIndex((message) => message.id === match.messageId);
      if (!scroller || row < 0) return;
      if (passes === 0 || !scroller.querySelector(`[data-index="${row}"]`)) jumpRef.current(row);
      const range = locateMatch(scroller, row, match, query);
      if (range) {
        scrollRangeIntoView(range, scroller);
        paintMatches(scroller, query, range);
      }
      if (++passes < REVEAL_PASSES) timer = setTimeout(pass, REVEAL_INTERVAL_MS);
    };
    pass();
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal]);

  // Rows mount, unfold and stream on their own, so repaint when the thread changes.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !query.trim()) {
      clearMatches();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const paint = () => {
      timer = undefined;
      const row = active
        ? messagesRef.current.findIndex((message) => message.id === active.messageId)
        : -1;
      paintMatches(scroller, query, active ? locateMatch(scroller, row, active, query) : null);
    };
    const schedule = () => {
      timer ??= setTimeout(paint, 100);
    };
    paint();
    const observer = new MutationObserver(schedule);
    observer.observe(scroller, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["inert"],
    });
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [query, active, scrollerRef]);

  useEffect(() => clearMatches, []);

  // Read the rest of the history, one page at a time, while there is a search.
  /** Cursor of the page asked for last; `false` when none is. */
  const requestedSeq = useRef<number | null | undefined | false>(false);
  const loadRef = useRef(onLoadOlder);
  loadRef.current = onLoadOlder;
  const searching = query.trim().length > 0;
  useEffect(() => {
    if (!searching || !hasOlder || loadingOlder || loadFailed) return;
    // A finished request that did not move the cursor failed; wait for a retry.
    if (requestedSeq.current === earliestSeq) {
      setLoadFailed(true);
      return;
    }
    requestedSeq.current = earliestSeq;
    loadRef.current();
  }, [searching, hasOlder, loadingOlder, loadFailed, earliestSeq]);

  const step = (direction: 1 | -1) =>
    goTo(matches[stepMatch(matches.length, index, direction)] ?? null);

  const status = !searching
    ? ""
    : matches.length > 0
      ? t("threadFind.count", { current: index + 1, total: matches.length })
      : hasOlder && !loadFailed
        ? ""
        : t("threadFind.noMatches");

  return (
    <div
      data-thread-find
      role="search"
      aria-label={t("threadFind.label")}
      className="ui-fade-in absolute top-2 right-2 z-20 w-[min(380px,calc(100%-16px))] rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-1.5 shadow-lg"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        // Escape also stops a running reply elsewhere; here it only closes the bar.
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="flex items-center gap-1">
        <Input
          ref={inputRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // Enter that confirms an input method candidate must not jump.
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            event.preventDefault();
            if (text !== query) setQuery(text);
            else step(event.shiftKey ? -1 : 1);
          }}
          placeholder={t("threadFind.placeholder")}
          aria-label={t("threadFind.placeholder")}
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1"
        />
        <span
          aria-live="polite"
          className="min-w-11 shrink-0 text-center text-[11.5px] text-[var(--fg-subtle)] tabular-nums"
        >
          {status}
        </span>
        <IconButton
          small
          label={t("threadFind.previous")}
          shortcut="⇧↩"
          disabled={matches.length === 0}
          onClick={() => step(-1)}
        >
          <ChevronUp className="size-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          small
          label={t("threadFind.next")}
          shortcut="↩"
          disabled={matches.length === 0}
          onClick={() => step(1)}
        >
          <ChevronDown className="size-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton small label={t("threadFind.close")} onClick={onClose}>
          <X className="size-3.5" strokeWidth={1.5} />
        </IconButton>
      </div>
      {searching && hasOlder && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 px-1.5 pt-1 text-[11.5px] text-[var(--fg-subtle)]"
        >
          <span>{loadFailed ? t("threadFind.loadFailed") : t("threadFind.loadingOlder")}</span>
          {loadFailed && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                requestedSeq.current = false;
                setLoadFailed(false);
              }}
            >
              {t("threadFind.retry")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
