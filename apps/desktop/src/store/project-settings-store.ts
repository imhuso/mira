import { create } from "zustand";

export type ProjectConfigTab =
  | "instructions"
  | "defaultModels"
  | "roles"
  | "team"
  | "tools"
  | "skills"
  | "mcp"
  | "memory"
  | "automation"
  | "changeGate"
  | "worktree";

export interface ProjectConfigTarget {
  readonly projectName: string;
  readonly projectPath: string;
}

export interface ProjectSettingsState {
  readonly open: boolean;
  readonly target: ProjectConfigTarget | null;
  readonly activeTab: ProjectConfigTab;
  /** Opened for a specific tab: compact layouts skip the category list. */
  readonly landOnTab: boolean;
  readonly openProjectSettings: (
    target: ProjectConfigTarget,
    tab?: ProjectConfigTab,
  ) => void;
  readonly setActiveTab: (tab: ProjectConfigTab) => void;
  readonly closeProjectSettings: () => void;
}

export const useProjectSettingsStore = create<ProjectSettingsState>((set) => ({
  open: false,
  target: null,
  activeTab: "instructions",
  landOnTab: false,
  openProjectSettings(target, tab) {
    set({
      open: true,
      target,
      activeTab: tab ?? "instructions",
      landOnTab: tab !== undefined,
    });
  },
  setActiveTab(tab) {
    set({ activeTab: tab });
  },
  closeProjectSettings() {
    set({ open: false });
  },
}));
