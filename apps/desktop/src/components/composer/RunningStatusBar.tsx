import { Users } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  hasAcpThinkingMarkers,
  summarizeAcpThinking,
} from "../../lib/acp-thinking.ts";
import { formatWaitingAgentsList } from "../../lib/inbox-report-format.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import { resolveToolPresentation } from "../../lib/tool-presentation.ts";
import {
  countAgentPhases,
  formatAgentCounts,
} from "../../lib/agent-queue.ts";
import {
  isAgentEffectivelyActive,
  isUserAttention,
  type AgentRecordView,
  useAgentAttentionMap,
  useAgentHubStore,
} from "../../store/agent-hub-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { useToolMetadataStore } from "../../store/tool-metadata-store.ts";
import { formatAcpLiveHeaderText } from "../stream/ThinkingBlock.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Kbd } from "../ui/tooltip.tsx";

const EMPTY_AGENTS: readonly AgentRecordView[] = [];

export function formatElapsedClock(ms: number): string {
  const totalSecs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export const ElapsedClock = memo(function ElapsedClock() {
  const startedAt = useSessionStore((s) => {
    const id = s.activeSessionId;
    if (!id) return undefined;
    const list = s.messagesBySession[id];
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.role === "assistant" && list[i]?.status === "streaming") {
        return list[i]!.timestamp;
      }
    }
    return undefined;
  });

  const baseTs = startedAt ?? Date.now();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [baseTs]);

  return (
    <span className="font-mono text-[11.5px] text-[var(--fg-subtle)] tabular-nums select-none">
      {formatElapsedClock(now - baseTs)}
    </span>
  );
});

