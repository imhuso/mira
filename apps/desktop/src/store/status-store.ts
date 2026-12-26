import type {
  StatusItem,
  StatusItemGroup,
  StatusLineConfig,
  StatusLinePreset,
  StatusSnapshot,
  StatusUsageDisplayMode,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";
import { isDesktopDuplicateStatusId } from "../lib/status-line-layout.ts";

export const DEFAULT_LEFT_ORDER: readonly string[] = [
  "runtime.current",
  "git.branch",
  "git.pr",
  "team.mode",
  "team.agents",
  "bash.jobs",
];

export const DEFAULT_CENTER_ORDER: readonly string[] = ["session.context"];

export const DEFAULT_RIGHT_ORDER: readonly string[] = [
  "session.tokens",
  "session.cache",
  "session.cost",
  "session.usage",
  "session.time",
];

export const PRESET_HIDDEN: Readonly<
  Record<Exclude<StatusLinePreset, "custom">, readonly string[]>
> = {
  minimal: [
    "runtime.current",
    "session.tokens",
    "session.cache",
    "session.time",
  ],
  default: ["session.time"],
  full: [],
};

let statusClientGetter: (() => Pick<UiClient, "dispatch" | "query">) | null =
  null;

export function registerStatusClientGetter(
  getter: () => Pick<UiClient, "dispatch" | "query">,
): void {
  statusClientGetter = getter;
}

function getStatusClient(): Pick<UiClient, "dispatch" | "query"> | null {
  return statusClientGetter ? statusClientGetter() : null;
}

function isFixtureMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("fixture") === "demo"
  );
}

function buildFixtureSnapshot(
  sessionId: string,
  cfg: StatusLineConfig,
): StatusSnapshot {
  const hiddenSet = new Set(cfg.hidden);
  const leftOrder = cfg.leftOrder ?? DEFAULT_LEFT_ORDER;
  const rightOrder = cfg.rightOrder ?? DEFAULT_RIGHT_ORDER;

  const groupOverride = new Map<string, StatusItemGroup>();
  const orderIndex = new Map<string, number>();
  const register = (ids: readonly string[], group: StatusItemGroup) => {
    ids.forEach((id, idx) => {
      if (!groupOverride.has(id)) {
        groupOverride.set(id, group);
        orderIndex.set(id, idx);
      }
    });
  };
  register(leftOrder, "left");
  register(rightOrder, "right");

  const baseItems: StatusItem[] = [
    {
      id: "git.branch",
      group: "left",
      priority: 100,
      icon: "git-branch",
      text: "main ↑1 *2 +1 ?1",
      tooltip: "main · ↑1 · *2 modified · +1 staged · ?1 untracked",
      command: { id: "git.branches", input: { cwd: "." } },
    },
    {
      id: "runtime.current",
      group: "left",
      priority: 80,
      icon: "cpu",
      text: "PI",
      tooltip: "PI",
    },
    {
      id: "session.context",
      group: "center",
      priority: 95,
      icon: "gauge",
      text: "28%",
      progress: 0.28,
      segments: [
        { id: "system", label: "System 17.9k", ratio: 0.09, tone: "system" },
        { id: "tools", label: "Tools 6.2k", ratio: 0.031, tone: "tools" },
        { id: "files", label: "Files 7.3k", ratio: 0.036, tone: "files" },
        { id: "toolResults", label: "Tool results 11.8k", ratio: 0.059, tone: "toolResults" },
        { id: "conversation", label: "Conversation 12.8k", ratio: 0.064, tone: "conversation" },
      ],
      tooltip: "56.0k / 200k (28%) · in 18.0k, cache 26.0k, out 8.0k, reasoning 4.0k",
      command: { id: "session.compact", input: { sessionId } },
    },
    {
      id: "session.tokens",
      group: "right",
      priority: 85,
      icon: "arrow-up-down",
      text: "↑44.0k ↓12.0k",
      tooltip: "Input 44.0k · Output 12.0k · Cache read 26.0k",
    },
    {
      id: "session.cache",
      group: "right",
      priority: 75,
      icon: "zap",
      text: "74%",
      progress: 0.74,
      tooltip: "Cache hit 74% · read 26.0k · write 2.4k · input 6.8k",
    },
    {
      id: "session.cost",
      group: "right",
      priority: 70,
      icon: "coins",
      text: "$0.042",
      tooltip: "Session cost: $0.042",
    },
    {
      id: "session.time",
      group: "right",
      priority: 65,
      icon: "clock",
      text: "1m24s",
      timing: {
        baseActiveMs: 84_000,
        sessionCreatedAt: Date.now() - 250_000,
      },
      tooltip: "Active 1m24s · Session 4m10s",
    },
  ];

  const groupRank: Record<StatusItemGroup, number> = {
    left: 0,
    center: 1,
    right: 2,
  };

  const items = cfg.enabled
    ? baseItems
        .filter((it) => !hiddenSet.has(it.id))
        .map((it) => {
          if (it.id === "session.context") {
            return { ...it, group: "center" as const };
          }
          const overridden = groupOverride.get(it.id);
          return overridden && overridden !== it.group
            ? { ...it, group: overridden }
            : it;
        })
        .sort((a, b) => {
          if (a.group !== b.group) {
            return groupRank[a.group] - groupRank[b.group];
          }
          const idxA = orderIndex.get(a.id) ?? 999;
          const idxB = orderIndex.get(b.id) ?? 999;
          return idxA - idxB;
        })
    : [];

  return {
    sessionId,
    enabled: cfg.enabled,
    preset: cfg.preset,
    hidden: cfg.hidden,
    leftOrder,
    centerOrder: [...DEFAULT_CENTER_ORDER],
    rightOrder,
    usageDisplay: cfg.usageDisplay ?? "used",
    items,
    updatedAt: Date.now(),
  };
}

