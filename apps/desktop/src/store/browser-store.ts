import {
  BROWSER_CURSOR_TOPIC,
  BROWSER_PROFILES_UPDATED_TOPIC,
  BROWSER_TABS_UPDATED_TOPIC,
  type BrowserActuationRule,
  type BrowserCursorEvent,
  type BrowserEngineStatus,
  type BrowserProfileHostPreference,
  type BrowserProfileScope,
  type BrowserProfileSnapshotView,
  type BrowserProfileView,
  type BrowserTabView,
  type UiClient,
} from "@mira/ui-api";
import { create } from "zustand";

export const EMPTY_BROWSER_TABS: readonly BrowserTabView[] = [];
export const EMPTY_BROWSER_PROFILES: readonly BrowserProfileView[] = [];
export const EMPTY_BROWSER_RULES: readonly BrowserActuationRule[] = [];

/** The view stays where the user put it for this long after their last interaction. */
const USER_HOLD_MS = 8_000;

let clientGetter: (() => UiClient) | null = null;
let activeSessionGetter: () => string | null = () => null;
let subscriptionsInstalled = false;
let lastProfilesCwd: string | undefined;
let profilesRequestSeq = 0;

/**
 * In desktop state, `sessionStore.cwd` defaults to `"."` before a project is opened.
 * Omit placeholder values so Core never resolves them to its own repo root.
 */
function normalizeBrowserCwd(cwd?: string): string | undefined {
  const trimmed = cwd?.trim();
  return trimmed && trimmed !== "." ? trimmed : undefined;
}

/** Agent tab of the session on screen; without one, of the session whose tab is shown. */
function isForegroundAgentTab(
  tab: BrowserTabView,
  selected: BrowserTabView | undefined,
): boolean {
  if (tab.controlState !== "agent" && tab.controlState !== "paused_auth") return false;
  const sessionId = activeSessionGetter() ?? selected?.rootSessionId;
  return (
    !sessionId ||
    !tab.rootSessionId ||
    tab.rootSessionId === sessionId ||
    tab.ownerSessionId === sessionId
  );
}

/** The user is operating the browser, or finishing a sign-in the agent waits for. */
function isViewHeld(state: BrowserStoreState, selected: BrowserTabView | undefined): boolean {
  return (
    Boolean(selected) &&
    ((state.inspectorVisible && selected!.controlState === "paused_auth") ||
      Date.now() - state.lastUserInteractionAt < USER_HOLD_MS)
  );
}

export function bindBrowserStoreClient(
  getter: () => UiClient,
  getActiveSessionId: () => string | null,
): void {
  clientGetter = getter;
  activeSessionGetter = getActiveSessionId;
  if (subscriptionsInstalled) return;
  subscriptionsInstalled = true;

  const client = getter();
  client.subscribe<{ readonly tabs: readonly BrowserTabView[] }>(
    BROWSER_TABS_UPDATED_TOPIC,
    (ev) => {
      useBrowserStore.getState().applyTabsSnapshot(ev.payload?.tabs ?? EMPTY_BROWSER_TABS);
    },
  );
  client.subscribe<BrowserCursorEvent>(BROWSER_CURSOR_TOPIC, (ev) => {
    if (ev.payload?.tabId) {
      useBrowserStore.getState().applyCursorEvent(ev.payload);
    }
  });
  client.subscribe<{ readonly profiles: readonly BrowserProfileView[] }>(
    BROWSER_PROFILES_UPDATED_TOPIC,
    (ev) => {
      if (lastProfilesCwd) {
        // Core broadcasts only global profiles; re-query with the active project cwd
        // so project-scoped profiles like `default` do not disappear from the UI.
        void useBrowserStore.getState().refreshProfiles(lastProfilesCwd).catch(() => {});
        return;
      }
      if (Array.isArray(ev.payload?.profiles)) {
        useBrowserStore.setState({ profiles: ev.payload.profiles });
      }
    },
  );
}

function requireClient(): UiClient {
  if (!clientGetter) {
    throw new Error("Core client is not initialized");
  }
  return clientGetter();
}

export interface BrowserStoreState {
  readonly tabs: readonly BrowserTabView[];
  readonly selectedTabId: string | null;
  readonly cursorsByTab: Readonly<Record<string, BrowserCursorEvent>>;
  readonly profiles: readonly BrowserProfileView[];
  readonly snapshotsByProfile: Readonly<Record<string, readonly BrowserProfileSnapshotView[]>>;
  readonly rules: readonly BrowserActuationRule[];
  readonly engineStatus: BrowserEngineStatus | null;
  readonly unreadActivityTabIds: readonly string[];
  readonly autoFocusRequestNonce: number;
  readonly explicitOpenRequestNonce: number;
  readonly hydratedTabsOnce: boolean;
  readonly lastUserInteractionAt: number;
  /** Browser inspector (or pop-out) is currently showing the selected tab. View state only. */
  readonly inspectorVisible: boolean;
  readonly loading: boolean;

