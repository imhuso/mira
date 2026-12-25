import { Command } from "cmdk";
import {
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  Search,
  Sliders,
  X,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { requestComposerFocus } from "../lib/composer-focus.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import { useIsCoarsePointer } from "../lib/layout-mode.ts";
import { openProjectFolder, startThreadInProject } from "../lib/project-actions.ts";
import { computeProjectActivity } from "../lib/project-status.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import {
  formatParentPath,
  pathKey,
  useProjectsStore,
  type Project,
} from "../store/projects-store.ts";
import { useAttentionItems } from "../store/attention-store.ts";
import { useProjectSettingsStore } from "../store/project-settings-store.ts";
import { useSessionStore, type SessionSummary } from "../store/session-store.ts";
import { ProjectActivityBadges } from "./sidebar/ProjectActivityBadges.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Kbd, Tooltip } from "./ui/tooltip.tsx";

export interface ProjectSwitcherProps {
  readonly cwdName: string;
  readonly cwdPath: string;
  readonly readOnly?: boolean;
}

const MENU_ITEM =
  "flex h-7.5 cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left text-[12.5px] leading-4 tracking-[-0.006em] text-[var(--fg)] transition-colors duration-[100ms] select-none data-[selected=true]:bg-[var(--selected)]";

/**
 * Tray project capsule: in an empty session it opens a compact popover menu to switch the active
 * project (preserving composer text); once a session has messages it stays read-only.
 */
