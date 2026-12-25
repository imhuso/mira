import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { pathKey } from "../../../store/projects-store.ts";
import { useSessionStore } from "../../../store/session-store.ts";
import {
  type UnattendedLedgerItemView,
  useUnattendedStore,
} from "../../../store/unattended-store.ts";
import { Button } from "../../ui/button.tsx";
import { UnattendedBlockerCard } from "../../unattended/UnattendedBlockerCard.tsx";
import { UnattendedReverseForm } from "../../unattended/UnattendedReverseForm.tsx";
import {
  formatDecisionStatusLabel,
  formatRelativeTimestamp,
  jumpToUnattendedSession,
} from "../../unattended/unattended-helpers.ts";

const VISIBLE_DECISIONS = 10;

function DecisionRow({
  entry,
  onJumped,
}: {
  readonly entry: UnattendedLedgerItemView;
  readonly onJumped?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const hasSession = useSessionStore((s) =>
    s.sessions.some((x) => x.id === entry.sessionId && x.status !== "disposed"),
  );
  const [reversing, setReversing] = useState(false);
  const active = (entry.status ?? "active") === "active";
  const canReverse = active && entry.reversible !== false;

  return (
    <li data-testid="hosting-decision" className="space-y-1 px-2 py-2">
      <div className="break-words text-[12.5px] font-medium leading-[18px] text-[var(--fg)]">
        {entry.summary}
      </div>
      {entry.choice && (
        <div className="break-words text-[11.5px] leading-4 text-[var(--fg)]">{entry.choice}</div>
      )}
      {entry.basis && (
        <div className="break-words text-[11px] leading-4 text-[var(--fg-muted)]">
          {entry.basis}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-[11px] leading-4 text-[var(--fg-subtle)]">
        <span className="tabular-nums">
          {formatRelativeTimestamp(entry.createdAt, i18n.language)}
        </span>
        <span>{formatDecisionStatusLabel(entry, t)}</span>
        <span className="ml-auto flex gap-1">
          {hasSession && (
            <Button
              size="sm"
              variant="ghost"
              className="touch-target h-6 px-2 text-[11px]"
              onClick={() => {
                jumpToUnattendedSession(entry.sessionId);
                onJumped?.();
              }}
            >
              {t("unattended.ledger.openOriginSession")}
            </Button>
          )}
          {canReverse && !reversing && (
            <Button
              size="sm"
              variant="secondary"
              className="touch-target h-6 px-2 text-[11px]"
              onClick={() => setReversing(true)}
            >
              {t("unattended.ledger.reverseBtn")}
            </Button>
          )}
        </span>
      </div>
      {canReverse && reversing && (
        <UnattendedReverseForm entryId={entry.id} onClose={() => setReversing(false)} />
      )}
    </li>
  );
}

/** What waits for the user first, then what was decided for them. */
export function HostingDecisions({
  cwd,
  onJumped,
}: {
  /** Limits both lists to one project; omitted shows every project. */
  readonly cwd?: string;
  readonly onJumped?: () => void;
}) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const allBlockers = useUnattendedStore((s) => s.blockers);
  const allDecisions = useUnattendedStore((s) => s.decisions);
  const refreshAll = useUnattendedStore((s) => s.refreshAll);
  const [step, setStep] = useState(0);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (connected) void refreshAll();
  }, [connected, refreshAll]);

  const key = cwd ? pathKey(cwd) : undefined;
  const inScope = (entry: UnattendedLedgerItemView) =>
    !key || pathKey(entry.repoRoot) === key;
  const blockers = allBlockers.filter((entry) => !entry.resolved && inScope(entry));
  const decisions = allDecisions.filter(inScope).sort((a, b) => b.createdAt - a.createdAt);
  const index = Math.min(step, blockers.length - 1);
  const blocker = blockers[index];
  if (!blocker && decisions.length === 0) return null;

  return (
    <div data-testid="hosting-decisions" className="min-w-0">
      {blocker && (
        <section data-testid="hosting-decisions-waiting">
          <h3 className="px-2 py-1 text-[11px] font-medium text-[var(--warning)]">
            {t("hosting.panel.decideTitle", { count: blockers.length })}
          </h3>
          <UnattendedBlockerCard
            key={blocker.id}
            blocker={blocker}
            stepIndex={index}
            totalSteps={blockers.length}
            variant="popover"
            keyboardActive={false}
            onStepChange={setStep}
            onAfterJumpSession={onJumped}
          />
        </section>
      )}
      {decisions.length > 0 && (
        <section data-testid="hosting-decisions-made">
          <h3 className="px-2 py-1 text-[11px] font-medium text-[var(--fg-muted)]">
            {t("hosting.panel.decidedTitle")}
          </h3>
          <ul className="divide-y divide-[var(--border)]">
            {(showAll ? decisions : decisions.slice(0, VISIBLE_DECISIONS)).map((entry) => (
              <DecisionRow key={entry.id} entry={entry} onJumped={onJumped} />
            ))}
          </ul>
          {!showAll && decisions.length > VISIBLE_DECISIONS && (
            <Button
              size="sm"
              variant="ghost"
              className="touch-target ml-1"
              onClick={() => setShowAll(true)}
            >
              {t("hosting.panel.showAll", { count: decisions.length })}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