export interface StatusConfigureInput {
  readonly enabled?: boolean;
  readonly preset?: StatusLinePreset;
  readonly hidden?: readonly string[];
  readonly leftOrder?: readonly string[];
  readonly centerOrder?: readonly string[];
  readonly rightOrder?: readonly string[];
  readonly usageDisplay?: StatusUsageDisplayMode;
}

export interface StatusStoreState {
  readonly enabled: boolean;
  readonly preset: StatusLinePreset;
  readonly hidden: readonly string[];
  readonly leftOrder: readonly string[];
  readonly centerOrder: readonly string[];
  readonly rightOrder: readonly string[];
  readonly usageDisplay: StatusUsageDisplayMode;
  readonly snapshotsBySession: Readonly<Record<string, StatusSnapshot>>;
  fetchConfig: () => Promise<void>;
  fetchSnapshot: (sessionId: string) => Promise<void>;
  configure: (patch: StatusConfigureInput) => Promise<void>;
  setPreset: (preset: Exclude<StatusLinePreset, "custom">) => Promise<void>;
  setUsageDisplay: (usageDisplay: StatusUsageDisplayMode) => Promise<void>;
  toggleItem: (id: string) => Promise<void>;
  /** Move an item to `targetGroup` ("left" | "right") at `targetIndex`. */
  moveItem: (
    id: string,
    targetGroup: "left" | "right",
    targetIndex: number,
  ) => Promise<void>;
  applySnapshot: (snapshot: StatusSnapshot) => void;
  applyConfig: (config: StatusLineConfig) => void;
  removeSessions: (sessionIds: readonly string[]) => void;
  clearSnapshots: () => void;
}

