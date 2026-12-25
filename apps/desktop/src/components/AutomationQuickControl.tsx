import {
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  Folder,
  Loader2,
  Pause,
  Play,
  Square,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { useFlipList } from "../lib/use-ui-motion.ts";
import { type AutomationView, useAutomationsStore } from "../store/automations-store.ts";
import { useProjectSettingsStore } from "../store/project-settings-store.ts";
import { useEffectiveActiveProject } from "../store/effective-project.ts";
import { defaultProjectName, pathKey, useProjectsStore } from "../store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import {
  describeTrigger,
  formatAutomationRunError,
  formatDurationMs,
  formatRelativeFuture,
  sortAutomationsEnabledFirst,
} from "./automations/automation-helpers.ts";
import { IconButton } from "./ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Switch } from "./ui/switch.tsx";
import { SegmentedControl, type SegmentedOption } from "./ui/segmented-control.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

export interface OtherProjectAutomationGroup {
  readonly normPath: string;
  readonly projectName: string;
  readonly projectPath: string;
  readonly items: readonly AutomationView[];
  readonly runningCount: number;
}

export interface PartitionedQuickAutomations {
  readonly runningItems: readonly AutomationView[];
  readonly projectItems: readonly AutomationView[];
  readonly globalItems: readonly AutomationView[];
  readonly otherProjectGroups: readonly OtherProjectAutomationGroup[];
}

export function isAutomationRunning(item: AutomationView, runningIds: readonly string[]): boolean {
  return runningIds.includes(item.id) || item.lastRun?.status === "running";
}

export function resolveAutomationScopeLabel(
  item: AutomationView,
  projects: readonly { readonly name: string; readonly path: string }[],
  globalLabel: string,
): string {
  if (item.scope.kind === "global") {
    return globalLabel;
  }
  const targetNorm = pathKey(item.scope.cwd);
  const matched = projects.find((p) => pathKey(p.path) === targetNorm);
  return matched?.name ?? defaultProjectName(item.scope.cwd);
}

export function partitionQuickAutomations(
  automations: readonly AutomationView[],
  runningIds: readonly string[],
  activeProjectPath: string | null,
  projects: readonly { readonly name: string; readonly path: string }[],
): PartitionedQuickAutomations {
  const activeNorm = activeProjectPath ? pathKey(activeProjectPath) : null;
  const projectByNorm = new Map<string, { name: string; path: string }>();
  for (const project of projects) {
    projectByNorm.set(pathKey(project.path), project);
  }

  const runningItems: AutomationView[] = [];
  const projectItems: AutomationView[] = [];
  const globalItems: AutomationView[] = [];
  const otherByNorm = new Map<
    string,
    {
      projectName: string;
      projectPath: string;
      items: AutomationView[];
      runningCount: number;
    }
  >();

  for (const item of automations) {
    const running = isAutomationRunning(item, runningIds);
    if (running) {
      runningItems.push(item);
    }
    if (item.scope.kind === "global") {
      globalItems.push(item);
    } else {
      const itemNorm = pathKey(item.scope.cwd);
      if (activeNorm && itemNorm === activeNorm) {
        projectItems.push(item);
      } else {
        let group = otherByNorm.get(itemNorm);
        if (!group) {
          const matched = projectByNorm.get(itemNorm);
          group = {
            projectName: matched?.name ?? defaultProjectName(item.scope.cwd),
            projectPath: matched?.path ?? item.scope.cwd,
            items: [],
            runningCount: 0,
          };
          otherByNorm.set(itemNorm, group);
        }
        group.items.push(item);
        if (running) {
          group.runningCount += 1;
        }
      }
    }
  }

  const otherProjectGroups: OtherProjectAutomationGroup[] = Array.from(otherByNorm.entries())
    .map(([normPath, group]) => ({
      normPath,
      projectName: group.projectName,
      projectPath: group.projectPath,
      items: sortAutomationsEnabledFirst(group.items),
      runningCount: group.runningCount,
    }))
    .sort((a, b) => {
      if (a.runningCount !== b.runningCount) {
        return b.runningCount - a.runningCount;
      }
      const aEnabled = a.items.filter((i) => i.enabled).length;
      const bEnabled = b.items.filter((i) => i.enabled).length;
      if (aEnabled !== bEnabled) {
        return bEnabled - aEnabled;
      }
      return a.projectName.localeCompare(b.projectName);
    });

  return {
    runningItems,
    projectItems: sortAutomationsEnabledFirst(projectItems),
    globalItems: sortAutomationsEnabledFirst(globalItems),
    otherProjectGroups,
  };
}

