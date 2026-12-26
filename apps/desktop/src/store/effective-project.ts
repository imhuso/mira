import type { SessionSummary } from "./session/types.ts";
import {
  resolvePreferredProject,
  useProjectsStore,
  type Project,
} from "./projects-store.ts";
import { useSessionStore } from "./session-store.ts";

/**
 * The secretary is a global assistant: while its session is in view no panel may
 * read or act on the sidebar's project selection. The selection itself stays in
 * `useProjectsStore`, so leaving the secretary view restores it untouched.
 */
export function isSecretaryViewActive(
  sessions: readonly SessionSummary[],
  activeSessionId: string | null,
): boolean {
  if (!activeSessionId) return false;
  return (
    sessions.find((s) => s.id === activeSessionId)?.metadata?.role ===
    "secretary"
  );
}

export function useIsSecretaryView(): boolean {
  return useSessionStore((s) =>
    isSecretaryViewActive(s.sessions, s.activeSessionId),
  );
}

/** The selected project, or `null` while the secretary view is active. */
export function useEffectiveActiveProject(): Project | null {
  const secretary = useIsSecretaryView();
  return useProjectsStore((s) =>
    secretary
      ? null
      : (s.projects.find((p) => p.id === s.activeProjectId) ?? null),
  );
}

/** Path of the preferred project (falls back to the latest opened); `null` in the secretary view. */
export function useEffectivePreferredProjectPath(): string | null {
  const secretary = useIsSecretaryView();
  return useProjectsStore((s) =>
    secretary
      ? null
      : (resolvePreferredProject(s.projects, s.activeProjectId)?.path ?? null),
  );
}

/**
 * Imperative counterpart of `resolvePreferredProject` for one-shot actions (shell
 * runs, open-in-terminal): no project context while the secretary is in view.
 */
export function getEffectivePreferredProject(): Project | null {
  const { sessions, activeSessionId } = useSessionStore.getState();
  if (isSecretaryViewActive(sessions, activeSessionId)) return null;
  const { projects, activeProjectId } = useProjectsStore.getState();
  return resolvePreferredProject(projects, activeProjectId);
}
