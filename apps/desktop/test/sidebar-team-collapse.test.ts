// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { ProjectSection } from "../src/components/sidebar/ProjectSection.tsx";
import { SessionRow } from "../src/components/sidebar/SessionRow.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useAgentHubStore } from "../src/store/agent-hub-store.ts";
import type { Project } from "../src/store/projects-store.ts";
import { useSessionStore, type SessionSummary } from "../src/store/session-store.ts";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: overrides.id ?? "s-1",
    runtimeId: overrides.runtimeId ?? "pi",
    cwd: overrides.cwd ?? "/repo/mira",
    status: overrides.status ?? "idle",
    createdAt: overrides.createdAt ?? 100,
    ...overrides,
  };
}

const sampleProject: Project = {
  id: "proj-mira",
  path: "/repo/mira",
  name: "mira",
  collapsed: false,
  addedAt: 1,
  openedAt: 1,
};

describe("sidebar project path tooltip", () => {
  it("shows the full path when a short-named project title gets keyboard focus", () => {
    const noop = () => {};
    render(
      createElement(
        TooltipProvider,
        null,
        createElement(ProjectSection, {
          project: sampleProject,
          sessions: [],
          waitingSessionIds: new Set<string>(),
          isActiveProject: false,
          activeSessionId: null,
          sessionTitles: {},
          connected: true,
          canMoveUp: false,
          canMoveDown: false,
          showMoveActions: false,
          isDragged: false,
          showDropBefore: false,
          showDropAfter: false,
          sectionRef: noop,
          onSelectProject: noop,
          onToggleCollapse: noop,
          onMoveUp: noop,
          onMoveDown: noop,
          onNewSession: noop,
          onConfigureProject: noop,
          onConfigureWorktree: noop,
          onRenameProject: noop,
          onTogglePinProject: noop,
          onRemoveProject: noop,
          onSelectSession: noop,
          onRenameSession: noop,
          onTogglePinSession: noop,
          onStopSession: noop,
          onStopSessionAll: noop,
          onArchiveSession: noop,
          onArchiveOtherSessions: noop,
          onDisposeSession: noop,
          onSessionPointerDown: noop,
          draggedSessionId: null,
        }),
      ),
    );
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => screen.getByText("mira").closest("button")!.focus());
    expect(screen.getByRole("tooltip").textContent).toBe(sampleProject.path);
    cleanup();
  });
});

