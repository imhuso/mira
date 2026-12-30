import {
  secretaryDispatchBucket,
  type SecretaryDispatchStatus,
  type SecretaryDispatchView,
  type SecretaryProposalView,
} from "@mira/ui-api";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  Plus,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import { useProjectsStore } from "../store/projects-store.ts";
import { useSecretaryStore } from "../store/secretary-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import {
  SecretaryManagedSection,
  useSecretaryManagedProjects,
} from "./secretary/SecretaryManagedSection.tsx";
import { formatRelativeTimestamp } from "./unattended/unattended-helpers.ts";
import { PanelResizeHandle } from "./PanelResizeHandle.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { formatUserError } from "../lib/humanize-error.ts";
import { Switch } from "./ui/switch.tsx";

export interface SecretaryWorkbenchPanelProps {
  readonly open: boolean;
  readonly width: number;
  readonly maxWidth?: number;
  readonly overlay: boolean;
  readonly onSelectDispatchedSession: (sessionId: string, cwd: string) => void;
  readonly onNewSecretarySession: () => void;
  readonly onClose: () => void;
  /** Fills its container without the side-panel chrome (mobile shell). */
  readonly embedded?: boolean;
}

type WorkbenchTab = "board" | "trust";

const RECENT_PREVIEW = 15;
// Pure view state: remembered per device.
const RECENT_OPEN_KEY = "mira.secretary.recentOpen";

function statusTone(
  status: SecretaryDispatchStatus,
): "running" | "waiting" | "ok" | "error" | "idle" {
  switch (status) {
    case "running":
      return "running";
    case "needs-user":
    case "stalled":
      return "waiting";
    case "completed":
      return "ok";
    case "failed":
    case "blocked":
    case "interrupted":
      return "error";
  }
}

function SectionHeading({
  label,
  count,
}: {
  readonly label: string;
  readonly count?: number;
}) {
  return (
    <div className="flex items-center justify-between px-0.5 text-[11px] font-medium text-[var(--fg-subtle)]">
      <span>{label}</span>
      {count !== undefined && <span className="tabular-nums">{count}</span>}
    </div>
  );
}

