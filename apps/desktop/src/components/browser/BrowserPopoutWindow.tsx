import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useMemo } from "react";
import { isTauriEnvironment } from "../../lib/core-client.ts";
import { useBrowserStore } from "../../store/browser-store.ts";
import { useProjectsStore } from "../../store/projects-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { Toaster } from "../ui/toast.tsx";
import { TooltipProvider } from "../ui/tooltip.tsx";
import { BrowserInspectorView } from "./BrowserInspectorView.tsx";

/**
 * Standalone native OS window root (`index.html?popout=browser`) hosting the
 * detached live browser viewport outside the main Mira application window bounds.
 */
export function BrowserPopoutWindow() {
  const connect = useSessionStore((s) => s.connect);
  const setCwd = useSessionStore((s) => s.setCwd);
  const connectionState = useSessionStore((s) => s.connectionState);
  const customWsUrl = useSettingsStore((s) => s.customWsUrl);
  const defaultCwd = useSettingsStore((s) => s.defaultCwd);
  const tabs = useBrowserStore((s) => s.tabs);
  const selectedTabId = useBrowserStore((s) => s.selectedTabId);
  const selectTab = useBrowserStore((s) => s.selectTab);
  const refreshAll = useBrowserStore((s) => s.refreshAll);

  const activeTab = useMemo(
    () => tabs.find((x) => x.id === selectedTabId) ?? tabs[tabs.length - 1],
    [tabs, selectedTabId],
  );

  // Select initial tab requested via `?tabId=...` query parameter and connect to Core.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const initialTabId = params.get("tabId")?.trim();
    if (initialTabId) {
      selectTab(initialTabId);
    }
    const { projects, activeProjectId } = useProjectsStore.getState();
    setCwd(projects.find((p) => p.id === activeProjectId)?.path ?? defaultCwd);
    void connect(customWsUrl.trim() || undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Refresh tabs & profiles as soon as Core WebSocket connects.
  useEffect(() => {
    if (connectionState !== "connected") return;
    const { projects, activeProjectId } = useProjectsStore.getState();
    const cwd =
      projects.find((p) => p.id === activeProjectId)?.path ??
      useSessionStore.getState().cwd;
    void refreshAll(cwd).catch(() => {});
  }, [connectionState, refreshAll]);

  // Suppress WebView native context menu outside editable inputs and text selections.
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  // Listen for cross-window tab focus requests from the main window.
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let disposed = false;
    const unlistenPromise = listen<string>(
      "mira://browser-popout-select-tab",
      (ev) => {
        if (!disposed && typeof ev.payload === "string" && ev.payload.trim()) {
          selectTab(ev.payload.trim());
        }
      },
    );
    return () => {
      disposed = true;
      void unlistenPromise.then((fn) => fn());
    };
  }, [selectTab]);

  // Keep native OS titlebar synchronized with the active browser tab title.
  useEffect(() => {
    const nextLabel =
      activeTab?.url === "about:blank"
        ? ""
        : activeTab?.title || activeTab?.url || "";
    document.title = nextLabel ? `Mira Browser — ${nextLabel}` : "Mira Browser";
    if (isTauriEnvironment()) {
      void invoke("set_browser_popout_title", {
        title: nextLabel || null,
      }).catch(() => {});
    }
  }, [activeTab?.title, activeTab?.url]);

  return (
    <TooltipProvider delayDuration={320}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--surface-raised)] text-[var(--fg)]">
        <BrowserInspectorView visible={true} standaloneWindow={true} />
        <Toaster />
      </div>
    </TooltipProvider>
  );
}
