import { useCallback, useEffect, useRef } from "react";
import { useBrowserStore } from "../store/browser-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { pendingSiteApproval } from "./approval-display.ts";

/**
 * Opens the browser panel when the foreground session waits for a site approval, and again on
 * returning to a session whose agent still drives a tab. Closing the panel in a session stops
 * automatic opening there until the user opens it again.
 */
export function useBrowserPanelAutoOpen({
  activeSessionId,
  enabled,
  panelOpen,
}: {
  readonly activeSessionId: string | null;
  /** False where the panel would cover the conversation; only the attention dot shows there. */
  readonly enabled: boolean;
  /** `null` while the app itself owns the panel state, as in an empty session. */
  readonly panelOpen: boolean | null;
}): () => boolean {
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

  return useCallback(
    () => Boolean(activeSessionId && dismissedRef.current.has(activeSessionId)),
    [activeSessionId],
  );
}
