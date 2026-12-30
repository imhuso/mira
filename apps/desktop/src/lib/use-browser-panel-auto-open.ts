import { useEffect, useRef } from "react";
import { useBrowserStore } from "../store/browser-store.ts";
import type { LayoutMode } from "./layout-mode.ts";

export interface BrowserPanelAutoOpenOptions {
  readonly layoutMode: LayoutMode;
  readonly activeSessionId: string | null | undefined;
  readonly inspectorOpen: boolean;
  /** Must be stable across renders (e.g. a state setter wrapper). */
  readonly openInspector: () => void;
}

/**
 * Opens the right panel for browser activity and reports the panel button's attention dot.
 * Only the `wide` layout opens by itself: elsewhere the panel is a drawer or sheet that would
 * cover the conversation, including a pending approval. A user's own open request works in
 * every layout.
 */
export function useBrowserPanelAutoOpen({
  layoutMode,
  activeSessionId,
  inspectorOpen,
  openInspector,
}: BrowserPanelAutoOpenOptions) {
  const tabs = useBrowserStore((s) => s.tabs);
  const unreadIds = useBrowserStore((s) => s.unreadActivityTabIds);
  const explicitOpenNonce = useBrowserStore((s) => s.explicitOpenRequestNonce);
  const autoFocusNonce = useBrowserStore((s) => s.autoFocusRequestNonce);

  useEffect(() => {
    if (explicitOpenNonce > 0) openInspector();
  }, [explicitOpenNonce, openInspector]);

  // When the foreground session's agent opens (or pauses) a browser tab, reveal the
  // right panel on the Browser tab so the user can watch live.
  const lastAutoNonceRef = useRef(autoFocusNonce);
  useEffect(() => {
    if (autoFocusNonce === lastAutoNonceRef.current) return;
    lastAutoNonceRef.current = autoFocusNonce;
    if (layoutMode !== "wide") return;
    const store = useBrowserStore.getState();
    // The panel is already on screen; the store picks the tab to show.
    if (store.inspectorVisible && store.tabs.some((bt) => bt.id === store.selectedTabId)) return;
    const foregroundTab = [
      ...store.tabs.filter((bt) => bt.id === store.selectedTabId),
      ...store.tabs.toReversed(),
    ].find(
      (bt) =>
        (bt.controlState === "agent" || bt.controlState === "paused_auth") &&
        (!bt.rootSessionId ||
          bt.rootSessionId === activeSessionId ||
          bt.ownerSessionId === activeSessionId),
    );
    if (foregroundTab) {
      store.requestOpenBrowserInspector(foregroundTab.id);
    }
  }, [autoFocusNonce, layoutMode, activeSessionId]);

  return {
    hasBrowserAttentionDot:
      !inspectorOpen &&
      (unreadIds.length > 0 ||
        tabs.some((bt) => bt.controlState === "agent" || bt.controlState === "paused_auth")),
    browserAttentionPaused: tabs.some((bt) => bt.controlState === "paused_auth"),
  };
}
