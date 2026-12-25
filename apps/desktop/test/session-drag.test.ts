import { describe, expect, it } from "vitest";
import {
  formatReferencedSessionsPrompt,
  resolveSessionDropOutcome,
  resolveSessionDropTarget,
  type SessionDropTarget,
  sortProjectSessions,
} from "../src/lib/session-drag.ts";
import type { SessionSummary } from "../src/store/session/types.ts";

function makeSession(
  id: string,
  overrides?: Partial<SessionSummary>,
): SessionSummary {
  return {
    id,
    runtimeId: "pi",
    cwd: "/repo/a",
    status: "idle",
    createdAt: 1000,
    ...overrides,
  };
}

describe("session-drag", () => {
  it("orders sessions by pinned -> waiting -> recent activity, whatever sortOrder unpinned ones carry", () => {
    const sessions: SessionSummary[] = [
      makeSession("manual-1", { sortOrder: 1, createdAt: 500, lastActiveAt: 500 }),
      makeSession("manual-0", { sortOrder: 0, createdAt: 400, lastActiveAt: 400 }),
      makeSession("older-but-active", { createdAt: 100, lastActiveAt: 950 }),
      makeSession("brand-new", { createdAt: 900, lastActiveAt: 900 }),
      makeSession("waiting", { sortOrder: 3, createdAt: 300, lastActiveAt: 300 }),
      makeSession("pinned-1", { pinned: true, sortOrder: 1, createdAt: 200 }),
      makeSession("pinned-0", { pinned: true, sortOrder: 0, createdAt: 100 }),
    ];

    const sorted = sortProjectSessions(sessions, new Set(["waiting"]));
    expect(sorted.map((s) => s.id)).toEqual([
      "pinned-0",
      "pinned-1",
      "waiting",
      "older-but-active",
      "brand-new",
      "manual-1",
      "manual-0",
    ]);
  });

  it("floats sessions needing user attention (root or waiting child subagent in attention set) in stable createdAt order", () => {
    const sessions: SessionSummary[] = [
      makeSession("recent-idle", { createdAt: 1000, lastActiveAt: 1000 }),
      makeSession("asking-user", {
        createdAt: 200,
        lastActiveAt: 400,
        activity: { state: "waiting_input", since: 400, lastEventAt: 400 },
      }),
      makeSession("stalled-thread", {
        createdAt: 100,
        lastActiveAt: 900,
        activity: { state: "stalled", since: 300, lastEventAt: 900 },
      }),
      makeSession("parent-with-waiting-child", {
        createdAt: 150,
        lastActiveAt: 500,
      }),
      makeSession("child-waiting", {
        parentSessionId: "parent-with-waiting-child",
        createdAt: 160,
        lastActiveAt: 510,
        activity: { state: "waiting_approval", since: 510, lastEventAt: 510 },
      }),
    ];

    const sorted = sortProjectSessions(
      sessions,
      new Set(["asking-user", "stalled-thread", "child-waiting"]),
    );
    expect(sorted.map((s) => s.id)).toEqual([
      "asking-user",
      "child-waiting",
      "parent-with-waiting-child",
      "stalled-thread",
      "recent-idle",
    ]);
  });

  it("keeps multiple concurrent running tasks in a fixed order and moves completed tasks behind them", () => {
    const base: SessionSummary[] = [
      makeSession("task-1", { status: "running", createdAt: 100, lastActiveAt: 1000 }),
      makeSession("task-2", { status: "running", createdAt: 200, lastActiveAt: 900 }),
      makeSession("task-3", { status: "running", createdAt: 300, lastActiveAt: 800 }),
      makeSession("parent-with-running-child", {
        status: "idle",
        createdAt: 250,
        lastActiveAt: 500,
      }),
      makeSession("running-child", {
        parentSessionId: "parent-with-running-child",
        status: "running",
        createdAt: 260,
        lastActiveAt: 1200,
      }),
      makeSession("errored-task", { status: "error", createdAt: 400, lastActiveAt: 1500 }),
      makeSession("just-finished", {
        status: "idle",
        createdAt: 500,
        lastActiveAt: 2000,
        outcome: { state: "done", summary: "ok", source: "reported", updatedAt: 2000 },
      }),
      makeSession("older-finished", { status: "idle", createdAt: 50, lastActiveAt: 1800 }),
    ];

    const initialOrder = sortProjectSessions(base, new Set()).map((s) => s.id);
    expect(initialOrder).toEqual([
      "task-3",
      "running-child",
      "parent-with-running-child",
      "task-2",
      "task-1",
      "errored-task",
      "just-finished",
      "older-finished",
    ]);

    // Simulate streaming activity ticks reversing lastActiveAt among running tasks:
    // order must remain completely fixed.
    const afterTicks = base.map((s) => {
      if (s.id === "task-1") return { ...s, lastActiveAt: 9999 };
      if (s.id === "task-2") return { ...s, lastActiveAt: 8888 };
      if (s.id === "task-3") return { ...s, lastActiveAt: 1111 };
      return s;
    });
    expect(sortProjectSessions(afterTicks, new Set()).map((s) => s.id)).toEqual(
      initialOrder,
    );

    // When task-2 finishes, it moves behind the still-running tasks (and error)
    // to the top of the completed zone.
    const afterTask2Done = afterTicks.map((s) =>
      s.id === "task-2"
        ? {
            ...s,
            status: "idle" as const,
            lastActiveAt: 10000,
            outcome: {
              state: "done" as const,
              summary: "done",
              source: "reported" as const,
              updatedAt: 10000,
            },
          }
        : s,
    );
    expect(sortProjectSessions(afterTask2Done, new Set()).map((s) => s.id)).toEqual([
      "task-3",
      "running-child",
      "parent-with-running-child",
      "task-1",
      "errored-task",
      "task-2",
      "just-finished",
      "older-finished",
    ]);
  });

  it("ignores leftover sortOrder on unpinned threads and orders pins without looking at status", () => {
    const sessions: SessionSummary[] = [
      makeSession("pin-old-a", { pinned: true, status: "running", createdAt: 100, lastActiveAt: 9000 }),
      makeSession("pin-old-b", { pinned: true, status: "error", createdAt: 200, lastActiveAt: 1000 }),
      makeSession("pin-ordered", { pinned: true, sortOrder: -3, createdAt: 900, lastActiveAt: 9999 }),
      makeSession("run-manual-1", { status: "running", sortOrder: 1, createdAt: 500, lastActiveAt: 9999 }),
      makeSession("run-manual-0", { status: "running", sortOrder: 0, createdAt: 100, lastActiveAt: 200 }),
      makeSession("run-new", { status: "running", createdAt: 300, lastActiveAt: 300 }),
      makeSession("done-manual-0", { status: "idle", sortOrder: 0, createdAt: 900, lastActiveAt: 9999 }),
    ];

    expect(sortProjectSessions(sessions, new Set()).map((s) => s.id)).toEqual([
      "pin-old-b",
      "pin-old-a",
      "pin-ordered",
      "run-manual-1",
      "run-new",
      "run-manual-0",
      "done-manual-0",
    ]);
  });

  it("formats referenced session context for the composer", () => {
    const prompt = formatReferencedSessionsPrompt("继续按上次方案实现", [
      {
        sessionId: "sess-42",
        title: "重构代码审阅性能",
        messages: [
          { role: "user", text: "右侧边栏打开卡死" },
          { role: "assistant", text: "已改为 TanStack Virtual 虚拟滚动" },
        ],
      },
    ]);
    expect(prompt).toContain('<referenced_conversation id="sess-42" title="重构代码审阅性能">');
    expect(prompt).toContain("User: 右侧边栏打开卡死");
    expect(prompt).toContain("Assistant: 已改为 TanStack Virtual 虚拟滚动");
    expect(prompt).toContain("继续按上次方案实现");
  });
});

