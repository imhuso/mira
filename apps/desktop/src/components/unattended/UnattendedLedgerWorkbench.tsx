import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Eye,
  FolderGit2,
  Moon,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { usePluginAppsStore } from "../../store/plugin-apps-store.ts";
import { pathKey } from "../../store/projects-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import {
  type UnattendedLedgerItemView,
  useUnattendedStore,
} from "../../store/unattended-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select, type SelectOption } from "../ui/select.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { UnattendedBlockerCard } from "./UnattendedBlockerCard.tsx";
import {
  basenameOf,
  formatDeciderLabel,
  formatDecisionStatusLabel,
  formatDeliveryStateLabel,
  formatEntrySourceLabel,
  formatFullTimestamp,
  formatRelativeTimestamp,
  formatReversibilityLabel,
  hasDistinctDetailBody,
  isShortBlockerCode,
  jumpToUnattendedSession,
  resolveUnattendedSessionTitle,
  UNATTENDED_LEDGER_PAGE_ID,
} from "./unattended-helpers.ts";
import { UnattendedReverseForm } from "./UnattendedReverseForm.tsx";

type LedgerTab = "blockers" | "decisions" | "incidents" | "resolved" | "all";
const ALL_PROJECTS_VALUE = "__all__";

export interface UnattendedLedgerWorkbenchProps {
  readonly onClose: () => void;
}