describe("sidebar team mode badge & default-collapsed subagents", () => {
  it("renders no team marker for plain sessions, static badge for team mode without subagents, and inline toggle pill when subagents exist", () => {
    useSessionStore.setState({ runtimeId: "pi", runtimes: [] });

    const plainHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionRow, {
          session: makeSession({ id: "s-plain", title: "Plain thread" }),
          title: "Plain thread",
          active: false,
          needsApproval: false,
          onSelect: () => {},
          onRename: () => {},
          onTogglePin: () => {},
          onArchive: () => {},
          onDispose: () => {},
        }),
      ),
    );
    expect(plainHtml).not.toContain("data-session-team-badge");
    expect(plainHtml).not.toContain("data-session-subagents-toggle");

    const teamOnlyHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionRow, {
          session: makeSession({
            id: "s-team",
            title: "Team lead thread",
            teamMode: true,
          }),
          title: "Team lead thread",
          active: false,
          needsApproval: false,
          isTeamMode: true,
          subagentCount: 0,
          onSelect: () => {},
          onRename: () => {},
          onTogglePin: () => {},
          onArchive: () => {},
          onDispose: () => {},
        }),
      ),
    );
    expect(teamOnlyHtml).toContain('data-session-team-badge="true"');
    expect(teamOnlyHtml).toContain("lucide-users");
    expect(teamOnlyHtml).not.toContain("data-session-subagents-toggle");

    const withSubagentsHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionRow, {
          session: makeSession({
            id: "s-team-subs",
            title: "Parallel refactor",
            teamMode: true,
          }),
          title: "Parallel refactor",
          active: false,
          needsApproval: false,
          isTeamMode: true,
          subagentCount: 3,
          subagentsExpanded: false,
          onToggleSubagents: () => {},
          onSelect: () => {},
          onRename: () => {},
          onTogglePin: () => {},
          onArchive: () => {},
          onDispose: () => {},
        }),
      ),
    );
    expect(withSubagentsHtml).toContain('data-session-subagents-toggle="true"');
    expect(withSubagentsHtml).toContain('aria-expanded="false"');
    expect(withSubagentsHtml).toContain(">3<");
    expect(withSubagentsHtml).not.toContain("data-session-team-badge");
  });

  it("keeps subagent lists collapsed by default in ProjectSection without rendering a standalone summary row", () => {
    useSessionStore.setState({ runtimeId: "pi", runtimes: [] });
    useAgentHubStore.setState({ teamModeBySession: {} });

    const rootTeamOnly = makeSession({
      id: "root-team-only",
      title: "Architecture plan",
      teamMode: true,
      createdAt: 300,
    });
    const rootWithChildren = makeSession({
      id: "root-with-subs",
      title: "Implement feature",
      teamMode: true,
      status: "idle",
      createdAt: 200,
    });
    const childOne = makeSession({
      id: "child-scout",
      parentSessionId: "root-with-subs",
      title: "Scout codebase",
      status: "running",
      createdAt: 210,
    });
    const childTwo = makeSession({
      id: "child-coder",
      parentSessionId: "root-with-subs",
      title: "Coder changes",
      status: "idle",
      createdAt: 220,
    });

    const sectionHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ProjectSection, {
          project: sampleProject,
          sessions: [rootTeamOnly, rootWithChildren, childOne, childTwo],
          waitingSessionIds: new Set<string>(),
          isActiveProject: true,
          activeSessionId: "root-team-only",
          sessionTitles: {},
          connected: true,
          canMoveUp: false,
          canMoveDown: false,
          showMoveActions: false,
          isDragged: false,
          showDropBefore: false,
          showDropAfter: false,
          sectionRef: () => {},
          onSelectProject: () => {},
          onToggleCollapse: () => {},
          onMoveUp: () => {},
          onMoveDown: () => {},
          onNewSession: () => {},
          onConfigureProject: () => {},
          onConfigureWorktree: () => {},
          onRenameProject: () => {},
          onTogglePinProject: () => {},
          onRemoveProject: () => {},
          onSelectSession: () => {},
          onRenameSession: () => {},
          onTogglePinSession: () => {},
          onArchiveSession: () => {},
          onDisposeSession: () => {},
        }),
      ),
    );

    // Team-only session gets static badge; session with subagents gets inline collapsed toggle pill
    expect(sectionHtml).toContain('data-session-team-badge="true"');
    expect(sectionHtml).toContain('data-session-subagents-toggle="true"');
    expect(sectionHtml).toContain(">2<");

    // Child subagent disclosure container is closed by default (data-open="false")
    // and sits directly inside the zero-margin list item without any standalone summary button row
    expect(sectionHtml).toContain(
      '<li class="list-none !mt-0"><div class="ui-disclosure" data-open="false"><div class="ui-disclosure-inner" inert="">',
    );
    expect(sectionHtml).toContain(
      'aria-label="Team mode · 2 agents (click to expand)"',
    );
    expect(sectionHtml).not.toContain(">2 agents<");
    expect(sectionHtml).not.toContain("2 个队员");
    // Even with a single active root thread (via running child subagent), project row surfaces explicit count "1"
    expect(sectionHtml).toContain('data-project-running-count="1"');
  });

  it("always shows explicit running and waiting counts on ProjectSection (including 1 running and mixed waiting + running)", () => {
    useSessionStore.setState({ runtimeId: "pi", runtimes: [] });
    useAgentHubStore.setState({ teamModeBySession: {} });

    const collapsedProject: Project = {
      ...sampleProject,
      collapsed: true,
    };

    const renderProject = (
      sessions: readonly SessionSummary[],
      waitingIds: ReadonlySet<string> = new Set(),
    ) =>
      renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(ProjectSection, {
            project: collapsedProject,
            sessions,
            waitingSessionIds: waitingIds,
            isActiveProject: false,
            activeSessionId: null,
            sessionTitles: {},
            connected: true,
            canMoveUp: false,
            canMoveDown: false,
            showMoveActions: false,
            isDragged: false,
            showDropBefore: false,
            showDropAfter: false,
            sectionRef: () => {},
            onSelectProject: () => {},
            onToggleCollapse: () => {},
            onMoveUp: () => {},
            onMoveDown: () => {},
            onNewSession: () => {},
            onConfigureProject: () => {},
            onConfigureWorktree: () => {},
            onRenameProject: () => {},
            onTogglePinProject: () => {},
            onRemoveProject: () => {},
            onSelectSession: () => {},
            onRenameSession: () => {},
            onTogglePinSession: () => {},
            onArchiveSession: () => {},
            onDisposeSession: () => {},
          }),
        ),
      );

    // 1 running thread -> shows running count badge "1" (not just a bare spinner)
    const oneRunningHtml = renderProject([
      makeSession({ id: "r-1", status: "running" }),
      makeSession({ id: "i-1", status: "idle" }),
    ]);
    expect(oneRunningHtml).toContain('data-project-running-count="1"');
    expect(oneRunningHtml).not.toContain("data-project-waiting-count");

    // 1 thread paused waiting for approval (status still "running") -> only waiting "1", not double-counted as running
    const onePausedApprovalHtml = renderProject(
      [makeSession({ id: "w-1", status: "running" })],
      new Set(["w-1"]),
    );
    expect(onePausedApprovalHtml).toContain('data-project-waiting-count="1"');
    expect(onePausedApprovalHtml).not.toContain("data-project-running-count");

    // 1 waiting + 2 actively running -> displays both count pills side by side
    const mixedHtml = renderProject(
      [
        makeSession({ id: "w-1", status: "running" }),
        makeSession({ id: "r-1", status: "running" }),
        makeSession({ id: "r-2", status: "running" }),
      ],
      new Set(["w-1"]),
    );
    expect(mixedHtml).toContain('data-project-waiting-count="1"');
    expect(mixedHtml).toContain('data-project-running-count="2"');
  });
});
