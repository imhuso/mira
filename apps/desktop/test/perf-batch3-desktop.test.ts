import { describe, expect, it } from "vitest";
import { canRevealSessionInSidebar } from "../src/lib/sidebar-reveal.ts";
import { usePerfStore } from "../src/store/perf-store.ts";
import { mergeSessionSummaryWithArchiveCascade } from "../src/store/session/stream-reducers.ts";
import type { SessionSummary } from "../src/store/session-store.ts";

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

describe("Perf Batch 3: Desktop render & HUD optimizations", () => {
  it("mergeSessionSummaryWithArchiveCascade returns original array reference when fields are shallow-equal", () => {
    const s1 = makeSession({ id: "s1", title: "Thread 1" });
    const s2 = makeSession({ id: "s2", title: "Thread 2" });
    const list = [s1, s2];

    const sameCopy = makeSession({ id: "s1", title: "Thread 1" });
    const next = mergeSessionSummaryWithArchiveCascade(list, sameCopy);
    expect(next).toBe(list);

    const changed = makeSession({ id: "s1", title: "Renamed" });
    const updated = mergeSessionSummaryWithArchiveCascade(list, changed);
    expect(updated).not.toBe(list);
    expect(updated[0]?.title).toBe("Renamed");
    expect(updated[1]).toBe(s2);
  });

  it("canRevealSessionInSidebar resolves root in O(depth) using sessionsById without full-list sort", () => {
    const root = makeSession({ id: "root-1", title: "Active Root", cwd: "/repo/mira" });
    const child = makeSession({
      id: "child-1",
      parentSessionId: "root-1",
      cwd: "/repo/mira",
    });
    const archivedRoot = makeSession({
      id: "arch-1",
      title: "Archived Root",
      archived: true,
      cwd: "/repo/mira",
    });
    const sessionsById = {
      [root.id]: root,
      [child.id]: child,
      [archivedRoot.id]: archivedRoot,
    };
    const projects = [
      { id: "p1", name: "mira", path: "/repo/mira", collapsed: false, addedAt: 1, openedAt: 1 },
    ];

    expect(
      canRevealSessionInSidebar({
        targetSessionId: "child-1",
        sessions: [root, child, archivedRoot],
        sessionsById,
        projects,
        sessionTitles: { "root-1": "Active Root" },
        hasMessagesBySession: { "root-1": true },
      }),
    ).toBe(true);

    expect(
      canRevealSessionInSidebar({
        targetSessionId: "arch-1",
        sessions: [root, child, archivedRoot],
        sessionsById,
        projects,
        sessionTitles: { "arch-1": "Archived Root" },
        hasMessagesBySession: { "arch-1": true },
      }),
    ).toBe(false);
  });

  it("usePerfStore.recordUiMetrics short-circuits identical payloads without mutating reference", () => {
    const sample = {
      fps: 60,
      refreshRateHz: 60,
      frameTimeP95Ms: 16.7,
      jankFrames: 0,
      longTasks: 0,
      maxStallMs: 0,
      domNodes: 1200,
    };
    usePerfStore.getState().recordUiMetrics(sample);
    const ref1 = usePerfStore.getState().uiMetrics;
    usePerfStore.getState().recordUiMetrics({ ...sample });
    const ref2 = usePerfStore.getState().uiMetrics;
    expect(ref2).toBe(ref1);

    usePerfStore.getState().recordUiMetrics({ ...sample, fps: 58 });
    expect(usePerfStore.getState().uiMetrics.fps).toBe(58);
  });
});
