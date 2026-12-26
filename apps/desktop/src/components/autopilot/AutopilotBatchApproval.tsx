import { Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  type AutopilotPendingBatchApprovalView,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { toast } from "../../store/toast-store.ts";
import { IssueOriginIcon } from "../issues/IssueOriginIcon.tsx";
import { Button } from "../ui/button.tsx";
import { issueDisplayKey } from "./autopilot-helpers.ts";

export function AutopilotBatchApproval({
  approval,
  projectPath,
  busy,
}: {
  readonly approval: AutopilotPendingBatchApprovalView;
  readonly projectPath: string;
  readonly busy: boolean;
}) {
  const { t } = useTranslation();
  const advance = useAutopilotStore((s) => s.advance);

  const handleAdvance = async () => {
    try {
      await advance(projectPath, { async: true });
      toast.success(t("autopilot.panel.advanceStarted"));
    } catch (err) {
      toast.error(`${t("autopilot.panel.advanceFailed")}: ${formatUserError(err, t)}`);
    }
  };

  return (
    <div
      data-testid="autopilot-batch-approval-bar"
      className="shrink-0 border-t border-[var(--border)] bg-[color-mix(in_srgb,var(--warning)_6%,transparent)] px-4 py-2.5"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[12.5px] font-medium text-[var(--fg)]">
            {t("autopilot.panel.awaitingBatchTitle", { batch: approval.nextBatch })}
          </div>
          <div className="text-[11px] text-[var(--fg-muted)]">
            {t("autopilot.panel.awaitingBatchHint", { count: approval.candidates.length })}
          </div>
        </div>
        <Button
          size="sm"
          variant="primary"
          className="touch-target"
          disabled={busy}
          onClick={() => void handleAdvance()}
        >
          <Play strokeWidth={1.5} />
          {t("autopilot.panel.advanceBatch", { batch: approval.nextBatch })}
        </Button>
      </div>
      {approval.candidates.length > 0 && (
        <ul className="mt-2 max-h-24 space-y-1 overflow-y-auto">
          {approval.candidates.map((candidate) => (
            <li
              key={candidate.issueId}
              className="flex min-w-0 items-baseline gap-1.5 text-[12px] leading-[18px] text-[var(--fg)]"
            >
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--fg-muted)]">
                <IssueOriginIcon issueId={candidate.issueId} className="mr-1 align-[-2px]" />
                #{issueDisplayKey(candidate.issueId)}
              </span>
              <span className="truncate">{candidate.title}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
