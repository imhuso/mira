import type { StatusItem, StatusProgressSegmentTone } from "@mira/ui-api";
import {
  Activity,
  ArrowUpDown,
  BatteryMedium,
  ChevronRight,
  Coins,
  Cpu,
  Database,
  FileDiff,
  Gauge,
  GitBranch,
  GitFork,
  GitPullRequest,
  Globe,
  ImageOff,
  Info,
  Layers,
  Minimize2,
  Moon,
  PieChart,
  Plug,
  Puzzle,
  Scissors,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Timer,
  Users,
  Wrench,
  Zap,
} from "lucide-react";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { requestOpenInspectorTab } from "../lib/app-navigator.ts";
import { cn } from "../lib/cn.ts";
import { requestOpenDiff } from "../lib/diff-parser.ts";
import { openExternalUrl } from "../lib/project-actions.ts";
import { computeStatusLineLayout } from "../lib/status-line-layout.ts";
import { formatStatusItemTooltip } from "../lib/status-line-tooltip.ts";
import {
  resolveTeamModeSource,
  useAgentHubStore,
} from "../store/agent-hub-store.ts";
import { useAgentSummary } from "./agent-hub/AgentQueueDetails.tsx";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { useStatusStore } from "../store/status-store.ts";
import {
  BranchPickerPopoverContent,
  WorktreePopoverContent,
} from "./BranchChip.tsx";
import { StatusLineConfigurator } from "./StatusLineConfigurator.tsx";
import {
  InlineUsageMeter,
  StatusUsagePopover,
} from "./StatusUsagePopover.tsx";
import { CacheHitRing } from "./status-line/CacheHitRing.tsx";
import { StatusJobsPopover } from "./status-line/StatusJobsPopover.tsx";
import {
  CacheTooltipContent,
  ContextTooltipContent,
  GitChangesTooltipContent,
  TokensTooltipContent,
} from "./status-line/StatusRichTooltips.tsx";
import {
  StatusOverflowTimeValue,
  StatusTimeItem,
} from "./status-line/StatusTimeItem.tsx";
import {
  formatStatusItemInlineText,
  parseCacheStatusDisplay,
  parseGitStatusDisplay,
  parseTokensStatusDisplay,
} from "./status-line/status-line-display.ts";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Switch } from "./ui/switch.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

export interface StatusLineProps {
  readonly sessionId: string | null;
  readonly cwdPath: string;
  readonly isEmpty: boolean;
}

const ITEM_LABEL_KEYS: Readonly<Record<string, string>> = {
  "git.branch": "settings.general.statusItemGitBranch",
  "git.pr": "settings.general.statusItemGitPr",
  "runtime.current": "settings.general.statusItemRuntime",
  "team.agents": "settings.general.statusItemTeamAgents",
  "team.mode": "settings.general.statusItemTeamMode",
  "bash.jobs": "settings.general.statusItemBashJobs",
  "session.context": "settings.general.statusItemContext",
  "session.usage": "settings.general.statusItemUsage",
  "session.tokens": "settings.general.statusItemTokens",
  "session.cache": "settings.general.statusItemCache",
  "session.cost": "settings.general.statusItemCost",
  "session.time": "settings.general.statusItemTime",
};

function renderStatusIcon(icon: string | undefined, itemId: string) {
  const name = icon ?? itemId;
  const cls = "size-3 shrink-0";
  switch (name) {
    case "git-fork":
      return <GitFork className={cls} strokeWidth={1.5} />;
    case "git-branch":
    case "git.branch":
      return <GitBranch className={cls} strokeWidth={1.5} />;
    case "git-pull-request":
    case "git.pr":
      return <GitPullRequest className={cls} strokeWidth={1.5} />;
    case "cpu":
    case "runtime.current":
      return <Cpu className={cls} strokeWidth={1.5} />;
    case "gauge":
    case "session.context":
      return <Gauge className={cls} strokeWidth={1.5} />;
    case "battery":
    case "session.usage":
      return <BatteryMedium className={cls} strokeWidth={1.5} />;
    case "arrow-up-down":
    case "session.tokens":
      return <ArrowUpDown className={cls} strokeWidth={1.5} />;
    case "zap":
    case "session.cache":
      return <Zap className={cls} strokeWidth={1.5} />;
    case "coins":
    case "session.cost":
      return <Coins className={cls} strokeWidth={1.5} />;
    case "clock":
    case "session.time":
      return <Timer className={cls} strokeWidth={1.5} />;
    case "users":
    case "team.agents":
      return <Users className={cls} strokeWidth={1.5} />;
    case "layers":
    case "team.mode":
      return <Layers className={cls} strokeWidth={1.5} />;
    case "moon":
      return <Moon className={cls} strokeWidth={1.5} />;
    case "activity":
      return <Activity className={cls} strokeWidth={1.5} />;
    case "database":
      return <Database className={cls} strokeWidth={1.5} />;
    case "globe":
      return <Globe className={cls} strokeWidth={1.5} />;
    case "plug":
      return <Plug className={cls} strokeWidth={1.5} />;
    case "puzzle":
      return <Puzzle className={cls} strokeWidth={1.5} />;
    case "shield":
      return <Shield className={cls} strokeWidth={1.5} />;
    case "terminal":
    case "bash.jobs":
      return <Terminal className={cls} strokeWidth={1.5} />;
    case "wrench":
      return <Wrench className={cls} strokeWidth={1.5} />;
    case "sparkles":
      return <Sparkles className={cls} strokeWidth={1.5} />;
    default:
      return itemId.includes(".") &&
        !itemId.startsWith("session.") &&
        !itemId.startsWith("git.") &&
        !itemId.startsWith("runtime.") &&
        !itemId.startsWith("team.") &&
        !itemId.startsWith("bash.") &&
        !itemId.startsWith("workspace.") ? (
        <Puzzle className={cls} strokeWidth={1.5} />
      ) : (
        <Info className={cls} strokeWidth={1.5} />
      );
  }
}

