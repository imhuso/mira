import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Keeps an overlay/dialog mounted briefly on `open: true -> false` so CSS exit
 * animations (`[data-closing="true"]`) run smoothly instead of snapping out in 0ms.
 *
 * SSR-safe: when `open` is initially `false`, returns `{ mounted: false, closing: false }`
 * immediately; when `open` becomes `true`, returns `{ mounted: true, closing: false }`
 * synchronously on the same render pass.
 */
export function usePresence(
  open: boolean,
  exitMs = 130,
): { readonly mounted: boolean; readonly closing: boolean } {
  const [rendered, setRendered] = useState(open);
  const wasOpenRef = useRef(open);

  if (open && !rendered) {
    setRendered(true);
  }

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      setRendered(true);
      return;
    }
    if (!wasOpenRef.current) {
      setRendered(false);
      return;
    }
    wasOpenRef.current = false;
    if (prefersReducedMotion() || exitMs <= 0) {
      setRendered(false);
      return;
    }
    const timer = setTimeout(() => {
      setRendered(false);
    }, exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs]);

  return {
    mounted: open || rendered,
    closing: !open && rendered,
  };
}

/**
 * Duration of the `.ui-disclosure` height transition (`--disclosure-ms` in tokens.css).
 * Content kept mounted by {@link useDisclosurePresence} must outlive this so the
 * collapse animation is never cut off mid-way.
 */
export const DISCLOSURE_MS = 260;

/**
 * `usePresence` tuned for `.ui-disclosure` sections: lazily mounts the body on open
 * and keeps it mounted until the collapse transition has fully finished.
 */
export function useDisclosurePresence(open: boolean): {
  readonly mounted: boolean;
  readonly closing: boolean;
} {
  return usePresence(open, DISCLOSURE_MS + 20);
}

/**
 * Anti-flicker loading gate:
 * - Waits `delayMs` (default 300ms) before showing a skeleton/loading state so fast
 *   local IPC reads never flash text on frame 0.
 * - Once visible, stays visible for at least `minVisibleMs` (default 300ms) to prevent
 *   single-frame shimmer strobing.
 */
export function useDelayedLoading(loading: boolean, delayMs = 300, minVisibleMs = 300): boolean {
  const [visible, setVisible] = useState(false);
  const shownAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (loading) {
      if (visible) return;
      const timer = setTimeout(() => {
        shownAtRef.current = Date.now();
        setVisible(true);
      }, delayMs);
      return () => clearTimeout(timer);
    }

    if (!visible) {
      shownAtRef.current = null;
      return;
    }

    const elapsed = shownAtRef.current !== null ? Date.now() - shownAtRef.current : minVisibleMs;
    const remaining = minVisibleMs - elapsed;
    if (remaining <= 0) {
      shownAtRef.current = null;
      setVisible(false);
      return;
    }

    const timer = setTimeout(() => {
      shownAtRef.current = null;
      setVisible(false);
    }, remaining);
    return () => clearTimeout(timer);
  }, [loading, visible, delayMs, minVisibleMs]);

  return visible;
}

/**
 * Evaluates Mira's standard easing curve `var(--ease)` (`cubic-bezier(0.2, 0, 0, 1)`)
 * at normalized time `t` in `[0, 1]` so interrupted FLIP animations can sample their
 * exact in-flight visual offset without layout thrashing.
 */
export function sampleStandardEase(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 10; i += 1) {
    const u = (lo + hi) * 0.5;
    const inv = 1 - u;
    const x = 0.6 * inv * inv * u + u * u * u;
    if (x < t) {
      lo = u;
    } else {
      hi = u;
    }
  }
  const u = (lo + hi) * 0.5;
  return 3 * u * u - 2 * u * u * u;
}

/**
 * Identifies which items actively jumped across peers (`primary`) versus peers that
 * shifted in parallel to make room (`shift`). Prefers explicit state flips (e.g. an
 * item whose `data-flip-state` toggled `"off" -> "on"`), falling back to the
 * complement of the Longest Increasing Subsequence of prior indices.
 */
