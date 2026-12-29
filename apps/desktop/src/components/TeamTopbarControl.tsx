import { ChevronRight, Layers, Users } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import {
  countSessionScopeAgents,
  resolveTeamModeSource,
  useAgentAttentionMap,
  useAgentHubStore,
  type TeamModeSource,
} from "../store/agent-hub-store.ts";
import { countAgentPhases, formatAgentCounts } from "../lib/agent-queue.ts";
import { selectScopeAgents } from "../store/agent-hub-scope.ts";
import { useAgentSummary } from "./agent-hub/AgentQueueDetails.tsx";
import { useSessionStore } from "../store/session-store.ts";
import type { SessionTeamModeBrief } from "../store/session/types.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { useStatusStore } from "../store/status-store.ts";
import { IconButton } from "./ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Switch } from "./ui/switch.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

function teamSourceLabelKey(source: TeamModeSource): string {
  switch (source) {
    case "user":
      return "agentHub.teamSource.user";
    case "project":
      return "agentHub.teamSource.project";
    case "auto":
      return "agentHub.teamSource.auto";
  }
}

/**
 * Persistent topbar team activity indicator ("N running") scoped to the current
 * session and its child sessions. Needs-attention members only tint the
 * indicator; the pending count lives in the inbox. `hideWhenIdle` keeps it out
 * of the bar until members run or need attention.
 */
export const TeamTopbarStatusButton = memo(function TeamTopbarStatusButton({
  hideWhenIdle = false,
}: {
  readonly hideWhenIdle?: boolean;
}) {
  const { t } = useTranslation();
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessionTeamMode = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId]?.teamMode : undefined,
  );
  const agents = useAgentHubStore((s) => s.agents);
  const alerts = useAgentHubStore((s) => s.alerts);
  // Subscribed so the button updates when the lead stops or resumes.
  const attentionById = useAgentAttentionMap();
  const teamModeState = useAgentHubStore((s) =>
    activeSessionId ? s.teamModeBySession[activeSessionId] : undefined,
  );
  const hubOpen = useAgentHubStore((s) => s.hubOpen);
  const openHub = useAgentHubStore((s) => s.openHub);
  const closeHub = useAgentHubStore((s) => s.closeHub);
  const toggleHub = useAgentHubStore((s) => s.toggleHub);
  const shortcut = useKeybindingsStore((s) => s.bindings.agentHub);
  const shortcutDisplay = formatKeybindingDisplay(shortcut);

  const { running, attention, total } = useMemo(
    () => countSessionScopeAgents(agents, alerts, activeSessionId, undefined, attentionById),
    [agents, alerts, activeSessionId, attentionById],
  );
  const isTeamModeOn = teamModeState
    ? teamModeState.mode === "on"
    : sessionTeamMode === true;

  // Hide in-session Hub entry when team mode is off and no subagents exist in this session
  // (global shortcut ⌥A and Command Palette stay active).
  if (!isTeamModeOn && total === 0) {
    return null;
  }
  const hasAttention = attention > 0;
  if (hideWhenIdle && running === 0 && !hasAttention) return null;

  if (running === 0) {
    return (
      <IconButton
        label={t("agentHub.title")}
        shortcut={shortcutDisplay}
        aria-pressed={hubOpen}
        data-attention={hasAttention ? "true" : undefined}
        onClick={() => {
          if (hubOpen) closeHub();
          else if (hasAttention) openHub("attention");
          else toggleHub();
        }}
        className={cn(
          hubOpen && "bg-[var(--selected)] text-[var(--fg)]",
          hasAttention && "text-[var(--warning)]",
        )}
      >
        <Users strokeWidth={1.5} />
      </IconButton>
    );
  }

  // `running` spans the whole session tree and also counts queued and approval waits,
  // so the text is derived from the same records split by phase.
  const label = formatAgentCounts(
    t,
    countAgentPhases(selectScopeAgents(agents, activeSessionId ?? "")),
  );

  return (
    <Tooltip
      content={t("agentHub.topbar.tooltip", { label })}
      shortcut={shortcutDisplay}
      side="bottom"
    >
      <button
        type="button"
        data-testid="topbar-team-status"
        data-attention={hasAttention ? "true" : undefined}
        aria-pressed={hubOpen}
        aria-label={t("agentHub.topbar.tooltip", { label })}
        onClick={() => {
          if (hubOpen) {
            closeHub();
          } else {
            openHub(hasAttention ? "attention" : "active");
          }
        }}
        className={cn(
          "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] border px-2 text-[11.5px] font-medium tabular-nums transition-colors duration-[120ms] ease-[var(--ease)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
          hubOpen
            ? "border-[var(--border-strong)] bg-[var(--selected)] text-[var(--fg)]"
            : "border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg-muted)] shadow-[var(--shadow-control)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
        )}
      >
        <StatusDot tone={hasAttention ? "waiting" : "running"} size="sm" />
        <span className="whitespace-nowrap">{label}</span>
      </button>
    </Tooltip>
  );
});

