import { copyText } from "../lib/clipboard.ts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  Folder,
  FolderCog,
  GitBranch,
  GitFork,
  History,
  Search,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { requestComposerFocus } from "../lib/composer-focus.ts";
import { checkoutGitBranch, requestOpenHistory } from "../lib/diff-parser.ts";
import {
  bindSessionWorktree,
  fetchProjectWorktreeConfig,
  fetchProjectWorktrees,
  WORKTREE_CONFIG_CHANGED_EVENT,
  type GitWorktreeConfigView,
  type GitWorktreeEntryView,
} from "../lib/worktree-client.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import { useProjectSettingsStore } from "../store/project-settings-store.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { OpenInControl } from "./OpenInControl.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "./ui/popover.tsx";
import { Switch } from "./ui/switch.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { formatUserError } from "../lib/humanize-error.ts";
import { toast } from "../store/toast-store.ts";
import { useWorktreeMode } from "./use-worktree-mode.ts";

export interface GitStatusResult {
  readonly isRepo: boolean;
  readonly branch?: string;
  readonly detached?: boolean;
  readonly head?: string;
  readonly dirty?: boolean;
}

export interface GitBranchesResult {
  readonly current?: string;
  readonly local: readonly string[];
}

export interface BranchChipProps {
  readonly cwdPath: string;
}

export interface BranchPickerPopoverContentProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly cwdPath: string;
  readonly fallbackBranch?: string;
  readonly sideOffset?: number;
  readonly onBranchesChanged?: (branches: GitBranchesResult) => void;
}

export interface WorktreePopoverContentProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly cwdPath: string;
  readonly sideOffset?: number;
}

function isFixtureMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("fixture") === "demo"
  );
}

const FIXTURE_STATUS: GitStatusResult = {
  isRepo: true,
  branch: "main",
  dirty: true,
};

const FIXTURE_BRANCHES: GitBranchesResult = {
  current: "main",
  local: ["main"],
};

export async function fetchGitStatus(cwd: string): Promise<GitStatusResult> {
  if (isFixtureMode()) return FIXTURE_STATUS;
  try {
    return await getCoreClient().query<{ cwd: string }, GitStatusResult>({
      name: "git.status",
      params: { cwd },
    });
  } catch {
    return { isRepo: false };
  }
}

export async function fetchGitBranches(cwd: string): Promise<GitBranchesResult> {
  if (isFixtureMode()) return FIXTURE_BRANCHES;
  try {
    return await getCoreClient().query<{ cwd: string }, GitBranchesResult>({
      name: "git.branches",
      params: { cwd },
    });
  } catch {
    return { local: [] };
  }
}

/**
 * Shared local Git branch picker popover (branches only — separate from Worktree).
 */
