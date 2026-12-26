import { useEffect, useRef, useState, type RefObject } from "react";
import { getBrowserViewHost } from "../../lib/shell/index.ts";
import type { ViewRect } from "../../lib/shell/types.ts";

const OVERLAY_SELECTOR =
  '[data-radix-popper-content-wrapper],[role="dialog"],[role="alertdialog"],[role="alert"],[role="status"],[aria-modal="true"]';
const OVERLAY_ROOT_ID = "mira-browser-overlay-root";
const OVERLAY_RESET_ATTR = "data-mira-overlay-reset";
const OVERLAY_RESET_CSS = `
html, body, #${OVERLAY_ROOT_ID} {
  background: transparent !important;
  background-color: transparent !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  width: 100%;
  height: 100%;
  pointer-events: none !important;
  user-select: none !important;
}
`;
const SAMPLES = [0.02, 0.25, 0.5, 0.75, 0.98];
const OCCLUSION_INTERVAL_MS = 80;
const OVERLAY_REOPEN_COOLDOWN_MS = 1000;

function mirrorElementAttributes(source: Element, target: Element): void {
  const sourceNames = new Set(source.getAttributeNames());
  for (const name of target.getAttributeNames()) {
    if (!sourceNames.has(name)) target.removeAttribute(name);
  }
  for (const name of sourceNames) {
    const value = source.getAttribute(name);
    if (value !== null && target.getAttribute(name) !== value) {
      target.setAttribute(name, value);
    }
  }
}

function readStyleText(styleEl: HTMLStyleElement): string {
  if (styleEl.textContent && styleEl.textContent.length > 0) {
    return styleEl.textContent;
  }
  try {
    const rules = styleEl.sheet?.cssRules;
    if (!rules) return "";
    return Array.from(rules, (rule) => rule.cssText).join("\n");
  } catch {
    return "";
  }
}

function syncOverlayStyles(sourceDoc: Document, targetDoc: Document): void {
  const head = targetDoc.head;
  head.replaceChildren();
  for (const node of sourceDoc.head.querySelectorAll('style, link[rel="stylesheet"]')) {
    if (node.tagName === "STYLE") {
      const style = targetDoc.createElement("style");
      const media = node.getAttribute("media");
      if (media) style.setAttribute("media", media);
      style.textContent = readStyleText(node as HTMLStyleElement);
      head.appendChild(style);
    } else {
      const linkEl = node as HTMLLinkElement;
      if (linkEl.disabled) continue;
      const copy = targetDoc.createElement("link");
      copy.rel = "stylesheet";
      copy.href = linkEl.href;
      if (linkEl.media) copy.media = linkEl.media;
      if (linkEl.crossOrigin) copy.crossOrigin = linkEl.crossOrigin;
      head.appendChild(copy);
    }
  }
  // Always keep transparent background overrides last so app `body { background }` loses.
  const reset = targetDoc.createElement("style");
  reset.setAttribute(OVERLAY_RESET_ATTR, "true");
  reset.textContent = OVERLAY_RESET_CSS;
  head.appendChild(reset);
}

/**
 * Prepares the same-origin blank popup document for a React portal overlay and
 * keeps its theme attributes and stylesheets synchronized with the shell document.
 */
