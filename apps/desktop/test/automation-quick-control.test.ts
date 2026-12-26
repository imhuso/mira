import { describe, expect, test } from "vitest";
import {
  isAutomationRunning,
  partitionQuickAutomations,
  resolveAutomationScopeLabel,
  resolveQuickContextItems,
  resolveQuickScopeTab,
  summarizeEnabled,
} from "../src/components/AutomationQuickControl.tsx";
import { computeStableMovedIds, sampleStandardEase } from "../src/lib/use-ui-motion.ts";
import type { AutomationView } from "../src/store/automations-store.ts";

function makeAutomation(
  overrides: Partial<AutomationView> & { id: string; name: string },
): AutomationView {
  return {
    scope: { kind: "global" },
    enabled: true,
    trigger: { kind: "interval", everySeconds: 600 },
    action: { kind: "prompt", prompt: "hi", session: "new" },
    policy: {
      overlap: "skip",
      catchUp: "once",
      jitterSeconds: 0,
      maxItemsPerRun: 1,
      maxActiveSessions: 1,
      runTimeoutMinutes: 120,
      maxConsecutiveFailures: 3,
      notify: { on: ["failed"] },
    },
    createdAt: 1,
    updatedAt: 1,
    state: {
      consecutiveFailures: 0,
      baselineDone: true,
    },
    activeSessions: 0,
    maxActiveSessions: 1,
    ...overrides,
  };
}

