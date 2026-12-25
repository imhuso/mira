import { describe, expect, it } from "vitest";
import {
  EMPTY_DESCENDANT_SESSIONS,
  selectStabilizedDescendantSessions,
  type DescendantSessionsCache,
} from "../src/lib/changed-files-summary.ts";
import { useSessionStore, type SessionSummary } from "../src/store/session-store.ts";

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    runtimeId: "pi",
    cwd: "/repo/mira",
    status: "idle",
    createdAt: 1000,
    lastActiveAt: 1000,
    ...overrides,
  };
}

describe("Perf Wave B: Session store indexing & archived count", () => {
  it("preserves childIdsByParent reference when session fields update without topology changes", () => {
    const root = makeSession({ id: "root-b", title: "Root" });
    const child = makeSession({ id: "child-b", parentSessionId: "root-b", title: "Child" });

    useSessionStore.setState({ sessions: [root, child], archivedSessionCount: 10 });
    const idx1 = useSessionStore.getState().childIdsByParent;
    expect(idx1["root-b"]).toEqual(["child-b"]);

    // Updating title/status without changing parentSessionId keeps childIdsByParent reference identical
    useSessionStore.setState({
      sessions: [{ ...root, status: "running" }, child],
    });
    const idx2 = useSessionStore.getState().childIdsByParent;
    expect(idx2).toBe(idx1);

    // Archiving a root session increments archivedSessionCount automatically
    useSessionStore.setState({
      sessions: [{ ...root, archived: true }, child],
    });
    expect(useSessionStore.getState().archivedSessionCount).toBe(11);
  });

  it("selectStabilizedDescendantSessions uses childIdsByParent + sessionsById for O(descendants) resolution", () => {
    const root = makeSession({ id: "r1", title: "Root" });
    const c1 = makeSession({ id: "c1", parentSessionId: "r1", title: "Worker 1" });
    const c2 = makeSession({ id: "c2", parentSessionId: "c1", title: "Sub Worker" });
    const sessions = [root, c1, c2];
    const sessionsById = { r1: root, c1, c2 };
    const childIdsByParent = { r1: ["c1"], c1: ["c2"] };
    const cache: DescendantSessionsCache = {
      sig: "",
      items: EMPTY_DESCENDANT_SESSIONS,
    };

    const res = selectStabilizedDescendantSessions(
      "r1",
      sessions,
      cache,
      childIdsByParent,
      sessionsById,
    );
    expect(res.map((d) => d.id)).toEqual(["c1", "c2"]);

    // Leaf root with no children hits O(1) empty fast path even when sessions array ref changes
    const leafCache: DescendantSessionsCache = {
      sig: "",
      items: EMPTY_DESCENDANT_SESSIONS,
    };
    const empty1 = selectStabilizedDescendantSessions(
      "c2",
      sessions,
      leafCache,
      childIdsByParent,
      sessionsById,
    );
    expect(empty1).toBe(EMPTY_DESCENDANT_SESSIONS);
    const empty2 = selectStabilizedDescendantSessions(
      "c2",
      [...sessions],
      leafCache,
      childIdsByParent,
      sessionsById,
    );
    expect(empty2).toBe(EMPTY_DESCENDANT_SESSIONS);
  });
});
