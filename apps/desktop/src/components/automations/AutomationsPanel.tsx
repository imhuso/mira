import { formatUserError } from "../../lib/humanize-error.ts";
import { formatTokenCount } from "@mira/ui-api";
import {
  AlarmClock,
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FlaskConical,
  History,
  LayoutTemplate,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Square,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { useFlipList } from "../../lib/use-ui-motion.ts";
import { useAutomationQuickStore } from "../../store/automation-quick-store.ts";
import { type AutomationView, useAutomationsStore } from "../../store/automations-store.ts";
import { useDaemonStore } from "../../store/daemon-store.ts";
import { usePowerStore } from "../../store/power-store.ts";
import { pathKey } from "../../store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DisclosurePresence } from "../ui/disclosure.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SessionRunningBackdrop, StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  type AutomationDetailTab,
  AutomationDetailView,
  TemplateGlyph,
} from "./AutomationDetailView.tsx";
import {
  AUTOMATION_TEMPLATES,
  type AutomationTemplate,
  describeActionBadge,
  describePluginOwner,
  describeTrigger,
  formatAutomationRunError,
  formatRelativeFuture,
  isCompletedOnceTask,
  resolveSourceDisplayTitle,
  sortAutomationsEnabledFirst,
} from "./automation-helpers.ts";

function resolveRowDotTone(
  auto: AutomationView,
  isRunningNow: boolean,
  isFailurePaused: boolean,
  isBudgetPaused: boolean,
): StatusTone {
  if (isRunningNow) return "running";
  if (isFailurePaused) return "error";
  if (isBudgetPaused) return "waiting";
  if (!auto.enabled) return "idle";
  if (auto.lastRun?.status === "error" || auto.lastRun?.status === "timeout") {
    return "error";
  }
  return "ok";
}

type PanelSubView =
  | { readonly kind: "list" }
  | {
      readonly kind: "create";
      readonly template: AutomationTemplate | null;
      readonly duplicateFrom: AutomationView | null;
    }
  | {
      readonly kind: "detail";
      readonly automationId: string;
      readonly initialTab: AutomationDetailTab;
    };

export interface AutomationsPanelProps {
  readonly mode: "global" | "project";
  readonly projectPath?: string;
  readonly projectName?: string;
  readonly onJumpToSession: (sessionId: string) => void;
  readonly onSubViewChange?: (inDetail: boolean) => void;
}

