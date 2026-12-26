const STORAGE_KEY = "mira.sidebar.pinnedCollapsed";

/** Whether the sidebar's pinned section is collapsed (view state of this window only). */
export function readPinnedSectionCollapsed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writePinnedSectionCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Storage can be unavailable; the section then simply starts expanded.
  }
}
