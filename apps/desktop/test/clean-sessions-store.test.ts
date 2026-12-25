import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCleanSessionsStore } from "../src/store/clean-sessions-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

describe("useCleanSessionsStore background archiving", () => {
  const originalCleanSessions = useSessionStore.getState().cleanSessions;
  const originalUnarchiveSessions = useSessionStore.getState().unarchiveSessions;

  beforeEach(() => {
    useCleanSessionsStore.setState({ scope: null, archiving: null });
    useToastStore.setState({ items: [] });
  });

  afterEach(() => {
    useSessionStore.setState({
      cleanSessions: originalCleanSessions,
      unarchiveSessions: originalUnarchiveSessions,
    });
    vi.restoreAllMocks();
  });

  it("moves archive to background on close and replaces persistent toast with success + undo", async () => {
    let resolveArchive!: (val: {
      cleanedCount: number;
      sessionIds: readonly string[];
      skippedUndelivered: readonly [];
      archivedSessionIds: readonly string[];
    }) => void;
    const cleanSpy = vi.fn(
      () =>
        new Promise<{
          cleanedCount: number;
          sessionIds: readonly string[];
          skippedUndelivered: readonly [];
          archivedSessionIds: readonly string[];
        }>((resolve) => {
          resolveArchive = resolve;
        }),
    );
    const unarchiveSpy = vi.fn(async () => ({
      ok: true as const,
      restored: ["s1", "s2"],
      restoredCount: 2,
      failedCount: 0,
      failed: [],
    }));
    useSessionStore.setState({
      cleanSessions: cleanSpy,
      unarchiveSessions: unarchiveSpy,
    });

    useCleanSessionsStore.getState().openCleanSessions({
      kind: "project",
      projectCwd: "/repo/demo",
      projectName: "demo",
    });

    const runPromise = useCleanSessionsStore.getState().startBatchArchive({
      projectCwd: "/repo/demo",
      sessionIds: ["s1", "s2"],
    });

    expect(useCleanSessionsStore.getState().archiving).toMatchObject({
      count: 2,
      background: false,
      toastId: "clean-sessions-archive",
    });

    // Closing dialog mid-archive transitions to background with persistent toast.
    useCleanSessionsStore.getState().closeCleanSessions();
    expect(useCleanSessionsStore.getState().scope).toBeNull();
    expect(useCleanSessionsStore.getState().archiving?.background).toBe(true);

    const progressToast = useToastStore
      .getState()
      .items.find((t) => t.id === "clean-sessions-archive");
    expect(progressToast).toBeDefined();
    expect(progressToast?.durationMs).toBe(0);

    resolveArchive({
      cleanedCount: 2,
      sessionIds: ["s1", "s2"],
      skippedUndelivered: [],
      archivedSessionIds: ["s1", "s2"],
    });
    await runPromise;

    expect(useCleanSessionsStore.getState().archiving).toBeNull();
    const doneToast = useToastStore
      .getState()
      .items.find((t) => t.id === "clean-sessions-archive");
    expect(doneToast?.tone).toBe("success");
    expect(doneToast?.durationMs).toBe(6000);
    expect(doneToast?.action).toBeDefined();

    doneToast?.action?.onClick();
    await vi.waitFor(() => {
      expect(unarchiveSpy).toHaveBeenCalledWith(["s1", "s2"]);
    });
  });

  it("dismisses the in-progress toast when no sessions were archived", async () => {
    let resolveArchive!: (val: {
      cleanedCount: number;
      sessionIds: readonly string[];
      skippedUndelivered: readonly [];
      archivedSessionIds: readonly string[];
    }) => void;
    useSessionStore.setState({
      cleanSessions: vi.fn(
        () =>
          new Promise<{
            cleanedCount: number;
            sessionIds: readonly string[];
            skippedUndelivered: readonly [];
            archivedSessionIds: readonly string[];
          }>((resolve) => {
            resolveArchive = resolve;
          }),
      ),
    });

    useCleanSessionsStore.getState().openCleanSessions({ kind: "global" });
    const runPromise = useCleanSessionsStore.getState().startBatchArchive({
      sessionIds: ["s1"],
    });
    useCleanSessionsStore.getState().closeCleanSessions();

    expect(
      useToastStore.getState().items.some((t) => t.id === "clean-sessions-archive"),
    ).toBe(true);

    resolveArchive({
      cleanedCount: 0,
      sessionIds: [],
      skippedUndelivered: [],
      archivedSessionIds: [],
    });
    await runPromise;

    expect(useCleanSessionsStore.getState().archiving).toBeNull();
    const toastAfter = useToastStore
      .getState()
      .items.find((t) => t.id === "clean-sessions-archive");
    expect(toastAfter?.closing).toBe(true);
  });

  it("clears archiving state and shows humanized error toast on rejection", async () => {
    useSessionStore.setState({
      cleanSessions: vi.fn(async () => {
        throw new Error("network disconnected");
      }),
    });

    useCleanSessionsStore.getState().openCleanSessions({ kind: "global" });
    await useCleanSessionsStore.getState().startBatchArchive({
      sessionIds: ["s1"],
    });

    expect(useCleanSessionsStore.getState().archiving).toBeNull();
    const errToast = useToastStore
      .getState()
      .items.find((t) => t.id === "clean-sessions-archive");
    expect(errToast?.tone).toBe("error");
    expect(errToast?.message.length).toBeGreaterThan(0);
  });
});
