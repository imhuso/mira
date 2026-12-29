import { copyText } from "../lib/clipboard.ts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArchiveRestore,
  CheckSquare,
  FolderDown,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { recordSessionJump } from "../lib/app-navigator.ts";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import { matchesSessionIdQuery } from "../lib/session-id-search.ts";
import { usePresence } from "../lib/use-ui-motion.ts";
import { useAgentHubStore } from "../store/agent-hub-store.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import {
  getCoreClient,
  isVisibleThreadSession,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import { announceBatch, settleBatch } from "./archived/archived-batch.ts";
import {
  getArchivedSortTimestamp,
  groupArchivedSessionsByTime,
  resolveArchivedProject,
  type ArchivedSortMode,
  type ArchivedTimeGroupKey,
} from "./archived/archived-helpers.ts";
import { ArchivedThreadPreview } from "./archived/ArchivedThreadPreview.tsx";
import { ArchivedThreadRow } from "./archived/ArchivedThreadRow.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Select, type SelectOption } from "./ui/select.tsx";

const ALL_PROJECTS_VALUE = "__all__";

const GROUP_LABEL_KEY: Record<ArchivedTimeGroupKey, string> = {
  today: "settings.archivedModal.groupToday",
  yesterday: "settings.archivedModal.groupYesterday",
  past7Days: "settings.archivedModal.groupPast7Days",
  past30Days: "settings.archivedModal.groupPast30Days",
  earlier: "settings.archivedModal.groupEarlier",
};

type PendingDeleteTarget =
  | { readonly kind: "single"; readonly sessionId: string; readonly title: string }
  | { readonly kind: "batch"; readonly sessionIds: readonly string[] };

export interface ArchivedThreadsModalProps {
  readonly open?: boolean;
  readonly sessions?: readonly SessionSummary[];
}

export function ArchivedThreadsModal({
  open: openProp,
  sessions: sessionsProp,
}: ArchivedThreadsModalProps) {
  const storeOpen = useSettingsStore((s) => s.archivedModalOpen);
  const open = openProp ?? storeOpen;
  const { mounted, closing } = usePresence(open, 130);
  if (!mounted) return null;
  return (
    <ArchivedThreadsModalContent
      open={open}
      closing={closing}
      sessions={sessionsProp}
    />
  );
}

