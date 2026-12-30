import { ChevronRight } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import {
  autopilotUserWait,
  resolveAutopilotProgress,
  type AutopilotBatchView,
  type AutopilotItemView,
  type AutopilotPlanCandidateView,
  type AutopilotStatusView,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { IssueOriginIcon } from "../issues/IssueOriginIcon.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { HostingEmptySlots } from "../hosting/panel/HostingEmptySlots.tsx";
import { dayGroups } from "../hosting/panel/hosting-format.ts";
import { AutopilotExcludedSection } from "./AutopilotExcludedSection.tsx";
import { AutopilotItemRow } from "./AutopilotItemRow.tsx";
import { AutopilotSessionActionButton } from "./AutopilotSessionActionButton.tsx";
import { issueDisplayKey } from "./autopilot-helpers.ts";

const MAX_VISIBLE_QUEUED = 20;

function PanelTab({
  value,
  label,
  count,
  children,
}: {
  readonly value: string;
  readonly label: string;
  readonly count?: number | string;
  readonly children?: ReactNode;
}) {
  return (
    <TabsTrigger
      value={value}
      className="relative h-[34px] rounded-none px-0 text-[12.5px] after:absolute after:inset-x-0 after:bottom-0 after:h-[1.5px] after:bg-transparent hover:bg-transparent data-[state=active]:bg-transparent data-[state=active]:after:bg-[var(--fg)] [@media(pointer:coarse)]:h-11"
    >
      {label}
      {count !== undefined && (
        <span className="text-[11px] font-normal tabular-nums text-[var(--fg-muted)]">
          {count}
        </span>
      )}
      {children}
    </TabsTrigger>
  );
}

function EmptyHint({ children }: { readonly children: ReactNode }) {
  return <div className="px-2 py-8 text-center text-[12px] text-[var(--fg-subtle)]">{children}</div>;
}

function PriorityLabel({
  priority,
}: {
  readonly priority: AutopilotPlanCandidateView["priority"];
}) {
  const { t } = useTranslation();
  if (!priority) return null;
  return (
    <span
      data-testid="autopilot-priority"
      className={cn(
        "shrink-0 text-[11px] leading-[18px]",
        priority === "high" ? "text-[var(--fg)]" : "text-[var(--fg-subtle)]",
      )}
    >
      {t(`autopilot.panel.priority.${priority}`)}
    </span>
  );
}

function ItemList({
  items,
  onJump,
  handBack,
}: {
  readonly items: readonly AutopilotItemView[];
  readonly onJump: (sessionId: string) => void;
  /** Sessions that can be handed back, and the run that would take them. */
  readonly handBack?: { readonly cwd: string; readonly sessionIds: ReadonlySet<string> };
}) {
  const { t } = useTranslation();
  return (
    <ul className="space-y-0.5">
      {items.map((item, index) => (
        <AutopilotItemRow
          key={item.sessionId ?? item.issueId}
          item={item}
          index={index}
          onJump={onJump}
          action={
            item.sessionId &&
            item.state !== "running" &&
            handBack?.sessionIds.has(item.sessionId) ? (
              <AutopilotSessionActionButton
                action="adopt"
                cwd={handBack.cwd}
                sessionId={item.sessionId}
                variant="secondary"
                className="touch-target h-6 px-2 text-[11px]"
                aria-label={t("autopilot.banner.adopt")}
              >
                {t("autopilot.panel.adopt")}
              </AutopilotSessionActionButton>
            ) : undefined
          }
        />
      ))}
    </ul>
  );
}

/** Earlier batches, newest first as returned by Core; `undefined` while loading. */
function useBatchHistory(
  status: AutopilotStatusView,
  projectPath: string,
): readonly AutopilotBatchView[] | undefined {
  const { t } = useTranslation();
  const fetchBatches = useAutopilotStore((s) => s.fetchBatches);
  const [history, setHistory] = useState<readonly AutopilotBatchView[]>();
  const { batch, mode } = status;
  const itemCount = status.items.length;
  // Re-fetch when the batch rolls over or items change, not on every status object swap.
  // biome-ignore lint/correctness/useExhaustiveDependencies: itemCount is a refresh trigger
  useEffect(() => {
    if (mode === "rolling") return;
    let cancelled = false;
    fetchBatches(projectPath)
      .then((rows) => {
        if (!cancelled) setHistory(rows.filter((row) => row.batch !== batch));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setHistory([]);
        toast.error(`${t("autopilot.panel.loadFailed")}: ${formatUserError(err, t)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath, batch, mode, itemCount, fetchBatches, t]);
  return history;
}

export function AutopilotPanelTabs({
  status,
  projectPath,
  busy = false,
  onJump,
}: {
  readonly status: AutopilotStatusView;
  readonly projectPath: string;
  readonly busy?: boolean;
  readonly onJump: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const setTarget = useAutopilotStore((s) => s.setTarget);
  const history = useBatchHistory(status, projectPath);
  const progress = resolveAutopilotProgress(status);
  const isRolling = status.mode === "rolling";
  const active = status.items.filter((item) => item.state === "running");
  // Waiting items are pinned above every tab, longest wait first.
  const waiting = active
    .filter((item) => autopilotUserWait(item))
    .sort((a, b) => (a.userWait?.since ?? 0) - (b.userWait?.since ?? 0));
  const working = active.filter((item) => !autopilotUserWait(item));
  const waitingCount = waiting.length;
  const runningCount = working.length;
  const takenOver = status.enabled ? (status.takenOver ?? []) : [];
  const handBack = {
    cwd: status.cwd,
    sessionIds: new Set(takenOver.flatMap((item) => (item.sessionId ? [item.sessionId] : []))),
  };
  // Sessions taken over in earlier batches are no longer in `items`.
  const listedSessions = new Set(status.items.map((item) => item.sessionId));
  const earlierTakenOver = takenOver.filter((item) => !listedSessions.has(item.sessionId));
  // Failures first so they are never buried under delivered work, then newest first.
  const finished = [...earlierTakenOver, ...status.items]
    .map((item, order) => ({ item, order }))
    .filter(({ item }) => item.state !== "running")
    .sort(
      (a, b) =>
        Number(b.item.state === "failed") - Number(a.item.state === "failed") ||
        (b.item.finishedAt ?? 0) - (a.item.finishedAt ?? 0) ||
        b.order - a.order,
    )
    .map(({ item }) => item);
  const finishedByDay = dayGroups(finished, t, i18n.language);
  // A session already listed for this run is not repeated in history.
  const shownSessions = new Set(
    [...earlierTakenOver, ...status.items].flatMap((item) =>
      item.sessionId ? [item.sessionId] : [],
    ),
  );
  const historyBatches = history
    ?.map((batch) => ({
      ...batch,
      items: batch.items.filter((item) => !item.sessionId || !shownSessions.has(item.sessionId)),
    }))
    .filter((batch) => batch.items.length > 0);
  const failedCount = finished.filter((item) => item.state === "failed").length;
  const queued = status.enabled
    ? (status.queuedCandidates ?? []).slice(0, Math.min(MAX_VISIBLE_QUEUED, progress.remaining))
    : [];
  const hiddenQueued = progress.remaining - queued.length;
  const outOfScope = progress.outOfScope ?? 0;
  const outOfScopeCandidates: readonly AutopilotPlanCandidateView[] =
    status.enabled && outOfScope > 0
      ? (status.queuedCandidates ?? []).slice(
          progress.remaining,
          progress.remaining + MAX_VISIBLE_QUEUED,
        )
      : [];
  const hiddenOutOfScope = Math.max(0, outOfScope - outOfScopeCandidates.length);
  const excluded = status.enabled ? (status.excludedCandidates ?? []) : [];
  const onlyExcluded = progress.remaining === 0 && outOfScope === 0 && excluded.length > 0;
  const [outOfScopeOpen, setOutOfScopeOpen] = useState(false);
  const outOfScopePresence = useDisclosurePresence(outOfScopeOpen);

  const handleSwitchToAll = async () => {
    if (busy) return;
    try {
      await setTarget(projectPath, null);
    } catch (err) {
      toast.error(`${t("autopilot.panel.targetFailed")}: ${formatUserError(err, t)}`);
    }
  };

  // Chosen once per opening: live updates must not switch the tab under the user.
  const [tab, setTab] = useState(() =>
    status.enabled || active.length > 0 ? "running" : "finished",
  );

  const runningHint = status.dispatching
    ? t("autopilot.panel.dispatchingCurrent")
    : status.items.length > 0
      ? t("autopilot.panel.noneRunning")
      : t(isRolling ? "autopilot.panel.emptyRolling" : "autopilot.panel.emptyCurrent");

  const renderOutOfScopePreview = () => (
    <div
      className="ui-disclosure"
      data-open={outOfScopeOpen ? "true" : "false"}
    >
      <div className="ui-disclosure-inner" inert={!outOfScopeOpen || undefined}>
        {outOfScopePresence.mounted && (
          <div className="pt-2">
            <ul className="space-y-0.5">
              {outOfScopeCandidates.map((candidate) => (
                <li
                  key={candidate.issueId}
                  data-testid="autopilot-out-of-scope-item"
                  className="flex min-w-0 items-start gap-2 px-1 py-1 text-[12px] leading-[17px] text-[var(--fg-muted)]"
                >
                  <span className="flex h-[17px] shrink-0 items-center">
                    <StatusDot tone="idle" size="sm" />
                  </span>
                  <span className="line-clamp-2 min-w-0 flex-1 break-words">{candidate.title}</span>
                  <PriorityLabel priority={candidate.priority} />
                  <span className="shrink-0 font-mono text-[11px] leading-[17px] tabular-nums text-[var(--fg-subtle)]">
                    <IssueOriginIcon issueId={candidate.issueId} className="mr-1 align-[-2px]" />
                    #{issueDisplayKey(candidate.issueId)}
                  </span>
                </li>
              ))}
            </ul>
            {hiddenOutOfScope > 0 && (
              <div className="px-1 pt-1 text-[11px] text-[var(--fg-subtle)]">
                {t("autopilot.panel.outOfScopeMore", { count: hiddenOutOfScope })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
      <TabsList
        aria-label={t("autopilot.panel.tabsLabel")}
        className="shrink-0 gap-5 border-b border-[var(--border)] px-4"
      >
        <PanelTab
          value="running"
          label={t("autopilot.state.running")}
          // Free slots are not refilled while finishing up, so the limit would only mislead.
          count={
            isRolling && status.enabled && !status.draining
              ? `${runningCount}/${status.batchSize}`
              : runningCount
          }
        >
          {waitingCount > 0 && (
            <span className="text-[11px] font-normal tabular-nums text-[var(--warning)]">
              {t("autopilot.panel.summaryWaiting", { waiting: waitingCount })}
            </span>
          )}
        </PanelTab>
        {isRolling && (
          <PanelTab
            value="queued"
            label={t("autopilot.panel.tabQueued")}
            count={progress.remaining}
          />
        )}
        <PanelTab value="finished" label={t("autopilot.panel.tabFinished")} count={finished.length}>
          {failedCount > 0 && (
            <span className="text-[11px] font-normal tabular-nums text-[var(--danger)]">
              {t("autopilot.panel.summaryFailed", { failed: failedCount })}
            </span>
          )}
        </PanelTab>
        {!isRolling && <PanelTab value="history" label={t("autopilot.panel.history")} />}
      </TabsList>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2">
        {waiting.length > 0 && (
          <section
            data-testid="hosting-waiting"
            className="mb-2 border-b border-[var(--border)] pb-2"
          >
            <h3 className="px-2 pb-0.5 text-[11px] font-medium text-[var(--warning)]">
              {t("hosting.panel.waitingTitle")}
            </h3>
            <ul className="space-y-0.5">
              {waiting.map((item, index) => {
                const target = item.userWait?.sessionId ?? item.sessionId;
                return (
                  <AutopilotItemRow
                    key={item.sessionId ?? item.issueId}
                    item={item}
                    index={index}
                    onJump={onJump}
                    action={
                      target ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="touch-target h-6 px-2 text-[11px]"
                          onClick={() => onJump(target)}
                        >
                          {t("hosting.panel.handle")}
                        </Button>
                      ) : undefined
                    }
                  />
                );
              })}
            </ul>
          </section>
        )}
        <TabsContent value="running" className="outline-none">
          {working.length > 0 ? (
            <ItemList items={working} onJump={onJump} />
          ) : (
            waiting.length === 0 && <EmptyHint>{runningHint}</EmptyHint>
          )}
          <HostingEmptySlots status={status} />
        </TabsContent>

        <TabsContent value="queued" className="outline-none">
          {progress.remaining === 0 && outOfScope === 0 && excluded.length === 0 && (
            <EmptyHint>{t("autopilot.panel.emptyQueued")}</EmptyHint>
          )}
          {progress.remaining === 0 && outOfScope > 0 && (
            <div
              data-testid="autopilot-out-of-scope-empty"
              className="mx-1 mt-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3"
            >
              <div className="text-[12.5px] font-medium leading-[18px] text-[var(--fg)]">
                {t("autopilot.panel.goalFullTitle")}
              </div>
              <div className="mt-1 text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
                {t("autopilot.panel.goalFullDesc", { extra: outOfScope })}
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  className="touch-target"
                  disabled={busy}
                  onClick={() => void handleSwitchToAll()}
                >
                  {t("autopilot.panel.switchToAll")}
                </Button>
                {outOfScopeCandidates.length > 0 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="touch-target gap-1"
                    aria-expanded={outOfScopeOpen}
                    onClick={() => setOutOfScopeOpen((open) => !open)}
                  >
                    <ChevronRight
                      aria-hidden
                      strokeWidth={1.5}
                      className={cn(
                        "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                        outOfScopeOpen && "rotate-90",
                      )}
                    />
                    {outOfScopeOpen
                      ? t("autopilot.panel.hideOutOfScope")
                      : t("autopilot.panel.previewOutOfScope")}
                  </Button>
                )}
              </div>
              {outOfScopeCandidates.length > 0 && renderOutOfScopePreview()}
            </div>
          )}
          {progress.remaining > 0 && (
            <>
              <ul>
                {queued.map((candidate) => (
                  <li
                    key={candidate.issueId}
                    data-testid="autopilot-queued-item"
                    className="flex min-w-0 items-start gap-2.5 px-2 py-1.5"
                  >
                    <span className="flex h-[18px] shrink-0 items-center">
                      <StatusDot tone="idle" size="sm" />
                    </span>
                    <span className="line-clamp-2 min-w-0 flex-1 break-words text-[12.5px] leading-[18px] text-[var(--fg)]">
                      {candidate.title}
                    </span>
                    <PriorityLabel priority={candidate.priority} />
                    <span className="shrink-0 font-mono text-[11px] leading-[18px] tabular-nums text-[var(--fg-muted)]">
                      <IssueOriginIcon issueId={candidate.issueId} className="mr-1 align-[-2px]" />
                      #{issueDisplayKey(candidate.issueId)}
                    </span>
                  </li>
                ))}
              </ul>
              {hiddenQueued > 0 && (
                <div className="px-2 py-1 text-[11px] text-[var(--fg-muted)]">
                  {t("autopilot.panel.rollingQueuedMore", { count: hiddenQueued })}
                </div>
              )}
              {outOfScope > 0 && (
                <div
                  data-testid="autopilot-out-of-scope-banner"
                  className="mt-2 border-t border-[var(--border)] px-2 pt-2.5 pb-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
                      {t("autopilot.panel.outOfScopeHint", { extra: outOfScope })}
                    </span>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {outOfScopeCandidates.length > 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="touch-target gap-1"
                          aria-expanded={outOfScopeOpen}
                          onClick={() => setOutOfScopeOpen((open) => !open)}
                        >
                          <ChevronRight
                            aria-hidden
                            strokeWidth={1.5}
                            className={cn(
                              "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                              outOfScopeOpen && "rotate-90",
                            )}
                          />
                          {outOfScopeOpen
                            ? t("autopilot.panel.hideOutOfScope")
                            : t("autopilot.panel.previewOutOfScope")}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="touch-target"
                        disabled={busy}
                        onClick={() => void handleSwitchToAll()}
                      >
                        {t("autopilot.panel.switchToAll")}
                      </Button>
                    </div>
                  </div>
                  {outOfScopeCandidates.length > 0 && renderOutOfScopePreview()}
                </div>
              )}
            </>
          )}
          {excluded.length > 0 && (
            <AutopilotExcludedSection
              candidates={excluded}
              projectPath={projectPath}
              standalone={onlyExcluded}
            />
          )}
        </TabsContent>

        <TabsContent value="finished" className="outline-none">
          {finished.length > 0 ? (
            finishedByDay.map((day) => (
              <section key={day.key} data-testid="hosting-day" className="mb-1.5">
                <h3 className="px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--fg-muted)]">
                  {day.label}
                </h3>
                <ItemList items={day.items} onJump={onJump} handBack={handBack} />
              </section>
            ))
          ) : (
            <EmptyHint>{t("autopilot.panel.emptyFinished")}</EmptyHint>
          )}
        </TabsContent>

        <TabsContent value="history" className="outline-none">
          {historyBatches?.length === 0 && (
            <EmptyHint>{t("autopilot.panel.emptyHistory")}</EmptyHint>
          )}
          {historyBatches?.map((batch) => (
            <div key={batch.batch} data-testid="autopilot-history-batch" className="mb-2">
              <div className="px-2 py-1 text-[11px] font-medium tabular-nums text-[var(--fg-muted)]">
                {t("autopilot.panel.historyBatch", { batch: batch.batch })}
              </div>
              <ItemList items={batch.items} onJump={onJump} />
            </div>
          ))}
        </TabsContent>
      </div>
    </Tabs>
  );
}
