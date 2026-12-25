import {
  AlertTriangle,
  Check,
  ChevronDown,
  CircleDashed,
  ClipboardCheck,
  ClipboardList,
  History,
  ListChecks,
  MessageSquarePlus,
  Play,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { humanizeError } from "../../lib/humanize-error.ts";
import { getCoreClient } from "../../store/session-store.ts";
import type {
  PlanExecutionReport,
  PlanSnapshot,
  PlanState,
  SessionStatus,
} from "../../store/session/types.ts";
import { toast } from "../../store/toast-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { type PermissionMode, PermissionPicker } from "../PermissionPicker.tsx";

interface PlanSection {
  readonly id: string;
  readonly heading: string;
  readonly body: string;
}

/** Splits plan.md into `##` sections (fenced code aware) for per-section comments. */
export function splitPlanSections(markdown: string): readonly PlanSection[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  const sections: { heading: string; lines: string[] }[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence) {
      const m = /^##\s+(.+?)\s*#*$/.exec(line);
      if (m?.[1]) {
        current = { heading: m[1].trim(), lines: [] };
        sections.push(current);
        continue;
      }
    }
    if (current) current.lines.push(line);
    else if (!/^#\s+/.test(line) && line.trim()) {
      current = { heading: "概述", lines: [line] };
      sections.push(current);
    }
  }
  if (sections.length === 0) return [{ id: "sec-0", heading: "Plan", body: trimmed }];
  return sections.map((s, idx) => ({
    id: `sec-${idx}`,
    heading: s.heading,
    body: s.lines.join("\n").trim(),
  }));
}

function formatShortTime(ts: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(
      new Date(ts),
    );
  } catch {
    return new Date(ts).toISOString();
  }
}

const ghostBtn =
  "touch-target inline-flex h-[28px] shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:border-[var(--border-strong)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-default disabled:opacity-50";

/**
 * Single surface for the whole plan-mode loop: one dock above the
 * composer that follows `planState` — planning (status + exit), awaiting
 * approval (full plan, section comments, revisions, approve / revise / discard),
 * executing (status + read-only plan + finish). Nothing lives in side panels.
 */
