import type { Kernel, Unsubscribe } from "@mira/kernel";
import type {
  SecretaryDispatchRecord,
  StoredSecretaryDispatchStatus,
} from "@mira/store-api";
import {
  SECRETARY_CHANGED_TOPIC,
  SECRETARY_DISPATCH_REPORTED_TOPIC,
  type AttentionKind,
  type SecretaryDispatchReportedPayload,
  type SecretaryReportKind,
} from "@mira/ui-api";
import type { NotificationService } from "../notification-service.ts";
import { type AutoContinueDecision, getAutoContinueGuard } from "../auto-continue-guard.ts";
import type { SessionInboxService } from "../session-inbox.ts";
import {
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionRuntimeEventPayload,
  type SessionService,
  type SessionSummary,
} from "../session-service.ts";
import type { UnattendedService } from "../unattended-service.ts";
import {
  DEFAULT_SECRETARY_ID,
  type DispatchService,
} from "./dispatch-service.ts";

/** User-facing label for a dispatch report kind (notifications, IM reports). */
export function secretaryReportKindLabel(kind: SecretaryReportKind): string {
  switch (kind) {
    case "goal-complete":
      return "目标已完成";
    case "goal-blocked":
      return "任务受阻";
    case "turn-ended":
      return "回合已结束";
    case "needs-user":
      return "需要你处理";
    case "failed":
      return "执行失败";
    case "stalled":
      return "进展停滞";
    case "interrupted":
      return "会话已中断";
  }
}

export interface ReportBridgeDeps {
  readonly kernel: Kernel;
  readonly sessions: SessionService;
  readonly inbox: SessionInboxService;
  readonly unattended: UnattendedService;
  readonly notifications: NotificationService;
  readonly dispatch: DispatchService;
  readonly resolveTargetSecretarySessionId: (
    preferredSessionId?: string,
  ) => Promise<string | null>;
  readonly getStallThresholdMs?: () => number;
  readonly stallPollIntervalMs?: number;
  readonly isEnabled?: () => boolean;
  readonly clock?: () => number;
}

const DEFAULT_STALL_POLL_INTERVAL_MS = 30_000;

export class ReportBridge {
  private readonly deps: ReportBridgeDeps;
  private readonly now: () => number;
  private readonly unsubs: Unsubscribe[] = [];
  private readonly evaluating = new Set<string>();
  private readonly nonDispatchedSessionIds = new Set<string>();
  private readonly scheduledTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private activeRunningDispatchesHint: boolean | undefined = undefined;
  private disposed = false;

  constructor(deps: ReportBridgeDeps) {
    this.deps = deps;
    this.now = deps.clock ?? (() => Date.now());
    this.subscribeEvents();
    if (this.isEnabled()) {
      this.startStallWatcher();
    }
  }

  private isEnabled(): boolean {
    return this.deps.isEnabled?.() ?? true;
  }

  setEnabled(enabled: boolean): void {
    if (!enabled) {
      if (this.stallTimer !== null) {
        clearInterval(this.stallTimer);
        this.stallTimer = null;
      }
      for (const timer of this.scheduledTimers.values()) {
        clearTimeout(timer);
      }
      this.scheduledTimers.clear();
      return;
    }
    if (!this.disposed && this.stallTimer === null) {
      this.startStallWatcher();
    }
  }

