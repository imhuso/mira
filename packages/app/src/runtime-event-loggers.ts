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
  readonly isEnglishLanguage: () => boolean;
  readonly recordEvent: (input: RecordActivityEventInput) => void;
}

export function truncateLogText(raw: string, maxChars = 240): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Subscribes to high-signal Core lifecycle events so operational history is
 * automatically persisted into the unified runtime activity log for
 * troubleshooting without emitting desktop toasts or external pushes.
 */
export function registerRuntimeEventLoggers(deps: RuntimeEventLoggerDeps): Array<() => void> {
  const { kernel, isEnglishLanguage, recordEvent } = deps;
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
      const isEn = isEnglishLanguage();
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
      const titleMapZh: Record<SessionOutcomeState | "failed", string> = {
        done: "会话已完成",
        failed: "会话执行失败",
        blocked: "会话已阻塞",
        needs_user: "会话等待你的确认",
        background: "会话在后台继续运行",
        can_close: "会话已收尾，可以关闭",
      };
      const titleMapEn: Record<SessionOutcomeState | "failed", string> = {
        done: "Session completed",
        failed: "Session failed",
        blocked: "Session blocked",
        needs_user: "Session needs your input",
        background: "Session running in background",
        can_close: "Session wrapped up",
      };
      const titleMap: Record<string, string> = isEn ? titleMapEn : titleMapZh;
      const title = titleMap[state] ?? (isEn ? "Session status changed" : "会话状态已更新");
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
      const isEn = isEnglishLanguage();
      recordEvent({
        source: "config",
        category: "runtime",
        level: "info",
        tone: "default",
        title: isEn ? "Configuration updated" : "配置已更新",
        message: isEn ? `Updated setting: ${key}` : `已更新配置项：${key}`,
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
      const isEn = isEnglishLanguage();
      const itemLabel = ev.issueId
        ? ev.title && ev.title !== ev.issueId
          ? `${ev.issueId} (${truncateLogText(ev.title, 80)})`
          : ev.issueId
        : (ev.cwd ?? "autopilot");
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
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "warning",
          title: isEn ? "Autopilot waiting for batch approval" : "项目托管等待批间确认",
          message: isEn
            ? `Batch ${nextBatch ?? "?"} ready for approval (${candidateIds.length} candidates${candidateIds.length > 0 ? `: ${candidateIds.slice(0, 5).join(", ")}` : ""})`
            : `第 ${nextBatch ?? "?"} 批待确认（${candidateIds.length} 个候选需求${candidateIds.length > 0 ? `：${candidateIds.slice(0, 5).join("、")}` : ""}）`,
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
          title: isEn ? "Autopilot issue started" : "项目托管已补位开工",
          message: isEn
            ? `Started ${itemLabel}`
            : `已补位开工 ${itemLabel}`,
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
          title: isEn ? "Autopilot issue merged" : "项目托管需求已合并",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} merged ${itemLabel}`
            : `第 ${ev.batch ?? "?"} 批已合并 ${itemLabel}`,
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
          title: isEn ? "Autopilot issue completed" : "项目托管需求已完成",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} completed ${itemLabel} (${reason})`
            : `第 ${ev.batch ?? "?"} 批已完成 ${itemLabel}（${reason}）`,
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
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "needs-user",
          tone: "brand",
          title: isEn ? "Autopilot PR merged (task still active)" : "项目托管 PR 已合并（任务未完结）",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} ${prNumber !== undefined ? `PR #${prNumber}` : "PR"} merged for ${itemLabel}, keeping session managed (${reason})`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 的 ${prNumber !== undefined ? `PR #${prNumber}` : "PR"} 已合并，保持托管等待后续步骤（${reason}）`,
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
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "brand",
          title: isEn ? "Autopilot PR opened" : "项目托管已提交 PR",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} opened ${prNumber !== undefined ? `PR #${prNumber}` : "PR"} for ${itemLabel}`
            : `第 ${ev.batch ?? "?"} 批已为 ${itemLabel} 打开 ${prNumber !== undefined ? `PR #${prNumber}` : "PR"}`,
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
          title: isEn ? "User interjected in autopilot session" : "用户在托管会话中插话",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} user sent a message to ${itemLabel} (still managed)`
            : `第 ${ev.batch ?? "?"} 批用户在 ${itemLabel} 中插话（保持托管）`,
          ...(sessionNav ? { navigate: sessionNav } : {}),
          details: baseDetails,
          read: true,
        });
        return;
      }

      if (kind === "item_taken_over") {
        const reason = typeof payload.reason === "string" ? payload.reason : "user_command";
        const reasonLabel = isEn
          ? reason === "unattended_disabled"
            ? "unattended mode disabled"
            : reason === "user_command"
              ? "manual takeover"
              : "manual user message"
          : reason === "unattended_disabled"
            ? "无人值守已关闭"
            : reason === "user_command"
              ? "手动接管"
              : "人工消息介入";
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "info",
          tone: "warning",
          title: isEn ? "Autopilot item taken over" : "项目托管需求已被接管",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} handed off ${itemLabel} (${reasonLabel})`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 已被接管（${reasonLabel}）`,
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
          title: isEn ? "Autopilot item failed" : "项目托管需求执行失败",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} failed ${itemLabel}${lastError ? `: ${lastError}` : ""}`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 执行失败${lastError ? `：${lastError}` : ""}`,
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
          title: isEn ? "Autopilot item blocked" : "项目托管需求已阻塞",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} blocked on ${itemLabel}${summary ? `: ${summary}` : ""}`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 已阻塞${summary ? `：${summary}` : ""}`,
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
          title: isEn ? "Autopilot paused a changed issue" : "需求有变，已暂停处理",
          message: isEn
            ? `${itemLabel} was ${closed ? "closed" : "marked as blocked"}; its thread is paused and changes are kept`
            : `${itemLabel} 已被${closed ? "关闭" : "标为阻塞"}，对应会话已暂停，改动保留`,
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
          ? describeInterruptedBy(stoppedBy, (en, zh) => (isEn ? en : zh))
          : undefined;
        recordEvent({
          source: "autopilot",
          category: "autopilot",
          level: "stalled",
          tone: "warning",
          title: stopped
            ? isEn
              ? "Autopilot session stopped"
              : "项目托管会话已停止"
            : isEn
              ? "Autopilot session stalled"
              : "项目托管会话停滞",
          message: stopped
            ? `${itemLabel} · ${stopped}`
            : isEn
            ? `Batch ${ev.batch ?? "?"} ${itemLabel} idle without progress${idleSec !== undefined ? ` (${idleSec}s)` : ""}`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 长时间无进展${idleSec !== undefined ? `（已空闲 ${idleSec} 秒）` : ""}`,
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
          title: isEn
            ? reason === "restart"
              ? "Autopilot session interrupted by restart"
              : "Autopilot session interrupted"
            : reason === "restart"
              ? "项目托管会话因重启中断"
              : "项目托管会话已中断",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} ${itemLabel} interrupted (${reason}), awaiting driver resume`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 已中断（${reason}），等待驾驶员续推`,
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
          title: isEn ? "Autopilot session waiting for answer" : "项目托管会话等待回复提问",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} ${itemLabel} asked ${questionCount ?? 1} question(s)`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 发起了提问${questionCount ? `（${questionCount} 项）` : ""}`,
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
            ? isEn
              ? "Autopilot high-risk approval required"
              : "项目托管等待高危人工审批"
            : isEn
              ? "Autopilot approval required"
              : "项目托管等待操作审批",
          message: isEn
            ? `Batch ${ev.batch ?? "?"} ${itemLabel} requires approval${action ? ` (${action})` : ""}`
            : `第 ${ev.batch ?? "?"} 批 ${itemLabel} 等待审批${action ? `（${action}）` : ""}`,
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
          title: isEn ? "Autopilot driver changed" : "项目托管已更换驾驶员",
          message: isEn
            ? `Project ${itemLabel}: switched driver from "${fromLabel}" to "${toLabel}"`
            : `项目 ${itemLabel}：驾驶员已从「${fromLabel}」切换为「${toLabel}」`,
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
      const isEn = isEnglishLanguage();
      const name = resolveAutomationName(run.automationId);
      recordEvent({
        source: "automation",
        category: "automation",
        level: "info",
        tone: "default",
        title: isEn ? "Automation started" : "自动化开始执行",
        message: isEn
          ? `${name} started (${run.trigger ?? "schedule"})`
          : `「${name}」开始执行（触发方式：${run.trigger ?? "schedule"}）`,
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
      const isEn = isEnglishLanguage();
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
        ? isEn
          ? run.status === "timeout"
            ? "Automation timed out"
            : "Automation failed"
          : run.status === "timeout"
            ? "自动化执行超时"
            : "自动化执行失败"
        : run.status === "cancelled"
          ? isEn
            ? "Automation cancelled"
            : "自动化已取消"
          : run.status === "skipped"
            ? isEn
              ? "Automation skipped"
              : "自动化本次已跳过"
            : isEn
              ? "Automation finished"
              : "自动化执行完成";
      recordEvent({
        source: "automation",
        category: "automation",
        level: isFailure ? "error" : "info",
        tone: isFailure ? "danger" : run.status === "ok" ? "success" : "warning",
        title,
        message: isEn
          ? `${name} ${run.status}${errText ? `: ${errText}` : ""}`
          : `「${name}」状态：${run.status}${errText ? `（${errText}）` : ""}`,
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
      const isEn = isEnglishLanguage();
      const isGlobal = scope === "all";
      const scopeLabel = isGlobal ? (isEn ? "global" : "全局") : scope;
      recordEvent({
        source: "unattended",
        category: "runtime",
        level: "info",
        tone: payload.on ? "brand" : "default",
        title: payload.on
          ? isEn
            ? "Unattended mode enabled"
            : "无人值守已开启"
          : isEn
            ? "Unattended mode disabled"
            : "无人值守已关闭",
        message: payload.on
          ? isEn
            ? `Enabled unattended mode (${scopeLabel})${payload.state?.note ? `: ${truncateLogText(payload.state.note, 120)}` : ""}`
            : `已开启无人值守（范围：${scopeLabel}）${payload.state?.note ? `：${truncateLogText(payload.state.note, 120)}` : ""}`
          : isEn
            ? `Disabled unattended mode (${scopeLabel})`
            : `已关闭无人值守（范围：${scopeLabel}）`,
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
      const isEn = isEnglishLanguage();
      const prLabel = pr.number !== undefined ? `PR #${pr.number}` : "PR";
      recordEvent({
        source: "session",
        category: "session",
        level: "info",
        tone: pr.state === "merged" ? "success" : "brand",
        title:
          pr.state === "merged"
            ? isEn
              ? "Session PR merged"
              : "会话 PR 已合并"
            : isEn
              ? "Session delivery updated"
              : "会话交付状态已更新",
        message: isEn
          ? `${prLabel} is ${pr.state}${pr.title ? ` (${truncateLogText(pr.title, 100)})` : ""}`
          : `${prLabel} 状态：${pr.state}${pr.title ? `（${truncateLogText(pr.title, 100)}）` : ""}`,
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
        const isEn = isEnglishLanguage();
        const reason = typeof ev.reason === "string" ? truncateLogText(ev.reason, 180) : "";
        const isRevert = ev.direction === "revert" || /reverted to primary/i.test(reason);
        recordEvent({
          source: "session",
          category: "session",
          level: "info",
          tone: isRevert ? "success" : "warning",
          title: isRevert
            ? isEn
              ? "Reverted to primary model"
              : "已自动切回主模型"
            : isEn
              ? "Model fallback switched"
              : "已自动切换备用模型",
          message: isEn
            ? `${ev.from ?? "?"} → ${ev.to ?? "?"}${reason ? ` (${reason})` : ""}`
            : `${ev.from ?? "?"} → ${ev.to ?? "?"}${reason ? `（${reason}）` : ""}`,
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
        const isEn = isEnglishLanguage();
        const reason = typeof ev.reason === "string" ? truncateLogText(ev.reason, 180) : "";
        const delaySec = delayMs !== undefined ? Math.round(delayMs / 1000) : undefined;
        recordEvent({
          source: "session",
          category: "session",
          level: "info",
          tone: "warning",
          title: isEn ? "Session retry scheduled" : "会话已安排自动重试",
          message: isEn
            ? `Attempt ${attempt}${ev.maxAttempts ? `/${ev.maxAttempts}` : ""}${delaySec !== undefined ? ` in ${delaySec}s` : ""}${reason ? `: ${reason}` : ""}`
            : `第 ${attempt}${ev.maxAttempts ? `/${ev.maxAttempts}` : ""} 次重试${delaySec !== undefined ? `（等待 ${delaySec} 秒）` : ""}${reason ? `：${reason}` : ""}`,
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
        const isEn = isEnglishLanguage();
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
            ? isEn
              ? "High-risk approval requested"
              : "等待高危操作人工审批"
            : isEn
              ? "Approval requested"
              : "会话请求操作审批",
          message: isEn
            ? `Action ${action ?? "operation"} requires approval`
            : `操作 ${action ?? "未知操作"} 等待审批`,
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
      const isEn = isEnglishLanguage();
      recordEvent({
        source: "session",
        category: "session",
        level: "info",
        tone: payload.status === "allowed" ? "success" : "warning",
        title: isEn ? "Approval resolved" : "审批已处理",
        message: isEn
          ? `Approval ${payload.requestId ?? ""} ${payload.status}`.trim()
          : `审批 ${payload.requestId ?? ""} 已${payload.status === "allowed" ? "放行" : payload.status === "denied" ? "拒绝" : "过期"}`.trim(),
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
      const isEn = isEnglishLanguage();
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
          ? isEn
            ? "Change gate passed"
            : "改动门禁已通过"
          : isEn
            ? "Change gate blocked"
            : "改动门禁拦截高危变更",
        message: verdict.allowed
          ? isEn
            ? `${verdict.key} passed change gate`
            : `${verdict.key} 已通过改动门禁`
          : isEn
            ? `${verdict.key} matched ${findings.length} high-risk finding(s)${rules.length > 0 ? `: ${rules.join(", ")}` : ""}`
            : `${verdict.key} 命中 ${findings.length} 项高危规则${rules.length > 0 ? `：${rules.join("、")}` : ""}`,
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
      const isEn = isEnglishLanguage();
      const blocked = payload.status === "blocked";
      recordEvent({
        source: "team",
        category: "runtime",
        level: blocked ? "needs-user" : "info",
        tone: blocked ? "warning" : "success",
        title: blocked
          ? isEn
            ? "Team gate blocked"
            : "团队门禁已拦截"
          : isEn
            ? "Team gate passed"
            : "团队门禁已通过",
        message: isEn
          ? `Run ${payload.runId} step ${payload.stepId} ${payload.status}${payload.reason ? `: ${truncateLogText(payload.reason, 160)}` : ""}`
          : `团队任务 ${payload.runId} 步骤 ${payload.stepId} ${blocked ? "被拦截" : "已通过"}${payload.reason ? `：${truncateLogText(payload.reason, 160)}` : ""}`,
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
      const isEn = isEnglishLanguage();
      const err = entry.error ? truncateLogText(entry.error, 180) : undefined;
      recordEvent({
        source: "team",
        category: "runtime",
        level: "error",
        tone: "warning",
        title: isEn ? "Team lead guard fail-open" : "团队主控护栏异常放行",
        message: isEn
          ? `Guard ${entry.hookId} failed open for ${entry.toolName ?? "tool"}${err ? `: ${err}` : ""}`
          : `护栏 ${entry.hookId} 对 ${entry.toolName ?? "工具"} 异常放行${err ? `：${err}` : ""}`,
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
      const isEn = isEnglishLanguage();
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
          recordEvent({
            source: "model",
            category: "runtime",
            level: "info",
            tone: "warning",
            title: isEn ? "Model entered cooldown" : "模型已进入熔断冷却",
            message: isEn
              ? `${target} marked ${entry.kind}${entry.reason ? `: ${truncateLogText(entry.reason, 160)}` : ""}`
              : `${target} 进入冷却（${entry.kind}）${entry.reason ? `：${truncateLogText(entry.reason, 160)}` : ""}`,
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
            title: isEn ? "Model health recovered" : "模型健康状态已恢复",
            message: isEn
              ? `${target} cleared from cooldown (${prevKind})`
              : `${target} 已解除冷却（原原因：${prevKind}）`,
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
      const isEn = isEnglishLanguage();
      const paths = Array.isArray(state?.changedPaths) ? state.changedPaths : [];
      recordEvent({
        source: "plugin",
        category: "runtime",
        level: "info",
        tone: "success",
        title: isEn ? "Plugins reloaded" : "插件已重新加载",
        message: isEn
          ? `Reloaded plugins${paths.length > 0 ? ` (${paths.length} changed paths)` : ""}`
          : `插件重载完成${paths.length > 0 ? `（涉及 ${paths.length} 个变更路径）` : ""}`,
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
      const isEn = isEnglishLanguage();
      const addr = status.host && status.port ? `${status.host}:${status.port}` : undefined;
      recordEvent({
        source: "remote",
        category: "runtime",
        level: err ? "error" : "info",
        tone: err ? "danger" : status.listening ? "success" : "default",
        title: err
          ? isEn
            ? "Remote access error"
            : "远程访问监听异常"
          : status.listening
            ? isEn
              ? "Remote access listening"
              : "远程访问已开启监听"
            : isEn
              ? "Remote access stopped"
              : "远程访问已停止",
        message: err
          ? err
          : status.listening
            ? isEn
              ? `Listening on ${addr ?? "private network"}`
              : `正在监听 ${addr ?? "私网地址"}`
            : isEn
              ? "Remote listener is not running"
              : "远程监听未运行",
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
      const isEn = isEnglishLanguage();
      for (const [id, info] of next) {
        const prev = knownDevices.get(id);
        if (!prev && !info.revoked) {
          recordEvent({
            source: "remote",
            category: "runtime",
            level: "info",
            tone: "success",
            title: isEn ? "Remote device paired" : "已配对新远程设备",
            message: isEn ? `Paired device: ${info.name}` : `已配对设备：${info.name}`,
            details: { deviceId: id, name: info.name, action: "paired" },
            read: true,
          });
        } else if (prev && !prev.revoked && info.revoked) {
          recordEvent({
            source: "remote",
            category: "runtime",
            level: "info",
            tone: "warning",
            title: isEn ? "Remote device revoked" : "已吊销远程设备",
            message: isEn ? `Revoked device: ${info.name}` : `已吊销设备：${info.name}`,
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
      const isEn = isEnglishLanguage();
      const prevInstalled = prevParts[0] === "true";
      const prevUpgradeTo = prevParts[2] ?? "";
      if (upgradeTo && upgradeTo !== prevUpgradeTo) {
        recordEvent({
          source: "daemon",
          category: "runtime",
          level: "info",
          tone: "brand",
          title: isEn ? "Daemon upgrade staged" : "后台服务已进入升级切换",
          message: isEn
            ? `Upgrading daemon to v${upgradeTo}`
            : `后台服务正在升级至 v${upgradeTo}`,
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
            ? isEn
              ? "Background daemon installed"
              : "已安装后台常驻服务"
            : isEn
              ? "Background daemon uninstalled"
              : "已卸载后台常驻服务",
          message: status.installed
            ? isEn
              ? `Daemon installed (${status.mode ?? "daemon"}, v${status.version ?? "?"})`
              : `后台常驻服务已安装（${status.mode ?? "daemon"}，v${status.version ?? "?"}）`
            : isEn
              ? "Background daemon removed"
              : "后台常驻服务已移除",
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
          title: isEn ? "Daemon waiting to restart" : "后台服务等待回合结束后重启",
          message: isEn
            ? "Draining active turns before daemon restart"
            : "正在等待进行中的回合收口后重启后台服务",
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
      const isEn = isEnglishLanguage();
      recordEvent({
        source: "secretary",
        category: "session",
        level: "info",
        tone: "default",
        title: isEn ? "Secretary dispatched task" : "秘书已派发任务",
        message: isEn
          ? `Dispatched work to session ${sessionId}`
          : `已向会话 ${sessionId} 派发任务`,
        navigate: { kind: "session", sessionId },
        details: { sessionId },
        read: true,
      });
    }),
  );

  return unsubs;
}