/**
 * Items the trigger tooltip summarizes: what actually runs in the current context
 * (this project + global automations). Counting other projects made the number look
 * frozen while switching projects.
 */
export function resolveQuickContextItems(
  partitioned: Pick<PartitionedQuickAutomations, "projectItems" | "globalItems">,
): readonly AutomationView[] {
  return [...partitioned.projectItems, ...partitioned.globalItems];
}

export interface EnabledSummary {
  readonly enabled: number;
  readonly total: number;
}

/** "enabled/total" shown on each scope tab. */
export function summarizeEnabled(items: readonly AutomationView[]): EnabledSummary {
  let enabled = 0;
  for (const item of items) {
    if (item.enabled) enabled += 1;
  }
  return { enabled, total: items.length };
}

export type QuickScopeTab = "project" | "global" | "other";

/**
 * Tab to show when the popover opens: the last one picked (pure view state), except
 * "project" is unavailable without a project (secretary view / no project) → "global".
 * With nothing remembered, a project context opens on its own tab.
 */
export function resolveQuickScopeTab(
  remembered: QuickScopeTab | null,
  hasProject: boolean,
): QuickScopeTab {
  if (remembered === null) {
    return hasProject ? "project" : "global";
  }
  return remembered === "project" && !hasProject ? "global" : remembered;
}

/** Last tab the user picked, kept for the app session (view state, no command needed). */
let rememberedQuickScopeTab: QuickScopeTab | null = null;

const MANAGE_BUTTON_CLASS =
  "inline-flex h-6 shrink-0 cursor-pointer items-center gap-0.5 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]";

/** Top row of a scope panel: a manage link that opens exactly that scope's settings. */
function QuickScopeBar({
  manageLabel,
  onManage,
}: {
  readonly manageLabel: string;
  readonly onManage: () => void;
}) {
  return (
    <div className="flex h-7 items-center justify-end">
      <button type="button" onClick={onManage} className={MANAGE_BUTTON_CLASS}>
        <span className="truncate">{manageLabel}</span>
        <ChevronRight className="size-3 shrink-0" strokeWidth={1.5} />
      </button>
    </div>
  );
}

function QuickEmptyState({ text }: { readonly text: string }) {
  return (
    <div className="flex h-24 items-center justify-center text-[12px] text-[var(--fg-subtle)]">
      {text}
    </div>
  );
}

function statusDotClass(item: AutomationView, isRunning: boolean): string {
  if (isRunning || item.lastRun?.status === "running") {
    return "bg-[var(--brand)] animate-pulse";
  }
  if (item.state.pausedReason === "failures" || item.state.pausedReason === "budget") {
    return "bg-[var(--warning)]";
  }
  const st = item.lastRun?.status;
  if (st === "ok") return "bg-[var(--success)]";
  if (st === "error" || st === "timeout") return "bg-[var(--danger)]";
  return item.enabled ? "bg-[var(--fg-muted)]" : "bg-[var(--border-strong)]";
}

function RunningAutomationRow({
  item,
  scopeLabel,
  nowMs,
  onJumpToSession,
  onCancelRun,
}: {
  readonly item: AutomationView;
  readonly scopeLabel: string;
  readonly nowMs: number;
  readonly onJumpToSession: (sessionId: string) => void;
  readonly onCancelRun: (runId: string, item: AutomationView) => void;
}) {
  const { t } = useTranslation();
  const latestSessionId = item.lastRun?.sessionIds[0];
  const runningRunId = item.lastRun?.status === "running" ? item.lastRun.id : null;
  const elapsedText =
    item.lastRun?.status === "running" && item.lastRun.startedAt
      ? formatDurationMs(item.lastRun.startedAt, nowMs)
      : null;

  return (
    <div data-flip-id={item.id} className="mira-flip-row flex items-center gap-2.5 py-2">
      <Loader2
        aria-hidden="true"
        className="size-3.5 shrink-0 status-arc-spin text-[var(--brand)]"
        strokeWidth={1.5}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium text-[var(--fg)]">{item.name}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
          <span className="truncate">{scopeLabel}</span>
          {elapsedText ? <span className="shrink-0 tabular-nums">· {elapsedText}</span> : null}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {latestSessionId && (
          <IconButton
            small
            label={t("automations.quick.openRunningSession")}
            onClick={() => onJumpToSession(latestSessionId)}
          >
            <ArrowUpRight strokeWidth={1.5} />
          </IconButton>
        )}
        {runningRunId && (
          <IconButton
            small
            label={t("automations.quick.cancelRun")}
            onClick={() => onCancelRun(runningRunId, item)}
          >
            <Square className="size-3" strokeWidth={1.5} />
          </IconButton>
        )}
      </div>
    </div>
  );
}

