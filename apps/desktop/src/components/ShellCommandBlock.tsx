import { copyText } from "../lib/clipboard.ts";
import type { UserShellRunStatus } from "@mira/ui-api";
import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { hasAnsiEscape, parseAnsiLines } from "../lib/ansi-parser.ts";
import { cn } from "../lib/cn.ts";
import { isRemoteShell } from "../lib/core-client.ts";
import {
  useSessionStore,
  type ChatMessage,
} from "../store/session-store.ts";
import {
  ShellCodeBlockActions,
  type ShellRunStartedInfo,
} from "./ShellCodeBlockActions.tsx";
import {
  FileTypeIcon,
  getFileTypeIconPathForLang,
} from "./ui/file-type-icon.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { StatusDot, type StatusTone } from "./ui/status-dot.tsx";

const EMPTY_MESSAGES: readonly ChatMessage[] = [];

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

export interface ShellRunFinishedInfo {
  readonly status: UserShellRunStatus;
  readonly exitCode: number | null;
}

export const ShellRunInlineOutput = memo(function ShellRunInlineOutput({
  run,
  onRunFinished,
}: {
  readonly run: ShellRunStartedInfo | null;
  readonly onRunFinished?: (info: ShellRunFinishedInfo) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const notifiedRunIdRef = useRef<string | null>(null);

  const messages = useSessionStore((s) =>
    run?.sessionId
      ? (s.messagesBySession[run.sessionId] ?? EMPTY_MESSAGES)
      : EMPTY_MESSAGES,
  );

  const shellState = useMemo(() => {
    if (!run) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const sh = messages[i]?.userShell;
      if (sh && sh.runId === run.runId) {
        return sh;
      }
    }
    return null;
  }, [messages, run]);

  useEffect(() => {
    if (run?.runId) {
      setExpanded(true);
    }
  }, [run?.runId]);

  useEffect(() => {
    if (
      !shellState ||
      shellState.status === "running" ||
      notifiedRunIdRef.current === shellState.runId
    ) {
      return;
    }
    notifiedRunIdRef.current = shellState.runId;
    onRunFinished?.({
      status: shellState.status,
      exitCode: shellState.exitCode,
    });
  }, [onRunFinished, shellState]);

  const output = shellState?.output ?? "";
  const ansiLines = useMemo(
    () => (output && hasAnsiEscape(output) ? parseAnsiLines(output) : null),
    [output],
  );

  if (!run || !shellState) {
    return null;
  }

  const tone: StatusTone =
    shellState.status === "running"
      ? "running"
      : shellState.status === "done"
        ? "ok"
        : shellState.status === "cancelled"
          ? "idle"
          : "error";

  const statusText =
    shellState.status === "running"
      ? t("shell.runningEmpty")
      : shellState.status === "done"
        ? t("shell.inlineOutputCompleted")
        : shellState.status === "cancelled"
          ? t("shell.cancelled")
          : shellState.status === "blocked"
            ? t("shell.blocked")
            : shellState.exitCode !== null
              ? t("shell.exitCode", { code: shellState.exitCode })
              : t("shell.exitCode", { code: 1 });

  return (
    <div
      data-testid="shell-command-inline-output"
      data-run-status={shellState.status}
      className="border-t border-[var(--border)] bg-[var(--surface)]/55"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex h-7 w-full cursor-pointer items-center justify-between gap-2 px-3 text-left text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)]"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {expanded ? (
            <ChevronDown className="size-3 shrink-0" strokeWidth={1.5} />
          ) : (
            <ChevronRight className="size-3 shrink-0" strokeWidth={1.5} />
          )}
          <StatusDot tone={tone} size="sm" />
          <span className="truncate font-medium text-[var(--fg)]">
            {statusText}
          </span>
          {shellState.status === "done" &&
            shellState.exitCode !== null &&
            shellState.exitCode !== 0 && (
              <span className="font-mono text-[10.5px] text-[var(--danger)] tabular-nums">
                {t("shell.exitCode", { code: shellState.exitCode })}
              </span>
            )}
          {typeof shellState.durationMs === "number" && (
            <span className="font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
              {formatDurationMs(shellState.durationMs)}
            </span>
          )}
        </span>
        <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
          {expanded ? t("shell.inlineOutputHide") : t("shell.inlineOutputShow")}
        </span>
      </button>

      <div className="ui-disclosure" data-open={expanded ? "true" : "false"}>
        <div className="ui-disclosure-inner" inert={!expanded || undefined}>
          <pre className="max-h-48 overflow-auto border-t border-[var(--border)] bg-[var(--code-bg)] px-3.5 py-2 font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap break-words text-[var(--fg-muted)]">
            {ansiLines ? (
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
                  {lineIdx < ansiLines.length - 1 ? "\n" : ""}
                </span>
              ))
            ) : output ? (
              output
            ) : (
              <span className="text-[var(--fg-subtle)]">
                {shellState.status === "running"
                  ? t("shell.runningEmpty")
                  : shellState.status === "cancelled"
                    ? t("shell.cancelledEmpty")
                    : t("shell.noOutput")}
              </span>
            )}
          </pre>
        </div>
      </div>
    </div>
  );
});

