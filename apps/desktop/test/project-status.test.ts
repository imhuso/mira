import { describe, expect, it } from "vitest";
import {
  computeProjectActivity,
  isSessionGroupCleanable,
  isSessionGroupCompleted,
  PROJECT_VISIBLE_SESSIONS_LIMIT,
  partitionProjectSessionGroups,
  sessionGroupLane,
  sessionLane,
} from "../src/lib/project-status.ts";
import type { SessionSummary } from "../src/store/session-store.ts";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: overrides.id ?? "s1",
    runtimeId: overrides.runtimeId ?? "pi",
    cwd: overrides.cwd ?? "/repo/a",
    status: overrides.status ?? "idle",
    createdAt: overrides.createdAt ?? 1,
    ...overrides,
  };
}

describe("project-status", () => {
  const outcome = (state: "done" | "needs_user" | "blocked" | "background") => ({
    state,
    summary: "x",
    source: "reported" as const,
    updatedAt: 1,
  });
  const delivery = (archivable: boolean, state = archivable ? "delivered" : "uncommitted") =>
    ({ state, archivable }) as SessionSummary["delivery"];

  it("puts every thread in exactly one lane the user can act on", () => {
    const lane = (o: Partial<SessionSummary>, waiting: string[] = []) =>
      sessionLane(makeSession({ id: "s", ...o }), new Set(waiting));
    // running
    expect(lane({ status: "running" })).toBe("running");
    // stuck: strictly driven by the attention session IDs set (single source from attention-service)
    expect(lane({}, ["s"])).toBe("stuck");
    expect(lane({ activity: { state: "waiting_input", since: 1, lastEventAt: 1 } })).toBe("plain");
    expect(lane({ outcome: outcome("needs_user") })).toBe("plain");
    expect(lane({ outcome: outcome("blocked") })).toBe("plain");
    // attention item beats "running"
    expect(lane({ status: "running" }, ["s"])).toBe("stuck");
    expect(lane({ status: "error" })).toBe("problem");
    expect(lane({ outcome: outcome("done"), delivery: delivery(false) })).toBe("problem");
    // wrapping: no done claim yet, delivery still in flight
    expect(lane({ delivery: delivery(false) })).toBe("wrapping");
    expect(lane({ outcome: outcome("background") })).toBe("wrapping");
    // done: verified archivable (a done claim alone with no delivery facts also counts)
    expect(lane({ delivery: delivery(true) })).toBe("done");
    expect(lane({ outcome: outcome("done") })).toBe("done");
    // plain: nothing to say; "nothing to deliver" alone is not "done"
    expect(lane({})).toBe("plain");
    expect(lane({ delivery: delivery(true, "none") })).toBe("plain");
    expect(lane({ delivery: delivery(true, "none"), outcome: outcome("done") })).toBe("done");
    // open todos or a pending reminder keep an ended session out of "done"
    for (const pendingWork of [
      { openTodos: 2, reminder: false },
      { openTodos: 0, reminder: true },
    ]) {
      expect(lane({ delivery: delivery(true, "none"), pendingWork })).toBe("wrapping");
      expect(lane({ delivery: delivery(true), pendingWork })).toBe("wrapping");
    }
  });

  it("rolls subagents up: stuck/running children lift the root, failed children do not", () => {
    const group = (
      root: Partial<SessionSummary>,
      children: Partial<SessionSummary>[],
      waiting: string[] = [],
    ) =>
      sessionGroupLane(
        {
          session: makeSession({ id: "p", ...root }),
          children: children.map((c, i) => makeSession({ id: `c${i}`, parentSessionId: "p", ...c })),
        },
        new Set(waiting),
      );
    expect(group({ delivery: delivery(true) }, [{ status: "running" }])).toBe("running");
    expect(group({ status: "running" }, [{}], ["c0"])).toBe("stuck");
    expect(group({ delivery: delivery(true) }, [{ status: "error" }])).toBe("done");
    expect(group({ status: "error" }, [{ status: "running" }])).toBe("problem");
  });

  it("counts project lanes per root thread", () => {
    expect(
      computeProjectActivity(
        [
          makeSession({ id: "s1", status: "idle" }),
          makeSession({ id: "s2", status: "running", archived: true }),
        ],
        new Set(),
      ),
    ).toEqual({ runningCount: 0, stuckCount: 0, problemCount: 0, state: "idle", isWorking: false });

    expect(
      computeProjectActivity(
        [
          makeSession({ id: "p1", status: "running" }),
          makeSession({ id: "c1", parentSessionId: "p1", status: "running" }),
          makeSession({ id: "s2", status: "error" }),
          makeSession({ id: "s3", outcome: outcome("needs_user") }),
          makeSession({ id: "s4" }),
        ],
        new Set(["s3", "s4"]),
      ),
    ).toEqual({ runningCount: 1, stuckCount: 2, problemCount: 1, state: "waiting", isWorking: true });
  });

  it("uses 20 as default collapse threshold and never counts or exposes subagents as root rows", () => {
    expect(PROJECT_VISIBLE_SESSIONS_LIMIT).toBe(20);

    // 18 root threads + 10 newer subagents placed ahead of their parent (28 raw items > 20)
    const roots = Array.from({ length: 18 }, (_, i) =>
      makeSession({ id: `root-${i}`, status: "idle", createdAt: 1000 - i }),
    );
    const subagents = Array.from({ length: 10 }, (_, i) =>
      makeSession({
        id: `sub-${i}`,
        parentSessionId: "root-17",
        status: "idle",
        createdAt: 2000 + i,
      }),
    );
    const orphanSub = makeSession({
      id: "sub-orphan",
      parentSessionId: "deleted-root",
      status: "idle",
      createdAt: 3000,
    });

    const partition = partitionProjectSessionGroups(
      [orphanSub, ...subagents, ...roots],
      { waitingSessionIds: new Set() },
    );

    expect(partition.groups).toHaveLength(18);
    expect(partition.hiddenCount).toBe(0);
    expect(partition.visibleGroups).toHaveLength(18);
    expect(
      partition.groups.every((g) => !g.session.parentSessionId),
    ).toBe(true);
    expect(partition.groups[17]?.children).toHaveLength(10);
  });

  it("collapses only completed sessions when root sessions exceed 20 and keeps running/waiting/errored/pinned visible", () => {
    // 25 root sessions:
    // - 0: pinned completed
    // - 1..20: 20 completed
    // - 21: running (at tail!)
    // - 22: idle parent with running subagent (at tail!)
    // - 23: waiting approval (at tail!)
    // - 24: error (at tail!)
    const sessions: SessionSummary[] = [
      makeSession({ id: "s0-pinned", status: "idle", pinned: true }),
      ...Array.from({ length: 20 }, (_, i) =>
        makeSession({ id: `s-done-${i + 1}`, status: "idle" }),
      ),
      makeSession({ id: "s21-running", status: "running" }),
      makeSession({
        id: "s22-parent-with-sub",
        status: "idle",
        activity: { state: "waiting_agents", since: 1, lastEventAt: 1 },
      }),
      makeSession({
        id: "sub-running",
        parentSessionId: "s22-parent-with-sub",
        status: "running",
      }),
      makeSession({ id: "s23-waiting", status: "idle" }),
      makeSession({ id: "s24-error", status: "error" }),
    ];

    const partition = partitionProjectSessionGroups(sessions, {
      waitingSessionIds: new Set(["s23-waiting"]),
    });

    expect(partition.groups).toHaveLength(25);
    // 5 fixed visible (1 pinned + 4 non-completed) -> 15 completed quota -> 5 completed collapsed
    expect(partition.visibleGroups).toHaveLength(20);
    expect(partition.hiddenCount).toBe(5);

    const visibleIds = new Set(partition.visibleGroups.map((g) => g.session.id));
    expect(visibleIds.has("s0-pinned")).toBe(true);
    expect(visibleIds.has("s21-running")).toBe(true);
    expect(visibleIds.has("s22-parent-with-sub")).toBe(true);
    expect(visibleIds.has("s23-waiting")).toBe(true);
    expect(visibleIds.has("s24-error")).toBe(true);

    // Every collapsed item is strictly completed & unpinned
    const collapsedGroups = partition.groups.filter((g) => g.collapsible);
    expect(collapsedGroups).toHaveLength(5);
    for (const g of collapsedGroups) {
      expect(
        isSessionGroupCompleted(g, new Set(["s23-waiting"])),
      ).toBe(true);
      expect(Boolean(g.session.pinned)).toBe(false);
    }
  });

  it("never shows collapse button when > 20 root sessions are all still running", () => {
    const allRunning = Array.from({ length: 24 }, (_, i) =>
      makeSession({ id: `run-${i}`, status: "running" }),
    );
    const partition = partitionProjectSessionGroups(allRunning, {
      waitingSessionIds: new Set(),
    });
    expect(partition.visibleGroups).toHaveLength(24);
    expect(partition.hiddenCount).toBe(0);
    expect(partition.segments.every((s) => s.kind === "visible")).toBe(true);
  });

  it("identifies cleanable session groups while protecting pinned, active, excluded, and subagent-busy groups", () => {
    const waiting = new Set(["s-wait"]);
    const excluded = new Set(["s-open"]);
    const sessions: SessionSummary[] = [
      makeSession({ id: "s-idle", status: "idle" }),
      makeSession({ id: "s-err-finished", status: "error" }),
      makeSession({ id: "s-pinned", status: "idle", pinned: true }),
      makeSession({ id: "s-open", status: "idle" }),
      makeSession({ id: "s-running", status: "running" }),
      makeSession({ id: "s-wait", status: "idle" }),
      makeSession({ id: "s-sub-busy", status: "idle" }),
      makeSession({
        id: "child-busy",
        parentSessionId: "s-sub-busy",
        status: "running",
      }),
    ];
    const partition = partitionProjectSessionGroups(sessions, {
      waitingSessionIds: waiting,
    });
    const cleanableIds = partition.groups
      .filter((g) => isSessionGroupCleanable(g, waiting, excluded))
      .map((g) => g.session.id);

    expect(cleanableIds).toEqual(["s-idle", "s-err-finished"]);
  });
});
