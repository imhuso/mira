import { describe, expect, it, vi } from "vitest";
import { PROJECT_VISIBLE_SESSIONS_LIMIT } from "../src/lib/project-status.ts";
import {
  canRevealSessionInSidebar,
  onRevealSessionInSidebarRequest,
  requestRevealSessionInSidebar,
  resolveSidebarRevealPlan,
  scrollElementIntoContainerCenter,
} from "../src/lib/sidebar-reveal.ts";
import { useProjectsStore, type Project } from "../src/store/projects-store.ts";
import type { SessionSummary } from "../src/store/session-store.ts";

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? "proj-a",
    path: overrides.path ?? "/repo/a",
    name: overrides.name ?? "repo-a",
    collapsed: overrides.collapsed ?? false,
    addedAt: overrides.addedAt ?? 1,
    openedAt: overrides.openedAt ?? 1,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: overrides.id ?? "sess-1",
    runtimeId: overrides.runtimeId ?? "pi",
    cwd: overrides.cwd ?? "/repo/a",
    status: overrides.status ?? "idle",
    createdAt: overrides.createdAt ?? 100,
    ...overrides,
  };
}

describe("sidebar-reveal", () => {
  it("rejects null, draft, archived, or unmaterialized empty sessions", () => {
    const projects = [makeProject()];
    const active = makeSession({ id: "sess-visible", title: "Visible thread" });
    const archived = makeSession({
      id: "sess-archived",
      title: "Archived thread",
      archived: true,
    });
    const emptyNoTitle = makeSession({ id: "sess-empty" });

    expect(
      canRevealSessionInSidebar({
        targetSessionId: null,
        sessions: [active],
        projects,
        sessionTitles: {},
        hasMessagesBySession: {},
      }),
    ).toBe(false);

    expect(
      canRevealSessionInSidebar({
        targetSessionId: "draft:123",
        sessions: [active],
        projects,
        sessionTitles: {},
        hasMessagesBySession: {},
      }),
    ).toBe(false);

    expect(
      canRevealSessionInSidebar({
        targetSessionId: "sess-archived",
        sessions: [archived],
        projects,
        sessionTitles: {},
        hasMessagesBySession: {},
      }),
    ).toBe(false);

    expect(
      canRevealSessionInSidebar({
        targetSessionId: "sess-empty",
        sessions: [emptyNoTitle],
        projects,
        sessionTitles: {},
        hasMessagesBySession: {},
      }),
    ).toBe(false);

    expect(
      canRevealSessionInSidebar({
        targetSessionId: "sess-visible",
        sessions: [active],
        projects,
        sessionTitles: {},
        hasMessagesBySession: {},
      }),
    ).toBe(true);
  });

  it("plans sidebar, collapsed project, and needs-user filter expansions when needed", () => {
    const projects = [
      makeProject({ id: "proj-a", path: "/repo/a", collapsed: true }),
    ];
    const idleSession = makeSession({
      id: "sess-idle",
      cwd: "/repo/a",
      title: "Idle session",
    });
    const waitingSession = makeSession({
      id: "sess-waiting",
      cwd: "/repo/a",
      title: "Waiting session",
    });

    const planForIdle = resolveSidebarRevealPlan({
      targetSessionId: "sess-idle",
      sessions: [idleSession, waitingSession],
      projects,
      sessionTitles: {},
      hasMessagesBySession: {},
      waitingSessionIds: new Set(["sess-waiting"]),
      needsUserOnly: true,
      sidebarCollapsed: true,
    });

    expect(planForIdle).toEqual({
      projectId: "proj-a",
      projectPath: "/repo/a",
      rootSessionId: "sess-idle",
      childSessionId: null,
      targetRowSessionId: "sess-idle",
      expandSidebar: true,
      inPinnedSection: false,
      expandProjectId: "proj-a",
      clearNeedsUserFilter: true,
      needsOverflowExpand: false,
    });

    const planForWaiting = resolveSidebarRevealPlan({
      targetSessionId: "sess-waiting",
      sessions: [idleSession, waitingSession],
      projects: [makeProject({ id: "proj-a", path: "/repo/a", collapsed: false })],
      sessionTitles: {},
      hasMessagesBySession: {},
      waitingSessionIds: new Set(["sess-waiting"]),
      needsUserOnly: true,
      sidebarCollapsed: false,
    });

    expect(planForWaiting?.expandSidebar).toBe(false);
    expect(planForWaiting?.expandProjectId).toBeNull();
    expect(planForWaiting?.clearNeedsUserFilter).toBe(false);
  });

  it("detects overflow 'Show more' expansion for older completed sessions beyond 20", () => {
    const projects = [makeProject({ id: "proj-a", path: "/repo/a" })];
    const total = PROJECT_VISIBLE_SESSIONS_LIMIT + 5;
    const sessions = Array.from({ length: total }, (_, idx) =>
      makeSession({
        id: `sess-${idx + 1}`,
        cwd: "/repo/a",
        title: `Thread ${idx + 1}`,
        createdAt: 1000 - idx,
      }),
    );

    const oldestId = `sess-${total}`;
    const newestId = "sess-1";

    const oldestPlan = resolveSidebarRevealPlan({
      targetSessionId: oldestId,
      sessions,
      projects,
      sessionTitles: {},
      hasMessagesBySession: {},
    });
    expect(oldestPlan?.needsOverflowExpand).toBe(true);

    const newestPlan = resolveSidebarRevealPlan({
      targetSessionId: newestId,
      sessions,
      projects,
      sessionTitles: {},
      hasMessagesBySession: {},
    });
    expect(newestPlan?.needsOverflowExpand).toBe(false);
  });

  it("resolves child subagent sessions to their root project and marks childSessionId", () => {
    const projects = [makeProject({ id: "proj-main", path: "/repo/main" })];
    const root = makeSession({
      id: "root-1",
      cwd: "/repo/main",
      title: "Root task",
    });
    const child = makeSession({
      id: "child-1",
      parentSessionId: "root-1",
      cwd: "/tmp/mira-worktrees/repo-main/agent-1",
      title: "Coder subagent",
    });

    const plan = resolveSidebarRevealPlan({
      targetSessionId: "child-1",
      sessions: [root, child],
      projects,
      sessionTitles: {},
      hasMessagesBySession: { "child-1": true },
    });

    expect(plan).toEqual({
      projectId: "proj-main",
      projectPath: "/repo/main",
      rootSessionId: "root-1",
      childSessionId: "child-1",
      targetRowSessionId: "child-1",
      expandSidebar: false,
      inPinnedSection: false,
      expandProjectId: null,
      clearNeedsUserFilter: false,
      needsOverflowExpand: false,
    });
  });

  it("scrolls only the sidebar container and clamps within scroll bounds", () => {
    const scrollTo = vi.fn();
    const container = {
      scrollTop: 120,
      clientHeight: 300,
      scrollHeight: 1000,
      getBoundingClientRect: () => ({ top: 50 }) as DOMRect,
      scrollTo,
    } as unknown as HTMLElement;

    const middleRow = {
      getBoundingClientRect: () => ({ top: 410, height: 32 }) as DOMRect,
    } as unknown as HTMLElement;

    scrollElementIntoContainerCenter(container, middleRow, "smooth");
    // offsetWithinContainer = (410 - 50) + 120 = 480
    // desiredTop = 480 - 150 + 16 = 346
    expect(scrollTo).toHaveBeenCalledWith({ top: 346, behavior: "smooth" });

    const nearBottomRow = {
      getBoundingClientRect: () => ({ top: 920, height: 32 }) as DOMRect,
    } as unknown as HTMLElement;
    scrollElementIntoContainerCenter(container, nearBottomRow, "auto");
    // maxScrollTop = 1000 - 300 = 700
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 700, behavior: "auto" });
  });

  it("publishes and unsubscribes reveal requests cleanly", () => {
    const received: Array<string | undefined> = [];
    const unsubscribe = onRevealSessionInSidebarRequest((sid) => {
      received.push(sid);
    });

    requestRevealSessionInSidebar("sess-42");
    requestRevealSessionInSidebar();
    unsubscribe();
    requestRevealSessionInSidebar("sess-99");

    expect(received).toEqual(["sess-42", undefined]);
  });

  it("updates project collapsed state deterministically via setProjectCollapsed", () => {
    const added = useProjectsStore
      .getState()
      .addProject("/tmp/test-reveal-proj", "reveal-proj");
    useProjectsStore.getState().setProjectCollapsed(added.id, true);
    expect(
      useProjectsStore.getState().projects.find((p) => p.id === added.id)
        ?.collapsed,
    ).toBe(true);

    useProjectsStore.getState().setProjectCollapsed(added.id, false);
    expect(
      useProjectsStore.getState().projects.find((p) => p.id === added.id)
        ?.collapsed,
    ).toBe(false);

    void useProjectsStore.getState().removeProject(added.id);
  });
});
