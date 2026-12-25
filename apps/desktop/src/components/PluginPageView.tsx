import type {
  PluginAction,
  PluginActionResult,
  PluginListItem,
  PluginNavigateTarget,
  PluginViewDocument,
} from "@mira/ui-api";
import { AlertCircle, RefreshCw, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { navigateToTarget } from "../lib/app-navigator.ts";
import type { OpenFileRequest } from "../lib/diff-parser.ts";
import { openExternalUrl } from "../lib/project-actions.ts";
import { useDelayedLoading } from "../lib/use-ui-motion.ts";
import {
  buildPluginActionBusyKey,
  pluginPageCacheKey,
  usePluginAppsStore,
} from "../store/plugin-apps-store.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import {
  reconstructFromHistoryEvents,
  type PersistedHistoryEvent,
} from "../store/session/stream-reducers.ts";
import {
  getCoreClient,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { FilePreviewModal } from "./FilePreviewModal.tsx";
import {
  itemHasDetail,
  PluginDeclarativeBlocks,
} from "./plugin-page/PluginDeclarativeBlocks.tsx";
import { PluginItemDetailView } from "./plugin-page/PluginItemDetailView.tsx";
import { PluginLaunchModal } from "./plugin-page/PluginLaunchModal.tsx";
import {
  ActionButton,
  PluginAppIcon,
} from "./plugin-page/plugin-page-primitives.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { Dialog } from "./ui/dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { ListSkeleton } from "./ui/skeleton.tsx";
import { UnattendedLedgerWorkbench } from "./unattended/UnattendedLedgerWorkbench.tsx";
import { UNATTENDED_LEDGER_PAGE_ID } from "./unattended/unattended-helpers.ts";

export { PluginAppIcon };

export type RequestedItemStep =
  | { readonly action: "select"; readonly itemId: string }
  | { readonly action: "clear_query" }
  | { readonly action: "switch_filter"; readonly nextFilter: string }
  | { readonly action: "wait" }
  | { readonly action: "give_up" };

/**
 * Pure decision step for focusing a requested item (e.g. clicking `#2380` in
 * the session header). Ensures we never advance to the next filter tab while
 * `renderPage` is still in flight or `viewDoc` still belongs to an older tab.
 */
export function resolveRequestedItemStep(input: {
  readonly targetItemId: string;
  readonly targetFilter?: string;
  readonly detailItemIds: ReadonlySet<string>;
  readonly query: string;
  readonly error: string | null | undefined;
  readonly loading: boolean;
  readonly viewDoc: PluginViewDocument | undefined;
  readonly filter: string;
  readonly pendingFilter: string | null;
  readonly triedTabs: ReadonlySet<string>;
}): RequestedItemStep {
  if (input.detailItemIds.has(input.targetItemId)) {
    return { action: "select", itemId: input.targetItemId };
  }
  if (input.query) {
    return { action: "clear_query" };
  }
  if (input.error) {
    return { action: "give_up" };
  }
  if (input.loading || !input.viewDoc) {
    return { action: "wait" };
  }
  const tabs = input.viewDoc.filters?.tabs ?? [];
  if (tabs.length === 0) {
    return { action: "give_up" };
  }
  const activeDocTab = input.viewDoc.filters?.activeTab;
  if (input.pendingFilter) {
    if (activeDocTab !== input.pendingFilter) {
      return { action: "wait" };
    }
  } else if (
    input.filter &&
    tabs.some((tab) => tab.value === input.filter) &&
    activeDocTab !== input.filter
  ) {
    return { action: "wait" };
  }
  const currentTab = activeDocTab ?? input.filter;
  const tried = new Set(input.triedTabs);
  if (currentTab) {
    tried.add(currentTab);
  }
  const preferredOrder = [
    ...(input.targetFilter ? [input.targetFilter] : []),
    "in_progress",
    "done",
    "unavailable",
    "ready",
    ...tabs.map((tab) => tab.value),
  ];
  const nextTab = preferredOrder.find(
    (val) => tabs.some((tab) => tab.value === val) && !tried.has(val),
  );
  if (nextTab) {
    return { action: "switch_filter", nextFilter: nextTab };
  }
  return { action: "give_up" };
}

function PluginPageContent({
  pageId,
  compact = false,
  workspaceCwdOverride,
  closeOnSessionNavigate = false,
  onCloseRequest,
  onCloseModal,
}: {
  readonly pageId: string;
  readonly compact?: boolean;
  readonly workspaceCwdOverride?: string;
  readonly closeOnSessionNavigate?: boolean;
  readonly onCloseRequest?: () => void;
  readonly onCloseModal?: () => void;
}) {
  const { t } = useTranslation();
  const pages = usePluginAppsStore((s) => s.pages);
  const activePageWorkspaceCwd = usePluginAppsStore(
    (s) => s.activePageWorkspaceCwd,
  );
  const projects = useProjectsStore((s) => s.projects);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const setActiveProject = useProjectsStore((s) => s.setActiveProject);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const setCwd = useSessionStore((s) => s.setCwd);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const openPluginSettings = useSettingsStore((s) => s.openPluginSettings);

  const activeWorkspaceCwd = useMemo(() => {
    if (workspaceCwdOverride) return workspaceCwdOverride;
    if (activePageWorkspaceCwd) return activePageWorkspaceCwd;
    const active = projects.find((p) => p.id === activeProjectId);
    return active?.path ?? projects[0]?.path;
  }, [workspaceCwdOverride, activePageWorkspaceCwd, projects, activeProjectId]);

  const cacheKey = pluginPageCacheKey(pageId, activeWorkspaceCwd);

  const doc = usePluginAppsStore((s) => s.documentsByPageId[cacheKey]);
  const loading = usePluginAppsStore((s) => Boolean(s.loadingByPageId[cacheKey]));
  const error = usePluginAppsStore((s) => s.errorByPageId[cacheKey]);
  const actionBusyKey = usePluginAppsStore((s) => s.actionBusyKey);
  const query = usePluginAppsStore((s) => s.queryByPageId[cacheKey] ?? "");
  const filter = usePluginAppsStore((s) => s.filterByPageId[cacheKey] ?? "");
  const renderPage = usePluginAppsStore((s) => s.renderPage);
  const invokeAction = usePluginAppsStore((s) => s.invokeAction);
  const setPageQuery = usePluginAppsStore((s) => s.setPageQuery);
  const setPageFilter = usePluginAppsStore((s) => s.setPageFilter);
  const openPage = usePluginAppsStore((s) => s.openPage);
  const closePage = usePluginAppsStore((s) => s.closePage);
  const requestedItemTarget = usePluginAppsStore((s) => s.requestedItemTarget);
  const requestOpenItem = usePluginAppsStore((s) => s.requestOpenItem);
  const clearRequestedItemTarget = usePluginAppsStore(
    (s) => s.clearRequestedItemTarget,
  );
  const pushNotification = usePluginAppsStore((s) => s.pushNotification);

  const activeProject = useMemo(() => {
    if (activeWorkspaceCwd) {
      const matched = projects.find(
        (p) => pathKey(p.path) === pathKey(activeWorkspaceCwd),
      );
      if (matched) return matched;
    }
    return projects.find((p) => p.id === activeProjectId) ?? projects[0];
  }, [activeWorkspaceCwd, projects, activeProjectId]);

  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingConfirm, setPendingConfirm] = useState<PluginAction | null>(null);
  const [pendingLaunch, setPendingLaunch] = useState<PluginAction | null>(null);
  const [previewFile, setPreviewFile] = useState<OpenFileRequest | null>(null);
  const previewFileNonceRef = useRef(0);
  const handleOpenPreviewFile = useCallback((req: OpenFileRequest) => {
    previewFileNonceRef.current += 1;
    setPreviewFile({ ...req, nonce: previewFileNonceRef.current });
  }, []);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const savedListScrollTopRef = useRef(0);
  const shouldRestoreScrollRef = useRef(false);

  // Reset detail selection when switching plugin page or target project.
  useEffect(() => {
    setSelectedItemId(null);
    setSelectedIds(new Set());
    setSearchOpen(false);
    setPreviewFile(null);
    savedListScrollTopRef.current = 0;
  }, [cacheKey]);

  // Reset bulk selection when switching filter tabs.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [filter]);

  const pageMeta = useMemo(
    () => pages.find((p) => p.id === pageId),
    [pages, pageId],
  );

  const prevQueryRef = useRef(query);

  useEffect(() => {
    prevQueryRef.current = query;
    void renderPage(pageId, {
      workspaceCwd: activeWorkspaceCwd,
      ...(activeSessionId ? { activeSessionId } : {}),
    });
  }, [pageId, filter, activeWorkspaceCwd, activeSessionId, renderPage]);

  // Debounce search query changes so typing stays responsive.
  useEffect(() => {
    if (prevQueryRef.current === query) return;
    prevQueryRef.current = query;
    const timer = window.setTimeout(() => {
      void renderPage(pageId, {
        query,
        workspaceCwd: activeWorkspaceCwd,
        ...(activeSessionId ? { activeSessionId } : {}),
      });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [pageId, query, activeWorkspaceCwd, activeSessionId, renderPage]);

  const handleNavigate = useCallback(
    async (target: PluginNavigateTarget) => {
      if (target.kind === "session") {
        const store = useSessionStore.getState();
        let resolvedSession = store.sessions.find(
          (s) => s.id === target.sessionId,
        );

        if (store.connectionState === "connected") {
          try {
            const fetched = await getCoreClient().query<
              { sessionId: string },
              SessionSummary | null
            >({
              name: "session.get",
              params: { sessionId: target.sessionId },
            });
            if (!fetched || fetched.status === "disposed") {
              pushNotification({
                pluginId: pageMeta?.pluginId ?? pageId,
                title: pageMeta?.title,
                message: t("pluginApps.sessionUnavailable"),
                tone: "warning",
                timestamp: Date.now(),
              });
              void renderPage(pageId, { workspaceCwd: activeWorkspaceCwd });
              return;
            }
            resolvedSession = fetched;
            useSessionStore.setState((s) => ({
              sessions: s.sessions.some((x) => x.id === fetched.id)
                ? s.sessions.map((x) => (x.id === fetched.id ? fetched : x))
                : [fetched, ...s.sessions],
              ...(fetched.title
                ? {
                    sessionTitles: {
                      ...s.sessionTitles,
                      [fetched.id]: fetched.title,
                    },
                  }
                : {}),
            }));
          } catch {
            // Fall back to local store snapshot in lightweight environments.
          }
        }

        const projectCwd =
          resolvedSession?.projectCwd ?? target.cwd ?? resolvedSession?.cwd;
        if (projectCwd) {
          const projStore = useProjectsStore.getState();
          projStore.ensureProjectsFromSessions([projectCwd]);
          const proj = useProjectsStore
            .getState()
            .projects.find(
              (p) => pathKey(p.path) === pathKey(projectCwd),
            );
          if (proj) {
            setActiveProject(proj.id);
            if (proj.collapsed) {
              useProjectsStore.getState().toggleProjectCollapsed(proj.id);
            }
          }
          setCwd(resolvedSession?.cwd ?? projectCwd);
        }

        // Pre-hydrate session messages before switching activeSessionId so `isEmpty`
        // never flashes true or collapses the docked right panel prematurely.
        if (
          store.connectionState === "connected" &&
          (useSessionStore.getState().messagesBySession[target.sessionId]
            ?.length ?? 0) === 0
        ) {
          try {
            const res = await getCoreClient().query<
              { sessionId: string },
              { sessionId: string; events: PersistedHistoryEvent[] }
            >({
              name: "session.history",
              params: { sessionId: target.sessionId },
            });
            if (res?.events && res.events.length > 0) {
              const sessionRunning =
                resolvedSession?.status === "running" ||
                useSessionStore
                  .getState()
                  .sessions.some(
                    (s) => s.id === target.sessionId && s.status === "running",
                  );
              const { messages, usage, approvals } =
                reconstructFromHistoryEvents(target.sessionId, res.events, {
                  sessionRunning,
                });
              if (messages.length > 0) {
                useSessionStore.setState((s) => ({
                  messagesBySession:
                    (s.messagesBySession[target.sessionId]?.length ?? 0) > 0
                      ? s.messagesBySession
                      : {
                          ...s.messagesBySession,
                          [target.sessionId]: messages,
                        },
                  ...(approvals.length > 0 &&
                  !s.approvalsBySession[target.sessionId]?.length
                    ? {
                        approvalsBySession: {
                          ...s.approvalsBySession,
                          [target.sessionId]: approvals,
                        },
                      }
                    : {}),
                  usageBySession: {
                    ...s.usageBySession,
                    [target.sessionId]: usage,
                  },
                }));
              }
            }
          } catch {
            // selectSession below also triggers background history hydration.
          }
        }

        selectSession(target.sessionId);
        closePage();
        if (closeOnSessionNavigate) {
          onCloseRequest?.();
        }
        return;
      }
      if (target.kind === "page") {
        openPage(target.pageId);
        if (target.itemId) {
          requestOpenItem(target.pageId, target.itemId, target.filter);
        }
        return;
      }
      if (target.kind === "plugin-settings") {
        onCloseRequest?.();
        if (target.pluginId) {
          openPluginSettings(target.pluginId, "settings");
        } else {
          openSettings("plugins");
        }
        return;
      }
      if (target.kind === "url") {
        void openExternalUrl(target.url);
        return;
      }
      onCloseRequest?.();
      await navigateToTarget(target, { closeOverlays: true });
    },
    [
      activeWorkspaceCwd,
      closeOnSessionNavigate,
      closePage,
      onCloseRequest,
      openPage,
      openPluginSettings,
      openSettings,
      pageId,
      pageMeta?.pluginId,
      pageMeta?.title,
      pushNotification,
      renderPage,
      requestOpenItem,
      selectSession,
      setActiveProject,
      setCwd,
      t,
    ],
  );

  const executeAction = useCallback(
    async (
      actionId: string,
      payload?: Record<string, unknown>,
    ): Promise<PluginActionResult | null> => {
      const result = await invokeAction(pageId, actionId, payload, {
        workspaceCwd: activeWorkspaceCwd,
        ...(activeSessionId ? { activeSessionId } : {}),
      });
      if (result?.ok && Array.isArray(payload?.selectedIds)) {
        setSelectedIds(new Set());
      }
      if (result?.navigate) {
        await handleNavigate(result.navigate);
      }
      return result;
    },
    [activeSessionId, activeWorkspaceCwd, handleNavigate, invokeAction, pageId],
  );

  const handleTriggerAction = useCallback(
    (action: PluginAction) => {
      if (action.launchOptions) {
        setPendingLaunch(action);
        return;
      }
      if (action.confirm) {
        setPendingConfirm(action);
        return;
      }
      void executeAction(
        action.id,
        action.payload ? { ...action.payload } : undefined,
      );
    },
    [executeAction],
  );

  const viewDoc: PluginViewDocument | undefined = doc;
  const showLoading = useDelayedLoading(loading && !viewDoc, 300, 300);

  const { selectableItemIds, activeBulkActions } = useMemo(() => {
    if (!viewDoc) {
      return {
        selectableItemIds: new Set<string>(),
        activeBulkActions: [] as readonly PluginAction[],
      };
    }
    const ids = new Set<string>();
    let bulkActions: readonly PluginAction[] = [];
    for (const block of viewDoc.blocks) {
      if (block.type === "list" && block.selectable) {
        for (const item of block.items) {
          if (item.selectable !== false) {
            ids.add(item.id);
          }
        }
        if (bulkActions.length === 0 && block.bulkActions?.length) {
          bulkActions = block.bulkActions;
        }
      }
    }
    return { selectableItemIds: ids, activeBulkActions: bulkActions };
  }, [viewDoc]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (selectableItemIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [selectableItemIds]);

  const handleToggleSelectId = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  // List-level keys: "/" opens search, Esc clears an active selection. Skipped while typing,
  // inside the detail view (it owns Esc), or with a modal on top.
  useEffect(() => {
    if (selectedItemId || pendingConfirm || pendingLaunch || previewFile) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (!searchInputRef.current) return;
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
      } else if (e.key === "Escape" && selectedIds.size > 0) {
        e.preventDefault();
        setSelectedIds(new Set());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedItemId, pendingConfirm, pendingLaunch, previewFile, selectedIds.size]);

  const handleTriggerBulkAction = useCallback(
    (action: PluginAction) => {
      const ids = Array.from(selectedIds);
      if (ids.length === 0) return;
      const hydrated: PluginAction = {
        ...action,
        payload: {
          ...(action.payload ?? {}),
          selectedIds: ids,
        },
        ...(action.launchOptions
          ? {
              launchOptions: {
                ...action.launchOptions,
                ...(action.launchOptions.title
                  ? {
                      title: action.launchOptions.title.replace(
                        /\{count\}/g,
                        String(ids.length),
                      ),
                    }
                  : {}),
              },
            }
          : {}),
      };
      handleTriggerAction(hydrated);
    },
    [handleTriggerAction, selectedIds],
  );

  const detailItems = useMemo<readonly PluginListItem[]>(() => {
    if (!viewDoc) return [];
    const out: PluginListItem[] = [];
    for (const block of viewDoc.blocks) {
      if (block.type === "list") {
        for (const item of block.items) {
          if (itemHasDetail(item)) {
            out.push(item);
          }
        }
      }
    }
    return out;
  }, [viewDoc]);

  const selectedIndex = useMemo(
    () =>
      selectedItemId
        ? detailItems.findIndex((item) => item.id === selectedItemId)
        : -1,
    [detailItems, selectedItemId],
  );
  const selectedItem =
    selectedIndex >= 0 ? detailItems[selectedIndex] : undefined;

  const triedTargetTabsRef = useRef<{
    nonce: number;
    tried: Set<string>;
    pendingFilter: string | null;
  }>({
    nonce: -1,
    tried: new Set(),
    pendingFilter: null,
  });

  // Automatically focus a requested item (e.g. clicking `#42` pill from a bound session).
  useEffect(() => {
    if (!requestedItemTarget || requestedItemTarget.pageId !== pageId) return;
    if (triedTargetTabsRef.current.nonce !== requestedItemTarget.nonce) {
      triedTargetTabsRef.current = {
        nonce: requestedItemTarget.nonce,
        tried: new Set(),
        pendingFilter: null,
      };
    }
    const storeLoading = Boolean(
      usePluginAppsStore.getState().loadingByPageId[cacheKey],
    );
    const step = resolveRequestedItemStep({
      targetItemId: requestedItemTarget.itemId,
      targetFilter: requestedItemTarget.filter,
      detailItemIds: new Set(detailItems.map((item) => item.id)),
      query,
      error,
      loading: loading || storeLoading,
      viewDoc,
      filter,
      pendingFilter: triedTargetTabsRef.current.pendingFilter,
      triedTabs: triedTargetTabsRef.current.tried,
    });
    if (step.action === "wait") return;
    if (step.action === "select") {
      triedTargetTabsRef.current.pendingFilter = null;
      setSelectedItemId(step.itemId);
      clearRequestedItemTarget();
      return;
    }
    if (step.action === "clear_query") {
      prevQueryRef.current = "";
      setPageQuery(cacheKey, "");
      void renderPage(pageId, {
        query: "",
        workspaceCwd: activeWorkspaceCwd,
        ...(activeSessionId ? { activeSessionId } : {}),
      });
      return;
    }
    if (step.action === "switch_filter") {
      const currentTab = viewDoc?.filters?.activeTab ?? filter;
      if (currentTab) {
        triedTargetTabsRef.current.tried.add(currentTab);
      }
      triedTargetTabsRef.current.tried.add(step.nextFilter);
      triedTargetTabsRef.current.pendingFilter = step.nextFilter;
      setPageFilter(cacheKey, step.nextFilter);
      return;
    }
    triedTargetTabsRef.current.pendingFilter = null;
    clearRequestedItemTarget();
  }, [
    activeSessionId,
    activeWorkspaceCwd,
    cacheKey,
    clearRequestedItemTarget,
    detailItems,
    error,
    filter,
    loading,
    pageId,
    query,
    renderPage,
    requestedItemTarget,
    setPageFilter,
    setPageQuery,
    viewDoc,
  ]);

  const handleSelectItem = useCallback((id: string) => {
    savedListScrollTopRef.current = listScrollRef.current?.scrollTop ?? 0;
    setSelectedItemId(id);
  }, []);

  const handleBackToList = useCallback(() => {
    shouldRestoreScrollRef.current = true;
    setSelectedItemId(null);
  }, []);

  const handleNavigateDetailOffset = useCallback(
    (delta: -1 | 1) => {
      if (selectedIndex < 0) return;
      const next = detailItems[selectedIndex + delta];
      if (next) {
        setSelectedItemId(next.id);
      }
    },
    [detailItems, selectedIndex],
  );

  useLayoutEffect(() => {
    if (!selectedItem && shouldRestoreScrollRef.current && listScrollRef.current) {
      listScrollRef.current.scrollTop = savedListScrollTopRef.current;
      shouldRestoreScrollRef.current = false;
    }
  }, [selectedItem]);

  const hasExplicitSyncAction = Boolean(
    viewDoc?.headerActions?.some(
      (a) => a.id === "sync" || a.id === "refresh" || a.icon === "refresh-cw",
    ),
  );

  const hasModalOpen = Boolean(
    pendingConfirm?.confirm || pendingLaunch?.launchOptions || previewFile,
  );

  return (
    <div
      data-testid="plugin-page-view"
      className={cn(
        "@container ui-fade-in relative flex h-full min-h-0 flex-1 flex-col overflow-hidden",
        compact ? "bg-[var(--bg-sidebar)]" : "bg-[var(--bg)]",
      )}
    >
      {selectedItem ? (
        <PluginItemDetailView
          item={selectedItem}
          itemIndex={selectedIndex}
          totalItems={detailItems.length}
          pageId={pageId}
          compact={compact}
          hasModalOpen={hasModalOpen}
          workspaceCwd={activeWorkspaceCwd}
          actionBusyKey={actionBusyKey}
          onBack={handleBackToList}
          onNavigateOffset={handleNavigateDetailOffset}
          onOpenFile={handleOpenPreviewFile}
          onTriggerAction={handleTriggerAction}
          onSubmitForm={(actionId, values) =>
            void executeAction(actionId, values)
          }
        />
      ) : (
        <>
          {/* Pinned top bar aligned with Inspector & Settings surfaces */}
          <div
            className={cn(
              "shrink-0 border-b border-[var(--border)] bg-[var(--bg-sidebar)]",
              compact ? "space-y-2 px-3 py-2" : "space-y-2.5 px-5 py-3",
            )}
          >
            <div
              className={cn(
                "mx-auto flex w-full items-center justify-between gap-2",
                compact || onCloseModal ? "" : "max-w-[780px]",
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                {!compact && (
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-[var(--surface)] text-[var(--fg-muted)]">
                    <PluginAppIcon name={pageMeta?.icon} className="size-3.5" />
                  </span>
                )}
                {compact ? (
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <span className="truncate text-[12px] font-medium text-[var(--fg)]">
                      {viewDoc?.title ?? pageMeta?.title ?? pageId}
                    </span>
                    {viewDoc?.subtitle && (
                      <span className="shrink-0 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                        · {viewDoc.subtitle}
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                      {viewDoc?.title ?? pageMeta?.title ?? pageId}
                    </div>
                    {(viewDoc?.subtitle ?? pageMeta?.description) && (
                      <div className="truncate text-[11px] text-[var(--fg-subtle)] tabular-nums">
                        {viewDoc?.subtitle ?? pageMeta?.description}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {viewDoc?.headerActions?.map((action) => (
                  <ActionButton
                    key={action.id}
                    action={
                      // Narrow sidebar: keep only the primary action labelled so the title stays readable.
                      compact && action.icon && action.variant !== "primary"
                        ? { ...action, iconOnly: true }
                        : action
                    }
                    busy={
                      actionBusyKey ===
                        buildPluginActionBusyKey(
                          pageId,
                          action.id,
                          action.payload,
                        ) || actionBusyKey === `${pageId}:${action.id}`
                    }
                    onTrigger={handleTriggerAction}
                  />
                ))}
                {!hasExplicitSyncAction && (
                  <IconButton
                    small
                    label={t("pluginApps.refresh")}
                    disabled={loading}
                    onClick={() =>
                      void renderPage(pageId, {
                        workspaceCwd: activeWorkspaceCwd,
                      })
                    }
                  >
                    <RefreshCw
                      className={cn("size-3.5", loading && "status-arc-spin")}
                      strokeWidth={1.5}
                    />
                  </IconButton>
                )}
                {onCloseModal && (
                  <IconButton
                    small
                    label={t("common.close")}
                    shortcut="Esc"
                    onClick={onCloseModal}
                  >
                    <X className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
              </div>
            </div>

            {viewDoc?.filters && (
              // Single fixed-height row: tabs keep the width; search collapses to an icon
              // and expands as an overlay on top of the tabs, so nothing reflows.
              <div
                className={cn(
                  "relative mx-auto flex h-7 w-full items-center gap-1.5",
                  compact || onCloseModal ? "" : "max-w-[780px]",
                )}
              >
                {viewDoc.filters.tabs && viewDoc.filters.tabs.length > 0 && (
                  <div className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]">
                    <SegmentedControl
                      size="sm"
                      dense
                      value={filter || viewDoc.filters.activeTab || ""}
                      onValueChange={(next) => setPageFilter(cacheKey, next)}
                      options={viewDoc.filters.tabs.map((tab) => ({
                        value: tab.value,
                        label: tab.label,
                        ...(tab.count !== undefined
                          ? { count: tab.count }
                          : {}),
                      }))}
                    />
                  </div>
                )}
                {viewDoc.filters.searchPlaceholder && (
                  <>
                    <span className="relative shrink-0">
                      <IconButton
                        small
                        label={viewDoc.filters.searchPlaceholder}
                        shortcut="/"
                        aria-expanded={searchOpen}
                        onClick={() => {
                          setSearchOpen(true);
                          requestAnimationFrame(() => searchInputRef.current?.focus());
                        }}
                      >
                        <Search className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                      {query && !searchOpen && (
                        // Active-filter dot so a collapsed search never hides why the list is short.
                        <span className="pointer-events-none absolute top-[3px] right-[3px] size-1.5 rounded-full bg-[var(--brand)]" />
                      )}
                    </span>
                    <div
                      className={cn(
                        "ui-search-box absolute inset-y-0 right-0 flex items-center gap-1.5 rounded-[7px] pr-0.5 pl-2.5 shadow-[var(--shadow-control)]",
                        "w-full @[440px]:w-[260px]",
                        "origin-right transition-[opacity,transform] duration-[120ms] ease-[var(--ease)]",
                        searchOpen
                          ? "opacity-100"
                          : "pointer-events-none scale-x-[0.96] opacity-0",
                      )}
                      aria-hidden={!searchOpen}
                    >
                      <Search
                        className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                        strokeWidth={1.5}
                      />
                      <input
                        ref={searchInputRef}
                        type="text"
                        tabIndex={searchOpen ? 0 : -1}
                        value={query}
                        onChange={(e) => setPageQuery(cacheKey, e.target.value)}
                        onBlur={() => {
                          if (!query) setSearchOpen(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            setPageQuery(cacheKey, "");
                            setSearchOpen(false);
                          }
                        }}
                        placeholder={viewDoc.filters.searchPlaceholder}
                        aria-label={viewDoc.filters.searchPlaceholder}
                        className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                      />
                      <IconButton
                        small
                        label={t("common.close")}
                        tabIndex={searchOpen ? 0 : -1}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setPageQuery(cacheKey, "");
                          setSearchOpen(false);
                        }}
                      >
                        <X className="size-3" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Scrollable content area */}
          <div
            ref={listScrollRef}
            className={cn(
              "min-h-0 flex-1 overflow-y-auto",
              compact ? "px-3.5 py-3" : "px-5 py-4",
              // Reserve room so the floating selection pill never covers the last row.
              selectedIds.size > 0 && "pb-16",
            )}
          >
            <div
              className={cn(
                "mx-auto w-full space-y-3",
                compact || onCloseModal ? "" : "max-w-[780px]",
              )}
            >
              {error && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-3 rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_32%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3.5 py-2.5 text-[12.5px] text-[var(--fg)]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AlertCircle
                      className="size-4 shrink-0 text-[var(--danger)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate">{error}</span>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void renderPage(pageId, {
                        workspaceCwd: activeWorkspaceCwd,
                      })
                    }
                  >
                    {t("pluginApps.retry")}
                  </Button>
                </div>
              )}

              {(!viewDoc && loading) || showLoading ? (
                showLoading ? (
                  <ListSkeleton
                    rows={5}
                    className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]"
                  />
                ) : null
              ) : viewDoc ? (
                <PluginDeclarativeBlocks
                  blocks={viewDoc.blocks}
                  actionBusyKey={actionBusyKey}
                  pageId={pageId}
                  compact={compact}
                  workspaceCwd={activeWorkspaceCwd}
                  selectedIds={selectedIds}
                  onToggleSelectId={handleToggleSelectId}
                  onSelectItem={handleSelectItem}
                  onOpenFile={handleOpenPreviewFile}
                  onTriggerAction={handleTriggerAction}
                  onSubmitForm={(actionId, values) =>
                    void executeAction(actionId, values)
                  }
                />
              ) : null}
            </div>
          </div>

          {activeBulkActions.length > 0 && (
            // Floating selection pill: overlays the list bottom (no layout shift), slides in
            // once the first row is checked. Rows reveal their checkbox on hover.
            <div
              data-testid="plugin-bulk-action-bar"
              aria-hidden={selectedIds.size === 0}
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center px-3",
                "transition-[opacity,transform] duration-[180ms] ease-[var(--ease)]",
                selectedIds.size > 0
                  ? "translate-y-0 opacity-100"
                  : "translate-y-2 opacity-0",
              )}
            >
              <div
                className={cn(
                  "flex max-w-full items-center gap-1 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] py-1 pr-1 pl-1 shadow-[var(--shadow-pop)]",
                  selectedIds.size > 0 && "pointer-events-auto",
                )}
              >
                <IconButton
                  small
                  label={t("pluginApps.clearSelection")}
                  shortcut="Esc"
                  tabIndex={selectedIds.size > 0 ? 0 : -1}
                  onClick={() => setSelectedIds(new Set())}
                >
                  <X className="size-3.5" strokeWidth={1.5} />
                </IconButton>
                <span className="shrink-0 pr-1.5 text-[12px] font-medium whitespace-nowrap text-[var(--fg)] tabular-nums">
                  {t("pluginApps.selectedCount", { count: selectedIds.size })}
                </span>
                <span className="mx-0.5 h-4 w-px shrink-0 bg-[var(--border)]" />
                <div className="flex min-w-0 items-center gap-1">
                  {activeBulkActions.map((action) => (
                    <ActionButton
                      key={action.id}
                      action={{
                        ...action,
                        // Secondary bulk actions collapse to icons in the narrow sidebar.
                        ...(compact && action.icon && action.variant !== "primary"
                          ? { iconOnly: true }
                          : {}),
                        disabled:
                          Boolean(action.disabled) || selectedIds.size === 0,
                      }}
                      busy={
                        actionBusyKey === `${pageId}:${action.id}` ||
                        Boolean(
                          actionBusyKey?.startsWith(`${pageId}:${action.id}:`),
                        )
                      }
                      onTrigger={handleTriggerBulkAction}
                    />
                  ))}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={Boolean(pendingConfirm?.confirm)}
        title={pendingConfirm?.confirm?.title ?? ""}
        description={pendingConfirm?.confirm?.description ?? ""}
        confirmLabel={
          pendingConfirm?.confirm?.confirmLabel ?? t("common.confirm")
        }
        cancelLabel={t("common.cancel")}
        onConfirm={() => {
          if (!pendingConfirm) return;
          const act = pendingConfirm;
          setPendingConfirm(null);
          void executeAction(
            act.id,
            act.payload ? { ...act.payload } : undefined,
          );
        }}
        onCancel={() => setPendingConfirm(null)}
      />

      <PluginLaunchModal
        action={pendingLaunch}
        onClose={() => setPendingLaunch(null)}
        onSwitchAction={setPendingLaunch}
        onSubmit={(actionId, payload) => void executeAction(actionId, payload)}
      />

      <FilePreviewModal
        file={previewFile}
        cwd={activeWorkspaceCwd}
        projectCwd={activeProject?.path}
        projectName={activeProject?.name}
        onOpenFile={handleOpenPreviewFile}
        onClose={() => setPreviewFile(null)}
      />
    </div>
  );
}

export function PluginPageView({
  pageId,
  compact = false,
  workspaceCwdOverride,
  closeOnSessionNavigate = false,
  onCloseRequest,
  onCloseModal,
}: {
  readonly pageId: string;
  readonly compact?: boolean;
  readonly workspaceCwdOverride?: string;
  readonly closeOnSessionNavigate?: boolean;
  readonly onCloseRequest?: () => void;
  readonly onCloseModal?: () => void;
}) {
  return (
    <ErrorBoundary>
      <PluginPageContent
        pageId={pageId}
        compact={compact}
        workspaceCwdOverride={workspaceCwdOverride}
        closeOnSessionNavigate={closeOnSessionNavigate}
        onCloseRequest={onCloseRequest}
        onCloseModal={onCloseModal}
      />
    </ErrorBoundary>
  );
}

/**
 * Centered fixed-height modal host for global plugin apps (e.g. Telegram) so
 * they can be used quickly without replacing the active coding conversation.
 */
export function PluginAppModal() {
  const activePageId = usePluginAppsStore((s) => s.activePageId);
  const pages = usePluginAppsStore((s) => s.pages);
  const closePage = usePluginAppsStore((s) => s.closePage);

  const activePage = useMemo(
    () => (activePageId ? pages.find((p) => p.id === activePageId) : undefined),
    [activePageId, pages],
  );
  const isModalOpen = Boolean(activePage && activePage.scope !== "project");
  const lastModalPageRef = useRef(
    activePage && activePage.scope !== "project" ? activePage : undefined,
  );
  if (activePage && activePage.scope !== "project") {
    lastModalPageRef.current = activePage;
  }
  const displayPage =
    activePage && activePage.scope !== "project"
      ? activePage
      : lastModalPageRef.current;

  if (!displayPage) return null;

  return (
    <Dialog
      open={isModalOpen}
      onClose={closePage}
      ariaLabel={displayPage.title}
      size="auto"
      className={cn(
        displayPage.id === UNATTENDED_LEDGER_PAGE_ID
          ? "h-[min(86vh,820px)] w-[min(1160px,calc(100vw-48px))]"
          : "h-[min(84vh,780px)] w-[min(920px,calc(100vw-48px))]",
      )}
    >
      {displayPage.id === UNATTENDED_LEDGER_PAGE_ID ? (
        <ErrorBoundary>
          <UnattendedLedgerWorkbench onClose={closePage} />
        </ErrorBoundary>
      ) : (
        <PluginPageView
          pageId={displayPage.id}
          closeOnSessionNavigate
          onCloseRequest={closePage}
          onCloseModal={closePage}
        />
      )}
    </Dialog>
  );
}