function ArchivedThreadsModalContent({
  open,
  closing,
  sessions: sessionsProp,
}: {
  readonly open: boolean;
  readonly closing: boolean;
  readonly sessions?: readonly SessionSummary[];
}) {
  const mounted = true;
  const { t } = useTranslation();
  const closeArchivedModal = useSettingsStore((s) => s.closeArchivedModal);
  const closeSettings = useSettingsStore((s) => s.closeSettings);

  const connectionState = useSessionStore((s) => s.connectionState);
  const storeSessions = useSessionStore((s) => s.sessions);
  const [fetchedArchivedSessions, setFetchedArchivedSessions] = useState<
    readonly SessionSummary[] | null
  >(null);

  // Fetch archived root sessions on demand when the modal opens instead of keeping
  // 1,800+ archived summaries pinned inside global `useSessionStore.sessions`.
  useEffect(() => {
    if (sessionsProp || !open || connectionState !== "connected") return;
    let cancelled = false;
    void getCoreClient()
      .query<
        { includeArchived?: boolean; rootsOnly?: boolean },
        SessionSummary[]
      >({
        name: "session.list",
        params: { includeArchived: true, rootsOnly: true },
      })
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setFetchedArchivedSessions(list.filter((item) => item.archived));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionsProp, open, connectionState]);

  const sessions = useMemo(() => {
    if (sessionsProp) return sessionsProp;
    if (!fetchedArchivedSessions) return storeSessions;
    const merged = new Map<string, SessionSummary>();
    for (const item of fetchedArchivedSessions) {
      merged.set(item.id, item);
    }
    // Overlay live store entries so newly archived / unarchived / disposed changes reflect immediately
    for (const item of storeSessions) {
      merged.set(item.id, item);
    }
    return [...merged.values()];
  }, [sessionsProp, fetchedArchivedSessions, storeSessions]);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const hasMessagesBySession = useSessionStore((s) => s.hasMessagesBySession);
  const selectSession = useSessionStore((s) => s.selectSession);
  const unarchiveSession = useSessionStore((s) => s.unarchiveSession);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const disposeSession = useSessionStore((s) => s.disposeSession);
  const setCwd = useSessionStore((s) => s.setCwd);

  const projects = useProjectsStore((s) => s.projects);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const setActiveProject = useProjectsStore((s) => s.setActiveProject);
  const teamModeBySession = useAgentHubStore((s) => s.teamModeBySession);

  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>(ALL_PROJECTS_VALUE);
  const [sortBy, setSortBy] = useState<ArchivedSortMode>("archivedAt");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingDelete, setPendingDelete] =
    useState<PendingDeleteTarget | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [ftsMatches, setFtsMatches] = useState<
    ReadonlyMap<string, string | undefined> | null
  >(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  // `mounted` and `closing` are managed by the outer shell so closed modals keep zero store subscriptions.

  // Reset transient state after close animation finishes
  useEffect(() => {
    if (!mounted) {
      setQuery("");
      setProjectFilter(ALL_PROJECTS_VALUE);
      setSortBy("archivedAt");
      setSelectedId(null);
      setBatchMode(false);
      setCheckedIds(new Set());
      setPendingDelete(null);
      setActionBusy(false);
      setFtsMatches(null);
    }
  }, [mounted]);

  // Debounced Core SQLite FTS search so searching transcript content also matches archived threads
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed || connectionState !== "connected" || sessionsProp) {
      setFtsMatches(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void getCoreClient()
        .query<
          { search: string; includeArchived: boolean; limit: number },
          SessionSummary[]
        >({
          name: "session.list",
          params: { search: trimmed, includeArchived: true, limit: 80 },
        })
        .then((res) => {
          if (cancelled || !Array.isArray(res)) return;
          const map = new Map<string, string | undefined>();
          for (const item of res) {
            if (item.archived && !item.parentSessionId) {
              map.set(item.id, item.searchSnippet);
            }
          }
          setFtsMatches(map);
        })
        .catch(() => {
          if (!cancelled) setFtsMatches(null);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, connectionState, sessionsProp]);

  const archivedSessions = useMemo(() => {
    if (!mounted) return [];
    const list: SessionSummary[] = [];
    for (const s of sessions) {
      if (
        s.archived &&
        !s.parentSessionId &&
        isVisibleThreadSession(s, { sessionTitles, hasMessagesBySession })
      ) {
        list.push(s);
      }
    }
    list.sort(
      (a, b) =>
        getArchivedSortTimestamp(b, sortBy) -
        getArchivedSortTimestamp(a, sortBy),
    );
    return list;
  }, [mounted, sessions, sessionTitles, hasMessagesBySession, sortBy]);

  const activeProjectPathKey = useMemo(() => {
    const activeProj = projects.find((p) => p.id === activeProjectId);
    return activeProj ? pathKey(activeProj.path) : null;
  }, [projects, activeProjectId]);

  // Build project filter options from archived sessions
  const projectOptions = useMemo<readonly SelectOption<string>[]>(() => {
    const counts = new Map<
      string,
      { name: string; count: number; isCurrent: boolean }
    >();
    for (const s of archivedSessions) {
      const resolved = resolveArchivedProject(s, projects);
      const prev = counts.get(resolved.key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(resolved.key, {
          name: resolved.name,
          count: 1,
          isCurrent: resolved.key === activeProjectPathKey,
        });
      }
    }

    const entries = [...counts.entries()].sort(([, a], [, b]) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });

    return [
      {
        value: ALL_PROJECTS_VALUE,
        label: `${t("settings.archivedModal.allProjects")} (${archivedSessions.length})`,
      },
      ...entries.map(([key, info]) => ({
        value: key,
        label: `${info.name} (${info.count})`,
        ...(info.isCurrent
          ? { description: t("settings.archivedModal.currentProjectBadge") }
          : {}),
      })),
    ];
  }, [archivedSessions, projects, activeProjectPathKey, t]);

  // Reset project filter if that project no longer has any archived sessions
  useEffect(() => {
    if (
      projectFilter !== ALL_PROJECTS_VALUE &&
      !projectOptions.some((o) => o.value === projectFilter)
    ) {
      setProjectFilter(ALL_PROJECTS_VALUE);
    }
  }, [projectFilter, projectOptions]);

  const sortOptions = useMemo<readonly SelectOption<ArchivedSortMode>[]>(
    () => [
      {
        value: "archivedAt",
        label: t("settings.archivedModal.sortByArchived"),
      },
      {
        value: "createdAt",
        label: t("settings.archivedModal.sortByCreated"),
      },
    ],
    [t],
  );

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return archivedSessions.filter((session) => {
      const project = resolveArchivedProject(session, projects);
      if (
        projectFilter !== ALL_PROJECTS_VALUE &&
        project.key !== projectFilter
      ) {
        return false;
      }
      if (!q) return true;
      if (ftsMatches?.has(session.id)) return true;
      const title = (
        session.title ??
        sessionTitles[session.id] ??
        t("common.newThread")
      ).toLowerCase();
      return (
        title.includes(q) ||
        project.name.toLowerCase().includes(q) ||
        project.fullPath.toLowerCase().includes(q) ||
        session.id.toLowerCase().includes(q) ||
        matchesSessionIdQuery(session.id, query) ||
        Boolean(session.worktree?.branch?.toLowerCase().includes(q))
      );
    });
  }, [
    archivedSessions,
    projectFilter,
    query,
    ftsMatches,
    projects,
    sessionTitles,
    t,
  ]);

  const groupedSessions = useMemo(
    () => groupArchivedSessionsByTime(filteredSessions, sortBy),
    [filteredSessions, sortBy],
  );

  const flatListItems = useMemo(() => {
    const items: Array<
      | {
          readonly kind: "header";
          readonly key: ArchivedTimeGroupKey;
          readonly count: number;
          readonly isFirst: boolean;
        }
      | { readonly kind: "row"; readonly session: SessionSummary }
    > = [];
    groupedSessions.forEach((group, idx) => {
      items.push({
        kind: "header",
        key: group.key,
        count: group.sessions.length,
        isFirst: idx === 0,
      });
      for (const session of group.sessions) {
        items.push({ kind: "row", session });
      }
    });
    return items;
  }, [groupedSessions]);

  const flatIndexBySessionId = useMemo(() => {
    const map = new Map<string, number>();
    flatListItems.forEach((item, idx) => {
      if (item.kind === "row") {
        map.set(item.session.id, idx);
      }
    });
    return map;
  }, [flatListItems]);

  const listVirtualizer = useVirtualizer({
    count: flatListItems.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: (index) =>
      flatListItems[index]?.kind === "header" ? 28 : 56,
    initialRect: { width: 440, height: 640 },
    overscan: 8,
  });

  // Keep selectedId valid whenever filteredSessions changes
  const activeSession = useMemo(() => {
    if (filteredSessions.length === 0) return null;
    if (selectedId) {
      const found = filteredSessions.find((s) => s.id === selectedId);
      if (found) return found;
    }
    return filteredSessions[0] ?? null;
  }, [filteredSessions, selectedId]);

  useEffect(() => {
    if (activeSession && activeSession.id !== selectedId) {
      setSelectedId(activeSession.id);
    } else if (!activeSession && selectedId !== null) {
      setSelectedId(null);
    }
  }, [activeSession, selectedId]);

  // Prune checkedIds that are no longer archived
  useEffect(() => {
    if (checkedIds.size === 0) return;
    const valid = new Set(archivedSessions.map((s) => s.id));
    let changed = false;
    const next = new Set<string>();
    for (const id of checkedIds) {
      if (valid.has(id)) next.add(id);
      else changed = true;
    }
    if (changed) setCheckedIds(next);
  }, [archivedSessions, checkedIds]);

  const getTitle = useCallback(
    (session: SessionSummary) =>
      session.title ?? sessionTitles[session.id] ?? t("common.newThread"),
    [sessionTitles, t],
  );

  const handleOpenViewOnly = useCallback(
    (session: SessionSummary) => {
      const resolved = resolveArchivedProject(session, projects);
      if (resolved.projectId) {
        setActiveProject(resolved.projectId);
      }
      recordSessionJump(useSessionStore.getState().activeSessionId, session.id);
      setCwd(session.cwd);
      void selectSession(session.id);
      closeArchivedModal();
      closeSettings();
    },
    [projects, setActiveProject, setCwd, selectSession, closeArchivedModal, closeSettings],
  );

  const handleRestoreAndOpen = useCallback(
    (session: SessionSummary) => {
      const resolved = resolveArchivedProject(session, projects);
      if (resolved.projectId) {
        setActiveProject(resolved.projectId);
      }
      setCwd(session.cwd);
      void unarchiveSession(session.id, { activate: true });
      closeArchivedModal();
      closeSettings();
    },
    [projects, setActiveProject, setCwd, unarchiveSession, closeArchivedModal, closeSettings],
  );

  const handleRestoreOnly = useCallback(
    async (session: SessionSummary) => {
      if (actionBusy) return;
      setActionBusy(true);
      try {
        // The store already reported a failed restore.
        const restored = await unarchiveSession(session.id, { activate: false });
        if (restored) {
          toast.success(
            t("settings.archivedModal.restoredToast", {
              title: getTitle(session),
            }),
          );
        }
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, unarchiveSession, getTitle, t],
  );

  const handleCopyId = useCallback(
    (sessionId: string) => {
      void copyText(sessionId);
      toast.message(t("settings.archivedModal.copiedIdToast"));
    },
    [t],
  );

  /** Failed items stay selected for another try; a clean run leaves batch mode. */
  const finishBatch = useCallback((failed: readonly string[]) => {
    setCheckedIds(new Set(failed));
    if (failed.length === 0) setBatchMode(false);
  }, []);

  const handleBatchRestore = useCallback(async () => {
    if (actionBusy || checkedIds.size === 0) return;
    setActionBusy(true);
    try {
      const outcome = await settleBatch([...checkedIds], (id) =>
        unarchiveSession(id, { activate: false, silent: true }),
      );
      finishBatch(outcome.failed);
      announceBatch(t, "restore", outcome, () => {
        // Forced: they were archived a moment ago, so the delivery check must not block the undo.
        void settleBatch(outcome.done, (id) =>
          archiveSession(id, { force: true, silent: true }),
        ).then((undone) => announceBatch(t, "rearchive", undone));
      });
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, checkedIds, unarchiveSession, archiveSession, finishBatch, t]);

  const handleConfirmDelete = useCallback(async () => {
    if (!pendingDelete || actionBusy) return;
    setActionBusy(true);
    // The fetched list is a snapshot: deleted threads have to be dropped from it as well.
    const forget = (ids: readonly string[]) =>
      setFetchedArchivedSessions((prev) => prev?.filter((s) => !ids.includes(s.id)) ?? null);
    try {
      if (pendingDelete.kind === "single") {
        await disposeSession(pendingDelete.sessionId);
        forget([pendingDelete.sessionId]);
        toast.message(t("settings.archivedModal.deletedToast"));
      } else {
        const outcome = await settleBatch(pendingDelete.sessionIds, disposeSession);
        forget(outcome.done);
        finishBatch(outcome.failed);
        announceBatch(t, "delete", outcome);
      }
      setPendingDelete(null);
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setActionBusy(false);
    }
  }, [pendingDelete, actionBusy, disposeSession, finishBatch, t]);

  // Focus search on open + keyboard navigation (↑/↓, Enter, ⌘Enter, Esc)
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (pendingDelete) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (batchMode) {
          setBatchMode(false);
          setCheckedIds(new Set());
          return;
        }
        if (query && document.activeElement === searchInputRef.current) {
          setQuery("");
          return;
        }
        closeArchivedModal();
        return;
      }

      if (filteredSessions.length === 0) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const curIdx = activeSession
          ? filteredSessions.findIndex((s) => s.id === activeSession.id)
          : -1;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          curIdx < 0
            ? 0
            : (curIdx + delta + filteredSessions.length) %
              filteredSessions.length;
        const nextSession = filteredSessions[nextIdx];
        if (nextSession) {
          setSelectedId(nextSession.id);
          const flatIdx = flatIndexBySessionId.get(nextSession.id);
          if (flatIdx !== undefined) {
            listVirtualizer.scrollToIndex(flatIdx, { align: "auto" });
          } else {
            rowRefs.current
              .get(nextSession.id)
              ?.scrollIntoView({ block: "nearest" });
          }
        }
        return;
      }

      if (e.key === "Enter" && !batchMode && activeSession) {
        // Allow native activation if user explicitly tabbed to a non-search button
        const tag = (document.activeElement as HTMLElement | null)?.tagName;
        const isSearchFocused = document.activeElement === searchInputRef.current;
        if (!isSearchFocused && tag === "BUTTON") {
          return;
        }
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) {
          void handleRestoreOnly(activeSession);
        } else {
          handleRestoreAndOpen(activeSession);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [
    open,
    pendingDelete,
    batchMode,
    query,
    filteredSessions,
    activeSession,
    closeArchivedModal,
    handleRestoreAndOpen,
    handleRestoreOnly,
  ]);

  if (!mounted) {
    return null;
  }

  const hasActiveFilters =
    query.trim().length > 0 || projectFilter !== ALL_PROJECTS_VALUE;
  const allVisibleChecked =
    filteredSessions.length > 0 &&
    filteredSessions.every((s) => checkedIds.has(s.id));

  const activeProjectResolved = activeSession
    ? resolveArchivedProject(activeSession, projects)
    : null;
  const activeIsTeamMode = activeSession
    ? Boolean(
        teamModeBySession[activeSession.id]
          ? teamModeBySession[activeSession.id]?.mode === "on"
          : activeSession.teamMode,
      )
    : false;

  const toggleCheck = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      data-closing={closing ? "true" : undefined}
      className="ui-backdrop fixed inset-0 z-[60] flex items-center justify-center p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(e) => {
        if (!closing && e.target === e.currentTarget) {
          closeArchivedModal();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.archivedModal.title")}
        data-closing={closing ? "true" : undefined}
        className="ui-pop flex h-[min(86vh,820px)] w-[min(1180px,calc(100vw-48px))] flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface-raised)] shadow-[var(--shadow-pop)]"
      >
        {/* Top bar */}
        <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-4">
          <div className="flex items-center gap-2">
            <FolderDown
              className="size-4 shrink-0 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <h2 className="text-[14px] font-medium leading-5 tracking-[-0.01em] text-[var(--fg)]">
              {t("settings.archivedModal.title")}
            </h2>
            {archivedSessions.length > 0 && (
              <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-[var(--fg-muted)]">
                {hasActiveFilters
                  ? `${filteredSessions.length} / ${archivedSessions.length}`
                  : archivedSessions.length}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {archivedSessions.length > 0 && (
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
                      ? t("settings.archivedModal.batchDone")
                      : t("settings.archivedModal.batchManage")}
                  </span>
                </Button>
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-3.5 w-px bg-[var(--border)]"
                />
              </>
            )}
            <IconButton
              small
              label={t("settings.archivedModal.close")}
              shortcut="Esc"
              onClick={closeArchivedModal}
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
        </header>

        {/* Main split body */}
        <div className="flex min-h-0 flex-1">
          {/* Left column: Search, filters & grouped archived list */}
          <div className="flex min-h-0 w-full flex-col md:w-[400px] md:shrink-0 md:border-r md:border-[var(--border)] lg:w-[440px] xl:w-[460px]">
            {/* Search & filters */}
            <div className="shrink-0 space-y-2 border-b border-[var(--border)] px-3 py-2.5">
              <div
                className={cn(
                  "ui-search-box flex h-[30px] items-center gap-2 rounded-[7.5px] pr-1 pl-2.5",
                  archivedSessions.length === 0 &&
                    "pointer-events-none opacity-45",
                )}
              >
                <Search
                  className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  disabled={archivedSessions.length === 0}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("settings.archivedModal.searchPlaceholder")}
                  aria-label={t("settings.archivedModal.searchPlaceholder")}
                  className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none disabled:cursor-not-allowed"
                />
                {query && archivedSessions.length > 0 && (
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

              {archivedSessions.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <Select
                    size="sm"
                    align="start"
                    value={projectFilter}
                    onValueChange={setProjectFilter}
                    options={projectOptions}
                    aria-label={t("settings.archivedModal.projectFilterAria")}
                    className="min-w-0 flex-1"
                    contentClassName="w-[240px]"
                  />
                  <Select
                    size="sm"
                    align="end"
                    value={sortBy}
                    onValueChange={setSortBy}
                    options={sortOptions}
                    aria-label={t("settings.archivedModal.sortAria")}
                    className="w-[124px]"
                  />
                </div>
              )}
            </div>

            {/* Session list */}
            <div
              ref={listScrollRef}
              className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
            >
              {archivedSessions.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                  <div className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-subtle)]">
                    <FolderDown className="size-4" strokeWidth={1.5} />
                  </div>
                  <p className="text-[13px] font-medium text-[var(--fg-muted)]">
                    {t("settings.archivedModal.empty")}
                  </p>
                  <p className="max-w-[260px] text-[12px] leading-[18px] text-[var(--fg-subtle)]">
                    {t("settings.archivedModal.emptyHint")}
                  </p>
                </div>
              ) : filteredSessions.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center">
                  <p className="text-[13px] text-[var(--fg-subtle)]">
                    {t("settings.archivedModal.noMatch")}
                  </p>
                  {hasActiveFilters && (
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
                <div
                  className="relative w-full"
                  style={{ height: `${listVirtualizer.getTotalSize()}px` }}
                >
                  {listVirtualizer.getVirtualItems().map((vRow) => {
                    const item = flatListItems[vRow.index];
                    if (!item) return null;
                    if (item.kind === "header") {
                      return (
                        <div
                          key={`header:${item.key}`}
                          data-index={vRow.index}
                          ref={listVirtualizer.measureElement}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            transform: `translateY(${vRow.start}px)`,
                          }}
                          className={cn(
                            "flex items-center justify-between px-2.5 pb-1",
                            item.isFirst ? "pt-1" : "pt-3",
                          )}
                        >
                          <span className="text-[11px] font-medium text-[var(--fg-subtle)]">
                            {t(GROUP_LABEL_KEY[item.key])}
                          </span>
                          <span className="text-[10.5px] tabular-nums text-[var(--fg-subtle)] opacity-75">
                            {item.count}
                          </span>
                        </div>
                      );
                    }

                    const session = item.session;
                    const title = getTitle(session);
                    const project = resolveArchivedProject(session, projects);
                    const liveTeam = teamModeBySession[session.id];
                    const isTeamMode = Boolean(
                      liveTeam ? liveTeam.mode === "on" : session.teamMode,
                    );
                    const snippet = ftsMatches?.get(session.id);

                    return (
                      <ul
                        key={session.id}
                        data-index={vRow.index}
                        ref={listVirtualizer.measureElement}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${vRow.start}px)`,
                        }}
                        className="pb-0.5"
                      >
                        <ArchivedThreadRow
                          session={session}
                          title={title}
                          project={project}
                          timestamp={getArchivedSortTimestamp(session, sortBy)}
                          snippet={snippet}
                          isTeamMode={isTeamMode}
                          active={activeSession?.id === session.id}
                          batchMode={batchMode}
                          checked={checkedIds.has(session.id)}
                          onSelect={() => setSelectedId(session.id)}
                          onToggleCheck={() => toggleCheck(session.id)}
                          onRestoreAndOpen={() => handleRestoreAndOpen(session)}
                          onRestoreOnly={() => {
                            void handleRestoreOnly(session);
                          }}
                          onCopyId={() => handleCopyId(session.id)}
                          onRequestDelete={() =>
                            setPendingDelete({
                              kind: "single",
                              sessionId: session.id,
                              title,
                            })
                          }
                          rowRef={(el) => {
                            if (el) rowRefs.current.set(session.id, el);
                            else rowRefs.current.delete(session.id);
                          }}
                        />
                      </ul>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Left pane footer: keyboard hints (hidden in batch mode, which uses full-width footer) */}
            {archivedSessions.length > 0 && !batchMode && (
              <div className="flex h-12 shrink-0 items-center border-t border-[var(--border)] px-3.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--fg-subtle)]">
                  <span>↑↓ {t("settings.archivedModal.keyboardSelect")}</span>
                  <span>{formatKeybindingDisplay("Enter")} {t("settings.archivedModal.keyboardOpen")}</span>
                  <span>
                    {formatKeybindingDisplay("Mod+Enter")} {t("settings.archivedModal.keyboardRestore")}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Right column: Live read-only session preview */}
          <div className="hidden min-h-0 min-w-0 flex-1 flex-col md:flex">
            <ArchivedThreadPreview
              session={activeSession}
              title={activeSession ? getTitle(activeSession) : ""}
              project={activeProjectResolved}
              isTeamMode={activeIsTeamMode}
              busy={actionBusy}
              hideFooter={batchMode}
              onOpenViewOnly={() => {
                if (activeSession) handleOpenViewOnly(activeSession);
              }}
              onRestoreAndOpen={() => {
                if (activeSession) handleRestoreAndOpen(activeSession);
              }}
              onRestoreOnly={() => {
                if (activeSession) void handleRestoreOnly(activeSession);
              }}
              onCopyId={() => {
                if (activeSession) handleCopyId(activeSession.id);
              }}
              onRequestDelete={() => {
                if (activeSession) {
                  setPendingDelete({
                    kind: "single",
                    sessionId: activeSession.id,
                    title: getTitle(activeSession),
                  });
                }
              }}
            />
          </div>
        </div>

        {/* Full-width batch action footer when batch selection mode is active */}
        {batchMode && archivedSessions.length > 0 && (
          <footer className="flex h-12 shrink-0 items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--surface-raised)] px-4">
            <div className="flex items-center gap-2.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (allVisibleChecked) {
                    setCheckedIds(new Set());
                  } else {
                    setCheckedIds(new Set(filteredSessions.map((s) => s.id)));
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
                variant="secondary"
                size="sm"
                disabled={checkedIds.size === 0 || actionBusy}
                onClick={() => void handleBatchRestore()}
              >
                <ArchiveRestore className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.archivedModal.restoreSelected")}</span>
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={checkedIds.size === 0 || actionBusy}
                onClick={() =>
                  setPendingDelete({
                    kind: "batch",
                    sessionIds: [...checkedIds],
                  })
                }
              >
                <Trash2 className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.archivedModal.deleteSelected")}</span>
              </Button>
            </div>
          </footer>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={
          pendingDelete?.kind === "batch"
            ? t("settings.archivedModal.confirmBatchDeleteTitle", {
                count: pendingDelete.sessionIds.length,
              })
            : t("sidebar.confirmDeleteThreadTitle")
        }
        description={
          pendingDelete?.kind === "batch"
            ? t("settings.archivedModal.confirmBatchDeleteDesc", {
                count: pendingDelete.sessionIds.length,
              })
            : t("sidebar.confirmDeleteThreadDesc", {
                title: pendingDelete?.title ?? "",
              })
        }
        confirmLabel={t("sidebar.deleteThread")}
        cancelLabel={t("common.cancel")}
        busy={actionBusy}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
        onCancel={() => {
          if (!actionBusy) setPendingDelete(null);
        }}
      />
    </div>
  );
}