export interface SessionTeamModeBadgeProps {
  readonly sessionId: string;
  readonly cwdPath?: string;
  readonly sessionTeamMode?: boolean;
  readonly sessionTeamModeSource?: string;
  readonly sessionTeamModeState?: SessionTeamModeBrief;
}

/**
 * Topbar badge indicating team mode is active for the current session along
 * with its activation origin (Enabled by you / Project default / Auto by Lead).
 */
export const SessionTeamModeBadge = memo(function SessionTeamModeBadge({
  sessionId,
  cwdPath,
  sessionTeamMode,
  sessionTeamModeSource,
  sessionTeamModeState,
}: SessionTeamModeBadgeProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const teamModeState = useAgentHubStore((s) => s.teamModeBySession[sessionId]);
  const agentSummary = useAgentSummary();
  const fetchSessionTeamState = useAgentHubStore((s) => s.fetchSessionTeamState);
  const setTeamMode = useAgentHubStore((s) => s.setTeamMode);
  const setTeamGuard = useAgentHubStore((s) => s.setTeamGuard);
  const openHub = useAgentHubStore((s) => s.openHub);
  const fetchSnapshot = useStatusStore((s) => s.fetchSnapshot);

  useEffect(() => {
    if (!open || !sessionId) return;
    void fetchSessionTeamState(sessionId, cwdPath);
  }, [open, sessionId, cwdPath, fetchSessionTeamState]);

  const effectiveModeState = teamModeState ?? sessionTeamModeState;
  const isOn = effectiveModeState
    ? effectiveModeState.mode === "on"
    : sessionTeamMode === true;

  if (!isOn) return null;

  const source = resolveTeamModeSource(
    effectiveModeState,
    sessionTeamModeSource,
  );
  const sourceLabel = t(teamSourceLabelKey(source));
  const guardEnabled = effectiveModeState?.guardEnabled ?? true;

  const handleToggleMode = async (nextOn: boolean) => {
    if (saving) return;
    setSaving(true);
    try {
      await setTeamMode(sessionId, nextOn ? "on" : "off", cwdPath);
      await Promise.all([
        fetchSessionTeamState(sessionId, cwdPath),
        fetchSnapshot(sessionId),
      ]);
      if (!nextOn) setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleGuard = async (nextGuard: boolean) => {
    if (saving) return;
    setSaving(true);
    try {
      await setTeamGuard(sessionId, nextGuard, cwdPath);
      await Promise.all([
        fetchSessionTeamState(sessionId, cwdPath),
        fetchSnapshot(sessionId),
      ]);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip
        content={t("agentHub.topbar.teamBadgeTooltip", { source: sourceLabel })}
        side="bottom"
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="topbar-session-team-badge"
            data-team-source={source}
            aria-label={t("agentHub.topbar.teamBadgeTooltip", {
              source: sourceLabel,
            })}
            className="inline-flex h-[20px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_11%,transparent)] px-1.5 text-[11px] font-medium leading-none text-[var(--tone-agent)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--tone-agent)_17%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
          >
            <Users className="size-3 shrink-0" strokeWidth={1.5} />
            <span>{t("agentHub.teamModeLabel")}</span>
            <span aria-hidden="true" className="opacity-55">
              ·
            </span>
            <span className="opacity-85">{sourceLabel}</span>
          </button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={8}
        className="w-[276px] overflow-hidden p-0"
      >
        <div className="flex h-8 items-center justify-between gap-2 px-2.5 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          <span className="inline-flex items-center gap-1.5">
            <Layers className="size-3.5 shrink-0 text-[var(--tone-agent)]" strokeWidth={1.5} />
            <span>{t("statusLine.teamMenu.title")}</span>
          </span>
          <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
            {sourceLabel}
          </span>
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
              disabled={saving}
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
              disabled={saving}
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
});
