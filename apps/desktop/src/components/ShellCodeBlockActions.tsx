import {
  ChevronDown,
  CornerDownRight,
  ExternalLink,
  Eye,
  EyeOff,
  Play,
  Square,
} from "lucide-react";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  dispatchAbortUserShell,
  dispatchOpenShellInTerminal,
  dispatchUserShellRun,
  extractExecutableShellCommand,
} from "../lib/user-shell-client.ts";
import { useEffectivePreferredProjectPath } from "../store/effective-project.ts";
import {
  isDraftSessionId,
  useSessionStore,
  type ChatMessage,
} from "../store/session-store.ts";
import { toast } from "../store/toast-store.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { ShellRunConfirmDialog } from "./ShellRunConfirmDialog.tsx";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { shellConfirmReason, type ShellConfirmReason } from "../lib/shell-danger.ts";

const EMPTY_MESSAGES: readonly ChatMessage[] = [];

export interface ShellRunStartedInfo {
  readonly sessionId: string;
  readonly runId: string;
}

type ShellAction =
  | { readonly includeInContext: boolean; readonly autoContinue?: boolean }
  | "terminal";

/** What the user was shown, so confirming runs exactly that even if the block changed since. */
interface PendingShellRun {
  readonly command: string;
  readonly action: ShellAction;
  readonly reason: ShellConfirmReason;
  readonly insideModal: boolean;
}