export const PlanDock = memo(function PlanDock({
  sessionId,
  state,
  sessionStatus,
  defaultPermissionMode,
}: {
  readonly sessionId: string | null;
  readonly state: PlanState;
  readonly sessionStatus?: SessionStatus;
  readonly defaultPermissionMode?: PermissionMode;
}) {
  const { t, i18n } = useTranslation();
  const open = Boolean(sessionId) && state !== "off";
  const [snapshot, setSnapshot] = useState<PlanSnapshot | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [execPermission, setExecPermission] = useState<PermissionMode>(
    defaultPermissionMode && defaultPermissionMode !== "review" ? defaultPermissionMode : "auto",
  );
  const [reviseOpen, setReviseOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [commentingSection, setCommentingSection] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null);
  const [report, setReport] = useState<PlanExecutionReport | null>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);

  // Awaiting approval is the moment to read the plan: expand it automatically.
  useEffect(() => {
    setExpanded(state === "awaiting_approval");
    setReviseOpen(false);
    setCommentingSection(null);
    setConfirmFinish(false);
  }, [state, sessionId]);

  useEffect(() => {
    setExecPermission(
      defaultPermissionMode && defaultPermissionMode !== "review" ? defaultPermissionMode : "auto",
    );
  }, [defaultPermissionMode, sessionId]);

  const fetchPlan = useCallback(async () => {
    if (!sessionId) return;
    try {
      const snap = await getCoreClient().query<{ sessionId: string }, PlanSnapshot>({
        name: "session.plan.show",
        params: { sessionId },
      });
      setSnapshot(snap);
    } catch {
      // Transient; the next session.plan.updated event refreshes.
    }
  }, [sessionId]);

  useEffect(() => {
    setSnapshot(null);
    if (!open || !sessionId) return;
    void fetchPlan();
    return getCoreClient().subscribe<{ sessionId?: string }>("session.plan.updated", (ev) => {
      if (ev.payload?.sessionId === sessionId) void fetchPlan();
    });
  }, [fetchPlan, open, sessionId]);

  const executing = open && state === "executing";
  const fetchReport = useCallback(async () => {
    if (!sessionId) return;
    try {
      setReport(
        await getCoreClient().query<{ sessionId: string }, PlanExecutionReport>({
          name: "session.plan.report",
          params: { sessionId },
        }),
      );
    } catch {
      // Transient; refreshed on the next plan/todo/status change.
    }
  }, [sessionId]);

  useEffect(() => {
    setReport(null);
  }, [executing, sessionId]);

  // Planned vs actual facts: refresh on plan and todo changes and on every turn boundary.
  useEffect(() => {
    if (!executing || !sessionId) return;
    void fetchReport();
    const client = getCoreClient();
    const onEvent = (ev: { payload?: { sessionId?: string } }) => {
      if (ev.payload?.sessionId === sessionId) void fetchReport();
    };
    const unsubs = [
      client.subscribe<{ sessionId?: string }>("session.plan.updated", onEvent),
      client.subscribe<{ sessionId?: string }>("session.todo.updated", onEvent),
    ];
    return () => {
      for (const u of unsubs) u();
    };
  }, [executing, fetchReport, sessionId, sessionStatus]);

  const run = async (key: string, fn: () => Promise<unknown>) => {
    if (!sessionId || busy) return;
    setBusy(key);
    try {
      await fn();
    } catch (err: unknown) {
      toast.error(humanizeError(err, t).title);
    } finally {
      setBusy(null);
    }
  };

  const dispatch = <P,>(name: string, payload: P) =>
    getCoreClient().dispatch<P, PlanSnapshot>({ name, payload });

  const sections = useMemo(() => splitPlanSections(snapshot?.content ?? ""), [snapshot?.content]);
  const comments = snapshot?.comments ?? [];
  const revisions = snapshot?.revisions ?? [];
  const version = revisions.at(-1)?.version;
  const hasPlan = sections.length > 0;
  const awaiting = state === "awaiting_approval";

  const notStarted =
    executing && report !== null && !report.started && sessionStatus !== "running";
  const executionFailed = executing && Boolean(snapshot?.executionError);
  const offPlan = report?.outOfPlanFiles.length ?? 0;
  const todosLeft = report ? report.todos.total - report.todos.done : 0;

  const statusText =
    state === "planning"
      ? hasPlan
        ? t("plan.dock.planningDraft")
        : t("plan.dock.planningEmpty")
      : awaiting
        ? t("plan.dock.awaiting")
        : executionFailed
          ? t("plan.dock.execFailed")
          : notStarted
            ? t("plan.dock.execNotStarted")
            : report
              ? t("plan.dock.execProgress", {
                  done: report.todos.done,
                  total: report.todos.total,
                  files: report.writtenFiles.length,
                })
              : t("plan.dock.executing");

  const handleFinish = () => {
    if (!confirmFinish && executing && report && (todosLeft > 0 || report.writtenFiles.length === 0)) {
      setConfirmFinish(true);
      setExpanded(true);
      return;
    }
    void run("off", () => dispatch("session.plan.off", { sessionId }));
  };

  const handleRevise = () =>
    run("revise", async () => {
      await dispatch("session.plan.revise", { sessionId, feedback: feedback.trim() });
      setFeedback("");
      setReviseOpen(false);
    });

  return (
    <div className="ui-disclosure" data-open={open ? "true" : "false"} aria-hidden={!open || undefined}>
      <div className="ui-disclosure-inner" inert={!open || undefined}>
        <section
          aria-label={t("plan.dock.label")}
          data-testid="plan-dock"
          data-plan-state={state}
          className={cn(
            "mb-2 rounded-[12px] border bg-[var(--surface-raised)] text-[12.5px] text-[var(--fg)] transition-colors duration-[160ms] ease-[var(--ease)]",
            awaiting ? "border-[var(--border-strong)]" : "border-[var(--border)]",
          )}
        >
          {/* Header: always one line, same height in every state. */}
          <div className="flex min-h-10 items-center gap-2 px-2.5 py-1.5">
            <span
              className={cn(
                "inline-flex size-6 shrink-0 items-center justify-center rounded-[7px]",
                state === "executing"
                  ? "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]"
                  : awaiting
                    ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]"
                    : "bg-[color-mix(in_srgb,var(--tone-read)_12%,transparent)] text-[var(--tone-read)]",
              )}
            >
              {state === "executing" ? (
                <ListChecks className="size-3.5" strokeWidth={1.5} />
              ) : awaiting ? (
                <ClipboardCheck className="size-3.5" strokeWidth={1.5} />
              ) : (
                <ClipboardList className="size-3.5" strokeWidth={1.5} />
              )}
            </span>
            <button
              type="button"
              disabled={!hasPlan}
              aria-expanded={hasPlan ? expanded : undefined}
              onClick={() => setExpanded((v) => !v)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left disabled:cursor-default"
            >
              <span className="shrink-0 font-medium">{t(`plan.states.${state}`)}</span>
              {version !== undefined && (
                <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                  v{version}
                </span>
              )}
              <span
                className={cn(
                  "min-w-0 truncate text-[12px]",
                  executionFailed || notStarted || offPlan > 0
                    ? "text-[var(--warning)]"
                    : "text-[var(--fg-muted)]",
                )}
              >
                {statusText}
                {executing && !executionFailed && !notStarted && offPlan > 0
                  ? ` · ${t("plan.dock.offPlanCount", { count: offPlan })}`
                  : ""}
              </span>
              {hasPlan && (
                <ChevronDown
                  className={cn(
                    "ml-auto size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                    expanded && "rotate-180",
                  )}
                  strokeWidth={1.5}
                />
              )}
            </button>
            {(executionFailed || notStarted) && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void run("start", () => dispatch("session.plan.start", { sessionId }))}
                className="touch-target inline-flex h-[28px] shrink-0 cursor-pointer items-center gap-1 rounded-[7px] bg-[var(--brand)] px-2.5 text-[12px] font-medium text-[var(--brand-fg)] transition-opacity duration-[120ms] ease-[var(--ease)] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-default disabled:opacity-50"
              >
                <Play className="size-3.5" strokeWidth={1.75} />
                <span>{executionFailed ? t("plan.dock.retryExec") : t("plan.dock.startExec")}</span>
              </button>
            )}
            {!awaiting && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={handleFinish}
                className={ghostBtn}
              >
                <X className="size-3.5" strokeWidth={1.5} />
                <span>{state === "executing" ? t("plan.dock.finish") : t("plan.dock.exit")}</span>
              </button>
            )}
          </div>

          {/* Finish guard: unfinished todos or no file changes need an explicit confirmation. */}
          <div className="ui-disclosure" data-open={confirmFinish ? "true" : "false"}>
            <div className="ui-disclosure-inner" inert={!confirmFinish || undefined}>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-3 py-2 text-[12px]">
                <span className="flex min-w-0 items-center gap-1.5 text-[var(--warning)]">
                  <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.5} />
                  <span>
                    {todosLeft > 0
                      ? t("plan.dock.finishTodosLeft", { count: todosLeft })
                      : t("plan.dock.finishNoChanges")}
                  </span>
                </span>
                <span className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setConfirmFinish(false)}
                    className="touch-target inline-flex h-6 cursor-pointer items-center rounded-[6px] px-2 text-[11.5px] text-[var(--fg-muted)] hover:bg-[var(--hover)]"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={handleFinish}
                    className="touch-target inline-flex h-6 cursor-pointer items-center rounded-[6px] bg-[var(--fg)] px-2 text-[11.5px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
                  >
                    {t("plan.dock.finishAnyway")}
                  </button>
                </span>
              </div>
            </div>
          </div>

          {/* Plan body: sections with inline comments (comments only while awaiting approval). */}
          <div className="ui-disclosure" data-open={expanded && hasPlan ? "true" : "false"}>
            <div className="ui-disclosure-inner" inert={!(expanded && hasPlan) || undefined}>
              <div className="max-h-[min(50vh,420px)] space-y-2.5 overflow-y-auto border-t border-[var(--border)] px-3 py-2.5">
                {executing && report && (
                  <div data-testid="plan-exec-report" className="space-y-1.5">
                    <h3 className="text-[13px] font-medium">{t("plan.dock.reportTitle")}</h3>
                    {snapshot?.executionError && (
                      <div className="rounded-[6px] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-2 py-1 text-[12px] text-[var(--warning)]">
                        {humanizeError(new Error(snapshot.executionError), t).title}
                      </div>
                    )}
                    {report.plannedFiles.length === 0 && report.writtenFiles.length === 0 ? (
                      <div className="text-[12px] text-[var(--fg-muted)]">{t("plan.dock.reportEmpty")}</div>
                    ) : (
                      <ul className="space-y-0.5 font-mono text-[11.5px]">
                        {report.plannedFiles.map((f) => {
                          const pending = report.untouchedFiles.includes(f);
                          return (
                            <li key={`p:${f}`} className="flex items-center gap-1.5">
                              {pending ? (
                                <CircleDashed className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                              ) : (
                                <Check className="size-3.5 shrink-0 text-[var(--success)]" strokeWidth={1.75} />
                              )}
                              <span className={cn("min-w-0 truncate", pending && "text-[var(--fg-muted)]")}>{f}</span>
                              <span className="shrink-0 font-sans text-[11px] text-[var(--fg-subtle)]">
                                {pending ? t("plan.dock.fileUntouched") : t("plan.dock.fileChanged")}
                              </span>
                            </li>
                          );
                        })}
                        {report.outOfPlanFiles.map((f) => (
                          <li key={`o:${f}`} className="flex items-center gap-1.5 text-[var(--warning)]">
                            <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.5} />
                            <span className="min-w-0 truncate">{f}</span>
                            <span className="shrink-0 font-sans text-[11px]">{t("plan.dock.fileOffPlan")}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    {report.opaqueWrites && (
                      <div className="text-[11.5px] text-[var(--fg-muted)]">{t("plan.dock.opaqueWrites")}</div>
                    )}
                  </div>
                )}
                {sections.map((sec) => {
                  const secComments = comments.filter((c) => c.section === sec.heading);
                  const isCommenting = commentingSection === sec.heading;
                  return (
                    <div key={sec.id} className="group/sec">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-[13px] font-medium">{sec.heading}</h3>
                        {awaiting && (
                          <button
                            type="button"
                            aria-label={t("plan.dock.addComment")}
                            onClick={() => {
                              setCommentingSection(isCommenting ? null : sec.heading);
                              setCommentDraft("");
                            }}
                            className="touch-target inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                          >
                            <MessageSquarePlus className="size-3.5" strokeWidth={1.5} />
                            <span>{t("plan.dock.comment")}</span>
                          </button>
                        )}
                      </div>
                      {sec.body && (
                        <div className="text-[12.5px] leading-[19px]">
                          <MarkdownContent content={sec.body} />
                        </div>
                      )}
                      {secComments.map((c) => (
                        <div
                          key={c.id}
                          className="mt-1.5 flex items-start gap-2 rounded-[6px] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-2 py-1 text-[12px]"
                        >
                          <span className="min-w-0 flex-1 whitespace-pre-wrap">{c.text}</span>
                          {awaiting && (
                            <button
                              type="button"
                              disabled={busy !== null}
                              aria-label={t("plan.dock.removeComment")}
                              onClick={() =>
                                void run("comment", async () =>
                                  setSnapshot(
                                    await dispatch("session.plan.comment.remove", {
                                      sessionId,
                                      commentId: c.id,
                                    }),
                                  ),
                                )
                              }
                              className="touch-target inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--danger)]"
                            >
                              <Trash2 className="size-3" strokeWidth={1.5} />
                            </button>
                          )}
                        </div>
                      ))}
                      <div className="ui-disclosure" data-open={isCommenting ? "true" : "false"}>
                        <div className="ui-disclosure-inner" inert={!isCommenting || undefined}>
                          <div className="mt-1.5 space-y-1.5">
                            <textarea
                              rows={2}
                              value={commentDraft}
                              onChange={(e) => setCommentDraft(e.target.value)}
                              placeholder={t("plan.dock.commentPlaceholder")}
                              className="ui-input w-full resize-none text-[13px]"
                            />
                            <div className="flex justify-end gap-1">
                              <button
                                type="button"
                                onClick={() => setCommentingSection(null)}
                                className="touch-target inline-flex h-6 cursor-pointer items-center rounded-[6px] px-2 text-[11.5px] text-[var(--fg-muted)] hover:bg-[var(--hover)]"
                              >
                                {t("common.cancel")}
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null || !commentDraft.trim()}
                                onClick={() =>
                                  void run("comment", async () => {
                                    setSnapshot(
                                      await dispatch("session.plan.comment.add", {
                                        sessionId,
                                        section: sec.heading,
                                        text: commentDraft.trim(),
                                      }),
                                    );
                                    setCommentDraft("");
                                    setCommentingSection(null);
                                  })
                                }
                                className="touch-target inline-flex h-6 cursor-pointer items-center rounded-[6px] bg-[var(--fg)] px-2 text-[11.5px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
                              >
                                {t("plan.dock.saveComment")}
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {revisions.length > 1 && (
                  <div className="border-t border-[var(--border)] pt-2">
                    <button
                      type="button"
                      aria-expanded={historyOpen}
                      onClick={() => setHistoryOpen((v) => !v)}
                      className="flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                    >
                      <History className="size-3.5" strokeWidth={1.5} />
                      <span>{t("plan.dock.revisions", { count: revisions.length })}</span>
                    </button>
                    <div className="ui-disclosure" data-open={historyOpen ? "true" : "false"}>
                      <div className="ui-disclosure-inner" inert={!historyOpen || undefined}>
                        <div className="mt-1.5 space-y-1">
                          {[...revisions].reverse().map((rev) => {
                            const isSel = selectedRevision === rev.version;
                            return (
                              <div key={rev.version}>
                                <button
                                  type="button"
                                  onClick={() => setSelectedRevision(isSel ? null : rev.version)}
                                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-1.5 py-1 text-left text-[12px] hover:bg-[var(--hover)]"
                                >
                                  <span className="min-w-0 truncate">
                                    <span className="font-mono tabular-nums">v{rev.version}</span>
                                    {rev.summary ? ` · ${rev.summary}` : ""}
                                  </span>
                                  <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                                    {formatShortTime(rev.updatedAt, i18n.language)}
                                  </span>
                                </button>
                                <div className="ui-disclosure" data-open={isSel ? "true" : "false"}>
                                  <div className="ui-disclosure-inner" inert={!isSel || undefined}>
                                    <pre className="mt-1 max-h-48 overflow-auto rounded-[6px] bg-[var(--surface)] p-2 font-mono text-[11px] leading-4 text-[var(--fg-muted)]">
                                      {rev.content}
                                    </pre>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Decision row: only while awaiting approval. */}
          {awaiting && (
            <div className="border-t border-[var(--border)] px-2.5 py-2">
              <div className="ui-disclosure" data-open={reviseOpen ? "true" : "false"}>
                <div className="ui-disclosure-inner" inert={!reviseOpen || undefined}>
                  <div className="mb-2 space-y-1.5">
                    {comments.length > 0 && (
                      <div className="text-[11.5px] text-[var(--fg-muted)]">
                        {t("plan.dock.commentsIncluded", { count: comments.length })}
                      </div>
                    )}
                    <textarea
                      rows={2}
                      value={feedback}
                      onChange={(e) => setFeedback(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (feedback.trim() || comments.length > 0) void handleRevise();
                        }
                      }}
                      placeholder={t("plan.dock.feedbackPlaceholder", { shortcut: formatKeybindingDisplay("Mod+Enter") })}
                      className="ui-input w-full resize-none text-[13px]"
                    />
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12px] text-[var(--fg-muted)]">{t("plan.dock.execPermission")}</span>
                  <PermissionPicker
                    value={execPermission}
                    onChange={setExecPermission}
                    triggerVariant="select"
                    side="top"
                    align="start"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void run("reject", () => dispatch("session.plan.reject", { sessionId }))}
                    className={ghostBtn}
                  >
                    <X className="size-3.5" strokeWidth={1.5} />
                    <span>{t("plan.dock.reject")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null || (reviseOpen && !feedback.trim() && comments.length === 0)}
                    onClick={() => {
                      if (reviseOpen || comments.length > 0) void handleRevise();
                      else setReviseOpen(true);
                    }}
                    className={cn(ghostBtn, "text-[var(--fg)]")}
                  >
                    <RotateCcw className="size-3.5" strokeWidth={1.5} />
                    <span>{reviseOpen || comments.length > 0 ? t("plan.dock.submitRevise") : t("plan.dock.revise")}</span>
                    {comments.length > 0 && (
                      <span className="font-mono text-[10.5px] text-[var(--fg-muted)] tabular-nums">
                        {comments.length}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() =>
                      void run("approve", () =>
                        dispatch("session.plan.approve", { sessionId, permissionMode: execPermission }),
                      )
                    }
                    className="touch-target inline-flex h-[28px] cursor-pointer items-center gap-1 rounded-[7px] bg-[var(--brand)] px-3 text-[12px] font-medium text-[var(--brand-fg)] transition-opacity duration-[120ms] ease-[var(--ease)] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-default disabled:opacity-50"
                  >
                    <Check className="size-3.5" strokeWidth={1.75} />
                    <span>{t("plan.dock.approve")}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
});
