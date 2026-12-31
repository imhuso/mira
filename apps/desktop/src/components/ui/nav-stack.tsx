import { ChevronLeft, MoreHorizontal } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { PANEL_MOTION_MS } from "./adaptive-panel.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./dropdown-menu.tsx";
import { IconButton } from "./icon-button.tsx";

/** Width of the left-edge strip that starts a swipe-back on touch. */
const EDGE_SWIPE_WIDTH = 20;
/** Release past this share of the width (or a fast flick) completes the pop. */
const EDGE_SWIPE_COMMIT_RATIO = 0.35;
const EDGE_SWIPE_COMMIT_VELOCITY = 0.5;

export type NavStackRender = () => ReactNode;

export interface NavStackApi {
  /** Pushes a page above the root. Pushing an `id` already on the stack truncates back to it. */
  readonly push: (id: string, render: NavStackRender) => void;
  /** Pops the top page (no-op at the root). */
  readonly pop: () => void;
  /** Number of pushed pages above the root (`0` = root visible). */
  readonly depth: number;
}

const NavStackContext = createContext<NavStackApi | null>(null);

/** Navigation stack of the nearest `<NavStack>`. */
export function useNavStack(): NavStackApi {
  const api = useContext(NavStackContext);
  if (!api) {
    throw new Error("useNavStack must be used inside <NavStack>");
  }
  return api;
}

interface NavEntry {
  readonly id: string;
  /** Unique per push, so re-pushing an `id` that is still sliding out mounts a fresh page. */
  readonly key: number;
  readonly render: NavStackRender;
}

interface LeavingEntry extends NavEntry {
  /** Popped by edge swipe: the page continues from the finger position instead of replaying the slide. */
  readonly gesture: boolean;
}

interface SwipeState {
  readonly pointerId: number;
  readonly startX: number;
  readonly startTime: number;
  dx: number;
}

export interface NavStackProps {
  /** Root page (e.g. the sidebar as the compact home screen). Never unmounted by pushes. */
  readonly root: ReactNode;
  readonly className?: string;
}

/**
 * Compact single-column navigation stack. Pages slide in from the
 * right over 240ms with `var(--ease)`; pages underneath stay mounted (state and scroll
 * survive) but leave the accessibility tree via `inert`. Touch users can swipe back from
 * the left edge; the top page follows the finger and the release decides pop or cancel.
 *
 * `render` is captured at push time: return an element whose component reads live state
 * itself (e.g. `() => <SessionView sessionId={id} />`), not a snapshot of parent state.
 */