export const SecretaryWorkbenchPanel = memo(function SecretaryWorkbenchPanel({
  open,
  width,
  maxWidth = 920,
  overlay,
  onSelectDispatchedSession,
  onNewSecretarySession,
  onClose,
  embedded = false,
}: SecretaryWorkbenchPanelProps) {
  const { t, i18n } = useTranslation();
  // Outside `wide` the app mounts this panel inside AdaptivePanel (drawer/sheet), which
  // owns width, backdrop and motion; the panel just fills it like the embedded shell.
  const layoutMode = useLayoutMode();
  const fill = embedded || layoutMode !== "wide";
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [willCollapse, setWillCollapse] = useState(false);
  const isDragging = dragWidth !== null;
  const effectiveWidth = dragWidth ?? width;
  const [tab, setTab] = useState<WorkbenchTab>("board");
  const [recentOpen, setRecentOpen] = useState(
    () => localStorage.getItem(RECENT_OPEN_KEY) === "1",
  );
  const [showAllRecent, setShowAllRecent] = useState(false);
  const board = useSecretaryStore((s) => s.board);
  const busyProposalId = useSecretaryStore((s) => s.busyProposalId);
  const fetchBoard = useSecretaryStore((s) => s.fetchBoard);
  const acceptProposal = useSecretaryStore((s) => s.acceptProposal);
  const rejectProposal = useSecretaryStore((s) => s.rejectProposal);
  const updateSecretaryConfig = useSecretaryStore(
    (s) => s.updateSecretaryConfig,
  );
  const revokeGrant = useSecretaryStore((s) => s.revokeGrant);
  const projects = useProjectsStore((s) => s.projects);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);

  useEffect(() => {
    if (open) {
      void fetchBoard();
    }
  }, [open, fetchBoard]);

  const pendingProposals = useMemo<readonly SecretaryProposalView[]>(
    () => (board?.proposals ?? []).filter((p) => p.status === "pending"),
    [board?.proposals],
  );

  const { needsYou, running, settled } = useMemo(() => {
    const needs: SecretaryDispatchView[] = [];
    const run: SecretaryDispatchView[] = [];
    const done: SecretaryDispatchView[] = [];
    for (const d of board?.dispatches ?? []) {
      const bucket = secretaryDispatchBucket(d);
      if (bucket === "needsYou") needs.push(d);
      else if (bucket === "running") run.push(d);
      else done.push(d);
    }
    // Failures first, then most recent.
    done.sort((a, b) => {
      const ea = statusTone(a.status) === "error" ? 0 : 1;
      const eb = statusTone(b.status) === "error" ? 0 : 1;
      return ea - eb || b.updatedAt - a.updatedAt;
    });
    return { needsYou: needs, running: run, settled: done };
  }, [board?.dispatches]);

  const managed = useSecretaryManagedProjects();
  // Questions and approvals in managed projects that the secretary may not answer itself.
  const waits = useMemo(
    () =>
      managed
        .flatMap((status) =>
          status.items.flatMap((item) =>
            item.userWait ? [{ cwd: status.cwd, item, wait: item.userWait }] : [],
          ),
        )
        .sort((a, b) => a.wait.since - b.wait.since),
    [managed],
  );
  const needsYouCount = pendingProposals.length + needsYou.length + waits.length;

  const trustedSet = useMemo(
    () => new Set(board?.config.trustedProjects ?? []),
    [board?.config.trustedProjects],
  );

  const ago = (ts: number) => formatRelativeTimestamp(ts, i18n.language);

  const handleAccept = async (id: string) => {
    try {
      await acceptProposal(id);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleReject = async (id: string) => {
    try {
      await rejectProposal(id);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleToggleTrusted = async (projectPath: string, projectId: string) => {
    if (!board) return;
    const current = board.config.trustedProjects;
    const isMatched = current.includes(projectId) || current.includes(projectPath);
    const next = isMatched
      ? current.filter((x) => x !== projectId && x !== projectPath)
      : [...current, projectPath];
    try {
      await updateSecretaryConfig({ trustedProjects: next });
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const toggleRecent = () => {
    setRecentOpen((v) => {
      localStorage.setItem(RECENT_OPEN_KEY, v ? "0" : "1");
      return !v;
    });
  };

  const renderDispatch = (d: SecretaryDispatchView, settledRow: boolean) => {
    const displayTitle = sessionTitles[d.sessionId] ?? d.title ?? d.goal;
    const detail = settledRow
      ? (d.lastOutcome ?? t(`secretary.dispatchStatus.${d.status}`))
      : t(`secretary.dispatchStatus.${d.status}`);
    return (
      <button
        key={d.sessionId}
        type="button"
        onClick={() => onSelectDispatchedSession(d.sessionId, d.cwd)}
        className="group/disp flex w-full cursor-pointer items-start gap-2 rounded-[7.5px] px-2 py-1.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
      >
        <span className="mt-[5px] shrink-0">
          <StatusDot tone={statusTone(d.status)} size="sm" />
        </span>
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex items-center gap-1.5">
            <span
              className={cn(
                "truncate text-[12.5px] text-[var(--fg)]",
                !settledRow && "font-medium",
              )}
            >
              {displayTitle}
            </span>
            {d.origin === "grant" ? (
              <span className="shrink-0 rounded-[4px] border border-[var(--border)] px-1 text-[11px] leading-[15px] text-[var(--fg-subtle)]">
                {t("secretary.grantOriginTag")}
              </span>
            ) : null}
            <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {ago(settledRow ? d.updatedAt : d.createdAt)}
            </span>
            <ArrowUpRight
              className="touch-reveal size-3.5 shrink-0 text-[var(--fg-subtle)] opacity-0 transition-opacity duration-[120ms] group-hover/disp:opacity-100"
              strokeWidth={1.5}
            />
          </span>
          <span
            className={cn(
              "block truncate text-[11.5px]",
              settledRow && statusTone(d.status) === "error"
                ? "text-[var(--danger)]"
                : "text-[var(--fg-muted)]",
            )}
          >
            {d.projectName ? `${d.projectName} · ` : ""}
            {detail}
            {!settledRow && d.autoContinueCount > 0
              ? ` · ${t("secretary.continues", {
                  count: d.autoContinueCount,
                  max: d.maxContinues,
                })}`
              : ""}
          </span>
        </span>
      </button>
    );
  };

  const visibleRecent = showAllRecent ? settled : settled.slice(0, RECENT_PREVIEW);

  return (
    <aside
      data-secretary-panel="true"
      style={fill ? undefined : { width: open ? `${effectiveWidth}px` : "0px" }}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      className={cn(
        embedded
          ? "flex h-full w-full flex-col overflow-hidden bg-[var(--bg)]"
          : fill
            ? "flex h-full w-full flex-col overflow-hidden bg-[var(--bg-sidebar)]"
            : isDragging
              ? "relative flex h-full shrink-0 flex-col overflow-hidden border-l border-[var(--border)] bg-[var(--bg-sidebar)] transition-opacity duration-[120ms] select-none"
              : "relative flex h-full shrink-0 flex-col overflow-hidden border-l border-[var(--border)] bg-[var(--bg-sidebar)] transition-[width,opacity] duration-[240ms] ease-[var(--ease)]",
        !fill && overlay && open && "fixed top-0 right-0 z-30 shadow-[var(--shadow-pop)]",
        !fill &&
          (open
            ? willCollapse
              ? "opacity-45"
              : "opacity-100"
            : "pointer-events-none border-l-0 opacity-0"),
      )}
    >
      {open && !overlay && !fill && (
        <PanelResizeHandle
          width={effectiveWidth}
          maxWidth={maxWidth}
          ariaLabel={t("secretary.resize")}
          onPreviewChange={(preview) => {
            setDragWidth(preview.width);
            setWillCollapse(preview.willCollapse);
          }}
          onCommitWidth={(next) => updateSettings({ secretaryWidth: next })}
          onCollapse={onClose}
        />
      )}
      <div
        style={fill ? undefined : { width: `${effectiveWidth}px` }}
        className={cn("flex h-full shrink-0 flex-col", fill && "w-full")}
      >
        <div
          data-window-drag-region
          className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3"
        >
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("secretary.workbenchTitle")}
          </span>
          <div className="flex shrink-0 items-center gap-0.5">
            <IconButton
              small
              className="touch-target"
              label={t("secretary.newConversation")}
              onClick={onNewSecretarySession}
            >
              <Plus strokeWidth={1.5} />
            </IconButton>
            <IconButton
              small
              className="touch-target"
              label={t("secretary.refresh")}
              onClick={() => void fetchBoard()}
            >
              <RefreshCw strokeWidth={1.5} />
            </IconButton>
            {!embedded && layoutMode !== "compact" && (
              <IconButton small className="touch-target" label={t("common.close")} onClick={onClose}>
                <X strokeWidth={1.5} />
              </IconButton>
            )}
          </div>
        </div>

        <div className="shrink-0 space-y-2 px-3 pt-2.5 pb-2">
          <SegmentedControl<WorkbenchTab>
            value={tab}
            onValueChange={setTab}
            size="sm"
            fullWidth
            options={[
              {
                value: "board",
                label: t("secretary.tabBoard"),
                ...(needsYouCount > 0 ? { count: needsYouCount } : {}),
              },
              {
                value: "trust",
                label: t("secretary.tabTrust"),
              },
            ]}
          />
          {tab === "board" && board && (
            <div className="flex items-center gap-3 px-0.5 text-[11.5px] text-[var(--fg-muted)] tabular-nums">
              <span>
                {t("secretary.summaryRunning", {
                  count: board.runningCount,
                  max: board.config.maxRunning,
                })}
              </span>
              <span
                className={cn(needsYouCount > 0 && "text-[var(--warning)]")}
              >
                {t("secretary.summaryNeedsYou", { count: needsYouCount })}
              </span>
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          {tab === "board" ? (
            <div className="space-y-4">
              {needsYouCount > 0 && (
                <section className="space-y-1.5">
                  <SectionHeading
                    label={t("secretary.needsYouHeading")}
                    count={needsYouCount}
                  />
                  <div className="space-y-1.5">
                    {waits.map(({ cwd, item, wait }) => (
                      <button
                        key={wait.requestId}
                        type="button"
                        onClick={() => onSelectDispatchedSession(wait.sessionId, cwd)}
                        className="flex w-full cursor-pointer items-start gap-2 rounded-[7.5px] px-2 py-1.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                      >
                        <span className="mt-[5px] shrink-0">
                          <StatusDot tone="waiting" size="sm" />
                        </span>
                        <span className="min-w-0 flex-1 space-y-0.5">
                          <span className="block truncate text-[12.5px] font-medium text-[var(--fg)]">
                            {wait.title ?? item.title}
                          </span>
                          <span className="block truncate text-[11.5px] text-[var(--fg-muted)]">
                            {t(`autopilot.wait.${wait.reason}`)}
                            {" · "}
                            {item.title}
                            {" · "}
                            {ago(wait.since)}
                          </span>
                        </span>
                      </button>
                    ))}
                    {pendingProposals.map((proposal) => {
                      const busy = busyProposalId === proposal.id;
                      return (
                        <div
                          key={proposal.id}
                          className="space-y-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface-raised)] p-2.5 shadow-[var(--shadow-control)]"
                        >
                          <div className="space-y-0.5">
                            <div className="flex items-baseline gap-2">
                              <span className="min-w-0 flex-1 text-[12.5px] font-medium text-[var(--fg)]">
                                {proposal.title}
                              </span>
                              <span className="shrink-0 text-[11px] tabular-nums text-[var(--fg-subtle)]">
                                {ago(proposal.createdAt)}
                              </span>
                            </div>
                            {proposal.projectName && (
                              <div className="text-[11.5px] text-[var(--fg-subtle)]">
                                {proposal.projectName}
                              </div>
                            )}
                            <p className="text-[12px] leading-[17px] text-[var(--fg-muted)]">
                              {proposal.summary}
                            </p>
                            {proposal.fullOriginalText && (
                              <div className="text-[12px] leading-[17px] text-[var(--fg-muted)]">
                                <div className="text-[11.5px] text-[var(--fg-subtle)]">
                                  {t("secretary.fullOriginal")}
                                </div>
                                <p className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words">
                                  {proposal.fullOriginalText}
                                </p>
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={busy}
                              onClick={() => void handleAccept(proposal.id)}
                            >
                              <Check strokeWidth={1.5} />
                              <span>{t("secretary.acceptProposal")}</span>
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => void handleReject(proposal.id)}
                            >
                              <span>{t("secretary.rejectProposal")}</span>
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                    {needsYou.length > 0 && (
                      <div className="space-y-1">
                        {needsYou.map((d) => renderDispatch(d, false))}
                      </div>
                    )}
                  </div>
                </section>
              )}

              <SecretaryManagedSection />

              <section className="space-y-1.5">
                <SectionHeading
                  label={t("secretary.runningHeading")}
                  count={running.length}
                />
                {running.length === 0 ? (
                  <p className="px-1 py-1.5 text-[12px] text-[var(--fg-subtle)]">
                    {t("secretary.emptyActiveDispatches")}
                  </p>
                ) : (
                  <div className="space-y-1">
                    {running.map((d) => renderDispatch(d, false))}
                  </div>
                )}
              </section>

              {(board?.schedules.length ?? 0) > 0 && (
                <section className="space-y-1.5 border-t border-[var(--border)] pt-3">
                  <SectionHeading label={t("secretary.schedulesHeading")} />
                  <div className="space-y-1">
                    {board?.schedules.map((sch) => (
                      <div
                        key={sch.id}
                        className={cn(
                          "flex items-center gap-2 rounded-[7.5px] px-2 py-1.5 text-[12px]",
                          !sch.enabled && "opacity-50",
                        )}
                      >
                        <Clock
                          className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                          strokeWidth={1.5}
                        />
                        <span className="min-w-0 flex-1 truncate text-[var(--fg)]">
                          {sch.name}
                        </span>
                        <span className="shrink-0 text-[11px] tabular-nums text-[var(--fg-subtle)]">
                          {!sch.enabled
                            ? t("secretary.scheduleDisabled")
                            : sch.nextRunAt
                              ? ago(sch.nextRunAt)
                              : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {settled.length > 0 && (
                <section className="border-t border-[var(--border)] pt-3">
                  <button
                    type="button"
                    aria-expanded={recentOpen}
                    aria-controls="secretary-recent-panel"
                    onClick={toggleRecent}
                    className="flex w-full cursor-pointer items-center justify-between rounded-[6px] px-0.5 text-[11px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg-muted)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                  >
                    <span className="inline-flex items-center gap-1">
                      <ChevronRight
                        aria-hidden="true"
                        className={cn(
                          "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                          recentOpen && "rotate-90",
                        )}
                        strokeWidth={1.5}
                      />
                      <span>{t("secretary.recentDispatches")}</span>
                    </span>
                    <span className="tabular-nums">{settled.length}</span>
                  </button>
                  <div
                    id="secretary-recent-panel"
                    className="ui-disclosure"
                    data-open={recentOpen ? "true" : "false"}
                    inert={!recentOpen || undefined}
                  >
                    <div className="ui-disclosure-inner">
                      <div className="space-y-1 pt-1.5">
                        {visibleRecent.map((d) => renderDispatch(d, true))}
                        {settled.length > RECENT_PREVIEW && (
                          <button
                            type="button"
                            onClick={() => setShowAllRecent((v) => !v)}
                            className="w-full cursor-pointer rounded-[7.5px] px-2 py-1.5 text-left text-[11.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                          >
                            {showAllRecent
                              ? t("secretary.showLess")
                              : t("secretary.showAll", { count: settled.length })}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </section>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <p className="px-0.5 text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
                {t("secretary.presenceAutonomyDesc")}
              </p>

              <section className="space-y-1.5">
                <SectionHeading label={t("secretary.trustedProjectsLabel")} />
                <p className="px-0.5 text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
                  {t("secretary.trustedProjectsDesc")}
                </p>
                {projects.length === 0 ? (
                  <p className="px-1 py-1 text-[12px] text-[var(--fg-subtle)]">
                    {t("sidebar.noProjects")}
                  </p>
                ) : (
                  <div className="space-y-0.5 pt-1">
                    {projects.map((proj) => {
                      const checked =
                        trustedSet.has(proj.id) || trustedSet.has(proj.path);
                      return (
                        <label
                          key={proj.id}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded-[7.5px] px-2 py-1.5 text-[12.5px] text-[var(--fg)] transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                        >
                          <span className="min-w-0 truncate">{proj.name}</span>
                          <Switch
                            size="sm"
                            checked={checked}
                            aria-label={proj.name}
                            onCheckedChange={() =>
                              void handleToggleTrusted(proj.path, proj.id)
                            }
                          />
                        </label>
                      );
                    })}
                  </div>
                )}
              </section>

              {(board?.grants.length ?? 0) > 0 && (
                <section className="space-y-1.5 border-t border-[var(--border)] pt-3">
                  <SectionHeading label={t("secretary.grantsHeading")} />
                  <p className="px-0.5 text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
                    {t("secretary.grantsDesc")}
                  </p>
                  <div className="space-y-0.5">
                    {board?.grants.map((g) => (
                      <div
                        key={g.sessionId}
                        className="flex items-center gap-2 rounded-[7.5px] px-2 py-1.5 text-[12px]"
                      >
                        <ShieldCheck
                          className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                          strokeWidth={1.5}
                        />
                        <span className="min-w-0 flex-1 space-y-0.5">
                          <span className="block truncate text-[12.5px] text-[var(--fg)]">
                            {g.sessionTitle ?? g.sessionId.slice(0, 8)}
                          </span>
                          <span className="block truncate text-[11.5px] text-[var(--fg-muted)]">
                            {g.projectName ? `${g.projectName} · ` : ""}
                            {ago(g.createdAt)}
                          </span>
                        </span>
                        <IconButton
                          small
                          label={t("secretary.revokeGrant")}
                          onClick={() => void revokeGrant(g.sessionId)}
                        >
                          <X strokeWidth={1.5} />
                        </IconButton>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
});
