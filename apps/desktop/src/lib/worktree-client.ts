import { requestPathInput } from "./path-prompt.ts";
import { getCoreClient } from "../store/session-store.ts";
import { invoke, isDesktopShell } from "./shell/index.ts";

export type WorktreePathSource = "default" | "global" | "project";

export interface GitWorktreeConfigView {
  readonly repoRoot: string;
  readonly projectName: string;
  readonly baseDir: string;
  readonly projectWorktreeDir: string;
  readonly source: WorktreePathSource;
  readonly projectOverride?: string;
  readonly globalDir: string;
  readonly defaultDir: string;
  readonly defaultUseWorktree?: boolean;
  readonly defaultUseWorktreeSource?: WorktreePathSource;
  readonly defaultUseWorktreeGlobal?: boolean;
  readonly defaultUseWorktreeProjectOverride?: boolean;
  readonly newSessionWorktree?: boolean;
}

export type WorktreeRetainReason =
  | "dirty"
  | "untracked"
  | "unpushed"
  | "running"
  | "in_use"
  | "locked"
  | "not_managed"
  | "main_checkout"
  | "broken_metadata"
  | "remove_failed";

export interface GitWorktreeEntryView {
  readonly path: string;
  readonly branch?: string;
  readonly head: string;
  readonly isMain: boolean;
  readonly locked?: boolean;
  readonly prunable?: boolean;
  readonly managed?: boolean;
  readonly orphan?: boolean;
  readonly retainReason?: WorktreeRetainReason;
}
export interface WorktreeCleanupConfigView {
  readonly onDispose: boolean;
  readonly onArchive: boolean;
  readonly archivedDays: number;
  readonly deleteBranch: boolean;
}

export interface WorktreePruneItemView {
  readonly repoRoot: string;
  readonly path: string;
  readonly branch?: string;
  readonly sessionId?: string;
  readonly managed: boolean;
  readonly orphan: boolean;
  readonly action: "removed" | "would_remove" | "retained";
  readonly branchDeleted?: boolean;
  readonly retainReason?: WorktreeRetainReason;
  readonly error?: string;
}

export interface WorktreePruneResultView {
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly removed: number;
  readonly retained: number;
  readonly prunedRepos: readonly string[];
  readonly items: readonly WorktreePruneItemView[];
}

export interface GlobalWorktreeConfigResult {
  readonly key: string;
  readonly value: string;
  readonly defaultValue: string;
  readonly customized: boolean;
}

export const FALLBACK_DEFAULT_WORKTREE_DIR = "~/.mira/worktrees";
export const WORKTREE_CONFIG_CHANGED_EVENT = "mira:worktree-config-changed";

function isFixtureMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("fixture") === "demo"
  );
}

export function sanitizeProjectSlug(name: string): string {
  return (
    name
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project"
  );
}

/** Continue a session in an existing worktree; the store follows through `session.updated`. */
export async function bindSessionWorktree(sessionId: string, path: string): Promise<void> {
  await getCoreClient().dispatch<{ sessionId: string; path: string }, unknown>({
    name: "session.bindWorktree",
    payload: { sessionId, path },
  });
}

export async function fetchGlobalWorktreeDir(): Promise<GlobalWorktreeConfigResult> {
  if (isFixtureMode()) {
    return {
      key: "worktreeDir",
      value: FALLBACK_DEFAULT_WORKTREE_DIR,
      defaultValue: FALLBACK_DEFAULT_WORKTREE_DIR,
      customized: false,
    };
  }
  const res = await getCoreClient().query<
    { key: string },
    Partial<GlobalWorktreeConfigResult>
  >({
    name: "config.get",
    params: { key: "worktreeDir" },
  });
  const value =
    typeof res?.value === "string" && res.value.trim()
      ? res.value
      : FALLBACK_DEFAULT_WORKTREE_DIR;
  const defaultValue =
    typeof res?.defaultValue === "string" && res.defaultValue.trim()
      ? res.defaultValue
      : FALLBACK_DEFAULT_WORKTREE_DIR;
  return {
    key: "worktreeDir",
    value,
    defaultValue,
    customized: Boolean(res?.customized) || value !== defaultValue,
  };
}

export async function updateGlobalWorktreeDir(
  nextValue: string,
): Promise<GlobalWorktreeConfigResult> {
  if (isFixtureMode()) {
    const trimmed = nextValue.trim() || FALLBACK_DEFAULT_WORKTREE_DIR;
    const result: GlobalWorktreeConfigResult = {
      key: "worktreeDir",
      value: trimmed,
      defaultValue: FALLBACK_DEFAULT_WORKTREE_DIR,
      customized: trimmed !== FALLBACK_DEFAULT_WORKTREE_DIR,
    };
    window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
    return result;
  }
  const res = await getCoreClient().dispatch<
    { key: string; value: string },
    GlobalWorktreeConfigResult
  >({
    name: "config.set",
    payload: { key: "worktreeDir", value: nextValue },
  });
  window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
  return res;
}

