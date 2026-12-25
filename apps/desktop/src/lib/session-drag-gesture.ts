const ACTIVATION_PX = 5;
const EDGE_ZONE_PX = 28;
const EDGE_SCROLL_PX_PER_MS = 0.4;
const CLICK_AFTER_RELEASE_MS = 80;

let cancelActiveDrag: (() => void) | null = null;

// Registered once at load, ahead of every component's own window listener, so Escape
// during a drag cancels only the drag and never also closes a panel or stops a turn.
if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !cancelActiveDrag) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelActiveDrag();
    },
    true,
  );
}

/** Swallows the click the browser fires when the button is released after a drag. */
function suppressClickAfterDrag(released: boolean): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const disarm = () => {
    if (timer !== null) clearTimeout(timer);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("pointerup", onRelease, true);
    window.removeEventListener("pointerdown", disarm, true);
  };
  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    disarm();
  };
  const onRelease = () => {
    timer ??= setTimeout(disarm, CLICK_AFTER_RELEASE_MS);
  };
  window.addEventListener("click", onClick, true);
  window.addEventListener("pointerdown", disarm, true);
  // A cancelled drag still has the button held down; its click comes whenever it is released.
  window.addEventListener("pointerup", onRelease, true);
  if (released) onRelease();
}

export interface SessionDragGestureOptions {
  readonly startX: number;
  readonly startY: number;
  readonly pointerId: number;
  readonly getScroller: () => HTMLElement | null;
  /** At most once per frame, after any scrolling: re-measure and show the preview. */
  readonly onPreview: (x: number, y: number) => void;
  readonly onDrop: (x: number, y: number) => void;
  /** Always called exactly once, after a drop or a cancel. */
  readonly onEnd: () => void;
}

/**
 * Pointer gesture for dragging a sidebar thread: activation threshold, edge
 * scrolling that continues while the pointer rests, and full cleanup on drop,
 * Escape, window blur, pointer cancel or unmount. Returns a cancel function.
 */
export function beginSessionDragGesture(options: SessionDragGestureOptions): () => void {
  const { startX, startY, pointerId, getScroller, onPreview, onDrop, onEnd } = options;
  let x = startX;
  let y = startY;
  let started = false;
  let ended = false;
  let frame: number | null = null;
  let lastScrollAt: number | null = null;
  let scroller: HTMLElement | null = null;

  const schedule = () => {
    if (frame === null && !ended) frame = requestAnimationFrame(tick);
  };

  /** Scrolls one step when the pointer rests on an edge; returns whether it still does. */
  const scrollAtEdge = (now: number): boolean => {
    const rect = scroller?.getBoundingClientRect();
    if (!scroller || !rect || x < rect.left || x > rect.right) return false;
    const direction =
      y < rect.top + EDGE_ZONE_PX ? -1 : y > rect.bottom - EDGE_ZONE_PX ? 1 : 0;
    if (direction === 0) return false;
    const elapsed = lastScrollAt === null ? 16 : Math.min(32, now - lastScrollAt);
    scroller.scrollTop += direction * elapsed * EDGE_SCROLL_PX_PER_MS;
    return true;
  };

  const tick = (now: number) => {
    frame = null;
    if (ended) return;
    const atEdge = scrollAtEdge(now);
    lastScrollAt = atEdge ? now : null;
    onPreview(x, y);
    if (atEdge) schedule();
  };

  const finish = (released: boolean) => {
    if (ended) return;
    ended = true;
    if (frame !== null) cancelAnimationFrame(frame);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onPointerCancel);
    window.removeEventListener("blur", cancel);
    scroller?.removeEventListener("scroll", schedule);
    if (started) {
      cancelActiveDrag = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      suppressClickAfterDrag(released);
    }
    onEnd();
  };

  const cancel = () => finish(false);

  const onMove = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    if (e.buttons === 0) {
      // The release happened where we could not see it (outside the window).
      cancel();
      return;
    }
    x = e.clientX;
    y = e.clientY;
    if (!started) {
      if (Math.hypot(x - startX, y - startY) < ACTIVATION_PX) return;
      started = true;
      cancelActiveDrag = cancel;
      document.body.style.cursor = "grabbing";
      document.body.style.userSelect = "none";
      scroller = getScroller();
      scroller?.addEventListener("scroll", schedule, { passive: true });
    }
    e.preventDefault();
    schedule();
  };

  const onUp = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    const dropped = started;
    finish(true);
    if (dropped) onDrop(e.clientX, e.clientY);
  };

  const onPointerCancel = (e: PointerEvent) => {
    if (e.pointerId === pointerId) cancel();
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onPointerCancel);
  window.addEventListener("blur", cancel);
  return cancel;
}