export function prepareOverlayDocument(
  targetDoc: Document,
  sourceDoc: Document,
): { readonly root: HTMLElement; readonly dispose: () => void } {
  mirrorElementAttributes(sourceDoc.documentElement, targetDoc.documentElement);
  mirrorElementAttributes(sourceDoc.body, targetDoc.body);
  syncOverlayStyles(sourceDoc, targetDoc);

  let root = targetDoc.getElementById(OVERLAY_ROOT_ID);
  if (!root) {
    targetDoc.body.replaceChildren();
    root = targetDoc.createElement("div");
    root.id = OVERLAY_ROOT_ID;
    targetDoc.body.appendChild(root);
  }

  let disposed = false;
  let styleSyncQueued = false;
  const scheduleStyleSync = () => {
    if (disposed || styleSyncQueued) return;
    styleSyncQueued = true;
    queueMicrotask(() => {
      styleSyncQueued = false;
      if (disposed) return;
      syncOverlayStyles(sourceDoc, targetDoc);
    });
  };

  const observers: MutationObserver[] = [];
  if (typeof MutationObserver !== "undefined") {
    const htmlObs = new MutationObserver(() => {
      mirrorElementAttributes(sourceDoc.documentElement, targetDoc.documentElement);
    });
    htmlObs.observe(sourceDoc.documentElement, { attributes: true });
    observers.push(htmlObs);

    const bodyObs = new MutationObserver(() => {
      mirrorElementAttributes(sourceDoc.body, targetDoc.body);
    });
    bodyObs.observe(sourceDoc.body, { attributes: true });
    observers.push(bodyObs);

    const headObs = new MutationObserver(scheduleStyleSync);
    headObs.observe(sourceDoc.head, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["href", "media", "disabled", "rel"],
    });
    observers.push(headObs);
  }

  return {
    root,
    dispose: () => {
      disposed = true;
      for (const observer of observers) observer.disconnect();
    },
  };
}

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
 * When `overlayActive` is true and the host allows it, also manages a
 * transparent portal child window above the real page.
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
  readonly overlayActive?: boolean;
  readonly onUserInput: () => void;
}): { readonly still: string | null; readonly overlayContainer: HTMLElement | null } {
  const { targetId, stageRef, overlayActive = false } = options;
  const [still, setStill] = useState<string | null>(null);
  const [overlayContainer, setOverlayContainer] = useState<HTMLElement | null>(null);
  const latest = useRef(options);
  latest.current = options;
  const syncOverlayRef = useRef<((forceHide?: boolean) => void) | null>(null);

  useEffect(() => {
    syncOverlayRef.current?.();
  }, [overlayActive]);

  useEffect(() => {
    const host = getBrowserViewHost();
    if (!host || !targetId) return;
    let stopped = false;
    let frame = 0;
    let shown = "";
    let confirmedShown = false;
    let occluded = false;
    let covering = false;
    let checkedAt = 0;
    let overlayShown = false;
    let overlayDenied = false;
    let overlayReopenAfter = 0;
    let popup: Window | null = null;
    let disposePopupDoc: (() => void) | null = null;

    const closePopup = () => {
      disposePopupDoc?.();
      disposePopupDoc = null;
      const current = popup;
      popup = null;
      if (current && !current.closed) {
        try {
          current.close();
        } catch {
          // ignore
        }
      }
      if (!stopped) setOverlayContainer(null);
    };

    const ensureOverlayPopup = (): boolean => {
      const windowName = host.overlayWindowName;
      if (!windowName || overlayDenied) return false;
      if (popup && !popup.closed) return true;
      const nowMs = Date.now();
      if (popup?.closed) {
        disposePopupDoc?.();
        disposePopupDoc = null;
        popup = null;
        setOverlayContainer(null);
        overlayShown = false;
        if (nowMs < overlayReopenAfter) return false;
      }
      if (nowMs < overlayReopenAfter) return false;
      let opened: Window | null = null;
      try {
        opened = window.open("about:blank", windowName);
      } catch {
        overlayDenied = true;
        return false;
      }
      if (!opened || opened.closed) {
        overlayDenied = true;
        return false;
      }
      try {
        const prepared = prepareOverlayDocument(opened.document, document);
        popup = opened;
        disposePopupDoc = prepared.dispose;
        overlayReopenAfter = nowMs + OVERLAY_REOPEN_COOLDOWN_MS;
        setOverlayContainer(prepared.root);
        return true;
      } catch {
        overlayDenied = true;
        try {
          opened.close();
        } catch {
          // ignore
        }
        return false;
      }
    };

    const syncOverlayVisibility = (forceHide = false) => {
      if (!host.overlayWindowName) return;
      if (popup?.closed) {
        disposePopupDoc?.();
        disposePopupDoc = null;
        popup = null;
        if (!stopped) setOverlayContainer(null);
      }
      const active = Boolean(latest.current.overlayActive);
      const wantVisible =
        !forceHide &&
        !stopped &&
        !occluded &&
        confirmedShown &&
        active &&
        Boolean(popup && !popup.closed);
      if (wantVisible === overlayShown) return;
      overlayShown = wantVisible;
      void host.browserView({ type: "overlay", visible: wantVisible }).catch(() => {
        if (overlayShown === wantVisible) overlayShown = false;
      });
    };
    syncOverlayRef.current = syncOverlayVisibility;

    const hide = () => {
      syncOverlayVisibility(true);
      if (!shown) return;
      shown = "";
      confirmedShown = false;
      void host.browserView({ type: "hide" }).catch(() => {});
    };

    const onPageHide = () => {
      syncOverlayVisibility(true);
      closePopup();
    };
    window.addEventListener("pagehide", onPageHide);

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
        syncOverlayVisibility(true);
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
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const key = `${rect.x},${rect.y},${rect.width},${rect.height}@${dpr}`;
      if (key !== shown) {
        shown = key;
        confirmedShown = false;
        void host
          .browserView({ type: "show", targetId, bounds: rect })
          .then((ok) => {
            if (stopped) return;
            // The host may not know the target yet; try again on the next frame.
            if (ok !== true) {
              if (shown === key) {
                shown = "";
                confirmedShown = false;
                syncOverlayVisibility(true);
              }
              return;
            }
            if (shown === key) {
              confirmedShown = true;
              if (latest.current.overlayActive) {
                ensureOverlayPopup();
              }
              syncOverlayVisibility();
            }
          })
          .catch(() => {
            if (shown === key) {
              shown = "";
              confirmedShown = false;
            }
          });
        return;
      }
      if (confirmedShown && latest.current.overlayActive) {
        ensureOverlayPopup();
      }
      syncOverlayVisibility();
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
      syncOverlayRef.current = null;
      window.removeEventListener("pagehide", onPageHide);
      cancelAnimationFrame(frame);
      unsubscribe();
      hide();
      closePopup();
      setOverlayContainer(null);
      setStill(null);
    };
  }, [targetId, stageRef]);

  return { still, overlayContainer };
}
