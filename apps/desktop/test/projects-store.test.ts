import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveProjectHeaderClickAction } from "../src/lib/project-actions.ts";
import {
  applyProjectDropOrder,
  computeProjectDisambiguators,
  defaultProjectName,
  formatCompactPath,
  formatParentPath,
  normalizePath,
  pathKey,
  resolvePreferredProject,
  resolveProjectDropIndex,
  sortProjects,
  useProjectsStore,
} from "../src/store/projects-store.ts";

function resetStore() {
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.removeItem("mira.projects.v1");
  }
  useProjectsStore.setState({
    projects: [],
    activeProjectId: null,
    sortOrder: "manual",
    syncedPaths: [],
    dismissedPaths: [],
  });
}

describe("projects-store helpers", () => {
  it("normalizes paths by trimming whitespace and stripping trailing slashes except root", () => {
    expect(normalizePath("  /Users/me/mira///  ")).toBe("/Users/me/mira");
    expect(normalizePath("/Users/me/mira/")).toBe("/Users/me/mira");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("///")).toBe("/");
    expect(normalizePath("  .  ")).toBe(".");
    expect(normalizePath("   ")).toBe("");
  });

  it("derives default project names from paths", () => {
    expect(defaultProjectName("/Users/me/workspace/mira/")).toBe("mira");
    expect(defaultProjectName("/Users/me/magpie")).toBe("magpie");
    expect(defaultProjectName(".")).toBe("workspace");
    expect(defaultProjectName("")).toBe("workspace");
    expect(defaultProjectName("/")).toBe("/");
  });

  it("formats compact paths with home shorthand and middle ellipsis for deep paths", () => {
    expect(formatCompactPath("/Users/me/mira")).toBe("~/mira");
    expect(
      formatCompactPath("/Users/alice/Workspace/github.com/acme/demo", 24),
    ).toBe("~/…/acme/demo");
    expect(
      formatCompactPath("/opt/deployments/company/services/mira-core", 24),
    ).toBe("/opt/…/services/mira-core");
    expect(formatParentPath("/Users/me/mira")).toBe("~");
    expect(
      formatParentPath("/Users/alice/Workspace/github.com/acme/demo", 22),
    ).toBe("~/…/github.com/acme");
  });
});

describe("Windows project paths", () => {
  it("takes the folder name across separators, trailing separators, roots and UNC", () => {
    expect(defaultProjectName("F:\\claude-workspace\\app")).toBe("app");
    expect(defaultProjectName("F:\\claude-workspace\\app\\\\")).toBe("app");
    expect(defaultProjectName("F:/claude-workspace\\nested/app/")).toBe("app");
    expect(defaultProjectName("\\\\server\\share\\app")).toBe("app");
    expect(defaultProjectName("F:\\")).toBe("F:\\");
    expect(normalizePath("F:\\")).toBe("F:\\");
    expect(defaultProjectName("/")).toBe("/");
  });

  it("keeps a backslash as part of the name on POSIX paths", () => {
    expect(defaultProjectName("/Users/me/a\\b")).toBe("a\\b");
    expect(normalizePath("/Users/me/a\\")).toBe("/Users/me/a\\");
  });

  it("compares drive letters in one case without lower-casing the rest", () => {
    expect(pathKey("f:\\Work\\App")).toBe(pathKey("F:\\Work\\App"));
    expect(pathKey("F:\\Work\\App")).not.toBe(pathKey("F:\\Work\\app"));
  });

  it("hints same-named projects with the smallest distinguishing parent", () => {
    const project = (id: string, path: string) => ({
      id,
      path,
      name: defaultProjectName(path),
      collapsed: false,
      addedAt: 1,
      openedAt: 1,
    });
    const hints = computeProjectDisambiguators([
      project("a", "/a/work/app"),
      project("b", "/b/work/app"),
      project("c", "f:\\team\\api"),
      project("d", "F:\\lab\\api"),
      project("e", "/a/work/solo"),
    ]);
    expect(hints.get("a")).toContain("a");
    expect(hints.get("a")).not.toBe(hints.get("b"));
    expect(hints.get("c")).toBe("team");
    expect(hints.get("d")).toBe("lab");
    expect(hints.has("e")).toBe(false);
  });
});

