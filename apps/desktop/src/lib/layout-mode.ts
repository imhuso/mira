import { useSyncExternalStore } from "react";

/**
 * Responsive layout tier. iOS and Mac render
 * the same `<App/>`; only containers change per tier:
 * - `wide` (≥ 1024): docked three columns.
 * - `medium` (700–1023): sidebar + main; side panels become overlay drawers.
 * - `compact` (< 700): single-column navigation stack; panels and dialogs become sheets.
 *
 * Components MUST read the tier through `useLayoutMode()` / `useIsCoarsePointer()`
 * only — never `window.innerWidth` or user-agent sniffing.
 */
export type LayoutMode = "wide" | "medium" | "compact";

export const LAYOUT_MEDIUM_MIN = 700;
export const LAYOUT_WIDE_MIN = 1024;

/** Pure tier rule; non-finite widths (no window) resolve to `wide`. */
export function layoutModeForWidth(width: number): LayoutMode {
  if (!Number.isFinite(width) || width >= LAYOUT_WIDE_MIN) return "wide";
  return width >= LAYOUT_MEDIUM_MIN ? "medium" : "compact";
}

function subscribeViewport(onChange: () => void): () => void {
  const vv = window.visualViewport;
  window.addEventListener("resize", onChange);
  window.addEventListener("orientationchange", onChange);
  vv?.addEventListener("resize", onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    window.removeEventListener("orientationchange", onChange);
    vv?.removeEventListener("resize", onChange);
  };
}

// Layout viewport width: unaffected by the soft keyboard or pinch zoom.
const viewportModeSnapshot = (): LayoutMode => layoutModeForWidth(window.innerWidth);
const serverModeSnapshot = (): LayoutMode => "wide";

/**
 * Live layout tier. Re-renders only when the tier changes (the snapshot is the tier
 * string, not the width), so resizing within a tier costs nothing and switching
 * tiers never remounts application state.
 */
export function useLayoutMode(): LayoutMode {
  return useSyncExternalStore(subscribeViewport, viewportModeSnapshot, serverModeSnapshot);
}

const COARSE_POINTER_QUERY = "(pointer: coarse)";

function coarsePointerQuery(): MediaQueryList | null {
  return typeof window.matchMedia === "function" ? window.matchMedia(COARSE_POINTER_QUERY) : null;
}

function subscribeCoarsePointer(onChange: () => void): () => void {
  const mql = coarsePointerQuery();
  mql?.addEventListener("change", onChange);
  return () => mql?.removeEventListener("change", onChange);
}

const coarsePointerSnapshot = (): boolean => coarsePointerQuery()?.matches ?? false;
const serverCoarseSnapshot = (): boolean => false;

/** `true` when the primary input is touch (`(pointer: coarse)`), e.g. iPhone / iPad. */
export function useIsCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarsePointer, coarsePointerSnapshot, serverCoarseSnapshot);
}