function QuickAutomationRow({
  item,
  isRunning,
  onToggle,
  onRunNow,
  onJumpToSession,
}: {
  readonly item: AutomationView;
  readonly isRunning: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onRunNow: () => void;
  readonly onJumpToSession: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const latestSessionId = item.lastRun?.sessionIds[0];
  const triggerText = describeTrigger(item.trigger, t);
  const nextRunText =
    item.enabled && item.state.nextRunAt ? formatRelativeFuture(item.state.nextRunAt, t) : null;
  const lastRunFailed =
    !isRunning && (item.lastRun?.status === "error" || item.lastRun?.status === "timeout");
  const lastRunErrorSummary = isRunning ? null : formatAutomationRunError(item.lastRun, t);

  return (
    <div
      data-flip-id={item.id}
      data-flip-state={item.enabled ? "on" : "off"}
      className="mira-flip-row flex items-center gap-2.5 py-2"
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full transition-colors duration-[120ms]",
          statusDotClass(item, isRunning),
        )}
      />
      <div className="min-w-0 flex-1">
        <div
          className={cn(
            "truncate text-[12.5px] font-medium transition-colors duration-[120ms]",
            item.enabled ? "text-[var(--fg)]" : "text-[var(--fg-muted)]",
          )}
        >
          {item.name}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
          <span className="truncate">{triggerText}</span>
          {item.state.pausedReason === "failures" ? (
            <span className="shrink-0 font-medium text-[var(--warning)]">
              ·{" "}
              {t("automations.pausedFailuresBadge", {
                count: item.state.consecutiveFailures,
              })}
            </span>
          ) : item.enabled && item.state.pausedReason === "budget" ? (
            <span className="shrink-0 font-medium text-[var(--warning)]">
              · {t("automations.pausedBudgetHint")}
            </span>
          ) : !item.enabled && item.state.pausedReason === "autopilot" ? (
            <span className="shrink-0">· {t("automations.pausedAutopilotHint")}</span>
          ) : nextRunText ? (
            <span className="shrink-0 tabular-nums">· {nextRunText}</span>
          ) : null}
          {lastRunFailed &&
            item.state.pausedReason !== "failures" &&
            !(item.enabled && item.state.pausedReason === "budget") &&
            item.lastRun && (
              <span className="shrink-0 text-[var(--danger)]">
                ·{" "}
                {t("automations.lastRunInline", {
                  status: t(`automations.runStatus.${item.lastRun.status}`),
                })}
              </span>
            )}
        </div>
        {lastRunErrorSummary && (
          <Tooltip content={lastRunErrorSummary} side="top">
            <p className="mt-0.5 truncate text-[11px] leading-4 text-[var(--danger)]">
              {lastRunErrorSummary}
            </p>
          </Tooltip>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {latestSessionId && (
          <IconButton
            small
            label={t("automations.quick.openLastSession")}
            onClick={() => onJumpToSession(latestSessionId)}
          >
            <ArrowUpRight strokeWidth={1.5} />
          </IconButton>
        )}
        <IconButton small label={t("automations.runNow")} disabled={isRunning} onClick={onRunNow}>
          {isRunning ? (
            <Loader2 className="status-arc-spin" strokeWidth={1.5} />
          ) : (
            <Play strokeWidth={1.5} />
          )}
        </IconButton>
        <Switch
          size="sm"
          checked={item.enabled}
          onCheckedChange={onToggle}
          aria-label={item.name}
        />
      </div>
    </div>
  );
}

function OtherProjectGroupSection({
  group,
  runningIds,
  animateEnabled,
  onOpenProjectSettings,
  onToggle,
  onRunNow,
  onJumpToSession,
}: {
  readonly group: OtherProjectAutomationGroup;
  readonly runningIds: readonly string[];
  readonly animateEnabled: boolean;
  readonly onOpenProjectSettings: (projectName: string, projectPath: string) => void;
  readonly onToggle: (id: string, enabled: boolean) => void;
  readonly onRunNow: (item: AutomationView) => void;
  readonly onJumpToSession: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const groupItemsRef = useFlipList<HTMLDivElement>(
    group.items.map((item) => item.id),
    { enabled: animateEnabled },
  );

  return (
    <div data-flip-id={group.normPath} className="mira-flip-row py-1.5 first:pt-0 last:pb-0">
      <div className="mb-0.5 flex items-center justify-between gap-2">
        <span className="truncate text-[11px] font-medium text-[var(--fg-muted)]">
          {group.projectName}
        </span>
        <button
          type="button"
          onClick={() => onOpenProjectSettings(group.projectName, group.projectPath)}
          className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[5px] px-1 py-0.5 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
        >
          <span>{t("automations.quick.manage")}</span>
          <ChevronRight className="size-3" strokeWidth={1.5} />
        </button>
      </div>

      <div ref={groupItemsRef} className="relative divide-y divide-[var(--border)]/60">
        {group.items.map((item) => (
          <QuickAutomationRow
            key={item.id}
            item={item}
            isRunning={isAutomationRunning(item, runningIds)}
            onToggle={(enabled) => onToggle(item.id, enabled)}
            onRunNow={() => onRunNow(item)}
            onJumpToSession={onJumpToSession}
          />
        ))}
      </div>
    </div>
  );
}

export function AutomationQuickControl({
  hideWhenIdle = false,
}: {
  readonly hideWhenIdle?: boolean;
} = {}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [pickedTab, setPickedTab] = useState<QuickScopeTab | null>(rememberedQuickScopeTab);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const connectionState = useSessionStore((s) => s.connectionState);
  const selectSession = useSessionStore((s) => s.selectSession);
  const projects = useProjectsStore((s) => s.projects);
  // `null` in the secretary view: only global automations count as "this context" there.
  const activeProject = useEffectiveActiveProject();

  const automations = useAutomationsStore((s) => s.automations);
  const pausedAll = useAutomationsStore((s) => s.pausedAll);
  const runningIds = useAutomationsStore((s) => s.runningIds);
  const refresh = useAutomationsStore((s) => s.refresh);
  const setPausedAll = useAutomationsStore((s) => s.setPausedAll);
  const toggleEnabled = useAutomationsStore((s) => s.toggleEnabled);
  const runNow = useAutomationsStore((s) => s.runNow);
  const cancelRun = useAutomationsStore((s) => s.cancelRun);

  const openSettings = useSettingsStore((s) => s.openSettings);
  const openProjectSettings = useProjectSettingsStore((s) => s.openProjectSettings);

  // Sync on connect and subscribe to live Core automation events
  useEffect(() => {
    if (connectionState !== "connected") return;
    void refresh();
    const client = getCoreClient();
    const unsub = client.onEvent((ev) => {
      if (
        ev.topic === "automation.updated" ||
        ev.topic === "automation.run.started" ||
        ev.topic === "automation.run.finished"
      ) {
        void refresh();
      }
    });
    return () => {
      unsub();
    };
  }, [connectionState, refresh]);

  useEffect(() => {
    if (open && connectionState === "connected") {
      void refresh();
    }
  }, [open, connectionState, refresh]);

  const { runningItems, projectItems, globalItems, otherProjectGroups } = useMemo(
    () => partitionQuickAutomations(automations, runningIds, activeProject?.path ?? null, projects),
    [automations, runningIds, activeProject?.path, projects],
  );

  const runningCount = runningItems.length;
  const activeTab = resolveQuickScopeTab(pickedTab, activeProject !== null);
  const handleTabChange = (next: QuickScopeTab) => {
    rememberedQuickScopeTab = next;
    setPickedTab(next);
  };

  const runningListRef = useFlipList<HTMLDivElement>(
    runningItems.map((item) => item.id),
    { enabled: open },
  );
  const projectListRef = useFlipList<HTMLDivElement>(
    projectItems.map((item) => item.id),
    { enabled: open && activeTab === "project" },
  );
  const globalListRef = useFlipList<HTMLDivElement>(
    globalItems.map((item) => item.id),
    { enabled: open && activeTab === "global" },
  );
  const otherGroupsListRef = useFlipList<HTMLDivElement>(
    otherProjectGroups.map((group) => group.normPath),
    { enabled: open && activeTab === "other" },
  );

  useEffect(() => {
    if (!open || runningCount === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [open, runningCount]);

  // Global dot on the collapsed trigger: any automation enabled anywhere.
  const enabledCount = useMemo(() => automations.filter((a) => a.enabled).length, [automations]);
  const failedPausedCount = useMemo(
    () => automations.filter((a) => a.state.pausedReason === "failures").length,
    [automations],
  );

  const projectSummary = useMemo(() => summarizeEnabled(projectItems), [projectItems]);
  const globalSummary = useMemo(() => summarizeEnabled(globalItems), [globalItems]);
  const otherSummary = useMemo(
    () => summarizeEnabled(otherProjectGroups.flatMap((group) => group.items)),
    [otherProjectGroups],
  );
  // Content-width segments: the project segment is just its name behind the sidebar's folder
  // icon, and only it truncates when the row really can't fit; "Global" / "Other projects"
  // and every "enabled/total" stay whole. Tooltips spell out the full scope.
  const scopeOptions = useMemo(() => {
    const countFields = (summary: EnabledSummary, scopeLabel: string) => ({
      count: t("automations.quick.groupCount", { ...summary }),
      tooltip: `${scopeLabel} · ${t("automations.quick.groupCountLabel", { ...summary })}`,
    });
    const globalLabel = t("automations.quick.globalSection");
    const otherLabel = t("automations.quick.otherProjectsSection");
    const options: SegmentedOption<QuickScopeTab>[] = [];
    if (activeProject) {
      options.push({
        value: "project",
        label: activeProject.name,
        icon: <Folder aria-hidden="true" />,
        shrink: true,
        ...countFields(
          projectSummary,
          t("automations.quick.projectSection", { project: activeProject.name }),
        ),
      });
    }
    options.push({ value: "global", label: globalLabel, ...countFields(globalSummary, globalLabel) });
    options.push({ value: "other", label: otherLabel, ...countFields(otherSummary, otherLabel) });
    return options;
  }, [t, activeProject, projectSummary, globalSummary, otherSummary]);
  const contextEnabledCount = useMemo(
    () =>
      resolveQuickContextItems({ projectItems, globalItems }).filter((item) => item.enabled)
        .length,
    [projectItems, globalItems],
  );

  // Counts live on the tabs; the header only flags states the tabs can't show.
  const statusBadgeText =
    runningCount > 0
      ? t("automations.quick.statusRunning", { count: runningCount })
      : pausedAll
        ? t("automations.quick.statusPausedAll")
        : null;

  const tooltipText =
    runningItems.length === 1 && runningItems[0]
      ? t("automations.quick.tooltipRunningSingle", {
          name: runningItems[0].name,
        })
      : runningCount > 0
        ? t("automations.quick.tooltipRunning", { count: runningCount })
        : failedPausedCount > 0
          ? t("automations.quick.tooltipAttention", {
              count: failedPausedCount,
            })
          : pausedAll
            ? t("automations.quick.tooltipPausedAll")
            : contextEnabledCount > 0
              ? t("automations.quick.tooltipEnabled", { count: contextEnabledCount })
              : t("automations.title");

  const handleJumpToSession = (sessionId: string) => {
    setOpen(false);
    void selectSession(sessionId);
  };

  const handleOpenProjectSettingsFor = (projectName: string, projectPath: string) => {
    setOpen(false);
    openProjectSettings({ projectName, projectPath }, "automation");
  };

  const handleOpenProjectSettings = () => {
    if (!activeProject) return;
    handleOpenProjectSettingsFor(activeProject.name, activeProject.path);
  };

  const handleOpenGlobalSettings = () => {
    setOpen(false);
    openSettings("automation");
  };

  const handleCancelRun = async (runId: string, item: AutomationView) => {
    try {
      await cancelRun(runId);
      toast.success(t("automations.toast.cancelled", { name: item.name }));
    } catch (err) {
      toast.error(
        t("automations.toast.failed", {
          name: item.name,
          error: formatUserError(err, t),
        }),
      );
    }
  };

  const handleRunNow = async (item: AutomationView) => {
    try {
      const run = await runNow(item.id);
      if (run.status === "skipped") {
        const reason = run.skipReason
          ? t(`automations.skipReason.${run.skipReason}`, {
              defaultValue: run.skipReason,
            })
          : "";
        toast.warning(t("automations.toast.skipped", { name: item.name, reason }));
      } else if (run.status === "error" || run.status === "timeout") {
        toast.error(
          t("automations.toast.failed", {
            name: item.name,
            error: run.error
              ? formatUserError(run.error, t)
              : t(`automations.runStatus.${run.status}`),
          }),
        );
      } else {
        toast.success(t("automations.toast.started", { name: item.name }));
      }
    } catch (err) {
      toast.error(
        t("automations.toast.failed", {
          name: item.name,
          error: formatUserError(err, t),
        }),
      );
    }
  };

  const globalScopeLabel = t("automations.scope.global");

  if (
    hideWhenIdle &&
    runningCount === 0 &&
    failedPausedCount === 0 &&
    !pausedAll &&
    !open
  ) {
    return null;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={tooltipText} side="bottom">
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("automations.title")}
            className={cn(
              "relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-[11.5px] font-medium tabular-nums transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
              runningCount > 0
                ? "gap-1.5 rounded-full bg-[color-mix(in_srgb,var(--brand)_11%,transparent)] px-2.5 text-[var(--brand)] hover:bg-[color-mix(in_srgb,var(--brand)_16%,transparent)]"
                : enabledCount > 0 && !pausedAll
                  ? "w-7 text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                  : "w-7 text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
            )}
          >
            {runningCount > 0 ? (
              <>
                <Loader2 className="size-3.5 shrink-0 status-arc-spin" strokeWidth={1.5} />
                <span>{runningCount}</span>
              </>
            ) : (
              <>
                <CalendarClock className="size-[15px] shrink-0" strokeWidth={1.5} />
                {failedPausedCount > 0 ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1 right-1 size-1.5 rounded-full bg-[var(--warning)]"
                  />
                ) : pausedAll ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1 right-1 size-1.5 rounded-full bg-[var(--fg-subtle)]"
                  />
                ) : enabledCount > 0 ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1 right-1 size-1.5 rounded-full bg-[var(--success)]"
                  />
                ) : null}
              </>
            )}
          </button>
        </PopoverTrigger>
      </Tooltip>

      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={8}
        className="w-[368px] max-w-[calc(100vw-16px)] p-3.5 select-none"
        onOpenAutoFocus={(event) => {
          // Land on the open scope segment (not the scheduler-wide pause button) so the
          // keyboard continues into the segments and list; Escape returns focus to the trigger.
          const segment = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(
            '[data-testid="automation-quick-scope"] [aria-pressed="true"]',
          );
          if (!segment) return;
          event.preventDefault();
          segment.focus();
        }}
      >
        {/* Header */}
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
            <CalendarClock className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
            <span className="truncate">{t("automations.title")}</span>
            {statusBadgeText ? (
              <span
                className={cn(
                  "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium tabular-nums",
                  runningCount > 0
                    ? "bg-[color-mix(in_srgb,var(--brand)_14%,transparent)] text-[var(--brand)]"
                    : "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]",
                )}
              >
                {statusBadgeText}
              </span>
            ) : null}
          </div>

          {(automations.length > 0 || pausedAll) && (
            // Pause/resume is scheduler-wide: it covers every project and global, not just the open tab.
            <Tooltip
              content={
                pausedAll
                  ? t("automations.quick.resumeEverywhereHint")
                  : t("automations.quick.pauseEverywhereHint")
              }
              side="bottom"
            >
              <button
                type="button"
                onClick={() => void setPausedAll(!pausedAll)}
                className={cn(
                  "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                  pausedAll
                    ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)] hover:bg-[color-mix(in_srgb,var(--warning)_20%,transparent)]"
                    : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                )}
              >
                {pausedAll ? (
                  <Play className="size-3" strokeWidth={1.5} />
                ) : (
                  <Pause className="size-3" strokeWidth={1.5} />
                )}
                <span>
                  {pausedAll
                    ? t("automations.quick.resumeEverywhere")
                    : t("automations.quick.pauseEverywhere")}
                </span>
              </button>
            </Tooltip>
          )}
        </div>

        <div data-testid="automation-quick-scope" className="mb-2 flex min-w-0">
          <SegmentedControl<QuickScopeTab>
            value={activeTab}
            onValueChange={handleTabChange}
            options={scopeOptions}
            ariaLabel={t("automations.quick.scopeTabsLabel")}
          />
        </div>

        {/* Scrollable body: Running + the open scope. Fixed height so switching scopes or
            toggling items never resizes the popover (zero layout shift). */}
        <div className="-mx-3.5 h-[min(352px,calc(100dvh-196px))] overflow-y-auto px-3.5">
          {runningItems.length > 0 && (
            <div className="mb-1 border-b border-[var(--border)] pt-0.5 pb-2">
              <div className="mb-1 flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-[var(--brand)] animate-pulse"
                />
                <span className="truncate text-[11px] font-medium text-[var(--brand)] tabular-nums">
                  {t("automations.quick.runningSection", {
                    count: runningItems.length,
                  })}
                </span>
              </div>

              <div ref={runningListRef} className="relative divide-y divide-[var(--border)]/60">
                {runningItems.map((item) => (
                  <RunningAutomationRow
                    key={item.id}
                    item={item}
                    scopeLabel={resolveAutomationScopeLabel(item, projects, globalScopeLabel)}
                    nowMs={nowMs}
                    onJumpToSession={handleJumpToSession}
                    onCancelRun={(runId, target) => void handleCancelRun(runId, target)}
                  />
                ))}
              </div>
            </div>
          )}

          {activeProject && activeTab === "project" && (
            <div data-testid="automation-quick-panel-project">
              <QuickScopeBar
                manageLabel={t("automations.quick.manageProject")}
                onManage={handleOpenProjectSettings}
              />
              {projectItems.length === 0 ? (
                <QuickEmptyState text={t("automations.quick.emptyProject")} />
              ) : (
                <div ref={projectListRef} className="relative divide-y divide-[var(--border)]/60">
                  {projectItems.map((item) => (
                    <QuickAutomationRow
                      key={item.id}
                      item={item}
                      isRunning={isAutomationRunning(item, runningIds)}
                      onToggle={(enabled) => void toggleEnabled(item.id, enabled)}
                      onRunNow={() => void handleRunNow(item)}
                      onJumpToSession={handleJumpToSession}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === "global" && (
            <div data-testid="automation-quick-panel-global">
              <QuickScopeBar
                manageLabel={t("automations.quick.manageGlobal")}
                onManage={handleOpenGlobalSettings}
              />
              {globalItems.length === 0 ? (
                <QuickEmptyState text={t("automations.quick.emptyGlobal")} />
              ) : (
                <div ref={globalListRef} className="relative divide-y divide-[var(--border)]/60">
                  {globalItems.map((item) => (
                    <QuickAutomationRow
                      key={item.id}
                      item={item}
                      isRunning={isAutomationRunning(item, runningIds)}
                      onToggle={(enabled) => void toggleEnabled(item.id, enabled)}
                      onRunNow={() => void handleRunNow(item)}
                      onJumpToSession={handleJumpToSession}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Each project carries its own manage link; there is no single scope to manage here. */}
          {activeTab === "other" && (
            <div data-testid="automation-quick-panel-other">
              {otherProjectGroups.length === 0 ? (
                <QuickEmptyState text={t("automations.quick.emptyOtherProjects")} />
              ) : (
                <div
                  ref={otherGroupsListRef}
                  className="relative divide-y divide-[var(--border)]/70 pt-1"
                >
                  {otherProjectGroups.map((group) => (
                    <OtherProjectGroupSection
                      key={group.normPath}
                      group={group}
                      runningIds={runningIds}
                      animateEnabled={open}
                      onOpenProjectSettings={handleOpenProjectSettingsFor}
                      onToggle={(id, enabled) => void toggleEnabled(id, enabled)}
                      onRunNow={(item) => void handleRunNow(item)}
                      onJumpToSession={handleJumpToSession}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
