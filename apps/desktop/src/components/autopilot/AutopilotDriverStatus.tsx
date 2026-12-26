import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AutopilotStatusView } from "../../store/autopilot-store.ts";
import { useSecretaryStore } from "../../store/secretary-store.ts";
import { formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";

/** External driver activity and the latest automatic takeover of a running project. */
export function AutopilotDriverStatus({ status }: { readonly status: AutopilotStatusView }) {
  const { t, i18n } = useTranslation();
  // `null` means unknown, which is not the same as unavailable.
  const secretaryOff = useSecretaryStore((s) => s.enabled === false);
  const external = status.driver?.id === "external";
  const lastActivity = external ? status.driverLastActivityAt : undefined;
  const takeovers = status.driverTakeovers ?? [];
  const takeover = takeovers.at(-1);
  const earlier = takeovers.slice(0, -1).reverse();
  const needsSecretary = external && secretaryOff;
  const [showEarlier, setShowEarlier] = useState(false);
  if (lastActivity === undefined && !takeover && !needsSecretary) return null;

  const ago = (ts: number) => formatRelativeTimestamp(ts, i18n.language);

  const takeoverText = (entry: (typeof takeovers)[number]) =>
    t("autopilot.driverStatus.takeover", {
      time: ago(entry.at),
      driver: entry.fromDriverLabel,
      minutes: Math.max(1, Math.round(entry.idleMs / 60_000)),
      count: entry.pendingCount,
    });

  return (
    <div
      data-testid="autopilot-driver-status"
      className="mt-2 space-y-0.5 text-[11px] leading-4 text-[var(--fg-muted)]"
    >
      {lastActivity !== undefined && (
        <p>{t("autopilot.driverStatus.lastActivity", { time: ago(lastActivity) })}</p>
      )}
      {takeover && <p>{takeoverText(takeover)}</p>}
      {earlier.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={showEarlier}
            onClick={() => setShowEarlier((value) => !value)}
            className="touch-target cursor-pointer rounded-[4px] text-[var(--fg)] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
          >
            {t("hosting.panel.earlierTakeovers", { count: earlier.length })}
          </button>
          {showEarlier && (
            <ul className="max-h-24 space-y-0.5 overflow-y-auto">
              {earlier.map((entry) => (
                <li key={entry.at}>{takeoverText(entry)}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {needsSecretary && <p>{t("autopilot.driverStatus.needsSecretary")}</p>}
    </div>
  );
}