function toneTextClass(tone: StatusItem["tone"]): string {
  if (tone === "danger") return "text-[var(--danger)]";
  if (tone === "warning") return "text-[var(--warning)]";
  return "text-[var(--fg-subtle)]";
}

function toneBarClass(tone: StatusItem["tone"]): string {
  if (tone === "danger") return "bg-[var(--danger)]/75";
  if (tone === "warning") return "bg-[var(--warning)]/80";
  return "bg-[color-mix(in_srgb,var(--fg-subtle)_42%,transparent)]";
}

function inlineContextSegmentClass(
  segTone: StatusProgressSegmentTone,
  alertTone: StatusItem["tone"],
): string {
  if (alertTone === "danger") return "bg-[var(--danger)]/75";
  if (alertTone === "warning") return "bg-[var(--warning)]/80";
  switch (segTone) {
    case "system":
      return "bg-[color-mix(in_srgb,var(--fg-subtle)_52%,transparent)]";
    case "tools":
      return "bg-[color-mix(in_srgb,var(--fg-subtle)_42%,transparent)]";
    case "files":
      return "bg-[color-mix(in_srgb,var(--fg-subtle)_34%,transparent)]";
    case "toolResults":
      return "bg-[color-mix(in_srgb,var(--fg-subtle)_27%,transparent)]";
    case "conversation":
      return "bg-[color-mix(in_srgb,var(--fg-subtle)_21%,transparent)]";
  }
}

function StatusBranchMenu({
  item,
  cwdPath,
  compactBranch,
}: {
  readonly item: StatusItem;
  readonly cwdPath: string;
  readonly compactBranch: boolean;
}) {
  const { t } = useTranslation();
  const [branchOpen, setBranchOpen] = useState(false);
  const [wtOpen, setWtOpen] = useState(false);

  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const pendingWorktreeMode = useSessionStore((s) => s.pendingWorktreeMode);

  const worktreeState = activeSession?.worktree;
  const isWorktreeIsolated = Boolean(worktreeState?.path);
  const isWorktreeActive = Boolean(
    worktreeState?.enabled ||
      isWorktreeIsolated ||
      (!activeSession && pendingWorktreeMode) ||
      item.icon === "git-fork",
  );

  const parsedGit = useMemo(
    () => parseGitStatusDisplay(item.text, item.icon),
    [item.text, item.icon],
  );
  const hasDirty = parsedGit.dirtyTotal > 0 || parsedGit.hasGenericDirty;

  const branchTooltip = useMemo(() => {
    const parts = [parsedGit.branchName, ...parsedGit.syncTokens];
    return parts.join(" · ");
  }, [parsedGit.branchName, parsedGit.syncTokens]);

  const dirtyInlineLabel =
    parsedGit.dirtyTotal > 0
      ? t("statusLine.inline.gitChangesCount", {
          count: parsedGit.dirtyTotal,
        })
      : t("statusLine.inline.gitChangesGeneric");

  const wtTooltip = isWorktreeActive
    ? worktreeState?.path
      ? `${t("branchChip.worktreeActiveTitle")} · ${worktreeState.path}`
      : t("branchChip.worktreePendingTitle")
    : t("branchChip.newWorktree");

  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      <Popover open={branchOpen} onOpenChange={setBranchOpen}>
        <Tooltip content={branchTooltip} side="top">
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t("statusLine.branchMenuLabel")}
              className={cn(
                "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] tabular-nums transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
                toneTextClass(item.tone),
              )}
            >
              <GitBranch className="size-3 shrink-0" strokeWidth={1.5} />
              <span
                className={cn(
                  "min-w-0 truncate",
                  compactBranch ? "max-w-[84px]" : "max-w-[128px]",
                )}
              >
                {parsedGit.branchName}
              </span>
              {parsedGit.syncTokens.map((tok) => (
                <span key={tok} className="shrink-0 opacity-80">
                  {tok}
                </span>
              ))}
            </button>
          </PopoverTrigger>
        </Tooltip>
        <BranchPickerPopoverContent
          open={branchOpen}
          onClose={() => setBranchOpen(false)}
          cwdPath={cwdPath}
          fallbackBranch={parsedGit.branchName}
          sideOffset={8}
        />
      </Popover>

      {isWorktreeActive && (
        <span
          aria-hidden="true"
          className="px-0.5 text-[var(--fg-subtle)]/40"
        >
          ·
        </span>
      )}

      <Popover open={wtOpen} onOpenChange={setWtOpen}>
        <Tooltip content={wtTooltip} side="top">
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="status-worktree-trigger"
              aria-label={wtTooltip}
              className={cn(
                "inline-flex h-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[11.5px] leading-[22px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
                isWorktreeActive ? "gap-1 px-1.5" : "w-[22px]",
              )}
            >
              <GitFork className="size-3 shrink-0" strokeWidth={1.5} />
              {isWorktreeActive && (
                <>
                  <span>Worktree</span>
                  {isWorktreeIsolated ? (
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-[var(--success)]/85"
                    />
                  ) : (
                    <span className="text-[10.5px] opacity-65">
                      {t("branchChip.worktreeStatusPending")}
                    </span>
                  )}
                </>
              )}
            </button>
          </PopoverTrigger>
        </Tooltip>
        <WorktreePopoverContent
          open={wtOpen}
          onClose={() => setWtOpen(false)}
          cwdPath={cwdPath}
          sideOffset={8}
        />
      </Popover>

      {hasDirty && (
        <>
          <span
            aria-hidden="true"
            className="px-0.5 text-[var(--fg-subtle)]/40"
          >
            ·
          </span>
          <Tooltip
            rich
            content={<GitChangesTooltipContent git={parsedGit} />}
            side="top"
          >
            <button
              type="button"
              data-testid="status-git-dirty-trigger"
              aria-label={dirtyInlineLabel}
              onClick={() => requestOpenDiff()}
              className="inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] text-[var(--fg-subtle)] tabular-nums transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]"
            >
              <FileDiff className="size-3 shrink-0" strokeWidth={1.5} />
              <span>{dirtyInlineLabel}</span>
            </button>
          </Tooltip>
        </>
      )}
    </span>
  );
}