export function NavStack({ root, className }: NavStackProps) {
  const [entries, setEntries] = useState<readonly NavEntry[]>([]);
  const [leaving, setLeaving] = useState<LeavingEntry | null>(null);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const nextKey = useRef(0);
  const topRef = useRef<HTMLDivElement | null>(null);
  const swipeRef = useRef<SwipeState | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(leaveTimer.current), []);

  const push = useCallback((id: string, render: NavStackRender) => {
    nextKey.current += 1;
    const key = nextKey.current;
    setEntries((prev) => {
      const existing = prev.findIndex((entry) => entry.id === id);
      // Already on the stack: replace it and drop everything above (navigate back to it).
      if (existing >= 0) return [...prev.slice(0, existing), { ...prev[existing]!, render }];
      return [...prev, { id, key, render }];
    });
  }, []);

  const popWith = useCallback((gesture: boolean) => {
    const top = entriesRef.current.at(-1);
    if (!top) return;
    entriesRef.current = entriesRef.current.slice(0, -1);
    setEntries(entriesRef.current);
    clearTimeout(leaveTimer.current);
    setLeaving({ ...top, gesture });
    leaveTimer.current = setTimeout(() => setLeaving(null), PANEL_MOTION_MS);
  }, []);

  const pop = useCallback(() => popWith(false), [popWith]);

  const api = useMemo<NavStackApi>(
    () => ({ push, pop, depth: entries.length }),
    [push, pop, entries.length],
  );

  const finishSwipe = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const swipe = swipeRef.current;
    const top = topRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId || !top) return;
    swipeRef.current = null;
    const velocity = swipe.dx / Math.max(1, event.timeStamp - swipe.startTime);
    const commit =
      !cancelled &&
      (swipe.dx > top.offsetWidth * EDGE_SWIPE_COMMIT_RATIO ||
        (velocity > EDGE_SWIPE_COMMIT_VELOCITY && swipe.dx > EDGE_SWIPE_WIDTH));
    // Restoring the CSS transition in the same frame animates from the finger position.
    top.style.transition = "";
    top.style.transform = commit ? "translate3d(100%, 0, 0)" : "";
    if (commit) popWith(true);
  };

  // The leaving page keeps its key and DOM node, so its state and inline swipe offset carry over.
  const stack: Array<NavEntry | LeavingEntry> = leaving ? [...entries, leaving] : [...entries];
  const topIndex = entries.length; // 0 = root

  return (
    <NavStackContext.Provider value={api}>
      <div
        className={cn("skin-through relative h-full w-full overflow-hidden bg-[var(--bg)]", className)}
        data-nav-depth={entries.length}
      >
        <div
          ref={topIndex === 0 ? topRef : undefined}
          className="ui-nav-page absolute inset-0 flex flex-col overflow-hidden bg-[var(--bg)]"
          data-nav-state={topIndex === 0 ? "top" : topIndex === 1 ? "under" : "buried"}
          inert={topIndex !== 0 || undefined}
        >
          {root}
        </div>
        {stack.map((entry, i) => {
          const index = i + 1;
          const isLeaving = leaving !== null && entry === leaving;
          const state = isLeaving
            ? "leaving"
            : index === topIndex
              ? "top"
              : index === topIndex - 1
                ? "under"
                : "buried";
          return (
            <div
              key={entry.key}
              ref={state === "top" ? topRef : undefined}
              className="ui-nav-page absolute inset-0 flex flex-col overflow-hidden bg-[var(--bg)]"
              data-nav-state={state}
              data-nav-pushed="true"
              data-nav-gesture={isLeaving && leaving.gesture ? "true" : undefined}
              inert={state !== "top" || undefined}
            >
              {entry.render()}
            </div>
          );
        })}
        {entries.length > 0 && leaving === null && (
          <div
            aria-hidden="true"
            className="ui-nav-edge absolute inset-y-0 left-0 z-10"
            style={{ width: EDGE_SWIPE_WIDTH }}
            onPointerDown={(event) => {
              if (event.pointerType === "mouse" || !topRef.current) return;
              swipeRef.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startTime: event.timeStamp,
                dx: 0,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
              topRef.current.style.transition = "none";
            }}
            onPointerMove={(event) => {
              const swipe = swipeRef.current;
              const top = topRef.current;
              if (!swipe || swipe.pointerId !== event.pointerId || !top) return;
              swipe.dx = Math.max(0, event.clientX - swipe.startX);
              top.style.transform = `translate3d(${swipe.dx}px, 0, 0)`;
            }}
            onPointerUp={(event) => finishSwipe(event, false)}
            onPointerCancel={(event) => finishSwipe(event, true)}
          />
        )}
      </div>
    </NavStackContext.Provider>
  );
}

export interface NavBarProps {
  readonly title: ReactNode;
  /** Back action; `true` pops the enclosing `<NavStack>`. Omit on the root page. */
  readonly back?: true | (() => void);
  /** Up to two primary actions (icon buttons) shown right of the title. */
  readonly actions?: ReactNode;
  /**
   * Overflow `…` menu content (`DropdownMenuItem`s). Every item MUST invoke a registered
   * command; omit when there is nothing to put there.
   */
  readonly menu?: ReactNode;
  readonly className?: string;
}

/** Compact top bar: back + title + ≤ 2 primary actions + optional `…` menu. Owns the top safe area. */
export function NavBar({ title, back, actions, menu, className }: NavBarProps) {
  const { t } = useTranslation();
  const nav = useContext(NavStackContext);
  const onBack = back === true ? nav?.pop : back;

  return (
    <header
      className={cn(
        "skin-through flex shrink-0 items-center gap-1 border-b border-[var(--border)] bg-[var(--bg)] pt-[var(--safe-top)] pr-[max(var(--safe-right),8px)] pl-[max(var(--safe-left),8px)]",
        className,
      )}
    >
      <div className="flex h-11 min-w-0 flex-1 items-center gap-1">
        {onBack && (
          <IconButton label={t("common.back")} onClick={onBack} className="touch-target">
            <ChevronLeft className="size-[18px]" strokeWidth={1.5} />
          </IconButton>
        )}
        <h1
          className={cn(
            "min-w-0 flex-1 truncate text-[15px] font-medium text-[var(--fg)]",
            !onBack && "pl-2",
          )}
        >
          {title}
        </h1>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        {menu && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton label={t("common.moreActions")} className="touch-target">
                <MoreHorizontal className="size-4" strokeWidth={1.5} />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">{menu}</DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </header>
  );
}