export interface ShellCommandBlockProps {
  readonly command: string;
  readonly lang?: string;
  readonly title?: string;
  readonly description?: string;
  readonly cwd?: string;
  readonly variant?: "block" | "compact";
  readonly defaultIncludeInContext?: boolean;
  readonly showInlineOutput?: boolean;
  readonly onRunFinished?: (info: ShellRunFinishedInfo) => void;
  readonly className?: string;
}

/**
 * Unified executable shell command block used across settings, plugin views,
 * preflight guidance, and other non-chat surfaces. Shares `ShellCodeBlockActions`
 * and `dispatchUserShellRun` so every command follows the same trust path.
 */
export const ShellCommandBlock = memo(function ShellCommandBlock({
  command,
  lang = "bash",
  title,
  description,
  cwd,
  variant = "block",
  defaultIncludeInContext = false,
  showInlineOutput = true,
  onRunFinished,
  className,
}: ShellCommandBlockProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [trackedRun, setTrackedRun] = useState<ShellRunStartedInfo | null>(
    null,
  );

  const normalizedCommand = command.trim();
  const langIconPath = useMemo(() => getFileTypeIconPathForLang(lang), [lang]);
  const remote = isRemoteShell();

  if (!normalizedCommand) {
    return null;
  }

  const copy = () => {
    void copyText(normalizedCommand).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  if (variant === "compact") {
    return (
      <div
        data-testid="shell-command-block"
        data-variant="compact"
        className={cn(
          "overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)]",
          className,
        )}
      >
        <div className="flex min-h-[30px] flex-wrap items-center justify-between gap-2 px-2.5 py-1">
          <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[12px] leading-[18px] whitespace-pre text-[var(--fg)] select-text">
            {normalizedCommand}
          </code>
          <div className="flex shrink-0 items-center gap-0.5">
            {!remote && (
              <ShellCodeBlockActions
                code={normalizedCommand}
                rawLang={lang}
                cwd={cwd}
                defaultIncludeInContext={defaultIncludeInContext}
                onRunStarted={showInlineOutput ? setTrackedRun : undefined}
              />
            )}
            <IconButton
              small
              label={copied ? t("code.copied") : t("code.copy")}
              onClick={copy}
            >
              {copied ? (
                <Check
                  className="size-3.5 text-[var(--success)]"
                  strokeWidth={2}
                />
              ) : (
                <Copy className="size-3.5" strokeWidth={1.5} />
              )}
            </IconButton>
          </div>
        </div>
        {showInlineOutput && (
          <ShellRunInlineOutput
            run={trackedRun}
            onRunFinished={onRunFinished}
          />
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="shell-command-block"
      data-variant="block"
      className={cn(
        "overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--code-bg)]",
        className,
      )}
    >
      <div
        className={cn(
          "flex items-center justify-between border-b border-[var(--border)] px-3 text-[11px] text-[var(--fg-subtle)] select-none",
          remote ? "h-7.5" : "h-9",
        )}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px] tracking-tight text-[var(--fg-subtle)]">
          {langIconPath && (
            <FileTypeIcon path={langIconPath} className="size-3 shrink-0" />
          )}
          <span className="truncate font-sans text-[11.5px] font-medium text-[var(--fg-muted)]">
            {title || lang}
          </span>
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {!remote && (
            <ShellCodeBlockActions
              code={normalizedCommand}
              rawLang={lang}
              cwd={cwd}
              defaultIncludeInContext={defaultIncludeInContext}
              onRunStarted={showInlineOutput ? setTrackedRun : undefined}
            />
          )}
          <IconButton
            small
            label={copied ? t("code.copied") : t("code.copy")}
            onClick={copy}
          >
            {copied ? (
              <Check
                className="size-3.5 text-[var(--success)]"
                strokeWidth={2}
              />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </div>
      </div>

      {description && (
        <div className="border-b border-[var(--border)] bg-[var(--surface)]/40 px-3.5 py-1.5 text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {description}
        </div>
      )}

      <pre className="overflow-x-auto px-3.5 py-2.5 text-[12.5px] leading-[19px] whitespace-pre">
        <code className="block font-mono text-[var(--fg)] select-text">
          {normalizedCommand}
        </code>
      </pre>

      {showInlineOutput && (
        <ShellRunInlineOutput run={trackedRun} onRunFinished={onRunFinished} />
      )}
    </div>
  );
});