export function computeStableMovedIds(
  prevOrder: readonly string[],
  nextOrder: readonly string[],
  prevStates?: ReadonlyMap<string, string>,
  nextStates?: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  if (prevStates && nextStates) {
    const stateFlipped = new Set<string>();
    for (const id of nextOrder) {
      const prevSt = prevStates.get(id);
      const nextSt = nextStates.get(id);
      if (prevSt !== undefined && nextSt !== undefined && prevSt !== nextSt) {
        stateFlipped.add(id);
      }
    }
    if (stateFlipped.size > 0) {
      return stateFlipped;
    }
  }

  const prevIndexById = new Map<string, number>();
  prevOrder.forEach((id, idx) => {
    prevIndexById.set(id, idx);
  });

  const sharedIds: string[] = [];
  const seq: number[] = [];
  for (const id of nextOrder) {
    const pIdx = prevIndexById.get(id);
    if (pIdx !== undefined) {
      sharedIds.push(id);
      seq.push(pIdx);
    }
  }
  if (seq.length <= 1) {
    return new Set();
  }

  const tails: number[] = [];
  const parent = new Int32Array(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i += 1) {
    const val = seq[i]!;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]!]! < val) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) {
      parent[i] = tails[lo - 1]!;
    }
    tails[lo] = i;
  }

  const inLis = new Set<string>();
  let k = tails.length > 0 ? tails[tails.length - 1]! : -1;
  while (k >= 0) {
    inLis.add(sharedIds[k]!);
    k = parent[k]!;
  }

  const moved = new Set<string>();
  for (const id of sharedIds) {
    if (!inLis.has(id)) {
      moved.add(id);
    }
  }
  return moved;
}

interface FlipFlightRecord {
  readonly fromY: number;
  readonly startMs: number;
  readonly durationMs: number;
  readonly cleanupTimer: ReturnType<typeof setTimeout>;
}

export interface UseFlipListOptions {
  readonly durationMs?: number;
  readonly enabled?: boolean;
}

/**
 * Smooth GPU-composited FLIP (`translate3d`) list reorder hook.
 *
 * Attach the returned `ref` to a `position: relative` list container and annotate each direct
 * child item with `data-flip-id={item.id}` (and optional `data-flip-state={item.enabled ? "on" : "off"}`).
 * Does not animate on initial mount, interrupts cleanly mid-flight, and respects `prefers-reduced-motion`.
 */
