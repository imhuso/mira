/**
 * Defensive guard against orphaned `document.body.style.pointerEvents = "none"`
 * left behind by interleaved modal/menu/popover teardown.
 */

const ACTIVE_OVERLAY_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[data-radix-menu-content][data-state="open"]',
  '[data-radix-popper-content-wrapper] [data-state="open"]',
].join(", ");

export function hasOpenModalOverlay(doc: Document): boolean {
  return doc.querySelector(ACTIVE_OVERLAY_SELECTOR) !== null;
}

/**
 * Restores `document.body.style.pointerEvents` to `""` when it is stuck at
 * `"none"` and no open dialog/menu/popover overlay is currently mounted.
 */
export function restoreBodyPointerEventsIfIdle(doc: Document): boolean {
  if (!doc.body) return false;
  if (doc.body.style.pointerEvents !== "none") return false;
  if (hasOpenModalOverlay(doc)) return false;
  doc.body.style.pointerEvents = "";
  return true;
}

export function installBodyPointerEventsGuard(
  doc: Document = document,
  debounceMs = 60,
): () => void {
  if (typeof MutationObserver === "undefined" || !doc.body) {
    return () => {};
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const scheduleCheck = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      restoreBodyPointerEventsIfIdle(doc);
    }, debounceMs);
  };

  const observer = new MutationObserver(() => {
    if (doc.body.style.pointerEvents === "none") {
      scheduleCheck();
    }
  });
  observer.observe(doc.body, {
    attributes: true,
    attributeFilter: ["style", "data-state"],
    childList: true,
    subtree: true,
  });

  const onUserActivity = () => {
    if (doc.body.style.pointerEvents === "none") {
      restoreBodyPointerEventsIfIdle(doc);
    }
  };
  doc.addEventListener("pointerdown", onUserActivity, true);
  doc.addEventListener("keydown", onUserActivity, true);

  return () => {
    if (timer !== null) clearTimeout(timer);
    observer.disconnect();
    doc.removeEventListener("pointerdown", onUserActivity, true);
    doc.removeEventListener("keydown", onUserActivity, true);
  };
}