describe("useProjectsStore", () => {
  beforeEach(() => {
    resetStore();
  });

  it("does not add a second project for another drive-letter case", () => {
    const first = useProjectsStore.getState().addProject("f:\\work\\app");
    const second = useProjectsStore.getState().addProject("F:\\work\\app\\");
    expect(second.id).toBe(first.id);
    expect(useProjectsStore.getState().projects).toHaveLength(1);
    expect(first.path).toBe("f:\\work\\app");
  });

  it("adds projects, prepends newest, and deduplicates by normalized path", () => {
    const p1 = useProjectsStore.getState().addProject("/Users/me/mira/");
    expect(p1.path).toBe("/Users/me/mira");
    expect(p1.name).toBe("mira");
    expect(p1.collapsed).toBe(false);
    expect(useProjectsStore.getState().activeProjectId).toBe(p1.id);

    const p2 = useProjectsStore.getState().addProject("/Users/me/magpie", "Magpie Gateway");
    expect(p2.name).toBe("Magpie Gateway");
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual([p2.id, p1.id]);
    expect(useProjectsStore.getState().activeProjectId).toBe(p2.id);

    // Duplicate path selects existing project without adding a second entry
    const dup = useProjectsStore.getState().addProject("  /Users/me/mira/// ");
    expect(dup.id).toBe(p1.id);
    expect(useProjectsStore.getState().projects).toHaveLength(2);
    expect(useProjectsStore.getState().activeProjectId).toBe(p1.id);
  });

  it("removes projects and updates activeProjectId", () => {
    const p1 = useProjectsStore.getState().addProject("/Users/me/a");
    const p2 = useProjectsStore.getState().addProject("/Users/me/b");
    expect(useProjectsStore.getState().activeProjectId).toBe(p2.id);

    useProjectsStore.getState().removeProject(p2.id);
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual([p1.id]);
    expect(useProjectsStore.getState().activeProjectId).toBe(p1.id);

    useProjectsStore.getState().removeProject(p1.id);
    expect(useProjectsStore.getState().projects).toHaveLength(0);
    expect(useProjectsStore.getState().activeProjectId).toBeNull();
  });

  it("renames projects and ignores blank names", () => {
    const p = useProjectsStore.getState().addProject("/Users/me/mira");
    useProjectsStore.getState().renameProject(p.id, "  Mira App  ");
    expect(useProjectsStore.getState().projects[0]?.name).toBe("Mira App");

    useProjectsStore.getState().renameProject(p.id, "   ");
    expect(useProjectsStore.getState().projects[0]?.name).toBe("Mira App");
  });

  it("toggles collapsed state and active project", () => {
    const p1 = useProjectsStore.getState().addProject("/Users/me/a");
    const p2 = useProjectsStore.getState().addProject("/Users/me/b");

    useProjectsStore.getState().toggleProjectCollapsed(p1.id);
    expect(useProjectsStore.getState().projects.find((p) => p.id === p1.id)?.collapsed).toBe(true);

    useProjectsStore.getState().toggleProjectCollapsed(p1.id);
    expect(useProjectsStore.getState().projects.find((p) => p.id === p1.id)?.collapsed).toBe(false);

    useProjectsStore.getState().setActiveProject(p1.id);
    expect(useProjectsStore.getState().activeProjectId).toBe(p1.id);

    // Unknown id is ignored
    useProjectsStore.getState().setActiveProject("non-existent");
    expect(useProjectsStore.getState().activeProjectId).toBe(p1.id);

    useProjectsStore.getState().setActiveProject(null);
    expect(useProjectsStore.getState().activeProjectId).toBeNull();
    expect(p2.id).toBeTruthy();
  });

  it("auto-registers missing projects from session cwds without duplicating existing ones", () => {
    const existing = useProjectsStore.getState().addProject("/Users/me/mira");
    useProjectsStore
      .getState()
      .ensureProjectsFromSessions([
        "/Users/me/mira/",
        "/Users/me/magpie",
        "/Users/me/magpie/",
        "   ",
        ".",
      ]);

    const paths = useProjectsStore.getState().projects.map((p) => p.path);
    expect(paths).toEqual(["/Users/me/mira", "/Users/me/magpie", "."]);
    expect(useProjectsStore.getState().activeProjectId).toBe(existing.id);
  });

  it("re-opening an existing project or activating it updates openedAt ordering", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const a = useProjectsStore.getState().addProject("/Users/me/a");
      vi.setSystemTime(2_000);
      const b = useProjectsStore.getState().addProject("/Users/me/b");
      vi.setSystemTime(3_000);
      const c = useProjectsStore.getState().addProject("/Users/me/c");
      vi.setSystemTime(4_000);
      useProjectsStore.getState().addProject("/Users/me/a/");
      vi.setSystemTime(5_000);
      useProjectsStore.getState().setActiveProject(b.id);

      const sorted = [...useProjectsStore.getState().projects].sort(
        (x, y) => y.openedAt - x.openedAt,
      );
      expect(sorted.map((p) => p.id)).toEqual([b.id, a.id, c.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sorts projects by manual order, name (natural), and recent activity", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const p10 = useProjectsStore.getState().addProject("/Users/me/app-10");
      vi.setSystemTime(2_000);
      const p2 = useProjectsStore.getState().addProject("/Users/me/app-2");
      vi.setSystemTime(3_000);
      const pAlpha = useProjectsStore.getState().addProject("/Users/me/Alpha");

      const list = useProjectsStore.getState().projects;
      expect(sortProjects(list, "manual").map((p) => p.id)).toEqual([
        pAlpha.id,
        p2.id,
        p10.id,
      ]);

      expect(sortProjects(list, "name").map((p) => p.id)).toEqual([
        pAlpha.id,
        p2.id,
        p10.id,
      ]);

      // Latest session timestamp overrides older openedAt in "recent" mode
      const activity = new Map<string, number>([["/Users/me/app-10", 9_000]]);
      expect(sortProjects(list, "recent", activity).map((p) => p.id)).toEqual([
        p10.id,
        pAlpha.id,
        p2.id,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("computes pointer drop slots and applies drag reorder cleanly", () => {
    const midpoints = [100, 140, 180];
    expect(resolveProjectDropIndex(80, midpoints)).toBe(0);
    expect(resolveProjectDropIndex(120, midpoints)).toBe(1);
    expect(resolveProjectDropIndex(160, midpoints)).toBe(2);
    expect(resolveProjectDropIndex(220, midpoints)).toBe(3);

    const ids = ["a", "b", "c", "d"];
    // Dropping adjacent to self is a no-op
    expect(applyProjectDropOrder(ids, "b", 1)).toEqual(ids);
    expect(applyProjectDropOrder(ids, "b", 2)).toEqual(ids);
    // Dragging down
    expect(applyProjectDropOrder(ids, "a", 3)).toEqual(["b", "c", "a", "d"]);
    expect(applyProjectDropOrder(ids, "a", 4)).toEqual(["b", "c", "d", "a"]);
    // Dragging up
    expect(applyProjectDropOrder(ids, "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(applyProjectDropOrder(ids, "d", 1)).toEqual(["a", "d", "b", "c"]);
  });

  it("reorders projects, moves up/down from sorted views, and collapses/expands all", () => {
    const a = useProjectsStore.getState().addProject("/Users/me/zeta");
    const b = useProjectsStore.getState().addProject("/Users/me/beta");
    const c = useProjectsStore.getState().addProject("/Users/me/alpha");

    useProjectsStore.getState().setSortOrder("name");
    expect(useProjectsStore.getState().sortOrder).toBe("name");

    // Moving an item relative to the visible alphabetical order switches to manual
    const visibleAlpha = [c.id, b.id, a.id];
    useProjectsStore.getState().moveProjectByOffset(a.id, -1, visibleAlpha);
    expect(useProjectsStore.getState().sortOrder).toBe("manual");
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual([
      c.id,
      a.id,
      b.id,
    ]);

    useProjectsStore.getState().reorderProjects([b.id, c.id, a.id]);
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual([
      b.id,
      c.id,
      a.id,
    ]);

    useProjectsStore.getState().setAllProjectsCollapsed(true);
    expect(
      useProjectsStore.getState().projects.every((p) => p.collapsed),
    ).toBe(true);

    useProjectsStore.getState().setAllProjectsCollapsed(false);
    expect(
      useProjectsStore.getState().projects.every((p) => !p.collapsed),
    ).toBe(true);
  });

  it("syncs with Core workspaces: backfills unsynced local entries, applies CLI adds/renames/removals", () => {
    // 1. Pre-existing local project (never synced yet)
    const localOnly = useProjectsStore
      .getState()
      .addProject("/Users/me/local-legacy", "Legacy Local");

    // 2. Initial sync with Core containing one CLI-added project
    const missing = useProjectsStore.getState().syncFromCoreWorkspaces([
      {
        id: "ws-cli-1",
        name: "CLI Project",
        path: "/Users/me/from-cli",
        addedAt: 2_000,
      },
    ]);
    expect(missing.map((p) => p.path)).toEqual(["/Users/me/local-legacy"]);
    expect(useProjectsStore.getState().projects.map((p) => p.path)).toEqual([
      "/Users/me/from-cli",
      "/Users/me/local-legacy",
    ]);

    // Mark backfilled project as synced once Core acknowledges workspace.add
    useProjectsStore.getState().markProjectSynced(localOnly.path);

    // 3. CLI renames `/Users/me/from-cli` and removes `/Users/me/local-legacy`
    const missingAfterCliEdit = useProjectsStore
      .getState()
      .syncFromCoreWorkspaces([
        {
          id: "ws-cli-1",
          name: "Renamed From CLI",
          path: "/Users/me/from-cli",
          addedAt: 2_000,
        },
      ]);
    expect(missingAfterCliEdit).toEqual([]);
    expect(useProjectsStore.getState().projects).toHaveLength(1);
    expect(useProjectsStore.getState().projects[0]).toMatchObject({
      path: "/Users/me/from-cli",
      name: "Renamed From CLI",
    });
  });

  it("pins projects to the top across all sort orders and syncs pin state with Core", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const zeta = useProjectsStore.getState().addProject("/Users/me/zeta");
      vi.setSystemTime(2_000);
      const alpha = useProjectsStore.getState().addProject("/Users/me/alpha");
      vi.setSystemTime(3_000);
      const beta = useProjectsStore.getState().addProject("/Users/me/beta");

      useProjectsStore.getState().toggleProjectPinned(zeta.id);
      const list = useProjectsStore.getState().projects;
      expect(list.find((p) => p.id === zeta.id)?.pinned).toBe(true);

      // Pinned project floats first in manual, name, and recent sort modes
      expect(sortProjects(list, "manual")[0]?.id).toBe(zeta.id);
      expect(sortProjects(list, "name").map((p) => p.id)).toEqual([
        zeta.id,
        alpha.id,
        beta.id,
      ]);
      const activity = new Map<string, number>([["/Users/me/beta", 9_000]]);
      expect(sortProjects(list, "recent", activity).map((p) => p.id)).toEqual([
        zeta.id,
        beta.id,
        alpha.id,
      ]);

      // Core workspace sync applies remote pinned flag
      useProjectsStore.getState().syncFromCoreWorkspaces([
        {
          id: "ws-zeta",
          name: "zeta",
          path: "/Users/me/zeta",
          addedAt: 1_000,
          pinned: false,
        },
        {
          id: "ws-alpha",
          name: "alpha",
          path: "/Users/me/alpha",
          addedAt: 2_000,
          pinned: true,
        },
      ]);
      const synced = useProjectsStore.getState().projects;
      expect(synced.find((p) => p.path === "/Users/me/zeta")?.pinned).toBeUndefined();
      expect(synced.find((p) => p.path === "/Users/me/alpha")?.pinned).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps removed projects dismissed from ensureProjectsFromSessions until explicitly re-added", () => {
    const proj = useProjectsStore.getState().addProject("/Users/me/removed-proj");
    useProjectsStore.getState().removeProject(proj.id);

    expect(useProjectsStore.getState().projects).toHaveLength(0);
    expect(useProjectsStore.getState().dismissedPaths).toContain(
      "/Users/me/removed-proj",
    );

    // Session updates for that project must not re-add it automatically
    useProjectsStore
      .getState()
      .ensureProjectsFromSessions(["/Users/me/removed-proj", "/Users/me/other"]);
    expect(useProjectsStore.getState().projects.map((p) => p.path)).toEqual([
      "/Users/me/other",
    ]);

    // Explicitly re-adding clears the dismissed flag
    useProjectsStore.getState().addProject("/Users/me/removed-proj");
    expect(useProjectsStore.getState().projects.map((p) => p.path)).toContain(
      "/Users/me/removed-proj",
    );
    expect(useProjectsStore.getState().dismissedPaths).not.toContain(
      "/Users/me/removed-proj",
    );
  });

  it("collapses expanded projects on first header click regardless of active state", () => {
    expect(
      resolveProjectHeaderClickAction({ collapsed: false, isActive: false }),
    ).toBe("collapse");
    expect(
      resolveProjectHeaderClickAction({ collapsed: false, isActive: true }),
    ).toBe("collapse");
    expect(
      resolveProjectHeaderClickAction({ collapsed: true, isActive: true }),
    ).toBe("expand");
    expect(
      resolveProjectHeaderClickAction({ collapsed: true, isActive: false }),
    ).toBe("enter");
  });

  it("resolves preferred project from activeProjectId or last-opened project and falls back on removal", async () => {
    vi.useFakeTimers();
    try {
      expect(resolvePreferredProject([], null)).toBeNull();

      vi.setSystemTime(1_000);
      const pOld = useProjectsStore.getState().addProject("/Users/me/old");
      vi.setSystemTime(2_000);
      const pRecent = useProjectsStore.getState().addProject("/Users/me/recent");
      vi.setSystemTime(3_000);
      const pCurrent = useProjectsStore.getState().addProject("/Users/me/current");

      // Re-activate pOld at t=5000, then pCurrent at t=6000 so last-used ranking is pCurrent > pOld > pRecent
      vi.setSystemTime(5_000);
      useProjectsStore.getState().setActiveProject(pOld.id);
      vi.setSystemTime(6_000);
      useProjectsStore.getState().setActiveProject(pCurrent.id);

      const snapshot = useProjectsStore.getState();
      expect(
        resolvePreferredProject(snapshot.projects, snapshot.activeProjectId)?.id,
      ).toBe(pCurrent.id);
      expect(
        resolvePreferredProject(snapshot.projects, "missing-id")?.id,
      ).toBe(pCurrent.id);

      // Array head after removing pCurrent is pRecent, yet activeProjectId falls back to pOld (most recently opened)
      await useProjectsStore.getState().removeProject(pCurrent.id);
      expect(useProjectsStore.getState().projects[0]?.id).toBe(pRecent.id);
      expect(useProjectsStore.getState().activeProjectId).toBe(pOld.id);
    } finally {
      vi.useRealTimers();
    }
  });
});