export function BranchPickerPopoverContent({
  open,
  onClose,
  cwdPath,
  fallbackBranch,
  sideOffset = 6,
  onBranchesChanged,
}: BranchPickerPopoverContentProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const activeProject = useProjectsStore((s) =>
    s.projects.find((p) => p.id === s.activeProjectId),
  );

  const [branches, setBranches] = useState<GitBranchesResult | null>(null);
  const [query, setQuery] = useState("");
  const [switching, setSwitching] = useState(false);
  const branchListRef = useRef<HTMLDivElement>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const effectiveCwd = activeSession?.cwd ?? cwdPath;
  const projectPath =
    activeProject?.path ?? activeSession?.projectCwd ?? cwdPath;
  const projectName =
    activeProject?.name ??
    (projectPath.split("/").filter(Boolean).pop() || projectPath);

  const { locked: branchLocked, lockedHint: branchLockedHint } = useWorktreeMode(cwdPath);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setInlineError(null);
      return;
    }
    if (!effectiveCwd) return;
    if (!isFixtureMode() && connectionState !== "connected") return;

    let cancelled = false;
    const loadBranches = () => {
      void fetchGitBranches(effectiveCwd).then((res) => {
        if (!cancelled) {
          setBranches(res);
          onBranchesChanged?.(res);
        }
      });
    };
    loadBranches();

    const unsub = !isFixtureMode()
      ? getCoreClient().subscribe<{ cwd?: string }>("git.updated", () => {
          loadBranches();
        })
      : () => {};

    return () => {
      cancelled = true;
      unsub();
    };
  }, [open, effectiveCwd, connectionState, onBranchesChanged]);

  const currentBranch = branches?.current ?? fallbackBranch;

  const sortedBranches = useMemo(() => {
    const local = branches?.local ?? [];
    if (!currentBranch || !local.includes(currentBranch)) return local;
    return [currentBranch, ...local.filter((b) => b !== currentBranch)];
  }, [branches?.local, currentBranch]);

  const showSearch = sortedBranches.length > 6;

  const filteredBranches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sortedBranches;
    return sortedBranches.filter((b) => b.toLowerCase().includes(q));
  }, [sortedBranches, query]);

  const branchVirtualizer = useVirtualizer({
    count: filteredBranches.length,
    getScrollElement: () => branchListRef.current,
    estimateSize: () => 28,
    overscan: 8,
  });

  const handleSwitchBranch = async (targetBranch: string) => {
    if (switching || branchLocked || targetBranch === currentBranch) return;
    setSwitching(true);
    setInlineError(null);
    try {
      await checkoutGitBranch(effectiveCwd, targetBranch);
      const nextBranches = await fetchGitBranches(effectiveCwd);
      setBranches(nextBranches);
      onBranchesChanged?.(nextBranches);
      onClose();
      requestComposerFocus();
    } catch (err: unknown) {
      const msg = formatUserError(err, t);
      setInlineError(msg || t("branchChip.checkoutError"));
    } finally {
      setSwitching(false);
    }
  };

  return (
    <PopoverContent
      side="top"
      align="start"
      sideOffset={sideOffset}
      className="w-[296px] max-w-[calc(100vw-16px)] overflow-hidden p-0"
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        requestComposerFocus();
      }}
    >
      {/* Header */}
      <div className="flex h-8 items-center justify-between gap-2 px-2.5 text-[11.5px] font-medium text-[var(--fg-subtle)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <Folder className="size-3.5 shrink-0" strokeWidth={1.5} />
          <Tooltip content={projectPath} side="top">
            <span className="truncate">{projectName}</span>
          </Tooltip>
        </div>
        {branches && branches.local.length > 0 && (
          <span className="shrink-0 tabular-nums text-[10.5px] font-normal text-[var(--fg-subtle)]/80">
            {branches.local.length}
          </span>
        )}
      </div>

      {/* Branch list */}
      <div className="border-t border-[var(--border)] p-1">
        {inlineError && (
          <div
            role="alert"
            className="ui-fade-in mx-0.5 mb-1 flex shrink-0 items-center gap-1.5 rounded-[7px] border border-[var(--danger)]/35 bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2 py-1 text-[11.5px] leading-4 text-[var(--danger)]"
          >
            <AlertCircle className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span className="min-w-0 flex-1 truncate">{inlineError}</span>
            <IconButton
              small
              label={t("common.close")}
              onClick={() => setInlineError(null)}
              className="!size-5 text-[var(--danger)] hover:text-[var(--danger)]"
            >
              <X className="size-3" strokeWidth={1.5} />
            </IconButton>
          </div>
        )}

        {showSearch && (
          <div className="relative mb-1 px-0.5">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3 -translate-y-1/2 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("branchChip.searchPlaceholder")}
              className="ui-input h-7 w-full rounded-[6.5px] pr-6 pl-7 text-[12px]"
            />
            {query && (
              <button
                type="button"
                aria-label={t("common.close")}
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-[var(--fg-subtle)] hover:text-[var(--fg)]"
              >
                <X className="size-3" strokeWidth={1.5} />
              </button>
            )}
          </div>
        )}

        <div
          ref={branchListRef}
          className={cn(
            "overflow-y-auto",
            showSearch ? "h-[196px]" : "max-h-[196px]",
          )}
        >
          {branches === null ? (
            <div className="flex items-center justify-center px-3 py-5 text-center text-[12px] text-[var(--fg-subtle)]">
              {t("branchChip.loading")}
            </div>
          ) : filteredBranches.length === 0 ? (
            <div className="flex items-center justify-center px-3 py-5 text-center text-[12px] text-[var(--fg-subtle)]">
              {query.trim()
                ? t("branchChip.noMatches")
                : t("branchChip.empty")}
            </div>
          ) : (
            <div
              style={{
                height: `${branchVirtualizer.getTotalSize()}px`,
                position: "relative",
                width: "100%",
              }}
            >
              {branchVirtualizer.getVirtualItems().map((vRow) => {
                const branch = filteredBranches[vRow.index]!;
                const isCurrent = branch === currentBranch;
                const canSelectCheckout =
                  !switching && !branchLocked && !isCurrent;
                const row = (
                  <button
                    type="button"
                    disabled={!canSelectCheckout}
                    onClick={() => {
                      if (canSelectCheckout) {
                        void handleSwitchBranch(branch);
                      }
                    }}
                    className={cn(
                      "flex h-7 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[12.5px] transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                      isCurrent
                        ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-muted)]",
                      canSelectCheckout
                        ? "cursor-pointer hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                        : "cursor-default",
                    )}
                  >
                    <GitBranch
                      className={cn(
                        "size-3.5 shrink-0",
                        isCurrent
                          ? "text-[var(--fg-muted)]"
                          : "text-[var(--fg-subtle)]",
                      )}
                      strokeWidth={1.5}
                    />
                    <span className="min-w-0 flex-1 truncate">{branch}</span>
                    {isCurrent && (
                      <Check
                        className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                        strokeWidth={1.85}
                      />
                    )}
                  </button>
                );
                return (
                  <div
                    key={branch}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    {branch.length > 26 ? (
                      <Tooltip content={branch} side="right">
                        {row}
                      </Tooltip>
                    ) : (
                      row
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="border-t border-[var(--border)] p-1">
        <button
          type="button"
          data-testid="branch-menu-history"
          onClick={() => {
            onClose();
            requestOpenHistory();
          }}
          className="ui-row touch-target flex h-7 w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left text-[12.5px] text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
        >
          <History className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
          <span>{t("gitHistory.title")}</span>
        </button>
      </div>

      {branchLockedHint && (
        <div className="border-t border-[var(--border)] px-2.5 py-2 text-[11px] leading-4 text-[var(--fg-subtle)]">
          {t(branchLockedHint)}
        </div>
      )}
    </PopoverContent>
  );
}

/**
 * Shared standalone Worktree popover (Worktree status, path, toggle, and path settings — separate from Branch).
 */
export function WorktreePopoverContent({
  open,
  onClose,
  cwdPath,
  sideOffset = 6,
}: WorktreePopoverContentProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const {
    projectPath,
    isNewChat,
    createdPath: createdWorktreePath,
    createdBranch: createdWorktreeBranch,
    enabled: worktreeEnabled,
    locked: worktreeLocked,
    lockedHint,
    toggling,
    setEnabled,
  } = useWorktreeMode(cwdPath);
  const activeProject = useProjectsStore((s) =>
    s.projects.find((p) => p.id === s.activeProjectId),
  );
  const openProjectSettings = useProjectSettingsStore(
    (s) => s.openProjectSettings,
  );

  const [wtConfig, setWtConfig] = useState<GitWorktreeConfigView | null>(null);
  const [repoWorktrees, setRepoWorktrees] = useState<
    readonly GitWorktreeEntryView[]
  >([]);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const projectName =
    activeProject?.name ??
    (projectPath.split("/").filter(Boolean).pop() || projectPath);

  const displayWorktreePath =
    createdWorktreePath ??
    activeSession?.worktree?.projectWorktreeDir ??
    wtConfig?.projectWorktreeDir;

  useEffect(() => {
    if (!open) {
      setInlineError(null);
      setCopiedPath(false);
      return;
    }
    if (!projectPath) return;
    if (!isFixtureMode() && connectionState !== "connected") return;

    let cancelled = false;
    const reload = () => {
      void fetchProjectWorktreeConfig(projectPath)
        .then((cfg) => {
          if (!cancelled) setWtConfig(cfg);
        })
        .catch(() => {});
      void fetchProjectWorktrees(projectPath)
        .then((items) => {
          if (!cancelled) setRepoWorktrees(items);
        })
        .catch(() => {});
    };
    reload();
    window.addEventListener(WORKTREE_CONFIG_CHANGED_EVENT, reload);
    return () => {
      cancelled = true;
      window.removeEventListener(WORKTREE_CONFIG_CHANGED_EVENT, reload);
    };
  }, [open, projectPath, connectionState]);

  const handleSetWorktreeEnabled = async (nextEnabled: boolean) => {
    setInlineError(null);
    try {
      await setEnabled(nextEnabled);
    } catch (err: unknown) {
      const msg = formatUserError(err, t);
      setInlineError(msg || t("branchChip.worktreeError"));
    }
  };

  const handleUseWorktree = async (path: string) => {
    if (!activeSession) return;
    setInlineError(null);
    try {
      await bindSessionWorktree(activeSession.id, path);
    } catch (err: unknown) {
      setInlineError(formatUserError(err, t) || t("branchChip.worktreeBindError"));
    }
  };

  const handleCopyPath = () => {
    if (!displayWorktreePath) return;
    void copyText(displayWorktreePath).then(() => {
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1600);
    });
  };

  const otherWorktrees = useMemo(() => {
    const activeNorm = createdWorktreePath
      ? pathKey(createdWorktreePath)
      : null;
    return repoWorktrees.filter((entry) => {
      if (entry.isMain) return false;
      if (activeNorm && pathKey(entry.path) === activeNorm) return false;
      return true;
    });
  }, [repoWorktrees, createdWorktreePath]);

  return (
    <PopoverContent
      side="top"
      align="start"
      sideOffset={sideOffset}
      className="w-[332px] max-w-[calc(100vw-16px)] overflow-hidden p-0"
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        requestComposerFocus();
      }}
    >
      {/* Header */}
      <div className="flex h-9 items-center justify-between gap-2 px-3 text-[12px] font-medium text-[var(--fg-muted)]">
        <div className="flex items-center gap-1.5">
          <GitFork
            className={cn(
              "size-3.5 shrink-0",
              worktreeEnabled
                ? createdWorktreePath
                  ? "text-[var(--success)]"
                  : "text-[var(--brand)]"
                : "text-[var(--fg-subtle)]",
            )}
            strokeWidth={1.5}
          />
          <span className="text-[var(--fg)]">Worktree</span>
          {worktreeEnabled && (
            <span
              className={cn(
                "rounded-[4px] px-1.5 py-0.5 text-[10.5px] font-medium leading-3",
                createdWorktreePath
                  ? "bg-[color-mix(in_srgb,var(--success)_14%,transparent)] text-[var(--success)]"
                  : "bg-[var(--brand-soft)] text-[var(--brand)]",
              )}
            >
              {createdWorktreePath
                ? t("branchChip.worktreeStatusIsolated")
                : t("branchChip.worktreeStatusPending")}
            </span>
          )}
        </div>
        {projectPath && (
          <button
            type="button"
            onClick={() => {
              onClose();
              openProjectSettings({ projectName, projectPath }, "worktree");
            }}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] font-normal text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
          >
            <FolderCog className="size-3 shrink-0" strokeWidth={1.5} />
            <span>{t("branchChip.configurePathShort")}</span>
          </button>
        )}
      </div>

      {/* Body */}
      <div className="border-t border-[var(--border)] px-3 py-3">
        {inlineError && (
          <div
            role="alert"
            className="ui-fade-in mb-2.5 flex items-center gap-1.5 rounded-[7px] border border-[var(--danger)]/35 bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2 py-1 text-[11.5px] leading-4 text-[var(--danger)]"
          >
            <AlertCircle className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span className="min-w-0 flex-1 truncate">{inlineError}</span>
            <IconButton
              small
              label={t("common.close")}
              onClick={() => setInlineError(null)}
              className="!size-5 text-[var(--danger)] hover:text-[var(--danger)]"
            >
              <X className="size-3" strokeWidth={1.5} />
            </IconButton>
          </div>
        )}

        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium text-[var(--fg)]">
              {createdWorktreePath
                ? t("branchChip.worktreeActiveTitle")
                : t("branchChip.newWorktree")}
            </div>
            <div className="mt-0.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
              {t(lockedHint ?? "branchChip.agentWorktreeDesc")}
            </div>
            {isNewChat && (
              <div className="text-[11px] leading-4 text-[var(--fg-subtle)]">
                {t("branchChip.worktreeRememberHint")}
              </div>
            )}
          </div>
          {!worktreeLocked && (
            <Switch
              size="sm"
              checked={worktreeEnabled}
              disabled={toggling}
              aria-label={t("branchChip.newWorktree")}
              onCheckedChange={(checked) =>
                void handleSetWorktreeEnabled(checked)
              }
            />
          )}
        </div>

        {createdWorktreePath ? (
          <div className="mt-2.5 space-y-2 border-t border-[var(--border)] pt-2.5">
            <div className="flex items-center justify-between gap-2 rounded-[7px] bg-[color-mix(in_srgb,var(--surface)_65%,transparent)] px-2 py-1.5">
              <Tooltip content={createdWorktreePath} side="top">
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <GitBranch
                    className="size-3.5 shrink-0 text-[var(--brand)]"
                    strokeWidth={1.5}
                  />
                  <span className="min-w-0 truncate font-mono text-[11.5px] font-medium text-[var(--fg)]">
                    {createdWorktreeBranch ||
                      createdWorktreePath.split("/").filter(Boolean).pop() ||
                      createdWorktreePath}
                  </span>
                </div>
              </Tooltip>
              <Tooltip content={t("branchChip.copyPath")} side="top">
                <button
                  type="button"
                  onClick={handleCopyPath}
                  aria-label={t("branchChip.copyPath")}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                >
                  {copiedPath ? (
                    <>
                      <Check
                        className="size-3 text-[var(--success)]"
                        strokeWidth={2}
                      />
                      <span>{t("branchChip.copiedPath")}</span>
                    </>
                  ) : (
                    <Copy className="size-3" strokeWidth={1.5} />
                  )}
                </button>
              </Tooltip>
            </div>

            <OpenInControl
              targetPath={createdWorktreePath}
              targetKind="worktree"
              worktreeBranch={createdWorktreeBranch}
              variant="compact"
              align="start"
              showCopyPath={false}
              onOpened={onClose}
              testId="worktree-popover-open-in"
            />
          </div>
        ) : (
          displayWorktreePath && (
            <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-[var(--border)] pt-2">
              <Tooltip content={displayWorktreePath} side="top">
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <Folder
                    className="size-3 shrink-0 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] leading-4 text-[var(--fg-subtle)]">
                    {displayWorktreePath}
                  </span>
                </div>
              </Tooltip>
              <button
                type="button"
                onClick={handleCopyPath}
                aria-label={t("branchChip.copyPath")}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[4px] px-1 py-0.5 text-[10.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                {copiedPath ? (
                  <>
                    <Check
                      className="size-2.5 text-[var(--brand)]"
                      strokeWidth={2}
                    />
                    <span>{t("branchChip.copiedPath")}</span>
                  </>
                ) : (
                  <Copy className="size-2.5" strokeWidth={1.5} />
                )}
              </button>
            </div>
          )
        )}

        {otherWorktrees.length > 0 && (
          <div className="mt-2.5 border-t border-[var(--border)] pt-2.5">
            <div className="mb-1.5 text-[11px] font-medium text-[var(--fg-subtle)]">
              {t("branchChip.existingWorktrees", {
                count: otherWorktrees.length,
              })}
            </div>
            <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
              {otherWorktrees.map((wt) => {
                const wtLabel =
                  wt.branch ||
                  wt.path.split("/").filter(Boolean).pop() ||
                  wt.head.slice(0, 7);
                return (
                  <div
                    key={wt.path}
                    className="flex h-8 items-center justify-between gap-2 rounded-[7px] px-2 transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                  >
                    <Tooltip content={wt.path} side="top">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <GitBranch
                          className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                          strokeWidth={1.5}
                        />
                        <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--fg)]">
                          {wtLabel}
                        </span>
                      </div>
                    </Tooltip>
                    {!isNewChat && !worktreeLocked && (
                      <Tooltip content={t("branchChip.useWorktreeHint")} side="top">
                        <button
                          type="button"
                          onClick={() => void handleUseWorktree(wt.path)}
                          className="shrink-0 cursor-pointer rounded-[5px] px-1.5 py-0.5 text-[11px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                        >
                          {t("branchChip.useWorktree")}
                        </button>
                      </Tooltip>
                    )}
                    <OpenInControl
                      targetPath={wt.path}
                      targetKind="worktree"
                      worktreeBranch={wt.branch}
                      variant="icon"
                      align="end"
                      onOpened={onClose}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </PopoverContent>
  );
}

export interface WorktreeControlProps {
  readonly cwdPath: string;
  /** `tray` sits under the composer; `status` is the denser status line. */
  readonly variant: "tray" | "status";
}

/**
 * Split worktree control: the main button toggles in one click, the chevron opens details.
 * Once the mode is locked, the whole control opens details, which explain why.
 */
export function WorktreeControl({ cwdPath, variant }: WorktreeControlProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { isNewChat, createdPath, createdBranch, enabled, locked, lockedHint, toggling, setEnabled } =
    useWorktreeMode(cwdPath);
  const tray = variant === "tray";

  const label = createdPath
    ? t("statusLine.inline.worktreeIsolated")
    : t("branchChip.worktreeSelected");
  const toggleHint = t(
    enabled ? "branchChip.worktreeTurnOff" : "branchChip.worktreeTurnOn",
  );
  const tooltip = createdPath
    ? [t("branchChip.worktreeActiveTitle"), createdBranch, createdPath].filter(Boolean).join(" · ")
    : lockedHint
      ? t(lockedHint)
      : isNewChat
        ? `${toggleHint} · ${t("branchChip.worktreeRememberHint")}`
        : toggleHint;

  const partClass = cn(
    "inline-flex h-full cursor-pointer items-center justify-center transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)]",
    tray && enabled
      ? "hover:bg-[color-mix(in_srgb,var(--brand)_16%,transparent)]"
      : "hover:bg-[var(--hover)] hover:text-[var(--fg)]",
  );
  const mainClass = cn(
    partClass,
    tray ? "gap-1.5 pl-2" : "gap-1 pl-1.5",
    locked ? (tray ? "pr-2.5" : "pr-1.5") : tray ? "pr-2 sm:pr-1" : "pr-1",
  );
  const content = (
    <>
      <GitFork
        className={cn("shrink-0", tray ? "size-3.5" : "size-3")}
        strokeWidth={1.5}
      />
      {enabled ? (
        <span className="whitespace-nowrap">{label}</span>
      ) : (
        tray && <span className="hidden sm:inline">Worktree</span>
      )}
    </>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div
          role="group"
          aria-label="Worktree"
          className={cn(
            "inline-flex shrink-0 items-center overflow-hidden",
            tray
              ? "h-7 rounded-full text-[12px]"
              : "h-[22px] rounded-[6px] text-[11.5px] leading-[22px]",
            tray && enabled
              ? "bg-[var(--brand-soft)] font-medium text-[var(--brand)]"
              : "text-[var(--fg-subtle)]",
            tray && !enabled && "text-[12.5px] font-medium text-[var(--fg-muted)]",
          )}
        >
          <Tooltip content={tooltip} side="top">
            {locked ? (
              <PopoverTrigger
                type="button"
                data-testid={`${variant}-worktree-details`}
                aria-label={tooltip}
                className={mainClass}
              >
                {content}
              </PopoverTrigger>
            ) : (
              <button
                type="button"
                data-testid={`${variant}-worktree-toggle`}
                aria-label={t("branchChip.newWorktree")}
                aria-pressed={enabled}
                aria-disabled={toggling || undefined}
                className={mainClass}
                onClick={(event) => {
                  // Pointer users go straight back to typing; keyboard users keep their place.
                  if (event.detail > 0) requestComposerFocus();
                  void setEnabled(!enabled).catch((err: unknown) => {
                    toast.error(
                      formatUserError(err, t) || t("branchChip.worktreeError"),
                    );
                  });
                }}
              >
                {content}
              </button>
            )}
          </Tooltip>
          {!locked && (
            <Tooltip content={t("branchChip.worktreeDetails")} side="top">
              <PopoverTrigger
                type="button"
                data-testid={`${variant}-worktree-details`}
                aria-label={t("branchChip.worktreeDetails")}
                className={cn(
                  partClass,
                  "group",
                  // Phones have no room for the details button; the toggle is what matters there.
                  tray ? "hidden w-6 pr-1 sm:inline-flex" : "w-[18px]",
                )}
              >
                <ChevronDown
                  className="size-3 shrink-0 transition-transform duration-[160ms] group-data-[state=open]:rotate-180"
                  strokeWidth={1.5}
                />
              </PopoverTrigger>
            </Tooltip>
          )}
        </div>
      </PopoverAnchor>
      <WorktreePopoverContent
        open={open}
        onClose={() => setOpen(false)}
        cwdPath={cwdPath}
        sideOffset={tray ? 6 : 8}
      />
    </Popover>
  );
}

/**
 * Tray git controls: the branch capsule and the worktree split button.
 */
export const BranchChip = memo(function BranchChip({ cwdPath }: BranchChipProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const setNewSessionWorktree = useSessionStore((s) => s.setNewSessionWorktree);
  const activeProject = useProjectsStore((s) =>
    s.projects.find((p) => p.id === s.activeProjectId),
  );

  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [branchOpen, setBranchOpen] = useState(false);

  const effectiveCwd = activeSession?.cwd ?? cwdPath;
  const projectPath =
    activeProject?.path ?? activeSession?.projectCwd ?? cwdPath;

  useEffect(() => {
    if (!effectiveCwd) {
      setStatus(null);
      return;
    }
    if (!isFixtureMode() && connectionState !== "connected") {
      return;
    }

    let cancelled = false;
    setStatus(null);

    void fetchGitStatus(effectiveCwd).then((res) => {
      if (!cancelled) setStatus(res);
    });

    const unsub = !isFixtureMode()
      ? getCoreClient().subscribe<{ cwd?: string }>("git.updated", () => {
          void fetchGitStatus(effectiveCwd).then((res) => {
            if (!cancelled) setStatus(res);
          });
        })
      : () => {};

    return () => {
      cancelled = true;
      unsub();
    };
  }, [effectiveCwd, connectionState]);

  useEffect(() => {
    if (!projectPath) return;
    if (!isFixtureMode() && connectionState !== "connected") return;

    let cancelled = false;
    const reload = () => {
      void fetchProjectWorktreeConfig(projectPath)
        .then((cfg) => {
          if (!cancelled && cfg.newSessionWorktree !== undefined) {
            setNewSessionWorktree(projectPath, cfg.newSessionWorktree);
          }
        })
        .catch(() => {});
    };
    reload();
    window.addEventListener(WORKTREE_CONFIG_CHANGED_EVENT, reload);
    return () => {
      cancelled = true;
      window.removeEventListener(WORKTREE_CONFIG_CHANGED_EVENT, reload);
    };
  }, [projectPath, connectionState, setNewSessionWorktree]);

  if (!status?.isRepo) return null;

  const branchLabel = status.detached ? status.head : status.branch;
  if (!branchLabel) return null;

  const branchTrigger = (
    <PopoverTrigger
      type="button"
      aria-label={`${t("branchChip.label")}: ${branchLabel}`}
      className="group ui-row inline-flex h-7 max-w-[200px] cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] data-[state=open]:bg-[var(--hover)]"
    >
      <GitBranch
        className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
        strokeWidth={1.5}
      />
      <span className="truncate">{branchLabel}</span>
      {status.dirty && (
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-[var(--fg-subtle)]"
        />
      )}
      <ChevronDown
        className="size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] group-data-[state=open]:rotate-180"
        strokeWidth={1.5}
      />
    </PopoverTrigger>
  );

  return (
    <div className="inline-flex items-center gap-1">
      <Popover open={branchOpen} onOpenChange={setBranchOpen}>
        {status.dirty ? (
          <Tooltip content={t("branchChip.dirtyTooltip")}>
            {branchTrigger}
          </Tooltip>
        ) : (
          branchTrigger
        )}
        <BranchPickerPopoverContent
          open={branchOpen}
          onClose={() => setBranchOpen(false)}
          cwdPath={cwdPath}
          fallbackBranch={branchLabel}
          sideOffset={6}
          onBranchesChanged={(next) => {
            if (next.current) {
              setStatus((prev) =>
                prev
                  ? { ...prev, branch: next.current, detached: false }
                  : prev,
              );
            }
          }}
        />
      </Popover>

      <WorktreeControl cwdPath={cwdPath} variant="tray" />
    </div>
  );
});
