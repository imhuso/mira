import { useState } from "react";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { resolveNewChatWorktree } from "../store/session/stream-reducers.ts";

export interface WorktreeMode {
  readonly projectPath: string;
  readonly isNewChat: boolean;
  /** The worktree the session works in, once it exists. */
  readonly createdPath: string | undefined;
  readonly createdBranch: string | undefined;
  readonly enabled: boolean;
  readonly locked: boolean;
  /** Why the mode cannot change right now, as a translation key. */
  readonly lockedHint: string | undefined;
  readonly toggling: boolean;
  readonly setEnabled: (next: boolean) => Promise<void>;
}

/** Worktree state and toggle for the active session, or for the new chat when none is active. */
export function useWorktreeMode(cwdPath: string): WorktreeMode {
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  /** Set while an agent's session is open: worktree mode belongs to its lead. */
  const leadSession = useSessionStore((s) => {
    let cur = activeSession;
    for (let depth = 0; cur?.parentSessionId && depth < 8; depth++) {
      cur = s.sessionsById[cur.parentSessionId];
    }
    return cur === activeSession ? undefined : cur;
  });
  const activeProjectPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path,
  );
  const projectPath = activeProjectPath ?? activeSession?.projectCwd ?? cwdPath;
  const newChatEnabled = useSessionStore(
    (s) => resolveNewChatWorktree(s, projectPath) ?? false,
  );
  const setWorktreeMode = useSessionStore((s) => s.setWorktreeMode);
  const [toggling, setToggling] = useState(false);

  const inherited =
    leadSession?.worktree?.path &&
    activeSession &&
    pathKey(leadSession.worktree.path) === pathKey(activeSession.cwd)
      ? leadSession.worktree
      : undefined;
  const createdWorktree = activeSession?.worktree?.path ? activeSession.worktree : inherited;
  const createdPath = createdWorktree?.path;
  const enabled = activeSession
    ? Boolean(activeSession.worktree?.enabled || createdPath)
    : newChatEnabled;
  const lockedHint = createdPath
    ? "branchChip.worktreeIsolatedHint"
    : activeSession?.parentSessionId
      ? "branchChip.worktreeAgentSessionHint"
      : activeSession?.status === "running"
        ? "branchChip.worktreeRunningHint"
        : activeSession?.activity?.state === "waiting_agents" ||
            activeSession?.waitingAgentNames?.length
          ? "branchChip.worktreeAgentsRunningHint"
          : undefined;
  const locked = lockedHint !== undefined;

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
    createdBranch: createdWorktree?.branch,
    enabled,
    locked,
    lockedHint,
    toggling,
    setEnabled,
  };
}
