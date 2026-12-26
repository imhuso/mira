import { useEffect, useRef } from "react";

const OPEN_OVERLAY_SELECTOR =
  '[data-ui-dialog]:not([data-testid="project-settings-modal"]), [data-radix-popper-content-wrapper], [role="alertdialog"], [role="menu"], [role="listbox"]';

/**
 * Capture-phase Escape handler for inline detail sub-views inside full-screen
 * settings or project settings panels.
 *
 * Ensures pressing `Escape` steps back to the parent list view rather than
 * bubbling to the outer modal and closing the entire settings panel, while
 * deferring to any open Radix popover/select/menu or alert dialog.
 */
export function useSubViewEscape(
  onEscape: () => void,
  enabled = true,
): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector(OPEN_OVERLAY_SELECTOR)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onEscapeRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled]);
}
