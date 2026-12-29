import type { Kernel } from "@mira/kernel";
import { describeInterruptedBy, parseInterruptedBy } from "./session-interrupt.ts";
import type {
  NotificationChannelDelivery,
  NotificationLevel,
  NotificationLogCategory,
  PluginNavigateTarget,
  PluginTone,
  SessionOutcomeState,
} from "@mira/ui-api";
import { createScopedTranslator } from "./i18n/index.ts";
import runtimeLogEn from "./locales/en/runtime-log.json";
import runtimeLogZhCn from "./locales/zh-CN/runtime-log.json";

const RUNTIME_LOG_CATALOGS = { en: runtimeLogEn, "zh-CN": runtimeLogZhCn };
type RuntimeLogKey = Parameters<
  ReturnType<typeof createScopedTranslator<typeof runtimeLogEn>>
>[0];

export interface RecordActivityEventInput {
  readonly source: string;
  readonly category: NotificationLogCategory;
  readonly level?: NotificationLevel;
  readonly tone?: PluginTone;
  readonly title?: string;
  readonly message: string;
  readonly code?: string;
  readonly params?: Readonly<Record<string, string | number>>;
  readonly navigate?: PluginNavigateTarget;
  readonly deliveries?: readonly NotificationChannelDelivery[];
  readonly details?: Readonly<Record<string, unknown>>;
  /** Defaults to `false` (unread) unless explicitly set to `true` for routine runtime telemetry. */
  readonly read?: boolean;
}

export interface RuntimeEventLoggerDeps {
  readonly kernel: Kernel;
  readonly getLanguage: () => unknown;
  readonly recordEvent: (input: RecordActivityEventInput) => void;
}

export function truncateLogText(raw: string, maxChars = 240): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

const OUTCOME_TITLE_KEY: Record<SessionOutcomeState | "failed", RuntimeLogKey> = {
  done: "session.outcome.done",
  failed: "session.outcome.failed",
  blocked: "session.outcome.blocked",
  needs_user: "session.outcome.needs_user",
  background: "session.outcome.background",
  can_close: "session.outcome.can_close",
};

/**
 * Subscribes to high-signal Core lifecycle events so operational history is
 * automatically persisted into the unified runtime activity log for
 * troubleshooting without emitting desktop toasts or external pushes.
 */