export const RunningStatusBar = memo(function RunningStatusBar({
  open,
  cwd,
  onStop,
}: {
  readonly open: boolean;
  readonly cwd?: string;
  readonly onStop: () => void;
}) {
  const { t, i18n } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const toolRegistry = useToolMetadataStore((s) => s.byName);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId
      ? (s.sessionsById[s.activeSessionId] ??
        s.sessions.find((x) => x.id === s.activeSessionId))
      : undefined,
  );
  const sessionAgents = useAgentHubStore((s) =>
    activeSessionId ? (s.agentsByParent[activeSessionId] ?? EMPTY_AGENTS) : EMPTY_AGENTS,
  );
  const attentionById = useAgentAttentionMap();
  const openHub = useAgentHubStore((s) => s.openHub);
  const abortSession = useSessionStore((s) => s.abortSession);

  const runningToolRef = useRef<{
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
  } | null>(null);
  const runningTool = useSessionStore((s) => {
    const id = s.activeSessionId;
    if (!id) {
      runningToolRef.current = null;
      return null;
    }
    const list = s.messagesBySession[id];
    if (!list) {
      runningToolRef.current = null;
      return null;
    }
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.role === "assistant" && m.status === "streaming") {
        const activeTool = m.toolCalls.find((tc) => tc.status === "running");
        if (activeTool) {
          const prev = runningToolRef.current;
          if (
            prev &&
            prev.id === activeTool.id &&
            prev.name === activeTool.name &&
            prev.input === activeTool.input
          ) {
            return prev;
          }
          const next = {
            id: activeTool.id,
            name: activeTool.name,
            input: activeTool.input,
          };
          runningToolRef.current = next;
          return next;
        }
        break;
      }
    }
    runningToolRef.current = null;
    return null;
  });
  /**
   * `null` when not thinking, `""` for ordinary LLM thinking (stable string avoids
   * per-token re-renders), or a bounded tail window when ACP progress markers are present.
   */
  const thinkingState = useSessionStore((s) => {
    const id = s.activeSessionId;
    if (!id) return null;
    const list = s.messagesBySession[id];
    if (!list) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.role === "assistant" && m.status === "streaming") {
        let activeThinkingText: string | null = null;
        if (m.segments) {
          for (let j = m.segments.length - 1; j >= 0; j--) {
            const p = m.segments[j];
            if (p?.kind === "thinking" && p.endedAt === undefined) {
              activeThinkingText = p.text;
              break;
            }
          }
        }
        if (activeThinkingText === null && m.thinking && !m.text) {
          activeThinkingText = m.thinking;
        }
        if (!activeThinkingText?.trim()) return null;
        if (!hasAcpThinkingMarkers(activeThinkingText)) return "";
        return activeThinkingText.length > 8192
          ? activeThinkingText.slice(-8192)
          : activeThinkingText;
      }
    }
    return null;
  });
  const isThinking = thinkingState !== null;
  const acpThinkingSummary = useMemo(
    () =>
      thinkingState && thinkingState.length > 0
        ? summarizeAcpThinking(thinkingState, { streaming: true, cwd })
        : null,
    [thinkingState, cwd],
  );

  const activeTeammates = useMemo(
    () => sessionAgents.filter((a) => isAgentEffectivelyActive(a)),
    [sessionAgents],
  );
  const anyTeammateNeedsUser = useMemo(
    () => activeTeammates.some((a) => isUserAttention(attentionById.get(a.id))),
    [activeTeammates, attentionById],
  );

  const isSessionOwnTurnRunning = activeSession?.status === "running";
  const isWaitingAgents = Boolean(
    activeSession?.activity?.state === "waiting_agents" ||
      runningTool?.name === "wait" ||
      (!isSessionOwnTurnRunning && activeTeammates.length > 0),
  );
  const effectiveOpen = open || (isWaitingAgents && activeSession?.activity?.state !== "waiting_approval");

  const stepLabel = useMemo(() => {
    if (isWaitingAgents && (!isSessionOwnTurnRunning || runningTool?.name === "wait")) {
      const namesFromSummary = activeSession?.waitingAgentNames ?? [];
      const namesFromAgents = activeTeammates.map(
        (a) => a.name || getLocalizedRoleLabel(a.role, t, roleLabels),
      );
      const effectiveNames =
        namesFromSummary.length > 0 ? namesFromSummary : namesFromAgents;
      const formatted = formatWaitingAgentsList(effectiveNames, t);
      if (formatted) {
        return t("stream.waitingAgents", { names: formatted });
      }
      const rawDetail = activeSession?.activity?.detail?.trim();
      if (rawDetail && !/^\d+$/.test(rawDetail)) {
        return t("stream.waitingAgents", { names: rawDetail });
      }
      return t("stream.waitingAgentsGeneric");
    }
    if (runningTool) {
      const pres = resolveToolPresentation(runningTool.name, runningTool.input, {
        locale: i18n.language,
        t,
        cwd,
        registry: toolRegistry,
        running: true,
      });
      const displayName = pres?.serverName
        ? `${pres.serverName} · ${pres.title}`
        : (pres?.icon === "skill" || pres?.icon === "command") && pres.summary
          ? `${pres.title} · ${pres.summary}`
          : (pres?.title ?? runningTool.name);
      return t("stream.toolRunning", { name: displayName });
    }
    if (acpThinkingSummary) {
      const liveText = formatAcpLiveHeaderText(acpThinkingSummary, t);
      const countSuffix =
        acpThinkingSummary.totalSteps > 0
          ? ` · ${t("stream.acpStepCount", { count: acpThinkingSummary.totalSteps })}`
          : "";
      return `${liveText ?? t("stream.thinking")}${countSuffix}`;
    }
    if (isThinking) return t("stream.thinking");
    return t("stream.processing");
  }, [
    isWaitingAgents,
    isSessionOwnTurnRunning,
    runningTool,
    activeTeammates,
    activeSession?.activity?.detail,
    acpThinkingSummary,
    isThinking,
    i18n.language,
    t,
    cwd,
    toolRegistry,
  ]);

  const showingPureWaitingAgents = isWaitingAgents && !isSessionOwnTurnRunning;

  const phases = countAgentPhases(sessionAgents);

  return (
    <div
      className="ui-disclosure"
      data-open={effectiveOpen ? "true" : "false"}
      aria-hidden={!effectiveOpen || undefined}
    >
      <div className="ui-disclosure-inner" inert={!effectiveOpen || undefined}>
        <div
          role="status"
          aria-live="polite"
          data-testid={showingPureWaitingAgents ? "waiting-agents-status-bar" : "running-status-bar"}
          className="mb-1.5 flex h-7 items-center justify-between gap-2 px-1.5 text-[12px] text-[var(--fg-muted)]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <StatusDot
              tone={
                showingPureWaitingAgents && anyTeammateNeedsUser
                  ? "waiting"
                  : "running"
              }
              size="sm"
            />
            <span className="min-w-0 truncate shimmer-text">{stepLabel}</span>
            {(phases.queued > 0 || phases.waitingApproval > 0) && (
              <span data-testid="running-status-agent-counts" className="shrink-0 tabular-nums">
                {formatAgentCounts(t, phases)}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {isWaitingAgents && (
              <button
                type="button"
                onClick={() => openHub(anyTeammateNeedsUser ? "attention" : "active")}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <Users className="size-3 shrink-0" strokeWidth={1.5} />
                <span>{t("agentHub.title")}</span>
              </button>
            )}
            {open && <ElapsedClock />}
            {showingPureWaitingAgents && activeSessionId ? (
              <button
                type="button"
                onClick={() =>
                  void abortSession(activeSessionId, { cascade: true, jobs: true })
                }
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <span>{t("agentHub.stopAllShort")}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onStop}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <span>{t("composer.stop")}</span>
                <Kbd>Esc</Kbd>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
