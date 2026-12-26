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
  PLUGIN_CATEGORY_ORDER,
  type PluginCategoryFilter,
  type PluginFilter,
  type PluginListItem,
  type PluginSettingsSnapshot,
  resolvePluginCategoryLabel,
} from "./plugins/plugin-types.ts";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";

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
  const [showErrorDetail, setShowErrorDetail] = useState(false);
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
          name: "",
          builtin: isBuiltinPlugin({ id: p.id }),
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
      void fetchPluginPages();
    } catch {
      // Fall back to core.info snapshot.
    }
  }, [connectionState, storePlugins, fetchPluginPages]);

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
      } catch {
        // Ignore if plugin defines no settings schema.
      }
    },
    [connectionState],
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

  const saveField = async (pluginId: string, key: string, value: unknown) => {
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
    } catch (err: unknown) {
      setErrorMsg(formatUserError(err, t));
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
        toast.success(t("settings.plugins.manage.updated", { id: plugin.id }));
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
      toast.success(t("settings.plugins.manage.removed", { id: plugin.id }));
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
    for (const p of items) {
      if (p.enabled) enabled++;
      if (isBuiltinPlugin(p)) builtin++;
      else external++;
    }
    return { all: items.length, enabled, builtin, external };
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
        {errorMsg && (
          <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface))] px-3.5 py-2.5 text-[12px] text-[var(--danger)]">
            <div className="flex items-center justify-between gap-2">
              <span>{t("common.operationFailed")}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => void loadPlugins()}
                >
                  {t("common.retry")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => setShowErrorDetail((v) => !v)}
                >
                  {t("common.details")}
                </Button>
              </div>
            </div>
            <div
              className="ui-disclosure"
              data-open={showErrorDetail ? "true" : "false"}
              inert={!showErrorDetail || undefined}
            >
              <div className="ui-disclosure-inner">
                <div className="mt-1.5 break-all font-mono text-[11px] opacity-85 select-text">
                  {errorMsg}
                </div>
              </div>
            </div>
          </div>
        )}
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
          onBack={() => setSelectedId(null)}
          onToggle={(checked) => void handleToggle(selectedPlugin, checked)}
          onSaveField={(key, val) => saveField(selectedPlugin.id, key, val)}
          onUpdate={() => void handleUpdate(selectedPlugin)}
          onRemove={() => void handleRemove(selectedPlugin)}
        />
      </div>
    );
  }

  const filterTabs: readonly {
    readonly id: PluginFilter;
    readonly label: string;
    readonly count: number;
  }[] = [
    { id: "all", label: t("settings.plugins.filters.all"), count: counts.all },
    {
      id: "enabled",
      label: t("settings.plugins.filters.enabled"),
      count: counts.enabled,
    },
    {
      id: "builtin",
      label: t("settings.plugins.filters.builtin"),
      count: counts.builtin,
    },
    ...(counts.external > 0
      ? [
          {
            id: "external" as const,
            label: t("settings.plugins.filters.external"),
            count: counts.external,
          },
        ]
      : []),
  ];

  const categoryTabs = [
    {
      value: "all" as const,
      label: t("settings.plugins.categories.all"),
      count: sourceFilteredItems.length,
    },
    ...PLUGIN_CATEGORY_ORDER.map((cat) => ({
      value: cat as PluginCategoryFilter,
      label: resolvePluginCategoryLabel(t, cat),
      count: categoryCounts[cat],
      disabled: categoryCounts[cat] === 0 && category !== cat,
    })),
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-3 pb-4">
        <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
          {t("settings.plugins.description")}
        </p>

        {errorMsg && (
          <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface))] px-3.5 py-2.5 text-[12px] text-[var(--danger)]">
            <div className="flex items-center justify-between gap-2">
              <span>{t("common.operationFailed")}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => void loadPlugins()}
                >
                  {t("common.retry")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => setShowErrorDetail((v) => !v)}
                >
                  {t("common.details")}
                </Button>
              </div>
            </div>
            <div
              className="ui-disclosure"
              data-open={showErrorDetail ? "true" : "false"}
              inert={!showErrorDetail || undefined}
            >
              <div className="ui-disclosure-inner">
                <div className="mt-1.5 break-all font-mono text-[11px] opacity-85 select-text">
                  {errorMsg}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Search + filter toolbar + category quick-switcher */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="ui-search-box flex h-[30px] min-w-[200px] flex-1 items-center gap-2 rounded-[7.5px] pr-1 pl-2.5 sm:max-w-[300px]">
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

            <SegmentedControl<PluginFilter>
              value={filter}
              onValueChange={handleFilterChange}
              className="max-w-full overflow-x-auto"
              options={filterTabs.map((tab) => ({
                value: tab.id,
                label: tab.label,
                count: tab.count,
              }))}
            />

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
            <div className="-mx-0.5 overflow-x-auto px-0.5 pb-0.5">
              <SegmentedControl<PluginCategoryFilter>
                value={category}
                onValueChange={handleCategoryChange}
                size="sm"
                ariaLabel={t("settings.plugins.categories.switcherAriaLabel")}
                options={categoryTabs}
              />
            </div>
          )}
        </div>
      </div>

      <div
        ref={listScrollRef}
        className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
      >
        {items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] py-12 text-center text-[13px] text-[var(--fg-subtle)] shadow-[var(--shadow-card)]">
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