export function UnattendedLedgerWorkbench({
  onClose,
}: UnattendedLedgerWorkbenchProps) {
  const { t, i18n } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const requestedItemTarget = usePluginAppsStore((s) => s.requestedItemTarget);
  const clearRequestedItemTarget = usePluginAppsStore(
    (s) => s.clearRequestedItemTarget,
  );

  const status = useUnattendedStore((s) => s.status);
  const blockers = useUnattendedStore((s) => s.blockers);
  const resolvedBlockers = useUnattendedStore((s) => s.resolvedBlockers);
  const decisions = useUnattendedStore((s) => s.decisions);
  const incidents = useUnattendedStore((s) => s.incidents);
  const busy = useUnattendedStore((s) => s.busy);
  const refreshAll = useUnattendedStore((s) => s.refreshAll);
  const setGlobal = useUnattendedStore((s) => s.setGlobal);
  const resolveBlockersBatch = useUnattendedStore(
    (s) => s.resolveBlockersBatch,
  );
  const markDecisionsSeen = useUnattendedStore((s) => s.markDecisionsSeen);
  const [markingAllSeen, setMarkingAllSeen] = useState(false);

  const [tab, setTab] = useState<LedgerTab>("blockers");
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>(
    ALL_PROJECTS_VALUE,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Narrow screens show either the list or one entry.
  const [detailOpen, setDetailOpen] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [batchBusy, setBatchBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  useEffect(() => {
    if (connected) {
      void refreshAll();
    }
  }, [connected, refreshAll]);

  // Default to decisions tab only when there are 0 unresolved blockers on first open and decisions exist
  const didAutoTabRef = useRef(false);
  useEffect(() => {
    if (didAutoTabRef.current) return;
    if (blockers.length > 0) {
      didAutoTabRef.current = true;
      return;
    }
    if (decisions.length > 0) {
      didAutoTabRef.current = true;
      setTab("decisions");
    } else if (resolvedBlockers.length > 0) {
      didAutoTabRef.current = true;
      setTab("resolved");
    }
  }, [blockers.length, decisions.length, resolvedBlockers.length]);

  const allEntries = useMemo(() => {
    return [...blockers, ...decisions, ...incidents, ...resolvedBlockers].sort(
      (a, b) => b.createdAt - a.createdAt,
    );
  }, [blockers, decisions, incidents, resolvedBlockers]);

  const projectOptions = useMemo<readonly SelectOption[]>(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const item of allEntries) {
      const key = pathKey(item.repoRoot);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { label: basenameOf(item.repoRoot), count: 1 });
      }
    }
    const entries = [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
    return [
      {
        value: ALL_PROJECTS_VALUE,
        label: t("unattended.ledger.allProjects"),
      },
      ...entries.map(([key, info]) => ({
        value: key,
        label: `${info.label} (${info.count})`,
      })),
    ];
  }, [allEntries, t]);

  const baseTabEntries = useMemo<readonly UnattendedLedgerItemView[]>(() => {
    switch (tab) {
      case "blockers":
        return blockers;
      case "decisions":
        return decisions;
      case "incidents":
        return incidents;
      case "resolved":
        return resolvedBlockers;
      case "all":
        return allEntries;
    }
  }, [tab, blockers, decisions, incidents, resolvedBlockers, allEntries]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return baseTabEntries.filter((e) => {
      if (
        projectFilter !== ALL_PROJECTS_VALUE &&
        pathKey(e.repoRoot) !== projectFilter
      ) {
        return false;
      }
      if (!q) return true;
      const sessTitle =
        resolveUnattendedSessionTitle(
          e.sessionId,
          sessions,
          sessionTitles,
          t,
        ) ?? "";
      const hay = [
        isShortBlockerCode(e.code) ? e.code : undefined,
        e.summary,
        e.detail,
        e.topic,
        e.choice,
        e.basis,
        e.point,
        e.question,
        e.recommend,
        e.resume,
        e.scene,
        e.issue,
        e.resolvedChoice,
        e.resolvedNote,
        basenameOf(e.repoRoot),
        sessTitle,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [baseTabEntries, projectFilter, query, sessions, sessionTitles, t]);

  // Keep selected item synchronized with visible entries
  const activeEntry = useMemo(() => {
    if (filteredEntries.length === 0) return null;
    if (selectedId) {
      const found = filteredEntries.find((x) => x.id === selectedId);
      if (found) return found;
    }
    return filteredEntries[0] ?? null;
  }, [filteredEntries, selectedId]);

  const activeIndex = useMemo(() => {
    if (!activeEntry) return 0;
    const idx = filteredEntries.findIndex((x) => x.id === activeEntry.id);
    return idx >= 0 ? idx : 0;
  }, [activeEntry, filteredEntries]);

  useEffect(() => {
    setBatchMode(false);
    setCheckedIds(new Set());
  }, [tab]);

  useEffect(() => {
    if (
      !requestedItemTarget ||
      requestedItemTarget.pageId !== UNATTENDED_LEDGER_PAGE_ID
    ) {
      return;
    }
    const targetId = requestedItemTarget.itemId;
    const hitBlocker = blockers.find((x) => x.id === targetId || x.code === targetId);
    if (hitBlocker) {
      setTab("blockers");
      setSelectedId(hitBlocker.id);
      setDetailOpen(true);
      clearRequestedItemTarget();
      return;
    }
    const hitDecision = decisions.find((x) => x.id === targetId);
    if (hitDecision) {
      setTab("decisions");
      setSelectedId(hitDecision.id);
      setDetailOpen(true);
      clearRequestedItemTarget();
      return;
    }
    const hitResolved = resolvedBlockers.find((x) => x.id === targetId || x.code === targetId);
    if (hitResolved) {
      setTab("resolved");
      setSelectedId(hitResolved.id);
      setDetailOpen(true);
      clearRequestedItemTarget();
    }
  }, [
    requestedItemTarget,
    blockers,
    decisions,
    resolvedBlockers,
    clearRequestedItemTarget,
  ]);

  // ArrowUp / ArrowDown keyboard navigation in the left list
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        filteredEntries.length <= 1
      ) {
        return;
      }
      if (
        document.querySelector(
          '[role="menu"], [role="listbox"], [role="alertdialog"]',
        )
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const inText = Boolean(
        target &&
          ((target.tagName === "INPUT" &&
            target.dataset.ledgerSearch !== "true") ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable),
      );
      if (inText || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next =
          filteredEntries[
            Math.min(filteredEntries.length - 1, activeIndex + 1)
          ];
        if (next) {
          setSelectedId(next.id);
          rowRefs.current.get(next.id)?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = filteredEntries[Math.max(0, activeIndex - 1)];
        if (prev) {
          setSelectedId(prev.id);
          rowRefs.current.get(prev.id)?.scrollIntoView({ block: "nearest" });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filteredEntries, activeIndex]);

  const handleToggleGlobal = async (nextOn: boolean) => {
    const activeSession = sessions.find((s) => s.id === activeSessionId);
    const report = await setGlobal(nextOn, { cwd: activeSession?.cwd });
    if (!nextOn && report) {
      if (report.unresolvedBlockers.length > 0) {
        toast.message(
          t("unattended.quick.offWithBlockersToast", {
            count: report.unresolvedBlockers.length,
          }),
        );
      } else if (report.decisions.length > 0) {
        toast.success(
          t("unattended.quick.offCleanWithDecisionsToast", {
            count: report.decisions.length,
          }),
        );
      }
    }
  };

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshAll();
    } finally {
      setRefreshing(false);
    }
  }, [refreshAll]);

  const toggleCheck = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const unresolvedFiltered = useMemo(
    () => filteredEntries.filter((x) => x.kind === "blocker" && !x.resolved),
    [filteredEntries],
  );
  const allVisibleChecked =
    unresolvedFiltered.length > 0 &&
    unresolvedFiltered.every((x) => checkedIds.has(x.id));

  const handleBatchResolve = async () => {
    if (checkedIds.size === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      const count = await resolveBlockersBatch(
        [...checkedIds],
        t("unattended.quick.fallbackAcknowledgeLabel"),
      );
      setCheckedIds(new Set());
      setBatchMode(false);
      if (count > 0) {
        toast.success(t("unattended.ledger.batchResolvedToast", { count }));
      }
    } finally {
      setBatchBusy(false);
    }
  };

  const unseenDecisionCount = useMemo(
    () => decisions.filter((d) => d.seenAt === undefined).length,
    [decisions],
  );

  const handleMarkAllSeen = async () => {
    if (markingAllSeen || unseenDecisionCount === 0) return;
    setMarkingAllSeen(true);
    try {
      const count = await markDecisionsSeen({ all: true });
      if (count > 0) {
        toast.success(t("unattended.ledger.markedSeenToast", { count }));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setMarkingAllSeen(false);
    }
  };

  const globalOn = status.globalOn;
  const alert = status.alert;
  const hasFilters =
    query.trim().length > 0 || projectFilter !== ALL_PROJECTS_VALUE;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--surface-raised)] select-none">
      {/* Crisp 44px edge-to-edge top bar matching ArchivedThreadsModal */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-4">
        <div className="flex min-w-0 items-center gap-2">
          <Moon
            className="size-4 shrink-0 text-[var(--fg-muted)]"
            strokeWidth={1.5}
          />
          <h2 className="truncate text-[14px] font-medium leading-5 tracking-[-0.01em] text-[var(--fg)]">
            {t("unattended.ledger.title")}
          </h2>
          <span
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium tabular-nums",
              alert
                ? "bg-[color-mix(in_srgb,var(--danger)_13%,transparent)] text-[var(--danger)]"
                : globalOn
                  ? "bg-[color-mix(in_srgb,var(--warning)_13%,transparent)] text-[var(--warning)]"
                  : "bg-[var(--surface)] text-[var(--fg-muted)]",
            )}
          >
            {alert === "stalled"
              ? t("unattended.quick.alertStalled")
              : globalOn
                ? t("unattended.quick.stateOn")
                : t("unattended.quick.stateOff")}
          </span>
          {globalOn && status.runningManagedCount > 0 && (
            <span className="hidden text-[11.5px] tabular-nums text-[var(--fg-muted)] sm:inline">
              ·{" "}
              {t("unattended.ledger.runningManagedInline", {
                count: status.runningManagedCount,
              })}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {tab === "decisions" && unseenDecisionCount > 0 && (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={markingAllSeen || !connected}
                onClick={() => void handleMarkAllSeen()}
              >
                <Eye className="size-3.5" strokeWidth={1.5} />
                <span>{t("unattended.ledger.markAllSeenBtn")}</span>
              </Button>
              <span
                aria-hidden="true"
                className="mx-0.5 h-3.5 w-px bg-[var(--border)]"
              />
            </>
          )}
          {tab === "blockers" && unresolvedFiltered.length > 0 && (
            <>
              <Button
                variant={batchMode ? "secondary" : "ghost"}
                size="sm"
                onClick={() => {
                  setBatchMode((prev) => {
                    if (prev) setCheckedIds(new Set());
                    return !prev;
                  });
                }}
              >
                <CheckSquare className="size-3.5" strokeWidth={1.5} />
                <span>
                  {batchMode
                    ? t("unattended.ledger.batchDone")
                    : t("unattended.ledger.batchSelect")}
                </span>
              </Button>
              <span
                aria-hidden="true"
                className="mx-0.5 h-3.5 w-px bg-[var(--border)]"
              />
            </>
          )}

          {/* Away mode switch (replaces competing solid blue header button) */}
          <div className="flex items-center gap-2 rounded-[7px] px-1.5 py-1">
            <span className="text-[12px] text-[var(--fg-muted)]">
              {t("unattended.ledger.awaySwitchLabel")}
            </span>
            <Switch
              size="sm"
              checked={globalOn}
              disabled={busy || !connected}
              onCheckedChange={(checked) => void handleToggleGlobal(checked)}
              aria-label={t("unattended.quick.toggleLabel")}
            />
          </div>

          <span
            aria-hidden="true"
            className="mx-0.5 h-3.5 w-px bg-[var(--border)]"
          />

          <IconButton
            small
            label={t("unattended.quick.openSettings")}
            onClick={() => {
              onClose();
              openSettings("unattended");
            }}
          >
            <Settings className="size-3.5" strokeWidth={1.5} />
          </IconButton>

          <IconButton
            small
            label={t("pluginApps.refresh")}
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "status-arc-spin")}
              strokeWidth={1.5}
            />
          </IconButton>

          <IconButton
            small
            label={t("common.close")}
            shortcut="Esc"
            onClick={onClose}
          >
            <X className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>
      </header>

      {/* Main Split Body */}
      <div className="flex min-h-0 flex-1">
        {/* Left Column: Tabs, Search, Project Filter & Compact Entry Rail */}
        <div
          data-testid="unattended-entry-list"
          className={cn(
            "min-h-0 w-full flex-col md:flex md:w-[392px] md:shrink-0 md:border-r md:border-[var(--border)] lg:w-[424px]",
            detailOpen ? "hidden" : "flex",
          )}
        >
          <div className="shrink-0 space-y-2 border-b border-[var(--border)] px-3 py-2.5">
            <SegmentedControl
              size="sm"
              className="w-full"
              value={tab}
              onValueChange={(next) => setTab(next as LedgerTab)}
              options={[
                {
                  value: "blockers",
                  label: t("hosting.panel.waitingTitle"),
                  count: blockers.length,
                },
                {
                  value: "decisions",
                  label: t("hosting.panel.decidedTitle"),
                  count: decisions.length,
                },
                {
                  value: "incidents",
                  label: t("unattended.ledger.tabIncidents"),
                  count: incidents.length,
                },
                {
                  value: "resolved",
                  label: t("unattended.ledger.tabResolved"),
                  count: resolvedBlockers.length,
                },
                {
                  value: "all",
                  label: t("unattended.ledger.tabAll"),
                  count: allEntries.length,
                },
              ]}
            />

            <div className="flex items-center gap-1.5">
              <div className="ui-search-box flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
                <Search
                  className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  data-ledger-search="true"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("unattended.ledger.searchPlaceholder")}
                  aria-label={t("unattended.ledger.searchPlaceholder")}
                  className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                />
                {query && (
                  <IconButton
                    small
                    label={t("models.clearSearch")}
                    onClick={() => {
                      setQuery("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
              </div>

              {projectOptions.length > 2 && (
                <Select
                  size="sm"
                  align="end"
                  value={projectFilter}
                  onValueChange={setProjectFilter}
                  options={projectOptions}
                  aria-label={t("unattended.ledger.projectFilterAria")}
                  className="w-[128px] shrink-0"
                  contentClassName="w-[220px]"
                />
              )}
            </div>
          </div>

          {/* Left Scrollable List */}
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {filteredEntries.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                <div className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-subtle)]">
                  <Moon className="size-4" strokeWidth={1.5} />
                </div>
                <p className="text-[13px] font-medium text-[var(--fg-muted)]">
                  {hasFilters
                    ? t("unattended.ledger.noSearchMatch")
                    : tab === "blockers"
                      ? t("unattended.ledger.emptyBlockersTitle")
                      : tab === "decisions"
                        ? t("unattended.ledger.emptyDecisionsTitle")
                        : t("unattended.ledger.emptyResolvedTitle")}
                </p>
                <p className="max-w-[260px] text-[12px] leading-[18px] text-[var(--fg-subtle)]">
                  {hasFilters
                    ? t("unattended.ledger.noSearchMatchDesc")
                    : tab === "blockers"
                      ? t("unattended.ledger.emptyBlockersDesc")
                      : tab === "decisions"
                        ? t("unattended.ledger.emptyDecisionsDesc")
                        : t("unattended.ledger.emptyResolvedDesc")}
                </p>
                {hasFilters && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setQuery("");
                      setProjectFilter(ALL_PROJECTS_VALUE);
                      searchInputRef.current?.focus();
                    }}
                  >
                    {t("settings.archivedModal.clearFilters")}
                  </Button>
                )}
              </div>
            ) : (
              <ul className="space-y-1">
                {filteredEntries.map((entry) => {
                  const isActive = activeEntry?.id === entry.id;
                  const isOpenBlocker =
                    entry.kind === "blocker" && !entry.resolved;
                  const isDecision = entry.kind === "decision";
                  const isUnseenDecision =
                    isDecision && entry.seenAt === undefined;
                  const isUndelivered =
                    isDecision &&
                    (entry.status ?? "active") === "active" &&
                    entry.delivery?.state === "undelivered";
                  const sessTitle = resolveUnattendedSessionTitle(
                    entry.sessionId,
                    sessions,
                    sessionTitles,
                    t,
                  );
                  const checked = checkedIds.has(entry.id);
                  const titleText = isDecision
                    ? entry.topic && entry.choice
                      ? `${entry.topic} → ${entry.choice}`
                      : entry.summary
                    : (entry.question ?? entry.summary);

                  return (
                    <li
                      key={entry.id}
                      ref={(el) => {
                        if (el) rowRefs.current.set(entry.id, el);
                        else rowRefs.current.delete(entry.id);
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (batchMode && isOpenBlocker) {
                            toggleCheck(entry.id);
                          }
                          setSelectedId(entry.id);
                          if (!batchMode) setDetailOpen(true);
                        }}
                        aria-current={isActive ? "true" : undefined}
                        className={cn(
                          "flex w-full cursor-pointer items-start gap-2.5 rounded-[8px] px-2.5 py-2 text-left transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                          isActive
                            ? "bg-[var(--selected)]"
                            : "hover:bg-[var(--hover)]",
                        )}
                      >
                        {batchMode && isOpenBlocker && (
                          <span
                            aria-hidden="true"
                            className={cn(
                              "mt-1 inline-flex size-[15px] shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-[120ms]",
                              checked
                                ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]"
                                : "border-[var(--border-strong)] bg-[var(--surface-raised)]",
                            )}
                          >
                            {checked && (
                              <Check className="size-3" strokeWidth={2.2} />
                            )}
                          </span>
                        )}

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <StatusDot
                                tone={
                                  isOpenBlocker || isUndelivered
                                    ? "waiting"
                                    : isUnseenDecision
                                      ? "waiting"
                                      : "ok"
                                }
                                size="sm"
                              />
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                                {basenameOf(entry.repoRoot)}
                              </span>
                              {isDecision && (
                                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
                                  {formatDeciderLabel(entry, t)}
                                </span>
                              )}
                              {isUnseenDecision && (
                                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--warning)]">
                                  {t("unattended.ledger.unseenBadge")}
                                </span>
                              )}
                              {isUndelivered && (
                                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--danger)_13%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--danger)]">
                                  {t("unattended.ledger.deliveryUndelivered")}
                                </span>
                              )}
                              {isShortBlockerCode(entry.code) && (
                                <span
                                  className={cn(
                                    "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 font-mono text-[10.5px] font-medium tabular-nums",
                                    isOpenBlocker
                                      ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]"
                                      : "bg-[var(--surface)] text-[var(--fg-subtle)]",
                                  )}
                                >
                                  {entry.code.toUpperCase()}
                                </span>
                              )}
                            </div>
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--fg-subtle)]">
                              {formatRelativeTimestamp(
                                entry.resolvedAt ?? entry.createdAt,
                                i18n.language,
                              )}
                            </span>
                          </div>

                          <div className="mt-1 line-clamp-2 text-[13px] font-medium leading-[18.5px] text-[var(--fg)]">
                            {titleText}
                          </div>

                          <div className="mt-1 flex items-center gap-1.5 truncate text-[11.5px] text-[var(--fg-subtle)]">
                            <span className="truncate">
                              {sessTitle ??
                                formatEntrySourceLabel(entry.source, t)}
                            </span>
                            {isDecision && (
                              <>
                                <span>·</span>
                                <span className="shrink-0">
                                  {formatDecisionStatusLabel(entry, t)}
                                </span>
                              </>
                            )}
                            {isOpenBlocker &&
                              entry.options &&
                              entry.options.length > 0 && (
                                <>
                                  <span>·</span>
                                  <span className="shrink-0 tabular-nums">
                                    {t("unattended.ledger.optionsCount", {
                                      count: entry.options.length,
                                    })}
                                  </span>
                                </>
                              )}
                            {entry.kind === "blocker" &&
                              entry.resolved &&
                              entry.resolvedChoice && (
                                <>
                                  <span>·</span>
                                  <span className="truncate text-[var(--success)]">
                                    {entry.resolvedChoice}
                                  </span>
                                </>
                              )}
                          </div>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Left Footer Keyboard Hints */}
          {filteredEntries.length > 0 && !batchMode && (
            <div className="flex h-12 shrink-0 items-center border-t border-[var(--border)] px-3.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--fg-subtle)]">
                <span>↑↓ {t("unattended.ledger.kbdSwitch")}</span>
                {activeEntry?.kind === "blocker" && !activeEntry.resolved && (
                  <>
                    <span>1–9 {t("unattended.ledger.kbdPickOption")}</span>
                    <span>{formatKeybindingDisplay("Enter")} {t("unattended.ledger.kbdConfirmResume")}</span>
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Shared Ask-Style Decision Card OR Read-Only Ledger Detail */}
        <div
          data-testid="unattended-entry-detail"
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)] md:flex",
            detailOpen ? "flex" : "hidden",
          )}
        >
          <Button
            variant="ghost"
            size="sm"
            className="touch-target m-1 shrink-0 gap-1 self-start md:hidden"
            onClick={() => setDetailOpen(false)}
          >
            <ChevronLeft className="size-3.5" strokeWidth={1.5} />
            {t("hosting.panel.back")}
          </Button>
          {!activeEntry ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
              <div className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-subtle)]">
                <CheckCircle2 className="size-4" strokeWidth={1.5} />
              </div>
              <p className="text-[13px] font-medium text-[var(--fg-muted)]">
                {t("unattended.ledger.detailEmptyTitle")}
              </p>
              <p className="max-w-[320px] text-[12px] leading-[18px] text-[var(--fg-subtle)]">
                {t("unattended.ledger.detailEmptyDesc")}
              </p>
            </div>
          ) : activeEntry.kind === "blocker" && !activeEntry.resolved ? (
            <UnattendedBlockerCard
              key={activeEntry.id}
              blocker={activeEntry}
              stepIndex={activeIndex}
              totalSteps={filteredEntries.length}
              variant="workbench"
              keyboardActive={!batchMode}
              onStepChange={(nextIdx) => {
                const target = filteredEntries[nextIdx];
                if (target) setSelectedId(target.id);
              }}
              onAfterJumpSession={onClose}
              onResolved={(nextIdx) => {
                const remaining = filteredEntries.filter(
                  (x) => x.id !== activeEntry.id,
                );
                const next =
                  remaining[Math.min(nextIdx, remaining.length - 1)] ?? null;
                setSelectedId(next?.id ?? null);
              }}
            />
          ) : (
            <UnattendedReadonlyDetail
              key={activeEntry.id}
              entry={activeEntry}
              stepIndex={activeIndex}
              totalSteps={filteredEntries.length}
              onStepChange={(nextIdx) => {
                const target = filteredEntries[nextIdx];
                if (target) setSelectedId(target.id);
              }}
              onSelectEntryId={(targetId) => {
                setTab("decisions");
                setSelectedId(targetId);
              }}
              onAfterJumpSession={onClose}
            />
          )}
        </div>
      </div>

      {/* Full-width Batch Action Bar when batchMode is active */}
      {batchMode && unresolvedFiltered.length > 0 && (
        <footer className="flex h-12 shrink-0 items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--surface-raised)] px-4">
          <div className="flex items-center gap-2.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                if (allVisibleChecked) {
                  setCheckedIds(new Set());
                } else {
                  setCheckedIds(new Set(unresolvedFiltered.map((x) => x.id)));
                }
              }}
            >
              {allVisibleChecked
                ? t("settings.archivedModal.deselectAll")
                : t("settings.archivedModal.selectAll")}
            </Button>
            <span className="text-[12px] tabular-nums text-[var(--fg-muted)]">
              {t("settings.archivedModal.selectedCount", {
                count: checkedIds.size,
              })}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="brand"
              size="sm"
              disabled={checkedIds.size === 0 || batchBusy}
              onClick={() => void handleBatchResolve()}
            >
              <Check className="size-3.5" strokeWidth={1.75} />
              <span>{t("unattended.ledger.batchResolveBtn")}</span>
            </Button>
          </div>
        </footer>
      )}
    </div>
  );
}