export const ShellCodeBlockActions = memo(function ShellCodeBlockActions({
  code,
  rawLang,
  cwd,
  defaultIncludeInContext = true,
  onRunStarted,
  className,
}: {
  readonly code: string;
  readonly rawLang: string;
  readonly cwd?: string;
  readonly defaultIncludeInContext?: boolean;
  readonly onRunStarted?: (info: ShellRunStartedInfo) => void;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingShellRun | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const confirmOpenRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeConfirm = useCallback(() => {
    confirmOpenRef.current = false;
    setConfirmOpen(false);
  }, []);

  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeProjectPath = useEffectivePreferredProjectPath();
  const messages = useSessionStore((s) =>
    activeSessionId
      ? (s.messagesBySession[activeSessionId] ?? EMPTY_MESSAGES)
      : EMPTY_MESSAGES,
  );

  const command = useMemo(
    () => extractExecutableShellCommand(code, rawLang),
    [code, rawLang],
  );

  const activeMatchingRun = useMemo(() => {
    if (!command) return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const sh = messages[i]?.userShell;
      if (sh && sh.status === "running" && sh.command === command) {
        return sh;
      }
    }
    return undefined;
  }, [command, messages]);

  const canRun = Boolean(
    command && (activeSessionId || activeProjectPath),
  );
  if (!canRun) {
    return null;
  }

  const handleRun = async (
    shellCommand: string,
    opts: { readonly includeInContext: boolean; readonly autoContinue?: boolean },
  ) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await dispatchUserShellRun({
        sessionId: activeSessionId,
        command: shellCommand,
        includeInContext: opts.includeInContext,
        autoContinue: opts.autoContinue,
        source: "codeblock",
      });
      if (res?.runId && res.sessionId) {
        onRunStarted?.({ sessionId: res.sessionId, runId: res.runId });
      }
      if (res?.blocked && res.reason) {
        toast.warning(res.reason);
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (!activeMatchingRun || !activeSessionId || isDraftSessionId(activeSessionId)) {
      return;
    }
    try {
      await dispatchAbortUserShell(activeSessionId, activeMatchingRun.runId);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleOpenInTerminal = async (shellCommand: string) => {
    try {
      const res = await dispatchOpenShellInTerminal({
        sessionId: activeSessionId,
        cwd: cwd ?? activeProjectPath,
        command: shellCommand,
      });
      toast.success(t("shell.openedInTerminalToast", { app: res.label }));
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const execute = (shellCommand: string, action: ShellAction) => {
    if (action === "terminal") void handleOpenInTerminal(shellCommand);
    else void handleRun(shellCommand, action);
  };

  /** Every way to run the block goes through here, so none of them skips the confirmation. */
  const request = (action: ShellAction) => {
    if (busy || !command) return;
    const reason = shellConfirmReason(command);
    if (!reason) {
      execute(command, action);
      return;
    }
    confirmOpenRef.current = true;
    setPending({
      command,
      action,
      reason,
      insideModal: Boolean(rootRef.current?.closest('[role="dialog"]')),
    });
    setConfirmOpen(true);
  };

  if (activeMatchingRun) {
    return (
      <Tooltip content={t("shell.stopTooltip")} side="top">
        <button
          type="button"
          data-testid="codeblock-shell-stop"
          onClick={() => void handleStop()}
          className={cn(
            "mr-2.5 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[6.5px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_9%,transparent)] px-2.5 font-sans text-[12px] font-medium text-[var(--danger)] transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--danger)_15%,transparent)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
            className,
          )}
        >
          <Square className="size-2.5 fill-current" strokeWidth={1.5} />
          <span>{t("shell.stop")}</span>
        </button>
      </Tooltip>
    );
  }

  return (
    <div
      ref={rootRef}
      data-testid="codeblock-shell-actions"
      className={cn(
        "mr-2.5 inline-flex h-7 items-center overflow-hidden rounded-[6.5px] border border-[var(--border)] bg-[var(--surface-raised)] font-sans shadow-[var(--shadow-control)]",
        className,
      )}
    >
      <Tooltip
        content={
          defaultIncludeInContext
            ? t("shell.runAiVisibleTooltip")
            : t("shell.runLocalOnlyTooltip")
        }
        side="top"
      >
        <button
          type="button"
          data-testid="codeblock-shell-run"
          disabled={busy}
          onClick={() => request({ includeInContext: defaultIncludeInContext })}
          className="inline-flex h-full cursor-pointer items-center gap-1.5 px-2.5 text-[12px] font-medium text-[var(--fg)] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)] disabled:opacity-50"
        >
          <Play
            className="size-2.5 fill-current text-[var(--tone-bash)]"
            strokeWidth={1.5}
          />
          <span>{t("shell.run")}</span>
        </button>
      </Tooltip>

      <span aria-hidden="true" className="h-3.5 w-px bg-[var(--border)]" />

      <DropdownMenu>
        <Tooltip content={t("shell.moreModesTooltip")} side="top">
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="codeblock-shell-menu"
              aria-label={t("shell.moreModesTooltip")}
              disabled={busy}
              className="inline-flex h-full w-6 cursor-pointer items-center justify-center text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)] disabled:opacity-50"
            >
              <ChevronDown className="size-3" strokeWidth={1.5} />
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          className="min-w-[230px]"
          onCloseAutoFocus={(e) => {
            // The confirmation has focus now; returning it to the menu button would take it away.
            if (confirmOpenRef.current) e.preventDefault();
          }}
        >
          <DropdownMenuItem onSelect={() => request({ includeInContext: true })}>
            <Eye className="text-[var(--tone-bash)]" strokeWidth={1.5} />
            <span className="flex-1">{t("shell.menuRunAiVisible")}</span>
            <span className="ml-2 font-mono text-[10.5px] text-[var(--fg-subtle)]">
              !
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => request({ includeInContext: false })}>
            <EyeOff className="text-[var(--fg-muted)]" strokeWidth={1.5} />
            <span className="flex-1">{t("shell.menuRunLocalOnly")}</span>
            <span className="ml-2 font-mono text-[10.5px] text-[var(--fg-subtle)]">
              !!
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => request({ includeInContext: true, autoContinue: true })}
          >
            <CornerDownRight
              className="text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <span className="flex-1">{t("shell.menuRunAndContinue")}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => request("terminal")}>
            <ExternalLink
              className="text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <span className="flex-1">{t("shell.menuOpenInTerminal")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {pending && (
        <ShellRunConfirmDialog
          open={confirmOpen}
          command={pending.command}
          reason={pending.reason}
          insideModal={pending.insideModal}
          onConfirm={() => {
            closeConfirm();
            execute(pending.command, pending.action);
          }}
          onCancel={closeConfirm}
        />
      )}
    </div>
  );
});
