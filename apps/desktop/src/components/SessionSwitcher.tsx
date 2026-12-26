import { Folder, MessageSquare, Search, Users, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { recordSessionJump } from "../lib/app-navigator.ts";
import { cn } from "../lib/cn.ts";
import {
  formatShortSessionId,
  matchesSessionIdQuery,
} from "../lib/session-id-search.ts";
import {
  buildSessionSwitcherItems,
  getSessionAgentName,
  resolveParentSessionTitle,
} from "../lib/session-switcher-search.ts";
import { useDelayedLoading, usePresence } from "../lib/use-ui-motion.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import { useAgentHubStore } from "../store/agent-hub-store.ts";
import {
  getCoreClient,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import { IconButton } from "./ui/icon-button.tsx";
import { ListSkeleton } from "./ui/skeleton.tsx";
import { StatusDot } from "./ui/status-dot.tsx";

export interface SessionSwitcherProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function folderLabel(cwd: string): string {
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function SessionSwitcher({ open, onOpenChange }: SessionSwitcherProps) {
  const { mounted, closing } = usePresence(open, 130);
  if (!mounted) return null;
  return (
    <SessionSwitcherContent
      open={open}
      closing={closing}
      onOpenChange={onOpenChange}
    />
  );
}

function SessionSwitcherContent({
  open,
  closing,
  onOpenChange,
}: SessionSwitcherProps & { readonly closing: boolean }) {
  const mounted = true;
  const { t } = useTranslation();
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [searchResults, setSearchResults] = useState<
    readonly SessionSummary[] | null
  >(null);

  const connectionState = useSessionStore((s) => s.connectionState);
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const hasMessagesBySession = useSessionStore((s) => s.hasMessagesBySession);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const setCwd = useSessionStore((s) => s.setCwd);

  const projects = useProjectsStore((s) => s.projects);
  const setActiveProject = useProjectsStore((s) => s.setActiveProject);
  const teamModeBySession = useAgentHubStore((s) => s.teamModeBySession);

  useEffect(() => {
    if (!mounted) {
      setQuery("");
      setSearchResults(null);
      setSelectedIndex(0);
      setLoading(false);
    }
  }, [mounted]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  // Query Core SQLite FTS when searching
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResults(null);
      setLoading(false);
      return;
    }
    if (connectionState !== "connected") {
      setSearchResults(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setSearchResults(null);
    setLoading(true);
    const timer = setTimeout(() => {
      void getCoreClient()
        .query<
          { search: string; includeArchived: boolean; limit: number },
          SessionSummary[]
        >({
          name: "session.list",
          params: { search: trimmed, includeArchived: true, limit: 50 },
        })
        .then((res) => {
          if (cancelled) return;
          setSearchResults(Array.isArray(res) ? res : []);
          setSelectedIndex(0);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, connectionState]);

  const trimmedQuery = query.trim();

  const items = useMemo(() => {
    if (!mounted) return [];
    return buildSessionSwitcherItems({
      query: trimmedQuery,
      sessions,
      searchResults,
      sessionTitles,
      hasMessagesBySession,
    });
  }, [
    mounted,
    trimmedQuery,
    searchResults,
    sessions,
    sessionTitles,
    hasMessagesBySession,
  ]);

  const showLoading = useDelayedLoading(
    loading && items.length === 0,
    300,
    300,
  );

  useEffect(() => {
    setSelectedIndex((prev) =>
      items.length === 0 ? 0 : Math.min(prev, items.length - 1),
    );
  }, [items.length]);

  const handleSelect = useCallback(
    (session: SessionSummary) => {
      onOpenChange(false);
      const targetCwd = session.projectCwd ?? session.cwd;
      const norm = pathKey(targetCwd);
      const matchedProject = projects.find((p) => pathKey(p.path) === norm);
      if (matchedProject) {
        setActiveProject(matchedProject.id);
      }
      if (session.archived) {
        recordSessionJump(activeSessionId, session.id);
      }
      setCwd(session.cwd);
      void selectSession(session.id);
    },
    [
      activeSessionId,
      onOpenChange,
      projects,
      setActiveProject,
      setCwd,
      selectSession,
    ],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
      } else if (e.key === "Tab") {
        const root = dialogRef.current;
        if (!root) return;
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'input:not([disabled]), button:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const activeEl = document.activeElement as HTMLElement | null;
        if (focusables.length === 1 || !activeEl || !root.contains(activeEl)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && activeEl === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && activeEl === last) {
          e.preventDefault();
          first.focus();
        }
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) =>
          items.length === 0 ? 0 : (prev + 1) % items.length,
        );
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) =>
          items.length === 0 ? 0 : (prev - 1 + items.length) % items.length,
        );
      } else if (e.key === "Enter" && items[selectedIndex]) {
        e.preventDefault();
        handleSelect(items[selectedIndex]!);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onOpenChange, items, selectedIndex, handleSelect]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(
      `[data-index="${selectedIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  if (!mounted) return null;

  const activeOptionId = items[selectedIndex]
    ? `${baseId}-opt-${selectedIndex}`
    : undefined;

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("sessionSwitcher.title")}
      data-closing={closing ? "true" : undefined}
      onMouseDown={(e) => {
        if (!closing && e.target === e.currentTarget) {
          onOpenChange(false);
        }
      }}
      className="ui-backdrop fixed inset-0 z-50 flex items-start justify-center pt-[14vh]"
    >
      <div
        ref={dialogRef}
        data-closing={closing ? "true" : undefined}
        className="ui-pop ui-menu-surface w-[min(560px,calc(100vw-24px))] overflow-hidden rounded-[13px] border border-[var(--border-strong)]"
      >
        <div className="flex h-11 items-center gap-2.5 border-b border-[var(--border)] pr-2.5 pl-3.5 transition-colors duration-[120ms] focus-within:border-[var(--border-strong)] [&:focus-within>svg:first-child]:text-[var(--fg-muted)]">
          <Search
            className="size-4 shrink-0 text-[var(--fg-subtle)] transition-colors duration-[120ms]"
            strokeWidth={1.5}
          />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            aria-label={t("sessionSwitcher.placeholder")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            placeholder={t("sessionSwitcher.placeholder")}
            className="h-full min-w-0 flex-1 bg-transparent text-[13.5px] tracking-[-0.005em] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
          />
          {query && (
            <IconButton
              small
              label={t("models.clearSearch")}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>

        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={t("sessionSwitcher.title")}
          className="h-[360px] overflow-y-auto p-1.5"
        >
          {(loading && items.length === 0) || showLoading ? (
            showLoading ? (
              <ListSkeleton rows={4} />
            ) : null
          ) : items.length === 0 ? (
            <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--fg-subtle)]">
              {t("sessionSwitcher.empty")}
            </div>
          ) : (
            items.map((session, idx) => {
              const agentName = getSessionAgentName(session);
              const title =
                session.title ||
                sessionTitles[session.id] ||
                agentName ||
                t("sessionSwitcher.untitled");
              const parentTitle = session.parentSessionId
                ? resolveParentSessionTitle(session, sessions, sessionTitles)
                : "";
              const projectName = folderLabel(session.projectCwd ?? session.cwd);
              const matchedById =
                trimmedQuery.length > 0 &&
                matchesSessionIdQuery(session.id, trimmedQuery);
              const rawSnippet =
                session.searchSnippet ?? session.recap?.text ?? undefined;
              const formattedSnippet = rawSnippet
                ? session.recap && !session.searchSnippet
                  ? `${t("sessionSwitcher.recapPrefix")}${rawSnippet.replace(/\n+/g, " · ")}`
                  : rawSnippet.replace(/\n+/g, " ")
                : undefined;
              const subtitle =
                parentTitle && formattedSnippet
                  ? `${parentTitle} · ${formattedSnippet}`
                  : formattedSnippet || parentTitle || undefined;
              const isSelected = idx === selectedIndex;
              const isActive = session.id === activeSessionId;
              const liveTeam = teamModeBySession[session.id];
              const isTeamMode = Boolean(
                session.parentSessionId ||
                  (liveTeam ? liveTeam.mode === "on" : session.teamMode),
              );
              return (
                <button
                  key={session.id}
                  id={`${baseId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  tabIndex={-1}
                  data-index={idx}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => handleSelect(session)}
                  className={cn(
                    "flex w-full cursor-pointer flex-col gap-0.5 rounded-[8px] px-2.5 py-2 text-left transition-colors duration-[100ms]",
                    isSelected ? "bg-[var(--selected)]" : "hover:bg-[var(--hover)]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <MessageSquare
                        className="size-[13.5px] shrink-0 text-[var(--fg-subtle)]"
                        strokeWidth={1.5}
                      />
                      {isTeamMode && (
                        <span className="inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_10%,transparent)] px-1 text-[var(--tone-agent)]">
                          <Users className="size-3 shrink-0" strokeWidth={1.5} />
                        </span>
                      )}
                      <span className="truncate text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                        {title}
                      </span>
                      {session.status === "running" && (
                        <StatusDot tone="running" />
                      )}
                      {session.archived && (
                        <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-subtle)]">
                          {t("sessionSwitcher.archived")}
                        </span>
                      )}
                    </div>
                    <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--fg-subtle)]">
                      {matchedById && (
                        <span className="font-mono text-[11px] tabular-nums">
                          {formatShortSessionId(session.id)}
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1">
                        <Folder className="size-3" strokeWidth={1.5} />
                        <span className="max-w-[140px] truncate">{projectName}</span>
                      </span>
                      {isActive && (
                        <span className="ml-0.5 size-1.5 rounded-full bg-[var(--brand)]" />
                      )}
                    </span>
                  </div>
                  {subtitle ? (
                    <p className="truncate pl-[22px] text-[12px] text-[var(--fg-muted)]">
                      {subtitle}
                    </p>
                  ) : matchedById ? (
                    <p className="truncate pl-[22px] font-mono text-[11.5px] text-[var(--fg-muted)]">
                      {session.id}
                    </p>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modal, document.body)
    : modal;
}
