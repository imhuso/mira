import type { BrowserTabView } from "@mira/ui-api";
import { Check, ExternalLink, Hand, Lock, MousePointer2, Play, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

/** Always-visible strip under the page: who is in control, and the one-click way to change it. */
export function BrowserControlBar({
  controlState,
  canControl,
  canHandBack,
  profile,
  profileKind,
  host,
  isolatedFromProfile,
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
  /** Already translated; only shown in the full description. */
  readonly profileKind: string;
  /** Which browser the page runs in. */
  readonly host: BrowserTabView["host"];
  /** Set when the tab was moved off this profile into a temporary environment. */
  readonly isolatedFromProfile?: string | undefined;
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
  const buttonClass = "h-7 shrink-0 whitespace-nowrap rounded-full px-2.5 text-[11.5px]";
  const hostDetail = t(`browser.hostDetail.${host}`);
  const profileDetail = `${t("browser.profileBadgeLabel")}: ${profile} (${profileKind}) · ${hostDetail}`;
  // "ephemeral" means the previous profile is unknown, so no sign-in is mentioned.
  const isolation =
    isolatedFromProfile === undefined
      ? null
      : isolatedFromProfile === "ephemeral"
        ? { status: t("browser.isolatedStatus"), detail: t("browser.isolatedDetail") }
        : {
            status: t("browser.isolatedSignedOutStatus"),
            detail: t("browser.isolatedSignedOutDetail", { profile: isolatedFromProfile }),
          };

  return (
    <div
      data-browser-control-bar
      className="@container relative flex h-[41px] shrink-0 items-center gap-2 border-t border-[var(--border)] px-3"
    >
      <Icon className={`size-3.5 shrink-0 @max-[340px]:hidden ${tone}`} strokeWidth={1.5} />
      <Tooltip content={isolation?.detail ?? `${status} · ${profileDetail}`} side="top">
        <span
          role="status"
          tabIndex={isolation ? 0 : undefined}
          className="min-w-0 truncate rounded-[4px] text-[12px] text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          {isolation && controlState === "manual" ? isolation.status : status}
          {isolation && <span className="sr-only">{isolation.detail}</span>}
        </span>
      </Tooltip>
      {/* The name truncates first; once under 3rem it wraps onto the clipped second line. */}
      <Tooltip content={isolation ? `${profileDetail} · ${isolation.detail}` : profileDetail} side="top">
        <span className="flex h-4 min-w-0 flex-1 flex-wrap overflow-hidden">
          <span aria-hidden="true" className="h-4 w-0" />
          <span
            aria-hidden="true"
            className="min-w-12 flex-1 basis-0 truncate text-right text-[11.5px] leading-4 text-[var(--fg-subtle)]"
          >
            {profile}
          </span>
          <span className="sr-only">{profileDetail}</span>
        </span>
      </Tooltip>
      <Tooltip content={hostDetail} side="top">
        <span aria-hidden="true" className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
          {t(`browser.host.${host}`)}
        </span>
      </Tooltip>
      {keyboardHint && (
        <span
          id={keyboardHint.id}
          className={
            keyboardHint.visible
              ? "pointer-events-none absolute right-2 bottom-full z-10 mb-1 max-w-[calc(100%-1rem)] rounded-[7px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 py-1 text-[11.5px] text-[var(--fg-muted)] shadow-[var(--shadow-control)]"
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
            <Play className="size-3 @max-[340px]:hidden" strokeWidth={1.5} />
            <span>{t("browser.signedInResume")}</span>
          </Button>
          {onReveal && (
            <IconButton size="sm" label={t("browser.revealWindow")} onClick={onReveal} className="shrink-0">
              <ExternalLink className="size-3.5" strokeWidth={1.5} />
            </IconButton>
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
