import { Loader2, RefreshCw, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useSessionStore } from "../../store/session-store.ts";
import type { DesktopModelHealthEntry } from "../../store/session/types.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ModelDisplay } from "./ModelDisplay.tsx";
import { ModelHealthBadge } from "./ModelHealthBadge.tsx";
import { formatHealthRemaining } from "./model-health-format.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

export interface ModelHealthEntriesPanelProps {
  readonly entries: readonly DesktopModelHealthEntry[];
  readonly showHeader?: boolean;
  readonly className?: string;
}

/**
 * Shared list of active cooling / paused entries with explicit probe and reset
 * actions. Used by the settings retry section and the top-of-page banner.
 */
export function ModelHealthEntriesPanel({
  entries,
  showHeader = false,
  className,
}: ModelHealthEntriesPanelProps) {
  const { t } = useTranslation();
  const probeModelHealth = useSessionStore((s) => s.probeModelHealth);
  const clearModelHealth = useSessionStore((s) => s.clearModelHealth);
  const [now, setNow] = useState(() => Date.now());
  const [probingKey, setProbingKey] = useState<string | null>(null);
  const [clearingKey, setClearingKey] = useState<string | null>(null);

  useEffect(() => {
    if (entries.length === 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [entries.length]);

  const busy = probingKey !== null || clearingKey !== null;
  const currentNow = Math.max(now, Date.now());

  const handleProbe = async (entry: DesktopModelHealthEntry) => {
    if (busy) return;
    setProbingKey(entry.key);
    try {
      const res = await probeModelHealth(entry.key);
      if (res.ok) {
        toast.success(
          entry.kind === "manual-pause"
            ? t("models.healthProbePausedStill", { target: entry.key })
            : t("models.healthProbeRecovered", { target: entry.key }),
        );
      } else {
        toast.error(
          t("models.healthProbeStillUnavailable", {
            target: entry.key,
            reason: formatUserError(
              res.error ?? t("models.healthProbeFailedFallback"),
              t,
            ),
          }),
        );
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setProbingKey(null);
    }
  };

  const handleClear = async (target?: string) => {
    if (busy) return;
    setClearingKey(target ?? "__all__");
    try {
      await clearModelHealth(target ? { target } : { all: true });
      toast.success(
        target
          ? t("models.healthResumedOne", { target })
          : t("models.healthResumedAll"),
      );
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setClearingKey(null);
    }
  };

  return (
    <div className={className}>
      {showHeader && (
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-[11.5px] font-medium text-[var(--fg-muted)]">
            {t("models.retryActiveCooldownsTitle", { count: entries.length })}
          </span>
          {entries.length > 1 && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void handleClear()}
              className="h-6 gap-1 px-2 text-[11.5px]"
            >
              <RotateCcw className="size-3" strokeWidth={1.5} />
              {t("models.healthResumeAll")}
            </Button>
          )}
        </div>
      )}
      <div className="divide-y divide-[var(--border)]">
        {entries.map((entry) => {
          const isProbing = probingKey === entry.key;
          const canProbe = entry.scope === "model" || entry.kind !== "manual-pause";
          return (
            <div
              key={entry.key}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-[12px] first:pt-0 last:pb-0"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <ModelHealthBadge entry={entry} now={currentNow} />
                {entry.scope === "model" ? (
                  <ModelDisplay
                    model={entry.key}
                    iconSize={12}
                    detail
                    className="min-w-0 text-[12px] text-[var(--fg)]"
                  />
                ) : (
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--fg)]">
                    <ProviderIcon id={entry.key} size={12} className="shrink-0" />
                    <span className="min-w-0 truncate font-mono">{entry.key}</span>
                  </span>
                )}
                <span className="shrink-0 text-[11.5px] text-[var(--fg-muted)]">
                  {formatHealthRemaining(entry, currentNow, t)}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {canProbe && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    aria-busy={isProbing || undefined}
                    onClick={() => void handleProbe(entry)}
                    className="h-6 gap-1 px-2 text-[11.5px]"
                  >
                    {isProbing ? (
                      <Loader2 className="size-3 animate-spin" strokeWidth={1.5} />
                    ) : (
                      <RefreshCw className="size-3" strokeWidth={1.5} />
                    )}
                    {t("models.healthProbeAction")}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleClear(entry.key)}
                  className="h-6 shrink-0 gap-1 px-2 text-[11.5px]"
                >
                  <RotateCcw className="size-3" strokeWidth={1.5} />
                  {t("models.retryResetCooldown")}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