export const ProjectSwitcher = memo(function ProjectSwitcher({
  cwdName,
  cwdPath,
  readOnly = false,
}: ProjectSwitcherProps) {
  const { t } = useTranslation();
  const coarsePointer = useIsCoarsePointer();
  const keybindings = useKeybindingsStore((s) => s.bindings);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const projects = useProjectsStore((s) => s.projects);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const openProjectSettings = useProjectSettingsStore(
    (s) => s.openProjectSettings,
  );
  const sessions = useSessionStore((s) => s.sessions);
  const attentionItems = useAttentionItems();

  const activityByPath = useMemo(() => {
    const waitingIds = new Set<string>();
    for (const item of attentionItems) {
      if (item.sessionId) {
        waitingIds.add(item.sessionId);
      }
    }
    const grouped = new Map<string, SessionSummary[]>();
    for (const s of sessions) {
      if (s.archived) continue;
      const key = pathKey(s.projectCwd ?? s.cwd) || ".";
      const arr = grouped.get(key);
      if (arr) arr.push(s);
      else grouped.set(key, [s]);
    }
    const result = new Map<string, ReturnType<typeof computeProjectActivity>>();
    for (const [key, list] of grouped.entries()) {
      result.set(key, computeProjectActivity(list, waitingIds));
    }
    return result;
  }, [sessions, attentionItems]);

  const sortedProjects = useMemo(
    () => [...projects].sort((a, b) => b.openedAt - a.openedAt),
    [projects],
  );

  if (readOnly) {
    return (
      <Tooltip content={cwdPath}>
        <span
          tabIndex={0}
          aria-label={`${t("composer.cwdLabel")}: ${cwdPath}`}
          className="inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium text-[var(--fg-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
        >
          <FolderOpen className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="truncate">{cwdName}</span>
        </span>
      </Tooltip>
    );
  }

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setQuery("");
    }
  };

  const selectProject = (project: Project) => {
    handleOpenChange(false);
    if (project.id === activeProjectId) {
      requestComposerFocus();
      return;
    }
    void startThreadInProject(project);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip content={cwdPath}>
        <PopoverTrigger
          type="button"
          aria-label={`${t("composer.cwdLabel")}: ${cwdPath}`}
          className="group ui-row inline-flex h-7 max-w-[240px] cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] data-[state=open]:bg-[var(--hover)]"
        >
          <FolderOpen
            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <span className="truncate">{cwdName}</span>
          <ChevronDown
            className="size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] group-data-[state=open]:rotate-180"
            strokeWidth={1.5}
          />
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        className="w-[292px] p-1"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          requestComposerFocus();
        }}
      >
        <Command
          loop
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              e.stopPropagation();
            }
          }}
          className="flex flex-col outline-none"
        >
          <div className="mx-0.5 mb-1 flex h-8 shrink-0 items-center gap-2 border-b border-[var(--border)] px-2">
            <Search
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <Command.Input
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder={t("projectSwitcher.search")}
              className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] tracking-[-0.005em] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus-visible:outline-none"
            />
            <IconButton
              small
              disabled={!query}
              label={t("models.clearSearch")}
              onClick={() => setQuery("")}
              className={cn(
                "transition-opacity duration-[120ms]",
                query ? "opacity-100" : "pointer-events-none opacity-0",
              )}
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <Command.List className="h-[196px] overflow-y-auto outline-none">
            <Command.Empty className="px-3 py-5 text-center text-[12px] text-[var(--fg-subtle)]">
              {t("projectSwitcher.empty")}
            </Command.Empty>

            {sortedProjects.map((project) => {
              const active = project.id === activeProjectId;
              const ItemFolderIcon = active ? FolderOpen : Folder;
              const parentHint = formatParentPath(project.path, 22);
              const projActivity = activityByPath.get(
                pathKey(project.path) || ".",
              );
              const projWaiting = (projActivity?.stuckCount ?? 0) > 0;
              const projRunning = (projActivity?.runningCount ?? 0) > 0;
              const projWorking = Boolean(projActivity?.isWorking);
              return (
                <Command.Item
                  key={project.id}
                  value={`${project.name} ${project.path}`}
                  onSelect={() => selectProject(project)}
                  className={MENU_ITEM}
                >
                  <ItemFolderIcon
                    className={cn(
                      "size-3.5 shrink-0",
                      projWaiting
                        ? "text-[var(--warning)]"
                        : projRunning
                          ? "text-[var(--info)]"
                          : active
                            ? "text-[var(--brand)]"
                            : "text-[var(--fg-muted)]",
                    )}
                    strokeWidth={1.5}
                  />

                  <span
                    className={cn(
                      "max-w-[140px] shrink-0 truncate",
                      active || projWaiting || projRunning
                        ? "font-medium text-[var(--fg)]"
                        : "text-[var(--fg)]",
                    )}
                  >
                    {project.name}
                  </span>

                  {parentHint && (
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                      {parentHint}
                    </span>
                  )}

                  {projWorking && projActivity && (
                    <ProjectActivityBadges
                      stuckCount={projActivity.stuckCount}
                      runningCount={projActivity.runningCount}
                      className={cn(!active && "ml-auto")}
                    />
                  )}

                  {active && (
                    <Check
                      className={cn(
                        "size-3.5 shrink-0 text-[var(--brand)]",
                        !projWorking && "ml-auto",
                      )}
                      strokeWidth={2}
                    />
                  )}
                </Command.Item>
              );
            })}
          </Command.List>

          <div className="mt-1 border-t border-[var(--border)] pt-1">
            <button
              type="button"
              onClick={() => {
                handleOpenChange(false);
                void openProjectFolder();
              }}
              className="ui-row flex h-7 w-full cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left text-[12.5px] leading-4 tracking-[-0.006em] text-[var(--fg)] select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
            >
              <FolderPlus
                className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
              <span className="flex-1 truncate">
                {t("projectSwitcher.openFolder")}
              </span>
              {!coarsePointer && <Kbd>{formatKeybindingDisplay(keybindings.openFolder)}</Kbd>}
            </button>

            {cwdPath && cwdPath !== "." && (
              <button
                type="button"
                onClick={() => {
                  handleOpenChange(false);
                  openProjectSettings(
                    { projectName: cwdName, projectPath: cwdPath },
                    "mcp",
                  );
                }}
                className="ui-row flex h-7 w-full cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left text-[12.5px] leading-4 tracking-[-0.006em] text-[var(--fg)] select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                <Sliders
                  className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                  strokeWidth={1.5}
                />
                <span className="flex-1 truncate">
                  {t("sidebar.projectConfigShort")}
                </span>
              </button>
            )}
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  );
});