function UnattendedReadonlyDetail({
  entry,
  stepIndex,
  totalSteps,
  onStepChange,
  onSelectEntryId,
  onAfterJumpSession,
}: {
  readonly entry: UnattendedLedgerItemView;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly onStepChange: (nextIdx: number) => void;
  readonly onSelectEntryId: (id: string) => void;
  readonly onAfterJumpSession: () => void;
}) {
  const { t, i18n } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const redeliverDecision = useUnattendedStore((s) => s.redeliverDecision);
  const markDecisionsSeen = useUnattendedStore((s) => s.markDecisionsSeen);

  const [reverseOpen, setReverseOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);

  const liveSession = sessions.find(
    (x) => x.id === entry.sessionId && x.status !== "disposed",
  );
  const sessionLabel = liveSession
    ? resolveUnattendedSessionTitle(entry.sessionId, sessions, sessionTitles, t)
    : null;
  const isDecision = entry.kind === "decision";
  const showDetail = hasDistinctDetailBody(entry);
  const deliveryLabel = isDecision ? formatDeliveryStateLabel(entry, t) : null;
  const isUnseen = isDecision && entry.seenAt === undefined;
  const canReverse =
    isDecision &&
    (entry.status ?? "active") === "active" &&
    entry.reversible !== false;
  const canRedeliver =
    isDecision &&
    (entry.status ?? "active") === "active" &&
    entry.delivery?.state === "undelivered";

  const handleMarkSeen = async () => {
    if (actionBusy || !isUnseen) return;
    setActionBusy(true);
    try {
      const count = await markDecisionsSeen({ ids: [entry.id] });
      if (count > 0) {
        toast.success(t("unattended.ledger.markedSeenToast", { count }));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setActionBusy(false);
    }
  };

  const handleRedeliver = async () => {
    if (actionBusy || !canRedeliver) return;
    setActionBusy(true);
    try {
      const res = await redeliverDecision(entry.id);
      if (res.delivered) {
        toast.success(t("unattended.ledger.redeliverSuccessToast"));
      } else {
        toast.error(
          res.error
            ? formatUserError(res.error, t)
            : t("unattended.ledger.redeliverFailedToast"),
        );
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-6 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
              isDecision && (entry.status === "reversed" || entry.status === "withdrawn")
                ? "bg-[var(--surface)] text-[var(--fg-muted)]"
                : "bg-[color-mix(in_srgb,var(--success)_13%,transparent)] text-[var(--success)]",
            )}
          >
            {isDecision
              ? formatDecisionStatusLabel(entry, t)
              : t("unattended.ledger.badgeResolved")}
          </span>
          {isDecision && (
            <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
              {formatDeciderLabel(entry, t)}
            </span>
          )}
          {isUnseen && (
            <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--warning)]">
              {t("unattended.ledger.unseenBadge")}
            </span>
          )}
          {deliveryLabel && (
            <span
              className={cn(
                "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium",
                entry.delivery?.state === "undelivered"
                  ? "bg-[color-mix(in_srgb,var(--danger)_13%,transparent)] text-[var(--danger)]"
                  : entry.delivery?.state === "pending"
                    ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]"
                    : "bg-[color-mix(in_srgb,var(--success)_13%,transparent)] text-[var(--success)]",
              )}
            >
              {deliveryLabel}
            </span>
          )}
          <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
            <FolderGit2 className="size-3 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <span>{basenameOf(entry.repoRoot)}</span>
          </span>
          {sessionLabel && liveSession && (
            <Tooltip content={t("unattended.quick.jumpToSessionTooltip")}>
              <button
                type="button"
                onClick={() => {
                  jumpToUnattendedSession(entry.sessionId);
                  onAfterJumpSession();
                }}
                className="inline-flex min-w-0 cursor-pointer items-center gap-0.5 truncate rounded-[5px] px-1.5 py-0.5 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                <span className="truncate">{sessionLabel}</span>
                <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.5} />
              </button>
            </Tooltip>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
            {formatFullTimestamp(
              entry.resolvedAt ?? entry.createdAt,
              i18n.language,
            )}
          </span>
          {totalSteps > 1 && (
            <div className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] border border-[var(--border)] bg-[var(--surface)] p-[2px]">
              <button
                type="button"
                disabled={stepIndex <= 0}
                aria-label={t("unattended.quick.prevBlocker")}
                onClick={() => onStepChange(Math.max(0, stepIndex - 1))}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--surface-raised)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-35"
              >
                <ChevronLeft className="size-3" strokeWidth={1.75} />
              </button>
              <span className="min-w-[34px] px-1 text-center font-mono text-[11px] font-medium tabular-nums text-[var(--fg-muted)]">
                {stepIndex + 1} / {totalSteps}
              </span>
              <button
                type="button"
                disabled={stepIndex >= totalSteps - 1}
                aria-label={t("unattended.quick.nextBlocker")}
                onClick={() =>
                  onStepChange(Math.min(totalSteps - 1, stepIndex + 1))
                }
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--surface-raised)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-35"
              >
                <ChevronRight className="size-3" strokeWidth={1.75} />
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5 select-text">
        <h3 className="text-[14.5px] font-medium leading-[22px] tracking-[-0.01em] text-[var(--fg)]">
          {isDecision
            ? entry.topic && entry.choice
              ? `${entry.topic} → ${entry.choice}`
              : entry.summary
            : (entry.question ?? entry.summary)}
        </h3>

        <dl className="space-y-2 border-t border-[var(--border)] pt-3 text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
          {isDecision ? (
            <>
              <div className="flex items-baseline gap-2">
                <dt className="shrink-0 font-medium text-[var(--fg)]">
                  {t("unattended.ledger.deciderLabel")}
                </dt>
                <dd className="min-w-0 flex-1 text-[var(--fg)]">
                  {formatDeciderLabel(entry, t)}
                </dd>
              </div>
              {entry.choice && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.ledger.chosenOptionLabel")}
                  </dt>
                  <dd className="min-w-0 flex-1 text-[var(--fg)]">
                    {entry.choice}
                  </dd>
                </div>
              )}
              {entry.basis && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.ledger.decisionBasisLabel")}
                  </dt>
                  <dd className="min-w-0 flex-1">{entry.basis}</dd>
                </div>
              )}
              <div className="flex items-baseline gap-2">
                <dt className="shrink-0 font-medium text-[var(--fg)]">
                  {t("unattended.ledger.reversibilityLabel")}
                </dt>
                <dd className="min-w-0 flex-1">
                  <span>{formatReversibilityLabel(entry, t)}</span>
                  {entry.reversible === false && entry.irreversibleReason && (
                    <span className="ml-1.5 text-[var(--fg-subtle)]">
                      — {entry.irreversibleReason}
                    </span>
                  )}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="shrink-0 font-medium text-[var(--fg)]">
                  {t("unattended.ledger.seenStateLabel")}
                </dt>
                <dd className="min-w-0 flex-1">
                  {isUnseen
                    ? t("unattended.ledger.unseenBadge")
                    : t("unattended.ledger.seenBadge")}
                </dd>
              </div>
              {entry.delivery && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.ledger.deliveryLabel")}
                  </dt>
                  <dd className="min-w-0 flex-1">
                    <span>{deliveryLabel}</span>
                    {entry.delivery.error && (
                      <span className="ml-1.5 text-[var(--danger)]">
                        — {formatUserError(entry.delivery.error, t)}
                      </span>
                    )}
                  </dd>
                </div>
              )}
              {entry.reversesId && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.ledger.reversesLabel")}
                  </dt>
                  <dd className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => onSelectEntryId(entry.reversesId!)}
                      className="cursor-pointer text-[var(--brand)] hover:underline"
                    >
                      {t("unattended.ledger.viewLinkedDecision")}
                    </button>
                  </dd>
                </div>
              )}
              {entry.reversedById && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.ledger.reversedByLabel")}
                  </dt>
                  <dd className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => onSelectEntryId(entry.reversedById!)}
                      className="cursor-pointer text-[var(--brand)] hover:underline"
                    >
                      {t("unattended.ledger.viewLinkedDecision")}
                    </button>
                  </dd>
                </div>
              )}
            </>
          ) : (
            <>
              {(entry.resolvedChoice || entry.resolvedNote) && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.ledger.finalDecisionLabel")}
                  </dt>
                  <dd className="min-w-0 flex-1 font-medium text-[var(--success)]">
                    {[entry.resolvedChoice, entry.resolvedNote]
                      .filter(Boolean)
                      .join(" · ")}
                  </dd>
                </div>
              )}
              {entry.point && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.quick.ctxPoint")}
                  </dt>
                  <dd className="min-w-0 flex-1">{entry.point}</dd>
                </div>
              )}
              {entry.resume && (
                <div className="flex items-baseline gap-2">
                  <dt className="shrink-0 font-medium text-[var(--fg)]">
                    {t("unattended.quick.ctxResume")}
                  </dt>
                  <dd className="min-w-0 flex-1">{entry.resume}</dd>
                </div>
              )}
            </>
          )}
        </dl>

        {canReverse && reverseOpen && (
          <UnattendedReverseForm entryId={entry.id} onClose={() => setReverseOpen(false)} />
        )}

        {showDetail && entry.detail && (
          <div className="border-t border-[var(--border)] pt-3 text-[13px] leading-[20px] text-[var(--fg-muted)]">
            <MarkdownContent content={entry.detail} />
          </div>
        )}
      </div>

      {(liveSession || isUnseen || canReverse || canRedeliver) && (
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--surface-raised)] px-6">
          <div className="flex items-center gap-2">
            {liveSession && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  jumpToUnattendedSession(entry.sessionId);
                  onAfterJumpSession();
                }}
              >
                <span>{t("unattended.ledger.openOriginSession")}</span>
                <ArrowUpRight className="size-3.5" strokeWidth={1.5} />
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isUnseen && (
              <Button
                variant="secondary"
                size="sm"
                disabled={actionBusy || !connected}
                onClick={() => void handleMarkSeen()}
              >
                <Eye className="size-3.5" strokeWidth={1.5} />
                <span>{t("unattended.ledger.markSeenBtn")}</span>
              </Button>
            )}
            {canRedeliver && (
              <Button
                variant="brand"
                size="sm"
                disabled={actionBusy || !connected}
                onClick={() => void handleRedeliver()}
              >
                <RefreshCw className="size-3.5" strokeWidth={1.5} />
                <span>{t("unattended.ledger.redeliverBtn")}</span>
              </Button>
            )}
            {canReverse && !reverseOpen && (
              <Button
                variant="brand"
                size="sm"
                disabled={actionBusy || !connected}
                onClick={() => setReverseOpen(true)}
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
                <span>{t("unattended.ledger.reverseBtn")}</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
