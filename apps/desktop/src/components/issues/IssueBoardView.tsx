import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import {
  CircleDot,
  Clock,
  ExternalLink,
  ListTodo,
  Loader2,
  Maximize2,
  MessageSquare,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  User,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import {
  formatIssueShortKey,
  issueClient,
  issueTabOf,
  matchesIssueQuery,
  type IssueBatchMode,
  type IssueProviderInfo,
  type IssueStartMode,
  type IssueWaitingStatus,
  type IssueSummary,
  type IssueTab,
  useIssueBoardStore,
} from "../../store/issue-board-store.ts";
import { useProjectsStore } from "../../store/projects-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { IssueDetailPane } from "./IssueDetailPane.tsx";
import {
  compactProviderLabel,
  IssueSourceIcon,
  IssueStatusIcon,
  LinkedPrChip,
} from "./issue-ui-helpers.tsx";
import { activeRuleFor, useIssueWaiting } from "./use-issue-waiting.ts";

export interface IssueBoardViewProps {
  readonly variant: "inspector" | "expanded";
  /** Explicit workspace cwd; falls back to active project path. */
  readonly cwd?: string;
  readonly onOpenSession?: (sessionId: string) => void;
}

/** The start request in flight, so only the control that launched it shows progress. */
interface PendingStart {
  readonly action: "single" | "smart" | IssueBatchMode;
  readonly ids: readonly string[];
}

const COUNT_TABS: readonly Exclude<IssueTab, "all">[] = [
  "ready",
  "in_progress",
  "done",
  "blocked",
];

function matchPendingItem(issues: readonly IssueSummary[], key: string): IssueSummary | undefined {
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  const bare = trimmed.replace(/^#/, "");
  return issues.find(
    (item) =>
      item.id === trimmed ||
      item.ref.key === trimmed ||
      item.ref.key === bare ||
      item.ref.key.endsWith(`#${bare}`) ||
      formatIssueShortKey(item) === trimmed ||
      formatIssueShortKey(item) === `#${bare}`,
  );
}

export function IssueBoardView({
  variant,
  cwd: cwdProp,
  onOpenSession,
}: IssueBoardViewProps) {
  const { t, i18n } = useTranslation();
  const layoutMode = useLayoutMode();
  const compact = layoutMode === "compact";
  const narrowForSplit = layoutMode !== "wide";
  const activeProjectPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path ?? s.projects[0]?.path,
  );
  const cwd = cwdProp ?? activeProjectPath;

  const canCreate = useCommandAllowed("issue.create");
  const canStart = useCommandAllowed("issue.start");

  const selectedId = useIssueBoardStore((s) => s.selectedId);
  const selectIssue = useIssueBoardStore((s) => s.selectIssue);
  const pendingItemKey = useIssueBoardStore((s) => s.pendingItemKey);
  const requestOpenItem = useIssueBoardStore((s) => s.requestOpenItem);
  const providerFilter = useIssueBoardStore((s) => s.providerFilter);
  const setProviderFilter = useIssueBoardStore((s) => s.setProviderFilter);
  const tab = useIssueBoardStore((s) => s.tab);
  const setTab = useIssueBoardStore((s) => s.setTab);
  const query = useIssueBoardStore((s) => s.query);
  const setQuery = useIssueBoardStore((s) => s.setQuery);
  const setExpanded = useIssueBoardStore((s) => s.setExpanded);
  const setCreateOpen = useIssueBoardStore((s) => s.setCreateOpen);
  const setStoreProviders = useIssueBoardStore((s) => s.setProviders);
  const refreshNonce = useIssueBoardStore((s) => s.refreshNonce);

  const [providers, setProviders] = useState<readonly IssueProviderInfo[]>([]);
  const [issues, setIssues] = useState<readonly IssueSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [model, setModel] = useState<ModelRef | null>(null);
  const [effort, setEffort] = useState<ThinkingLevel | null>(null);
  const [pendingStart, setPendingStart] = useState<PendingStart | null>(null);
  const starting = pendingStart !== null;
  const smartStarting = pendingStart?.action === "smart";

  const loadSeq = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const reloadSilently = useRef<() => void>(() => {});
  const waiting = useIssueWaiting(cwd, () => reloadSilently.current());

  const reload = useCallback(
    async (silent = false) => {
      if (!cwd) {
        setProviders([]);
        setStoreProviders([]);
        setIssues([]);
        setLoaded(true);
        return;
      }
      const seq = ++loadSeq.current;
      if (!silent) setRefreshing(true);
      try {
        const list = await issueClient.providers(cwd);
        if (seq !== loadSeq.current) return;
        setProviders(list);
        setStoreProviders(list);
        if (list.length === 0) {
          setIssues([]);
          setError(null);
          return;
        }
        const effectiveFilter =
          providerFilter !== "all" && list.some((p) => p.id === providerFilter)
            ? providerFilter
            : "all";
        if (effectiveFilter !== providerFilter) {
          setProviderFilter(effectiveFilter);
        }
        const rows = await issueClient.list(
          effectiveFilter === "all" ? { cwd } : { cwd, provider: effectiveFilter },
        );
        if (seq !== loadSeq.current) return;
        setIssues(rows);
        setError(null);
      } catch (err) {
        if (seq === loadSeq.current) {
          setError(formatUserError(err, t));
        }
      } finally {
        if (seq === loadSeq.current) {
          setLoaded(true);
          setRefreshing(false);
        }
      }
    },
    [cwd, providerFilter, setProviderFilter, setStoreProviders, t],
  );
  reloadSilently.current = () => void reload(true);

  useEffect(() => {
    void reload(loaded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, providerFilter, refreshNonce]);

  // Handle pending deep link / session pill item selection
  useEffect(() => {
    if (!pendingItemKey || !loaded) return;
    const match = matchPendingItem(issues, pendingItemKey);
    if (match) {
      selectIssue(match.id);
      requestOpenItem(null);
    } else if (issues.length > 0) {
      requestOpenItem(null);
    }
  }, [issues, loaded, pendingItemKey, requestOpenItem, selectIssue]);

  const providerMap = useMemo(
    () => new Map(providers.map((p) => [p.id, p])),
    [providers],
  );

  const activeProvider =
    providers.length === 1
      ? providers[0]
      : providerFilter !== "all"
        ? providerMap.get(providerFilter)
        : undefined;

  const canCreateAny = canCreate && providers.some((p) => p.capabilities.create);
  const syncableProviders = useMemo(
    () =>
      (activeProvider ? [activeProvider] : providers).filter((p) => p.capabilities.sync),
    [activeProvider, providers],
  );
  const settingsProvider = useMemo(
    () =>
      activeProvider?.settingsTarget
        ? activeProvider
        : providers.find((p) => p.capabilities.sync && p.settingsTarget) ??
          providers.find((p) => p.settingsTarget),
    [activeProvider, providers],
  );
  const externalUrlProvider = useMemo(
    () =>
      activeProvider?.externalUrl
        ? activeProvider
        : providers.find((p) => p.externalUrl),
    [activeProvider, providers],
  );

  const lastSyncedAt = useMemo(() => {
    let latest: string | undefined;
    for (const p of syncableProviders) {
      if (p.lastSyncedAt && (!latest || p.lastSyncedAt > latest)) {
        latest = p.lastSyncedAt;
      }
    }
    return latest;
  }, [syncableProviders]);

  const counts = useMemo(() => {
    const c: Record<IssueTab, number> = {
      all: issues.length,
      ready: 0,
      in_progress: 0,
      done: 0,
      blocked: 0,
    };
    for (const i of issues) {
      c[issueTabOf(i.status)]++;
    }
    return c;
  }, [issues]);

  const visible = useMemo(
    () =>
      issues.filter(
        (i) => (tab === "all" || issueTabOf(i.status) === tab) && matchesIssueQuery(i, query),
      ),
    [issues, tab, query],
  );

  const readyIds = useMemo(
    () => new Set(issues.filter((i) => i.status === "ready").map((i) => i.id)),
    [issues],
  );
  const selectedForStart = useMemo(
    () => [...checked].filter((id) => readyIds.has(id)),
    [checked, readyIds],
  );
  const readyList = useMemo(
    () => issues.filter((i) => i.status === "ready").map((i) => i.id),
    [issues],
  );

  // GitHub-style `C` shortcut when focused inside the board and not typing in an input
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !canCreateAny) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "c") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      setCreateOpen(true);
    };
    el.addEventListener("keydown", onKeyDown);
    return () => el.removeEventListener("keydown", onKeyDown);
  }, [canCreateAny, setCreateOpen]);

  const handleSync = async () => {
    if (!cwd || syncing) return;
    setSyncing(true);
    try {
      const res = await issueClient.sync(
        activeProvider ? { cwd, provider: activeProvider.id } : { cwd },
      );
      if (res.ok) {
        toast.success(res.message || t("issues.synced"));
        await reload(true);
      } else {
        toast.error(res.message || t("issues.syncFailed"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setSyncing(false);
    }
  };

  const handleStart = useCallback(
    async (
      ids: readonly string[],
      startMode: IssueStartMode,
      batchMode?: IssueBatchMode,
    ) => {
      if (!cwd) return;
      if (startMode !== "smart" && ids.length === 0) return;
      setPendingStart({
        action: startMode === "batch" ? (batchMode ?? "per-issue") : startMode,
        ids,
      });
      try {
        const scope = activeProvider ? { cwd, provider: activeProvider.id } : { cwd };
        const result = await issueClient.start(scope, {
          ids,
          mode: startMode,
          ...(batchMode ? { batchMode } : {}),
          model: model ? { provider: model.provider ?? "", id: model.id } : null,
          ...(effort ? { thinkingLevel: effort } : {}),
          operatorInitiated: true,
        });
        if (!result.ok) {
          toast.error(result.message);
          return;
        }
        toast.success(
          startMode === "smart"
            ? result.message || t("issues.smartStarted")
            : t("issues.started", { count: ids.length }),
        );
        setChecked(new Set());
        if (result.sessionId) {
          if (onOpenSession) onOpenSession(result.sessionId);
          else useSessionStore.getState().selectSession(result.sessionId);
        }
        void reload(true);
      } catch (err) {
        toast.error(formatUserError(err, t));
      } finally {
        setPendingStart(null);
      }
    },
    [activeProvider, cwd, effort, model, onOpenSession, reload, t],
  );

  const openProviderSettings = (pluginId?: string) => {
    if (pluginId) {
      useSettingsStore.getState().openPluginSettings(pluginId, "settings");
    } else {
      useSettingsStore.getState().openPluginCategory("workflow");
    }
  };

  const isSingleColumn = variant === "inspector" || compact || narrowForSplit;
  const showDetail = selectedId !== null;
  const showList = !isSingleColumn || !showDetail;

  const syncTooltip = lastSyncedAt
    ? `${t("issues.sync")} · ${formatRelativeTimestamp(Date.parse(lastSyncedAt), i18n.language)}`
    : t("issues.sync");

  const hasActiveFilter = query.trim().length > 0 || tab !== "all";
  const hasOverflowActions = Boolean(
    settingsProvider?.settingsTarget || externalUrlProvider?.externalUrl,
  );

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col overflow-hidden outline-none"
    >
      {/* List + Detail split */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showList && (
          <div
            className={cn(
              "flex min-h-0 flex-col overflow-hidden",
              isSingleColumn
                ? "w-full flex-1"
                : "w-[300px] shrink-0 border-r border-[var(--border)] lg:w-[350px]",
            )}
          >
            {/* Header row 1: Source switcher (compact) / single-source repo + clean right actions */}
            <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border)] px-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto no-scrollbar">
                {providers.length > 1 ? (
                  <SegmentedControl
                    size="sm"
                    dense
                    ariaLabel={t("issues.source")}
                    value={providerFilter}
                    onValueChange={(v) => {
                      setProviderFilter(v);
                      setChecked(new Set());
                    }}
                    options={[
                      { value: "all", label: t("issues.sourceAll") },
                      ...providers.map((p) => ({
                        value: p.id,
                        label: compactProviderLabel(p),
                      })),
                    ]}
                  />
                ) : activeProvider?.displayLabel ? (
                  activeProvider.externalUrl ? (
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(activeProvider.externalUrl!)}
                      aria-label={t("issues.openExternal")}
                      className="inline-flex min-w-0 items-center gap-1 truncate rounded-[6px] px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--fg-muted)] transition-colors duration-150 hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                    >
                      <IssueSourceIcon provider={activeProvider} />
                      <span className="truncate">{activeProvider.displayLabel}</span>
                      <ExternalLink className="size-3 shrink-0" strokeWidth={1.5} />
                    </button>
                  ) : (
                    <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[11.5px] text-[var(--fg-muted)]">
                      <IssueSourceIcon provider={activeProvider} />
                      <span className="truncate">{activeProvider.displayLabel}</span>
                    </span>
                  )
                ) : variant === "expanded" ? (
                  <span className="truncate text-[12.5px] font-medium text-[var(--fg-muted)]">
                    {activeProvider?.label ?? t("issues.title")}
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {syncableProviders.length > 0 ? (
                  <IconButton
                    label={syncTooltip}
                    disabled={syncing || refreshing}
                    onClick={() => void handleSync()}
                  >
                    <RefreshCw
                      className={cn("size-3.5", (syncing || refreshing) && "animate-spin")}
                      strokeWidth={1.5}
                    />
                  </IconButton>
                ) : (
                  <IconButton
                    label={t("issues.refresh")}
                    disabled={refreshing}
                    onClick={() => void reload()}
                  >
                    <RefreshCw
                      className={cn("size-3.5", refreshing && "animate-spin")}
                      strokeWidth={1.5}
                    />
                  </IconButton>
                )}

                {variant === "inspector" && !compact && !narrowForSplit && (
                  <IconButton
                    label={t("issues.expand")}
                    onClick={() => setExpanded(true)}
                  >
                    <Maximize2 className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}

                {hasOverflowActions && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <IconButton label={t("common.moreActions")}>
                        <MoreHorizontal className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      {externalUrlProvider?.externalUrl && (
                        <DropdownMenuItem
                          onSelect={() => void openExternalUrl(externalUrlProvider.externalUrl!)}
                        >
                          <ExternalLink className="size-3.5" strokeWidth={1.5} />
                          <span>{t("issues.openExternal")}</span>
                        </DropdownMenuItem>
                      )}
                      {settingsProvider?.settingsTarget && (
                        <DropdownMenuItem
                          onSelect={() =>
                            openProviderSettings(settingsProvider.settingsTarget?.pluginId)
                          }
                        >
                          <Settings className="size-3.5" strokeWidth={1.5} />
                          <span>{t("issues.configureSource")}</span>
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}

                {canCreateAny && (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => setCreateOpen(true)}
                  >
                    <Plus className="size-3.5" strokeWidth={1.5} />
                    <span>{t("issues.new")}</span>
                  </Button>
                )}
              </div>
            </div>

            {/* Header row 2: Search + single-line non-wrapping status count tabs */}
            <div className="flex shrink-0 flex-col gap-1.5 border-b border-[var(--border)] px-3 py-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
                <Input
                  className="h-8 w-full pl-8 pr-7 text-[12.5px]"
                  value={query}
                  placeholder={t("issues.search")}
                  aria-label={t("issues.search")}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    aria-label={t("issues.clearSearch")}
                    onClick={() => setQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--fg-subtle)] hover:text-[var(--fg)]"
                  >
                    <X className="size-3" strokeWidth={1.5} />
                  </button>
                )}
              </div>

              <div
                role="tablist"
                aria-label={t("issues.statusLabel")}
                className="flex items-center gap-0.5 overflow-x-auto no-scrollbar"
              >
                {COUNT_TABS.map((k) => {
                  const active = tab === k;
                  return (
                    <button
                      key={k}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setTab(active ? "all" : k)}
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] px-2 py-1 text-[12px] transition-colors duration-150",
                        active
                          ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                          : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                      )}
                    >
                      <span>{t(`issues.tab.${k}`)}</span>
                      <span
                        className={cn(
                          "font-mono text-[11px] tabular-nums",
                          active ? "text-[var(--fg)]" : "text-[var(--fg-subtle)]",
                        )}
                      >
                        {counts[k]}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Issue list */}
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-1.5">
              {!loaded ? (
                <ListSkeleton />
              ) : error ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
                  <p className="text-[12.5px] text-[var(--danger)]">{error}</p>
                  <Button size="sm" variant="secondary" onClick={() => void reload()}>
                    {t("issues.refresh")}
                  </Button>
                </div>
              ) : !cwd ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
                  <div className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg-subtle)]">
                    <ListTodo className="size-4" strokeWidth={1.5} />
                  </div>
                  <p className="text-[13px] font-medium text-[var(--fg)]">
                    {t("issues.noProject")}
                  </p>
                </div>
              ) : issues.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-12 text-center">
                  <div className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg-subtle)]">
                    <ListTodo className="size-4" strokeWidth={1.5} />
                  </div>
                  <p className="text-[13px] font-medium text-[var(--fg)]">
                    {t("issues.empty")}
                  </p>
                  {canCreateAny && (
                    <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                      <Plus className="size-3.5" strokeWidth={1.5} />
                      {t("issues.newTitle")}
                    </Button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      openProviderSettings(
                        syncableProviders.find((p) => p.settingsTarget)?.settingsTarget
                          ?.pluginId ?? "github-issues",
                      )
                    }
                    className="text-[12px] text-[var(--fg-muted)] underline-offset-2 transition-colors duration-150 hover:text-[var(--fg)] hover:underline"
                  >
                    {t("issues.connectGithubHint")}
                  </button>
                </div>
              ) : visible.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
                  <p className="text-[12.5px] text-[var(--fg-muted)]">{t("issues.noMatch")}</p>
                  {hasActiveFilter && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setQuery("");
                        setTab("all");
                      }}
                    >
                      {t("issues.clearFilter")}
                    </Button>
                  )}
                </div>
              ) : (
                <ul className="ui-fade-in flex flex-col gap-0.5">
                  {visible.map((issue) => (
                    <IssueListRow
                      key={issue.id}
                      issue={issue}
                      provider={providerMap.get(issue.ref.providerId)}
                      language={i18n.language}
                      compactRow={isSingleColumn}
                      selected={issue.id === selectedId}
                      checked={checked.has(issue.id)}
                      selectable={canStart && issue.status === "ready"}
                      waitingStatus={activeRuleFor(waiting.rules, issue.id)?.status}
                      onToggle={(on) =>
                        setChecked((prev) => {
                          const next = new Set(prev);
                          if (on) next.add(issue.id);
                          else next.delete(issue.id);
                          return next;
                        })
                      }
                      onSelect={() => selectIssue(issue.id)}
                    />
                  ))}
                </ul>
              )}
            </div>

            {/* Bottom start bar */}
            {canStart && (selectedForStart.length > 0 || readyList.length > 0) && (
              <div className="ui-fade-in flex shrink-0 flex-col gap-2 border-t border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2 pb-[max(10px,var(--safe-bottom))]">
                {selectedForStart.length > 0 ? (
                  <>
                    <UnifiedModelEffortControl
                      fullWidth
                      size="sm"
                      side="top"
                      align="start"
                      value={model}
                      effortValue={effort}
                      placeholder={t("issues.modelDefault")}
                      onModelChange={(ref, level) => {
                        setModel(ref);
                        if (level) setEffort(level);
                      }}
                      onEffortChange={setEffort}
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="primary"
                        className="touch-target flex-1"
                        disabled={starting}
                        aria-busy={pendingStart?.action === "per-issue"}
                        onClick={() =>
                          void handleStart(selectedForStart, "batch", "per-issue")
                        }
                      >
                        {pendingStart?.action === "per-issue" ? (
                          <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
                        ) : (
                          <Play className="size-3.5" strokeWidth={1.5} />
                        )}
                        {pendingStart?.action === "per-issue"
                          ? t("issues.starting")
                          : t("issues.startSelected", { count: selectedForStart.length })}
                      </Button>
                      {selectedForStart.length > 1 && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="touch-target"
                          disabled={starting}
                          aria-busy={pendingStart?.action === "team-session"}
                          onClick={() =>
                            void handleStart(selectedForStart, "batch", "team-session")
                          }
                        >
                          {pendingStart?.action === "team-session" ? (
                            <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
                          ) : (
                            <Users className="size-3.5" strokeWidth={1.5} />
                          )}
                          {pendingStart?.action === "team-session"
                            ? t("issues.starting")
                            : t("issues.teamStart")}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="touch-target"
                        disabled={starting}
                        aria-busy={smartStarting}
                        onClick={() => void handleStart(readyList, "smart")}
                      >
                        {smartStarting ? (
                          <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
                        ) : (
                          <Sparkles className="size-3.5" strokeWidth={1.5} />
                        )}
                        {smartStarting ? t("issues.starting") : t("issues.smartStart")}
                      </Button>
                    </div>
                    {smartStarting && (
                      <span role="status" className="text-[12px] text-[var(--fg-muted)]">
                        {t("issues.smartStartingHint")}
                      </span>
                    )}
                  </>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <span role="status" className="min-w-0 text-[12px] text-[var(--fg-muted)]">
                      {smartStarting
                        ? t("issues.smartStartingHint")
                        : t("issues.readyHint", { count: readyList.length })}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={starting}
                      aria-busy={smartStarting}
                      onClick={() => void handleStart(readyList, "smart")}
                    >
                      {smartStarting ? (
                        <Loader2 className="size-3 status-arc-spin" strokeWidth={1.75} />
                      ) : (
                        <Sparkles className="size-3" strokeWidth={1.5} />
                      )}
                      {smartStarting ? t("issues.starting") : t("issues.smartStart")}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Detail pane */}
        {showDetail && cwd ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <IssueDetailPane
              key={selectedId}
              cwd={cwd}
              issueId={selectedId}
              providers={providers}
              allIssues={issues}
              waiting={waiting}
              startOptions={{
                model: model ? { provider: model.provider ?? "", id: model.id } : null,
                ...(effort ? { thinkingLevel: effort } : {}),
              }}
              narrow={isSingleColumn}
              starting={starting}
              startingThis={
                pendingStart?.action === "single" && pendingStart.ids.includes(selectedId)
              }
              onBack={isSingleColumn ? () => selectIssue(null) : undefined}
              onStart={(id) => void handleStart([id], "single")}
              onChanged={() => void reload(true)}
              onOpenSession={onOpenSession}
            />
          </div>
        ) : (
          !isSingleColumn && (
            <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 text-[var(--fg-subtle)]">
              <CircleDot className="size-6" strokeWidth={1.5} />
              <p className="text-[12.5px]">{t("issues.pickOne")}</p>
            </div>
          )
        )}
      </div>
    </div>
  );
}

/** Fixed-height (~54px) GitHub-style issue row with zero hover layout shift. */
function IssueListRow({
  issue,
  provider,
  language,
  compactRow,
  selected,
  checked,
  selectable,
  waitingStatus,
  onToggle,
  onSelect,
}: {
  readonly issue: IssueSummary;
  readonly provider?: IssueProviderInfo;
  readonly language: string;
  readonly compactRow: boolean;
  readonly selected: boolean;
  readonly checked: boolean;
  readonly selectable: boolean;
  readonly onToggle: (on: boolean) => void;
  /** State of the rule holding this issue, if any. */
  readonly waitingStatus?: IssueWaitingStatus;
  readonly onSelect: () => void;
}) {
  const { t } = useTranslation();
  const shortKey = formatIssueShortKey(issue);
  const ts = Date.parse(issue.createdAt ?? issue.updatedAt);
  const maxLabels = compactRow ? 1 : 2;
  const shownLabels = issue.labels.slice(0, maxLabels);
  const extraLabelCount = Math.max(0, issue.labels.length - shownLabels.length);
  const holder = issue.claim?.holder ?? issue.assignee;

  return (
    <li
      className={cn(
        "ui-row flex h-[54px] items-center gap-2 rounded-[8px] px-2 transition-colors duration-150",
        selected && "bg-[var(--selected)]",
      )}
    >
      {/* Always-present checkbox slot to prevent layout shift */}
      <div className="flex h-5 w-4 shrink-0 items-center justify-center">
        {selectable && (
          <Checkbox
            checked={checked}
            onCheckedChange={onToggle}
            ariaLabel={t("issues.select", { title: issue.title })}
          />
        )}
      </div>

      <IssueStatusIcon status={issue.status} />

      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 text-left"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--fg)]">
            {issue.title}
          </span>
          {!compactRow &&
            shownLabels.map((label) => (
              <Badge key={label} variant="muted" className="shrink-0">
                {label}
              </Badge>
            ))}
          {!compactRow && extraLabelCount > 0 && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]">
              +{extraLabelCount}
            </span>
          )}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--fg-muted)]">
          <span className="shrink-0 font-mono">{shortKey}</span>
          <IssueSourceIcon provider={provider} hasUrl={Boolean(issue.url)} />
          {waitingStatus && (
            <Badge
              variant={
                waitingStatus === "failed"
                  ? "danger"
                  : waitingStatus === "blocked"
                    ? "warning"
                    : "muted"
              }
            >
              <Clock className="size-3" strokeWidth={1.5} />
              {waitingStatus === "failed"
                ? t("issues.waiting.markFailed")
                : waitingStatus === "blocked"
                  ? t("issues.waiting.markBlocked")
                  : t("issues.waiting.mark")}
            </Badge>
          )}
          {!Number.isNaN(ts) && (
            <span className="shrink-0">· {formatRelativeTimestamp(ts, language)}</span>
          )}
          {compactRow &&
            shownLabels.map((label) => (
              <span
                key={label}
                className="max-w-[84px] truncate rounded-full bg-[var(--hover)] px-1.5 py-0 text-[10.5px] text-[var(--fg-muted)]"
              >
                {label}
              </span>
            ))}
          {compactRow && extraLabelCount > 0 && (
            <span className="shrink-0 font-mono text-[10.5px] text-[var(--fg-subtle)]">
              +{extraLabelCount}
            </span>
          )}
          {holder && (
            <span className="inline-flex min-w-0 items-center gap-0.5 truncate">
              <span>·</span>
              <User className="size-3 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
              <span className="truncate">{holder}</span>
            </span>
          )}
        </div>
      </button>

      {/* Right-aligned fixed metadata slots (PR badge, comment count) */}
      <div className="flex shrink-0 items-center gap-1.5">
        {issue.linkedPr && <LinkedPrChip pr={issue.linkedPr} compact />}
        {typeof issue.commentCount === "number" && issue.commentCount > 0 && (
          <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
            <MessageSquare className="size-3" strokeWidth={1.5} />
            <span>{issue.commentCount}</span>
          </span>
        )}
      </div>
    </li>
  );
}
