import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  autopilotUserWait,
  findRunningAutopilotForSession,
  findTakenOverAutopilotForSession,
  resolveAutopilotProgress,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  appendAwaitingUser,
  formatAutopilotDriverLabel,
  formatAutopilotProgress,
} from "./autopilot-helpers.ts";
import { AutopilotSessionActionButton } from "./AutopilotSessionActionButton.tsx";
import { AutopilotStopControl } from "./AutopilotStopControl.tsx";
import { AutopilotWheelIcon } from "./AutopilotWheelIcon.tsx";

/** Shared by both variants so switching between them never changes the height. */
const BUTTON_CLASS = "h-6 shrink-0 px-2 text-[11px] [@media(pointer:coarse)]:h-11";

function BannerShell({
  active,
  children,
  actions,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
  readonly actions: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="mira-thread-gutter pb-1.5 pt-2">
      <div className="mira-thread-col">
        <div
          data-testid="autopilot-session-banner"
          data-variant={active ? "managed" : "taken-over"}
          className={cn(
            "ui-fade-up flex items-center justify-between gap-2.5 rounded-[10px] px-3 py-1.5 text-[12px]",
            active ? "mira-ap-banner" : "border border-[var(--border)] bg-[var(--surface)]",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <AutopilotWheelIcon active={active} className="size-3.5 shrink-0" />
            <span
              className={cn(
                "shrink-0 font-medium tracking-[0.02em]",
                active ? "text-[var(--info)]" : "text-[var(--fg-muted)]",
              )}
            >
              {t("autopilot.badge")}
            </span>
            {children}
          </div>
          <div className="flex shrink-0 items-center gap-1">{actions}</div>
        </div>
      </div>
    </div>
  );
}

/**
 * Cockpit-style HUD banner above the composer while the active session is
 * driven by Autopilot (AP). Sending a message keeps the session managed; the
 * user takes over explicitly, after which a neutral variant offers to hand the
 * session back.
 */
export function AutopilotSessionBanner() {
  const { t } = useTranslation();
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const byCwd = useAutopilotStore((s) => s.byCwd);

  if (!activeSessionId) return null;
  const match = findRunningAutopilotForSession(byCwd, activeSessionId);
  if (!match) {
    const held = findTakenOverAutopilotForSession(byCwd, activeSessionId);
    if (!held) return null;
    return (
      <BannerShell
        active={false}
        actions={
          <AutopilotSessionActionButton
            action="adopt"
            cwd={held.status.cwd}
            sessionId={activeSessionId}
            variant="secondary"
            className={BUTTON_CLASS}
          >
            {t("autopilot.banner.adopt")}
          </AutopilotSessionActionButton>
        }
      >
        <span className="hidden truncate text-[var(--fg-muted)] sm:inline">
          {t("autopilot.banner.takenOver")}
        </span>
        <span className="truncate text-[var(--fg-muted)] sm:hidden">
          {t("autopilot.banner.compactTakenOver")}
        </span>
      </BannerShell>
    );
  }

  const { status, item } = match;
  const wait = autopilotUserWait(item);
  const progress = resolveAutopilotProgress(status);
  const showsPool =
    status.mode === "rolling" || progress.target !== undefined || status.draining !== undefined;
  const progressText = appendAwaitingUser(
    status.draining
      ? t("autopilot.progress.draining", { left: status.draining.remaining })
      : formatAutopilotProgress(progress, t),
    progress.awaitingUser,
    t,
  );
  const driverDisplay = status.driver
    ? formatAutopilotDriverLabel(status.driver, t)
    : undefined;

  return (
    <BannerShell
      active
      actions={
        <>
          <AutopilotSessionActionButton
            action="takeover"
            cwd={status.cwd}
            sessionId={activeSessionId}
            variant="ghost"
            className={BUTTON_CLASS}
          >
            {t("autopilot.banner.takeover")}
          </AutopilotSessionActionButton>
          <AutopilotStopControl
            status={status}
            label={t("autopilot.banner.stop")}
            variant="ghost"
            className={cn(
              BUTTON_CLASS,
              "text-[var(--info)] hover:bg-[color-mix(in_srgb,var(--info)_12%,transparent)]",
            )}
          />
        </>
      }
    >
      {wait ? (
        <>
          <span className="hidden truncate text-[var(--fg)] sm:inline">
            {t(`autopilot.banner.waiting.${wait.reason}`, {
              progress: showsPool
                ? progressText
                : t("autopilot.panel.current", { batch: status.batch }),
            })}
          </span>
          <span className="truncate text-[var(--fg)] sm:hidden">
            {t(`autopilot.banner.compactWaiting.${wait.reason}`)}
          </span>
        </>
      ) : (
        <>
          <span className="hidden truncate text-[var(--fg)] sm:inline">
            {showsPool
              ? driverDisplay
                ? t("autopilot.banner.textRollingWithDriver", {
                    driver: driverDisplay,
                    progress: progressText,
                  })
                : t("autopilot.banner.textRolling", { progress: progressText })
              : driverDisplay
                ? t("autopilot.banner.textWithDriver", {
                    driver: driverDisplay,
                    batch: status.batch,
                  })
                : t("autopilot.banner.text", { batch: status.batch })}
          </span>
          <span className="truncate text-[var(--fg)] sm:hidden">
            {showsPool
              ? driverDisplay
                ? t("autopilot.banner.compactRollingWithDriver", {
                    driver: driverDisplay,
                    progress: progressText,
                  })
                : t("autopilot.banner.compactRolling", { progress: progressText })
              : driverDisplay
                ? t("autopilot.banner.compactWithDriver", {
                    driver: driverDisplay,
                    batch: status.batch,
                  })
                : t("autopilot.banner.compact", { batch: status.batch })}
          </span>
        </>
      )}
    </BannerShell>
  );
}