  private subscribeEvents(): void {
    this.unsubs.push(
      this.deps.kernel.events.on<{ readonly sessionId?: string }>(
        "secretary.dispatch.created",
        (payload) => {
          if (!this.isEnabled()) return;
          this.activeRunningDispatchesHint = true;
          if (payload?.sessionId) {
            this.nonDispatchedSessionIds.delete(payload.sessionId);
          }
        },
      ),
    );

    this.unsubs.push(
      this.deps.kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
        if (!this.isEnabled()) return;
        const summary = raw as SessionSummary | undefined;
        if (!summary?.id || summary.parentSessionId) return;
        if (summary.status === "disposed") {
          this.nonDispatchedSessionIds.delete(summary.id);
          return;
        }
        this.scheduleEvaluate(summary.id, 25);
      }),
    );

    this.unsubs.push(
      this.deps.kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
        if (!this.isEnabled()) return;
        const payload = raw as SessionRuntimeEventPayload | undefined;
        if (!payload?.sessionId || !payload.event) return;
        if (
          payload.event.type === "approval.request" ||
          payload.event.type === "turn.end"
        ) {
          this.scheduleEvaluate(payload.sessionId, 25);
        }
      }),
    );

    const sessionIdTopics = [
      "session.approval.resolved",
      "session.ask.request",
      "session.ask.resolved",
      "session.outcome.changed",
      "unattended.ledger.updated",
    ];
    for (const topic of sessionIdTopics) {
      this.unsubs.push(
        this.deps.kernel.events.on(topic, (raw) => {
          if (!this.isEnabled()) return;
          const obj =
            raw && typeof raw === "object"
              ? (raw as Record<string, unknown>)
              : undefined;
          const sid =
            typeof obj?.sessionId === "string"
              ? obj.sessionId
              : obj?.entry &&
                  typeof obj.entry === "object" &&
                  typeof (obj.entry as Record<string, unknown>).sessionId ===
                    "string"
                ? String((obj.entry as Record<string, unknown>).sessionId)
                : undefined;
          if (sid) {
            this.scheduleEvaluate(sid, 25);
          }
        }),
      );
    }
  }

  private startStallWatcher(): void {
    const interval =
      this.deps.stallPollIntervalMs ?? DEFAULT_STALL_POLL_INTERVAL_MS;
    if (interval <= 0) return;
    this.stallTimer = setInterval(() => {
      if (this.activeRunningDispatchesHint === false) return;
      void this.checkStalledDispatches().catch(() => {});
    }, interval);
    if (typeof this.stallTimer.unref === "function") {
      this.stallTimer.unref();
    }
  }

  private scheduleEvaluate(sessionId: string, delayMs: number): void {
    if (
      this.disposed ||
      !this.isEnabled() ||
      this.nonDispatchedSessionIds.has(sessionId)
    ) {
      return;
    }
    const prev = this.scheduledTimers.get(sessionId);
    if (prev) {
      clearTimeout(prev);
    }
    const timer = setTimeout(() => {
      this.scheduledTimers.delete(sessionId);
      void this.evaluateSession(sessionId).catch(() => {});
    }, Math.max(0, delayMs));
    this.scheduledTimers.set(sessionId, timer);
  }

  /**
   * Reconciles persisted active dispatches after Core restart so any interrupted
   * or already-settled dispatched session reports back without losing state.
   */
  async hydrateAndReconcile(): Promise<void> {
    if (this.disposed || !this.isEnabled()) return;
    const all = await this.deps.dispatch.getStore().listDispatches({
      secretaryId: DEFAULT_SECRETARY_ID,
      limit: 200,
    });
    for (const d of all) {
      if (this.disposed || !this.isEnabled()) return;
      if (
        d.status === "running" ||
        d.status === "needs-user" ||
        d.status === "stalled"
      ) {
        await this.evaluateSession(d.sessionId);
      }
    }
  }

  async checkStalledDispatches(): Promise<void> {
    if (this.disposed || !this.isEnabled()) return;
    const customThreshold = this.deps.getStallThresholdMs?.();
    const now = this.now();
    const running = await this.deps.dispatch.getStore().listDispatches({
      secretaryId: DEFAULT_SECRETARY_ID,
      status: "running",
      limit: 100,
    });
    this.activeRunningDispatchesHint = running.length > 0;

    for (const dispatch of running) {
      if (await this.pruneStaleGrantTracking(dispatch)) continue;
      const session = this.deps.sessions.getSession(dispatch.sessionId);
      if (!session || session.status !== "running") continue;
      const gate = this.deps.dispatch.hasPendingUserGate(dispatch.sessionId);
      if (gate.blocked) continue;

      const lastBeat =
        session.activity?.lastEventAt ??
        session.lastActiveAt ??
        session.createdAt;
      const coreStalled =
        !session.parentSessionId && session.activity?.state === "stalled";
      const isStalled =
        customThreshold !== undefined
          ? now - lastBeat >= customThreshold
          : coreStalled;
      if (isStalled) {
        await this.deliverDispatchReport({
          dispatch,
          session,
          reportKind: "stalled",
          nextStatus: "stalled",
          stampKey: coreStalled ? String(session.activity!.since) : String(lastBeat),
          summary: `会话已持续 ${Math.max(1, Math.round((now - lastBeat) / 60_000))} 分钟无新进展`,
          notifyTone: "warning",
          notifyEvent: "stalled",
          attentionKind: "stalled",
          // Top-level stalls already notify once externally (SessionService) and once on desktop (session.activity.changed).
          skipNotify: coreStalled,
        });
      }
    }
  }

  async evaluateSession(sessionId: string): Promise<void> {
    if (this.disposed || !this.isEnabled() || this.evaluating.has(sessionId)) return;
    const store = this.deps.dispatch.getStore();
    const dispatch = await store.getDispatch(sessionId);
    if (!dispatch) {
      if (this.nonDispatchedSessionIds.size >= 2048) {
        const oldest = this.nonDispatchedSessionIds.values().next().value;
        if (oldest !== undefined) {
          this.nonDispatchedSessionIds.delete(oldest);
        }
      }
      this.nonDispatchedSessionIds.add(sessionId);
      return;
    }
    this.nonDispatchedSessionIds.delete(sessionId);
    if (await this.pruneStaleGrantTracking(dispatch)) return;

    const session = this.deps.sessions.getSession(sessionId);
    if (!session || session.status === "disposed") return;
    // User archived, or the dispatch already ended (completed/failed/interrupted): never revive it
    // through goal auto-continue (e.g. after a Core restart clears `session.interrupted`). Only a
    // user-initiated new turn (session running again) may move it back to `running`.
    const ended =
      dispatch.status === "completed" ||
      dispatch.status === "failed" ||
      dispatch.status === "interrupted";
    if (session.archived || (ended && session.status !== "running")) {
      return;
    }

    this.evaluating.add(sessionId);
    try {
      // 1. Check pending user approvals, interactive asks, or unattended blockers
      const approvals = this.deps.sessions.listPendingApprovals(sessionId);
      const gate = this.deps.dispatch.hasPendingUserGate(sessionId);
      const blockers = await this.deps.unattended.listBlockers({
        sessionId,
        includeResolved: false,
      });
      if (this.disposed || !this.isEnabled()) return;

      if (gate.blocked || blockers.length > 0) {
        const stamp = [
          ...approvals.map((a) => `ap:${a.id}`),
          `asks:${gate.pendingAsks}`,
          ...blockers.map((b) => `bl:${b.id}`),
        ].join("|");
        const reasonSummary =
          approvals.length > 0
            ? `等待用户审批操作（${approvals[0]?.action ?? "tool"}）`
            : gate.pendingAsks > 0
              ? "等待用户回答提问表单"
              : `存在未决阻塞项：${blockers[0]?.question ?? blockers[0]?.summary ?? ""}`;

        await this.deliverDispatchReport({
          dispatch,
          session,
          reportKind: "needs-user",
          nextStatus: "needs-user",
          stampKey: stamp,
          summary: reasonSummary,
          notifyTone: "warning",
          notifyEvent: "needsInput",
          attentionKind:
            approvals.length > 0
              ? "approval"
              : gate.pendingAsks > 0
                ? "ask"
                : "unattended-blocker",
        });
        return;
      }

      // 2. If currently running (e.g. resumed after approval), ensure status reflects `running`
      if (session.status === "running") {
        if (dispatch.status !== "running") {
          await store.upsertDispatch({
            ...dispatch,
            status: "running",
            updatedAt: this.now(),
          });
          this.deps.kernel.events.emit(SECRETARY_CHANGED_TOPIC, {
            timestamp: this.now(),
          });
        }
        return;
      }

      // 3. Error / Failed turn
      const turnStamp = String(
        session.outcome?.updatedAt ?? session.lastActiveAt ?? session.createdAt,
      );
      if (
        session.status === "error" ||
        (Boolean(session.lastError) && !session.interrupted)
      ) {
        await this.deliverDispatchReport({
          dispatch,
          session,
          reportKind: "failed",
          nextStatus: "failed",
          stampKey: turnStamp,
          summary: session.lastError || "会话回合执行出错",
          notifyTone: "danger",
          notifyEvent: "error",
          attentionKind: "failed",
        });
        return;
      }

      // 4. Interrupted (restart, system, or manual abort)
      if (session.interrupted) {
        await this.deliverDispatchReport({
          dispatch,
          session,
          reportKind: "interrupted",
          nextStatus: "interrupted",
          stampKey: turnStamp,
          summary:
            session.interruptReason === "restart"
              ? "因服务重启而中断"
              : session.interruptReason === "system"
                ? "因系统操作而中断"
                : "会话已被中止",
          notifyTone: "warning",
          notifyEvent: "error",
        });
        return;
      }

      // 5. Idle session: evaluate structured `session.outcome` or goal auto-continue
      if (session.status === "idle") {
        // Ignore brand-new idle session before its initial dispatched turn even starts
        if (
          !session.outcome &&
          !session.lastError &&
          (session.lastActiveAt === undefined ||
            session.lastActiveAt < dispatch.createdAt)
        ) {
          return;
        }

        const outcome = session.outcome;
        if (outcome?.state === "needs_user") {
          await this.deliverDispatchReport({
            dispatch,
            session,
            reportKind: "needs-user",
            nextStatus: "needs-user",
            stampKey: `outcome:${outcome.updatedAt}`,
            summary: outcome.summary || "需要用户确认下一步",
            notifyTone: "warning",
            notifyEvent: "needsInput",
            attentionKind: "outcome",
          });
          return;
        }

        if (outcome?.state === "blocked") {
          await this.deliverDispatchReport({
            dispatch,
            session,
            reportKind: "goal-blocked",
            nextStatus: "blocked",
            stampKey: `outcome:${outcome.updatedAt}`,
            summary: outcome.summary || "任务执行受阻",
            notifyTone: "warning",
            notifyEvent: "error",
            attentionKind: "outcome",
          });
          return;
        }

        if (outcome?.state === "done" || outcome?.state === "can_close") {
          await this.deliverDispatchReport({
            dispatch,
            session,
            reportKind: "goal-complete",
            nextStatus: "completed",
            stampKey: `outcome:${outcome.updatedAt}`,
            summary: outcome.summary || "目标已完成",
            notifyTone: "success",
            notifyEvent: "done",
          });
          return;
        }

        // Session parked on its own background work (outcome `background`, running agents/jobs, or a
        // pending `remind_me`): their completion wakes it. A goal nudge here only burns the budget
        // on "still waiting" turns.
        if (
          outcome?.state === "background" ||
          this.deps.unattended.hasInFlightBackgroundWork(sessionId)
        ) {
          return;
        }

        // No explicit terminal outcome yet: if dispatch has a multi-turn goal budget left, auto-continue!
        // The Core breaker vets every goal continue; a denial falls through to `turn-ended`.
        const guard = getAutoContinueGuard(this.deps.kernel);
        const decision: AutoContinueDecision | undefined =
          dispatch.maxContinues > 0 && dispatch.autoContinueCount < dispatch.maxContinues
            ? (guard?.check(sessionId, "goal-continue", outcome) ?? { allow: true, delayMs: 0 })
            : undefined;
        if (decision?.allow) {
          if (this.disposed || !this.isEnabled()) return;
          const nextCount = dispatch.autoContinueCount + 1;
          await store.upsertDispatch({
            ...dispatch,
            autoContinueCount: nextCount,
            status: "running",
            updatedAt: this.now(),
          });
          this.deps.kernel.events.emit(SECRETARY_CHANGED_TOPIC, {
            timestamp: this.now(),
          });

          const continuePrompt = [
            `[System Goal Auto-Continue ${nextCount}/${dispatch.maxContinues}] Continue working on the remaining steps for the stated goal:`,
            `Goal: ${dispatch.goal}`,
            "If the goal is complete, call `report_outcome` with status `done` and a concise summary; if blocked externally or needing user input, call `ask` or report `blocked` / `needs_user`.",
          ].join("\n");
          const text = decision.correction ? `${decision.correction}\n${continuePrompt}` : continuePrompt;
          const send = () => {
            if (this.disposed || !this.isEnabled()) return;
            void Promise.resolve()
              .then(() =>
                this.deps.sessions.beginPrompt(sessionId, { text }, { source: "system" }),
              )
              .catch(() => {});
          };
          if (guard) guard.schedule(sessionId, decision.delayMs, send);
          else send();
          return;
        }

        // Single-turn task or reached auto-continue cap -> report `turn-ended`
        await this.deliverDispatchReport({
          dispatch,
          session,
          reportKind: "turn-ended",
          nextStatus: "completed",
          stampKey: turnStamp,
          summary:
            outcome?.summary ||
            (dispatch.maxContinues > 0
              ? `已执行完 ${dispatch.autoContinueCount} 轮自动续跑并结束回合`
              : "派出会话当前回合已结束"),
          notifyTone: "default",
          notifyEvent: "done",
        });
      }
    } finally {
      this.evaluating.delete(sessionId);
    }
  }

  /**
   * Grant-origin tracking exists only for sessions the user has granted Secretary access to.
   * If the grant has gone away, drop the tracking record instead of ever reporting on it.
   */
  private async pruneStaleGrantTracking(
    dispatch: SecretaryDispatchRecord,
  ): Promise<boolean> {
    if (dispatch.origin !== "grant") return false;
    const store = this.deps.dispatch.getStore();
    if (await store.getGrant(dispatch.sessionId)) return false;
    await store.deleteDispatch(dispatch.sessionId);
    this.deps.kernel.events.emit(SECRETARY_CHANGED_TOPIC, {
      timestamp: this.now(),
    });
    return true;
  }

  private async deliverDispatchReport(params: {
    readonly dispatch: SecretaryDispatchRecord;
    readonly session: SessionSummary;
    readonly reportKind: SecretaryReportKind;
    readonly nextStatus: StoredSecretaryDispatchStatus;
    readonly stampKey: string;
    readonly summary: string;
    readonly notifyTone: "default" | "success" | "warning" | "danger";
    readonly notifyEvent: "needsInput" | "done" | "error" | "stalled";
    readonly attentionKind?: AttentionKind;
    readonly skipNotify?: boolean;
  }): Promise<void> {
    if (this.disposed || !this.isEnabled()) return;
    const dedupeKey = `${params.session.id}:${params.reportKind}:${params.stampKey}`;
    if (params.dispatch.lastReportKey === dedupeKey) {
      return;
    }

    const now = this.now();
    const store = this.deps.dispatch.getStore();
    await store.upsertDispatch({
      ...params.dispatch,
      status: params.nextStatus,
      lastOutcome: params.summary,
      lastReportKey: dedupeKey,
      updatedAt: now,
      reportedAt: now,
    });

    this.deps.kernel.events.emit(SECRETARY_CHANGED_TOPIC, { timestamp: now });

    const sessionLabel =
      params.session.title || params.dispatch.goal || params.session.id.slice(0, 8);
    const projectLabel = params.dispatch.projectName || "项目";

    const level =
      params.reportKind === "needs-user"
        ? "needs-user"
        : params.reportKind === "stalled"
          ? "stalled"
          : params.reportKind === "failed" ||
              params.reportKind === "goal-blocked" ||
              params.reportKind === "interrupted"
            ? "error"
            : "info";

    // Notify user immediately on needs-user and terminal outcomes (unless Core already notified once per channel).
    if (!params.skipNotify) {
      await this.deps.notifications
        .notify({
          source: "secretary",
          title: `${projectLabel} · ${secretaryReportKindLabel(params.reportKind)}`,
          message: `${sessionLabel}：${params.summary}`,
          tone: params.notifyTone,
          level,
          systemEvent: params.notifyEvent,
          ...(params.attentionKind ? { attentionKind: params.attentionKind } : {}),
          navigate: {
            kind: "session",
            sessionId: params.session.id,
            cwd: params.session.projectCwd ?? params.session.cwd,
          },
        })
        .catch(() => {});
    }

    this.deps.kernel.events.emit(SECRETARY_DISPATCH_REPORTED_TOPIC, {
      sessionId: params.session.id,
      ...(params.dispatch.originSessionId
        ? { originSessionId: params.dispatch.originSessionId }
        : {}),
      projectName: projectLabel,
      reportKind: params.reportKind,
      ...(params.attentionKind ? { attentionKind: params.attentionKind } : {}),
      summary: params.summary,
      title: sessionLabel,
    } satisfies SecretaryDispatchReportedPayload);
  }

  dispose(): void {
    this.disposed = true;
    if (this.stallTimer !== null) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
    for (const timer of this.scheduledTimers.values()) {
      clearTimeout(timer);
    }
    this.scheduledTimers.clear();
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
  }
}
