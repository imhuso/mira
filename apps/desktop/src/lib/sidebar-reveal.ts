import {
  groupSessionsWithSubagents,
  isSessionWaitingForUser,
  partitionProjectSessionGroups,
} from "./project-status.ts";
import { isPinnedSectionSession, sortProjectSessions } from "./session-drag.ts";
import { pathKey, type Project } from "../store/projects-store.ts";
import {
  isDraftSessionId,
  isVisibleThreadSession,
  type SessionSummary,
} from "../store/session-store.ts";

export interface SidebarRevealPlan {
  readonly projectId: string;
  readonly projectPath: string;
  readonly rootSessionId: string;
  readonly childSessionId: string | null;
  /** Exact `data-sidebar-session-id` row to scroll into view and highlight. */
  readonly targetRowSessionId: string;
  readonly expandSidebar: boolean;
  /** The row lives in the pinned section, so that is what must be open (not its project). */
  readonly inPinnedSection: boolean;
  readonly expandProjectId: string | null;
  readonly clearNeedsUserFilter: boolean;
  readonly needsOverflowExpand: boolean;
}

export interface ResolveSidebarRevealInput {
  readonly targetSessionId: string | null;
  readonly sessions: readonly SessionSummary[];
  readonly projects: readonly Project[];
  readonly sessionTitles: Readonly<Record<string, string>>;
  readonly hasMessagesBySession: Readonly<Record<string, boolean>>;
  readonly waitingSessionIds?: ReadonlySet<string>;
  readonly needsUserOnly?: boolean;
  readonly sidebarCollapsed?: boolean;
}

const EMPTY_WAITING_SET: ReadonlySet<string> = new Set<string>();

function resolveRootSession(
  target: SessionSummary,
  byId: ReadonlyMap<string, SessionSummary>,
): SessionSummary | null {
  let cur: SessionSummary = target;
  const visited = new Set<string>([target.id]);
  while (cur.parentSessionId) {
    if (visited.has(cur.parentSessionId)) {
      return null;
    }
    const parent = byId.get(cur.parentSessionId);
    if (!parent) {
      return null;
    }
    visited.add(parent.id);
    cur = parent;
  }
  return cur;
}

export function canRevealSessionInSidebar(input: {
  readonly targetSessionId: string | null;
  readonly sessions: readonly SessionSummary[];
  readonly sessionsById?: Readonly<Record<string, SessionSummary>>;
  readonly projects: readonly Project[];
  readonly sessionTitles: Readonly<Record<string, string>>;
  readonly hasMessagesBySession: Readonly<Record<string, boolean>>;
  readonly waitingSessionIds?: ReadonlySet<string>;
}): boolean {
  const {
    targetSessionId,
    sessions,
    sessionsById,
    projects,
    sessionTitles,
    hasMessagesBySession,
    waitingSessionIds = EMPTY_WAITING_SET,
  } = input;

  if (!targetSessionId || isDraftSessionId(targetSessionId)) {
    return false;
  }

  const lookup = (id: string): SessionSummary | undefined => {
    if (sessionsById && id in sessionsById) {
      return sessionsById[id];
    }
    return sessions.find((s) => s.id === id);
  };

  const target = lookup(targetSessionId);
  if (!target || target.archived) {
    return false;
  }

  // Walk parent chain to root in O(depth) without building a full 1800-entry Map or sorting.
  let rootSession: SessionSummary = target;
  const visited = new Set<string>([target.id]);
  while (rootSession.parentSessionId) {
    if (visited.has(rootSession.parentSessionId)) {
      return false;
    }
    const parent = lookup(rootSession.parentSessionId);
    if (!parent) {
      return false;
    }
    visited.add(parent.id);
    rootSession = parent;
  }
  if (rootSession.archived) {
    return false;
  }

  if (
    !isVisibleThreadSession(rootSession, {
      sessionTitles,
      hasMessagesBySession,
      waitingSessionIds,
    })
  ) {
    return false;
  }

  const projectPath =
    pathKey(rootSession.projectCwd ?? rootSession.cwd) || ".";
  return projects.some(
    (p) => (pathKey(p.path) || ".") === projectPath,
  );
}

/**
 * Computes the exact sequence of sidebar state expansions needed to reveal a
 * session row in the left sidebar tree (expanding the sidebar itself, clearing
 * active-attention filtering if it hides the thread, uncollapsing the owning
 * project, opening "Show more" overflow, and expanding subagent teammates).
 */