describe("resolveSessionDropTarget", () => {
  const base = {
    composer: { left: 400, right: 800, top: 600, bottom: 680 },
    list: { left: 0, right: 260, top: 100, bottom: 400 },
    pinned: {
      top: 100,
      bottom: 196,
      rows: [
        { id: "p1", top: 132, bottom: 164 },
        { id: "p2", top: 164, bottom: 196 },
      ],
    },
    projects: [
      { path: "/a", top: 206, bottom: 300 },
      { path: "/b", top: 306, bottom: 900 },
    ],
  };
  const at = (x: number, y: number, patch: Partial<Parameters<typeof resolveSessionDropTarget>[0]> = {}) =>
    resolveSessionDropTarget({ ...base, ...patch, x, y });

  it("names the row and side under the pointer", () => {
    expect(at(50, 110)).toEqual({ kind: "pinned", anchor: { sessionId: "p1", side: "before" } });
    expect(at(50, 160)).toEqual({ kind: "pinned", anchor: { sessionId: "p2", side: "before" } });
    expect(at(50, 194)).toEqual({ kind: "pinned", anchor: { sessionId: "p2", side: "after" } });
    expect(at(50, 250)).toEqual({ kind: "project", path: "/a" });
    expect(at(50, 390)).toEqual({ kind: "project", path: "/b" });
    expect(at(500, 640)).toEqual({ kind: "composer" });
    expect(at(320, 250)).toEqual({ kind: "none" });
  });

  it("never hits rows scrolled out of view", () => {
    expect(at(50, 700)).toEqual({ kind: "none" });
    // Slightly below the list still means its last visible line.
    expect(at(50, 410)).toEqual({ kind: "project", path: "/b" });
  });

  it("drops on top of a collapsed section and offers the top strip when nothing is pinned", () => {
    const collapsed = { pinned: { top: 100, bottom: 128, rows: [] } };
    expect(at(50, 110, collapsed)).toEqual({ kind: "pinned", anchor: null });
    expect(at(50, 110, { pinned: null })).toEqual({ kind: "pinned", anchor: null });
    expect(at(50, 250, { pinned: null })).toEqual({ kind: "project", path: "/a" });
  });
});