  selectTab: (tabId: string | null) => void;
  noteUserInteraction: () => void;
  setInspectorVisible: (visible: boolean) => void;
  markTabSeen: (tabId?: string | null) => void;
  requestOpenBrowserInspector: (tabId?: string) => void;
  applyTabsSnapshot: (tabs: readonly BrowserTabView[]) => void;
  applyCursorEvent: (ev: BrowserCursorEvent) => void;

  refreshAll: (cwd?: string) => Promise<void>;
  refreshTabs: () => Promise<readonly BrowserTabView[]>;
  refreshProfiles: (cwd?: string) => Promise<readonly BrowserProfileView[]>;
  refreshRules: (cwd?: string) => Promise<readonly BrowserActuationRule[]>;
  refreshEngineStatus: () => Promise<BrowserEngineStatus>;

  openUrl: (input: {
    readonly url: string;
    readonly tabId?: string;
    readonly profile?: string;
    readonly fork?: string;
    readonly cwd?: string;
  }) => Promise<BrowserTabView>;
  act: (input: Record<string, unknown>) => Promise<void>;
  captureScreenshot: (tabId?: string) => Promise<{
    readonly path: string;
    readonly sha256: string;
    readonly url: string;
  }>;
  takeoverTab: (tabId: string) => Promise<BrowserTabView>;
  resumeTab: (tabId: string) => Promise<BrowserTabView>;
  closeTab: (tabId: string) => Promise<void>;

  createProfile: (input: {
    readonly name: string;
    readonly scope?: BrowserProfileScope;
    readonly cwd?: string;
    readonly description?: string;
    readonly startUrl?: string;
  }) => Promise<BrowserProfileView>;
  loginProfile: (name: string, url?: string, cwd?: string) => Promise<BrowserTabView>;
  setProfileHost: (
    name: string,
    hostPreference: BrowserProfileHostPreference,
    cwd?: string,
  ) => Promise<void>;
  clearProfile: (name: string, cwd?: string) => Promise<void>;
  deleteProfile: (name: string, cwd?: string) => Promise<void>;
  loadSnapshots: (name: string, cwd?: string) => Promise<readonly BrowserProfileSnapshotView[]>;
  createSnapshot: (
    name: string,
    snapshotName?: string,
    cwd?: string,
  ) => Promise<BrowserProfileSnapshotView>;
  restoreSnapshot: (
    name: string,
    snapId?: string,
    cwd?: string,
  ) => Promise<BrowserProfileSnapshotView>;

  saveGlobalRules: (rules: readonly BrowserActuationRule[]) => Promise<void>;
  installManagedEngine: () => Promise<BrowserEngineStatus>;
  setExternalCdp: (input: {
    readonly enabled: boolean;
    readonly url?: string;
    readonly confirmedRisk?: boolean;
  }) => Promise<BrowserEngineStatus>;
}

/** Local arrival time of each cursor event; Core's clock may differ from this one. */
export const cursorReceivedAt = new WeakMap<BrowserCursorEvent, number>();

