import { useEffect } from "react";

/** CSS custom property (on `<html>`) holding the soft-keyboard overlap in px. */
export const KEYBOARD_INSET_VAR = "--keyboard-inset";

/**
 * Publishes how much of the layout viewport the soft keyboard covers, so the
 * bottom input container can sit right on top of it.
 *
 * iOS keeps the layout viewport at full height while the keyboard is up and only
 * shrinks the *visual* viewport; the overlap is `innerHeight - (vv.height + vv.offsetTop)`.
 * The value is written to one CSS variable, rAF-coalesced, so consumers restyle
 * without React re-renders. iOS also pans the layout viewport when an input gains
 * focus; it is pinned back to the top so the shell never shifts as a whole.
 *
 * Pass `enabled = false` (fine pointer, wide/medium) to skip all listeners.
 */
export function useVisualViewportInset(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    const vv = window.visualViewport;
    let frame = 0;
    const apply = () => {
      frame = 0;
      const covered = vv ? window.innerHeight - (vv.height + vv.offsetTop) : 0;
      root.style.setProperty(KEYBOARD_INSET_VAR, `${Math.max(0, Math.round(covered))}px`);
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(apply);
    };
    apply();
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      root.style.removeProperty(KEYBOARD_INSET_VAR);
    };
  }, [enabled]);
}
