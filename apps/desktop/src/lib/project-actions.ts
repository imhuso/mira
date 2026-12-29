import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import {
  resolvePreferredProject,
  useProjectsStore,
  type Project,
} from "../store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import type { SessionSummary } from "../store/session/types.ts";
import { takeOverThreadSettings } from "./new-thread-settings.ts";
import { classifyDroppedPaths } from "./attachment-client.ts";
import {
  requestComposerAttachPaths,
  requestComposerFocus,
} from "./composer-focus.ts";
import { requestPathInput } from "./path-prompt.ts";
import { invoke, isDesktopShell } from "./shell/index.ts";

export type ProjectHeaderClickAction = "collapse" | "expand" | "enter";

/**
 * Resolves the action for clicking a project header in the sidebar:
 * - Expanded project: always collapses immediately on the first click, even when inactive.
 * - Collapsed active project: expands immediately without resetting the active thread.
 * - Collapsed inactive project: enters the project (activates, expands, and opens a draft thread).
 */
export function resolveProjectHeaderClickAction(input: {
  readonly collapsed: boolean;
  readonly isActive: boolean;
}): ProjectHeaderClickAction {
  if (!input.collapsed) return "collapse";
  return input.isActive ? "expand" : "enter";
}

/**
 * Makes `project` current and opens a fresh unpersisted draft thread in it with the input
 * focused. Actual `session.create` is deferred until the user
 * sends the first message, preventing empty "New thread" entries from accumulating.
 */
export async function startThreadInProject(project: Project): Promise<void> {
  usePluginAppsStore.getState().closePage();
  const projects = useProjectsStore.getState();
  projects.setActiveProject(project.id);
  if (project.collapsed) projects.toggleProjectCollapsed(project.id);
  useSessionStore.getState().startNewThread(project.path);
  requestComposerFocus();
}

/**
 * Opens a draft that takes over `session`'s project, model, thinking level and permission mode.
 * Nothing is created until the first message is sent.
 */
export function startThreadWithSameSettings(session: SessionSummary): void {
  const settings = takeOverThreadSettings(session);
  void startThreadInProject(useProjectsStore.getState().addProject(settings.cwd));
  useSessionStore.setState({
    selectedModel: settings.model,
    pendingThinkingLevel: settings.thinkingLevel,
    pendingPermissionMode: settings.permissionMode,
  });
}

/**
 * Primary "New session" entry point (`⌘N`, sidebar primary nav, collapsed topbar, command palette, tray):
 * reuses the active / most recently used project directory, or opens the folder picker when no project exists yet.
 */
export async function startNewSession(): Promise<void> {
  const { projects, activeProjectId } = useProjectsStore.getState();
  const target = resolvePreferredProject(projects, activeProjectId);
  if (target) {
    await startThreadInProject(target);
  } else {
    await openProjectFolder();
  }
}

/**
 * Returns from an active session back to the new-session page without prompting
 * for a folder picker if no project is registered yet (used by Cmd/Ctrl+W).
 */
export async function returnToNewSessionPage(): Promise<void> {
  const { projects, activeProjectId } = useProjectsStore.getState();
  const target = resolvePreferredProject(projects, activeProjectId);
  if (target) {
    await startThreadInProject(target);
    return;
  }
  usePluginAppsStore.getState().closePage();
  useSessionStore.getState().startNewThread();
  requestComposerFocus();
}

/** Adds (or re-activates) the folder at `path` as a project, then starts a thread in it. */
export async function enterProjectFolder(path: string): Promise<void> {
  const project = useProjectsStore.getState().addProject(path);
  await startThreadInProject(project);
}

/**
 * "Open folder": native folder picker in the desktop shell. The remote shell (iPhone /
 * browser) has no picker for the Mac's disk, so it asks for a path in-app.
 */
export async function openProjectFolder(): Promise<void> {
  let path: string | null;
  if (isDesktopShell()) {
    path = await invoke<string | null>("pick_project_folder");
  } else {
    path = await requestPathInput("home.pathPrompt");
  }
  if (path) await enterProjectFolder(path);
}

/**
 * Desktop shell drag-drop handler:
 * - Directories are added as projects (and the last dropped directory becomes active).
 * - Files dropped when an active project exists are routed to Composer (images attach as
 *   visual thumbnails; regular files insert `@path` references).
 */
export async function addDroppedFolders(paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const { directories, files } = await classifyDroppedPaths(paths);
  const lastDir = directories.at(-1);
  if (lastDir) {
    const { addProject } = useProjectsStore.getState();
    for (const dir of directories.slice(0, -1)) addProject(dir);
    await enterProjectFolder(lastDir);
  }
  if (files.length > 0) {
    const { projects, activeProjectId } = useProjectsStore.getState();
    if (projects.some((p) => p.id === activeProjectId)) {
      requestComposerAttachPaths(files);
      requestComposerFocus();
    }
  }
}

export interface WorkspaceCleanupPreview {
  readonly path: string;
  readonly sessionCount: number;
  readonly runningSessionCount: number;
  readonly scheduleCount: number;
  readonly worktreeCount: number;
  readonly worktreePaths: readonly string[];
  readonly hasProjectConfig: boolean;
}

export async function fetchWorkspaceCleanupPreview(
  targetPath: string,
): Promise<WorkspaceCleanupPreview | null> {
  if (useSessionStore.getState().connectionState !== "connected") {
    return null;
  }
  try {
    return await getCoreClient().query<
      { target: string },
      WorkspaceCleanupPreview
    >({
      name: "workspace.cleanupPreview",
      params: { target: targetPath },
    });
  } catch {
    return null;
  }
}

/** Desktop shell only: reveals `path` in Finder / the platform file manager. */
export async function revealInFileManager(path: string): Promise<void> {
  if (!isDesktopShell()) return;
  await invoke("reveal_path", { path });
}

/**
 * Opens an external `http://`, `https://`, or `mailto:` URL in the system default browser.
 * Uses the desktop shell first, falls back to Core `ui.openExternal` RPC,
 * and falls back to `window.open` in browser preview.
 */
export async function openExternalUrl(rawUrl: string): Promise<void> {
  const trimmed = rawUrl.trim();
  if (!trimmed || !/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return;
  if (isDesktopShell()) {
    try {
      await invoke("open_external_url", { url: trimmed });
      return;
    } catch {
      // Fall back to Core RPC if native command is not yet compiled into the running binary.
    }
    try {
      await getCoreClient().dispatch({
        name: "ui.openExternal",
        payload: { url: trimmed },
      });
      return;
    } catch {
      // Fall back to window.open below.
    }
  }
  if (typeof window !== "undefined") {
    window.open(trimmed, "_blank", "noopener,noreferrer");
  }
}