export async function fetchGlobalDefaultUseWorktree(): Promise<boolean> {
  if (isFixtureMode()) {
    return true;
  }
  const res = await getCoreClient().query<
    { key: string },
    { value?: unknown } | unknown
  >({
    name: "config.get",
    params: { key: "defaultUseWorktree" },
  });
  const raw =
    res && typeof res === "object" && "value" in res
      ? (res as { value?: unknown }).value
      : res;
  return typeof raw === "boolean" ? raw : true;
}

export async function updateGlobalDefaultUseWorktree(
  enabled: boolean,
): Promise<boolean> {
  if (isFixtureMode()) {
    window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
    return enabled;
  }
  const res = await getCoreClient().dispatch<
    { key: string; value: boolean },
    { value?: boolean }
  >({
    name: "config.set",
    payload: { key: "defaultUseWorktree", value: enabled },
  });
  window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
  return typeof res?.value === "boolean" ? res.value : enabled;
}

export type WorktreeCleanupConfigKey =
  | "worktree.cleanup.onDispose"
  | "worktree.cleanup.onArchive"
  | "worktree.cleanup.archivedDays"
  | "worktree.cleanup.deleteBranch";

export async function fetchWorktreeCleanupConfig(): Promise<WorktreeCleanupConfigView> {
  if (isFixtureMode()) {
    return {
      onDispose: true,
      onArchive: true,
      archivedDays: 7,
      deleteBranch: true,
    };
  }
  const readKey = async (key: WorktreeCleanupConfigKey): Promise<unknown> => {
    const res = await getCoreClient().query<
      { key: string },
      { value?: unknown } | unknown
    >({
      name: "config.get",
      params: { key },
    });
    return res && typeof res === "object" && "value" in res
      ? (res as { value?: unknown }).value
      : res;
  };
  const [onDispose, onArchive, archivedDays, deleteBranch] = await Promise.all([
    readKey("worktree.cleanup.onDispose"),
    readKey("worktree.cleanup.onArchive"),
    readKey("worktree.cleanup.archivedDays"),
    readKey("worktree.cleanup.deleteBranch"),
  ]);
  return {
    onDispose: typeof onDispose === "boolean" ? onDispose : true,
    onArchive: typeof onArchive === "boolean" ? onArchive : true,
    archivedDays:
      typeof archivedDays === "number" &&
      Number.isInteger(archivedDays) &&
      archivedDays >= 0
        ? archivedDays
        : 7,
    deleteBranch: typeof deleteBranch === "boolean" ? deleteBranch : true,
  };
}

export async function updateWorktreeCleanupSetting(
  key: WorktreeCleanupConfigKey,
  value: boolean | number,
): Promise<boolean | number> {
  if (isFixtureMode()) {
    return value;
  }
  const res = await getCoreClient().dispatch<
    { key: string; value: boolean | number },
    { value?: boolean | number }
  >({
    name: "config.set",
    payload: { key, value },
  });
  return res?.value !== undefined ? res.value : value;
}

export async function pruneWorktrees(options?: {
  readonly dryRun?: boolean;
  readonly project?: string;
}): Promise<WorktreePruneResultView> {
  if (isFixtureMode()) {
    return {
      dryRun: Boolean(options?.dryRun),
      scanned: 0,
      removed: 0,
      retained: 0,
      prunedRepos: [],
      items: [],
    };
  }
  return getCoreClient().dispatch<
    { dryRun?: boolean; project?: string },
    WorktreePruneResultView
  >({
    name: "git.worktree.prune",
    payload: {
      ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
      ...(options?.project ? { project: options.project } : {}),
    },
  });
}

export async function fetchProjectWorktreeConfig(
  cwd: string,
): Promise<GitWorktreeConfigView> {
  const projectName = cwd.split("/").filter(Boolean).pop() || "project";
  if (isFixtureMode()) {
    return {
      repoRoot: cwd,
      projectName,
      baseDir: FALLBACK_DEFAULT_WORKTREE_DIR,
      projectWorktreeDir: `${FALLBACK_DEFAULT_WORKTREE_DIR}/${sanitizeProjectSlug(projectName)}`,
      source: "default",
      globalDir: FALLBACK_DEFAULT_WORKTREE_DIR,
      defaultDir: FALLBACK_DEFAULT_WORKTREE_DIR,
    };
  }
  return getCoreClient().query<{ cwd: string }, GitWorktreeConfigView>({
    name: "git.worktree.config.get",
    params: { cwd },
  });
}

