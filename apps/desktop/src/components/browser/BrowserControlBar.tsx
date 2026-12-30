import type { BrowserTabView } from "@mira/ui-api";
import { Check, ExternalLink, Hand, Lock, MousePointer2, Play, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";

/** Always-visible strip under the page: who is in control, and the one-click way to change it. */
export function BrowserControlBar({
  controlState,
  canControl,
  canHandBack,
  profile,
  busy,
  onTakeover,
  onResume,
  onReveal,
  keyboardHint,
}: {
  readonly controlState: BrowserTabView["controlState"];
  readonly canControl: boolean;
  /** An agent owns this tab, so a manual user can give it back. */
  readonly canHandBack: boolean;
  readonly profile: string;
  readonly busy: string | null;
  readonly onTakeover: () => void;
  readonly onResume: () => void;
  /** Present when the page also has a real window to finish in. */
  readonly onReveal?: () => void;
  /** Tells how to leave the page while keystrokes go into it. */
  readonly keyboardHint?: { readonly id: string; readonly visible: boolean };
}) {
  const { t } = useTranslation();
  const [Icon, tone, status] =
    controlState === "agent"
      ? ([MousePointer2, "text-[var(--accent)]", t("browser.agentWorking")] as const)
      : controlState === "paused_auth"
        ? ([Lock, "text-[var(--warning)]", t("browser.waitingForSignIn")] as const)
        : controlState === "idle"
          ? ([
              Check,
              "text-[var(--success)]",
              canControl ? t("browser.taskEnded") : t("browser.taskEndedReadOnly"),
            ] as const)
          : ([
              Hand,
              "text-[var(--fg-muted)]",
              canControl ? t("browser.userInControl") : t("browser.watchOnlyRemote"),
            ] as const);
  const buttonClass = "h-7 rounded-full px-2.5 text-[11.5px]";

  return (
    <div
      data-browser-control-bar
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-[var(--border)] px-3 py-1.5"
    >
      <Icon className={`size-3.5 shrink-0 ${tone}`} strokeWidth={1.5} />
      <span role="status" className="min-w-0 text-[12px] text-[var(--fg)]">
        {status}
      </span>
      <span className="min-w-0 flex-1 break-words text-right text-[11.5px] text-[var(--fg-subtle)]">
        {`${t("browser.profileBadgeLabel")}: ${profile}`}
      </span>
      {keyboardHint && (
        <span
          id={keyboardHint.id}
          className={
            keyboardHint.visible
              ? "order-last w-full text-[11.5px] text-[var(--fg-subtle)]"
              : "sr-only"
          }
        >
          {t("browser.leavePageHint")}
        </span>
      )}
      {canControl && controlState === "agent" && (
        <Button size="sm" variant="danger" disabled={busy === "takeover"} onClick={onTakeover} className={buttonClass}>
          <Square className="size-3" strokeWidth={1.5} />
          <span>{t("browser.stopAndTakeover")}</span>
        </Button>
      )}
      {canControl && controlState === "paused_auth" && (
        <>
          <Button size="sm" variant="primary" disabled={busy === "resume"} onClick={onResume} className={buttonClass}>
            <Play className="size-3" strokeWidth={1.5} />
            <span>{t("browser.signedInResume")}</span>
          </Button>
          {onReveal && (
            <Button size="sm" variant="ghost" onClick={onReveal} className={buttonClass}>
              <ExternalLink className="size-3" strokeWidth={1.5} />
              <span>{t("browser.revealWindow")}</span>
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={busy === "takeover"} onClick={onTakeover} className={buttonClass}>
            <span>{t("browser.stopAndTakeover")}</span>
          </Button>
        </>
      )}
      {canControl && canHandBack && controlState === "manual" && (
        <Button size="sm" variant="primary" disabled={busy === "resume"} onClick={onResume} className={buttonClass}>
          <Play className="size-3" strokeWidth={1.5} />
          <span>{t("browser.handBack")}</span>
        </Button>
      )}
    </div>
  );
}
