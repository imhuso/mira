import { useState } from "react";
import { useProjectsStore } from "../store/projects-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { resolveNewChatWorktree } from "../store/session/stream-reducers.ts";

/** Worktree state and toggle for the active session, or for the new chat when none is active. */
export function useWorktreeMode(cwdPath: string) {
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const activeProjectPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path,
  );
  const projectPath = activeProjectPath ?? activeSession?.projectCwd ?? cwdPath;
  const newChatEnabled = useSessionStore(
    (s) => resolveNewChatWorktree(s, projectPath) ?? false,
  );
  const setWorktreeMode = useSessionStore((s) => s.setWorktreeMode);
  const [toggling, setToggling] = useState(false);

  const createdPath = activeSession?.worktree?.path;
  const enabled = activeSession
    ? Boolean(activeSession.worktree?.enabled || createdPath)
    : newChatEnabled;
  /** The worktree exists or a turn is running, so the mode can no longer change. */
  const locked = Boolean(createdPath || activeSession?.status === "running");

  const setEnabled = async (next: boolean): Promise<void> => {
    if (toggling || locked) return;
    setToggling(true);
    try {
      await setWorktreeMode(next, projectPath);
    } finally {
      setToggling(false);
    }
  };

  return {
    projectPath,
    isNewChat: !activeSession,
    createdPath,
    enabled,
    locked,
    toggling,
    setEnabled,
  };
}