export async function fetchProjectWorktrees(
  cwd: string,
): Promise<readonly GitWorktreeEntryView[]> {
  if (!cwd || isFixtureMode()) {
    return [];
  }
  const res = await getCoreClient().query<
    { cwd: string },
    { readonly worktrees?: readonly GitWorktreeEntryView[] }
  >({
    name: "git.worktree.list",
    params: { cwd },
  });
  return res.worktrees ?? [];
}

export async function updateProjectWorktreeDir(
  cwd: string,
  worktreeDir: string | null,
): Promise<GitWorktreeConfigView> {
  if (isFixtureMode()) {
    const projectName = cwd.split("/").filter(Boolean).pop() || "project";
    const baseDir = worktreeDir?.trim() || FALLBACK_DEFAULT_WORKTREE_DIR;
    const res: GitWorktreeConfigView = {
      repoRoot: cwd,
      projectName,
      baseDir,
      projectWorktreeDir: `${baseDir}/${sanitizeProjectSlug(projectName)}`,
      source: worktreeDir?.trim() ? "project" : "default",
      ...(worktreeDir?.trim() ? { projectOverride: worktreeDir.trim() } : {}),
      globalDir: FALLBACK_DEFAULT_WORKTREE_DIR,
      defaultDir: FALLBACK_DEFAULT_WORKTREE_DIR,
    };
    window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
    return res;
  }
  const res = await getCoreClient().dispatch<
    { cwd: string; worktreeDir: string | null },
    GitWorktreeConfigView
  >({
    name: "git.worktree.config.set",
    payload: { cwd, worktreeDir },
  });
  window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
  return res;
}

export async function updateProjectDefaultUseWorktree(
  cwd: string,
  defaultUseWorktree: boolean | null,
): Promise<GitWorktreeConfigView> {
  if (isFixtureMode()) {
    const projectName = cwd.split("/").filter(Boolean).pop() || "project";
    const res: GitWorktreeConfigView = {
      repoRoot: cwd,
      projectName,
      baseDir: FALLBACK_DEFAULT_WORKTREE_DIR,
      projectWorktreeDir: `${FALLBACK_DEFAULT_WORKTREE_DIR}/${sanitizeProjectSlug(projectName)}`,
      source: "default",
      globalDir: FALLBACK_DEFAULT_WORKTREE_DIR,
      defaultDir: FALLBACK_DEFAULT_WORKTREE_DIR,
      defaultUseWorktree: defaultUseWorktree ?? true,
      defaultUseWorktreeSource: defaultUseWorktree === null ? "default" : "project",
      defaultUseWorktreeGlobal: true,
      ...(defaultUseWorktree !== null
        ? { defaultUseWorktreeProjectOverride: defaultUseWorktree }
        : {}),
    };
    window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
    return res;
  }
  const res = await getCoreClient().dispatch<
    { cwd: string; defaultUseWorktree: boolean | null },
    GitWorktreeConfigView
  >({
    name: "git.worktree.config.set",
    payload: { cwd, defaultUseWorktree },
  });
  window.dispatchEvent(new CustomEvent(WORKTREE_CONFIG_CHANGED_EVENT));
  return res;
}

/** Native folder picker on the desktop shell; in-app path entry on the remote shell. */
export async function pickDirectoryPath(
  promptKey = "worktreeDialog.pathPrompt",
): Promise<string | null> {
  if (isDesktopShell()) {
    return invoke<string | null>("pick_project_folder");
  }
  return requestPathInput(promptKey);
}

export async function pickFilePaths(defaultDir?: string): Promise<string[]> {
  if (isDesktopShell()) {
    return invoke<string[]>("pick_files", {
      directory: defaultDir && defaultDir !== "." ? defaultDir : null,
    });
  }
  const entered = await requestPathInput("composer.filePathPrompt");
  return entered ? [entered] : [];
}

export async function fetchWorkspaceFiles(
  cwd: string,
  limit = 600,
): Promise<readonly string[]> {
  if (!cwd) return [];
  if (isFixtureMode()) {
    return [
      "AGENTS.md",
      "apps/desktop/src/App.tsx",
      "apps/desktop/src/components/Composer.tsx",
      "docs/plugins.md",
      "docs/remote.md",
      "package.json",
    ];
  }
  const res = await getCoreClient().query<
    { cwd: string; limit?: number },
    { files: readonly string[] }
  >({
    name: "workspace.files",
    params: { cwd, limit },
  });
  return Array.isArray(res?.files) ? res.files : [];
}
