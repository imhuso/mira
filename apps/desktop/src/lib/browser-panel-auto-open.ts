import { useEffect, useRef } from "react";
import { useBrowserStore } from "../store/browser-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { pendingSiteApproval } from "./approval-display.ts";
import type { LayoutMode } from "./layout-mode.ts";

/**
 * Opens the browser panel when the foreground session's agent opens or pauses a tab, when the
 * session waits for a site approval, and again on returning to a session whose agent still
 * drives a tab. Closing the panel in a session stops automatic opening there until the user
 * opens it again.
 */
export function useBrowserPanelAutoOpen({
  activeSessionId,
  layoutMode,
  panelOpen,
}: {
  readonly activeSessionId: string | null;
  readonly layoutMode: LayoutMode;
  /** `null` while the app itself owns the panel state, as in an empty session. */
  readonly panelOpen: boolean | null;
}): void {
  // Elsewhere the panel would cover the conversation; only the attention dot shows there.
  const enabled = layoutMode === "wide";
  const autoFocusNonce = useBrowserStore((s) => s.autoFocusRequestNonce);
  const lastNonceRef = useRef(autoFocusNonce);
  const waitingId = useSessionStore((s) =>
    activeSessionId
      ? pendingSiteApproval(s.approvalsBySession[activeSessionId])?.id
      : undefined,
  );
  const dismissedRef = useRef(new Set<string>());
  const panelRef = useRef({ sessionId: activeSessionId, open: panelOpen });
  const shownSessionRef = useRef<string | null>(null);

  useEffect(() => {
    const previous = panelRef.current;
    panelRef.current = { sessionId: activeSessionId, open: panelOpen };
    // A close that comes with a session switch is the app's doing, not the user's.
    if (!activeSessionId || previous.sessionId !== activeSessionId) return;
    if (panelOpen === null || previous.open === null || previous.open === panelOpen) return;
    if (panelOpen) dismissedRef.current.delete(activeSessionId);
    else dismissedRef.current.add(activeSessionId);
  }, [activeSessionId, panelOpen]);

  useEffect(() => {
    const switched = shownSessionRef.current !== activeSessionId;
    shownSessionRef.current = activeSessionId;
    if (!enabled || !activeSessionId || dismissedRef.current.has(activeSessionId)) return;
    const store = useBrowserStore.getState();
    const tab = store.tabs.findLast(
      (t) =>
        (t.controlState === "agent" || t.controlState === "paused_auth") &&
        (t.rootSessionId === activeSessionId || t.ownerSessionId === activeSessionId),
    );
    if (waitingId || (switched && tab)) store.requestOpenBrowserInspector(tab?.id);
  }, [activeSessionId, enabled, waitingId]);

  // The foreground session's agent opened or paused a tab: show it so the user can watch.
  useEffect(() => {
    if (autoFocusNonce === lastNonceRef.current) return;
    lastNonceRef.current = autoFocusNonce;
    if (!enabled) return;
    if (activeSessionId && dismissedRef.current.has(activeSessionId)) return;
    const store = useBrowserStore.getState();
    // The panel is already on screen; the store picks the tab to show.
    if (store.inspectorVisible && store.tabs.some((t) => t.id === store.selectedTabId)) return;
    const tab = [
      ...store.tabs.filter((t) => t.id === store.selectedTabId),
      ...store.tabs.toReversed(),
    ].find(
      (t) =>
        (t.controlState === "agent" || t.controlState === "paused_auth") &&
        (!t.rootSessionId ||
          t.rootSessionId === activeSessionId ||
          t.ownerSessionId === activeSessionId),
    );
    if (tab) store.requestOpenBrowserInspector(tab.id);
  }, [autoFocusNonce, enabled, activeSessionId]);
}
