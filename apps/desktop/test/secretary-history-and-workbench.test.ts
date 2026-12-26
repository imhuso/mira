import type {
  SecretaryBoardSnapshot,
  SecretaryHistoryItem,
  UiClient,
} from "@mira/ui-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSecretaryHistoryRows } from "../src/components/SecretaryHistoryControl.tsx";
import {
  resetSecretaryStore,
  resolveSecretaryWorkbenchOpen,
  SECRETARY_WORKBENCH_PREF_KEY,
  setSecretaryCoreClientGetter,
  useSecretaryStore,
} from "../src/store/secretary-store.ts";
import {
  resetSessionStore,
  useSessionStore,
} from "../src/store/session-store.ts";

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  vi.stubGlobal("localStorage", mockStorage);
  return store;
}

function makeFakeBoard(activeSecretarySessionId: string | null): SecretaryBoardSnapshot {
  return {
    activeSecretarySessionId,
    config: {
      trustedProjects: [],
      visibleProjects: [],
      maxRunning: 3,
      maxGoalContinues: 10,
      model: "",
      driverModel: "",
    },
    runningCount: 0,
    dispatches: [],
    proposals: [],
    grants: [],
    schedules: [],
    notes: [],
  };
}

describe("Secretary workbench responsive open behavior & history selection", () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    resetSessionStore();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps workbench closed on small/overlay screens when entering secretary, and only opens on manual toggle", async () => {
    const calls: string[] = [];
    const fakeClient: UiClient = {
      dispatch: async (cmd) => {
        calls.push(cmd.name);
        return { sessionId: "sec-mobile-1" } as any;
      },
      query: async (q) => {
        calls.push(q.name);
        if (q.name === "secretary.board") {
          return makeFakeBoard("sec-mobile-1") as any;
        }
        return [] as any;
      },
      subscribe: () => () => {},
    };
    setSecretaryCoreClientGetter(() => fakeClient);
    resetSecretaryStore({ isOverlay: true });

    expect(useSecretaryStore.getState().workbenchOpen).toBe(false);

    const sid = await useSecretaryStore.getState().openSecretarySession();
    expect(sid).toBe("sec-mobile-1");
    expect(useSecretaryStore.getState().workbenchOpen).toBe(false);

    // Manual toggle opens transient overlay sheet without writing desktop wide preference
    useSecretaryStore.getState().toggleWorkbench();
    expect(useSecretaryStore.getState().workbenchOpen).toBe(true);
    expect(localStorage.getItem(SECRETARY_WORKBENCH_PREF_KEY)).toBeNull();
  });

  it("preserves wide-screen default open behavior and respects user manual close across secretary entries", async () => {
    const fakeClient: UiClient = {
      dispatch: async () => ({ sessionId: "sec-wide-1" }) as any,
      query: async () => makeFakeBoard("sec-wide-1") as any,
      subscribe: () => () => {},
    };
    setSecretaryCoreClientGetter(() => fakeClient);
    resetSecretaryStore({ isOverlay: false });

    // Desktop wide screen defaults to open
    expect(useSecretaryStore.getState().workbenchOpen).toBe(true);
    await useSecretaryStore.getState().openSecretarySession();
    expect(useSecretaryStore.getState().workbenchOpen).toBe(true);

    // User manually closes workbench -> remembered in localStorage and respected on next open
    useSecretaryStore.getState().setWorkbenchOpen(false);
    expect(useSecretaryStore.getState().workbenchOpen).toBe(false);
    expect(localStorage.getItem(SECRETARY_WORKBENCH_PREF_KEY)).toBe("0");

    await useSecretaryStore.getState().openSecretarySession();
    expect(useSecretaryStore.getState().workbenchOpen).toBe(false);

    // Shrinking into overlay and expanding back to wide preserves user preference
    useSecretaryStore.getState().syncViewportOverlay(true);
    expect(useSecretaryStore.getState().workbenchOpen).toBe(false);
    useSecretaryStore.getState().setWorkbenchOpen(true);
    expect(useSecretaryStore.getState().workbenchOpen).toBe(true);
    useSecretaryStore.getState().syncViewportOverlay(false);
    expect(useSecretaryStore.getState().workbenchOpen).toBe(false);
    expect(
      resolveSecretaryWorkbenchOpen({ isOverlay: false, userPref: null }),
    ).toBe(true);
  });

  it("formats history rows and updates active/archived state on resumeSecretarySession", async () => {
    const nowMs = new Date(2026, 11, 11, 14, 30, 0).getTime();
    const yesterdayMs = new Date(2026, 11, 10, 21, 15, 0).getTime();
    const items: readonly SecretaryHistoryItem[] = [
      {
        id: "sec-today",
        title: "秘书",
        createdAt: nowMs - 3_600_000,
        lastActiveAt: nowMs - 1_800_000,
        archived: false,
        active: true,
      },
      {
        id: "sec-yesterday",
        title: "巡检所有前端 PR 状态",
        createdAt: yesterdayMs,
        lastActiveAt: yesterdayMs + 60_000,
        archived: true,
        active: false,
      },
    ];

    const rows = buildSecretaryHistoryRows({
      items,
      activeSessionId: "sec-yesterday",
      defaultTitle: "Secretary",
      locale: "en",
      nowMs,
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      displayTitle: "Secretary",
      selected: false,
      badgeKind: "current",
    });
    expect(rows[1]).toMatchObject({
      displayTitle: "巡检所有前端 PR 状态",
      selected: true,
      badgeKind: "archived",
    });

    let currentItems = [...items];
    const fakeClient: UiClient = {
      dispatch: async (cmd) => {
        if (cmd.name === "secretary.resume") {
          const targetId = (cmd.payload as { sessionId: string }).sessionId;
          currentItems = currentItems.map((it) => ({
            ...it,
            active: it.id === targetId,
            archived: it.id !== targetId,
            lastActiveAt: it.id === targetId ? nowMs : it.lastActiveAt,
          }));
          return {
            sessionId: targetId,
            session: {
              id: targetId,
              runtimeId: "pi",
              cwd: "/tmp/sec",
              status: "idle",
              permissionMode: "default",
              createdAt: yesterdayMs,
              lastActiveAt: nowMs,
              archived: false,
              metadata: { role: "secretary", resumedAt: nowMs },
            },
          } as any;
        }
        return {} as any;
      },
      query: async (q) => {
        if (q.name === "secretary.history") return currentItems as any;
        if (q.name === "secretary.board") {
          const active = currentItems.find((i) => i.active)?.id ?? null;
          return makeFakeBoard(active) as any;
        }
        return [] as any;
      },
      subscribe: () => () => {},
    };
    setSecretaryCoreClientGetter(() => fakeClient);
    resetSecretaryStore({ isOverlay: false });

    const loaded = await useSecretaryStore.getState().fetchHistory();
    expect(loaded.map((i) => i.id)).toEqual(["sec-today", "sec-yesterday"]);

    const resumed = await useSecretaryStore
      .getState()
      .resumeSecretarySession("sec-yesterday");
    expect(resumed?.id).toBe("sec-yesterday");
    expect(resumed?.archived).toBe(false);
    expect(
      useSecretaryStore
        .getState()
        .history.find((i) => i.id === "sec-yesterday"),
    ).toMatchObject({
      active: true,
      archived: false,
    });
  });

  it("keeps the current conversation while a switch waits for the busy secretary", async () => {
    const payloads: unknown[] = [];
    let busy = true;
    const fakeClient: UiClient = {
      dispatch: async <_P, R>(cmd: { readonly payload: unknown }) => {
        payloads.push(cmd.payload);
        return (busy ? { sessionId: "sec-1", switchPending: true } : { sessionId: "sec-2" }) as R;
      },
      query: async <_P, R>() => makeFakeBoard("sec-1") as R,
      subscribe: () => () => {},
    };
    setSecretaryCoreClientGetter(() => fakeClient);
    resetSecretaryStore({ isOverlay: false });

    const store = useSecretaryStore.getState();
    expect(await store.openSecretarySession({ createNew: true })).toBe("sec-1");
    expect(useSecretaryStore.getState().switchPendingFrom).toBe("sec-1");
    busy = false;
    expect(await store.openSecretarySession({ createNew: true, interrupt: true })).toBe("sec-2");
    expect(useSecretaryStore.getState().switchPendingFrom).toBeNull();
    expect(payloads).toEqual([{ new: true }, { new: true, interrupt: true }]);
  });

  it("never disposes an idle secretary session when switching to another thread or starting a new thread", () => {
    useSessionStore.setState({
      sessions: [
        {
          id: "sec-1",
          runtimeId: "pi",
          cwd: "/tmp/mira-sec",
          status: "idle",
          permissionMode: "default",
          createdAt: 1000,
          title: "秘书",
          metadata: { role: "secretary" },
        },
        {
          id: "proj-1",
          runtimeId: "pi",
          cwd: "/tmp/proj",
          status: "idle",
          permissionMode: "default",
          createdAt: 2000,
          title: "Project task",
        },
      ],
      activeSessionId: "sec-1",
    });

    useSessionStore.getState().selectSession("proj-1");
    expect(
      useSessionStore.getState().sessions.some((s) => s.id === "sec-1"),
    ).toBe(true);

    useSessionStore.getState().selectSession("sec-1");
    useSessionStore.getState().startNewThread("/tmp/proj");
    expect(
      useSessionStore.getState().sessions.some((s) => s.id === "sec-1"),
    ).toBe(true);

    // Replacing an archived summary with an unarchived Core summary (omitted `archived` field) clears `archived`
    useSessionStore.getState().upsertSessionSummary({
      id: "sec-1",
      runtimeId: "pi",
      cwd: "/tmp/mira-sec",
      status: "idle",
      permissionMode: "default",
      createdAt: 1000,
      archived: true,
      metadata: { role: "secretary" },
    });
    expect(useSessionStore.getState().sessionsById["sec-1"]?.archived).toBe(
      true,
    );
    useSessionStore.getState().upsertSessionSummary({
      id: "sec-1",
      runtimeId: "pi",
      cwd: "/tmp/mira-sec",
      status: "idle",
      permissionMode: "default",
      createdAt: 1000,
      metadata: { role: "secretary", resumedAt: 3000 },
    });
    expect(
      Boolean(useSessionStore.getState().sessionsById["sec-1"]?.archived),
    ).toBe(false);
  });
});
