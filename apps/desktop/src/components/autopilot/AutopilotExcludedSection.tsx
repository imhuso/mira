import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import {
  type AutopilotExcludedActionView,
  type AutopilotExcludedCandidateView,
  type AutopilotExcludedReason,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { toast } from "../../store/toast-store.ts";
import { IssueOriginIcon } from "../issues/IssueOriginIcon.tsx";
import { Button } from "../ui/button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { formatExcludedDetail, issueDisplayKey } from "./autopilot-helpers.ts";

const REASONS: readonly string[] = [
  "path_overlap",
  "branch_or_pr_exists",
  "unreleased_claim",
  "claim_expired",
  "external_author",
  "blocked_dependency",
  "parent_issue",
  "missing_required_comment",
  "active_session",
  "label_mismatch",
  "blocking_label",
  "other",
] satisfies readonly AutopilotExcludedReason[];

/** The one-tap fix offered for a held-back issue, if there is a safe one. */
function actionFor(
  item: AutopilotExcludedCandidateView,
  projectPath: string,
): AutopilotExcludedActionView | undefined {
  if (item.action?.kind === "release_claim") return item.action;
  if (item.reason !== "branch_or_pr_exists") return undefined;
  return {
    kind: "prune_worktrees",
    command: "git.worktree.prune",
    params: { project: projectPath, dryRun: false },
  };
}

/** Collapsible "can't queue yet (N)" list with the reason and a way forward per issue. */
export function AutopilotExcludedSection({
  candidates,
  projectPath,
  standalone,
}: {
  readonly candidates: readonly AutopilotExcludedCandidateView[];
  readonly projectPath: string;
  /** Nothing else is queued: explain why and show the list right away. */
  readonly standalone: boolean;
}) {
  const { t, i18n } = useTranslation();
  const runExcludedAction = useAutopilotStore((s) => s.runExcludedAction);
  const [userOpen, setUserOpen] = useState<boolean>();
  const [pending, setPending] = useState(false);
  const open = userOpen ?? standalone;
  const presence = useDisclosurePresence(open);

  const run = async (action: AutopilotExcludedActionView) => {
    const kind = action.kind === "release_claim" ? "release" : "prune";
    // Keep the list open even if the refreshed queue is no longer empty.
    setUserOpen(true);
    setPending(true);
    try {
      await runExcludedAction(projectPath, action);
      toast.success(t(`autopilot.panel.excluded.${kind}Done`));
    } catch (err) {
      toast.error(`${t(`autopilot.panel.excluded.${kind}Failed`)}: ${formatUserError(err, t)}`);
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      data-testid="autopilot-excluded"
      className={cn("px-2", !standalone && "mt-2 border-t border-[var(--border)] pt-1.5")}
    >
      {standalone && (
        <p className="pt-2 pb-1 text-[12px] leading-[17px] text-[var(--fg-muted)]">
          {t("autopilot.panel.excluded.emptyHint", { count: candidates.length })}
        </p>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="touch-target -ml-2 gap-1"
        aria-expanded={open}
        onClick={() => setUserOpen(!open)}
      >
        <ChevronRight
          aria-hidden
          strokeWidth={1.5}
          className={cn(
            "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
            open && "rotate-90",
          )}
        />
        <span className="tabular-nums">
          {t("autopilot.panel.excluded.title", { total: candidates.length })}
        </span>
      </Button>
      <div className="ui-disclosure" data-open={open ? "true" : "false"}>
        <div className="ui-disclosure-inner" inert={!open || undefined}>
          {presence.mounted && (
            <ul className="space-y-2.5 pt-1 pb-1">
              {candidates.map((item) => {
                const reason = REASONS.includes(item.reason) ? item.reason : "other";
                const action = actionFor(item, projectPath);
                return (
                  <li
                    key={item.issueId}
                    data-testid="autopilot-excluded-item"
                    className="flex min-w-0 items-start gap-2.5"
                  >
                    <span className="flex h-[18px] shrink-0 items-center">
                      <StatusDot tone={action ? "waiting" : "idle"} size="sm" />
                    </span>
                    <div className="min-w-0 flex-1 break-words">
                      <div className="flex min-w-0 items-start gap-2">
                        <span className="line-clamp-2 min-w-0 flex-1 text-[12.5px] leading-[18px] text-[var(--fg)]">
                          {item.title}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] leading-[18px] tabular-nums text-[var(--fg-muted)]">
                          <IssueOriginIcon issueId={item.issueId} className="mr-1 align-[-2px]" />
                          #{issueDisplayKey(item.issueId)}
                        </span>
                      </div>
                      <div className="text-[11px] font-medium leading-[16px] text-[var(--fg-muted)]">
                        {t(`autopilot.panel.excluded.reason.${reason}`)}
                      </div>
                      <div className="text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
                        {formatExcludedDetail(item, t, i18n.language)}
                      </div>
                      <div className="text-[11px] leading-[16px] text-[var(--fg-subtle)]">
                        {t(`autopilot.panel.excluded.hint.${reason}`)}
                      </div>
                      {action && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="touch-target mt-1.5"
                          disabled={pending}
                          onClick={() => void run(action)}
                        >
                          {t(
                            action.kind === "release_claim"
                              ? "autopilot.panel.excluded.releaseClaim"
                              : "autopilot.panel.excluded.pruneWorktrees",
                          )}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