export function useFlipList<T extends HTMLElement = HTMLDivElement>(
  orderIds: readonly string[],
  options?: UseFlipListOptions,
): RefObject<T | null> {
  const durationMs = options?.durationMs ?? 220;
  const enabled = options?.enabled ?? true;
  const orderKey = orderIds.join("\u0000");

  const containerRef = useRef<T | null>(null);
  const prevOrderKeyRef = useRef<string | null>(null);
  const prevOrderRef = useRef<readonly string[]>([]);
  const prevLayoutTopRef = useRef<Map<string, number>>(new Map());
  const prevStatesRef = useRef<Map<string, string>>(new Map());
  const inFlightRef = useRef<Map<string, FlipFlightRecord>>(new Map());

  useEffect(() => {
    const flights = inFlightRef.current;
    return () => {
      for (const flight of flights.values()) {
        clearTimeout(flight.cleanupTimer);
      }
      flights.clear();
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) {
      prevOrderKeyRef.current = null;
      prevOrderRef.current = [];
      prevLayoutTopRef.current.clear();
      prevStatesRef.current.clear();
      for (const flight of inFlightRef.current.values()) {
        clearTimeout(flight.cleanupTimer);
      }
      inFlightRef.current.clear();
      return;
    }

    const childRows: Array<{ id: string; el: HTMLElement; top: number; state: string }> = [];
    const nextLayoutTop = new Map<string, number>();
    const nextStates = new Map<string, string>();

    for (let i = 0; i < container.children.length; i += 1) {
      const child = container.children[i];
      if (!(child instanceof HTMLElement)) continue;
      const id = child.dataset.flipId;
      if (!id) continue;
      const top = child.offsetTop;
      const st = child.dataset.flipState ?? "";
      childRows.push({ id, el: child, top, state: st });
      nextLayoutTop.set(id, top);
      nextStates.set(id, st);
    }

    if (prevOrderKeyRef.current === null) {
      prevOrderKeyRef.current = orderKey;
      prevOrderRef.current = orderIds;
      prevLayoutTopRef.current = nextLayoutTop;
      prevStatesRef.current = nextStates;
      return;
    }

    if (prevOrderKeyRef.current === orderKey) {
      if (inFlightRef.current.size === 0) {
        prevLayoutTopRef.current = nextLayoutTop;
        prevStatesRef.current = nextStates;
      }
      return;
    }

    const prevOrder = prevOrderRef.current;
    const prevLayoutTop = prevLayoutTopRef.current;
    const prevStates = prevStatesRef.current;

    prevOrderKeyRef.current = orderKey;
    prevOrderRef.current = orderIds;
    prevLayoutTopRef.current = nextLayoutTop;
    prevStatesRef.current = nextStates;

    if (prefersReducedMotion() || durationMs <= 0) {
      for (const { el } of childRows) {
        el.style.transition = "";
        el.style.transform = "";
        delete el.dataset.flipActive;
      }
      for (const flight of inFlightRef.current.values()) {
        clearTimeout(flight.cleanupTimer);
      }
      inFlightRef.current.clear();
      return;
    }

    const now = performance.now();
    const primaryIds = computeStableMovedIds(prevOrder, orderIds, prevStates, nextStates);
    const inverted: Array<{ id: string; el: HTMLElement; deltaY: number; primary: boolean }> = [];

    for (const { id, el, top } of childRows) {
      const oldTop = prevLayoutTop.get(id);
      if (oldTop === undefined) {
        continue;
      }
      let inFlightOffsetY = 0;
      const existingFlight = inFlightRef.current.get(id);
      if (existingFlight) {
        clearTimeout(existingFlight.cleanupTimer);
        inFlightRef.current.delete(id);
        const progress = Math.min(
          1,
          Math.max(0, (now - existingFlight.startMs) / existingFlight.durationMs),
        );
        inFlightOffsetY = existingFlight.fromY * (1 - sampleStandardEase(progress));
      }

      const prevVisualTop = oldTop + inFlightOffsetY;
      const deltaY = prevVisualTop - top;
      if (Math.abs(deltaY) < 0.5) {
        el.style.transition = "";
        el.style.transform = "";
        delete el.dataset.flipActive;
        continue;
      }
      inverted.push({
        id,
        el,
        deltaY,
        primary: primaryIds.has(id),
      });
    }

    if (inverted.length === 0) {
      return;
    }

    // Invert: snap moving rows back to their prior visual position before browser paint
    for (const { el, deltaY, primary } of inverted) {
      el.style.transition = "none";
      el.style.transform = `translate3d(0, ${deltaY}px, 0)`;
      el.dataset.flipActive = primary ? "primary" : "shift";
    }

    // Flush computed transform styles once so the browser commits the inverted frame
    for (const { el } of inverted) {
      void window.getComputedStyle(el).transform;
    }

    // Play: glide smoothly to resting layout slots using Mira's standard easing
    for (const { id, el, deltaY } of inverted) {
      el.style.transition = `transform ${durationMs}ms var(--ease)`;
      el.style.transform = "translate3d(0, 0, 0)";
      const cleanupTimer = setTimeout(() => {
        inFlightRef.current.delete(id);
        el.style.transition = "";
        el.style.transform = "";
        delete el.dataset.flipActive;
      }, durationMs + 28);
      inFlightRef.current.set(id, {
        fromY: deltaY,
        startMs: now,
        durationMs,
        cleanupTimer,
      });
    }
  });

  return containerRef;
}