export function registerRuntimeEventLoggers(deps: RuntimeEventLoggerDeps): Array<() => void> {
  const { kernel, getLanguage, recordEvent } = deps;
  const translate = () =>
    createScopedTranslator(RUNTIME_LOG_CATALOGS, getLanguage());
  const unsubs: Array<() => void> = [];

  const unattendedStateByScope = new Map<string, boolean>();
  const lastDeliverySigBySession = new Map<string, string>();
  const knownModelHealth = new Map<string, string>();
  let lastRemoteSig: string | undefined;
  let knownDevices: Map<string, { readonly name: string; readonly revoked: boolean }> | undefined;
  let lastDaemonSig: string | undefined;

  unsubs.push(
    kernel.events.on<{
      readonly sessionId?: string;
      readonly outcome?: {
        readonly state?: string;
        readonly summary?: string;
        readonly detail?: string;
        readonly source?: string;
        readonly updatedAt?: number;
      } | null;
      readonly restored?: boolean;
    }>("session.outcome.changed", (payload) => {
      const sessionId = payload?.sessionId;
      const outcome = payload?.outcome;
      if (!sessionId || !outcome || !outcome.state || payload.restored) return;
      const state = outcome.state;
      const summary = outcome.summary?.trim();
      if (!summary) return;
      const t = translate();
      const level: NotificationLevel =
        state === "failed"
          ? "error"
          : state === "blocked" || state === "needs_user"
            ? "needs-user"
            : "info";
      const tone: PluginTone =
        state === "failed"
          ? "danger"
          : state === "blocked" || state === "needs_user"
            ? "warning"
            : state === "done"
              ? "success"
              : "default";
      const titleKey =
        OUTCOME_TITLE_KEY[state as SessionOutcomeState | "failed"] ??
        "session.outcome.default";
      const title = t(titleKey);
      recordEvent({
        source: "session",
        category: "session",
        level,
        tone,
        title,
        message: summary,
        navigate: { kind: "session", sessionId },
        details: {
          sessionId,
          state,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
          ...(outcome.source ? { outcomeSource: outcome.source } : {}),
          ...(outcome.updatedAt ? { updatedAt: outcome.updatedAt } : {}),
        },
        read: false,
      });
    }),
  );

  unsubs.push(
    kernel.events.on<{ readonly key?: string }>("config.updated", (payload) => {
      const key = typeof payload?.key === "string" ? payload.key.trim() : "";
      if (!key) return;
      const t = translate();
      recordEvent({
        source: "config",
        category: "runtime",
        level: "info",
        tone: "default",
        title: t("config.updatedTitle"),
        message: t("config.updatedMessage", { key }),
        details: { key },
        read: true,
      });
    }),
  );

  // Autopilot (AP) persisted event feed: mirror non-notified milestones & actionable blockers.
  // (`batch_started`, `batch_completed`, `autopilot_standby`, `autopilot_stopped` already call `notify()`;
  // `intake_paused`, `intake_resumed`, `dispatch_held` and `dispatch_resumed` are logged by the service.)
  unsubs.push(
    kernel.events.on<{
      readonly seq?: number;
      readonly cwd?: string;
      readonly kind?: string;
      readonly actionable?: boolean;
      readonly batch?: number;
      readonly issueId?: string;
      readonly sessionId?: string;
      readonly title?: string;
      readonly payload?: Readonly<Record<string, unknown>>;
    }>("autopilot.event", (ev) => {
      const kind = ev?.kind;
      if (!kind) return;
      if (
        kind === "batch_started" ||
        kind === "batch_completed" ||
        kind === "item_progress" ||
        kind === "item_reattached" ||
        kind === "intake_paused" ||
        kind === "intake_resumed" ||
        kind === "dispatch_held" ||
        kind === "dispatch_resumed" ||
        kind === "autopilot_standby" ||
        kind === "autopilot_stopped"
      ) {
        return;
      }
      const t = translate();
      const itemLabel = ev.issueId
        ? ev.title && ev.title !== ev.issueId
          ? `${ev.issueId} (${truncateLogText(ev.title, 80)})`
          : ev.issueId
        : (ev.cwd ?? "autopilot");
      const batch = ev.batch ?? "?";
      const payload = ev.payload ?? {};
      const baseDetails: Record<string, unknown> = {
        eventKind: kind,
        ...(ev.seq !== undefined ? { seq: ev.seq } : {}),
        ...(ev.cwd ? { cwd: ev.cwd } : {}),
        ...(ev.batch !== undefined ? { batch: ev.batch } : {}),
        ...(ev.issueId ? { issueId: ev.issueId } : {}),
        ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
      };
      const sessionNav: PluginNavigateTarget | undefined = ev.sessionId
        ? { kind: "session", sessionId: ev.sessionId }
        : undefined;

      if (kind === "batch_approval_pending") {
        const nextBatch = typeof payload.nextBatch === "number" ? payload.nextBatch : ev.batch;
        const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
        const candidateIds = candidates
          .map((c) =>
            c && typeof c === "object" && typeof (c as { issueId?: unknown }).issueId === "string"
              ? (c as { issueId: string }).issueId
              : undefined,
          )
          .filter((id): id is string => Boolean(id));
        const nextBatchLabel = nextBatch ?? "?";
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "warning",
          title: t("autopilot.batchApprovalPendingTitle"),
          message:
            candidateIds.length > 0
              ? t("autopilot.batchApprovalPendingMessageWithList", {
                  batch: nextBatchLabel,
                  count: candidateIds.length,
                  list: candidateIds.slice(0, 5).join(t("common.listSeparator")),
                })
              : t("autopilot.batchApprovalPendingMessage", {
                  batch: nextBatchLabel,
                  count: candidateIds.length,
                }),
          details: {
            ...baseDetails,
            nextBatch,
            candidateCount: candidateIds.length,
            candidateIds,
          },
          read: false,
        });
        return;
      }

      if (kind === "item_started") {
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "brand",
          title: t("autopilot.itemStartedTitle"),
          message: t("autopilot.itemStartedMessage", { item: itemLabel }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: baseDetails,
          read: true,
        });
        return;
      }

      if (kind === "item_merged") {
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "success",
          title: t("autopilot.itemMergedTitle"),
          message: t("autopilot.itemMergedMessage", { batch, item: itemLabel }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: baseDetails,
          read: true,
        });
        return;
      }

      if (kind === "item_completed") {
        const reason = typeof payload.reason === "string" ? payload.reason : "completed";
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "success",
          title: t("autopilot.itemCompletedTitle"),
          message: t("autopilot.itemCompletedMessage", {
            batch,
            item: itemLabel,
            reason,
          }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: { ...baseDetails, reason },
          read: true,
        });
        return;
      }

      if (kind === "item_pr_merged") {
        const pr =
          payload.pr && typeof payload.pr === "object"
            ? (payload.pr as { number?: unknown; url?: unknown })
            : undefined;
        const prNumber = typeof pr?.number === "number" ? pr.number : undefined;
        const prUrl = typeof pr?.url === "string" ? pr.url : undefined;
        const reason = typeof payload.reason === "string" ? payload.reason : "issue_still_open";
        const prLabel = prNumber !== undefined ? `PR #${prNumber}` : "PR";
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "brand",
          title: t("autopilot.itemPrMergedTitle"),
          message: t("autopilot.itemPrMergedMessage", {
            batch,
            pr: prLabel,
            item: itemLabel,
            reason,
          }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: {
            ...baseDetails,
            reason,
            ...(prNumber !== undefined ? { prNumber } : {}),
            ...(prUrl ? { prUrl } : {}),
          },
          read: false,
        });
        return;
      }

      if (kind === "pr_open") {
        const pr =
          payload.pr && typeof payload.pr === "object"
            ? (payload.pr as { number?: unknown; url?: unknown; title?: unknown })
            : undefined;
        const prNumber = typeof pr?.number === "number" ? pr.number : undefined;
        const prUrl = typeof pr?.url === "string" ? pr.url : undefined;
        const prLabel = prNumber !== undefined ? `PR #${prNumber}` : "PR";
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "brand",
          title: t("autopilot.prOpenTitle"),
          message: t("autopilot.prOpenMessage", {
            batch,
            pr: prLabel,
            item: itemLabel,
          }),
          ...(prUrl
            ? { navigate: { kind: "url" as const, url: prUrl } }
            : sessionNav
              ? { navigate: sessionNav }
              : {}),
          details: {
            ...baseDetails,
            ...(prNumber !== undefined ? { prNumber } : {}),
            ...(prUrl ? { prUrl } : {}),
          },
          read: true,
        });
        return;
      }

      if (kind === "user_interjected") {
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "default",
          title: t("autopilot.userInterjectedTitle"),
          message: t("autopilot.userInterjectedMessage", {
            batch,
            item: itemLabel,
          }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: baseDetails,
          read: true,
        });
        return;
      }

      if (kind === "item_taken_over") {
        const reason = typeof payload.reason === "string" ? payload.reason : "user_command";
        const reasonLabel =
          reason === "unattended_disabled"
            ? t("autopilot.takeoverReasonUnattendedDisabled")
            : reason === "user_command"
              ? t("autopilot.takeoverReasonUserCommand")
              : t("autopilot.takeoverReasonUserMessage");
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "warning",
          title: t("autopilot.itemTakenOverTitle"),
          message: t("autopilot.itemTakenOverMessage", {
            batch,
            item: itemLabel,
            reason: reasonLabel,
          }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: { ...baseDetails, reason },
          read: true,
        });
        return;
      }

      if (kind === "session_failed") {
        const lastError =
          typeof payload.lastError === "string" && payload.lastError.trim()
            ? truncateLogText(payload.lastError, 180)
            : undefined;
        const retries = typeof payload.retries === "number" ? payload.retries : undefined;
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "error",
          tone: "danger",
          title: t("autopilot.sessionFailedTitle"),
          message: lastError
            ? t("autopilot.sessionFailedMessageWithError", {
                batch,
                item: itemLabel,
                error: lastError,
              })
            : t("autopilot.sessionFailedMessage", { batch, item: itemLabel }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: {
            ...baseDetails,
            ...(retries !== undefined ? { retries } : {}),
            ...(lastError ? { lastError } : {}),
          },
          read: false,
        });
        return;
      }

      if (kind === "session_blocked") {
        const summary =
          typeof payload.summary === "string" && payload.summary.trim()
            ? truncateLogText(payload.summary, 180)
            : undefined;
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "warning",
          title: t("autopilot.sessionBlockedTitle"),
          message: summary
            ? t("autopilot.sessionBlockedMessageWithSummary", {
                batch,
                item: itemLabel,
                summary,
              })
            : t("autopilot.sessionBlockedMessage", { batch, item: itemLabel }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: {
            ...baseDetails,
            ...(summary ? { summary } : {}),
          },
          read: false,
        });
        return;
      }

      if (kind === "issue_on_hold") {
        const closed = payload.reason === "closed";
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "warning",
          title: t("autopilot.issueOnHoldTitle"),
          message: closed
            ? t("autopilot.issueOnHoldClosed", { item: itemLabel })
            : t("autopilot.issueOnHoldBlocked", { item: itemLabel }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: { ...baseDetails, reason: payload.reason },
          read: false,
        });
        return;
      }

      if (kind === "session_stalled") {
        const idleMs = typeof payload.idleMs === "number" ? payload.idleMs : undefined;
        const idleSec = idleMs !== undefined ? Math.round(idleMs / 1000) : undefined;
        const stoppedBy = parseInterruptedBy(payload.interruptedBy);
        const stopped = stoppedBy
          ? describeInterruptedBy(stoppedBy, getLanguage())
          : undefined;
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "stalled",
          tone: "warning",
          title: stopped
            ? t("autopilot.sessionStoppedTitle")
            : t("autopilot.sessionStalledTitle"),
          message: stopped
            ? `${itemLabel} · ${stopped}`
            : idleSec !== undefined
              ? t("autopilot.sessionStalledMessageWithIdle", {
                  batch,
                  item: itemLabel,
                  seconds: idleSec,
                })
              : t("autopilot.sessionStalledMessage", { batch, item: itemLabel }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: {
            ...baseDetails,
            ...(idleMs !== undefined ? { idleMs } : {}),
          },
          read: false,
        });
        return;
      }

      if (kind === "session_interrupted") {
        const reason = typeof payload.reason === "string" ? payload.reason : "restart";
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "warning",
          title:
            reason === "restart"
              ? t("autopilot.sessionInterruptedRestartTitle")
              : t("autopilot.sessionInterruptedTitle"),
          message: t("autopilot.sessionInterruptedMessage", {
            batch,
            item: itemLabel,
            reason,
          }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: {
            ...baseDetails,
            reason,
          },
          read: false,
        });
        return;
      }

      if (kind === "ask_pending") {
        const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
        const questionCount = Array.isArray(payload.questions)
          ? payload.questions.length
          : undefined;
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "warning",
          title: t("autopilot.askPendingTitle"),
          message: questionCount
            ? t("autopilot.askPendingMessage", {
                batch,
                item: itemLabel,
                count: questionCount,
              })
            : t("autopilot.askPendingMessageNoCount", {
                batch,
                item: itemLabel,
              }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: {
            ...baseDetails,
            ...(requestId ? { requestId } : {}),
            ...(questionCount !== undefined ? { questionCount } : {}),
          },
          read: false,
        });
        return;
      }

      if (kind === "approval_pending") {
        const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
        const action = typeof payload.action === "string" ? payload.action : undefined;
        const userOnly = payload.userOnly === true;
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "warning",
          title: userOnly
            ? t("autopilot.approvalPendingHighRiskTitle")
            : t("autopilot.approvalPendingTitle"),
          message: action
            ? t("autopilot.approvalPendingMessageWithAction", {
                batch,
                item: itemLabel,
                action,
              })
            : t("autopilot.approvalPendingMessage", { batch, item: itemLabel }),
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: {
            ...baseDetails,
            ...(requestId ? { requestId } : {}),
            ...(action ? { action } : {}),
            userOnly,
          },
          read: false,
        });
        return;
      }

      if (kind === "driver_changed") {
        const from =
          payload.from && typeof payload.from === "object"
            ? (payload.from as { id?: unknown; label?: unknown })
            : undefined;
        const to =
          payload.to && typeof payload.to === "object"
            ? (payload.to as { id?: unknown; label?: unknown })
            : undefined;
        const fromLabel =
          typeof from?.label === "string" && from.label.trim()
            ? from.label.trim()
            : typeof from?.id === "string"
              ? from.id
              : "unknown";
        const toLabel =
          typeof to?.label === "string" && to.label.trim()
            ? to.label.trim()
            : typeof to?.id === "string"
              ? to.id
              : "unknown";
        const driverEpoch =
          typeof payload.driverEpoch === "number" ? payload.driverEpoch : undefined;
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "brand",
          title: t("autopilot.driverChangedTitle"),
          message: t("autopilot.driverChangedMessage", {
            item: itemLabel,
            from: fromLabel,
            to: toLabel,
          }),
          details: {
            ...baseDetails,
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
            ...(driverEpoch !== undefined ? { driverEpoch } : {}),
          },
          read: true,
        });
      }
    }),
  );

  // Automation run start & finish lifecycle (skip dryRun and repeated dedupe skips)
  const resolveAutomationName = (automationId: string): string => {
    const svc = kernel.services.tryGet<{
      get?(id: string): { readonly name?: string } | undefined;
    }>("automations");
    const name = svc?.get?.(automationId)?.name?.trim();
    return name || automationId;
  };

  unsubs.push(
    kernel.events.on<{
      readonly id?: string;
      readonly automationId?: string;
      readonly trigger?: string;
      readonly cwd?: string;
    }>("automation.run.started", (run) => {
      if (!run?.id || !run.automationId || run.trigger === "dryRun") return;
      const t = translate();
      const name = resolveAutomationName(run.automationId);
      recordEvent({
        source: "automation",
        category: "automation",
        level: "info",
        tone: "default",
        title: t("automation.startedTitle"),
        message: t("automation.startedMessage", {
          name,
          trigger: run.trigger ?? "schedule",
        }),
        details: {
          automationId: run.automationId,
          runId: run.id,
          ...(run.trigger ? { trigger: run.trigger } : {}),
          ...(run.cwd ? { cwd: run.cwd } : {}),
        },
        read: true,
      });
    }),
  );

  unsubs.push(
    kernel.events.on<{
      readonly id?: string;
      readonly automationId?: string;
      readonly status?: string;
      readonly trigger?: string;
      readonly startedAt?: number;
      readonly finishedAt?: number;
      readonly error?: string;
      readonly skipCount?: number;
      readonly sessionIds?: readonly string[];
      readonly items?: readonly unknown[];
    }>("automation.run.finished", (run) => {
      if (!run?.id || !run.automationId || !run.status || run.trigger === "dryRun") {
        return;
      }
      if (run.status === "skipped" && (run.skipCount ?? 1) > 1) return;
      const t = translate();
      const name = resolveAutomationName(run.automationId);
      const durationMs =
        typeof run.startedAt === "number" && typeof run.finishedAt === "number"
          ? Math.max(0, run.finishedAt - run.startedAt)
          : undefined;
      const firstSessionId =
        Array.isArray(run.sessionIds) && typeof run.sessionIds[0] === "string"
          ? run.sessionIds[0]
          : undefined;
      const isFailure = run.status === "error" || run.status === "timeout";
      const errText = run.error ? truncateLogText(run.error, 180) : undefined;
      const title = isFailure
        ? run.status === "timeout"
          ? t("automation.timedOutTitle")
          : t("automation.failedTitle")
        : run.status === "cancelled"
          ? t("automation.cancelledTitle")
          : run.status === "skipped"
            ? t("automation.skippedTitle")
            : t("automation.finishedTitle");
      recordEvent({
        source: "automation",
        category: "automation",
        level: isFailure ? "error" : "info",
        tone: isFailure ? "danger" : run.status === "ok" ? "success" : "warning",
        title,
        message: errText
          ? t("automation.finishedMessageWithError", {
              name,
              status: run.status,
              error: errText,
            })
          : t("automation.finishedMessage", { name, status: run.status }),
        ...(firstSessionId
          ? { navigate: { kind: "session" as const, sessionId: firstSessionId } }
          : {}),
        details: {
          automationId: run.automationId,
          runId: run.id,
          status: run.status,
          ...(run.trigger ? { trigger: run.trigger } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(Array.isArray(run.items) ? { itemCount: run.items.length } : {}),
          ...(Array.isArray(run.sessionIds) && run.sessionIds.length > 0
            ? { sessionCount: run.sessionIds.length, sessionId: firstSessionId }
            : {}),
          ...(errText ? { error: errText } : {}),
        },
        read: !isFailure,
      });
    }),
  );

  // Unattended mode toggled on/off (dedupe repeated alert updates)
  unsubs.push(
    kernel.events.on<{
      readonly scope?: string;
      readonly on?: boolean;
      readonly state?: {
        readonly batchId?: string;
        readonly note?: string;
        readonly autoContinueCount?: number;
      };
    }>("unattended.changed", (payload) => {
      const scope = typeof payload?.scope === "string" ? payload.scope : "";
      if (!scope || typeof payload?.on !== "boolean") return;
      const prev = unattendedStateByScope.get(scope);
      if (prev === payload.on) return;
      unattendedStateByScope.set(scope, payload.on);
      const t = translate();
      const isGlobal = scope === "all";
      const scopeLabel = isGlobal ? t("unattended.scopeGlobal") : scope;
      const note = payload.state?.note ? truncateLogText(payload.state.note, 120) : undefined;
      recordEvent({
        source: "unattended",
        category: "runtime",
        level: "info",
        tone: payload.on ? "brand" : "default",
        title: payload.on
          ? t("unattended.enabledTitle")
          : t("unattended.disabledTitle"),
        message: payload.on
          ? note
            ? t("unattended.enabledMessageWithNote", { scope: scopeLabel, note })
            : t("unattended.enabledMessage", { scope: scopeLabel })
          : t("unattended.disabledMessage", { scope: scopeLabel }),
        ...(!isGlobal ? { navigate: { kind: "session" as const, sessionId: scope } } : {}),
        details: {
          scope,
          on: payload.on,
          ...(payload.state?.batchId ? { batchId: payload.state.batchId } : {}),
          ...(payload.state?.autoContinueCount !== undefined
            ? { autoContinueCount: payload.state.autoContinueCount }
            : {}),
        },
        read: true,
      });
    }),
  );

  // Session delivery milestones (PR open / merged / closed)
  unsubs.push(
    kernel.events.on<{
      readonly sessionId?: string;
      readonly delivery?: {
        readonly state?: string;
        readonly branch?: string;
        readonly pr?: {
          readonly number?: number;
          readonly state?: string;
          readonly url?: string;
          readonly title?: string;
        };
      };
    }>("session.delivery.changed", (payload) => {
      const sessionId = payload?.sessionId;
      const delivery = payload?.delivery;
      const pr = delivery?.pr;
      if (!sessionId || !delivery?.state || !pr?.state) return;
      if (delivery.state !== "delivered" && pr.state !== "merged") return;
      const sig = `${delivery.state}:${pr.state}:${pr.number ?? ""}`;
      if (lastDeliverySigBySession.get(sessionId) === sig) return;
      lastDeliverySigBySession.set(sessionId, sig);
      const t = translate();
      const prLabel = pr.number !== undefined ? `PR #${pr.number}` : "PR";
      recordEvent({
        source: "session",
        category: "session",
        level: "info",
        tone: pr.state === "merged" ? "success" : "brand",
        title:
          pr.state === "merged"
            ? t("session.delivery.prMergedTitle")
            : t("session.delivery.updatedTitle"),
        message: pr.title
          ? t("session.delivery.messageWithTitle", {
              pr: prLabel,
              state: pr.state,
              title: truncateLogText(pr.title, 100),
            })
          : t("session.delivery.message", { pr: prLabel, state: pr.state }),
        navigate: pr.url ? { kind: "url", url: pr.url } : { kind: "session", sessionId },
        details: {
          sessionId,
          deliveryState: delivery.state,
          prState: pr.state,
          ...(pr.number !== undefined ? { prNumber: pr.number } : {}),
          ...(pr.url ? { prUrl: pr.url } : {}),
          ...(delivery.branch ? { branch: delivery.branch } : {}),
        },
        read: true,
      });
    }),
  );

  // High-signal session runtime events only (model fallback, rate-limit retry, approvals)
  unsubs.push(
    kernel.events.on<{
      readonly sessionId?: string;
      readonly event?: {
        readonly type?: string;
        readonly from?: string;
        readonly to?: string;
        readonly role?: string;
        readonly reason?: string;
        readonly direction?: string;
        readonly attempt?: number;
        readonly maxAttempts?: number;
        readonly delayMs?: number;
        readonly requestId?: string;
        readonly id?: string;
        readonly action?: string;
        readonly userOnly?: boolean;
        readonly detail?: Readonly<Record<string, unknown>>;
      };
    }>("session.event", (payload) => {
      const sessionId = payload?.sessionId;
      const ev = payload?.event;
      if (!sessionId || !ev?.type) return;

      if (ev.type === "model.fallback") {
        const t = translate();
        const reason = typeof ev.reason === "string" ? truncateLogText(ev.reason, 180) : "";
        const isRevert = ev.direction === "revert" || /reverted to primary/i.test(reason);
        recordEvent({
          source: "session",
          category: "session",
          level: "info",
          tone: isRevert ? "success" : "warning",
          title: isRevert
            ? t("session.modelFallback.revertedTitle")
            : t("session.modelFallback.switchedTitle"),
          message: reason
            ? t("session.modelFallback.messageWithReason", {
                from: ev.from ?? "?",
                to: ev.to ?? "?",
                reason,
              })
            : t("session.modelFallback.message", {
                from: ev.from ?? "?",
                to: ev.to ?? "?",
              }),
          navigate: { kind: "session", sessionId },
          details: {
            sessionId,
            from: ev.from,
            to: ev.to,
            ...(ev.role ? { role: ev.role } : {}),
            ...(reason ? { reason } : {}),
            reverted: isRevert,
          },
          read: true,
        });
        return;
      }

      if (ev.type === "retry.start") {
        const attempt = typeof ev.attempt === "number" ? ev.attempt : 1;
        const delayMs = typeof ev.delayMs === "number" ? ev.delayMs : undefined;
        if (attempt > 1 && (delayMs === undefined || delayMs < 15_000)) return;
        const t = translate();
        const reason = typeof ev.reason === "string" ? truncateLogText(ev.reason, 180) : "";
        const delaySec = delayMs !== undefined ? Math.round(delayMs / 1000) : undefined;
        const attemptLabel = `${attempt}${ev.maxAttempts ? `/${ev.maxAttempts}` : ""}`;
        const delaySuffix =
          delaySec !== undefined ? t("session.retry.delaySuffix", { seconds: delaySec }) : "";
        const reasonSuffix = reason ? t("session.retry.reasonSuffix", { reason }) : "";
        recordEvent({
          source: "session",
          category: "session",
          level: "info",
          tone: "warning",
          title: t("session.retry.title"),
          message: t("session.retry.message", {
            attempt: attemptLabel,
            delay: delaySuffix,
            reason: reasonSuffix,
          }),
          navigate: { kind: "session", sessionId },
          details: {
            sessionId,
            attempt,
            ...(ev.maxAttempts !== undefined ? { maxAttempts: ev.maxAttempts } : {}),
            ...(delayMs !== undefined ? { delayMs } : {}),
            ...(reason ? { reason } : {}),
          },
          read: true,
        });
        return;
      }

      if (ev.type === "approval_requested" || ev.type === "approval.request") {
        const t = translate();
        const requestId =
          typeof ev.requestId === "string"
            ? ev.requestId
            : typeof ev.id === "string"
              ? ev.id
              : undefined;
        const userOnly = ev.userOnly === true || ev.detail?.userOnly === true;
        const action = typeof ev.action === "string" ? ev.action : undefined;
        recordEvent({
          source: "session",
          category: "session",
          level: "needs-user",
          tone: "warning",
          title: userOnly
            ? t("session.approval.highRiskTitle")
            : t("session.approval.title"),
          message: t("session.approval.message", {
            action: action ?? t("session.approval.defaultAction"),
          }),
          navigate: { kind: "session", sessionId },
          details: {
            sessionId,
            ...(requestId ? { requestId } : {}),
            ...(action ? { action } : {}),
            userOnly,
          },
          read: false,
        });
      }
    }),
  );

  unsubs.push(
    kernel.events.on<{
      readonly sessionId?: string;
      readonly requestId?: string;
      readonly status?: string;
      readonly decision?: { readonly kind?: string };
    }>("session.approval.resolved", (payload) => {
      if (!payload?.sessionId || !payload.status) return;
      const t = translate();
      const statusLabel =
        payload.status === "allowed"
          ? t("session.approvalResolved.statusAllowed")
          : payload.status === "denied"
            ? t("session.approvalResolved.statusDenied")
            : t("session.approvalResolved.statusExpired");
      recordEvent({
        source: "session",
        category: "session",
        level: "info",
        tone: payload.status === "allowed" ? "success" : "warning",
        title: t("session.approvalResolved.title"),
        message: payload.requestId
          ? t("session.approvalResolved.message", {
              requestId: payload.requestId,
              status: statusLabel,
            })
          : t("session.approvalResolved.messageNoId", {
              status: statusLabel,
            }),
        navigate: { kind: "session", sessionId: payload.sessionId },
        details: {
          sessionId: payload.sessionId,
          ...(payload.requestId ? { requestId: payload.requestId } : {}),
          status: payload.status,
          ...(payload.decision?.kind ? { decisionKind: payload.decision.kind } : {}),
        },
        read: true,
      });
    }),
  );

  // Change gate & team gate / guard audit
  unsubs.push(
    kernel.events.on<{
      readonly key?: string;
      readonly revision?: string;
      readonly allowed?: boolean;
      readonly findings?: readonly { readonly rule?: string; readonly message?: string }[];
    }>("change.gate.updated", (verdict) => {
      if (!verdict?.key || typeof verdict.allowed !== "boolean") return;
      const t = translate();
      const findings = Array.isArray(verdict.findings) ? verdict.findings : [];
      const rules = findings
        .map((f) => f.rule)
        .filter((r): r is string => typeof r === "string" && r.length > 0)
        .slice(0, 6);
      recordEvent({
        source: "change-gate",
        category: "runtime",
        level: verdict.allowed ? "info" : "needs-user",
        tone: verdict.allowed ? "success" : "warning",
        title: verdict.allowed
          ? t("changeGate.passedTitle")
          : t("changeGate.blockedTitle"),
        message: verdict.allowed
          ? t("changeGate.passedMessage", { key: verdict.key })
          : rules.length > 0
            ? t("changeGate.blockedMessageWithRules", {
                key: verdict.key,
                count: findings.length,
                rules: rules.join(t("common.listSeparator")),
              })
            : t("changeGate.blockedMessage", {
                key: verdict.key,
                count: findings.length,
              }),
        details: {
          key: verdict.key,
          ...(verdict.revision ? { revision: verdict.revision } : {}),
          allowed: verdict.allowed,
          findingCount: findings.length,
          ...(rules.length > 0 ? { rules } : {}),
        },
        read: verdict.allowed,
      });
    }),
  );

  unsubs.push(
    kernel.events.on<{
      readonly runId?: string;
      readonly stepId?: string;
      readonly status?: string;
      readonly reason?: string;
    }>("team.gate.updated", (payload) => {
      if (!payload?.runId || !payload.stepId || !payload.status) return;
      const t = translate();
      const blocked = payload.status === "blocked";
      const statusLabel = blocked
        ? t("teamGate.statusBlocked")
        : t("teamGate.statusPassed");
      const reason = payload.reason ? truncateLogText(payload.reason, 160) : undefined;
      recordEvent({
        source: "team",
        category: "runtime",
        level: blocked ? "needs-user" : "info",
        tone: blocked ? "warning" : "success",
        title: blocked ? t("teamGate.blockedTitle") : t("teamGate.passedTitle"),
        message: reason
          ? t("teamGate.messageWithReason", {
              runId: payload.runId,
              stepId: payload.stepId,
              status: statusLabel,
              reason,
            })
          : t("teamGate.message", {
              runId: payload.runId,
              stepId: payload.stepId,
              status: statusLabel,
            }),
        details: {
          runId: payload.runId,
          stepId: payload.stepId,
          status: payload.status,
          ...(payload.reason ? { reason: truncateLogText(payload.reason, 200) } : {}),
        },
        read: !blocked,
      });
    }),
  );

  unsubs.push(
    kernel.events.on<{
      readonly hookId?: string;
      readonly outcome?: string;
      readonly sessionId?: string;
      readonly toolName?: string;
      readonly error?: string;
    }>("team.guard.audit", (entry) => {
      if (!entry?.hookId) return;
      const t = translate();
      const err = entry.error ? truncateLogText(entry.error, 180) : undefined;
      const tool = entry.toolName ?? t("teamGuard.defaultTool");
      recordEvent({
        source: "team",
        category: "runtime",
        level: "error",
        tone: "warning",
        title: t("teamGuard.title"),
        message: err
          ? t("teamGuard.messageWithError", {
              hookId: entry.hookId,
              tool,
              error: err,
            })
          : t("teamGuard.message", { hookId: entry.hookId, tool }),
        ...(entry.sessionId
          ? { navigate: { kind: "session" as const, sessionId: entry.sessionId } }
          : {}),
        details: {
          hookId: entry.hookId,
          outcome: entry.outcome ?? "fail-open",
          ...(entry.toolName ? { toolName: entry.toolName } : {}),
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
          ...(err ? { error: err } : {}),
        },
        read: false,
      });
    }),
  );

  // Model health circuit breaker transitions (skip quota/auth entry since session-service already notifies)
  unsubs.push(
    kernel.events.on<{
      readonly entries?: readonly {
        readonly key?: string;
        readonly provider?: string;
        readonly modelId?: string;
        readonly kind?: string;
        readonly until?: number;
        readonly reason?: string;
      }[];
    }>("model.health.updated", (payload) => {
      if (!Array.isArray(payload?.entries)) return;
      const t = translate();
      const nextMap = new Map<string, string>();
      for (const entry of payload.entries) {
        const target =
          entry.key ||
          (entry.provider && entry.modelId
            ? `${entry.provider}/${entry.modelId}`
            : (entry.provider ?? ""));
        if (!target || !entry.kind) continue;
        nextMap.set(target, entry.kind);
        const prevKind = knownModelHealth.get(target);
        if (
          prevKind !== entry.kind &&
          entry.kind !== "quota-exhausted" &&
          entry.kind !== "auth-or-region"
        ) {
          const reason = entry.reason ? truncateLogText(entry.reason, 160) : undefined;
          recordEvent({
            source: "model",
            category: "runtime",
            level: "info",
            tone: "warning",
            title: t("modelHealth.cooldownTitle"),
            message: reason
              ? t("modelHealth.cooldownMessageWithReason", {
                  target,
                  kind: entry.kind,
                  reason,
                })
              : t("modelHealth.cooldownMessage", { target, kind: entry.kind }),
            details: {
              target,
              kind: entry.kind,
              ...(entry.until !== undefined ? { until: entry.until } : {}),
              ...(entry.reason ? { reason: truncateLogText(entry.reason, 180) } : {}),
            },
            read: true,
          });
        }
      }
      for (const [target, prevKind] of knownModelHealth) {
        if (!nextMap.has(target)) {
          recordEvent({
            source: "model",
            category: "runtime",
            level: "info",
            tone: "success",
            title: t("modelHealth.recoveredTitle"),
            message: t("modelHealth.recoveredMessage", {
              target,
              kind: prevKind,
            }),
            details: { target, previousKind: prevKind },
            read: true,
          });
        }
      }
      knownModelHealth.clear();
      for (const [k, v] of nextMap) knownModelHealth.set(k, v);
    }),
  );

  // Plugin hot reload
  unsubs.push(
    kernel.events.on<{
      readonly changedPaths?: readonly string[];
    }>("plugin.reloaded", (state) => {
      const t = translate();
      const paths = Array.isArray(state?.changedPaths) ? state.changedPaths : [];
      recordEvent({
        source: "plugin",
        category: "runtime",
        level: "info",
        tone: "success",
        title: t("plugin.reloadedTitle"),
        message:
          paths.length > 0
            ? t("plugin.reloadedMessageWithCount", { count: paths.length })
            : t("plugin.reloadedMessage"),
        details: {
          changedCount: paths.length,
          ...(paths.length > 0 ? { changedPaths: paths.slice(0, 10) } : {}),
        },
        read: true,
      });
    }),
  );

  // Remote listener status & paired device changes (diffed to avoid connection jitter)
  unsubs.push(
    kernel.events.on<{
      readonly enabled?: boolean;
      readonly listening?: boolean;
      readonly host?: string | null;
      readonly port?: number;
      readonly lastError?: string | null;
    }>("remote.changed", (status) => {
      if (!status || typeof status.enabled !== "boolean") return;
      const err =
        typeof status.lastError === "string" && status.lastError.trim()
          ? truncateLogText(status.lastError, 180)
          : "";
      const sig = `${status.enabled}:${Boolean(status.listening)}:${status.host ?? ""}:${status.port ?? ""}:${err}`;
      if (lastRemoteSig === undefined) {
        lastRemoteSig = sig;
        if (!err) return;
      } else if (lastRemoteSig === sig) {
        return;
      } else {
        lastRemoteSig = sig;
      }
      const t = translate();
      const addr = status.host && status.port ? `${status.host}:${status.port}` : undefined;
      recordEvent({
        source: "remote",
        category: "runtime",
        level: err ? "error" : "info",
        tone: err ? "danger" : status.listening ? "success" : "default",
        title: err
          ? t("remote.errorTitle")
          : status.listening
            ? t("remote.listeningTitle")
            : t("remote.stoppedTitle"),
        message: err
          ? err
          : status.listening
            ? t("remote.listeningMessage", {
                address: addr ?? t("remote.defaultAddress"),
              })
            : t("remote.stoppedMessage"),
        details: {
          enabled: status.enabled,
          listening: Boolean(status.listening),
          ...(addr ? { address: addr } : {}),
          ...(err ? { lastError: err } : {}),
        },
        read: !err,
      });
    }),
  );

  unsubs.push(
    kernel.events.on<{
      readonly devices?: readonly {
        readonly id?: string;
        readonly name?: string;
        readonly platform?: string;
        readonly revokedAt?: number;
      }[];
    }>("device.changed", (payload) => {
      if (!Array.isArray(payload?.devices)) return;
      const next = new Map<string, { readonly name: string; readonly revoked: boolean }>();
      for (const d of payload.devices) {
        if (!d?.id) continue;
        next.set(d.id, {
          name: d.name?.trim() || d.id,
          revoked: d.revokedAt !== undefined,
        });
      }
      if (knownDevices === undefined) {
        knownDevices = next;
        return;
      }
      const t = translate();
      for (const [id, info] of next) {
        const prev = knownDevices.get(id);
        if (!prev && !info.revoked) {
          recordEvent({
            source: "remote",
            category: "runtime",
            level: "info",
            tone: "success",
            title: t("device.pairedTitle"),
            message: t("device.pairedMessage", { name: info.name }),
            details: { deviceId: id, name: info.name, action: "paired" },
            read: true,
          });
        } else if (prev && !prev.revoked && info.revoked) {
          recordEvent({
            source: "remote",
            category: "runtime",
            level: "info",
            tone: "warning",
            title: t("device.revokedTitle"),
            message: t("device.revokedMessage", { name: info.name }),
            details: { deviceId: id, name: info.name, action: "revoked" },
            read: true,
          });
        }
      }
      knownDevices = next;
    }),
  );

  // Daemon lifecycle state transitions (install / uninstall / pending restart / upgrade staging)
  unsubs.push(
    kernel.events.on<{
      readonly installed?: boolean;
      readonly running?: boolean;
      readonly mode?: string;
      readonly version?: string;
      readonly pendingRestart?: boolean;
      readonly pendingUpgrade?: {
        readonly toVersion?: string;
        readonly fromVersion?: string;
      } | null;
    }>("daemon.changed", (status) => {
      if (!status || typeof status.installed !== "boolean") return;
      const upgradeTo = status.pendingUpgrade?.toVersion ?? "";
      const sig = `${status.installed}:${Boolean(status.pendingRestart)}:${upgradeTo}`;
      if (lastDaemonSig === undefined) {
        lastDaemonSig = sig;
        return;
      }
      if (lastDaemonSig === sig) return;
      const prevParts = lastDaemonSig.split(":");
      lastDaemonSig = sig;
      const t = translate();
      const prevInstalled = prevParts[0] === "true";
      const prevUpgradeTo = prevParts[2] ?? "";
      if (upgradeTo && upgradeTo !== prevUpgradeTo) {
        recordEvent({
          source: "daemon",
          category: "runtime",
          level: "info",
          tone: "brand",
          title: t("daemon.upgradeStagedTitle"),
          message: t("daemon.upgradeStagedMessage", { version: upgradeTo }),
          details: {
            fromVersion: status.pendingUpgrade?.fromVersion ?? status.version,
            toVersion: upgradeTo,
            pendingRestart: Boolean(status.pendingRestart),
          },
          read: true,
        });
        return;
      }
      if (status.installed !== prevInstalled) {
        recordEvent({
          source: "daemon",
          category: "runtime",
          level: "info",
          tone: status.installed ? "success" : "default",
          title: status.installed
            ? t("daemon.installedTitle")
            : t("daemon.uninstalledTitle"),
          message: status.installed
            ? t("daemon.installedMessage", {
                mode: status.mode ?? "daemon",
                version: status.version ?? "?",
              })
            : t("daemon.uninstalledMessage"),
          details: {
            installed: status.installed,
            running: Boolean(status.running),
            ...(status.mode ? { mode: status.mode } : {}),
            ...(status.version ? { version: status.version } : {}),
          },
          read: true,
        });
        return;
      }
      if (status.pendingRestart) {
        recordEvent({
          source: "daemon",
          category: "runtime",
          level: "info",
          tone: "warning",
          title: t("daemon.pendingRestartTitle"),
          message: t("daemon.pendingRestartMessage"),
          details: {
            installed: status.installed,
            pendingRestart: true,
            ...(status.version ? { version: status.version } : {}),
          },
          read: true,
        });
      }
    }),
  );

  // Secretary dispatch created
  unsubs.push(
    kernel.events.on<{
      readonly sessionId?: string;
    }>("secretary.dispatch.created", (payload) => {
      const sessionId = payload?.sessionId;
      if (!sessionId) return;
      const t = translate();
      recordEvent({
        source: "secretary",
        category: "session",
        level: "info",
        tone: "default",
        title: t("secretary.dispatchedTitle"),
        message: t("secretary.dispatchedMessage", { sessionId }),
        navigate: { kind: "session", sessionId },
        details: { sessionId },
        read: true,
      });
    }),
  );

  return unsubs;
}