export function resolveSidebarRevealPlan(
  input: ResolveSidebarRevealInput,
): SidebarRevealPlan | null {
  const {
    targetSessionId,
    sessions,
    projects,
    sessionTitles,
    hasMessagesBySession,
    waitingSessionIds = EMPTY_WAITING_SET,
    needsUserOnly = false,
    sidebarCollapsed = false,
  } = input;

  if (!targetSessionId || isDraftSessionId(targetSessionId)) {
    return null;
  }

  const byId = new Map<string, SessionSummary>();
  for (const s of sessions) {
    byId.set(s.id, s);
  }

  const target = byId.get(targetSessionId);
  if (!target || target.archived) {
    return null;
  }

  const rootSession = resolveRootSession(target, byId);
  if (!rootSession || rootSession.archived) {
    return null;
  }

  const visibleSessions = sessions.filter((s) =>
    isVisibleThreadSession(s, {
      sessionTitles,
      hasMessagesBySession,
      waitingSessionIds,
    }),
  );

  if (!visibleSessions.some((s) => s.id === rootSession.id)) {
    return null;
  }

  const projectPath =
    pathKey(rootSession.projectCwd ?? rootSession.cwd) || ".";
  const project = projects.find(
    (p) => (pathKey(p.path) || ".") === projectPath,
  );
  if (!project) {
    return null;
  }

  const allGroups = groupSessionsWithSubagents(visibleSessions);
  const rootGroup = allGroups.find((g) => g.session.id === rootSession.id);
  const groupNeedsUser = Boolean(
    rootGroup &&
      (isSessionWaitingForUser(rootGroup.session, waitingSessionIds) ||
        rootGroup.children.some((c) =>
          isSessionWaitingForUser(c, waitingSessionIds),
        )),
  );
  const clearNeedsUserFilter = needsUserOnly && !groupNeedsUser;

  const inPinnedSection = isPinnedSectionSession(rootSession);
  const projectListSessions = sortProjectSessions(
    visibleSessions.filter((s) => {
      if (s.archived || isPinnedSectionSession(s)) return false;
      const root = resolveRootSession(s, byId);
      if (!root || root.archived) return false;
      return (
        (pathKey(root.projectCwd ?? root.cwd) || ".") === projectPath
      );
    }),
    waitingSessionIds,
  );

  const partition = partitionProjectSessionGroups(projectListSessions, {
    waitingSessionIds,
  });
  const needsOverflowExpand = partition.groups.some(
    (g) => g.session.id === rootSession.id && g.collapsible,
  );

  const isVisibleChild = Boolean(
    target.id !== rootSession.id &&
      rootGroup?.children.slice(0, 40).some((c) => c.id === target.id),
  );
  const childSessionId = isVisibleChild ? target.id : null;

  return {
    projectId: project.id,
    projectPath,
    rootSessionId: rootSession.id,
    childSessionId,
    targetRowSessionId: childSessionId ?? rootSession.id,
    expandSidebar: sidebarCollapsed,
    inPinnedSection,
    expandProjectId: project.collapsed && !inPinnedSection ? project.id : null,
    clearNeedsUserFilter,
    needsOverflowExpand,
  };
}

/**
 * Scrolls `container` vertically so `target` sits near its vertical center
 * without ever scrolling outer viewport/window ancestors.
 */
export function scrollElementIntoContainerCenter(
  container: HTMLElement,
  target: HTMLElement,
  behavior: ScrollBehavior = "smooth",
): void {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const offsetWithinContainer =
    targetRect.top - containerRect.top + container.scrollTop;
  const desiredTop =
    offsetWithinContainer - container.clientHeight / 2 + targetRect.height / 2;
  const maxScrollTop = Math.max(
    0,
    container.scrollHeight - container.clientHeight,
  );
  const clampedTop = Math.max(0, Math.min(maxScrollTop, desiredTop));
  container.scrollTo({ top: clampedTop, behavior });
}

const revealListeners = new Set<(sessionId?: string) => void>();

export function requestRevealSessionInSidebar(sessionId?: string): void {
  for (const listener of revealListeners) {
    listener(sessionId);
  }
}

export function onRevealSessionInSidebarRequest(
  listener: (sessionId?: string) => void,
): () => void {
  revealListeners.add(listener);
  return () => {
    revealListeners.delete(listener);
  };
}
