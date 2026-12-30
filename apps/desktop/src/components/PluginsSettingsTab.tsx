import { Plus, Puzzle, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../lib/humanize-error.ts";
import { useCommandAllowed } from "../lib/use-command-allowed.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import { PluginCard } from "./plugins/PluginCard.tsx";
import { PluginInstallDialog } from "./plugins/PluginInstallDialog.tsx";
import { type PluginDetailTab, PluginDetailView } from "./plugins/PluginDetailView.tsx";
import {
  countPluginsByCategory,
  filterPlugins,
  groupPluginsByCategory,
  isBuiltinPlugin,
  isLocalPlugin,
  PLUGIN_CATEGORY_ORDER,
  type PluginCategoryFilter,
  type PluginFilter,
  type PluginListItem,
  type PluginSettingsSnapshot,
  resolvePluginCategoryLabel,
  resolvePluginDisplayName,
} from "./plugins/plugin-types.ts";
import { SettingsNotice } from "./settings/settings-layout.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { Select } from "./ui/select.tsx";
import { ListSkeleton } from "./ui/skeleton.tsx";

export function PluginsSettingsTab() {
  const { t } = useTranslation();
  const categoryIdPrefix = useId();
  const connectionState = useSessionStore((s) => s.connectionState);
  const storePlugins = useSessionStore((s) => s.plugins);
  const refreshModels = useSessionStore((s) => s.refreshModels);
  const focusedPluginRequest = useSettingsStore((s) => s.focusedPluginRequest);
  const clearFocusedPluginRequest = useSettingsStore((s) => s.clearFocusedPluginRequest);
  const focusedPluginCategoryRequest = useSettingsStore((s) => s.focusedPluginCategoryRequest);
  const clearFocusedPluginCategoryRequest = useSettingsStore(
    (s) => s.clearFocusedPluginCategoryRequest,
  );
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const pluginPages = usePluginAppsStore((s) => s.pages);
  const fetchPluginPages = usePluginAppsStore((s) => s.fetchPages);
  const openPluginPage = usePluginAppsStore((s) => s.openPage);

  const [items, setItems] = useState<readonly PluginListItem[]>([]);
  const [filter, setFilter] = useState<PluginFilter>("all");
  const [category, setCategory] = useState<PluginCategoryFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<PluginDetailTab>("readme");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [settingsByPlugin, setSettingsByPlugin] = useState<Record<string, PluginSettingsSnapshot>>(
    {},
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const canInstall = useCommandAllowed("plugin.add");
  const listScrollRef = useRef<HTMLDivElement>(null);

  const handleCategoryChange = useCallback((next: PluginCategoryFilter) => {
    setCategory(next);
    listScrollRef.current?.scrollTo({ top: 0 });
  }, []);

  const handleFilterChange = useCallback((next: PluginFilter) => {
    setFilter(next);
    listScrollRef.current?.scrollTo({ top: 0 });
  }, []);

  const loadPlugins = useCallback(async () => {
    if (connectionState !== "connected") {
      setItems(
        storePlugins.map((p) => ({
          id: p.id,
          name: p.name ?? p.id,
          ...(p.locales ? { locales: p.locales } : {}),
          builtin: isBuiltinPlugin(p),
          enabled: p.state === "active",
          essential: false,
          state: p.state,
        })),
      );
      return;
    }
    try {
      const list = await getCoreClient().query<undefined, PluginListItem[]>({
        name: "plugin.list",
      });
      if (Array.isArray(list)) {
        setItems(list);
      }
      setLoaded(true);
      setLoadError(null);
      void fetchPluginPages();
    } catch (err: unknown) {
      setLoadError(formatUserError(err, t));
    }
  }, [connectionState, storePlugins, fetchPluginPages, t]);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  const loadPluginSettings = useCallback(
    async (pluginId: string) => {
      if (connectionState !== "connected") return;
      try {
        const snap = await getCoreClient().query<{ id: string }, PluginSettingsSnapshot>({
          name: "plugin.settings.get",
          params: { id: pluginId },
        });
        setSettingsByPlugin((prev) => ({ ...prev, [pluginId]: snap }));
      } catch (err: unknown) {
        setErrorMsg(formatUserError(err, t));
      }
    },
    [connectionState, t],
  );

  // After a plugin is selected (including after reconnecting), fetch the settings snapshot once more so a failed first request does not stay stuck on "no configurable settings".
  useEffect(() => {
    if (selectedId && connectionState === "connected" && !settingsByPlugin[selectedId]) {
      void loadPluginSettings(selectedId);
    }
  }, [selectedId, connectionState, settingsByPlugin, loadPluginSettings]);

  useEffect(() => {
    if (!focusedPluginCategoryRequest) return;
    setSelectedId(null);
    setFilter("all");
    setQuery("");
    setCategory(focusedPluginCategoryRequest.category);
    listScrollRef.current?.scrollTo({ top: 0 });
    clearFocusedPluginCategoryRequest();
  }, [focusedPluginCategoryRequest, clearFocusedPluginCategoryRequest]);

  useEffect(() => {
    if (!focusedPluginRequest || items.length === 0) return;
    const matched = items.find((p) => p.id === focusedPluginRequest.pluginId);
    if (matched) {
      setSelectedId(matched.id);
      setDetailTab(focusedPluginRequest.tab);
      void loadPluginSettings(matched.id);
    }
    clearFocusedPluginRequest();
  }, [focusedPluginRequest, items, loadPluginSettings, clearFocusedPluginRequest]);

  const openDetail = (pluginId: string, tab: PluginDetailTab = "readme") => {
    setErrorMsg(null);
    setSelectedId(pluginId);
    setDetailTab(tab);
    void loadPluginSettings(pluginId);
  };

  const handleOpenProjectPage = useCallback(
    (pageId: string) => {
      closeSettings();
      openPluginPage(pageId);
    },
    [closeSettings, openPluginPage],
  );

  const handleToggle = async (plugin: PluginListItem, nextEnabled: boolean) => {
    if (plugin.essential && !nextEnabled) return;
    setBusyId(plugin.id);
    setErrorMsg(null);
    try {
      await getCoreClient().dispatch({
        name: nextEnabled ? "plugin.enable" : "plugin.disable",
        payload: { id: plugin.id },
      });
      await loadPlugins();
      void refreshModels().catch(() => {});
    } catch (err: unknown) {
      setErrorMsg(formatUserError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const saveField = async (pluginId: string, key: string, value: unknown): Promise<boolean> => {
    setBusyId(`${pluginId}.${key}`);
    setErrorMsg(null);
    try {
      await getCoreClient().dispatch({
        name: "plugin.settings.set",
        payload: { id: pluginId, key, value },
      });
      await loadPluginSettings(pluginId);
      await loadPlugins();
      void refreshModels().catch(() => {});
      return true;
    } catch (err: unknown) {
      setErrorMsg(formatUserError(err, t));
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const reloadAfterInstall = async () => {
    await loadPlugins();
    void refreshModels().catch(() => {});
  };

  const handleUpdate = async (plugin: PluginListItem) => {
    setBusyId(plugin.id);
    try {
      const result = await getCoreClient().dispatch<
        { id: string },
        { errors: readonly { id: string; reason: string }[] }
      >({ name: "plugin.update", payload: { id: plugin.id } });
      setSettingsByPlugin({});
      await reloadAfterInstall();
      const failed = result.errors[0];
      if (failed) {
        // Reasons are raw text: anything that is not a git failure happened while loading.
        const isGit = /^git \w+ failed:/.test(failed.reason);
        toast.error(
          formatUserError(
            isGit ? failed.reason : { message: failed.reason, code: "PLUGIN_LOAD_FAILED" },
            t,
          ),
        );
      } else {
        toast.success(
          t(
            isLocalPlugin(plugin)
              ? "settings.plugins.manage.reloaded"
              : "settings.plugins.manage.updated",
            { name: resolvePluginDisplayName(plugin) },
          ),
        );
      }
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (plugin: PluginListItem) => {
    setBusyId(plugin.id);
    try {
      await getCoreClient().dispatch({ name: "plugin.remove", payload: { id: plugin.id } });
      setSelectedId(null);
      await reloadAfterInstall();
      toast.success(
        t("settings.plugins.manage.removed", { name: resolvePluginDisplayName(plugin) }),
      );
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const counts = useMemo(() => {
    let enabled = 0;
    let builtin = 0;
    let external = 0;
    let local = 0;
    let failed = 0;
    for (const p of items) {
      if (p.enabled) enabled++;
      if (p.state === "failed") failed++;
      if (isBuiltinPlugin(p)) builtin++;
      else if (isLocalPlugin(p)) local++;
      else external++;
    }
    return { all: items.length, enabled, failed, builtin, external, local };
  }, [items]);

  const sourceFilteredItems = useMemo(
    () => filterPlugins(items, filter, query, t),
    [items, filter, query, t],
  );

  const categoryCounts = useMemo(
    () => countPluginsByCategory(sourceFilteredItems),
    [sourceFilteredItems],
  );

  const visibleItems = useMemo(
    () => filterPlugins(items, filter, query, t, category),
    [items, filter, query, t, category],
  );

  const groupedItems = useMemo(() => groupPluginsByCategory(visibleItems), [visibleItems]);

  const pageByPluginId = useMemo(
    () => new Map(pluginPages.map((pg) => [pg.pluginId, pg])),
    [pluginPages],
  );

  const selectedPlugin = useMemo(
    () => (selectedId ? (items.find((p) => p.id === selectedId) ?? null) : null),
    [items, selectedId],
  );

  if (selectedPlugin) {
    const contributedPage = pluginPages.find((pg) => pg.pluginId === selectedPlugin.id);
    return (
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto [scrollbar-gutter:stable]">
        {errorMsg && <SettingsNotice message={errorMsg} />}
        <PluginDetailView
          plugin={selectedPlugin}
          initialTab={detailTab}
          activeTab={detailTab}
          onTabChange={setDetailTab}
          contributedPage={contributedPage}
          onOpenProjectPage={handleOpenProjectPage}
          onCloseSettings={closeSettings}
          snapshot={settingsByPlugin[selectedPlugin.id]}
          busyId={busyId}
          onBack={() => {
            setErrorMsg(null);
            setSelectedId(null);
          }}
          onToggle={(checked) => void handleToggle(selectedPlugin, checked)}
          onSaveField={(key, val) => saveField(selectedPlugin.id, key, val)}
          onUpdate={() => void handleUpdate(selectedPlugin)}
          onRemove={() => void handleRemove(selectedPlugin)}
        />
      </div>
    );
  }

  // Empty groups are left out, except the one that is currently selected.
  const filterTabs = (["all", "enabled", "failed", "builtin", "external", "local"] as const)
    .filter((id) => id === "all" || counts[id] > 0 || filter === id)
    .map((id) => ({
      value: id,
      label: t(`settings.plugins.filters.${id}`),
      count: counts[id],
      ...(id === "local" ? { tooltip: t("settings.plugins.localTooltip") } : {}),
    }));

  const categoryOptions = [
    {
      value: "all" as PluginCategoryFilter,
      label: `${t("settings.plugins.categories.all")} (${sourceFilteredItems.length})`,
    },
    ...PLUGIN_CATEGORY_ORDER.filter((cat) => categoryCounts[cat] > 0 || category === cat).map(
      (cat) => ({
        value: cat as PluginCategoryFilter,
        label: `${resolvePluginCategoryLabel(t, cat)} (${categoryCounts[cat]})`,
      }),
    ),
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-3 pb-4">
        <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
          {t("settings.plugins.description")}
        </p>

        {errorMsg && <SettingsNotice message={errorMsg} />}

        {/* Search + filter toolbar + category quick-switcher */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="ui-search-box flex h-[30px] min-w-[200px] flex-1 items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
              <Search className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Escape" &&
                    query &&
                    !e.nativeEvent.isComposing &&
                    e.nativeEvent.keyCode !== 229
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                    setQuery("");
                  }
                }}
                placeholder={t("settings.plugins.searchPlaceholder")}
                aria-label={t("settings.plugins.searchPlaceholder")}
                className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
              />
              {query && (
                <IconButton small label={t("models.clearSearch")} onClick={() => setQuery("")}>
                  <X className="size-3" strokeWidth={1.5} />
                </IconButton>
              )}
            </div>

            {canInstall && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="shrink-0 gap-1.5"
                disabled={connectionState !== "connected"}
                onClick={() => setInstallOpen(true)}
              >
                <Plus className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.plugins.install.title")}</span>
              </Button>
            )}
          </div>

          {items.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="-mx-0.5 max-w-full overflow-x-auto px-0.5">
                <SegmentedControl<PluginFilter>
                  value={filter}
                  onValueChange={handleFilterChange}
                  ariaLabel={t("settings.plugins.filters.ariaLabel")}
                  options={filterTabs}
                />
              </div>
              <Select<PluginCategoryFilter>
                value={category}
                onValueChange={handleCategoryChange}
                aria-label={t("settings.plugins.categories.switcherAriaLabel")}
                options={categoryOptions}
              />
            </div>
          )}
        </div>
      </div>

      <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        {loadError && (
          <div className="pb-3">
            <SettingsNotice message={loadError} onRetry={() => void loadPlugins()} />
          </div>
        )}
        {items.length === 0 && !loaded ? (
          !loadError && <ListSkeleton rows={6} />
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-12 text-center text-[13px] text-[var(--fg-subtle)]">
            <Puzzle className="size-5 opacity-70" strokeWidth={1.5} />
            <span>{t("settings.plugins.empty")}</span>
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 py-12 text-center text-[13px] text-[var(--fg-subtle)]">
            <Search className="size-5 opacity-60" strokeWidth={1.5} />
            <span>{t("settings.plugins.noMatch")}</span>
            {(query.trim().length > 0 || filter !== "all" || category !== "all") && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                  setCategory("all");
                }}
              >
                {t("settings.plugins.resetFilters")}
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-6 pb-2">
            {groupedItems.map((group) => {
              const headingId = `${categoryIdPrefix}-${group.category}`;
              return (
                <section key={group.category} aria-labelledby={headingId} className="space-y-3">
                  <div className="flex min-w-0 items-center gap-2 px-0.5">
                    <h3
                      id={headingId}
                      className="truncate text-[12px] font-medium leading-[18px] tracking-[-0.008em] text-[var(--fg-muted)]"
                    >
                      {resolvePluginCategoryLabel(t, group.category)}
                    </h3>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
                      {group.items.length}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                    {group.items.map((p) => (
                      <PluginCard
                        key={p.id}
                        plugin={p}
                        busy={busyId === p.id}
                        contributedPage={pageByPluginId.get(p.id)}
                        onSelect={(tab) => openDetail(p.id, tab)}
                        onOpenProjectPage={handleOpenProjectPage}
                        onToggle={(checked) => void handleToggle(p, checked)}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>

      <PluginInstallDialog
        open={installOpen && canInstall}
        onClose={() => setInstallOpen(false)}
        installedIds={new Set(items.map((p) => p.id))}
        onInstalled={reloadAfterInstall}
      />
    </div>
  );
}