function StatusTeamModeMenu({
  item,
  sessionId,
  cwdPath,
}: {
  readonly item: StatusItem;
  readonly sessionId: string | null;
  readonly cwdPath: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const teamModeState = useAgentHubStore((s) =>
    sessionId ? s.teamModeBySession[sessionId] : undefined,
  );
  const agentSummary = useAgentSummary();
  const refreshAll = useAgentHubStore((s) => s.refreshAll);
  const setTeamMode = useAgentHubStore((s) => s.setTeamMode);
  const setTeamGuard = useAgentHubStore((s) => s.setTeamGuard);
  const openHub = useAgentHubStore((s) => s.openHub);
  const fetchSnapshot = useStatusStore((s) => s.fetchSnapshot);

  useEffect(() => {
    if (!open || !sessionId) return;
    void refreshAll(sessionId, cwdPath);
  }, [open, sessionId, cwdPath, refreshAll]);

  const fallbackOn =
    (item.text.includes("团队") &&
      item.text !== "主控边界" &&
      !item.text.startsWith("团队关")) ||
    /\bon\b/i.test(item.text);
  const fallbackGuardOn = Boolean(
    item.tooltip?.includes("边界开") || item.text === "主控边界",
  );

  const isOn = teamModeState ? teamModeState.mode === "on" : fallbackOn;
  const guardEnabled = teamModeState
    ? teamModeState.guardEnabled
    : fallbackGuardOn;

  const handleToggleMode = async (nextOn: boolean) => {
    if (!sessionId || saving) return;
    setSaving(true);
    try {
      await setTeamMode(sessionId, nextOn ? "on" : "off", cwdPath);
      await Promise.all([
        refreshAll(sessionId, cwdPath),
        fetchSnapshot(sessionId),
      ]);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleGuard = async (nextGuard: boolean) => {
    if (!sessionId || saving) return;
    setSaving(true);
    try {
      await setTeamGuard(sessionId, nextGuard, cwdPath);
      await Promise.all([
        refreshAll(sessionId, cwdPath),
        fetchSnapshot(sessionId),
      ]);
    } finally {
      setSaving(false);
    }
  };

  const displayText = formatStatusItemInlineText(item, t);
  const tooltipText = formatStatusItemTooltip(item, t) ?? displayText;

  const trigger = (
    <PopoverTrigger asChild>
      <button
        type="button"
        aria-label={tooltipText}
        className={cn(
          "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] tabular-nums whitespace-nowrap transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
          toneTextClass(item.tone),
        )}
      >
        {renderStatusIcon(item.icon, item.id)}
        <span className="max-w-[144px] truncate">{displayText}</span>
      </button>
    </PopoverTrigger>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={tooltipText} side="top">
        {trigger}
      </Tooltip>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-[276px] overflow-hidden p-0"
      >
        <div className="flex h-8 items-center justify-between gap-1.5 px-2.5 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          <span className="inline-flex items-center gap-1.5">
            <Layers className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span>{t("statusLine.teamMenu.title")}</span>
          </span>
          {isOn && (
            <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
              {t(`agentHub.teamSource.${resolveTeamModeSource(teamModeState)}`)}
            </span>
          )}
        </div>

        <div className="space-y-2.5 border-t border-[var(--border)] px-2.5 py-2.5">
          <div className="flex items-start justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium text-[var(--fg)]">
                {t("statusLine.teamMenu.enabledLabel")}
              </div>
              <div className="mt-0.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
                {t("statusLine.teamMenu.enabledDesc")}
              </div>
            </div>
            <Switch
              size="sm"
              checked={isOn}
              disabled={!sessionId || saving}
              onCheckedChange={(checked) => void handleToggleMode(checked)}
            />
          </div>

          <div className="flex items-start justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[12px] font-medium text-[var(--fg)]">
                {t("statusLine.teamMenu.guardLabel")}
              </div>
              <div className="mt-0.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
                {t("statusLine.teamMenu.guardDesc")}
              </div>
            </div>
            <Switch
              size="sm"
              checked={guardEnabled}
              disabled={!sessionId || saving}
              onCheckedChange={(checked) => void handleToggleGuard(checked)}
            />
          </div>
        </div>

        <div className="border-t border-[var(--border)] p-1">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              openHub();
            }}
            className="flex h-7.5 w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 text-[12px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <span className="flex items-center gap-1.5">
              <Users className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>{t("statusLine.teamMenu.openMonitor")}</span>
            </span>
            <span className="flex items-center gap-1">
              {agentSummary && (
                <span className="rounded-full bg-[var(--selected)] px-1.5 py-0.5 text-[10.5px] font-medium leading-3 text-[var(--fg)] tabular-nums">
                  {agentSummary}
                </span>
              )}
              <ChevronRight className="size-3 shrink-0 text-[var(--fg-subtle)]" />
            </span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function isStatusItemInteractive(item: StatusItem): boolean {
  if (
    item.id === "git.branch" ||
    item.id === "git.pr" ||
    item.id === "runtime.current" ||
    item.id === "team.agents" ||
    item.id === "team.mode" ||
    item.id === "bash.jobs" ||
    item.id === "session.usage" ||
    item.id === "session.tokens" ||
    item.id === "session.cache" ||
    item.id === "session.cost" ||
    item.id === "session.time"
  ) {
    return true;
  }
  return Boolean(item.command);
}

function StatusOverflowPopover({
  items,
  sessionId,
  snapshotUpdatedAt,
  onActivateItem,
}: {
  readonly items: readonly StatusItem[];
  readonly sessionId: string | null;
  readonly snapshotUpdatedAt?: number;
  readonly onActivateItem: (item: StatusItem) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const usageDisplay = useStatusStore((s) => s.usageDisplay);

  if (items.length === 0) return null;

  const hasDanger = items.some((it) => it.tone === "danger");
  const hasWarning = !hasDanger && items.some((it) => it.tone === "warning");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip
        content={t("statusLine.overflowTooltip", { count: items.length })}
        side="top"
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="status-line-overflow-trigger"
            aria-label={t("statusLine.overflowLabel", { count: items.length })}
            className={cn(
              "inline-flex h-[22px] shrink-0 cursor-pointer items-center rounded-[6px] px-1.5 text-[11px] font-medium leading-[22px] tabular-nums transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg)]",
              hasDanger
                ? "text-[var(--danger)]"
                : hasWarning
                  ? "text-[var(--warning)]"
                  : "text-[var(--fg-subtle)]",
            )}
          >
            +{items.length}
          </button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        className="w-[292px] p-1.5"
      >
        <div className="px-2 py-1 text-[11px] font-medium text-[var(--fg-subtle)]">
          {t("statusLine.overflowTitle")}
        </div>
        <div className="divide-y divide-[var(--border)]/60">
          {items.map((item) => {
            const labelKey = ITEM_LABEL_KEYS[item.id];
            const label = labelKey ? t(labelKey) : undefined;
            const isActionable = isStatusItemInteractive(item);

            const renderValueNode = () => {
              if (item.id === "session.cache") {
                const parsed = parseCacheStatusDisplay(item);
                return (
                  <span className="inline-flex items-center gap-1.5">
                    <CacheHitRing ratio={parsed.ratio} size={13} />
                    <span>{parsed.pct}%</span>
                  </span>
                );
              }
              if (item.id === "session.usage") {
                return (
                  <InlineUsageMeter
                    text={item.text}
                    usageDisplay={usageDisplay}
                  />
                );
              }
              if (item.id === "session.tokens") {
                const parsed = parseTokensStatusDisplay(item);
                return (
                  <span className="inline-flex items-center gap-1.5">
                    <span>
                      <span className="opacity-60">↑</span>
                      {parsed.inLabel}
                    </span>
                    <span>
                      <span className="opacity-60">↓</span>
                      {parsed.outLabel}
                    </span>
                  </span>
                );
              }
              if (item.id === "session.time") {
                return (
                  <StatusOverflowTimeValue
                    item={item}
                    sessionId={sessionId}
                    snapshotUpdatedAt={snapshotUpdatedAt}
                  />
                );
              }
              return formatStatusItemInlineText(item, t);
            };

            const rowContent = (
              <>
                <span className="flex min-w-0 items-center gap-2 text-[var(--fg-muted)]">
                  <span className={toneTextClass(item.tone)}>
                    {item.id === "session.cache" ? (
                      <CacheHitRing
                        ratio={parseCacheStatusDisplay(item).ratio}
                        size={12}
                      />
                    ) : (
                      renderStatusIcon(item.icon, item.id)
                    )}
                  </span>
                  {label && (
                    <span className="shrink-0 text-[12px] text-[var(--fg-subtle)]">
                      {label}
                    </span>
                  )}
                </span>
                <span
                  className={cn(
                    "min-w-0 truncate text-right text-[12px] font-medium tabular-nums",
                    item.tone === "danger"
                      ? "text-[var(--danger)]"
                      : item.tone === "warning"
                        ? "text-[var(--warning)]"
                        : "text-[var(--fg)]",
                  )}
                >
                  {item.id === "session.cache"
                    ? `${parseCacheStatusDisplay(item).pct}%`
                    : renderValueNode()}
                </span>
              </>
            );

            const rowClass =
              "flex min-h-7 w-full items-center justify-between gap-3 rounded-[6px] px-2 py-1 text-left transition-colors duration-[120ms]";

            const tooltipText = formatStatusItemTooltip(item, t);
            if (tooltipText) {
              return (
                <Tooltip key={item.id} content={tooltipText} side="left">
                  <div>
                    {isActionable ? (
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          onActivateItem(item);
                        }}
                        className={cn(
                          rowClass,
                          "cursor-pointer hover:bg-[var(--hover)]",
                        )}
                      >
                        {rowContent}
                      </button>
                    ) : (
                      <div className={rowClass}>{rowContent}</div>
                    )}
                  </div>
                </Tooltip>
              );
            }

            return isActionable ? (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setOpen(false);
                  onActivateItem(item);
                }}
                className={cn(
                  rowClass,
                  "cursor-pointer hover:bg-[var(--hover)]",
                )}
              >
                {rowContent}
              </button>
            ) : (
              <div key={item.id} className={rowClass}>
                {rowContent}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function StatusPresetPopover() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const preset = useStatusStore((s) => s.preset);

  const presetLabelKey =
    preset === "minimal"
      ? "statusLine.presetMinimal"
      : preset === "full"
        ? "statusLine.presetFull"
        : preset === "custom"
          ? "statusLine.presetCustom"
          : "statusLine.presetDefault";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip
        content={t("statusLine.configureTooltip", {
          preset: t(presetLabelKey),
        })}
        side="top"
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="status-line-preset-trigger"
            aria-label={t("statusLine.configureLabel")}
            className="inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]"
          >
            <SlidersHorizontal className="size-3 shrink-0" strokeWidth={1.5} />
          </button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        className="w-[356px] p-3"
      >
        <StatusLineConfigurator compact />
      </PopoverContent>
    </Popover>
  );
}

/**
 * Session status line displayed directly beneath the composer card once a
 * conversation starts.
 * Three-zone layout: left environment/status, centered multi-segment context
 * progress bar, right graphical telemetry/usage + overflow `+N` popover & preset trigger.
 */
export const StatusLine = memo(function StatusLine({
  sessionId,
  cwdPath,
  isEmpty,
}: StatusLineProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(840);
  const [compacting, setCompacting] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [overflowUsageOpen, setOverflowUsageOpen] = useState(false);
  const [overflowJobsOpen, setOverflowJobsOpen] = useState(false);

  const connectionState = useSessionStore((s) => s.connectionState);
  const globalRuntimeId = useSessionStore((s) => s.runtimeId);
  const activeSession = useSessionStore((s) =>
    sessionId ? s.sessionsById[sessionId] : undefined,
  );
  const enabled = useStatusStore((s) => s.enabled);
  const snapshot = useStatusStore((s) =>
    sessionId ? s.snapshotsBySession[sessionId] : undefined,
  );
  const fetchSnapshot = useStatusStore((s) => s.fetchSnapshot);
  const fetchConfig = useStatusStore((s) => s.fetchConfig);
  const openHub = useAgentHubStore((s) => s.openHub);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const isRealSession = Boolean(sessionId && !isDraftSessionId(sessionId));

  useEffect(() => {
    if (!enabled) return;
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        setWidth(entry.contentRect.width);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [enabled]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    void fetchConfig();
  }, [connectionState, fetchConfig]);

  useEffect(() => {
    if (isEmpty || !isRealSession || !sessionId) return;
    if (connectionState !== "connected" && !import.meta.env.DEV) return;
    void fetchSnapshot(sessionId);

    const onFocus = () => {
      void fetchSnapshot(sessionId);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [isEmpty, isRealSession, sessionId, connectionState, fetchSnapshot]);

  const headerShowsRuntimeBadge = Boolean(
    activeSession?.runtimeId &&
      globalRuntimeId &&
      activeSession.runtimeId !== globalRuntimeId,
  );

  const {
    leftItems,
    centerItems,
    rightItems,
    overflowItems,
    hideContextBar,
    compactBranch,
  } = useMemo(
    () =>
      computeStatusLineLayout({
        items: snapshot?.items ?? [],
        containerWidth: width,
        headerShowsRuntimeBadge,
      }),
    [snapshot, width, headerShowsRuntimeBadge],
  );

  const overflowUsageItem = useMemo(
    () => overflowItems.find((it) => it.id === "session.usage"),
    [overflowItems],
  );

  const overflowJobsItem = useMemo(
    () => overflowItems.find((it) => it.id === "bash.jobs"),
    [overflowItems],
  );

  if (!enabled) {
    return null;
  }

  // Reserve exact 22px height during empty state to guarantee zero jump on first send.
  if (isEmpty || !isRealSession || !sessionId) {
    return (
      <div
        ref={containerRef}
        className="mt-1.5 h-[22px] w-full shrink-0"
        aria-hidden="true"
      />
    );
  }

  const handleShake = async (target: "all" | "images") => {
    if (!sessionId || compacting) return;
    setContextMenuOpen(false);
    setCompacting(true);
    try {
      await useSessionStore.getState().shakeActiveSession(target);
      await fetchSnapshot(sessionId);
    } finally {
      setCompacting(false);
    }
  };

  const handleCompact = async () => {
    if (!sessionId || compacting) return;
    setContextMenuOpen(false);
    setCompacting(true);
    try {
      await useSessionStore.getState().compactActiveSession();
      await fetchSnapshot(sessionId);
    } finally {
      setCompacting(false);
    }
  };

  const handleItemClick = (item: StatusItem) => {
    if (item.id === "team.agents") {
      openHub(item.tone === "warning" ? "attention" : undefined);
      return;
    }
    if (item.id === "team.mode") {
      openHub();
      return;
    }
    if (item.id === "runtime.current") {
      openSettings("runtime");
      return;
    }
    if (
      item.id === "session.tokens" ||
      item.id === "session.cache" ||
      item.id === "session.cost" ||
      item.id === "session.time"
    ) {
      requestOpenInspectorTab("overview");
      return;
    }
    if (item.id === "bash.jobs") {
      setOverflowJobsOpen(true);
      return;
    }
    if (item.id === "session.usage") {
      setOverflowUsageOpen(true);
      return;
    }
    if (item.id === "git.branch") {
      requestOpenDiff();
      return;
    }
    if (!item.command) return;
    if (item.id === "session.context" && item.command.id === "session.compact") {
      void handleCompact();
      return;
    }
    if (item.command.id === "ui.openExternal") {
      const url = (item.command.input as { url?: unknown } | undefined)?.url;
      if (typeof url === "string" && url.trim()) {
        openExternalUrl(url.trim());
        return;
      }
    }
    void getCoreClient()
      .dispatch({
        name: item.command.id,
        payload: item.command.input ?? {},
      })
      .catch(() => {});
  };

  const renderContextItem = (item: StatusItem) => {
    const hasMenu = Boolean(item.menu && item.menu.length > 0);
    const isClickable = Boolean(item.command || hasMenu);
    const segments = item.segments;
    const hasSegments = Boolean(segments && segments.length > 0);
    const fallbackPct = Math.max(
      0,
      Math.min(100, Math.round((item.progress ?? 0) * 100)),
    );

    const meterContent = !hideContextBar ? (
      <>
        <span
          aria-hidden="true"
          data-testid="status-context-bar"
          className="inline-flex h-[3px] min-w-[40px] flex-1 items-center gap-[1px] overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] transition-colors duration-[120ms] group-hover/ctx:bg-[color-mix(in_srgb,var(--fg)_10%,transparent)]"
        >
          {hasSegments ? (
            segments!.map((seg) => {
              const pct = Math.max(0, Math.min(100, seg.ratio * 100));
              return (
                <span
                  key={seg.id}
                  data-segment-tone={seg.tone}
                  className={cn(
                    "h-full min-w-[2px] transition-[width] duration-[180ms] first:rounded-l-full last:rounded-r-full",
                    inlineContextSegmentClass(seg.tone, item.tone),
                  )}
                  style={{ width: `${pct}%` }}
                />
              );
            })
          ) : (
            fallbackPct > 0 && (
              <span
                className={cn(
                  "h-full rounded-full transition-[width] duration-[180ms]",
                  toneBarClass(item.tone),
                )}
                style={{ width: `${fallbackPct}%` }}
              />
            )
          )}
        </span>
        <span
          className={cn(
            "shrink-0 text-[10.5px] leading-none tabular-nums transition-colors duration-[120ms]",
            item.tone === "danger"
              ? "font-medium text-[var(--danger)]"
              : item.tone === "warning"
                ? "font-medium text-[var(--warning)]"
                : "text-[var(--fg-subtle)]/75 group-hover/ctx:text-[var(--fg-muted)]",
          )}
        >
          {item.text}
        </span>
      </>
    ) : (
      <>
        <PieChart className="size-3 shrink-0" strokeWidth={1.5} />
        <span className="shrink-0">{item.text}</span>
      </>
    );

    const cls = cn(
      "group/ctx inline-flex h-[22px] w-full min-w-0 flex-1 items-center justify-center gap-2 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] tabular-nums whitespace-nowrap",
      toneTextClass(item.tone),
      isClickable &&
        "cursor-pointer transition-colors duration-[120ms] hover:bg-[var(--control-bg)]",
    );

    const menuEntryIcon = (entryId: string) => {
      if (entryId === "shake") {
        return <Scissors className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />;
      }
      if (entryId === "shake.images") {
        return <ImageOff className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />;
      }
      return <Minimize2 className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />;
    };

    if (hasMenu && item.menu) {
      return (
        <Popover
          key={item.id}
          open={contextMenuOpen}
          onOpenChange={setContextMenuOpen}
        >
          <Tooltip rich content={<ContextTooltipContent item={item} />} side="top">
            <PopoverTrigger asChild>
              <button
                type="button"
                className={cls}
                aria-label={item.tooltip ?? item.text}
              >
                {meterContent}
              </button>
            </PopoverTrigger>
          </Tooltip>
          <PopoverContent
            align="center"
            side="top"
            sideOffset={6}
            className="w-[244px] p-1"
          >
            <div className="flex flex-col gap-0.5">
              {item.menu.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  disabled={compacting}
                  onClick={() => {
                    if (entry.command.id === "session.shake") {
                      const target =
                        (
                          entry.command.input as
                            | { target?: "all" | "images" }
                            | undefined
                        )?.target === "images"
                          ? "images"
                          : "all";
                      void handleShake(target);
                    } else if (entry.command.id === "session.compact") {
                      void handleCompact();
                    } else {
                      setContextMenuOpen(false);
                      void getCoreClient()
                        .dispatch({
                          name: entry.command.id,
                          payload: entry.command.input ?? {},
                        })
                        .catch(() => {});
                    }
                  }}
                  className="ui-row flex w-full cursor-pointer items-start gap-2 rounded-[7px] px-2 py-1.5 text-left transition-colors duration-[120ms] disabled:opacity-50"
                >
                  <span className="mt-0.5">{menuEntryIcon(entry.id)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium leading-[17px] text-[var(--fg)]">
                      {entry.id === "shake"
                        ? t("statusLine.contextMenu.shake")
                        : entry.id === "shake.images"
                          ? t("statusLine.contextMenu.shakeImages")
                          : entry.id === "compact"
                            ? t("statusLine.contextMenu.compact")
                            : entry.label}
                    </span>
                    {entry.description && (
                      <span className="block text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                        {entry.id === "shake"
                          ? t("statusLine.contextMenu.shakeDesc")
                          : entry.id === "shake.images"
                            ? t("statusLine.contextMenu.shakeImagesDesc")
                            : entry.id === "compact"
                              ? t("statusLine.contextMenu.compactDesc")
                              : entry.description}
                      </span>
                    )}
                  </span>
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      );
    }

    const el = isClickable ? (
      <button
        type="button"
        onClick={() => handleItemClick(item)}
        className={cls}
        aria-label={item.tooltip ?? item.text}
      >
        {meterContent}
      </button>
    ) : (
      <span className={cls}>{meterContent}</span>
    );

    return (
      <Tooltip
        key={item.id}
        rich
        content={<ContextTooltipContent item={item} />}
        side="top"
      >
        {el}
      </Tooltip>
    );
  };

  const renderItem = (item: StatusItem) => {
    if (item.id === "session.context") {
      return renderContextItem(item);
    }
    if (item.id === "git.branch" && item.command) {
      return (
        <StatusBranchMenu
          key={item.id}
          item={item}
          cwdPath={cwdPath}
          compactBranch={compactBranch}
        />
      );
    }
    if (item.id === "team.mode") {
      return (
        <StatusTeamModeMenu
          key={item.id}
          item={item}
          sessionId={sessionId}
          cwdPath={cwdPath}
        />
      );
    }
    if (item.id === "bash.jobs") {
      return (
        <StatusJobsPopover
          key={item.id}
          item={item}
          sessionId={sessionId}
        />
      );
    }
    if (item.id === "session.usage") {
      return (
        <StatusUsagePopover
          key={item.id}
          item={item}
          sessionId={sessionId}
        />
      );
    }

    if (item.id === "session.cache") {
      const parsed = parseCacheStatusDisplay(item);
      const ariaLabel = formatStatusItemTooltip(item, t) ?? item.text;
      return (
        <Tooltip
          key={item.id}
          rich
          content={<CacheTooltipContent item={item} />}
          side="top"
        >
          <button
            type="button"
            data-testid="status-cache-trigger"
            onClick={() => handleItemClick(item)}
            aria-label={ariaLabel}
            className={cn(
              "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] tabular-nums whitespace-nowrap transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
              toneTextClass(item.tone),
            )}
          >
            <CacheHitRing ratio={parsed.ratio} size={13} />
            <span>{parsed.pct}%</span>
          </button>
        </Tooltip>
      );
    }

    if (item.id === "session.tokens") {
      const parsed = parseTokensStatusDisplay(item);
      const ariaLabel = formatStatusItemTooltip(item, t) ?? item.text;
      return (
        <Tooltip
          key={item.id}
          rich
          content={<TokensTooltipContent item={item} />}
          side="top"
        >
          <button
            type="button"
            data-testid="status-tokens-trigger"
            onClick={() => handleItemClick(item)}
            aria-label={ariaLabel}
            className={cn(
              "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 text-[11.5px] leading-[22px] tabular-nums whitespace-nowrap transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
              toneTextClass(item.tone),
            )}
          >
            <span>
              <span className="opacity-60">↑</span>
              {parsed.inLabel}
            </span>
            <span>
              <span className="opacity-60">↓</span>
              {parsed.outLabel}
            </span>
          </button>
        </Tooltip>
      );
    }

    if (item.id === "session.time") {
      return (
        <StatusTimeItem
          key={item.id}
          item={item}
          sessionId={sessionId}
          snapshotUpdatedAt={snapshot?.updatedAt}
          onActivate={handleItemClick}
        />
      );
    }

    const isClickable = isStatusItemInteractive(item);
    const isPluginTelemetry =
      !item.id.startsWith("session.") &&
      !item.id.startsWith("git.") &&
      !item.id.startsWith("runtime.") &&
      !item.id.startsWith("team.") &&
      !item.id.startsWith("bash.");

    // `$0.042` already carries its currency glyph; `session.time` keeps its Timer icon
    // so cumulative session duration is never confused with gateway TTFT (`420ms`).
    const hideLeadingIcon = item.id === "session.cost";
    const displayText = formatStatusItemInlineText(item, t);

    const content = (
      <>
        {!hideLeadingIcon && renderStatusIcon(item.icon, item.id)}
        <span
          className={cn(
            "truncate",
            isPluginTelemetry ? "max-w-[144px]" : "max-w-[168px]",
          )}
        >
          {item.id === "session.cost" && displayText.startsWith("$") ? (
            <>
              <span className="opacity-65">$</span>
              {displayText.slice(1)}
            </>
          ) : (
            displayText
          )}
        </span>
      </>
    );

    const baseClasses = cn(
      "inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[6px] text-[11.5px] leading-[22px] tabular-nums whitespace-nowrap",
      isClickable ? "px-1.5" : "px-1",
      toneTextClass(item.tone),
      isClickable &&
        "cursor-pointer transition-colors duration-[120ms] hover:bg-[var(--control-bg)] hover:text-[var(--fg-muted)]",
    );

    const rawTooltip = formatStatusItemTooltip(item, t);
    const tooltipText =
      rawTooltip &&
      (item.id === "session.cost" || item.id === "session.time")
        ? `${rawTooltip} · ${t("statusLine.tooltip.clickOverviewHint")}`
        : rawTooltip && item.id === "runtime.current"
          ? `${rawTooltip} · ${t("statusLine.tooltip.clickRuntimeHint")}`
          : rawTooltip;

    const element = isClickable ? (
      <button
        type="button"
        onClick={() => handleItemClick(item)}
        className={baseClasses}
        aria-label={rawTooltip ?? displayText}
      >
        {content}
      </button>
    ) : (
      <span className={baseClasses}>{content}</span>
    );

    if (tooltipText) {
      return (
        <Tooltip key={item.id} content={tooltipText} side="top">
          {element}
        </Tooltip>
      );
    }
    return <Fragment key={item.id}>{element}</Fragment>;
  };

  const renderGroup = (items: readonly StatusItem[]) =>
    items.map((item, idx) => (
      <Fragment key={item.id}>
        {idx > 0 && (
          <span
            aria-hidden="true"
            className="px-0.5 text-[var(--fg-subtle)]/40"
          >
            ·
          </span>
        )}
        {renderItem(item)}
      </Fragment>
    ));

  return (
    <div
      ref={containerRef}
      role="status"
      aria-label={t("statusLine.ariaLabel")}
      data-testid="session-status-line"
      className="ui-fade-in mt-1.5 flex h-[22px] w-full shrink-0 items-center gap-2 overflow-hidden whitespace-nowrap px-1 text-[11.5px] leading-[22px] tracking-[-0.005em] text-[var(--fg-subtle)] select-none"
    >
      {leftItems.length > 0 && (
        <div className="flex shrink-0 items-center gap-0.5">
          {renderGroup(leftItems)}
        </div>
      )}

      <div
        className={cn(
          "flex min-w-0 flex-1 items-center",
          !hideContextBar && centerItems.length > 0 && "min-w-[80px]",
        )}
      >
        {renderGroup(centerItems)}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        {renderGroup(rightItems)}
        {(rightItems.length > 0 || overflowItems.length > 0) && (
          <span
            aria-hidden="true"
            className="mx-0.5 h-3 w-px shrink-0 bg-[var(--border)]"
          />
        )}
        {overflowUsageItem && (
          <StatusUsagePopover
            item={overflowUsageItem}
            sessionId={sessionId}
            open={overflowUsageOpen}
            onOpenChange={setOverflowUsageOpen}
            hideTrigger
          />
        )}
        {overflowJobsItem && (
          <StatusJobsPopover
            item={overflowJobsItem}
            sessionId={sessionId}
            open={overflowJobsOpen}
            onOpenChange={setOverflowJobsOpen}
            hideTrigger
          />
        )}
        <StatusOverflowPopover
          items={overflowItems}
          sessionId={sessionId}
          snapshotUpdatedAt={snapshot?.updatedAt}
          onActivateItem={handleItemClick}
        />
        <StatusPresetPopover />
      </div>
    </div>
  );
});