function shallowEqualStrings(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function reuseStringArray(
  prev: readonly string[],
  next: readonly string[],
): readonly string[] {
  return shallowEqualStrings(prev, next) ? prev : next;
}

function sanitizeSideOrder(
  ids: readonly string[] | undefined,
  fallback: readonly string[],
): readonly string[] {
  if (!ids) return [...fallback];
  return ids.filter(
    (id) =>
      id !== "memory.status" &&
      id !== "workspace.path" &&
      id !== "session.context" &&
      !isDesktopDuplicateStatusId(id),
  );
}

export const useStatusStore = create<StatusStoreState>((set, get) => ({
  enabled: true,
  preset: "default",
  hidden: [...PRESET_HIDDEN.default],
  leftOrder: [...DEFAULT_LEFT_ORDER],
  centerOrder: [...DEFAULT_CENTER_ORDER],
  rightOrder: [...DEFAULT_RIGHT_ORDER],
  usageDisplay: "used",
  snapshotsBySession: {},

  async fetchConfig() {
    if (isFixtureMode()) return;
    const client = getStatusClient();
    if (!client) return;
    try {
      const cfg = await client.dispatch<
        Record<string, never>,
        StatusLineConfig
      >({
        name: "status.configure",
        payload: {},
      });
      if (cfg && typeof cfg.enabled === "boolean") {
        get().applyConfig(cfg);
      }
    } catch {
      // Ignore transient disconnect errors
    }
  },

  async fetchSnapshot(sessionId: string) {
    if (!sessionId) return;
    if (isFixtureMode()) {
      const s = get();
      const snap = buildFixtureSnapshot(sessionId, {
        enabled: s.enabled,
        preset: s.preset,
        hidden: s.hidden,
        leftOrder: s.leftOrder,
        centerOrder: s.centerOrder,
        rightOrder: s.rightOrder,
        usageDisplay: s.usageDisplay,
      });
      set((prev) => ({
        snapshotsBySession: {
          ...prev.snapshotsBySession,
          [sessionId]: snap,
        },
      }));
      return;
    }
    const client = getStatusClient();
    if (!client) return;
    try {
      const snap = await client.query<
        { sessionId: string },
        StatusSnapshot
      >({
        name: "status.get",
        params: { sessionId },
      });
      if (snap && typeof snap.sessionId === "string") {
        get().applySnapshot(snap);
      }
    } catch {
      // Ignore transient errors
    }
  },

  async configure(patch) {
    const prev = get();
    const hasLayoutPatch =
      patch.hidden !== undefined ||
      patch.leftOrder !== undefined ||
      patch.centerOrder !== undefined ||
      patch.rightOrder !== undefined;

    const nextUsageDisplay: StatusUsageDisplayMode =
      patch.usageDisplay !== undefined ? patch.usageDisplay : prev.usageDisplay;

    let nextCfg: StatusLineConfig;
    if (patch.preset && patch.preset !== "custom" && !hasLayoutPatch) {
      nextCfg = {
        enabled: patch.enabled !== undefined ? patch.enabled : prev.enabled,
        preset: patch.preset,
        hidden: [...PRESET_HIDDEN[patch.preset]],
        leftOrder: [...DEFAULT_LEFT_ORDER],
        centerOrder: [...DEFAULT_CENTER_ORDER],
        rightOrder: [...DEFAULT_RIGHT_ORDER],
        usageDisplay: nextUsageDisplay,
      };
    } else {
      nextCfg = {
        enabled: patch.enabled !== undefined ? patch.enabled : prev.enabled,
        preset: patch.preset ?? (hasLayoutPatch ? "custom" : prev.preset),
        hidden: patch.hidden !== undefined ? [...patch.hidden] : [...prev.hidden],
        leftOrder:
          patch.leftOrder !== undefined
            ? [...patch.leftOrder]
            : [...prev.leftOrder],
        centerOrder: [...DEFAULT_CENTER_ORDER],
        rightOrder:
          patch.rightOrder !== undefined
            ? [...patch.rightOrder]
            : [...prev.rightOrder],
        usageDisplay: nextUsageDisplay,
      };
    }

    set({
      enabled: nextCfg.enabled,
      preset: nextCfg.preset,
      hidden: nextCfg.hidden,
      leftOrder: nextCfg.leftOrder ?? [...DEFAULT_LEFT_ORDER],
      centerOrder: [...DEFAULT_CENTER_ORDER],
      rightOrder: nextCfg.rightOrder ?? [...DEFAULT_RIGHT_ORDER],
      usageDisplay: nextCfg.usageDisplay ?? "used",
    });

    if (isFixtureMode()) {
      const nextSnapshots: Record<string, StatusSnapshot> = {};
      for (const sid of Object.keys(get().snapshotsBySession)) {
        nextSnapshots[sid] = buildFixtureSnapshot(sid, nextCfg);
      }
      set({ snapshotsBySession: nextSnapshots });
      return;
    }

    const client = getStatusClient();
    if (!client) return;
    try {
      const serverCfg = await client.dispatch<
        StatusConfigureInput,
        StatusLineConfig
      >({
        name: "status.configure",
        payload: patch,
      });
      if (serverCfg && typeof serverCfg.enabled === "boolean") {
        get().applyConfig(serverCfg);
      }
    } catch {
      set({
        enabled: prev.enabled,
        preset: prev.preset,
        hidden: prev.hidden,
        leftOrder: prev.leftOrder,
        centerOrder: prev.centerOrder,
        rightOrder: prev.rightOrder,
        usageDisplay: prev.usageDisplay,
      });
    }
  },

  async setPreset(preset) {
    await get().configure({ preset });
  },

  async setUsageDisplay(usageDisplay) {
    await get().configure({ usageDisplay });
  },

  async toggleItem(id) {
    const { hidden } = get();
    const isHidden = hidden.includes(id);
    const nextHidden = isHidden
      ? hidden.filter((item) => item !== id)
      : [...hidden, id];
    await get().configure({ hidden: nextHidden });
  },

  async moveItem(id, targetGroup, targetIndex) {
    const { leftOrder, rightOrder } = get();
    const nextLeft = leftOrder.filter((x) => x !== id);
    const nextRight = rightOrder.filter((x) => x !== id);
    const targetList = targetGroup === "left" ? nextLeft : nextRight;
    const clampedIdx = Math.max(0, Math.min(targetList.length, targetIndex));
    targetList.splice(clampedIdx, 0, id);

    // No-op if nothing changed
    if (
      nextLeft.length === leftOrder.length &&
      nextRight.length === rightOrder.length &&
      nextLeft.every((v, i) => v === leftOrder[i]) &&
      nextRight.every((v, i) => v === rightOrder[i])
    ) {
      return;
    }

    await get().configure({
      leftOrder: nextLeft,
      rightOrder: nextRight,
    });
  },

  applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot.sessionId !== "string") return;
    set((s) => {
      const nextHidden = Array.isArray(snapshot.hidden)
        ? reuseStringArray(s.hidden, snapshot.hidden)
        : s.hidden;
      const nextLeft = reuseStringArray(
        s.leftOrder,
        sanitizeSideOrder(snapshot.leftOrder, s.leftOrder),
      );
      const nextCenter = reuseStringArray(s.centerOrder, DEFAULT_CENTER_ORDER);
      const nextRight = reuseStringArray(
        s.rightOrder,
        sanitizeSideOrder(snapshot.rightOrder, s.rightOrder),
      );
      return {
        enabled: snapshot.enabled,
        preset: snapshot.preset ?? s.preset,
        hidden: nextHidden,
        leftOrder: nextLeft,
        centerOrder: nextCenter,
        rightOrder: nextRight,
        usageDisplay: snapshot.usageDisplay ?? s.usageDisplay,
        snapshotsBySession: {
          ...s.snapshotsBySession,
          [snapshot.sessionId]: snapshot,
        },
      };
    });
  },

  applyConfig(config) {
    if (!config || typeof config.enabled !== "boolean") return;
    set((s) => ({
      enabled: config.enabled,
      preset: config.preset ?? s.preset,
      hidden: reuseStringArray(
        s.hidden,
        Array.isArray(config.hidden) ? config.hidden : [],
      ),
      leftOrder: reuseStringArray(
        s.leftOrder,
        sanitizeSideOrder(config.leftOrder, DEFAULT_LEFT_ORDER),
      ),
      centerOrder: reuseStringArray(s.centerOrder, DEFAULT_CENTER_ORDER),
      rightOrder: reuseStringArray(
        s.rightOrder,
        sanitizeSideOrder(config.rightOrder, DEFAULT_RIGHT_ORDER),
      ),
      usageDisplay: config.usageDisplay ?? "used",
    }));
  },

  removeSessions(sessionIds) {
    if (sessionIds.length === 0) return;
    set((s) => {
      let changed = false;
      for (const id of sessionIds) {
        if (id in s.snapshotsBySession) {
          changed = true;
          break;
        }
      }
      if (!changed) return s;
      const removeSet = new Set(sessionIds);
      const next: Record<string, StatusSnapshot> = {};
      for (const [k, v] of Object.entries(s.snapshotsBySession)) {
        if (!removeSet.has(k)) {
          next[k] = v;
        }
      }
      return { snapshotsBySession: next };
    });
  },

  clearSnapshots() {
    set((s) =>
      Object.keys(s.snapshotsBySession).length === 0
        ? s
        : { snapshotsBySession: {} },
    );
  },
}));
