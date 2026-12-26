import { useEffect, useRef, useState, type RefObject } from "react";
import { getBrowserViewHost } from "../../lib/shell/index.ts";
import type { ViewRect } from "../../lib/shell/types.ts";

const OVERLAY_SELECTOR =
  '[data-radix-popper-content-wrapper],[role="dialog"],[role="alertdialog"],[role="alert"],[role="status"],[aria-modal="true"]';
const SAMPLES = [0.02, 0.25, 0.5, 0.75, 0.98];
const OCCLUSION_INTERVAL_MS = 80;

/** The tab's host target when this window can show the real page; null means stream it. */
export function nativeViewTarget(options: {
  readonly hasHost: boolean;
  readonly remote: boolean;
  readonly canControl: boolean;
  readonly hostTargetId: string | undefined;
}): string | null {
  if (!options.hasHost || options.remote || !options.canControl) return null;
  return options.hostTargetId ?? null;
}

/**
 * The native view paints above all web content, so any element of the shell that
 * would cover `rect` (menu, dialog, toast, lightbox, drawer) has to win.
 */
export function isViewOccluded(stage: HTMLElement, rect: ViewRect): boolean {
  const doc = stage.ownerDocument;
  for (const el of doc.querySelectorAll(OVERLAY_SELECTOR)) {
    // A dialog that hosts the stage itself is not on top of it.
    if (el.contains(stage) || stage.contains(el)) continue;
    const box = el.getBoundingClientRect();
    if (
      box.width > 0 &&
      box.height > 0 &&
      box.left < rect.x + rect.width &&
      box.right > rect.x &&
      box.top < rect.y + rect.height &&
      box.bottom > rect.y
    ) {
      return true;
    }
  }
  for (const fx of SAMPLES) {
    for (const fy of SAMPLES) {
      const hit = doc.elementFromPoint(rect.x + rect.width * fx, rect.y + rect.height * fy);
      if (hit && !stage.contains(hit)) return true;
    }
  }
  return false;
}

/**
 * Keeps the native view over `place` inside the stage. While something covers
 * it, the view is hidden and `still` holds a snapshot to show in its place.
 */
export function useNativeBrowserView(options: {
  readonly targetId: string | null;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  /** Picture rectangle relative to the stage. */
  readonly place: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  } | null;
  readonly onUserInput: () => void;
}): { readonly still: string | null } {
  const { targetId, stageRef } = options;
  const [still, setStill] = useState<string | null>(null);
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const host = getBrowserViewHost();
    if (!host || !targetId) return;
    let stopped = false;
    let frame = 0;
    let shown = "";
    let occluded = false;
    let covering = false;
    let checkedAt = 0;

    const hide = () => {
      if (!shown) return;
      shown = "";
      void host.browserView({ type: "hide" }).catch(() => {});
    };

    const tick = (now: number) => {
      if (stopped) return;
      frame = requestAnimationFrame(tick);
      const stage = stageRef.current;
      const place = latest.current.place;
      const box = stage?.getBoundingClientRect();
      if (!stage || !place || !box || box.width < 1 || box.height < 1) {
        hide();
        return;
      }
      const rect = {
        x: box.left + place.left,
        y: box.top + place.top,
        width: place.width,
        height: place.height,
      };
      if (now - checkedAt >= OCCLUSION_INTERVAL_MS) {
        checkedAt = now;
        occluded = isViewOccluded(stage, rect);
      }
      if (occluded) {
        if (covering || !shown) return;
        covering = true;
        void host
          .browserView({ type: "capture", targetId })
          .catch(() => null)
          .then((image) => {
            covering = false;
            if (stopped || !occluded) return;
            if (typeof image === "string") setStill(image);
            hide();
          });
        return;
      }
      const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
      if (key === shown) return;
      shown = key;
      void host
        .browserView({ type: "show", targetId, bounds: rect })
        .then((ok) => {
          // The host may not know the target yet; try again on the next frame.
          if (ok !== true && shown === key) shown = "";
        })
        .catch(() => {});
    };
    frame = requestAnimationFrame(tick);

    const unsubscribe = host.onBrowserViewEvent((event) => {
      if (event.targetId !== targetId) return;
      if (event.type === "input") {
        latest.current.onUserInput();
        return;
      }
      const box = stageRef.current?.getBoundingClientRect();
      const place = latest.current.place;
      if (!box || !place) return;
      stageRef.current?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: box.left + place.left + event.x,
          clientY: box.top + place.top + event.y,
        }),
      );
    });

    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      unsubscribe();
      hide();
      setStill(null);
    };
  }, [targetId, stageRef]);

  return { still };
}