describe("AutomationQuickControl partitioning", () => {
  const projects = [
    { name: "demo", path: "/workspace/demo" },
    { name: "mira", path: "/workspace/mira" },
    { name: "alpha", path: "/workspace/alpha" },
  ];

  test("surfaces running automations from other projects even when active project and global are empty", () => {
    const runningInMira = makeAutomation({
      id: "auto_1",
      name: "Scan GitHub Issues",
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira/" },
      lastRun: {
        id: "run_1",
        automationId: "auto_1",
        trigger: "schedule",
        status: "running",
        startedAt: Date.now() - 15_000,
        items: [],
        sessionIds: ["sess_1"],
      },
    });
    const idleInAlpha = makeAutomation({
      id: "auto_2",
      name: "Nightly Tests",
      enabled: false,
      scope: { kind: "project", projectId: "p_alpha", cwd: "/workspace/alpha" },
    });

    const result = partitionQuickAutomations(
      [idleInAlpha, runningInMira],
      [],
      "/workspace/demo",
      projects,
    );

    expect(result.projectItems).toHaveLength(0);
    expect(result.globalItems).toHaveLength(0);
    expect(result.runningItems.map((a) => a.id)).toEqual(["auto_1"]);
    expect(result.otherProjectGroups.flatMap((g) => g.items)).toHaveLength(2);
    // Project with running automation sorts first
    expect(result.otherProjectGroups.map((g) => g.projectName)).toEqual(["mira", "alpha"]);
    expect(result.otherProjectGroups[0]?.runningCount).toBe(1);
    expect(result.otherProjectGroups[1]?.runningCount).toBe(0);
  });

  test("detects running state from either runningIds or lastRun.status", () => {
    const byId = makeAutomation({ id: "auto_a", name: "A" });
    const byLastRun = makeAutomation({
      id: "auto_b",
      name: "B",
      lastRun: {
        id: "run_b",
        automationId: "auto_b",
        trigger: "manual",
        status: "running",
        startedAt: 100,
        items: [],
        sessionIds: [],
      },
    });
    const idle = makeAutomation({ id: "auto_c", name: "C" });

    expect(isAutomationRunning(byId, ["auto_a"])).toBe(true);
    expect(isAutomationRunning(byLastRun, [])).toBe(true);
    expect(isAutomationRunning(idle, ["auto_a"])).toBe(false);
  });

  test("resolves scope label for global, known project, and unknown project path", () => {
    const globalItem = makeAutomation({
      id: "g1",
      name: "Global Task",
      scope: { kind: "global" },
    });
    const knownProjectItem = makeAutomation({
      id: "p1",
      name: "Mira Task",
      scope: { kind: "project", projectId: "m", cwd: "/workspace/mira/" },
    });
    const unknownProjectItem = makeAutomation({
      id: "p2",
      name: "External Task",
      scope: { kind: "project", projectId: "x", cwd: "/tmp/custom-repo" },
    });

    expect(resolveAutomationScopeLabel(globalItem, projects, "全局")).toBe("全局");
    expect(resolveAutomationScopeLabel(knownProjectItem, projects, "全局")).toBe("mira");
    expect(resolveAutomationScopeLabel(unknownProjectItem, projects, "全局")).toBe("custom-repo");
  });

  test("places enabled automations ahead of disabled ones across project, global, and other-project lists", () => {
    const p1 = makeAutomation({
      id: "auto_1",
      name: "GitHub Auto Start",
      enabled: true,
      createdAt: 10,
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira" },
    });
    const p2 = makeAutomation({
      id: "auto_2",
      name: "Daily Briefing",
      enabled: false,
      createdAt: 20,
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira" },
    });
    const p3 = makeAutomation({
      id: "auto_3",
      name: "Nightly Checks",
      enabled: false,
      createdAt: 30,
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira" },
    });
    const p4 = makeAutomation({
      id: "auto_4",
      name: "Weekly Deps",
      enabled: false,
      createdAt: 40,
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira" },
    });
    const p5 = makeAutomation({
      id: "auto_5",
      name: "Insights Check",
      enabled: true,
      createdAt: 50,
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira" },
    });

    const g1 = makeAutomation({
      id: "g_off",
      name: "Global Disabled",
      enabled: false,
      createdAt: 5,
      scope: { kind: "global" },
    });
    const g2 = makeAutomation({
      id: "g_on",
      name: "Global Enabled",
      enabled: true,
      createdAt: 15,
      scope: { kind: "global" },
    });

    const o1 = makeAutomation({
      id: "o_off",
      name: "Other Disabled",
      enabled: false,
      createdAt: 1,
      scope: { kind: "project", projectId: "p_alpha", cwd: "/workspace/alpha" },
    });
    const o2 = makeAutomation({
      id: "o_on",
      name: "Other Enabled",
      enabled: true,
      createdAt: 2,
      scope: { kind: "project", projectId: "p_alpha", cwd: "/workspace/alpha" },
    });

    const result = partitionQuickAutomations(
      [p1, p2, p3, p4, p5, g1, g2, o1, o2],
      [],
      "/workspace/mira",
      projects,
    );

    expect(result.projectItems.map((a) => a.id)).toEqual([
      "auto_1",
      "auto_5",
      "auto_2",
      "auto_3",
      "auto_4",
    ]);
    expect(result.globalItems.map((a) => a.id)).toEqual(["g_on", "g_off"]);
    expect(result.otherProjectGroups[0]?.items.map((a) => a.id)).toEqual(["o_on", "o_off"]);
  });

  test("context counts cover the current project plus globals, never other projects", () => {
    const projectItem = makeAutomation({
      id: "p_current",
      name: "Current Project Task",
      enabled: true,
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira" },
    });
    const disabledGlobal = makeAutomation({
      id: "g_off",
      name: "Global Off",
      enabled: false,
      scope: { kind: "global" },
    });
    const otherProjectItem = makeAutomation({
      id: "p_other",
      name: "Other Project Task",
      enabled: true,
      scope: { kind: "project", projectId: "p_alpha", cwd: "/workspace/alpha" },
    });

    const partitioned = partitionQuickAutomations(
      [projectItem, disabledGlobal, otherProjectItem],
      [],
      "/workspace/mira",
      projects,
    );
    const contextItems = resolveQuickContextItems(partitioned);

    expect(contextItems.map((a) => a.id).sort()).toEqual(["g_off", "p_current"]);
    expect(contextItems.filter((a) => a.enabled)).toHaveLength(1);
    // Switching project changes the summarized set (the reported bug: it stayed frozen).
    const alphaContext = resolveQuickContextItems(
      partitionQuickAutomations(
        [projectItem, disabledGlobal, otherProjectItem],
        [],
        "/workspace/alpha",
        projects,
      ),
    );
    expect(alphaContext.map((a) => a.id).sort()).toEqual(["g_off", "p_other"]);
  });

  test("opens on this project's tab, falls back to global without a project, and keeps the last pick", () => {
    expect(resolveQuickScopeTab(null, true)).toBe("project");
    expect(resolveQuickScopeTab(null, false)).toBe("global");
    // A remembered project tab can't show in the secretary view / with no project.
    expect(resolveQuickScopeTab("project", false)).toBe("global");
    expect(resolveQuickScopeTab("other", false)).toBe("other");
    expect(resolveQuickScopeTab("global", true)).toBe("global");
    expect(resolveQuickScopeTab("other", true)).toBe("other");
  });

  test("without a project (secretary view) the tabs cover globals and other projects only", () => {
    const projectItem = makeAutomation({
      id: "p_mira",
      name: "Mira Task",
      scope: { kind: "project", projectId: "p_mira", cwd: "/workspace/mira" },
    });
    const globalOn = makeAutomation({ id: "g_on", name: "Global On" });
    const globalOff = makeAutomation({ id: "g_off", name: "Global Off", enabled: false });

    const partitioned = partitionQuickAutomations(
      [projectItem, globalOn, globalOff],
      [],
      null,
      projects,
    );

    expect(partitioned.projectItems).toHaveLength(0);
    expect(partitioned.otherProjectGroups.map((g) => g.projectName)).toEqual(["mira"]);
    const context = resolveQuickContextItems(partitioned);
    expect(context.map((a) => a.id)).toEqual(["g_on", "g_off"]);
    // Tab counts: global 1/2, other projects 1/1 (the mira task belongs to no open project).
    expect(summarizeEnabled(partitioned.globalItems)).toEqual({ enabled: 1, total: 2 });
    expect(summarizeEnabled(partitioned.otherProjectGroups.flatMap((g) => g.items))).toEqual({
      enabled: 1,
      total: 1,
    });
  });

  test("identifies primary moving row and samples standard FLIP easing curve accurately", () => {
    const prevOrder = ["auto_1", "auto_2", "auto_3", "auto_4", "auto_5"];
    const nextOrder = ["auto_1", "auto_5", "auto_2", "auto_3", "auto_4"];
    const prevStates = new Map([
      ["auto_1", "on"],
      ["auto_2", "off"],
      ["auto_3", "off"],
      ["auto_4", "off"],
      ["auto_5", "off"],
    ]);
    const nextStates = new Map([
      ["auto_1", "on"],
      ["auto_5", "on"],
      ["auto_2", "off"],
      ["auto_3", "off"],
      ["auto_4", "off"],
    ]);

    expect(Array.from(computeStableMovedIds(prevOrder, nextOrder, prevStates, nextStates))).toEqual(
      ["auto_5"],
    );
    // Fallback LIS without state map also isolates auto_5 as the sole jumper
    expect(Array.from(computeStableMovedIds(prevOrder, nextOrder))).toEqual(["auto_5"]);

    // 2-item swap disambiguates via flipState
    expect(
      Array.from(
        computeStableMovedIds(
          ["b", "a"],
          ["a", "b"],
          new Map([
            ["b", "on"],
            ["a", "off"],
          ]),
          new Map([
            ["a", "off"],
            ["b", "off"],
          ]),
        ),
      ),
    ).toEqual(["b"]);

    expect(sampleStandardEase(0)).toBe(0);
    expect(sampleStandardEase(1)).toBe(1);
    expect(sampleStandardEase(0.5)).toBeGreaterThan(0.75);
    expect(sampleStandardEase(0.25)).toBeLessThan(sampleStandardEase(0.75));
  });
});