export function AutomationsPanel({
  mode,
  projectPath,
  projectName,
  onJumpToSession,
  onSubViewChange,
}: AutomationsPanelProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const plugins = useSessionStore((s) => s.plugins);
  const keepRunning = usePowerStore((s) => s.snapshot.config.keepRunning);
  const daemonResident = useDaemonStore(
    (s) => s.status?.installed === true || s.status?.mode === "launchd",
  );

  const automations = useAutomationsStore((s) => s.automations);
  const pausedAll = useAutomationsStore((s) => s.pausedAll);
  const sources = useAutomationsStore((s) => s.sources);
  const budget = useAutomationsStore((s) => s.budget);
  const runsByAutomation = useAutomationsStore((s) => s.runsByAutomation);
  const runningIds = useAutomationsStore((s) => s.runningIds);

  const budgetUsedById = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of budget?.automations ?? []) {
      map.set(item.id, item.used);
    }
    return map;
  }, [budget]);

  const refresh = useAutomationsStore((s) => s.refresh);
  const refreshRuns = useAutomationsStore((s) => s.refreshRuns);
  const setPausedAll = useAutomationsStore((s) => s.setPausedAll);
  const toggleEnabled = useAutomationsStore((s) => s.toggleEnabled);
  const runNow = useAutomationsStore((s) => s.runNow);
  const cancelRun = useAutomationsStore((s) => s.cancelRun);
  const removeAutomation = useAutomationsStore((s) => s.removeAutomation);
  const pruneCompleted = useAutomationsStore((s) => s.pruneCompleted);
  const resetSeen = useAutomationsStore((s) => s.resetSeen);

  const canCreate = useCommandAllowed("automation.create");
  const canUpdate = useCommandAllowed("automation.update");
  const canRemove = useCommandAllowed("automation.remove");
  const canPrune = useCommandAllowed("automation.prune");
  const canRun = useCommandAllowed("automation.run");
  const canCancel = useCommandAllowed("automation.cancel");
  const canEnable = useCommandAllowed("automation.enable");
  const canDisable = useCommandAllowed("automation.disable");
  const canToggle = canEnable && canDisable;
  const canPause = useCommandAllowed("automation.pauseAll");
  const canResume = useCommandAllowed("automation.resumeAll");
  const canPauseAll = canPause && canResume;

  const [subView, setSubView] = useState<PanelSubView>({ kind: "list" });
  const [listKind, setListKind] = useState<"tasks" | "reminders">("tasks");
  const sessions = useSessionStore((s) => s.sessions);
  const [deleteTarget, setDeleteTarget] = useState<AutomationView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const [pruningCompleted, setPruningCompleted] = useState(false);
  const [expandedReminderIds, setExpandedReminderIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleReminderExpanded = (id: string) => {
    setExpandedReminderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const inSubView = subView.kind !== "list";
  useEffect(() => {
    onSubViewChange?.(inSubView);
  }, [inSubView, onSubViewChange]);

  // Reset sub-view when switching projects
  useEffect(() => {
    setSubView({ kind: "list" });
    setExpandedReminderIds(new Set());
  }, [mode, projectPath]);

  // Land on the page another surface (the top-bar popover) asked for.
  const panelRequest = useAutomationQuickStore((s) => s.panelRequest);
  const clearPanelRequest = useAutomationQuickStore((s) => s.clearPanelRequest);
  useEffect(() => {
    if (!panelRequest) return;
    const matches =
      panelRequest.projectPath === null
        ? mode === "global"
        : mode === "project" &&
          projectPath !== undefined &&
          pathKey(panelRequest.projectPath) === pathKey(projectPath);
    // Whatever panel shows next settles the request, so a stale one never fires later.
    clearPanelRequest();
    if (!matches) return;
    const { view } = panelRequest;
    if (view.kind === "create") {
      setSubView({ kind: "create", template: null, duplicateFrom: null });
    } else if (view.kind === "detail") {
      setSubView({
        kind: "detail",
        automationId: view.automationId,
        initialTab: canUpdate ? "config" : "history",
      });
    } else {
      setSubView({ kind: "list" });
    }
  }, [panelRequest, clearPanelRequest, mode, projectPath, canUpdate]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    void refresh();
    const client = getCoreClient();
    const unsubs = [
      client.subscribe("automation.updated", () => {
        void refresh();
      }),
      client.subscribe("automation.run.started", () => {
        void refresh();
      }),
      client.subscribe("automation.run.finished", () => {
        void refresh();
      }),
      client.subscribe("config.updated", (payload) => {
        const rec = payload as { key?: string } | undefined;
        if (rec?.key === "automations.maxTokensPerDay") {
          void refresh();
        }
      }),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [connectionState, refresh]);

  const scopedAutomations = useMemo(() => {
    if (mode === "global") {
      return sortAutomationsEnabledFirst(automations.filter((a) => a.scope.kind === "global"));
    }
    if (!projectPath) return [];
    const targetNorm = pathKey(projectPath);
    return sortAutomationsEnabledFirst(
      automations.filter(
        (a) => a.scope.kind === "project" && pathKey(a.scope.cwd) === targetNorm,
      ),
    );
  }, [automations, mode, projectPath]);

  // Same engine, two user concepts: rules the user configured ("tasks") vs one-shot
  // wake-ups a session set for itself via remind_me ("reminders", owned by a session).
  const taskAutomations = useMemo(
    () => scopedAutomations.filter((a) => !a.metadata?.ownerSessionId),
    [scopedAutomations],
  );
  const activeTaskAutomations = useMemo(
    () => taskAutomations.filter((a) => !isCompletedOnceTask(a)),
    [taskAutomations],
  );
  const completedOnceAutomations = useMemo(
    () =>
      taskAutomations
        .filter((a) => isCompletedOnceTask(a))
        .sort((a, b) => (b.state.completedAt ?? 0) - (a.state.completedAt ?? 0)),
    [taskAutomations],
  );
  const reminderAutomations = useMemo(
    () =>
      scopedAutomations
        .filter((a) => a.metadata?.ownerSessionId)
        .sort(
          (a, b) =>
            (a.state.nextRunAt ?? Number.MAX_SAFE_INTEGER) -
            (b.state.nextRunAt ?? Number.MAX_SAFE_INTEGER),
        ),
    [scopedAutomations],
  );
  // Fall back to tasks once the last reminder fires/gets cancelled, so the tab never strands.
  const showingReminders = listKind === "reminders" && reminderAutomations.length > 0;
  const visibleAutomations = showingReminders ? reminderAutomations : activeTaskAutomations;

  const listRef = useFlipList<HTMLUListElement>(
    visibleAutomations.map((a) => a.id),
    { enabled: subView.kind === "list" },
  );

  const activeDetailAutomation = useMemo(() => {
    if (subView.kind !== "detail") return null;
    return scopedAutomations.find((a) => a.id === subView.automationId) ?? null;
  }, [scopedAutomations, subView]);

  // If the currently inspected automation was deleted externally, return to list
  useEffect(() => {
    if (subView.kind === "detail" && !activeDetailAutomation) {
      setSubView({ kind: "list" });
    }
  }, [subView.kind, activeDetailAutomation]);

  // Keep run history synced while inspecting an automation
  useEffect(() => {
    if (subView.kind !== "detail" || connectionState !== "connected") {
      return;
    }
    const targetId = subView.automationId;
    void refreshRuns(targetId);
    const client = getCoreClient();
    const unsubs = [
      client.subscribe("automation.run.started", () => {
        void refreshRuns(targetId);
      }),
      client.subscribe("automation.run.finished", () => {
        void refreshRuns(targetId);
      }),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [subView, connectionState, refreshRuns]);

  const enabledCount = useMemo(
    () => taskAutomations.filter((a) => a.enabled).length,
    [taskAutomations],
  );
  const hasEnabled = enabledCount > 0;

  const lockedScope = useMemo<
    { readonly kind: "global" } | { readonly kind: "project"; readonly cwd: string }
  >(() => {
    if (mode === "project" && projectPath) {
      return { kind: "project", cwd: projectPath };
    }
    return { kind: "global" };
  }, [mode, projectPath]);

  const openCreateBlank = () => {
    setSubView({
      kind: "create",
      template: null,
      duplicateFrom: null,
    });
  };

  const openFromTemplate = (tpl: AutomationTemplate) => {
    setSubView({
      kind: "create",
      template: tpl,
      duplicateFrom: null,
    });
  };

  const openDuplicate = (auto: AutomationView) => {
    setSubView({
      kind: "create",
      template: null,
      duplicateFrom: auto,
    });
  };

  const openDetail = (auto: AutomationView, initialTab: AutomationDetailTab = "config") => {
    setSubView({
      kind: "detail",
      automationId: auto.id,
      initialTab,
    });
  };

  const handleRunNow = async (auto: AutomationView, options?: { dryRun?: boolean }) => {
    try {
      const run = await runNow(auto.id, options);
      if (options?.dryRun) {
        toast.success(
          t("automations.toast.dryRunDone", {
            name: auto.name,
            count: run.items.length,
          }),
        );
        return;
      }
      if (run.status === "skipped") {
        const reason = run.skipReason
          ? t(`automations.skipReason.${run.skipReason}`, {
              defaultValue: run.skipReason,
            })
          : "";
        toast.warning(t("automations.toast.skipped", { name: auto.name, reason }));
      } else if (run.status === "error" || run.status === "timeout") {
        toast.error(
          t("automations.toast.failed", {
            name: auto.name,
            error: run.error ? formatUserError(run.error, t) : t(`automations.runStatus.${run.status}`),
          }),
        );
      } else {
        toast.success(t("automations.toast.started", { name: auto.name }));
      }
    } catch (err) {
      toast.error(
        t("automations.toast.failed", {
          name: auto.name,
          error: formatUserError(err, t),
        }),
      );
    }
  };

  return (
    <div className="space-y-4">
      {subView.kind !== "list" ? (
        <AutomationDetailView
          editing={subView.kind === "detail" ? activeDetailAutomation : null}
          initialTemplate={subView.kind === "create" ? subView.template : null}
          duplicateFrom={subView.kind === "create" ? subView.duplicateFrom : null}
          initialTab={subView.kind === "detail" ? subView.initialTab : "config"}
          lockedScope={lockedScope}
          sources={sources}
          runs={activeDetailAutomation ? (runsByAutomation[activeDetailAutomation.id] ?? []) : []}
          isRunningNow={
            activeDetailAutomation
              ? runningIds.includes(activeDetailAutomation.id) ||
                activeDetailAutomation.lastRun?.status === "running"
              : false
          }
          onBack={() => setSubView({ kind: "list" })}
          onSaved={() => setSubView({ kind: "list" })}
          onRunNow={(auto) => void handleRunNow(auto)}
          onCancelRun={(runId) => void cancelRun(runId)}
          onRefreshRuns={(id) => void refreshRuns(id)}
          onResetSeen={(id, key) => resetSeen(id, key)}
          onRequestDelete={(auto) => setDeleteTarget(auto)}
          onJumpToSession={onJumpToSession}
        />
      ) : (
        <section className="ui-fade-in space-y-3">
          {/* Header Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
                  {mode === "global"
                    ? t("automations.scopeHeader.globalTitle")
                    : t("automations.scopeHeader.projectTitle")}
                </h3>
                {taskAutomations.length > 0 && (
                  <span className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
                    {t("automations.quick.statusEnabled", {
                      enabled: enabledCount,
                      total: taskAutomations.length,
                    })}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                {mode === "global"
                  ? t("automations.scopeHeader.globalDesc")
                  : t("automations.scopeHeader.projectDesc", {
                      project: projectName ?? "",
                    })}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {canPauseAll && mode === "global" && (scopedAutomations.length > 0 || pausedAll) && (
                <Button
                  variant={pausedAll ? "secondary" : "ghost"}
                  size="sm"
                  disabled={connectionState !== "connected"}
                  onClick={() => void setPausedAll(!pausedAll)}
                >
                  {pausedAll ? (
                    <Play className="size-3.5" strokeWidth={1.5} />
                  ) : (
                    <Pause className="size-3.5" strokeWidth={1.5} />
                  )}
                  <span>{pausedAll ? t("automations.resumeAll") : t("automations.pauseAll")}</span>
                </Button>
              )}

              {/* Floating Template Menu (Zero layout shift when automations exist) */}
              {canCreate && taskAutomations.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={connectionState !== "connected"}
                    >
                      <LayoutTemplate className="size-3.5" strokeWidth={1.5} />
                      <span>{t("automations.templatesBtn")}</span>
                      <ChevronDown className="size-3 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-[340px] p-1.5">
                    <DropdownMenuLabel>{t("automations.templatesTitle")}</DropdownMenuLabel>
                    {AUTOMATION_TEMPLATES.map((tpl) => (
                      <DropdownMenuItem
                        key={tpl.id}
                        onSelect={() => openFromTemplate(tpl)}
                        className="h-auto items-start gap-2.5 py-2"
                      >
                        <span
                          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] border"
                          style={{
                            color: tpl.toneVar,
                            background: `color-mix(in srgb, ${tpl.toneVar} 9%, transparent)`,
                            borderColor: `color-mix(in srgb, ${tpl.toneVar} 16%, transparent)`,
                          }}
                        >
                          <TemplateGlyph kind={tpl.iconKind} className="size-3.5" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                              {t(tpl.defaultNameKey)}
                            </span>
                            <span className="shrink-0 text-[10.5px] text-[var(--fg-subtle)]">
                              {describeTrigger(tpl.trigger, t)}
                            </span>
                          </div>
                          <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-[var(--fg-muted)]">
                            {t(tpl.descKey)}
                          </p>
                        </div>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}

              {canCreate && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={connectionState !== "connected"}
                  onClick={openCreateBlank}
                >
                  <Plus className="size-3.5" strokeWidth={1.5} />
                  <span>{t("automations.newAutomation")}</span>
                </Button>
              )}
            </div>
          </div>

          {/* Status Banners */}
          {pausedAll && (
            <div className="flex items-center justify-between gap-2 rounded-[10px] border border-[color-mix(in_srgb,var(--warning)_25%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]">
              <div className="flex items-center gap-2">
                <Pause className="size-3.5 shrink-0" strokeWidth={1.5} />
                <span>{t("automations.pausedAllBanner")}</span>
              </div>
              {canPauseAll && (
                <Button variant="ghost" size="sm" onClick={() => void setPausedAll(false)}>
                  {t("automations.resumeAll")}
                </Button>
              )}
            </div>
          )}

          {hasEnabled && !keepRunning && !daemonResident && (
            <div className="flex items-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--fg-muted)]">
              <AlertTriangle
                className="size-3.5 shrink-0 text-[var(--warning)]"
                strokeWidth={1.5}
              />
              <span>{t("automations.keepRunningHint")}</span>
            </div>
          )}

          {reminderAutomations.length > 0 && (
            <SegmentedControl<"tasks" | "reminders">
              size="sm"
              ariaLabel={t("automations.kindSwitch.aria")}
              value={showingReminders ? "reminders" : "tasks"}
              onValueChange={setListKind}
              options={[
                {
                  value: "tasks",
                  label: t("automations.kindSwitch.tasks"),
                  count: taskAutomations.length,
                  icon: <CalendarClock strokeWidth={1.5} />,
                },
                {
                  value: "reminders",
                  label: t("automations.kindSwitch.reminders"),
                  count: reminderAutomations.length,
                  icon: <AlarmClock strokeWidth={1.5} />,
                },
              ]}
            />
          )}

          {/* Reminders vs Empty State + Onboarding Template Cards vs Active Task List */}
          {showingReminders ? (
            <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
              <ul ref={listRef} className="relative divide-y divide-[var(--border)]">
                {reminderAutomations.map((auto) => {
                  const ownerId = auto.metadata?.ownerSessionId ?? "";
                  const owner = sessions.find((s) => s.id === ownerId);
                  const at = auto.state.nextRunAt;
                  const isRunningNow =
                    runningIds.includes(auto.id) || auto.lastRun?.status === "running";
                  const isExpanded = expandedReminderIds.has(auto.id);
                  const fullPrompt = auto.action.kind === "prompt" ? auto.action.prompt.trim() : "";
                  const triggerDetail =
                    auto.trigger.kind === "cron"
                      ? (() => {
                          const desc = describeTrigger(auto.trigger, t);
                          const tz = auto.trigger.timezone?.trim();
                          return tz ? `${desc} (${tz})` : desc;
                        })()
                      : null;
                  return (
                    <li
                      key={auto.id}
                      data-flip-id={auto.id}
                      data-testid="automation-reminder-row"
                      className="mira-flip-panel-row relative"
                    >
                      {isRunningNow && <SessionRunningBackdrop />}
                      <div className="relative z-[1] flex items-center gap-2 pr-3 pl-4 transition-colors duration-[120ms] hover:bg-[var(--hover)]">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          aria-label={
                            isExpanded
                              ? t("sessionReminder.collapseDetails")
                              : t("sessionReminder.expandDetails")
                          }
                          onClick={() => toggleReminderExpanded(auto.id)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-3 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)] rounded-[6px]"
                        >
                          <AlarmClock
                            className="size-3.5 shrink-0 text-[var(--accent)]"
                            strokeWidth={1.5}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[13px] font-medium tracking-[-0.008em] text-[var(--fg)]">
                              {auto.name}
                            </div>
                            <div className="mt-0.5 flex min-w-0 items-center gap-x-1.5 text-[11.5px] text-[var(--fg-subtle)]">
                              <span className="shrink-0 tabular-nums text-[var(--fg-muted)]">
                                {isRunningNow
                                  ? t("automations.reminder.firing")
                                  : at
                                    ? t("automations.reminder.when", {
                                        relative: formatRelativeFuture(at, t),
                                        time: new Date(at).toLocaleString(undefined, {
                                          month: "numeric",
                                          day: "numeric",
                                          hour: "2-digit",
                                          minute: "2-digit",
                                        }),
                                      })
                                    : t("automations.reminder.done")}
                              </span>
                              <span className="truncate">
                                ·{" "}
                                {t("automations.reminder.backTo", {
                                  session: owner?.title?.trim() || t("automations.reminder.untitled"),
                                })}
                              </span>
                            </div>
                          </div>
                          <ChevronDown
                            className={cn(
                              "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                              isExpanded && "rotate-180",
                            )}
                            strokeWidth={1.5}
                          />
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          {canRun && (
                            <IconButton
                              small
                              label={t("sessionReminder.triggerNow")}
                              disabled={isRunningNow}
                              onClick={() => void handleRunNow(auto)}
                            >
                              <Play className="size-3.5" strokeWidth={1.5} />
                            </IconButton>
                          )}
                          <IconButton
                            small
                            label={t("automations.reminder.openSession")}
                            onClick={() => onJumpToSession(ownerId)}
                          >
                            <ExternalLink className="size-3.5" strokeWidth={1.5} />
                          </IconButton>
                          {canRemove && (
                            <IconButton
                              small
                              label={t("automations.reminder.cancel")}
                              onClick={() => setDeleteTarget(auto)}
                            >
                              <Trash2 className="size-3.5" strokeWidth={1.5} />
                            </IconButton>
                          )}
                        </div>
                      </div>
                      <div
                        className="ui-disclosure relative z-[1]"
                        data-open={isExpanded ? "true" : "false"}
                      >
                        <div
                          className="ui-disclosure-inner"
                          inert={!isExpanded || undefined}
                        >
                          <DisclosurePresence open={isExpanded}>
                            <div className="space-y-1.5 border-t border-[var(--border)] px-4 py-2.5 pl-[42px]">
                              {triggerDetail && (
                                <div className="text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                                  {triggerDetail}
                                </div>
                              )}
                              {fullPrompt && (
                                <div
                                  data-testid="automation-reminder-prompt"
                                  className="whitespace-pre-wrap break-words select-text text-[12.5px] leading-[18px] text-[var(--fg-muted)]"
                                >
                                  {fullPrompt}
                                </div>
                              )}
                            </div>
                          </DisclosurePresence>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : taskAutomations.length === 0 ? (
            <div className="space-y-4">
              <div className="flex flex-col items-center gap-2.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-7 text-center shadow-[var(--shadow-card)]">
                <CalendarClock className="size-[18px] text-[var(--fg-subtle)]" strokeWidth={1.5} />
                <p className="text-[12.5px] text-[var(--fg-subtle)]">
                  {mode === "global" ? t("automations.emptyGlobal") : t("automations.emptyProject")}
                </p>
              </div>

              {/* Onboarding presets right in the empty state */}
              {canCreate && (
                <div className="space-y-2">
                  <div className="px-0.5 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                    {t("automations.templatesTitle")}
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {AUTOMATION_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        disabled={connectionState !== "connected"}
                        onClick={() => openFromTemplate(tpl)}
                        className="group flex cursor-pointer items-start gap-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-3.5 text-left shadow-[var(--shadow-card)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] disabled:pointer-events-none disabled:opacity-50"
                      >
                        <span
                          className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[8px] border"
                          style={{
                            color: tpl.toneVar,
                            background: `color-mix(in srgb, ${tpl.toneVar} 9%, transparent)`,
                            borderColor: `color-mix(in srgb, ${tpl.toneVar} 15%, transparent)`,
                          }}
                        >
                          <TemplateGlyph kind={tpl.iconKind} className="size-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                              {t(tpl.defaultNameKey)}
                            </span>
                            <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                              {describeTrigger(tpl.trigger, t)}
                            </span>
                          </div>
                          <p className="mt-1 line-clamp-2 text-[12px] leading-snug text-[var(--fg-muted)]">
                            {t(tpl.descKey)}
                          </p>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {activeTaskAutomations.length > 0 && (
                <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
                  <ul ref={listRef} className="relative divide-y divide-[var(--border)]">
                    {activeTaskAutomations.map((auto) => {
                  const isRunningNow =
                    runningIds.includes(auto.id) || auto.lastRun?.status === "running";
                  const isFailurePaused = !auto.enabled && auto.state.pausedReason === "failures";
                  const isBudgetPaused = auto.enabled && auto.state.pausedReason === "budget";
                  const isMutedDisabled = !auto.enabled && !isFailurePaused;
                  const latestSessionId = auto.lastRun?.sessionIds[0];
                  const activeRunId = auto.lastRun?.status === "running" ? auto.lastRun.id : null;
                  const lastRunErrorSummary = isRunningNow
                    ? null
                    : formatAutomationRunError(auto.lastRun, t);
                  const usedToday = budgetUsedById.get(auto.id) ?? 0;
                  const dailyLimit =
                    typeof auto.policy.maxTokensPerDay === "number"
                      ? auto.policy.maxTokensPerDay
                      : undefined;
                  const warnRatio =
                    typeof auto.policy.budgetWarnRatio === "number"
                      ? auto.policy.budgetWarnRatio
                      : 0.8;
                  const isNearOrOverBudget =
                    dailyLimit !== undefined && usedToday / dailyLimit >= warnRatio;

                  return (
                    <li
                      key={auto.id}
                      data-flip-id={auto.id}
                      data-flip-state={auto.enabled ? "on" : "off"}
                      className="mira-flip-panel-row relative flex items-center gap-2 pr-3 pl-4 transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                    >
                      {isRunningNow && <SessionRunningBackdrop />}

                      {/* Clickable Primary Row Content -> Opens Detail/Editor */}
                      <button
                        type="button"
                        onClick={() => openDetail(auto, canUpdate ? "config" : "history")}
                        className="relative z-[1] flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-3 text-left"
                      >
                        <StatusDot
                          tone={resolveRowDotTone(
                            auto,
                            isRunningNow,
                            isFailurePaused,
                            isBudgetPaused,
                          )}
                        />

                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={cn(
                                "truncate text-[13px] font-medium tracking-[-0.008em] transition-colors duration-[120ms]",
                                isMutedDisabled ? "text-[var(--fg-muted)]" : "text-[var(--fg)]",
                              )}
                            >
                              {auto.name}
                            </span>

                            {auto.source ? (
                              <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-muted)]">
                                <span>{resolveSourceDisplayTitle(auto.source.id, sources, t)}</span>
                                {describePluginOwner(auto.sourcePluginId, plugins, t) && (
                                  <span className="text-[var(--fg-subtle)]">
                                    {describePluginOwner(auto.sourcePluginId, plugins, t)}
                                  </span>
                                )}
                                <ArrowRight
                                  className="size-2.5 text-[var(--fg-subtle)]"
                                  strokeWidth={1.5}
                                />
                                <span>{describeActionBadge(auto.action, t)}</span>
                              </span>
                            ) : (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-muted)]">
                                {describeActionBadge(auto.action, t)}
                              </span>
                            )}

                            {isFailurePaused && (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--danger)]">
                                {t("automations.pausedFailuresBadge", {
                                  count: auto.state.consecutiveFailures,
                                })}
                              </span>
                            )}

                            {isBudgetPaused && (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--warning)]">
                                {t("automations.pausedBudgetHint")}
                              </span>
                            )}
                          </div>

                          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                            <span className={cn(!isMutedDisabled && "text-[var(--fg-muted)]")}>
                              {describeTrigger(auto.trigger, t)}
                            </span>

                            {isRunningNow ? (
                              <span className="font-medium text-[var(--info)]">
                                · {t("automations.runStatus.running")}
                              </span>
                            ) : isBudgetPaused ? null : auto.enabled && auto.state.nextRunAt ? (
                              <span className="tabular-nums">
                                · {t("automations.nextRun")}{" "}
                                {formatRelativeFuture(auto.state.nextRunAt, t)}
                              </span>
                            ) : isMutedDisabled ? (
                              <span>
                                ·{" "}
                                {t(
                                  auto.state.pausedReason === "autopilot"
                                    ? "automations.pausedAutopilotHint"
                                    : "automations.disabledLabel",
                                )}
                              </span>
                            ) : null}

                            {auto.maxActiveSessions > 0 && auto.activeSessions > 0 && (
                              <span className="tabular-nums">
                                ·{" "}
                                {t("automations.activeSessions", {
                                  active: auto.activeSessions,
                                  max: auto.maxActiveSessions,
                                })}
                              </span>
                            )}

                            {(dailyLimit !== undefined || usedToday > 0) && (
                              <span
                                className={cn(
                                  "tabular-nums",
                                  isNearOrOverBudget && "text-[var(--warning)]",
                                )}
                              >
                                ·{" "}
                                {dailyLimit !== undefined
                                  ? t("automations.budgetTodayWithLimit", {
                                      used: formatTokenCount(usedToday),
                                      limit: formatTokenCount(dailyLimit),
                                    })
                                  : t("automations.budgetTodayUnlimited", {
                                      used: formatTokenCount(usedToday),
                                    })}
                              </span>
                            )}

                            {auto.lastRun && auto.lastRun.status !== "running" && (
                              <span
                                className={cn(
                                  "tabular-nums",
                                  (auto.lastRun.status === "error" ||
                                    auto.lastRun.status === "timeout") &&
                                    "text-[var(--danger)]",
                                )}
                              >
                                ·{" "}
                                {t("automations.lastRunInline", {
                                  status: t(`automations.runStatus.${auto.lastRun.status}`),
                                })}
                              </span>
                            )}
                          </div>

                          {lastRunErrorSummary && (
                            <Tooltip content={lastRunErrorSummary} side="top">
                              <p className="mt-1 truncate text-[11.5px] leading-[1.45] text-[var(--danger)]">
                                {lastRunErrorSummary}
                              </p>
                            </Tooltip>
                          )}
                        </div>
                      </button>

                      {/* Safe, Decluttered Right Action Cluster */}
                      <div className="relative z-[1] flex shrink-0 items-center gap-1">
                        {isRunningNow && activeRunId ? (
                          canCancel && (
                            <IconButton
                              small
                              label={t("automations.quick.cancelRun")}
                              onClick={() => void cancelRun(activeRunId)}
                            >
                              <Square className="size-3" strokeWidth={1.5} />
                            </IconButton>
                          )
                        ) : isFailurePaused ? (
                          canToggle && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => void toggleEnabled(auto.id, true)}
                            >
                              <RotateCcw className="size-3" strokeWidth={1.5} />
                              <span>{t("automations.resume")}</span>
                            </Button>
                          )
                        ) : (
                          canRun && (
                            <IconButton
                              small
                              label={t("automations.runNow")}
                              disabled={isRunningNow}
                              onClick={() => void handleRunNow(auto)}
                            >
                              <Play className="size-3.5" strokeWidth={1.5} />
                            </IconButton>
                          )
                        )}

                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <IconButton small label={t("automations.moreActions")}>
                              <MoreHorizontal className="size-3.5" strokeWidth={1.5} />
                            </IconButton>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-48">
                            {canRun && (
                              <DropdownMenuItem
                                disabled={isRunningNow}
                                onSelect={() => void handleRunNow(auto)}
                              >
                                <Play strokeWidth={1.5} />
                                <span>{t("automations.runNow")}</span>
                              </DropdownMenuItem>
                            )}
                            {canRun && auto.source && (
                              <DropdownMenuItem
                                disabled={isRunningNow}
                                onSelect={() => void handleRunNow(auto, { dryRun: true })}
                              >
                                <FlaskConical strokeWidth={1.5} />
                                <span>{t("automations.dryRunAction")}</span>
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem onSelect={() => openDetail(auto, "history")}>
                              <History strokeWidth={1.5} />
                              <span>{t("automations.history.title")}</span>
                            </DropdownMenuItem>
                            {latestSessionId && (
                              <DropdownMenuItem onSelect={() => onJumpToSession(latestSessionId)}>
                                <ExternalLink strokeWidth={1.5} />
                                <span>{t("automations.quick.openLastSession")}</span>
                              </DropdownMenuItem>
                            )}
                            {(canUpdate || canCreate) && <DropdownMenuSeparator />}
                            {canUpdate && (
                              <DropdownMenuItem onSelect={() => openDetail(auto, "config")}>
                                <Pencil strokeWidth={1.5} />
                                <span>{t("common.edit")}</span>
                              </DropdownMenuItem>
                            )}
                            {canCreate && (
                              <DropdownMenuItem onSelect={() => openDuplicate(auto)}>
                                <Copy strokeWidth={1.5} />
                                <span>{t("automations.duplicateAction")}</span>
                              </DropdownMenuItem>
                            )}
                            {canRemove && <DropdownMenuSeparator />}
                            {canRemove && (
                              <DropdownMenuItem danger onSelect={() => setDeleteTarget(auto)}>
                                <Trash2 strokeWidth={1.5} />
                                <span>{t("common.delete")}</span>
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>

                        {canToggle && (
                          <>
                            <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-[var(--border)]" />
                            <Switch
                              checked={auto.enabled}
                              aria-label={auto.name}
                              onCheckedChange={(checked) => void toggleEnabled(auto.id, checked)}
                            />
                          </>
                        )}

                        <button
                          type="button"
                          tabIndex={-1}
                          aria-hidden="true"
                          onClick={() => openDetail(auto, canUpdate ? "config" : "history")}
                          className="inline-flex size-5 cursor-pointer items-center justify-center text-[var(--fg-subtle)]"
                        >
                          <ChevronRight className="size-3.5" strokeWidth={1.5} />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
              )}

              {completedOnceAutomations.length > 0 && (
                <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                    <button
                      type="button"
                      onClick={() => setCompletedExpanded((prev) => !prev)}
                      aria-expanded={completedExpanded}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-[12.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                    >
                      <ChevronRight
                        className={cn(
                          "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                          completedExpanded && "rotate-90",
                        )}
                        strokeWidth={1.5}
                      />
                      <CheckCircle2
                        className="size-3.5 shrink-0 text-[var(--success)]"
                        strokeWidth={1.5}
                      />
                      <span className="truncate font-medium">
                        {t("automations.completedOnceSection", {
                          count: completedOnceAutomations.length,
                        })}
                      </span>
                      <span className="hidden shrink-0 text-[11.5px] text-[var(--fg-subtle)] sm:inline">
                        · {t("automations.completedOnceRetentionHint")}
                      </span>
                    </button>

                    {canPrune && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pruningCompleted || connectionState !== "connected"}
                        onClick={() => {
                          if (pruningCompleted) return;
                          setPruningCompleted(true);
                          void pruneCompleted({
                            scope: mode,
                            ...(mode === "project" && projectPath ? { project: projectPath } : {}),
                          })
                            .then((res) => {
                              if (res.count > 0) {
                                toast.success(
                                  t("automations.prunedCompletedToast", { count: res.count }),
                                );
                              }
                            })
                            .catch((err) => {
                              toast.error(formatUserError(err, t));
                            })
                            .finally(() => {
                              setPruningCompleted(false);
                            });
                        }}
                      >
                        {t("automations.pruneCompleted")}
                      </Button>
                    )}
                  </div>

                  <div
                    aria-hidden={!completedExpanded}
                    className={cn(
                      "grid transition-[grid-template-rows,opacity] duration-[180ms] ease-[var(--ease)]",
                      completedExpanded
                        ? "grid-rows-[1fr] opacity-100"
                        : "pointer-events-none grid-rows-[0fr] opacity-0 invisible",
                    )}
                  >
                    <div className="overflow-hidden">
                      <ul className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
                        {completedOnceAutomations.map((auto) => {
                          const latestSessionId = auto.lastRun?.sessionIds[0];
                          const isRunningNow =
                            runningIds.includes(auto.id) || auto.lastRun?.status === "running";
                          const completedAtText = auto.state.completedAt
                            ? new Date(auto.state.completedAt).toLocaleString(undefined, {
                                month: "numeric",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })
                            : "";
                          return (
                            <li
                              key={auto.id}
                              className="flex items-center gap-2 pr-3 pl-4 transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                            >
                              <button
                                type="button"
                                onClick={() => openDetail(auto, "history")}
                                className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2.5 text-left"
                              >
                                <StatusDot tone="ok" />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate text-[12.5px] font-medium text-[var(--fg-muted)]">
                                      {auto.name}
                                    </span>
                                    <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-muted)]">
                                      {describeActionBadge(auto.action, t)}
                                    </span>
                                    <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--success)_12%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--success)]">
                                      {t("automations.completedLabel")}
                                    </span>
                                  </div>
                                  <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                                    <span>{describeTrigger(auto.trigger, t)}</span>
                                    {completedAtText && (
                                      <span className="tabular-nums">
                                        ·{" "}
                                        {t("automations.completedAtInline", {
                                          time: completedAtText,
                                        })}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </button>

                              <div className="flex shrink-0 items-center gap-1">
                                {canRun && (
                                  <IconButton
                                    small
                                    label={t("automations.runNow")}
                                    disabled={isRunningNow}
                                    onClick={() => void handleRunNow(auto)}
                                  >
                                    <Play className="size-3.5" strokeWidth={1.5} />
                                  </IconButton>
                                )}
                                {latestSessionId && (
                                  <IconButton
                                    small
                                    label={t("automations.quick.openLastSession")}
                                    onClick={() => onJumpToSession(latestSessionId)}
                                  >
                                    <ExternalLink className="size-3.5" strokeWidth={1.5} />
                                  </IconButton>
                                )}
                                {canRemove && (
                                  <IconButton
                                    small
                                    label={t("common.delete")}
                                    onClick={() => setDeleteTarget(auto)}
                                  >
                                    <Trash2 className="size-3.5" strokeWidth={1.5} />
                                  </IconButton>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Delete Confirmation */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={
          deleteTarget?.metadata?.ownerSessionId
            ? t("automations.reminder.cancelConfirmTitle")
            : t("automations.deleteConfirmTitle")
        }
        description={t(
          deleteTarget?.metadata?.ownerSessionId
            ? "automations.reminder.cancelConfirmDesc"
            : "automations.deleteConfirmDesc",
          {
            name: deleteTarget?.name ?? "",
          },
        )}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        busy={deleting}
        onConfirm={() => {
          if (!deleteTarget || deleting) return;
          const deletedId = deleteTarget.id;
          setDeleting(true);
          void removeAutomation(deletedId).finally(() => {
            setDeleting(false);
            setDeleteTarget(null);
            if (subView.kind === "detail" && subView.automationId === deletedId) {
              setSubView({ kind: "list" });
            }
          });
        }}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      />
    </div>
  );
}
