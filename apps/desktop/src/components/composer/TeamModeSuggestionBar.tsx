import { Users } from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { toast } from "../../store/toast-store.ts";

/**
 * The first message mentioned team mode but the intent was unclear, so
 * Core left team mode off and unlocked (`SessionSummary.teamModeSuggested`). Offer a
 * one-click switch that calls the registered `team.mode.set` command; Core clears the
 * hint once the mode changes.
 */
export const TeamModeSuggestionBar = memo(function TeamModeSuggestionBar({
  sessionId,
  open,
  cwd,
}: {
  readonly sessionId: string | null;
  readonly open: boolean;
  readonly cwd?: string;
}) {
  const { t } = useTranslation();
  const setTeamMode = useAgentHubStore((s) => s.setTeamMode);
  const [busy, setBusy] = useState(false);
  const effectiveOpen = open && Boolean(sessionId);

  const enable = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      await setTeamMode(sessionId, "on", cwd);
    } catch (err: unknown) {
      console.error("[team-mode] enable from suggestion failed", err);
      toast.error(t("agentHub.actions.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="ui-disclosure"
      data-open={effectiveOpen ? "true" : "false"}
      aria-hidden={!effectiveOpen || undefined}
    >
      <div className="ui-disclosure-inner" inert={!effectiveOpen || undefined}>
        <div
          role="status"
          data-testid="team-mode-suggestion-bar"
          className="mb-1.5 flex h-7 items-center justify-between gap-2 px-1.5 text-[12px] text-[var(--fg-muted)]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Users className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span className="min-w-0 truncate">{t("composer.teamSuggestion.text")}</span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void enable()}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-default disabled:opacity-60"
          >
            {t("composer.teamSuggestion.enable")}
          </button>
        </div>
      </div>
    </div>
  );
});
