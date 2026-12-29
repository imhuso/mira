import {
  Blocks,
  BookOpen,
  Brain,
  CalendarClock,
  ChevronLeft,
  FileText,
  Folder,
  FolderInput,
  GitBranch,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserCog,
  Users,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CAPABILITIES_CHANGED_EVENT,
  fetchCapabilitySummary,
  importSkillFolderRpc,
  removeMcpServerRpc,
  setMcpServerEnabledRpc,
  setSkillEnabledRpc,
  trustWorkspaceMcpRpc,
  type CapabilitySummaryView,
  type McpServerItem,
} from "../lib/capabilities-client.ts";
import { cn } from "../lib/cn.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import { PANEL_MOTION_MS } from "./ui/adaptive-panel.tsx";
import { usePresence } from "../lib/use-ui-motion.ts";
import { OpenInControl } from "./OpenInControl.tsx";
import { pickDirectoryPath } from "../lib/worktree-client.ts";
import { useAutomationsStore } from "../store/automations-store.ts";
import { pathKey } from "../store/projects-store.ts";
import {
  useProjectSettingsStore,
  type ProjectConfigTab,
} from "../store/project-settings-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { AddMcpDialog } from "./AddMcpDialog.tsx";
import { AutomationsPanel } from "./automations/AutomationsPanel.tsx";
import { DefaultModelsSettingsTab } from "./DefaultModelsSettingsTab.tsx";
import { MemorySettingsTab } from "./MemorySettingsTab.tsx";
import { ChangeGateSettingsSection } from "./settings/ChangeGateSettingsSection.tsx";
import { RolesSettingsTab } from "./settings/RolesSettingsTab.tsx";
import { TeamSettingsTab } from "./settings/TeamSettingsTab.tsx";
import { ToolsSettingsTab } from "./settings/ToolsSettingsTab.tsx";
import {
  isProjectOwnedMcp,
  McpCard,
  sortMcpServers,
} from "./capabilities/McpCard.tsx";
import { McpDetailView } from "./capabilities/McpDetailView.tsx";
import { useMcpProbeStates } from "./capabilities/mcp-probe-cache.ts";
import {
  ProjectInstructionsSection,
  ProjectWorktreeSection,
} from "./capabilities/ProjectSections.tsx";
import {
  isProjectOwnedSkill,
  SkillCard,
  SkillDetailView,
} from "./capabilities/SkillCard.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { Dialog, DialogHeader } from "./ui/dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { formatUserError } from "../lib/humanize-error.ts";

