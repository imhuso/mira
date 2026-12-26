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
  openProjectSettings(target, tab = "instructions") {
    set({ open: true, target, activeTab: tab });
  },
  setActiveTab(tab) {
    set({ activeTab: tab });
  },
  closeProjectSettings() {
    set({ open: false });
  },
}));
