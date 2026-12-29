import { copyText } from "../../lib/clipboard.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  Check,
  ChevronRight,
  Copy,
  CornerDownRight,
  Eye,
  EyeOff,
  ShieldAlert,
  Square,
  Terminal,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { hasAnsiEscape, parseAnsiLines } from "../../lib/ansi-parser.ts";
import { cn } from "../../lib/cn.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import {
  dispatchAbortUserShell,
  dispatchSetUserShellContext,
} from "../../lib/user-shell-client.ts";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
  type MessageUserShell,
} from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins}m ${remSec}s`;
}

export const UserShellCard = memo(function UserShellCard({
  shell,
}: {
  readonly shell: MessageUserShell;
}) {
  const { t } = useTranslation();
  const isRunning = shell.status === "running";
  // Shell run/abort/context commands are denied over the remote scope.
  const shellControls = !isRemoteShell();
  const hasOutput = shell.output.trim().length > 0;
  const isMultilineCmd = shell.command.includes("\n");
  const [initiallyExpanded] = useState(
    () =>
      isRunning ||
      hasOutput ||
      isMultilineCmd ||
      shell.status === "error" ||
      shell.status === "blocked",
  );
  // Output arriving later opens the card too; the user's own choice wins.
  const { open: expanded, toggle: toggleExpanded } = useStreamDisclosureItem(
    `shell:${shell.runId}`,
    initiallyExpanded || hasOutput,
  );
  const [copied, setCopied] = useState(false);
  const [togglingVisibility, setTogglingVisibility] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [elapsedNow, setElapsedNow] = useState(() => Date.now());
  const outputRef = useRef<HTMLPreElement>(null);

  const sessionId =
    shell.sessionId || useSessionStore.getState().activeSessionId || "";
  const liveSession = useSessionStore((s) =>
    sessionId && !isDraftSessionId(sessionId)
      ? s.sessions.find((x) => x.id === sessionId && !x.archived && x.status !== "disposed")
      : undefined,
  );
  const isSessionIdle = liveSession?.status === "idle";

  useEffect(() => {
    if (!isRunning) return;
    setElapsedNow(Date.now());
    const timer = setInterval(() => setElapsedNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [isRunning]);

  // Follow live tail while running
  useEffect(() => {
    if (!isRunning || !expanded) return;
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [isRunning, expanded, shell.output]);

  const ansiLines = useMemo(
    () => (hasAnsiEscape(shell.output) ? parseAnsiLines(shell.output) : null),
    [shell.output],
  );

  const durationText = isRunning
    ? formatDurationCompact(Math.max(0, elapsedNow - shell.startedAt))
    : typeof shell.durationMs === "number"
      ? formatDurationCompact(shell.durationMs)
      : "";

  const firstCommandLine = useMemo(() => {
    const first = shell.command.split("\n")[0]?.trim() ?? shell.command;
    return isMultilineCmd ? `${first} …` : first;
  }, [isMultilineCmd, shell.command]);

  const handleToggleVisibility = async () => {
    if (!liveSession || shell.sentToModel || shell.blocked || togglingVisibility) {
      return;
    }
    setTogglingVisibility(true);
    try {
      await dispatchSetUserShellContext(
        liveSession.id,
        shell.runId,
        !shell.includeInContext,
      );
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setTogglingVisibility(false);
    }
  };

  const handleAbort = async () => {
    if (!liveSession) return;
    try {
      await dispatchAbortUserShell(liveSession.id, shell.runId);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleContinueWithAi = async () => {
    if (!liveSession || continuing || isRunning) return;
    setContinuing(true);
    try {
      if (!shell.includeInContext && !shell.sentToModel) {
        await dispatchSetUserShellContext(liveSession.id, shell.runId, true);
      }
      await getCoreClient().dispatch({
        name: "session.continue",
        payload: { sessionId: liveSession.id, force: true },
      });
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setContinuing(false);
    }
  };

  const handleCopy = () => {
    const textToCopy = shell.output.trim()
      ? `$ ${shell.command}\n${shell.output}`
      : shell.command;
    void copyText(textToCopy).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const iconColor = shell.blocked || shell.status === "error"
    ? "var(--danger)"
    : shell.includeInContext
      ? "var(--tone-bash)"
      : "var(--fg-subtle)";

  return (
    <div
      data-testid="user-shell-card"
      data-shell-status={shell.status}
      data-shell-context={shell.includeInContext ? "visible" : "local"}
      className={cn(
        "my-2 overflow-hidden rounded-xl border bg-[var(--code-bg)] transition-colors duration-[120ms]",
        shell.status === "error" || shell.blocked
          ? "border-[color-mix(in_srgb,var(--danger)_28%,var(--border))]"
          : "border-[var(--border)]",
      )}
    >
      <div className="flex h-8 items-center justify-between gap-2 px-3 text-[12px] select-none">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[6px] py-0.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
        >
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              expanded && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          {shell.blocked ? (
            <ShieldAlert
              className="size-3.5 shrink-0 text-[var(--danger)]"
              strokeWidth={1.5}
            />
          ) : (
            <Terminal
              className="size-3.5 shrink-0"
              style={{ color: iconColor }}
              strokeWidth={1.5}
            />
          )}
          <span className="shrink-0 rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
            {t("shell.youBadge")}
          </span>
          <code className="min-w-0 truncate font-mono text-[12px] text-[var(--fg)]">
            <span className="mr-1 text-[var(--fg-subtle)]">$</span>
            {firstCommandLine}
          </code>
          {isRunning && (
            <StatusDot tone="running" size="sm" className="ml-0.5 shrink-0" />
          )}
          {shell.status === "cancelled" && (
            <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
              {t("shell.cancelled")}
            </span>
          )}
          {shell.status === "blocked" && (
            <span className="shrink-0 text-[11px] font-medium text-[var(--danger)]">
              {t("shell.blocked")}
            </span>
          )}
          {shell.status === "error" &&
            shell.exitCode !== null &&
            shell.exitCode !== 0 && (
              <span className="shrink-0 font-mono text-[11px] font-medium text-[var(--danger)] tabular-nums">
                {t("shell.exitCode", { code: shell.exitCode })}
              </span>
            )}
          {durationText && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
              {durationText}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {!shell.blocked && (
            shell.sentToModel ? (
              <Tooltip content={t("shell.sentToAiTooltip")} side="top">
                <span className="inline-flex h-[20px] items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--tone-bash)_10%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--tone-bash)]">
                  <Check className="size-3" strokeWidth={1.75} />
                  <span>{t("shell.sentToAi")}</span>
                </span>
              </Tooltip>
            ) : (
              <Tooltip
                content={
                  shell.includeInContext
                    ? t("shell.aiVisibleTooltip")
                    : t("shell.localOnlyTooltip")
                }
                side="top"
              >
                <button
                  type="button"
                  disabled={!liveSession || !shellControls || togglingVisibility}
                  onClick={() => void handleToggleVisibility()}
                  className={cn(
                    "inline-flex h-[20px] cursor-pointer items-center gap-1 rounded-[5px] border px-1.5 text-[10.5px] font-medium transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:cursor-default disabled:opacity-60",
                    shell.includeInContext
                      ? "border-[color-mix(in_srgb,var(--tone-bash)_22%,transparent)] bg-[color-mix(in_srgb,var(--tone-bash)_10%,transparent)] text-[var(--tone-bash)] hover:bg-[color-mix(in_srgb,var(--tone-bash)_16%,transparent)]"
                      : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                  )}
                >
                  {shell.includeInContext ? (
                    <Eye className="size-3" strokeWidth={1.5} />
                  ) : (
                    <EyeOff className="size-3" strokeWidth={1.5} />
                  )}
                  <span>
                    {shell.includeInContext
                      ? t("shell.aiVisible")
                      : t("shell.localOnly")}
                  </span>
                </button>
              </Tooltip>
            )
          )}

          {isRunning && liveSession && shellControls && (
            <Tooltip content={t("shell.stopTooltip")} side="top">
              <button
                type="button"
                onClick={() => void handleAbort()}
                className="inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[6px] border border-[color-mix(in_srgb,var(--danger)_26%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2 text-[11px] font-medium text-[var(--danger)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                <Square className="size-2.5 fill-current" strokeWidth={1.5} />
                <span>{t("shell.stop")}</span>
              </button>
            </Tooltip>
          )}

          {!isRunning &&
            !shell.blocked &&
            !shell.sentToModel &&
            liveSession &&
            shellControls &&
            isSessionIdle && (
              <Tooltip content={t("shell.continueAiTooltip")} side="top">
                <button
                  type="button"
                  disabled={continuing}
                  onClick={() => void handleContinueWithAi()}
                  className="inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[11px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:opacity-50"
                >
                  <CornerDownRight className="size-3" strokeWidth={1.5} />
                  <span>{t("shell.continueAi")}</span>
                </button>
              </Tooltip>
            )}

          <IconButton
            small
            label={copied ? t("code.copied") : t("code.copy")}
            onClick={handleCopy}
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </div>
      </div>

      <div
        className="ui-disclosure"
        data-open={expanded ? "true" : "false"}
      >
        <div className="ui-disclosure-inner" inert={!expanded || undefined}>
          <div className="border-t border-[var(--border)]">
            {isMultilineCmd && (
              <pre className="overflow-x-auto border-b border-[var(--border)] px-3.5 py-2 font-mono text-[12px] leading-[18px] whitespace-pre-wrap break-words text-[var(--fg-muted)]">
                {shell.command}
              </pre>
            )}
            <pre
              ref={outputRef}
              className="max-h-[240px] overflow-auto px-3.5 py-2 font-mono text-[12px] leading-[18px] whitespace-pre-wrap break-words text-[var(--fg)]"
            >
              {hasOutput ? (
                ansiLines ? (
                  ansiLines.map((lineSpans, lineIdx) => (
                    <span key={lineIdx} className="block">
                      {lineSpans.length === 0
                        ? "\n"
                        : lineSpans.map((span, spanIdx) => (
                            <span
                              key={spanIdx}
                              style={{
                                ...(span.fgVar ? { color: span.fgVar } : {}),
                                ...(span.bgVar
                                  ? { backgroundColor: span.bgVar }
                                  : {}),
                                ...(span.bold ? { fontWeight: 600 } : {}),
                                ...(span.dim ? { opacity: 0.65 } : {}),
                                ...(span.italic ? { fontStyle: "italic" } : {}),
                                ...(span.underline
                                  ? { textDecoration: "underline" }
                                  : {}),
                              }}
                            >
                              {span.text}
                            </span>
                          ))}
                    </span>
                  ))
                ) : (
                  shell.output
                )
              ) : (
                <span className="text-[var(--fg-subtle)]">
                  {isRunning
                    ? t("shell.runningEmpty")
                    : shell.status === "cancelled"
                      ? t("shell.cancelledEmpty")
                      : t("shell.noOutput")}
                </span>
              )}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
});