export const useBrowserStore = create<BrowserStoreState>((set, get) => ({
  tabs: EMPTY_BROWSER_TABS,
  selectedTabId: null,
  cursorsByTab: {},
  profiles: EMPTY_BROWSER_PROFILES,
  snapshotsByProfile: {},
  rules: EMPTY_BROWSER_RULES,
  engineStatus: null,
  unreadActivityTabIds: [],
  autoFocusRequestNonce: 0,
  explicitOpenRequestNonce: 0,
  hydratedTabsOnce: false,
  lastUserInteractionAt: 0,
  inspectorVisible: false,
  loading: false,

  selectTab(tabId) {
    set((state) => ({
      selectedTabId: tabId,
      unreadActivityTabIds: tabId
        ? state.unreadActivityTabIds.filter((id) => id !== tabId)
        : state.unreadActivityTabIds,
    }));
  },

  noteUserInteraction() {
    set({ lastUserInteractionAt: Date.now() });
  },

  setInspectorVisible(visible) {
    if (get().inspectorVisible !== visible) set({ inspectorVisible: visible });
  },

  markTabSeen(tabId) {
    set((state) => ({
      unreadActivityTabIds: tabId
        ? state.unreadActivityTabIds.filter((id) => id !== tabId)
        : [],
    }));
  },

  requestOpenBrowserInspector(tabId) {
    set((state) => ({
      ...(tabId ? { selectedTabId: tabId } : {}),
      explicitOpenRequestNonce: state.explicitOpenRequestNonce + 1,
      unreadActivityTabIds: [],
    }));
  },

  applyTabsSnapshot(nextTabs) {
    set((state) => {
      // First hydration (e.g. when detached pop-out window opens with `?tabId=...`):
      // honor explicit initial `selectedTabId` if present instead of treating all existing tabs as newly opened.
      if (!state.hydratedTabsOnce) {
        const preserved =
          state.selectedTabId && nextTabs.some((t) => t.id === state.selectedTabId)
            ? state.selectedTabId
            : (nextTabs
                .filter((t) => t.controlState === "agent" || t.controlState === "paused_auth")
                .slice(-1)[0]?.id ??
              nextTabs[nextTabs.length - 1]?.id ??
              null);
        return {
          tabs: nextTabs,
          selectedTabId: preserved,
          hydratedTabsOnce: true,
        };
      }

      const prevById = new Map(state.tabs.map((t) => [t.id, t] as const));
      const newlyOpenedTabs = nextTabs.filter((t) => !prevById.has(t.id));
      const newlyOpenedAgentTabs = newlyOpenedTabs.filter(
        (t) => t.controlState === "agent" || t.controlState === "paused_auth",
      );
      const newlyPausedTabs = nextTabs.filter((t) => {
        const prev = prevById.get(t.id);
        return t.controlState === "paused_auth" && prev?.controlState !== "paused_auth";
      });
      const newlyActivatedAgentTabs = nextTabs.filter((t) => {
        const prev = prevById.get(t.id);
        return Boolean(prev) && t.controlState === "agent" && prev?.controlState !== "agent";
      });
      const restartedTabs = newlyActivatedAgentTabs.filter(
        (t) => prevById.get(t.id)?.controlState === "idle",
      );

      let selected = state.selectedTabId;
      const currentSelectedTab = selected
        ? nextTabs.find((t) => t.id === selected)
        : undefined;

      const popup = newlyOpenedTabs.findLast((t) => t.openerTabId === selected);
      if (popup) {
        // Sign-in continues in the popup of the tab being viewed.
        selected = popup.id;
      } else if (!currentSelectedTab) {
        // A popup that closed itself returns to the page that opened it.
        const openerId = selected ? prevById.get(selected)?.openerTabId : undefined;
        selected =
          nextTabs.find((t) => t.id === openerId)?.id ??
          newlyOpenedAgentTabs[newlyOpenedAgentTabs.length - 1]?.id ??
          newlyOpenedTabs[newlyOpenedTabs.length - 1]?.id ??
          nextTabs[nextTabs.length - 1]?.id ??
          null;
      } else if (!isViewHeld(state, currentSelectedTab)) {
        // Follow the tab the foreground agent works in.
        const followed = [
          ...newlyActivatedAgentTabs,
          ...newlyOpenedAgentTabs,
          ...newlyPausedTabs,
        ].filter((t) => isForegroundAgentTab(t, currentSelectedTab));
        const openedByUser = state.inspectorVisible
          ? []
          : newlyOpenedTabs.filter((t) => t.controlState === "manual");
        selected = followed.at(-1)?.id ?? openedByUser.at(-1)?.id ?? selected;
      }

      const unread = new Set(
        state.unreadActivityTabIds.filter((id) => nextTabs.some((t) => t.id === id)),
      );
      for (const t of [...newlyOpenedAgentTabs, ...newlyPausedTabs, ...restartedTabs]) {
        if (t.id !== selected) {
          unread.add(t.id);
        }
      }
      if (selected) unread.delete(selected);

      const shouldBumpAutoFocus =
        newlyOpenedAgentTabs.length > 0 ||
        newlyPausedTabs.length > 0 ||
        restartedTabs.length > 0;

      // Drop the last step and pointer of closed tabs and of tabs whose task ended.
      const liveCursors = Object.entries(state.cursorsByTab).filter(([id]) =>
        nextTabs.some((t) => t.id === id && t.controlState !== "idle"),
      );

      return {
        tabs: nextTabs,
        cursorsByTab:
          liveCursors.length === Object.keys(state.cursorsByTab).length
            ? state.cursorsByTab
            : Object.fromEntries(liveCursors),
        selectedTabId: selected,
        unreadActivityTabIds: [...unread],
        autoFocusRequestNonce: shouldBumpAutoFocus
          ? state.autoFocusRequestNonce + 1
          : state.autoFocusRequestNonce,
      };
    });
  },

  applyCursorEvent(ev) {
    cursorReceivedAt.set(ev, Date.now());
    set((state) => {
      const currentSelectedTab = state.selectedTabId
        ? state.tabs.find((t) => t.id === state.selectedTabId)
        : undefined;
      const backgroundTab =
        ev.tabId !== state.selectedTabId
          ? state.tabs.find((t) => t.id === ev.tabId)
          : undefined;
      const shouldFollowTab =
        backgroundTab !== undefined &&
        isForegroundAgentTab(backgroundTab, currentSelectedTab) &&
        !isViewHeld(state, currentSelectedTab);
      const shouldMarkUnread =
        backgroundTab !== undefined &&
        !shouldFollowTab &&
        !state.unreadActivityTabIds.includes(ev.tabId);

      return {
        ...(shouldFollowTab
          ? {
              selectedTabId: ev.tabId,
              unreadActivityTabIds: state.unreadActivityTabIds.filter((id) => id !== ev.tabId),
            }
          : {}),
        ...(shouldMarkUnread
          ? { unreadActivityTabIds: [...state.unreadActivityTabIds, ev.tabId] }
          : {}),
        cursorsByTab: {
          ...state.cursorsByTab,
          [ev.tabId]: ev,
        },
      };
    });
  },

  async refreshAll(cwd) {
    set({ loading: true });
    try {
      await Promise.allSettled([
        get().refreshTabs(),
        get().refreshProfiles(cwd),
        get().refreshRules(cwd),
        get().refreshEngineStatus(),
      ]);
    } finally {
      set({ loading: false });
    }
  },

  async refreshTabs() {
    const res = await requireClient().query<
      Record<string, never>,
      { readonly tabs: readonly BrowserTabView[] }
    >({ name: "browser.tabs" });
    const tabs = res?.tabs ?? EMPTY_BROWSER_TABS;
    get().applyTabsSnapshot(tabs);
    return tabs;
  },

  async refreshProfiles(cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    lastProfilesCwd = cleanCwd;
    const seq = ++profilesRequestSeq;
    const res = await requireClient().query<
      { readonly cwd?: string },
      { readonly profiles: readonly BrowserProfileView[] }
    >({
      name: "browser.profile.list",
      params: cleanCwd ? { cwd: cleanCwd } : {},
    });
    const profiles = res?.profiles ?? EMPTY_BROWSER_PROFILES;
    if (seq === profilesRequestSeq) {
      set({ profiles });
    }
    return profiles;
  },

  async refreshRules(cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    const res = await requireClient().query<
      { readonly cwd?: string },
      { readonly rules: readonly BrowserActuationRule[] }
    >({
      name: "browser.rules.list",
      params: cleanCwd ? { cwd: cleanCwd } : {},
    });
    const rules = res?.rules ?? EMPTY_BROWSER_RULES;
    set({ rules });
    return rules;
  },

  async refreshEngineStatus() {
    const engineStatus = await requireClient().query<
      Record<string, never>,
      BrowserEngineStatus
    >({ name: "browser.engine.status" });
    set({ engineStatus });
    return engineStatus;
  },

  async openUrl(input) {
    const cleanCwd = normalizeBrowserCwd(input.cwd);
    const payload = {
      url: input.url,
      ...(input.tabId ? { tabId: input.tabId } : {}),
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.fork ? { fork: input.fork } : {}),
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
    };
    const res = await requireClient().dispatch<
      typeof payload,
      { readonly tab: BrowserTabView }
    >({
      name: "browser.open",
      payload,
    });
    await get().refreshTabs();
    set({ selectedTabId: res.tab.id });
    return res.tab;
  },

  async act(input) {
    await requireClient().dispatch({
      name: "browser.act",
      payload: input,
    });
    await get().refreshTabs();
  },

  async captureScreenshot(tabId) {
    const targetId = tabId ?? get().selectedTabId ?? undefined;
    const res = await requireClient().dispatch<
      { readonly tabId?: string },
      { readonly path: string; readonly sha256: string; readonly url: string }
    >({
      name: "browser.screenshot",
      payload: targetId ? { tabId: targetId } : {},
    });
    return res;
  },

  async takeoverTab(tabId) {
    const res = await requireClient().dispatch<
      { readonly tabId: string },
      { readonly tab: BrowserTabView }
    >({
      name: "browser.takeover",
      payload: { tabId },
    });
    await get().refreshTabs();
    return res.tab;
  },

  async resumeTab(tabId) {
    const res = await requireClient().dispatch<
      { readonly tabId: string },
      { readonly tab: BrowserTabView }
    >({
      name: "browser.resume",
      payload: { tabId },
    });
    await get().refreshTabs();
    return res.tab;
  },

  async closeTab(tabId) {
    await requireClient().dispatch({
      name: "browser.close",
      payload: { tabId },
    });
    await get().refreshTabs();
  },

  async createProfile(input) {
    const cleanCwd = normalizeBrowserCwd(input.cwd);
    const payload = {
      name: input.name,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.startUrl ? { startUrl: input.startUrl } : {}),
    };
    const res = await requireClient().dispatch<
      typeof payload,
      { readonly profile: BrowserProfileView }
    >({
      name: "browser.profile.create",
      payload,
    });
    await get().refreshProfiles(cleanCwd);
    return res.profile;
  },

  async setProfileHost(name, hostPreference, cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    await requireClient().dispatch({
      name: "browser.profile.host.set",
      payload: { name, hostPreference, ...(cleanCwd ? { cwd: cleanCwd } : {}) },
    });
    await get().refreshProfiles(cleanCwd);
  },

  async loginProfile(name, url, cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    const res = await requireClient().dispatch<
      { readonly name: string; readonly url?: string; readonly cwd?: string },
      { readonly tab: BrowserTabView }
    >({
      name: "browser.profile.login",
      payload: {
        name,
        ...(url ? { url } : {}),
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
      },
    });
    await get().refreshTabs();
    await get().refreshProfiles(cleanCwd);
    get().requestOpenBrowserInspector(res.tab.id);
    return res.tab;
  },

  async clearProfile(name, cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    await requireClient().dispatch({
      name: "browser.profile.clear",
      payload: { name, ...(cleanCwd ? { cwd: cleanCwd } : {}) },
    });
    await get().refreshProfiles(cleanCwd);
  },

  async deleteProfile(name, cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    await requireClient().dispatch({
      name: "browser.profile.delete",
      payload: { name, ...(cleanCwd ? { cwd: cleanCwd } : {}) },
    });
    await get().refreshProfiles(cleanCwd);
  },

  async loadSnapshots(name, cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    const res = await requireClient().query<
      { readonly name: string; readonly cwd?: string },
      { readonly snapshots: readonly BrowserProfileSnapshotView[] }
    >({
      name: "browser.profile.snapshots",
      params: { name, ...(cleanCwd ? { cwd: cleanCwd } : {}) },
    });
    const list = res?.snapshots ?? [];
    set((state) => ({
      snapshotsByProfile: {
        ...state.snapshotsByProfile,
        [name]: list,
      },
    }));
    return list;
  },

  async createSnapshot(name, snapshotName, cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    const res = await requireClient().dispatch<
      { readonly name: string; readonly snapshotName?: string; readonly cwd?: string },
      { readonly snapshot: BrowserProfileSnapshotView }
    >({
      name: "browser.profile.snapshot",
      payload: {
        name,
        ...(snapshotName ? { snapshotName } : {}),
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
      },
    });
    await get().loadSnapshots(name, cleanCwd);
    await get().refreshProfiles(cleanCwd);
    return res.snapshot;
  },

  async restoreSnapshot(name, snapId, cwd) {
    const cleanCwd = normalizeBrowserCwd(cwd);
    const res = await requireClient().dispatch<
      { readonly name: string; readonly snapId?: string; readonly cwd?: string },
      { readonly restored: BrowserProfileSnapshotView }
    >({
      name: "browser.profile.restore",
      payload: {
        name,
        ...(snapId ? { snapId } : {}),
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
      },
    });
    return res.restored;
  },

  async saveGlobalRules(rules) {
    const res = await requireClient().dispatch<
      { readonly rules: readonly BrowserActuationRule[] },
      { readonly rules: readonly BrowserActuationRule[] }
    >({
      name: "browser.rules.set",
      payload: { rules },
    });
    set({ rules: res.rules });
  },

  async installManagedEngine() {
    const status = await requireClient().dispatch<
      Record<string, never>,
      BrowserEngineStatus
    >({
      name: "browser.engine.install",
      payload: {},
    });
    set({ engineStatus: status });
    return status;
  },

  async setExternalCdp(input) {
    const status = await requireClient().dispatch<
      typeof input,
      BrowserEngineStatus
    >({
      name: "browser.externalCdp.set",
      payload: input,
    });
    set({ engineStatus: status });
    return status;
  },
}));