describe("resolveSessionDropOutcome", () => {
  const p1 = makeSession("p1", { pinned: true, sortOrder: 0 });
  const p2 = makeSession("p2", { pinned: true, sortOrder: 1, cwd: "/repo/b" });
  const p3 = makeSession("p3", { pinned: true, sortOrder: 2 });
  const u1 = makeSession("u1");
  const sessions = [p1, p2, p3, u1];
  const resolve = (
    sessionId: string,
    target: SessionDropTarget,
    patch: Partial<Parameters<typeof resolveSessionDropOutcome>[0]> = {},
  ) =>
    resolveSessionDropOutcome({
      sessionId,
      wasPinned: sessionId.startsWith("p"),
      target,
      sessions,
      visiblePinnedIds: new Set(["p1", "p2", "p3"]),
      ...patch,
    });
  const pinnedAt = (sessionId: string, side: "before" | "after"): SessionDropTarget => ({
    kind: "pinned",
    anchor: { sessionId, side },
  });
  const none = { kind: "none" };

  it("project -> pinned section: pins at the line", () => {
    expect(resolve("u1", pinnedAt("p2", "before"))).toMatchObject({
      kind: "pin",
      sessionIds: ["p1", "u1", "p2", "p3"],
    });
    expect(resolve("u1", { kind: "pinned", anchor: null })).toMatchObject({
      kind: "pin",
      sessionIds: ["u1", "p1", "p2", "p3"],
    });
    expect(resolve("u1", { kind: "pinned", anchor: null }, { sessions: [u1] })).toMatchObject({
      kind: "pin",
      sessionIds: ["u1"],
    });
  });

  it("pinned section -> pinned section: reorders, and staying put is nothing", () => {
    expect(resolve("p1", pinnedAt("p3", "after"))).toMatchObject({
      kind: "reorder",
      sessionIds: ["p2", "p3", "p1"],
    });
    expect(resolve("p2", pinnedAt("p1", "after"))).toEqual(none);
    expect(resolve("p2", pinnedAt("p3", "before"))).toEqual(none);
    expect(resolve("p2", pinnedAt("p2", "before"))).toEqual(none);
    expect(resolve("p2", { kind: "pinned", anchor: null })).toEqual(none);
  });

  it("pinned section -> own project: unpins", () => {
    expect(resolve("p1", { kind: "project", path: "/repo/a" })).toEqual({
      kind: "unpin",
      projectPath: "/repo/a",
    });
  });

  it("any thread -> composer: references", () => {
    expect(resolve("p1", { kind: "composer" })).toEqual({ kind: "reference" });
    expect(resolve("u1", { kind: "composer" })).toEqual({ kind: "reference" });
  });

  it("project -> same project: nothing", () => {
    expect(resolve("u1", { kind: "project", path: "/repo/a" })).toEqual(none);
  });

  it("any thread -> another project: not supported", () => {
    expect(resolve("u1", { kind: "project", path: "/repo/b" })).toEqual({
      kind: "unsupported-project",
    });
    expect(resolve("p1", { kind: "project", path: "/repo/b" })).toEqual({
      kind: "unsupported-project",
    });
  });

  it("ignores a move only hidden threads would notice", () => {
    const visiblePinnedIds = new Set(["p1", "p3"]);
    expect(resolve("p3", pinnedAt("p1", "after"), { visiblePinnedIds })).toEqual(none);
    expect(resolve("p3", pinnedAt("p1", "before"), { visiblePinnedIds })).toMatchObject({
      sessionIds: ["p3", "p1", "p2"],
    });
  });

  it("cancels when the thread or anchor changed since the drag started", () => {
    const target = pinnedAt("p2", "before");
    const without = (id: string) => sessions.filter((s) => s.id !== id);
    expect(resolve("u1", target, { sessions: without("u1") })).toEqual(none);
    expect(resolve("u1", target, { sessions: without("p2") })).toEqual(none);
    expect(
      resolve("u1", target, { sessions: [...without("u1"), { ...u1, archived: true }] }),
    ).toEqual(none);
    expect(
      resolve("u1", target, { sessions: [...without("u1"), { ...u1, pinned: true }] }),
    ).toEqual(none);
  });
});
