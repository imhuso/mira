import type {
  PluginActionResult,
  PluginNotificationPayload,
  PluginPageSummary,
  PluginViewContext,
  PluginViewDocument,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";

let coreClientGetter: (() => UiClient) | null = null;

export function setPluginAppsCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

export interface PluginNotificationItem extends PluginNotificationPayload {
  readonly id: string;
}

export function pluginPageCacheKey(pageId: string, workspaceCwd?: string | null): string {
  return workspaceCwd ? `${pageId}::${workspaceCwd}` : pageId;
}

export function buildPluginActionBusyKey(
  pageId: string,
  actionId: string,
  payload?: Readonly<Record<string, unknown>>,
): string {
  const scope =
    payload?.issueNumber ??
    payload?.sessionId ??
    payload?.itemId ??
    payload?.id;
  return scope !== undefined && scope !== null && String(scope).length > 0
    ? `${pageId}:${actionId}:${String(scope)}`
    : `${pageId}:${actionId}`;
}

export interface PluginItemTargetRequest {
  readonly pageId: string;
  readonly itemId: string;
  readonly filter?: string;
  readonly nonce: number;
}

export interface PluginAppsState {
  readonly pages: readonly PluginPageSummary[];
  readonly activePageId: string | null;
  readonly activePageWorkspaceCwd: string | null;
  readonly requestedItemTarget: PluginItemTargetRequest | null;
  readonly documentsByPageId: Readonly<Record<string, PluginViewDocument>>;
  readonly loadingByPageId: Readonly<Record<string, boolean>>;
  readonly actionBusyKey: string | null;
  readonly errorByPageId: Readonly<Record<string, string | null>>;
  readonly queryByPageId: Readonly<Record<string, string>>;
  readonly filterByPageId: Readonly<Record<string, string>>;
  readonly notifications: readonly PluginNotificationItem[];
  fetchPages: () => Promise<void>;
  openPage: (pageId: string, workspaceCwd?: string | null) => void;
  closePage: () => void;
  requestOpenItem: (pageId: string, itemId: string, filter?: string) => void;
  clearRequestedItemTarget: () => void;
  renderPage: (
    pageId: string,
    ctxOverride?: Partial<PluginViewContext>,
  ) => Promise<PluginViewDocument | null>;
  invokeAction: (
    pageId: string,
    actionId: string,
    payload?: Record<string, unknown>,
    ctxOverride?: Partial<PluginViewContext>,
  ) => Promise<PluginActionResult | null>;
  setPageQuery: (pageId: string, query: string) => void;
  setPageFilter: (pageId: string, filter: string) => void;
  handleViewUpdated: (pageId?: string) => void;
  pushNotification: (notice: PluginNotificationPayload) => void;
  dismissNotification: (id: string) => void;
}

let notificationSeq = 0;
let itemTargetSeq = 0;
const renderSeqByCacheKey = new Map<string, number>();

export const usePluginAppsStore = create<PluginAppsState>((set, get) => ({
  pages: [],
  activePageId: null,
  activePageWorkspaceCwd: null,
  requestedItemTarget: null,
  documentsByPageId: {},
  loadingByPageId: {},
  actionBusyKey: null,
  errorByPageId: {},
  queryByPageId: {},
  filterByPageId: {},
  notifications: [],

  async fetchPages() {
    if (!coreClientGetter) return;
    try {
      const list = await coreClientGetter().query<
        Record<string, never>,
        PluginPageSummary[]
      >({
        name: "ui.pages",
        params: {},
      });
      if (!Array.isArray(list)) return;
      const active = get().activePageId;
      const stillExists = active ? list.some((p) => p.id === active) : false;
      set({
        pages: list,
        ...(active && !stillExists
          ? { activePageId: null, activePageWorkspaceCwd: null }
          : {}),
      });
    } catch {
      // Ignore transient disconnect errors.
    }
  },

  openPage(pageId, workspaceCwd) {
    set({
      activePageId: pageId,
      activePageWorkspaceCwd: workspaceCwd ?? null,
    });
  },

  closePage() {
    if (get().activePageId !== null) {
      set({ activePageId: null, activePageWorkspaceCwd: null });
    }
  },

  requestOpenItem(pageId, itemId, filter) {
    set({
      requestedItemTarget: {
        pageId,
        itemId,
        ...(filter ? { filter } : {}),
        nonce: ++itemTargetSeq,
      },
    });
  },

  clearRequestedItemTarget() {
    if (get().requestedItemTarget !== null) {
      set({ requestedItemTarget: null });
    }
  },

  async renderPage(pageId, ctxOverride) {
    if (!coreClientGetter) return null;
    const state = get();
    const workspaceCwd =
      ctxOverride?.workspaceCwd ?? state.activePageWorkspaceCwd ?? undefined;
    const cacheKey = pluginPageCacheKey(pageId, workspaceCwd);
    const query = ctxOverride?.query ?? state.queryByPageId[cacheKey] ?? "";
    const filter = ctxOverride?.filter ?? state.filterByPageId[cacheKey] ?? "";
    const activeSessionId = ctxOverride?.activeSessionId;

    const seq = (renderSeqByCacheKey.get(cacheKey) ?? 0) + 1;
    renderSeqByCacheKey.set(cacheKey, seq);

    set((s) => ({
      loadingByPageId: { ...s.loadingByPageId, [cacheKey]: true },
      errorByPageId: { ...s.errorByPageId, [cacheKey]: null },
    }));

    try {
      const doc = await coreClientGetter().query<
        {
          pageId: string;
          query?: string;
          filter?: string;
          workspaceCwd?: string;
          activeSessionId?: string;
        },
        PluginViewDocument
      >({
        name: "ui.page.render",
        params: {
          pageId,
          ...(query ? { query } : {}),
          ...(filter ? { filter } : {}),
          ...(workspaceCwd ? { workspaceCwd } : {}),
          ...(activeSessionId ? { activeSessionId } : {}),
        },
      });
      if (renderSeqByCacheKey.get(cacheKey) !== seq) {
        return null;
      }
      set((s) => ({
        documentsByPageId: { ...s.documentsByPageId, [cacheKey]: doc },
        loadingByPageId: { ...s.loadingByPageId, [cacheKey]: false },
        errorByPageId: { ...s.errorByPageId, [cacheKey]: null },
      }));
      return doc;
    } catch (err) {
      if (renderSeqByCacheKey.get(cacheKey) !== seq) {
        return null;
      }
      const message = err instanceof Error ? err.message : String(err);
      set((s) => ({
        loadingByPageId: { ...s.loadingByPageId, [cacheKey]: false },
        errorByPageId: { ...s.errorByPageId, [cacheKey]: message },
      }));
      return null;
    }
  },

  async invokeAction(pageId, actionId, payload, ctxOverride) {
    if (!coreClientGetter) return null;
    const state = get();
    const workspaceCwd =
      ctxOverride?.workspaceCwd ?? state.activePageWorkspaceCwd ?? undefined;
    const cacheKey = pluginPageCacheKey(pageId, workspaceCwd);
    const query = ctxOverride?.query ?? state.queryByPageId[cacheKey] ?? "";
    const filter = ctxOverride?.filter ?? state.filterByPageId[cacheKey] ?? "";
    const activeSessionId = ctxOverride?.activeSessionId;
    const busyKey = buildPluginActionBusyKey(pageId, actionId, payload);

    set({ actionBusyKey: busyKey });
    try {
      const result = await coreClientGetter().dispatch<
        {
          pageId: string;
          actionId: string;
          payload?: Record<string, unknown>;
          query?: string;
          filter?: string;
          workspaceCwd?: string;
          activeSessionId?: string;
        },
        PluginActionResult
      >({
        name: "ui.page.action",
        payload: {
          pageId,
          actionId,
          ...(payload ? { payload } : {}),
          ...(query ? { query } : {}),
          ...(filter ? { filter } : {}),
          ...(workspaceCwd ? { workspaceCwd } : {}),
          ...(activeSessionId ? { activeSessionId } : {}),
        },
      });
      if (result?.message) {
        const page = get().pages.find((p) => p.id === pageId);
        get().pushNotification({
          pluginId: page?.pluginId ?? pageId,
          title: page?.title,
          message: result.message,
          tone: result.tone ?? (result.ok ? "success" : "danger"),
          timestamp: Date.now(),
        });
      }
      if (result?.refresh !== false) {
        void get().renderPage(pageId, ctxOverride);
        void get().fetchPages();
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      get().pushNotification({
        pluginId: pageId,
        message,
        tone: "danger",
        timestamp: Date.now(),
      });
      return { ok: false, message, tone: "danger" };
    } finally {
      if (get().actionBusyKey === busyKey) {
        set({ actionBusyKey: null });
      }
    }
  },

  setPageQuery(pageId, query) {
    set((s) => ({
      queryByPageId: { ...s.queryByPageId, [pageId]: query },
    }));
  },

  setPageFilter(pageId, filter) {
    set((s) => ({
      filterByPageId: { ...s.filterByPageId, [pageId]: filter },
    }));
  },

  handleViewUpdated(pageId) {
    void get().fetchPages();
    const state = get();
    const refreshed = new Set<string>();
    for (const cacheKey of Object.keys(state.documentsByPageId)) {
      const sepIdx = cacheKey.indexOf("::");
      const targetPageId = sepIdx >= 0 ? cacheKey.slice(0, sepIdx) : cacheKey;
      const workspaceCwd =
        sepIdx >= 0 ? cacheKey.slice(sepIdx + 2) : undefined;
      if (!pageId || targetPageId === pageId) {
        refreshed.add(cacheKey);
        void get().renderPage(
          targetPageId,
          workspaceCwd ? { workspaceCwd } : undefined,
        );
      }
    }
    const active = state.activePageId;
    if (active && (!pageId || pageId === active)) {
      const activeKey = pluginPageCacheKey(active, state.activePageWorkspaceCwd);
      if (!refreshed.has(activeKey)) {
        void get().renderPage(active);
      }
    }
  },

  pushNotification(notice) {
    const id = `pn_${++notificationSeq}_${Date.now()}`;
    const item: PluginNotificationItem = { ...notice, id };
    set((s) => ({
      notifications: [...s.notifications.slice(-4), item],
    }));
    if (typeof window !== "undefined") {
      window.setTimeout(() => {
        get().dismissNotification(id);
      }, 4500);
    }
  },

  dismissNotification(id) {
    set((s) => ({
      notifications: s.notifications.filter((n) => n.id !== id),
    }));
  },
}));