export function ProjectSettingsModal() {
  const { t } = useTranslation();
  const open = useProjectSettingsStore((s) => s.open);
  const target = useProjectSettingsStore((s) => s.target);
  const activeTab = useProjectSettingsStore((s) => s.activeTab);
  const setActiveTab = useProjectSettingsStore((s) => s.setActiveTab);
  const closeProjectSettings = useProjectSettingsStore(
    (s) => s.closeProjectSettings,
  );
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const allAutomations = useAutomationsStore((s) => s.automations);
  const refreshAutomations = useAutomationsStore((s) => s.refresh);

  const [summary, setSummary] = useState<CapabilitySummaryView | null>(null);
  const [addMcpOpen, setAddMcpOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<McpServerItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [selectedSkillName, setSelectedSkillName] = useState<string | null>(
    null,
  );
  const [selectedMcpName, setSelectedMcpName] = useState<string | null>(null);
  const [inAutomationDetail, setInAutomationDetail] = useState(false);
  const [skillError, setSkillError] = useState<string | null>(null);

  const isOpen = open && target !== null;
  const compact = useLayoutMode() === "compact";
  /**
   * Compact (< 700px) splits project settings into two pages:
   * the full-width category list, then the tapped tab's content. `pushed` slides the content
   * in over the list, `leaving` slides it out over PANEL_MOTION_MS, then becomes `list`.
   */
  const [compactPage, setCompactPage] = useState<
    "list" | "content" | "pushed" | "leaving"
  >("list");
  const compactLeaveTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(compactLeaveTimerRef.current);
    if (isOpen) {
      setCompactPage(useProjectSettingsStore.getState().landOnTab ? "content" : "list");
    }
  }, [isOpen]);
  useEffect(() => () => window.clearTimeout(compactLeaveTimerRef.current), []);
  const showCompactContent = () => {
    window.clearTimeout(compactLeaveTimerRef.current);
    setCompactPage("pushed");
  };
  const showCompactList = () => {
    window.clearTimeout(compactLeaveTimerRef.current);
    setCompactPage("leaving");
    compactLeaveTimerRef.current = window.setTimeout(
      () => setCompactPage("list"),
      PANEL_MOTION_MS,
    );
  };
  const compactContentVisible = compact && compactPage !== "list";
  const { mounted, closing } = usePresence(isOpen, 130);
  const lastTargetRef = useRef(target);
  if (target) {
    lastTargetRef.current = target;
  }
  const effectiveTarget = target ?? (closing ? lastTargetRef.current : null);

  const projectPath = effectiveTarget?.projectPath ?? "";
  const projectName = effectiveTarget?.projectName ?? "";

  const reload = useCallback(async () => {
    if (!open || !connected || !projectPath) return;
    try {
      setSummary(await fetchCapabilitySummary(projectPath));
    } catch {
      // Ignore transient query failure.
    }
  }, [open, connected, projectPath]);

  useEffect(() => {
    setSelectedSkillName(null);
    setSelectedMcpName(null);
    setInAutomationDetail(false);
    setSkillError(null);
    void reload();
    if (open && connected) {
      void refreshAutomations();
    }
  }, [reload, activeTab, open, connected, refreshAutomations]);

  useEffect(() => {
    const handler = () => void reload();
    window.addEventListener(CAPABILITIES_CHANGED_EVENT, handler);
    return () => window.removeEventListener(CAPABILITIES_CHANGED_EVENT, handler);
  }, [reload]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !addMcpOpen &&
        !pendingDelete &&
        !selectedSkillName &&
        !selectedMcpName &&
        !inAutomationDetail
      ) {
        e.preventDefault();
        closeProjectSettings();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    open,
    addMcpOpen,
    pendingDelete,
    selectedSkillName,
    selectedMcpName,
    inAutomationDetail,
    closeProjectSettings,
  ]);

  const mcpSplit = useMemo(() => {
    const all = sortMcpServers(summary?.mcpServers ?? []);
    return {
      projectOwned: all.filter((s) => isProjectOwnedMcp(s)),
      inherited: all.filter((s) => !isProjectOwnedMcp(s)),
    };
  }, [summary]);

  const { getEntry: getMcpProbeEntry } = useMcpProbeStates(
    summary?.mcpServers ?? [],
    projectPath || undefined,
    open && connected && activeTab === "mcp" && Boolean(projectPath),
  );

  const selectedMcp = useMemo(
    () =>
      selectedMcpName
        ? ((summary?.mcpServers ?? []).find((s) => s.name === selectedMcpName) ??
          null)
        : null,
    [summary, selectedMcpName],
  );

  const skillSplit = useMemo(() => {
    const all = summary?.skills ?? [];
    return {
      projectOwned: all.filter((s) => isProjectOwnedSkill(s, projectPath)),
      inherited: all.filter((s) => !isProjectOwnedSkill(s, projectPath)),
    };
  }, [summary, projectPath]);

  if (!mounted || !effectiveTarget) return null;

  const showTrustBanner = Boolean(
    summary?.trust?.required && !summary.trust.trusted,
  );

  const handleImportProjectSkill = async () => {
    setSkillError(null);
    const picked = await pickDirectoryPath();
    if (!picked) return;
    try {
      const imported = await importSkillFolderRpc({
        sourcePath: picked,
        scope: "local",
        cwd: projectPath,
      });
      await reload();
      setSelectedSkillName(imported.name);
    } catch (err) {
      setSkillError(formatUserError(err, t));
    }
  };

  const confirmDeleteMcp = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      const deletedName = pendingDelete.name;
      await removeMcpServerRpc({
        name: deletedName,
        scope: pendingDelete.source === "project" ? "project" : "local",
        cwd: projectPath,
      });
      setPendingDelete(null);
      if (selectedMcpName === deletedName) {
        setSelectedMcpName(null);
      }
    } finally {
      setDeleting(false);
    }
  };

  const navGroups: readonly {
    readonly groupKey: string;
    readonly items: readonly {
      readonly id: ProjectConfigTab;
      readonly label: string;
      readonly icon: typeof Blocks;
      readonly count?: number;
    }[];
  }[] = [
    {
      groupKey: "projectSettings.navGroups.contextAndModels",
      items: [
        {
          id: "instructions",
          label: t("projectSettings.tabs.instructions"),
          icon: FileText,
          count: summary?.contextFiles.length ?? 0,
        },
        {
          id: "defaultModels",
          label: t("projectSettings.tabs.defaultModels"),
          icon: Sparkles,
        },
      ],
    },
    {
      groupKey: "projectSettings.navGroups.agentAndTools",
      items: [
        {
          id: "roles",
          label: t("projectSettings.tabs.roles"),
          icon: UserCog,
        },
        {
          id: "team",
          label: t("projectSettings.tabs.team"),
          icon: Users,
        },
        {
          id: "tools",
          label: t("projectSettings.tabs.tools"),
          icon: Wrench,
        },
        {
          id: "skills",
          label: t("projectSettings.tabs.skills"),
          icon: BookOpen,
          count: skillSplit.projectOwned.length,
        },
        {
          id: "mcp",
          label: t("projectSettings.tabs.mcp"),
          icon: Blocks,
          count: mcpSplit.projectOwned.length,
        },
      ],
    },
    {
      groupKey: "projectSettings.navGroups.runtimeAndWorkspace",
      items: [
        {
          id: "memory",
          label: t("projectSettings.tabs.memory"),
          icon: Brain,
        },
        {
          id: "automation",
          label: t("projectSettings.tabs.automation"),
          icon: CalendarClock,
          count: projectPath
            ? allAutomations.filter(
                (a) =>
                  a.scope.kind === "project" &&
                  pathKey(a.scope.cwd) === pathKey(projectPath),
              ).length
            : 0,
        },
        {
          id: "changeGate",
          label: t("projectSettings.tabs.changeGate"),
          icon: ShieldCheck,
        },
        {
          id: "worktree",
          label: t("projectSettings.tabs.worktree"),
          icon: GitBranch,
        },
      ],
    },
  ];
  const navItems = navGroups.flatMap((g) => g.items);

  const selectedSkill = selectedSkillName
    ? (summary?.skills.find((s) => s.name === selectedSkillName) ?? null)
    : null;

  return (
    <>
      <Dialog
        open={isOpen}
        onClose={() => {
          if (addMcpOpen || pendingDelete || selectedSkillName || inAutomationDetail) {
            return;
          }
          closeProjectSettings();
        }}
        ariaLabel={t("projectSettings.title", { project: projectName })}
        size="auto"
        testId="project-settings-modal"
        className={
          compact
            ? undefined
            : "flex h-[min(700px,calc(100vh-32px))] w-[min(960px,calc(100vw-32px))] flex-row rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface-raised)] shadow-[var(--shadow-pop)]"
        }
      >
        <div
          className={
            compact
              ? "relative min-h-0 flex-1 overflow-hidden bg-[var(--bg)]"
              : "contents"
          }
        >
        {/* Left project navigation (tonal split via --bg-sidebar, no structural border-r).
            Compact: the full-width list page under the content page. */}
        <aside
          data-nav-state={
            compact
              ? compactPage === "list" || compactPage === "leaving"
                ? "top"
                : compactPage === "pushed"
                  ? "under"
                  : "buried"
              : undefined
          }
          inert={compactContentVisible && compactPage !== "leaving" ? true : undefined}
          className={cn(
            "flex flex-col bg-[var(--bg-sidebar)] select-none",
            compact
              ? "ui-nav-page absolute inset-0 pb-[var(--safe-bottom)]"
              : "w-[228px] shrink-0 p-3",
          )}
        >
          {compact && (
            <DialogHeader
              leading={
                <h2 className="truncate text-[15px] font-medium text-[var(--fg)]">
                  {t("projectSettings.title", { project: projectName })}
                </h2>
              }
              onClose={closeProjectSettings}
            />
          )}
          <div className={cn("mb-2 px-2.5 pt-1 pb-2", compact && "mt-2 px-5")}>
            <div className="flex items-center gap-1.5 text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
              <Folder
                className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
              <Tooltip content={projectName}>
                <span className="truncate">{projectName}</span>
              </Tooltip>
            </div>
            <Tooltip content={projectPath}>
              <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--fg-subtle)]">
                {projectPath.replace(/^\/(?:Users|home)\/[^/]+/, "~")}
              </div>
            </Tooltip>
          </div>

          <nav
            className={cn(
              "flex-1 space-y-3 overflow-y-auto pt-0.5",
              compact && "px-3 pb-3",
            )}
          >
            {navGroups.map((group) => (
              <div key={group.groupKey} className="space-y-0.5">
                <div className="px-2.5 pb-0.5 text-[10.5px] font-medium tracking-[0.01em] text-[var(--fg-subtle)]">
                  {t(group.groupKey)}
                </div>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setSelectedSkillName(null);
                        setActiveTab(item.id);
                        if (compact) {
                          showCompactContent();
                        }
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 tracking-[-0.005em] transition-colors duration-[120ms]",
                        compact ? "h-11 text-[14px]" : "h-7.5 text-[12.5px]",
                        active
                          ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                          : "font-normal text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                      )}
                    >
                      <Icon className="size-[15px] shrink-0" strokeWidth={1.5} />
                      <span className="min-w-0 flex-1 truncate text-left">
                        {item.label}
                      </span>
                      {item.count !== undefined && item.count > 0 && (
                        <span className="font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                          {item.count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        </aside>

        {/* Right content area (compact: full-width page pushed over the list) */}
        {(!compact || compactPage !== "list") && (
        <div
          data-nav-state={
            compact ? (compactPage === "leaving" ? "leaving" : "top") : undefined
          }
          data-nav-pushed={compact && compactPage === "pushed" ? "true" : undefined}
          className={cn(
            "flex min-w-0 flex-1 flex-col bg-[var(--bg)]",
            compact && "ui-nav-page absolute inset-0 min-h-0 pb-[var(--safe-bottom)]",
          )}
        >
          {compact ? (
            <DialogHeader
              leading={
                <>
                  <IconButton
                    small
                    label={t("common.back")}
                    onClick={showCompactList}
                    className="touch-target -ml-2"
                  >
                    <ChevronLeft className="size-[18px]" strokeWidth={1.5} />
                  </IconButton>
                  <h2 className="truncate text-[15px] font-medium text-[var(--fg)]">
                    {navItems.find((x) => x.id === activeTab)?.label}
                  </h2>
                </>
              }
              actions={
                projectPath ? (
                  <OpenInControl
                    targetPath={projectPath}
                    targetKind="project"
                    variant="topbar"
                  />
                ) : undefined
              }
              onClose={closeProjectSettings}
            />
          ) : (
          <header className="flex h-11 shrink-0 items-center justify-between px-6">
            <h2 className="text-[14px] font-medium leading-5 tracking-[-0.01em] text-[var(--fg)]">
              {navItems.find((x) => x.id === activeTab)?.label}
            </h2>
            <div className="flex items-center gap-1.5">
              {projectPath && (
                <OpenInControl
                  targetPath={projectPath}
                  targetKind="project"
                  variant="topbar"
                />
              )}
              <IconButton
                label={t("settings.close")}
                shortcut="Esc"
                onClick={closeProjectSettings}
              >
                <X className="size-4" strokeWidth={1.5} />
              </IconButton>
            </div>
          </header>
          )}

          <div
            className={cn(
              "min-h-0 flex-1",
              compact ? "px-4" : "px-6",
              activeTab === "roles"
                ? "flex flex-col overflow-hidden py-3"
                : "overflow-y-auto py-5",
            )}
          >
            {activeTab === "roles" ? (
              <RolesSettingsTab mode="project" projectPath={projectPath} />
            ) : (
              <div className="w-full">
                {activeTab === "mcp" &&
                (selectedMcp ? (
                  <McpDetailView
                    item={selectedMcp}
                    contextMode="project"
                    cwd={projectPath}
                    canDelete={
                      selectedMcp.source === "project" ||
                      selectedMcp.source === "local"
                    }
                    onBack={() => setSelectedMcpName(null)}
                    onToggle={(checked) =>
                      void setMcpServerEnabledRpc({
                        name: selectedMcp.name,
                        enabled: checked,
                        scope: "local",
                        cwd: projectPath,
                      })
                    }
                    onRequestDelete={
                      selectedMcp.source === "project" ||
                      selectedMcp.source === "local"
                        ? () => setPendingDelete(selectedMcp)
                        : undefined
                    }
                  />
                ) : (
                <div className="space-y-6">
                  {showTrustBanner && summary?.trust && (
                    <div className="flex items-center justify-between gap-3 rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface-raised)] p-4">
                      <div className="flex min-w-0 items-start gap-3">
                        <ShieldAlert
                          className="mt-0.5 size-4 shrink-0 text-[var(--warning)]"
                          strokeWidth={1.5}
                        />
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-[var(--fg)]">
                            {t("capabilities.trust.bannerTitle", {
                              servers: summary.trust.untrustedServers.join(", "),
                            })}
                          </div>
                          <div className="mt-0.5 text-[12.5px] text-[var(--fg-muted)]">
                            {t("capabilities.trust.bannerDesc")}
                          </div>
                        </div>
                      </div>
                      <Button
                        variant="primary"
                        size="sm"
                        className="shrink-0"
                        onClick={() => void trustWorkspaceMcpRpc(projectPath)}
                      >
                        {t("capabilities.trust.approve")}
                      </Button>
                    </div>
                  )}

                  <section className="space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
                          {t("projectSettings.mcp.projectSection")}
                        </div>
                        <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                          {t("projectSettings.mcp.projectSectionDesc")}
                        </div>
                      </div>
                      <Button
                        variant={showTrustBanner ? "secondary" : "primary"}
                        size="sm"
                        disabled={!connected}
                        onClick={() => setAddMcpOpen(true)}
                      >
                        <Plus className="size-3.5" strokeWidth={1.75} />
                        <span>{t("projectSettings.mcp.addProjectMcp")}</span>
                      </Button>
                    </div>

                    {mcpSplit.projectOwned.length === 0 ? (
                      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-6 text-center text-[12.5px] text-[var(--fg-subtle)] shadow-[var(--shadow-card)]">
                        {t("projectSettings.mcp.emptyProject")}
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                        {mcpSplit.projectOwned.map((srv) => {
                          const probeEntry = getMcpProbeEntry(srv.name);
                          return (
                            <McpCard
                              key={srv.name}
                              item={srv}
                              contextMode="project"
                              cwd={projectPath}
                              probeResult={probeEntry?.result}
                              probing={probeEntry?.probing}
                              onSelect={() => setSelectedMcpName(srv.name)}
                              onToggle={(checked) =>
                                void setMcpServerEnabledRpc({
                                  name: srv.name,
                                  enabled: checked,
                                  scope: "local",
                                  cwd: projectPath,
                                })
                              }
                            />
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {mcpSplit.inherited.length > 0 && (
                    <section className="space-y-3">
                      <div>
                        <div className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
                          {t("projectSettings.mcp.inheritedSection")}
                        </div>
                        <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                          {t("projectSettings.mcp.inheritedSectionDesc")}
                        </div>
                      </div>
                      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                        {mcpSplit.inherited.map((srv) => {
                          const probeEntry = getMcpProbeEntry(srv.name);
                          return (
                            <McpCard
                              key={srv.name}
                              item={srv}
                              contextMode="project"
                              cwd={projectPath}
                              probeResult={probeEntry?.result}
                              probing={probeEntry?.probing}
                              onSelect={() => setSelectedMcpName(srv.name)}
                              onToggle={(checked) =>
                                void setMcpServerEnabledRpc({
                                  name: srv.name,
                                  enabled: checked,
                                  scope: "local",
                                  cwd: projectPath,
                                })
                              }
                            />
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
                ))}

              {activeTab === "skills" &&
                (selectedSkill ? (
                  <SkillDetailView
                    skill={selectedSkill}
                    cwd={projectPath}
                    onBack={() => setSelectedSkillName(null)}
                    onToggle={(checked) =>
                      void setSkillEnabledRpc({
                        name: selectedSkill.name,
                        enabled: checked,
                        scope: "local",
                        cwd: projectPath,
                      })
                    }
                  />
                ) : (
                  <div className="space-y-6">
                    {skillError && (
                      <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_25%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_5%,transparent)] px-3.5 py-2 text-[12px] text-[var(--danger)]">
                        {skillError}
                      </div>
                    )}

                    <section className="space-y-3">
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
                            {t("projectSettings.skills.projectSection")}
                          </div>
                          <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                            {t("projectSettings.skills.projectSectionDesc")}
                          </div>
                        </div>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!connected}
                          onClick={() => void handleImportProjectSkill()}
                        >
                          <FolderInput className="size-3.5" strokeWidth={1.5} />
                          <span>{t("capabilities.skills.importFolder")}</span>
                        </Button>
                      </div>

                      {skillSplit.projectOwned.length === 0 ? (
                        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-6 text-center text-[12.5px] text-[var(--fg-subtle)] shadow-[var(--shadow-card)]">
                          {t("projectSettings.skills.emptyProject")}
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                          {skillSplit.projectOwned.map((skill) => (
                            <SkillCard
                              key={skill.name}
                              skill={skill}
                              contextMode="project"
                              projectPath={projectPath}
                              onSelect={() => setSelectedSkillName(skill.name)}
                              onToggle={(checked) =>
                                void setSkillEnabledRpc({
                                  name: skill.name,
                                  enabled: checked,
                                  scope: "local",
                                  cwd: projectPath,
                                })
                              }
                            />
                          ))}
                        </div>
                      )}
                    </section>

                    {skillSplit.inherited.length > 0 && (
                      <section className="space-y-3">
                        <div>
                          <div className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
                            {t("projectSettings.skills.inheritedSection")}
                          </div>
                          <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                            {t("projectSettings.skills.inheritedSectionDesc")}
                          </div>
                        </div>
                        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                          {skillSplit.inherited.map((skill) => (
                            <SkillCard
                              key={skill.name}
                              skill={skill}
                              contextMode="project"
                              projectPath={projectPath}
                              onSelect={() => setSelectedSkillName(skill.name)}
                              onToggle={(checked) =>
                                void setSkillEnabledRpc({
                                  name: skill.name,
                                  enabled: checked,
                                  scope: "local",
                                  cwd: projectPath,
                                })
                              }
                            />
                          ))}
                        </div>
                      </section>
                    )}
                  </div>
                ))}

              {activeTab === "defaultModels" && (
                <DefaultModelsSettingsTab
                  mode="project"
                  projectPath={projectPath}
                />
              )}

              {activeTab === "team" && (
                <TeamSettingsTab projectPath={projectPath} projectOnly />
              )}

              {activeTab === "tools" && (
                <ToolsSettingsTab projectPath={projectPath} projectOnly />
              )}

              {activeTab === "memory" && (
                <MemorySettingsTab mode="project" projectPath={projectPath} />
              )}

              {activeTab === "automation" && (
                <AutomationsPanel
                  mode="project"
                  projectPath={projectPath}
                  projectName={projectName}
                  onSubViewChange={setInAutomationDetail}
                  onJumpToSession={(sid) => {
                    closeProjectSettings();
                    useSessionStore.getState().selectSession(sid);
                  }}
                />
              )}

              {activeTab === "instructions" && (
                <ProjectInstructionsSection projectPath={projectPath} />
              )}

              {activeTab === "changeGate" && (
                <ChangeGateSettingsSection projectPath={projectPath} />
              )}

              {activeTab === "worktree" && (
                <ProjectWorktreeSection
                  projectName={projectName}
                  projectPath={projectPath}
                />
              )}
              </div>
            )}
          </div>
        </div>
        )}
        </div>
      </Dialog>

      <AddMcpDialog
        open={addMcpOpen}
        mode="project"
        projectName={projectName}
        projectPath={projectPath}
        onClose={() => setAddMcpOpen(false)}
        onAdded={() => void reload()}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("capabilities.mcp.confirmRemoveTitle")}
        description={t("capabilities.mcp.confirmRemoveDesc", {
          name: pendingDelete?.name ?? "",
        })}
        confirmLabel={t("capabilities.mcp.confirmRemoveButton")}
        cancelLabel={t("capabilities.addDialog.cancel")}
        busy={deleting}
        onConfirm={() => void confirmDeleteMcp()}
        onCancel={() => setPendingDelete(null)}
      />
    </>
  );
}
