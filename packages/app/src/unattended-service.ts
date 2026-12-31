import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createCoreTranslator } from "./i18n/index.ts";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { Decision, ModelRef } from "@mira/runtime-api";
import type {
  Store,
  UnattendedAlertKind,
  UnattendedClearLedgerOptions,
  UnattendedDecider,
  UnattendedDeciderKind,
  UnattendedDecisionStatus,
  UnattendedDeliveryState,
  UnattendedLedgerEntry,
  UnattendedLedgerFoldPatch,
  UnattendedLedgerKind,
  UnattendedLedgerQuery,
  UnattendedLedgerSource,
  UnattendedOptionItem,
  UnattendedReverseAtomicResult,
  UnattendedStateRecord,
  UnattendedStore,
} from "@mira/store-api";
import {
  PLUGIN_NOTIFICATION_TOPIC,
  STATUS_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type CallerContext,
  type PluginActionResult,
  type PluginNavigateTarget,
  type PluginPageContribution,
  type PluginTone,
  type PluginViewBlock,
  type PluginViewContext,
  type PluginViewDocument,
  type StatusItem,
  type StatusItemContributor,
} from "@mira/ui-api";
import {
  BUILTIN_PROMPT_TEMPLATES,
  renderPromptTemplate,
  resolvePromptLanguage,
  type LayeredConfigService,
  type PromptLanguage,
  type PromptTemplateId,
  type PromptTemplateRegistry,
} from "./config/index.ts";
import {
  resolveCanonicalProjectRoot,
  resolveEffectiveHardGates,
  type MiraConfigStore,
} from "./mira-config.ts";
import { AppError } from "./errors.ts";
import { HABIT_SERVICE_NAME, type HabitService } from "./habit-service.ts";
import type { ModelService } from "./model-service.ts";
import {
  NOTIFICATION_SERVICE_NAME,
  type NotificationService,
} from "./notification-service.ts";
import {
  PRESENCE_CHANGED_TOPIC,
  PRESENCE_SERVICE_NAME,
  type PresenceChangedEvent,
  type PresenceService,
} from "./presence-service.ts";
import type { SessionInboxService } from "./session-inbox.ts";
import {
  isToolLessServedModel,
  SESSION_WORK_STOPPED_TOPIC,
  type SessionWorkStoppedPayload,
} from "./session/session-helpers.ts";
import {
  computeHardGateInputFingerprint,
  isUserOnlyApprovalDetail,
  SESSION_DELIVERY_CHANGED_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  type PendingApprovalRecord,
  type SessionDeliveryChangedPayload,
  type SessionOutcomeChangedPayload,
  type SessionRuntimeEventPayload,
  type SessionService,
  type SessionSummary,
  type SessionUserPromptPayload,
  type SessionInboxNotice,
} from "./session-service.ts";
import {
  assertUserOnlyAction,
  attributeDecision,
  formatApprovalDecisionContent,
  formatAskDecisionContent,
  formatDeciderDisplay,
  formatDecisionStatusDisplay,
  formatReversibilityDisplay,
  redactHardGateText,
  sanitizeHardGateValue,
  type AskSnapshotForDecision,
  type DecisionActorHint,
  type SessionAutopilotDriverInfo,
} from "./unattended-attribution.ts";
export {
  assertUserOnlyAction,
  attributeDecision,
  redactHardGateText,
  type DecisionActorHint,
};
import {
  matchHardGate,
  SECRET_READ_CONFIG_GUIDANCE_ZH,
} from "./tool-permissions.ts";
import {
  type AutoContinueGuard,
  type AutoContinueTrip,
  ensureAutoContinueGuard,
} from "./auto-continue-guard.ts";

export const UNATTENDED_CHANGED_TOPIC = "unattended.changed";
export const UNATTENDED_LEDGER_UPDATED_TOPIC = "unattended.ledger.updated";
export const UNATTENDED_REPORT_TOPIC = "unattended.report";
export const UNATTENDED_REMINDER_TOPIC = "unattended.reminder";
export const UNATTENDED_PAGE_ID = "core.unattended.ledger";
export const BRIEFING_READY_TOPIC = "briefing.ready";
/** Default briefing window when the user has not been away yet. */
const BRIEFING_DEFAULT_WINDOW_MS = 24 * 60 * 60_000;

export interface UnattendedSetInput {
  readonly scope?: "all" | string;
  readonly on: boolean;
  readonly note?: string;
  readonly cwd?: string;
}

export interface UnattendedLogInput {
  readonly sessionId: string;
  readonly kind: UnattendedLedgerKind;
  readonly summary?: string;
  readonly detail?: string;
  readonly topic?: string;
  readonly choice?: string;
  readonly basis?: string;
  readonly decider?: UnattendedDecider;
  readonly eventKey?: string;
  readonly reversible?: boolean;
  readonly irreversibleReason?: string;
  readonly point?: string;
  readonly question?: string;
  readonly options?: readonly UnattendedOptionItem[];
  readonly recommend?: string;
  readonly resume?: string;
  readonly scene?: string;
  readonly issue?: string;
  readonly inputFingerprint?: string;
  readonly toolName?: string;
  readonly source?: UnattendedLedgerSource;
  readonly repoRoot?: string;
  readonly batchId?: string;
  readonly caller?: CallerContext;
  readonly invokerSessionId?: string;
  readonly cliInteractive?: boolean;
  readonly inProcessActor?: DecisionActorHint;
}

export interface RecordAskDecisionInput {
  readonly ask: AskSnapshotForDecision;
  readonly answers?: Readonly<Record<string, unknown>>;
  readonly cancelled?: boolean;
  readonly basis?: string;
  readonly reversible?: boolean;
  readonly irreversibleReason?: string;
  readonly caller?: CallerContext;
  readonly invokerSessionId?: string;
  readonly driverEpoch?: number;
  readonly cliInteractive?: boolean;
  readonly inProcessActor?: DecisionActorHint;
}

export interface RecordApprovalDecisionInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly pending?: Pick<PendingApprovalRecord, "action" | "detail" | "sessionId">;
  readonly decision: Decision;
  readonly basis?: string;
  readonly reversible?: boolean;
  readonly irreversibleReason?: string;
  readonly caller?: CallerContext;
  readonly invokerSessionId?: string;
  readonly driverEpoch?: number;
  readonly cliInteractive?: boolean;
  readonly inProcessActor?: DecisionActorHint;
}

export interface UnattendedReverseInput {
  readonly choice?: string;
  readonly note?: string;
  readonly withdraw?: boolean;
}

export interface UnattendedReverseResult {
  readonly reversed: boolean;
  readonly status: "reversed" | "withdrawn";
  readonly original: UnattendedLedgerEntry;
  readonly reversal: UnattendedLedgerEntry;
  readonly delivered: boolean;
  readonly deliveredSessionId?: string;
  readonly createdHandoffSession?: boolean;
  readonly deliveryError?: string;
}

export interface UnattendedRedeliverResult {
  readonly id: string;
  readonly delivered: boolean;
  readonly entry: UnattendedLedgerEntry;
  readonly sessionId?: string;
  readonly createdHandoffSession?: boolean;
  readonly error?: string;
}

export interface UnattendedSeenInput {
  readonly ids?: readonly string[];
  readonly repoRoot?: string;
  readonly sessionId?: string;
  readonly decider?: UnattendedDeciderKind;
  readonly status?: UnattendedDecisionStatus;
  readonly all?: boolean;
}

export interface UnattendedSeenResult {
  readonly updatedCount: number;
  readonly updatedIds: readonly string[];
}

export interface UnattendedDecisionsQuery {
  readonly project?: string;
  readonly repoRoot?: string;
  readonly sessionId?: string;
  readonly decider?: UnattendedDeciderKind;
  readonly status?: UnattendedDecisionStatus;
  readonly unseen?: boolean;
}

export interface UnattendedResolveOptions {
  readonly choice?: string;
  readonly note?: string;
  readonly repoRoot?: string;
  readonly sessionId?: string;
  readonly resumeSession?: boolean;
  /** Origin of the resolution call; `"agent"` (e.g. `unattended_log`) is forbidden from self-granting hard-gate「放行一次」. */
  readonly caller?: "user" | "agent";
}

export interface UnattendedResolveResult {
  readonly resolved: boolean;
  readonly clearedRepo: boolean;
  readonly error?: string;
  readonly resumedSession?: boolean;
  readonly resumedSessionId?: string;
  readonly createdHandoffSession?: boolean;
  readonly repoRoot?: string;
  readonly entry?: UnattendedLedgerEntry;
  readonly report?: UnattendedReport;
}

export interface UnattendedReport {
  readonly scope: string;
  readonly batchId?: string;
  readonly repoRoot?: string;
  readonly generatedAt: number;
  readonly startedAt?: number;
  readonly durationMs: number;
  readonly autoContinueCount: number;
  readonly decisions: readonly UnattendedLedgerEntry[];
  readonly unresolvedBlockers: readonly UnattendedLedgerEntry[];
  readonly resolvedBlockers: readonly UnattendedLedgerEntry[];
  readonly incidents?: readonly UnattendedLedgerEntry[];
  readonly clearedLedger: boolean;
  readonly markdown: string;
}

export interface UnattendedStatusSnapshot {
  readonly globalOn: boolean;
  readonly globalState?: UnattendedStateRecord;
  readonly activeForSession: boolean;
  readonly sessionId?: string;
  readonly sessionState?: UnattendedStateRecord;
  readonly activeScopes: readonly UnattendedStateRecord[];
  readonly runningManagedCount: number;
  readonly unresolvedBlockerCount: number;
  readonly decisionCount: number;
  readonly alert?: UnattendedAlertKind;
}

export interface UnattendedSetResult {
  readonly state: UnattendedStateRecord;
  readonly status: UnattendedStatusSnapshot;
  readonly unblockedCount: number;
  readonly report?: UnattendedReport;
  readonly recoveryInstruction?: string;
}

export interface BriefingSessionItem {
  readonly sessionId: string;
  readonly title?: string;
  readonly cwd: string;
  readonly summary?: string;
  readonly prUrl?: string;
  readonly prNumber?: number;
}

/** Morning briefing: the single human decision entry after an away period. */
export interface Briefing {
  readonly generatedAt: number;
  readonly since: number;
  readonly completed: readonly BriefingSessionItem[];
  readonly merged: readonly BriefingSessionItem[];
  readonly prOpen: readonly BriefingSessionItem[];
  readonly pending: readonly UnattendedLedgerEntry[];
  readonly decisions: readonly UnattendedLedgerEntry[];
  /** Runtime failures / stalls / auto-continue caps (never enters pending decisions). */
  readonly incidents: readonly UnattendedLedgerEntry[];
  /** Session reminders due today. */
  readonly reminders: readonly BriefingReminder[];
}

export interface BriefingResolveInput {
  readonly id: string;
  readonly choice: string;
  readonly note?: string;
  readonly repoRoot?: string;
}

export interface BriefingResolveResult {
  readonly resolved: boolean;
  readonly resumedSessionId?: string;
  readonly habitRecorded: boolean;
  readonly entry?: UnattendedLedgerEntry;
}

/** Ledger `topic` prefix marking blockers created by a hard gate; never learned as habits. */
const HARD_GATE_TOPIC_PREFIX = "hard-gate:";
export const HARD_GATE_OPTION_DENY = "维持禁止";
export const HARD_GATE_OPTION_ALLOW_ONCE = "放行一次";

interface BashJobsLike {
  listJobs(sessionId?: string): readonly { readonly status: string }[];
}

/** Reminder automation due within the briefing day. */
export interface BriefingReminder {
  readonly id: string;
  readonly name?: string;
}

/** Slice of AutomationService used for the stall exemption and the briefing list. */
interface ReminderAutomationsLike {
  hasPendingReminder?(sessionId: string): boolean;
  listDueReminders?(range: { readonly from: number; readonly to: number }): readonly BriefingReminder[];
}

export interface UnattendedServiceOptions {
  readonly configService?: LayeredConfigService;
  readonly prompts?: PromptTemplateRegistry;
  readonly now?: () => number;
}

/**
 * Resolves the canonical main repository root for a working directory (even
 * when `cwd` is inside a git worktree) without spawning a `git` subprocess.
 * Falls back to `path.resolve(cwd)`.
 */
export function resolveMainRepoRoot(cwd: string): string {
  return resolveCanonicalProjectRoot(cwd);
}

function escapeMarkdownCell(text: string | undefined): string {
  return (text ?? "").replace(/\|/g, "\\|").replace(/\r?\n+/g, "<br>");
}

function formatBlockerDetail(input: {
  readonly point?: string;
  readonly options?: readonly UnattendedOptionItem[];
  readonly recommend?: string;
  readonly resume?: string;
  readonly scene?: string;
  readonly issue?: string;
}): string | undefined {
  const parts: string[] = [];
  if (input.point) parts.push(`卡点：${input.point}`);
  if (input.options && input.options.length > 0) {
    const optText = input.options
      .map(
        (o, idx) =>
          `${idx + 1}. ${o.label}${o.consequence ? `（${o.consequence}）` : ""}`,
      )
      .join("；");
    parts.push(`选项：${optText}`);
  }
  if (input.recommend) parts.push(`推荐：${input.recommend}`);
  if (input.resume) parts.push(`恢复步骤：${input.resume}`);
  if (input.scene) parts.push(`现场：${input.scene}`);
  if (input.issue) parts.push(`关联：${input.issue}`);
  return parts.length > 0 ? parts.join(" ｜ ") : undefined;
}

export function formatBlockerRecoveryLines(
  blockers: readonly UnattendedLedgerEntry[],
): string {
  return blockers
    .map((raw) => {
      const b = redactLedgerEntry(raw);
      const displayId = b.code ?? b.id;
      const question = b.question ?? b.summary;
      const optionsText =
        b.options && b.options.length > 0
          ? b.options
              .map(
                (o, i) =>
                  `${i + 1}. ${o.label}${o.consequence ? ` —— ${o.consequence}` : ""}`,
              )
              .join("；")
          : undefined;
      const segs = [
        `- ${displayId}${b.issue ? `（${b.issue}）` : ""}：${question}`,
        ...(b.point ? [`卡点：${b.point}`] : []),
        ...(optionsText ? [`选项：${optionsText}`] : []),
        ...(b.recommend ? [`推荐：${b.recommend}`] : []),
        ...(b.scene ? [`现场：${b.scene}`] : []),
        ...(b.resume ? [`恢复：${b.resume}`] : []),
        ...(!optionsText && !b.recommend && b.detail ? [`详情：${b.detail}`] : []),
      ];
      return segs.join(" ｜ ");
    })
    .join("\n");
}

export class UnattendedService {
  private readonly kernel: Kernel;
  private readonly sessions: SessionService;
  private readonly configService?: LayeredConfigService;
  private readonly prompts?: PromptTemplateRegistry;
  private readonly now: () => number;

  private readonly states = new Map<string, UnattendedStateRecord>();
  private readonly fallbackLedger = new Map<string, UnattendedLedgerEntry>();
  private readonly prevSessionStatus = new Map<string, string>();
  private readonly turnSawToolCall = new Set<string>();
  /** Sessions nudged by auto-continue that have produced no model output since. */
  private readonly awaitingModelReply = new Set<string>();
  private readonly stalledSessions = new Set<string>();
  /** Sessions whose work was explicitly stopped via `stop_work({ all: true })` until next user prompt. */
  private readonly stoppedByWorkStop = new Set<string>();
  /** Tool-less (native CLI bridge) sessions already reported as skipped, so the ledger logs once. */
  private readonly toolLessSkipped = new Set<string>();
  /** True while `set({scope:"all"})` itself drives presence, so the presence listener skips re-applying. */
  private applyingPresence = false;
  private lastAwaySince?: number;
  private lastBriefing?: Briefing;
  private readonly sessionCounters = new Map<
    string,
    { autoContinueCount: number; noToolTurns: number }
  >();
  private readonly unresolvedCountsBySession = new Map<string, number>();
  private readonly remindedRepos = new Set<string>();
  private readonly settledApprovalIds = new Set<string>();
  private readonly foldedAutoAllowApprovalIds = new Set<string>();
  private readonly hardGateHits = new Map<string, number>();
  private readonly ledgerFoldOverrides = new Map<
    string,
    {
      readonly occurrences: number;
      readonly patch?: UnattendedLedgerFoldPatch;
    }
  >();
  private logEntryQueue: Promise<unknown> = Promise.resolve();
  private lastClosedBatchId?: string;
  private readonly unsubs: Unsubscribe[] = [];
  private readonly guard: AutoContinueGuard;

  constructor(
    kernel: Kernel,
    sessions: SessionService,
    options?: UnattendedServiceOptions,
  ) {
    this.kernel = kernel;
    this.sessions = sessions;
    this.configService = options?.configService;
    this.prompts = options?.prompts;
    this.now = options?.now ?? (() => Date.now());

    // Attached before our own listeners so turn-end bookkeeping is current when we decide.
    this.guard = ensureAutoContinueGuard(kernel);
    this.unsubs.push(this.guard.onTrip((trip) => void this.handleGuardTrip(trip)));
    this.subscribeEvents();
    this.registerContributions();
  }

  private getPresence(): PresenceService | undefined {
    return this.kernel.services.tryGet<PresenceService>(PRESENCE_SERVICE_NAME);
  }

  private getStore(): UnattendedStore | undefined {
    return this.kernel.services.tryGet<Store>("store")?.unattended;
  }

  private getConfig(cwd?: string) {
    const cfgSvc =
      this.configService ??
      this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    if (cfgSvc) {
      return cfgSvc.getEffectiveConfig(cwd).unattended;
    }
    return { autoContinueMax: 50, stallNoToolTurns: 3, preventSleep: true };
  }

  private emitNotification(input: {
    readonly title: string;
    readonly message: string;
    readonly tone?: PluginTone;
    readonly navigate?: PluginNavigateTarget;
  }): void {
    const svc = this.kernel.services.tryGet<NotificationService>(
      NOTIFICATION_SERVICE_NAME,
    );
    if (svc) {
      void svc
        .notify({
          source: "core.unattended",
          title: input.title,
          message: input.message,
          tone: input.tone,
          level:
            input.tone === "danger"
              ? "error"
              : input.tone === "warning"
                ? "needs-user"
                : "info",
          navigate: input.navigate,
        })
        .catch(() => {
          // Best-effort unified notification dispatch
        });
      return;
    }
    this.kernel.events.emit(PLUGIN_NOTIFICATION_TOPIC, {
      pluginId: "core.unattended",
      title: input.title,
      message: input.message,
      tone: input.tone,
      navigate: input.navigate,
    });
  }

  private resolveLang(): PromptLanguage {
    const store = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return resolvePromptLanguage(store?.read().language);
  }

  private renderPrompt(
    id: PromptTemplateId,
    vars: Readonly<Record<string, string | number>> = {},
    cwd?: string,
  ): string {
    const reg =
      this.prompts ??
      this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
    const raw =
      reg?.show(id, cwd).content ?? BUILTIN_PROMPT_TEMPLATES[id].defaultContent;
    return renderPromptTemplate(raw, vars);
  }

  private getResumePrompt(cwd?: string): string {
    return this.renderPrompt("unattended.resume", {}, cwd);
  }

  private static readonly REMINDED_REPOS_KV_KEY = "unattended:reminded-repos:v1";

  private async persistRemindedRepos(): Promise<void> {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store?.kv) return;
    try {
      await store.kv.set(UnattendedService.REMINDED_REPOS_KV_KEY, [...this.remindedRepos]);
    } catch {
      // Best-effort persistence
    }
  }

  async hydrateFromStore(): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    try {
      const fullStore = this.kernel.services.tryGet<Store>("store");
      const savedReminded = await fullStore?.kv?.get<readonly string[]>(
        UnattendedService.REMINDED_REPOS_KV_KEY,
      );
      if (Array.isArray(savedReminded)) {
        for (const r of savedReminded) {
          if (typeof r === "string" && r.trim()) {
            this.remindedRepos.add(r);
          }
        }
      }
      const savedStates = await store.listStates();
      for (const rec of savedStates) {
        if (rec.scope !== "all") {
          const sess = this.sessions.getSession(rec.scope);
          if (!sess || sess.status === "disposed") {
            await store.deleteState(rec.scope).catch(() => {});
            continue;
          }
        }
        this.states.set(rec.scope, rec);
      }
      if (store.markPendingDeliveriesUndelivered) {
        await store
          .markPendingDeliveriesUndelivered(
            "Core restarted before delivery completed",
            this.now(),
          )
          .catch(() => {});
      }
      await this.rebuildUnresolvedSessionIndex();
    } catch {
      // Best-effort hydration
    }
  }

  private async rebuildUnresolvedSessionIndex(): Promise<void> {
    const open = await this.listLedger({ kind: "blocker", includeResolved: false });
    this.unresolvedCountsBySession.clear();
    for (const item of open) {
      if (!item.sessionId) continue;
      const sess = this.sessions.getSession(item.sessionId);
      if (sess && (sess.archived || sess.status === "disposed")) continue;
      this.unresolvedCountsBySession.set(
        item.sessionId,
        (this.unresolvedCountsBySession.get(item.sessionId) ?? 0) + 1,
      );
    }
  }

  /**
   * Synchronous O(1) guard used by `SessionService.cleanSessions` so sessions
   * carrying unresolved unattended blockers or active solo unattended state are
   * never archived or disposed by batch cleanup.
   */
  hasPendingAttentionForSession(sessionId: string): boolean {
    if ((this.unresolvedCountsBySession.get(sessionId) ?? 0) > 0) {
      return true;
    }
    if (this.states.get(sessionId)?.on) {
      return true;
    }
    return false;
  }

  private async saveState(rec: UnattendedStateRecord): Promise<void> {
    this.states.set(rec.scope, rec);
    const store = this.getStore();
    if (store) {
      await store.upsertState(rec);
    }
  }

  private resolveTargetMainSessionId(sessionId: string): string {
    const agentSvc = this.kernel.services.tryGet<{
      getByChildSessionId(
        id: string,
      ): { readonly parentSessionId?: string } | undefined;
    }>("agents");
    const subagent = agentSvc?.getByChildSessionId(sessionId);
    if (subagent?.parentSessionId) {
      return subagent.parentSessionId;
    }
    const sess = this.sessions.getSession(sessionId);
    if (sess?.parentSessionId) {
      return sess.parentSessionId;
    }
    return sessionId;
  }

  /** Global unattended == presence `away`; the "all" record mirrors it. */
  isGlobalOn(): boolean {
    return this.getPresence()?.isAway() ?? Boolean(this.states.get("all")?.on);
  }

  shouldPreventSleep(): boolean {
    if (this.getConfig().preventSleep === false) {
      return false;
    }
    if (this.states.get("all")?.on) {
      return true;
    }
    for (const [scope, rec] of this.states) {
      if (scope === "all" || !rec.on) continue;
      const sess = this.sessions.getSession(scope);
      if (sess && sess.status === "running") {
        return true;
      }
    }
    return false;
  }

  private isUntrustedOriginSession(sessionId: string): boolean {
    const seen = new Set<string>();
    let curId: string | undefined = sessionId;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const sess = this.sessions.getSession(curId);
      if (!sess) break;
      if (sess.metadata?.untrustedOrigin === true) return true;
      curId = sess.parentSessionId;
    }
    return false;
  }

  isActiveForSession(sessionId: string): boolean {
    if (this.isUntrustedOriginSession(sessionId)) {
      return false;
    }
    if (this.isGlobalOn()) {
      return true;
    }
    return this.isSoloUnattendedOn(sessionId);
  }

  /** True when this session itself (not global away) has solo unattended turned on. */
  isSoloUnattendedOn(sessionId: string): boolean {
    if (this.isUntrustedOriginSession(sessionId)) {
      return false;
    }
    const mainId = this.resolveTargetMainSessionId(sessionId);
    return Boolean(this.states.get(mainId)?.on || this.states.get(sessionId)?.on);
  }

  getActiveScopeForSession(sessionId: string): UnattendedStateRecord | undefined {
    if (this.isUntrustedOriginSession(sessionId)) {
      return undefined;
    }
    const mainId = this.resolveTargetMainSessionId(sessionId);
    const direct = this.states.get(mainId);
    if (direct?.on) return direct;
    const global = this.states.get("all");
    if (global?.on && this.isGlobalOn()) return global;
    return undefined;
  }

  /** Away (or solo unattended) never shows a human form: `ask` returns the decision/blocker guidance. */
  shouldInterceptAsk(sessionId: string): boolean {
    return this.isActiveForSession(sessionId);
  }

  private countRunningManagedSessions(): number {
    return this.sessions
      .listSessions()
      .filter(
        (s) =>
          !s.parentSessionId &&
          !s.archived &&
          s.status === "running" &&
          this.isActiveForSession(s.id),
      ).length;
  }

  private getReminders(): ReminderAutomationsLike | undefined {
    return this.kernel.services.tryGet<ReminderAutomationsLike>("automations");
  }

  /**
   * True while the session waits on its own subagents, background jobs, or a
   * pending `remind_me` reminder.
   */
  hasInFlightBackgroundWork(sessionId: string): boolean {
    const agents = this.kernel.services.tryGet<{
      countActiveSubagents?(parentSessionId: string): number;
    }>("agents");
    if ((agents?.countActiveSubagents?.(sessionId) ?? 0) > 0) {
      return true;
    }
    if (this.getReminders()?.hasPendingReminder?.(sessionId)) {
      return true;
    }
    return (
      this.kernel.services
        .tryGet<BashJobsLike>("bashJobs")
        ?.listJobs(sessionId)
        .some((j) => j.status === "queued" || j.status === "running") ?? false
    );
  }

  /**
   * Away approval policy: hard-gated calls are logged as a
   * blocker and denied so the model moves on; everything else is allowed.
   * Never pauses the session and never pushes a per-item notification.
   * Cards marked `userOnly` (e.g. high-risk merges) are never settled
   * here: they stay in the Inbox / the briefing while the agent moves on.
   */
  private async settleAwayApproval(
    sessionId: string,
    approvalId: string,
    action: string,
    detail: unknown,
  ): Promise<void> {
    const isToolHardGateCard =
      typeof detail === "object" &&
      detail !== null &&
      "hardGate" in detail &&
      (detail as { readonly hardGate?: unknown }).hardGate === true;
    if (isUserOnlyApprovalDetail(detail) && !isToolHardGateCard) {
      return;
    }
    if (this.settledApprovalIds.has(approvalId)) {
      return;
    }
    this.settledApprovalIds.add(approvalId);
    if (this.settledApprovalIds.size > 2000) {
      const oldest = this.settledApprovalIds.values().next().value;
      if (oldest) this.settledApprovalIds.delete(oldest);
    }

    const d =
      detail && typeof detail === "object"
        ? (detail as { readonly toolName?: unknown; readonly input?: unknown })
        : {};
    const toolName = typeof d.toolName === "string" ? d.toolName : action;
    const input =
      d.input && typeof d.input === "object"
        ? (d.input as Readonly<Record<string, unknown>>)
        : {};
    const sess = this.sessions.getSession(sessionId);
    const configStore =
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    const customHardGates = resolveEffectiveHardGates(configStore, sess?.cwd);
    const sessionBranches = this.sessions.getSessionBranches?.(sessionId) ?? [];
    const gate = matchHardGate({
      toolName,
      input,
      ...(sess?.cwd ? { cwd: sess.cwd } : {}),
      allowedWriteRoots: this.sessions.getAllowedWriteRoots?.(sessionId) ?? [],
      ...(sessionBranches.length > 0 ? { sessionBranches } : {}),
      ...(customHardGates.length > 0 ? { customHardGates } : {}),
    });
    if (!gate.gated) {
      const respondResult = await this.sessions.respond(sessionId, approvalId, {
        kind: "allow",
        scope: "once",
      });
      if (respondResult && respondResult.settled === false) {
        return;
      }
      try {
        await this.recordAwayAutoAllowDecision({
          sessionId,
          approvalId,
          toolName,
        });
      } catch (err) {
        console.error("[unattended] failed to record away auto-allow decision:", err);
      }
      return;
    }

    // The question is what the user sees on the blocker card; name the concrete action, not just the tool.
    const category = gate.category ?? "unknown";
    const topic = `${HARD_GATE_TOPIC_PREFIX}${category}`;
    const targetSessionId = this.resolveTargetMainSessionId(sessionId);
    const hitKey = `${targetSessionId}:${topic}`;
    const nextHit = (this.hardGateHits.get(hitKey) ?? 0) + 1;
    this.hardGateHits.set(hitKey, nextHit);

    const { entry, folded } = await this.upsertBlockerLedgerEntry(
      {
        sessionId,
        kind: "blocker",
        topic,
        point: `硬闸：${toolName}`,
        question: describeHardGateQuestion(toolName, input, gate.reason),
        options: [
          {
            label: HARD_GATE_OPTION_DENY,
            consequence: "保持禁止，通知模型跳过该操作并勿再重试",
          },
          {
            label: HARD_GATE_OPTION_ALLOW_ONCE,
            consequence: "仅对本次操作授予一次性放行并恢复执行",
          },
        ],
        recommend: HARD_GATE_OPTION_DENY,
        scene: JSON.stringify(sanitizeHardGateValue(input)).slice(0, 400),
        inputFingerprint: computeHardGateInputFingerprint(toolName, input),
        toolName,
        ...(gate.reason ? { detail: gate.reason } : {}),
        resume: `重新执行被拦下的「${toolName}」操作`,
        source: "system",
      },
      { foldByTopicOnly: true },
    );

    const occurrences = Math.max(nextHit, entry.occurrences ?? 1);
    this.hardGateHits.set(hitKey, occurrences);
    const label = entry.code ?? entry.id;
    const CIRCUIT_BREAKER_LIMIT = 3;
    let baseReason: string;
    if (occurrences > CIRCUIT_BREAKER_LIMIT) {
      baseReason = `硬闸「${category}」已触发熔断（同类已登记 ${label}，勿换写法重试，累计 ${occurrences} 次）。请立即跳过此步骤继续其余工作。`;
    } else if (folded) {
      baseReason = `同类已登记 ${label}，勿换写法重试（累计 ${occurrences} 次），请跳过该操作继续其余工作。`;
    } else {
      baseReason = `已登记为待决 ${label}，请勿重复尝试该操作，请继续其余工作。`;
    }
    const guidance =
      category === "secret-read" ? ` ${SECRET_READ_CONFIG_GUIDANCE_ZH}` : "";
    await this.sessions.respond(sessionId, approvalId, {
      kind: "deny",
      automatic: true,
      reason: `${baseReason}${guidance}`,
    });
  }

  private applyLedgerFoldOverride(entry: UnattendedLedgerEntry): UnattendedLedgerEntry {
    const override = this.ledgerFoldOverrides.get(entry.id);
    if (!override || override.occurrences < (entry.occurrences ?? 1)) {
      return redactLedgerEntry(entry);
    }
    const patch = override.patch;
    const shouldClearSeen =
      patch?.clearSeenAt === true && override.occurrences > (entry.occurrences ?? 1);
    const base: UnattendedLedgerEntry = shouldClearSeen
      ? (({ seenAt: _cleared, ...rest }) => rest)(entry)
      : entry;
    return redactLedgerEntry({
      ...base,
      occurrences: Math.max(override.occurrences, entry.occurrences ?? 1),
      ...(patch?.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch?.detail !== undefined ? { detail: patch.detail } : {}),
      ...(patch?.point !== undefined ? { point: patch.point } : {}),
      ...(patch?.question !== undefined ? { question: patch.question } : {}),
      ...(patch?.resume !== undefined ? { resume: patch.resume } : {}),
      ...(patch?.scene !== undefined ? { scene: patch.scene } : {}),
      ...(patch?.inputFingerprint !== undefined
        ? { inputFingerprint: patch.inputFingerprint }
        : {}),
      ...(patch?.toolName !== undefined ? { toolName: patch.toolName } : {}),
      ...(patch?.foldedApprovalIds !== undefined
        ? { foldedApprovalIds: patch.foldedApprovalIds }
        : {}),
    });
  }

  private async bumpBlockerOccurrences(
    existing: UnattendedLedgerEntry,
    nextOccurrences: number,
    patch?: UnattendedLedgerFoldPatch,
  ): Promise<UnattendedLedgerEntry> {
    return this.enqueueLogEntry(() =>
      this.bumpBlockerOccurrencesInner(existing, nextOccurrences, patch),
    );
  }

  private async bumpBlockerOccurrencesInner(
    existing: UnattendedLedgerEntry,
    nextOccurrences: number,
    patch?: UnattendedLedgerFoldPatch,
  ): Promise<UnattendedLedgerEntry> {
    const base: UnattendedLedgerEntry = patch?.clearSeenAt
      ? (({ seenAt: _cleared, ...rest }) => rest)(existing)
      : existing;
    const updated: UnattendedLedgerEntry = {
      ...base,
      occurrences: nextOccurrences,
      ...(patch?.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch?.detail !== undefined ? { detail: patch.detail } : {}),
      ...(patch?.point !== undefined ? { point: patch.point } : {}),
      ...(patch?.question !== undefined ? { question: patch.question } : {}),
      ...(patch?.resume !== undefined ? { resume: patch.resume } : {}),
      ...(patch?.scene !== undefined ? { scene: patch.scene } : {}),
      ...(patch?.inputFingerprint !== undefined
        ? { inputFingerprint: patch.inputFingerprint }
        : {}),
      ...(patch?.toolName !== undefined ? { toolName: patch.toolName } : {}),
      ...(patch?.foldedApprovalIds !== undefined
        ? { foldedApprovalIds: patch.foldedApprovalIds }
        : {}),
    };
    const store = this.getStore();
    if (store?.updateLedgerOccurrences) {
      await store.updateLedgerOccurrences(existing.id, nextOccurrences, patch);
      this.ledgerFoldOverrides.set(existing.id, {
        occurrences: nextOccurrences,
        ...(patch ? { patch } : {}),
      });
    } else if (store) {
      try {
        await store.insertLedger(updated);
      } catch {
        // Store rejected duplicate primary key on insertLedger; retain override in memory
      }
      this.ledgerFoldOverrides.set(existing.id, {
        occurrences: nextOccurrences,
        ...(patch ? { patch } : {}),
      });
    } else {
      this.fallbackLedger.set(existing.id, updated);
    }
    this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
      action: "updated",
      entry: updated,
    });
    this.invalidatePage();
    return updated;
  }

  private getSessionCounter(
    sessionId: string,
    activeState: UnattendedStateRecord,
  ): { autoContinueCount: number; noToolTurns: number } {
    let counter = this.sessionCounters.get(sessionId);
    if (!counter) {
      counter =
        activeState.scope === "all"
          ? { autoContinueCount: 0, noToolTurns: 0 }
          : {
              autoContinueCount: activeState.autoContinueCount,
              noToolTurns: activeState.noToolTurns,
            };
      this.sessionCounters.set(sessionId, counter);
    }
    return counter;
  }

  async ensureSessionHasModel(sessionId: string): Promise<void> {
    const current = this.sessions.getSession(sessionId);
    if (!current || current.status === "disposed" || current.model) {
      return;
    }

    if (typeof this.sessions.ensureSessionModel === "function") {
      try {
        await this.sessions.ensureSessionModel(sessionId);
      } catch {
        // Continue to fallback resolution
      }
      if (this.sessions.getSession(sessionId)?.model) {
        return;
      }
    }

    let resolved: ModelRef | undefined;
    const models = this.kernel.services.tryGet<ModelService>("models");
    if (models) {
      try {
        if (typeof models.resolveModelSpec === "function") {
          const specRes = await models.resolveModelSpec("default", current.cwd);
          if (specRes?.model) {
            resolved = {
              id: specRes.model.id,
              ...(specRes.model.provider ? { provider: specRes.model.provider } : {}),
            };
          }
        }
        if (!resolved && typeof models.getTiers === "function") {
          const tiers = await models.getTiers();
          const chosenTier =
            tiers.find((t) => t.tier === "default" && t.available && t.model) ??
            tiers.find((t) => t.tier === "fast" && t.available && t.model) ??
            tiers.find((t) => t.available && t.model);
          if (chosenTier?.model) {
            resolved = {
              id: chosenTier.model.id,
              ...(chosenTier.model.provider
                ? { provider: chosenTier.model.provider }
                : {}),
            };
          }
        }
        if (!resolved && typeof models.listModels === "function") {
          const avail = await models.listModels({ includeUnavailable: false });
          const first = avail.find((m) => m.available !== false);
          if (first) {
            resolved = {
              id: first.id,
              ...(first.provider ? { provider: first.provider } : {}),
            };
          }
        }
      } catch {
        // Fallback to sibling session inheritance
      }
    }

    if (!resolved) {
      const sibling = [...this.sessions.listSessions()]
        .filter((s) => !s.parentSessionId && s.id !== sessionId && s.model)
        .sort(
          (a, b) =>
            (b.lastActiveAt ?? b.createdAt ?? 0) -
            (a.lastActiveAt ?? a.createdAt ?? 0),
        )[0];
      if (sibling?.model) {
        resolved = sibling.model;
      }
    }

    if (resolved && typeof this.sessions.setModel === "function") {
      try {
        await this.sessions.setModel(sessionId, resolved);
      } catch {
        // Best-effort model binding
      }
    }
  }

  getSessionCounters(sessionId: string): {
    readonly autoContinueCount: number;
    readonly noToolTurns: number;
  } {
    const c = this.sessionCounters.get(sessionId);
    if (c) return { ...c };
    const st = this.states.get(sessionId);
    return {
      autoContinueCount: st?.autoContinueCount ?? 0,
      noToolTurns: st?.noToolTurns ?? 0,
    };
  }

  /**
   * On entering unattended mode: unblocks waiting `ask` forms and, when the
   * user is away, settles already-pending tool approvals with the away policy
   * so no session stays parked on a prompt nobody will answer.
   */
  private async unblockPendingInFlightInteractions(scope: string): Promise<number> {
    let unblockedCount = 0;
    const askMgr = this.kernel.services.tryGet<{
      interceptPendingForUnattended?(targetScope: string): number;
    }>("asks");
    if (askMgr?.interceptPendingForUnattended) {
      unblockedCount += askMgr.interceptPendingForUnattended(scope);
    }
    if (scope === "all" && this.isGlobalOn()) {
      for (const item of this.sessions.listPendingApprovals?.() ?? []) {
        try {
          await this.settleAwayApproval(item.sessionId, item.id, item.action, item.detail);
          unblockedCount += 1;
        } catch {
          // Approval already settled elsewhere
        }
      }
    } else if (scope !== "all" && this.isSoloUnattendedOn(scope)) {
      for (const item of this.sessions.listPendingApprovals?.() ?? []) {
        const mainId = this.resolveTargetMainSessionId(item.sessionId);
        if (item.sessionId !== scope && mainId !== scope) continue;
        try {
          await this.settleAwayApproval(item.sessionId, item.id, item.action, item.detail);
          unblockedCount += 1;
        } catch {
          // Approval already settled elsewhere
        }
      }
    }
    return unblockedCount;
  }

  buildRecoveryInstruction(report: UnattendedReport, cwd?: string): string {
    const open = report.unresolvedBlockers;
    const t = createCoreTranslator(this.resolveLang());
    if (open.length === 0) {
      const clearedSuffix = report.clearedLedger
        ? t("unattended.ledgerClearedSuffix")
        : "";
      return this.renderPrompt(
        "unattended.recovery.clean",
        { clearedSuffix, report: report.markdown },
        cwd,
      );
    }
    return this.renderPrompt(
      "unattended.recovery.blockers",
      { count: open.length, blockers: formatBlockerRecoveryLines(open) },
      cwd,
    );
  }

  async set(input: UnattendedSetInput): Promise<UnattendedSetResult> {
    const scope = input.scope?.trim() || "all";
    // Global unattended is the manual presence source: one state, two entry points.
    if (scope === "all" && !this.applyingPresence) {
      const presence = this.getPresence();
      if (presence) {
        this.applyingPresence = true;
        try {
          presence.set(input.on ? "away" : "present");
        } finally {
          this.applyingPresence = false;
        }
      }
    }
    const now = this.now();
    const session = scope !== "all" ? this.sessions.getSession(scope) : undefined;
    if (scope !== "all" && !session) {
      throw new AppError(
        "SESSION_NOT_FOUND",
        -32004,
        `Session "${scope}" not found`,
        { sessionId: scope },
      );
    }

    const effectiveCwd = input.cwd ?? session?.cwd;
    const repoRoot = effectiveCwd ? resolveMainRepoRoot(effectiveCwd) : undefined;
    const prev = this.states.get(scope);

    if (input.on) {
      const batchId =
        prev?.on && prev.batchId
          ? prev.batchId
          : `batch_${now}_${crypto.randomUUID().slice(0, 6)}`;
      if (!prev?.on) {
        if (scope === "all") {
          this.sessionCounters.clear();
          this.stalledSessions.clear();
          this.awaitingModelReply.clear();
        } else {
          this.sessionCounters.delete(scope);
          this.stalledSessions.delete(scope);
          this.awaitingModelReply.delete(scope);
        }
      }
      if (scope !== "all") {
        await this.ensureSessionHasModel(scope);
      }

      const next: UnattendedStateRecord = {
        scope,
        batchId,
        ...(repoRoot ? { repoRoot } : {}),
        on: true,
        ...(input.note?.trim()
          ? { note: input.note.trim() }
          : prev?.on && prev.note
            ? { note: prev.note }
            : {}),
        startedAt: prev?.on && prev.startedAt ? prev.startedAt : now,
        autoContinueCount: prev?.on ? prev.autoContinueCount : 0,
        noToolTurns: 0,
        updatedAt: now,
      };
      await this.saveState(next);

      // Unblock in-flight ask forms / pending approvals WITHOUT waking idle historical sessions
      const unblockedCount = await this.unblockPendingInFlightInteractions(scope);

      const status = await this.status(scope !== "all" ? scope : undefined);
      this.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
        scope,
        on: true,
        state: next,
        status,
      });
      this.invalidatePage();
      return { state: next, status, unblockedCount };
    }

    // Turning OFF
    if (scope === "all") {
      this.sessionCounters.clear();
      this.stalledSessions.clear();
      this.awaitingModelReply.clear();
      // Also turn off any lingering solo scopes when turning off global unattended mode
      for (const [key, rec] of this.states) {
        if (key !== "all" && rec.on) {
          await this.saveState({
            ...rec,
            on: false,
            alert: undefined,
            noToolTurns: 0,
            updatedAt: now,
          });
        }
      }
    } else {
      this.sessionCounters.delete(scope);
      this.stalledSessions.delete(scope);
      this.awaitingModelReply.delete(scope);
    }

    const closingBatchId = prev?.batchId;
    if (closingBatchId) {
      this.lastClosedBatchId = closingBatchId;
    }

    const next: UnattendedStateRecord = {
      scope,
      ...(closingBatchId ? { batchId: closingBatchId } : {}),
      ...(repoRoot ?? prev?.repoRoot ? { repoRoot: repoRoot ?? prev?.repoRoot } : {}),
      on: false,
      ...(input.note?.trim()
        ? { note: input.note.trim() }
        : prev?.note
          ? { note: prev.note }
          : {}),
      ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
      autoContinueCount: prev?.autoContinueCount ?? 0,
      noToolTurns: 0,
      updatedAt: now,
    };
    await this.saveState(next);

    // Morning briefing snapshot before the report settles (and may clear) the ledger.
    const briefing = scope === "all" ? await this.buildBriefing() : undefined;
    const report = await this.generateReport({
      scope,
      sessionId: scope !== "all" ? scope : undefined,
      repoRoot: next.repoRoot,
      batchId: closingBatchId,
      clearIfNoBlockers: true,
    });
    const recoveryInstruction = this.buildRecoveryInstruction(report);
    this.kernel.events.emit(UNATTENDED_REPORT_TOPIC, report);

    const status = await this.status(scope !== "all" ? scope : undefined);
    this.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
      scope,
      on: false,
      state: next,
      status,
      report,
      recoveryInstruction,
    });
    if (briefing) {
      this.lastBriefing = briefing;
      this.kernel.events.emit(BRIEFING_READY_TOPIC, briefing);
    }
    this.invalidatePage();
    return {
      state: next,
      status,
      unblockedCount: 0,
      report,
      recoveryInstruction,
    };
  }

  /** Applies a presence transition to the mirrored "all" record without re-driving presence. */
  private async syncFromPresence(away: boolean): Promise<void> {
    if (Boolean(this.states.get("all")?.on) === away) return;
    // `set` reads the flag synchronously before its first await; keep the window that small
    // so presence events arriving mid-transition are still mirrored.
    this.applyingPresence = true;
    const pending = this.set({ scope: "all", on: away });
    this.applyingPresence = false;
    await pending;
  }

  private async buildBriefing(): Promise<Briefing> {
    const now = this.now();
    const since = this.lastAwaySince ?? now - BRIEFING_DEFAULT_WINDOW_MS;
    const completed: BriefingSessionItem[] = [];
    const merged: BriefingSessionItem[] = [];
    const prOpen: BriefingSessionItem[] = [];
    for (const s of this.sessions.listSessions()) {
      if (s.parentSessionId || (s.lastActiveAt ?? s.createdAt ?? 0) < since) continue;
      const pr = s.delivery?.pr;
      const item: BriefingSessionItem = {
        sessionId: s.id,
        cwd: s.cwd,
        ...(s.title ? { title: s.title } : {}),
        ...(s.outcome?.summary ? { summary: s.outcome.summary } : {}),
        ...(pr ? { prNumber: pr.number, ...(pr.url ? { prUrl: pr.url } : {}) } : {}),
      };
      if (pr?.state === "merged") merged.push(item);
      else if (pr?.state === "open") prOpen.push(item);
      else if (s.outcome?.state === "done" || s.outcome?.state === "can_close") completed.push(item);
    }
    const ledger = await this.listLedger({ includeResolved: true });
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const reminders =
      this.getReminders()?.listDueReminders?.({
        from: dayStart.getTime(),
        to: dayStart.getTime() + 24 * 60 * 60_000,
      }) ?? [];
    return {
      generatedAt: now,
      since,
      completed,
      merged,
      prOpen,
      pending: ledger.filter((e) => e.kind === "blocker" && !e.resolved),
      decisions: ledger.filter((e) => e.kind === "decision" && e.createdAt >= since),
      incidents: ledger.filter((e) => e.kind === "incident" && e.createdAt >= since),
      reminders,
    };
  }

  /**
   * Latest morning briefing. Pending items are always live;
   * the rest is the snapshot taken when the user came back (or a fresh one).
   */
  async getBriefing(): Promise<Briefing> {
    if (!this.lastBriefing) {
      return this.buildBriefing();
    }
    const pending = await this.listBlockers({ includeResolved: false });
    return { ...this.lastBriefing, pending };
  }

  /**
   * Decides one briefing item: resolves the blocker, sends the decision back to
   * its session and learns the choice as a habit unless the
   * item came from a hard gate.
   */
  async resolveBriefing(input: BriefingResolveInput): Promise<BriefingResolveResult> {
    const res = await this.resolveBlocker(input.id, {
      choice: input.choice,
      ...(input.note ? { note: input.note } : {}),
      ...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
      resumeSession: true,
    });
    if (!res.resolved || !res.entry) {
      return { resolved: false, habitRecorded: false, ...(res.entry ? { entry: res.entry } : {}) };
    }
    const entry = res.entry;
    let habitRecorded = false;
    const habits = this.kernel.services.tryGet<HabitService>(HABIT_SERVICE_NAME);
    if (habits && !entry.topic?.startsWith(HARD_GATE_TOPIC_PREFIX)) {
      await habits.record({
        category: entry.topic ?? "blocker",
        key: entry.point ?? entry.question ?? entry.summary,
        choice: input.choice,
        cwd: entry.repoRoot,
        source: "owner",
      });
      habitRecorded = true;
    }
    return {
      resolved: true,
      habitRecorded,
      entry,
      ...(res.resumedSessionId ? { resumedSessionId: res.resumedSessionId } : {}),
    };
  }

  /**
   * Sends the structured recovery prompt into a target main session so the agent
   * asks all unresolved blockers in one consolidated `ask` form and resumes execution.
   */
  private async loadResumeContext(input?: {
    readonly sessionId?: string;
    readonly repoRoot?: string;
    readonly batchId?: string;
  }): Promise<{
    readonly repoRoot?: string;
    readonly blockers: readonly UnattendedLedgerEntry[];
    readonly targetSessionId?: string;
  }> {
    const repoRoot = input?.repoRoot ? resolveMainRepoRoot(input.repoRoot) : undefined;
    const batchId = input?.batchId ?? this.lastClosedBatchId;
    let blockers = await this.listBlockers({
      repoRoot,
      sessionId: input?.sessionId,
      batchId,
      includeResolved: false,
    });
    if (blockers.length === 0 && batchId) {
      blockers = await this.listBlockers({
        repoRoot,
        sessionId: input?.sessionId,
        includeResolved: false,
      });
    }
    const targetSessionId =
      input?.sessionId?.trim() ||
      blockers.find((b) => {
        const s = this.sessions.getSession(b.sessionId);
        return Boolean(s && !s.parentSessionId && s.status !== "disposed");
      })?.sessionId;
    return { repoRoot, blockers, targetSessionId };
  }

  /** Read-only lookup of the session ID that `resumeWithBlockers` would prompt. */
  async previewResumeTargetSessionId(input?: {
    readonly sessionId?: string;
    readonly repoRoot?: string;
    readonly batchId?: string;
  }): Promise<string | undefined> {
    const { targetSessionId } = await this.loadResumeContext(input);
    return targetSessionId;
  }

  async resumeWithBlockers(input?: {
    readonly sessionId?: string;
    readonly repoRoot?: string;
    readonly batchId?: string;
  }): Promise<{
    readonly started: boolean;
    readonly sessionId?: string;
    readonly blockerCount: number;
    readonly instruction: string;
  }> {
    const { repoRoot, blockers, targetSessionId } = await this.loadResumeContext(input);

    const report = await this.generateReport({
      sessionId: targetSessionId,
      repoRoot: repoRoot ?? blockers[0]?.repoRoot,
      batchId: blockers[0]?.batchId,
      clearIfNoBlockers: false,
    });
    const instruction = this.buildRecoveryInstruction(report);

    if (!targetSessionId || blockers.length === 0) {
      return {
        started: false,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        blockerCount: blockers.length,
        instruction,
      };
    }

    const targetSession = this.sessions.getSession(targetSessionId);
    if (!targetSession || targetSession.status !== "idle") {
      return {
        started: false,
        sessionId: targetSessionId,
        blockerCount: blockers.length,
        instruction,
      };
    }

    if (targetSession.archived && typeof this.sessions.unarchiveSession === "function") {
      try {
        this.sessions.unarchiveSession(targetSessionId);
      } catch {
        // Best-effort unarchive before resuming
      }
    }

    await this.ensureSessionHasModel(targetSessionId);
    const turn = this.sessions.beginPrompt(targetSessionId, { text: instruction });
    void turn.catch(() => {
      // Turn error is persisted and emitted by SessionService
    });
    return {
      started: true,
      sessionId: targetSessionId,
      blockerCount: blockers.length,
      instruction,
    };
  }

  private getAutopilotDriverForSession(
    sessionId: string,
  ): SessionAutopilotDriverInfo | undefined {
    const autopilot = this.kernel.services.tryGet<{
      getSessionDriverContext?(sid: string): SessionAutopilotDriverInfo | undefined;
    }>("autopilot");
    return autopilot?.getSessionDriverContext?.(sessionId);
  }

  private resolveDecisionReversibility(
    baseReversible: boolean,
    requestedReversible: boolean | undefined,
    baseReason: string | undefined,
    requestedReason: string | undefined,
  ): { readonly reversible: boolean; readonly irreversibleReason?: string } {
    // Drivers may tighten to irreversible, never loosen false -> true.
    if (!baseReversible || requestedReversible === false) {
      const reason =
        (!baseReversible ? baseReason?.trim() : undefined) ||
        requestedReason?.trim() ||
        baseReason?.trim() ||
        "该决策不可撤回";
      return { reversible: false, irreversibleReason: reason };
    }
    return { reversible: true };
  }

  private async persistDecisionByEventKey(
    entry: UnattendedLedgerEntry,
  ): Promise<{ readonly entry: UnattendedLedgerEntry; readonly inserted: boolean }> {
    const clean = redactLedgerEntry(entry);
    const store = this.getStore();
    let result: { readonly entry: UnattendedLedgerEntry; readonly inserted: boolean };
    if (store?.insertLedgerIfAbsentByEventKey && clean.eventKey) {
      result = await store.insertLedgerIfAbsentByEventKey(clean);
    } else if (store) {
      if (clean.eventKey && store.getLedgerByEventKey) {
        const existing = await store.getLedgerByEventKey(clean.eventKey);
        if (existing) {
          return { entry: this.applyLedgerFoldOverride(existing), inserted: false };
        }
      }
      await store.insertLedger(clean);
      result = { entry: clean, inserted: true };
    } else {
      if (clean.eventKey) {
        for (const existing of this.fallbackLedger.values()) {
          if (existing.eventKey === clean.eventKey) {
            return { entry: redactLedgerEntry(existing), inserted: false };
          }
        }
      }
      this.fallbackLedger.set(clean.id, clean);
      result = { entry: clean, inserted: true };
    }
    if (result.inserted) {
      const emitted = redactLedgerEntry(result.entry);
      this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
        action: "added",
        entry: emitted,
      });
      this.invalidatePage();
      return { entry: emitted, inserted: true };
    }
    return { entry: this.applyLedgerFoldOverride(result.entry), inserted: false };
  }

  private async enrichExistingDecisionByEventKey(
    eventKey: string,
    patch: {
      readonly basis?: string;
      readonly detail?: string;
      readonly reversible?: boolean;
      readonly irreversibleReason?: string;
    },
  ): Promise<UnattendedLedgerEntry | undefined> {
    const safeBasis = patch.basis?.trim()
      ? redactHardGateText(patch.basis.trim())
      : undefined;
    const safeDetail = patch.detail?.trim()
      ? redactHardGateText(patch.detail.trim())
      : safeBasis
        ? `依据：${safeBasis}`
        : undefined;
    const store = this.getStore();
    if (store?.enrichDecisionByEventKey) {
      const updated = await store.enrichDecisionByEventKey(eventKey, {
        ...(safeBasis !== undefined ? { basis: safeBasis } : {}),
        ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
        ...(patch.reversible === false ? { reversible: false } : {}),
        ...(patch.irreversibleReason?.trim()
          ? { irreversibleReason: redactHardGateText(patch.irreversibleReason.trim()) }
          : {}),
      });
      if (updated) {
        const emitted = this.applyLedgerFoldOverride(updated);
        this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
          action: "updated",
          entry: emitted,
        });
        this.invalidatePage();
        return emitted;
      }
      return undefined;
    }
    for (const [id, existing] of this.fallbackLedger) {
      if (existing.eventKey !== eventKey || existing.kind !== "decision") continue;
      const rev = this.resolveDecisionReversibility(
        existing.reversible !== false,
        patch.reversible,
        existing.irreversibleReason,
        patch.irreversibleReason,
      );
      const updated: UnattendedLedgerEntry = redactLedgerEntry({
        ...existing,
        ...(safeBasis !== undefined ? { basis: safeBasis } : {}),
        ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
        ...(existing.reversible === false || patch.reversible === false
          ? {
              reversible: false,
              ...(rev.irreversibleReason
                ? { irreversibleReason: rev.irreversibleReason }
                : {}),
            }
          : {}),
      });
      this.fallbackLedger.set(id, updated);
      this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
        action: "updated",
        entry: updated,
      });
      this.invalidatePage();
      return updated;
    }
    return undefined;
  }

  /**
   * Automatically records a delegated decision after an ask is answered (or
   * timed out into `timeoutAnswers`). Never throws; failures are logged so the
   * answer itself is never broken or repeated.
   */
  async recordAskDecision(
    input: RecordAskDecisionInput,
  ): Promise<UnattendedLedgerEntry | undefined> {
    if (input.cancelled) {
      return undefined;
    }
    const targetSessionId = input.ask.sessionId;
    const attribution = attributeDecision({
      targetSessionId,
      caller: input.caller,
      invokerSessionId: input.invokerSessionId,
      driverEpoch: input.driverEpoch,
      cliInteractive: input.cliInteractive,
      inProcessActor: input.inProcessActor,
      getSession: (id) => this.sessions.getSession(id),
      getRootSessionId: (id) => this.resolveTargetMainSessionId(id),
      getAutopilotDriverForSession: (sid) => this.getAutopilotDriverForSession(sid),
    });
    if (!attribution.record) {
      return undefined;
    }

    const mainSessionId = this.resolveTargetMainSessionId(targetSessionId);
    const sess =
      this.sessions.getSession(mainSessionId) ??
      this.sessions.getSession(targetSessionId);
    const apCtx = this.getAutopilotDriverForSession(mainSessionId);
    const repoRoot = sess?.cwd
      ? resolveMainRepoRoot(sess.cwd)
      : apCtx?.cwd
        ? resolveMainRepoRoot(apCtx.cwd)
        : process.cwd();
    const activeState =
      this.getActiveScopeForSession(mainSessionId) ?? this.states.get("all");
    const batchId = activeState?.batchId;
    const formatted = formatAskDecisionContent(
      input.ask,
      input.answers,
      input.basis,
    );
    const rev = this.resolveDecisionReversibility(
      true,
      input.reversible,
      undefined,
      input.irreversibleReason,
    );
    const eventKey = `ask:${input.ask.askId}`;
    const entry: UnattendedLedgerEntry = {
      id: `ul_${crypto.randomUUID().slice(0, 8)}`,
      ...(batchId ? { batchId } : {}),
      repoRoot,
      sessionId: mainSessionId,
      kind: "decision",
      summary: formatted.summary,
      ...(formatted.detail ? { detail: formatted.detail } : {}),
      topic: formatted.topic,
      choice: formatted.choice,
      ...(formatted.basis ? { basis: formatted.basis } : {}),
      decider: attribution.decider,
      eventKey,
      reversible: rev.reversible,
      ...(rev.irreversibleReason
        ? { irreversibleReason: rev.irreversibleReason }
        : {}),
      status: "active",
      ...(apCtx?.issueId ? { issue: apCtx.issueId } : {}),
      source: "ask",
      resolved: true,
      createdAt: this.now(),
    };
    const { entry: stored } = await this.persistDecisionByEventKey(entry);
    return stored;
  }

  /**
   * Automatically records a delegated decision after an approval is responded to.
   * Allowed approvals are always irreversible (already executed); denied approvals
   * are reversible unless tightened.
   */
  async recordApprovalDecision(
    input: RecordApprovalDecisionInput,
  ): Promise<UnattendedLedgerEntry | undefined> {
    const targetSessionId = input.pending?.sessionId ?? input.sessionId;
    const attribution = attributeDecision({
      targetSessionId,
      caller: input.caller,
      invokerSessionId: input.invokerSessionId,
      driverEpoch: input.driverEpoch,
      cliInteractive: input.cliInteractive,
      inProcessActor: input.inProcessActor,
      getSession: (id) => this.sessions.getSession(id),
      getRootSessionId: (id) => this.resolveTargetMainSessionId(id),
      getAutopilotDriverForSession: (sid) => this.getAutopilotDriverForSession(sid),
    });
    if (!attribution.record) {
      return undefined;
    }

    const mainSessionId = this.resolveTargetMainSessionId(targetSessionId);
    const sess =
      this.sessions.getSession(mainSessionId) ??
      this.sessions.getSession(targetSessionId);
    const apCtx = this.getAutopilotDriverForSession(mainSessionId);
    const repoRoot = sess?.cwd
      ? resolveMainRepoRoot(sess.cwd)
      : apCtx?.cwd
        ? resolveMainRepoRoot(apCtx.cwd)
        : process.cwd();
    const activeState =
      this.getActiveScopeForSession(mainSessionId) ?? this.states.get("all");
    const batchId = activeState?.batchId;
    const formatted = formatApprovalDecisionContent(
      input.pending,
      input.decision,
      input.basis,
    );
    const isAllow = input.decision.kind === "allow";
    const rev = this.resolveDecisionReversibility(
      !isAllow,
      input.reversible,
      isAllow ? "该审批已放行并执行，无法直接改判撤回" : undefined,
      input.irreversibleReason,
    );
    const eventKey = `approval:${input.requestId}`;
    const entry: UnattendedLedgerEntry = {
      id: `ul_${crypto.randomUUID().slice(0, 8)}`,
      ...(batchId ? { batchId } : {}),
      repoRoot,
      sessionId: mainSessionId,
      kind: "decision",
      summary: formatted.summary,
      ...(formatted.detail ? { detail: formatted.detail } : {}),
      topic: formatted.topic,
      choice: formatted.choice,
      ...(formatted.basis ? { basis: formatted.basis } : {}),
      decider: attribution.decider,
      eventKey,
      reversible: rev.reversible,
      ...(rev.irreversibleReason
        ? { irreversibleReason: rev.irreversibleReason }
        : {}),
      status: "active",
      ...(apCtx?.issueId ? { issue: apCtx.issueId } : {}),
      source: "system",
      resolved: true,
      createdAt: this.now(),
    };
    const { entry: stored } = await this.persistDecisionByEventKey(entry);
    return stored;
  }

  /**
   * Trusted in-process seam for Core drivers (e.g. Secretary) and plugins
   * to respond to a pending approval with automatic Core ledger attribution.
   */
  async respondApprovalAsActor(
    sessionId: string,
    requestId: string,
    decision: Decision,
    actor: DecisionActorHint,
    meta?: {
      readonly basis?: string;
      readonly reversible?: boolean;
      readonly irreversibleReason?: string;
    },
  ): Promise<UnattendedLedgerEntry | undefined> {
    const pending = this.sessions
      .listPendingApprovals?.()
      .find((rec) => rec.id === requestId);
    const respondResult = await this.sessions.respond(
      sessionId,
      requestId as never,
      decision,
    );
    if (respondResult?.settled !== true) {
      return undefined;
    }
    try {
      return await this.recordApprovalDecision({
        sessionId,
        requestId,
        pending,
        decision,
        inProcessActor: actor,
        ...(meta?.basis !== undefined ? { basis: meta.basis } : {}),
        ...(meta?.reversible !== undefined ? { reversible: meta.reversible } : {}),
        ...(meta?.irreversibleReason !== undefined
          ? { irreversibleReason: meta.irreversibleReason }
          : {}),
      });
    } catch (err) {
      console.error("[unattended] failed to record actor approval decision:", err);
      return undefined;
    }
  }

  /**
   * Records or folds an away auto-allow decision per `(session, tool, batch)`
   * using `occurrences`, ensuring duplicate replays of the same `approvalId`
   * never inflate the count.
   */
  async recordAwayAutoAllowDecision(input: {
    readonly sessionId: string;
    readonly approvalId: string;
    readonly toolName: string;
  }): Promise<UnattendedLedgerEntry | undefined> {
    if (this.foldedAutoAllowApprovalIds.has(input.approvalId)) {
      return undefined;
    }
    return this.enqueueLogEntry(async () => {
      if (this.foldedAutoAllowApprovalIds.has(input.approvalId)) {
        return undefined;
      }
      const mainSessionId = this.resolveTargetMainSessionId(input.sessionId);
      const sess =
        this.sessions.getSession(mainSessionId) ??
        this.sessions.getSession(input.sessionId);
      const repoRoot = sess?.cwd ? resolveMainRepoRoot(sess.cwd) : process.cwd();
      const activeState =
        this.getActiveScopeForSession(mainSessionId) ?? this.states.get("all");
      const batchId = activeState?.batchId;
      const toolName = input.toolName.trim() || "tool";
      const foldKey = `auto-allow:${mainSessionId}:${toolName}:${batchId ?? "default"}`;

      const store = this.getStore();
      let existing: UnattendedLedgerEntry | undefined;
      if (store?.getLedgerByEventKey) {
        existing = await store.getLedgerByEventKey(foldKey);
      } else if (!store) {
        for (const item of this.fallbackLedger.values()) {
          if (item.eventKey === foldKey) {
            existing = item;
            break;
          }
        }
      }

      this.foldedAutoAllowApprovalIds.add(input.approvalId);
      if (this.foldedAutoAllowApprovalIds.size > 4000) {
        const oldest = this.foldedAutoAllowApprovalIds.values().next().value;
        if (oldest) this.foldedAutoAllowApprovalIds.delete(oldest);
      }

      if (existing) {
        const priorIds = existing.foldedApprovalIds ?? [];
        if (priorIds.includes(input.approvalId)) {
          return this.applyLedgerFoldOverride(existing);
        }
        const nextOccurrences = (existing.occurrences ?? 1) + 1;
        const nextIds = [...priorIds.slice(-199), input.approvalId];
        return this.bumpBlockerOccurrencesInner(existing, nextOccurrences, {
          summary: `自动放行「${toolName}」（×${nextOccurrences}）`,
          toolName,
          foldedApprovalIds: nextIds,
          clearSeenAt: true,
        });
      }

      const apCtx = this.getAutopilotDriverForSession(mainSessionId);
      const entry: UnattendedLedgerEntry = {
        id: `ul_${crypto.randomUUID().slice(0, 8)}`,
        ...(batchId ? { batchId } : {}),
        repoRoot,
        sessionId: mainSessionId,
        kind: "decision",
        summary: `自动放行「${toolName}」`,
        topic: `自动放行：${toolName}`,
        choice: "允许（本次）",
        basis: "离席期间非硬闸操作自动放行",
        detail: "依据：离席期间非硬闸操作自动放行",
        decider: {
          kind: "session",
          id: mainSessionId,
          label: "无人值守自动放行",
        },
        eventKey: foldKey,
        reversible: false,
        irreversibleReason: "该工具操作已自动放行并执行，无法直接改判撤回",
        status: "active",
        occurrences: 1,
        toolName,
        foldedApprovalIds: [input.approvalId],
        ...(apCtx?.issueId ? { issue: apCtx.issueId } : {}),
        source: "system",
        resolved: true,
        createdAt: this.now(),
      };
      const { entry: stored } = await this.persistDecisionByEventKey(entry);
      return stored;
    });
  }

  async logEntry(input: UnattendedLogInput): Promise<UnattendedLedgerEntry> {
    const eventKey = input.eventKey?.trim() || undefined;
    if (eventKey) {
      if (
        input.kind !== "decision" ||
        !/^(?:ask|approval|auto-allow):\S[\s\S]*$/.test(eventKey)
      ) {
        throw new AppError(
          "INVALID_PARAMS",
          -32602,
          `无效的 eventKey「${eventKey}」：仅支持对已存在的 ask:<id>、approval:<id> 或 auto-allow:<key> 决策记录补充依据。`,
          { eventKey },
        );
      }
      const enriched = await this.enrichExistingDecisionByEventKey(eventKey, {
        basis: input.basis,
        detail: input.detail,
        reversible: input.reversible,
        irreversibleReason: input.irreversibleReason,
      });
      if (!enriched) {
        throw new AppError(
          "LEDGER_ENTRY_NOT_FOUND",
          -32004,
          `未找到事件键「${eventKey}」对应的已记录决策；请先完成回答或审批（可直接随 session.answer / session.respond 传入 basis），再按需补充依据。`,
          { eventKey },
        );
      }
      return enriched;
    }

    if (input.kind === "blocker") {
      const { entry } = await this.upsertBlockerLedgerEntry(input, {
        foldByTopicOnly: false,
      });
      return entry;
    }

    const mainSessionId = this.resolveTargetMainSessionId(input.sessionId);
    const sess =
      this.sessions.getSession(mainSessionId) ??
      this.sessions.getSession(input.sessionId);
    const apCtx = this.getAutopilotDriverForSession(mainSessionId);
    const repoRoot = input.repoRoot
      ? resolveMainRepoRoot(input.repoRoot)
      : sess?.cwd
        ? resolveMainRepoRoot(sess.cwd)
        : process.cwd();

    const activeState =
      this.getActiveScopeForSession(mainSessionId) ?? this.states.get("all");
    const batchId = input.batchId ?? activeState?.batchId;

    const topic = input.topic?.trim() || undefined;
    const choice = input.choice?.trim() || undefined;
    const basis = input.basis?.trim() || undefined;
    const point = input.point?.trim() || undefined;
    const question = input.question?.trim() || undefined;
    const recommend = input.recommend?.trim() || undefined;
    const resume = input.resume?.trim() || undefined;
    const scene = input.scene?.trim() || undefined;
    const issue = input.issue?.trim() || apCtx?.issueId || undefined;
    const options =
      input.options && input.options.length > 0
        ? input.options
            .map((o) => ({
              label: o.label.trim(),
              ...(o.consequence?.trim() ? { consequence: o.consequence.trim() } : {}),
            }))
            .filter((o) => o.label.length > 0)
        : undefined;

    let summary = input.summary?.trim() ?? "";
    let detail = input.detail?.trim() || undefined;

    if (input.kind === "decision") {
      if (!summary && topic && choice) {
        summary = `${topic} → ${choice}`;
      } else if (!summary && choice) {
        summary = choice;
      }
      if (!detail && basis) {
        detail = `依据：${basis}`;
      }
    } else {
      if (!summary) {
        if (point && question) {
          summary = `${point}：${question}`;
        } else if (question) {
          summary = question;
        } else if (point) {
          summary = point;
        }
      }
      if (!detail) {
        detail = formatBlockerDetail({
          point,
          options,
          recommend,
          resume,
          scene,
          issue,
        });
      }
    }

    if (!summary) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        'Parameter "summary" (or structured topic/choice or point/question) must be non-empty',
      );
    }

    let decider: UnattendedDecider | undefined = input.decider;
    if (input.kind === "decision" && !decider) {
      if (input.caller || input.invokerSessionId || input.inProcessActor) {
        const attr = attributeDecision({
          targetSessionId: mainSessionId,
          caller: input.caller,
          invokerSessionId: input.invokerSessionId,
          cliInteractive: input.cliInteractive,
          inProcessActor: input.inProcessActor,
          getSession: (id) => this.sessions.getSession(id),
          getRootSessionId: (id) => this.resolveTargetMainSessionId(id),
          getAutopilotDriverForSession: (sid) =>
            this.getAutopilotDriverForSession(sid),
        });
        decider = attr.record
          ? attr.decider
          : { kind: "user", label: "用户" };
      } else {
        decider = {
          kind: "session",
          ...(mainSessionId && mainSessionId !== "cli" ? { id: mainSessionId } : {}),
          label: sess?.title?.trim() || "会话自身",
        };
      }
    }

    const rev =
      input.kind === "decision"
        ? this.resolveDecisionReversibility(
            true,
            input.reversible,
            undefined,
            input.irreversibleReason,
          )
        : undefined;

    const entry: UnattendedLedgerEntry = redactLedgerEntry({
      id: `ul_${crypto.randomUUID().slice(0, 8)}`,
      ...(batchId ? { batchId } : {}),
      repoRoot,
      sessionId: mainSessionId,
      kind: input.kind,
      summary,
      ...(detail ? { detail } : {}),
      ...(topic ? { topic } : {}),
      ...(choice ? { choice } : {}),
      ...(basis ? { basis } : {}),
      ...(decider ? { decider } : {}),
      ...(rev
        ? {
            reversible: rev.reversible,
            ...(rev.irreversibleReason
              ? { irreversibleReason: rev.irreversibleReason }
              : {}),
            status: "active" as const,
          }
        : {}),
      ...(point ? { point } : {}),
      ...(question ? { question } : {}),
      ...(options ? { options } : {}),
      ...(recommend ? { recommend } : {}),
      ...(resume ? { resume } : {}),
      ...(scene ? { scene } : {}),
      ...(issue ? { issue } : {}),
      ...(input.inputFingerprint ? { inputFingerprint: input.inputFingerprint } : {}),
      source: input.source ?? "lead",
      resolved: true,
      createdAt: this.now(),
    });

    return this.persistLedgerEntry(entry);
  }

  private async upsertBlockerLedgerEntry(
    input: UnattendedLogInput,
    opts?: { readonly foldByTopicOnly?: boolean },
  ): Promise<{ readonly entry: UnattendedLedgerEntry; readonly folded: boolean }> {
    const mainSessionId = this.resolveTargetMainSessionId(input.sessionId);
    const sess =
      this.sessions.getSession(mainSessionId) ??
      this.sessions.getSession(input.sessionId);
    const repoRoot = input.repoRoot
      ? resolveMainRepoRoot(input.repoRoot)
      : sess?.cwd
        ? resolveMainRepoRoot(sess.cwd)
        : process.cwd();

    const activeState =
      this.getActiveScopeForSession(mainSessionId) ?? this.states.get("all");
    const batchId = input.batchId ?? activeState?.batchId;

    const topic = input.topic?.trim() || undefined;
    const choice = input.choice?.trim() || undefined;
    const basis = input.basis?.trim() || undefined;
    const point = input.point?.trim() || undefined;
    const question = input.question?.trim() || undefined;
    const recommend = input.recommend?.trim() || undefined;
    const resume = input.resume?.trim() || undefined;
    const scene = input.scene?.trim() || undefined;
    const issue = input.issue?.trim() || undefined;
    const options =
      input.options && input.options.length > 0
        ? input.options
            .map((o) => ({
              label: o.label.trim(),
              ...(o.consequence?.trim() ? { consequence: o.consequence.trim() } : {}),
            }))
            .filter((o) => o.label.length > 0)
        : undefined;

    let summary = input.summary?.trim() ?? "";
    let detail = input.detail?.trim() || undefined;
    if (!summary) {
      if (point && question) {
        summary = `${point}：${question}`;
      } else if (question) {
        summary = question;
      } else if (point) {
        summary = point;
      }
    }
    if (!detail) {
      detail = formatBlockerDetail({
        point,
        options,
        recommend,
        resume,
        scene,
        issue,
      });
    }
    if (!summary) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        'Parameter "summary" (or structured topic/choice or point/question) must be non-empty',
      );
    }

    // Serialize blocker deduplication + atomic B<n> code assignment so concurrent
    // callers never collide on code numbers or insert duplicate rows.
    return this.enqueueLogEntry(async () => {
      const existingRepoBlockers = await this.listLedger({
        repoRoot,
        ...(batchId ? { batchId } : {}),
        kind: "blocker",
        includeResolved: true,
      });

      let duplicate = existingRepoBlockers.find((e) => {
        if (e.resolved || e.sessionId !== mainSessionId) return false;
        if (opts?.foldByTopicOnly && topic) {
          return e.topic === topic;
        }
        if (topic && scene) {
          return e.topic === topic && e.scene === scene;
        }
        if (topic && !scene) {
          return e.topic === topic && !e.scene && e.summary === summary;
        }
        return false;
      });
      if (!duplicate && opts?.foldByTopicOnly && topic && batchId) {
        const openSessionBlockers = await this.listBlockers({
          sessionId: mainSessionId,
          includeResolved: false,
        });
        duplicate = openSessionBlockers.find(
          (e) => !e.resolved && e.topic === topic,
        );
      }
      const toolName = input.toolName?.trim() || undefined;
      if (duplicate) {
        const foldPatch: UnattendedLedgerFoldPatch = {
          ...(summary ? { summary } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(point !== undefined ? { point } : {}),
          ...(question !== undefined ? { question } : {}),
          ...(resume !== undefined ? { resume } : {}),
          ...(scene !== undefined ? { scene } : {}),
          ...(input.inputFingerprint !== undefined
            ? { inputFingerprint: input.inputFingerprint }
            : {}),
          ...(toolName !== undefined ? { toolName } : {}),
        };
        const bumped = await this.bumpBlockerOccurrencesInner(
          duplicate,
          (duplicate.occurrences ?? 1) + 1,
          foldPatch,
        );
        return { entry: bumped, folded: true };
      }

      let maxCodeNum = 0;
      for (const b of existingRepoBlockers) {
        const m = /^B(\d+)$/i.exec(b.code ?? "");
        if (m) {
          const n = Number.parseInt(m[1]!, 10);
          if (n > maxCodeNum) maxCodeNum = n;
        }
      }
      const code = `B${Math.max(maxCodeNum, existingRepoBlockers.length) + 1}`;
      const created = await this.persistLedgerEntry({
        id: `ul_${crypto.randomUUID().slice(0, 8)}`,
        code,
        ...(batchId ? { batchId } : {}),
        repoRoot,
        sessionId: mainSessionId,
        kind: "blocker",
        summary,
        ...(detail ? { detail } : {}),
        ...(topic ? { topic } : {}),
        ...(choice ? { choice } : {}),
        ...(basis ? { basis } : {}),
        ...(point ? { point } : {}),
        ...(question ? { question } : {}),
        ...(options ? { options } : {}),
        ...(recommend ? { recommend } : {}),
        ...(resume ? { resume } : {}),
        ...(scene ? { scene } : {}),
        ...(issue ? { issue } : {}),
        ...(input.inputFingerprint ? { inputFingerprint: input.inputFingerprint } : {}),
        ...(toolName ? { toolName } : {}),
        source: input.source ?? "lead",
        resolved: false,
        createdAt: this.now(),
      });
      return { entry: created, folded: false };
    });
  }

  private enqueueLogEntry<T>(task: () => Promise<T>): Promise<T> {
    const next = this.logEntryQueue.then(task, task);
    this.logEntryQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async persistLedgerEntry(
    entry: UnattendedLedgerEntry,
  ): Promise<UnattendedLedgerEntry> {
    const store = this.getStore();
    if (store) {
      await store.insertLedger(entry);
    } else {
      this.fallbackLedger.set(entry.id, entry);
    }
    if (entry.kind === "blocker" && !entry.resolved && entry.sessionId) {
      this.unresolvedCountsBySession.set(
        entry.sessionId,
        (this.unresolvedCountsBySession.get(entry.sessionId) ?? 0) + 1,
      );
    }

    this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
      action: "added",
      entry,
    });
    this.invalidatePage();
    return entry;
  }

  async listLedger(
    query?: UnattendedLedgerQuery,
  ): Promise<readonly UnattendedLedgerEntry[]> {
    const normalizedQuery =
      query?.repoRoot !== undefined
        ? { ...query, repoRoot: resolveMainRepoRoot(query.repoRoot) }
        : query;
    const store = this.getStore();
    if (store) {
      const rows = await store.listLedger(normalizedQuery);
      return rows.map((row) => this.applyLedgerFoldOverride(row));
    }
    const items = [...this.fallbackLedger.values()].filter((item) => {
      if (
        normalizedQuery?.repoRoot &&
        item.repoRoot !== normalizedQuery.repoRoot
      ) {
        return false;
      }
      if (query?.sessionId && item.sessionId !== query.sessionId) {
        return false;
      }
      if (query?.batchId && item.batchId !== query.batchId) {
        return false;
      }
      if (query?.kind && item.kind !== query.kind) {
        return false;
      }
      if (!query?.includeResolved && item.resolved) {
        return false;
      }
      if (query?.deciderKind) {
        const effKind = item.decider?.kind ?? (item.kind === "decision" ? "session" : undefined);
        if (effKind !== query.deciderKind) return false;
      }
      if (query?.status) {
        const effStatus = item.status ?? (item.kind === "decision" ? "active" : undefined);
        if (effStatus !== query.status) return false;
      }
      if (query?.unseenOnly && item.seenAt !== undefined) {
        return false;
      }
      return true;
    });
    return items
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((row) => redactLedgerEntry(row));
  }

  async listDecisions(
    query?: UnattendedDecisionsQuery,
  ): Promise<readonly UnattendedLedgerEntry[]> {
    const projectRaw = query?.project?.trim();
    const looksLikePath =
      projectRaw !== undefined &&
      (projectRaw.includes("/") ||
        projectRaw.includes("\\") ||
        projectRaw.startsWith("~") ||
        projectRaw === ".");
    const effectiveRepoRoot = query?.repoRoot
      ? resolveMainRepoRoot(query.repoRoot)
      : looksLikePath && projectRaw
        ? resolveMainRepoRoot(projectRaw)
        : undefined;
    const rows = await this.listLedger({
      ...(effectiveRepoRoot ? { repoRoot: effectiveRepoRoot } : {}),
      ...(query?.sessionId ? { sessionId: query.sessionId } : {}),
      kind: "decision",
      includeResolved: true,
      ...(query?.decider ? { deciderKind: query.decider } : {}),
      ...(query?.status ? { status: query.status } : {}),
      ...(query?.unseen ? { unseenOnly: true } : {}),
    });
    if (projectRaw && !looksLikePath) {
      const needle = projectRaw.toLowerCase();
      return rows.filter(
        (r) =>
          path.basename(r.repoRoot).toLowerCase() === needle ||
          r.repoRoot.toLowerCase() === needle,
      );
    }
    return rows;
  }

  async listBlockers(options?: {
    readonly repoRoot?: string;
    readonly sessionId?: string;
    readonly batchId?: string;
    readonly includeResolved?: boolean;
  }): Promise<readonly UnattendedLedgerEntry[]> {
    return this.listLedger({
      repoRoot: options?.repoRoot ? resolveMainRepoRoot(options.repoRoot) : undefined,
      sessionId: options?.sessionId,
      batchId: options?.batchId,
      kind: "blocker",
      includeResolved: options?.includeResolved,
    });
  }

  private isAnyScopeActiveForRepo(repoRoot: string): boolean {
    if (this.states.get("all")?.on) {
      return true;
    }
    for (const st of this.states.values()) {
      if (!st.on) continue;
      if (st.repoRoot === repoRoot) return true;
      const sess = this.sessions.getSession(st.scope);
      if (sess?.cwd && resolveMainRepoRoot(sess.cwd) === repoRoot) {
        return true;
      }
    }
    return false;
  }

  private async findBlockerByIdOrCode(
    idOrCode: string,
    opts?: UnattendedResolveOptions,
  ): Promise<UnattendedLedgerEntry | undefined> {
    const trimmed = idOrCode.trim();
    if (!trimmed) return undefined;
    const store = this.getStore();
    const direct = store
      ? await store.getLedger(trimmed)
      : this.fallbackLedger.get(trimmed);
    if (direct) {
      return this.applyLedgerFoldOverride(direct);
    }
    const upper = trimmed.toUpperCase();
    const repoRoot = opts?.repoRoot ? resolveMainRepoRoot(opts.repoRoot) : undefined;
    const openCandidates = await this.listBlockers({
      repoRoot,
      includeResolved: false,
    });
    const bySession = opts?.sessionId
      ? openCandidates.find(
          (b) => b.sessionId === opts.sessionId && b.code?.toUpperCase() === upper,
        )
      : undefined;
    if (bySession) return bySession;
    return openCandidates.find((b) => b.code?.toUpperCase() === upper);
  }

  /** Read-only lookup of the ledger entry that `resolveBlocker` would mutate. */
  async previewResolveBlocker(
    idOrCode: string,
    opts?: UnattendedResolveOptions,
  ): Promise<UnattendedLedgerEntry | undefined> {
    return this.findBlockerByIdOrCode(idOrCode, opts);
  }

  async resolveBlocker(
    idOrCode: string,
    noteOrOptions?: string | UnattendedResolveOptions,
  ): Promise<UnattendedResolveResult> {
    const opts: UnattendedResolveOptions =
      typeof noteOrOptions === "string"
        ? { note: noteOrOptions }
        : (noteOrOptions ?? {});
    const existing = await this.findBlockerByIdOrCode(idOrCode, opts);
    if (!existing || existing.kind !== "blocker") {
      return { resolved: false, clearedRepo: false };
    }

    const now = this.now();
    const choice = opts.choice?.trim() || undefined;
    const note = opts.note?.trim() || undefined;
    const isHardGateBlocker = Boolean(existing.topic?.startsWith(HARD_GATE_TOPIC_PREFIX));

    // Security invariant: models calling `unattended_log` MUST NOT self-authorize hard-gate「放行一次」.
    if (
      isHardGateBlocker &&
      choice === HARD_GATE_OPTION_ALLOW_ONCE &&
      opts.caller === "agent"
    ) {
      return {
        resolved: false,
        clearedRepo: false,
        repoRoot: existing.repoRoot,
        entry: existing,
        error:
          "硬闸阻塞的「放行一次」只能由用户在桌面端、CLI 或外部通道确认，模型无权自行授权。",
      };
    }

    const store = this.getStore();
    let changed = false;
    if (store) {
      changed = await store.resolveLedger(existing.id, note, now, choice);
    } else if (!existing.resolved) {
      this.fallbackLedger.set(existing.id, {
        ...existing,
        resolved: true,
        ...(choice ? { resolvedChoice: choice } : {}),
        ...(note ? { resolvedNote: note } : {}),
        resolvedAt: now,
      });
      changed = true;
    }

    if (!changed) {
      return {
        resolved: false,
        clearedRepo: false,
        repoRoot: existing.repoRoot,
        entry: existing,
      };
    }

    this.ledgerFoldOverrides.delete(existing.id);

    if (existing.sessionId) {
      // Resolving a blocker re-arms auto-continue for the session.
      this.guard.reset(existing.sessionId);
      this.stalledSessions.delete(existing.sessionId);
      const prevCount = this.unresolvedCountsBySession.get(existing.sessionId) ?? 0;
      if (prevCount <= 1) {
        this.unresolvedCountsBySession.delete(existing.sessionId);
      } else {
        this.unresolvedCountsBySession.set(existing.sessionId, prevCount - 1);
      }
      if (existing.topic) {
        const mainSid = this.resolveTargetMainSessionId(existing.sessionId);
        this.hardGateHits.delete(`${mainSid}:${existing.topic}`);
        this.hardGateHits.delete(`${existing.sessionId}:${existing.topic}`);
      }
    }

    const updatedEntry: UnattendedLedgerEntry = {
      ...existing,
      resolved: true,
      ...(choice ? { resolvedChoice: choice } : {}),
      ...(note ? { resolvedNote: note } : {}),
      resolvedAt: now,
    };

    // Only grant a single-use bypass when:
    // 1. caller is a user entrypoint (never agent),
    // 2. resumeSession is true,
    // 3. blocker is a hard-gate entry with a canonical inputFingerprint, and
    // 4. user explicitly chose「放行一次」.
    if (
      isHardGateBlocker &&
      choice === HARD_GATE_OPTION_ALLOW_ONCE &&
      opts.caller !== "agent" &&
      opts.resumeSession === true &&
      existing.inputFingerprint &&
      existing.sessionId &&
      existing.sessionId !== "cli"
    ) {
      const toolName =
        existing.toolName?.trim() ||
        existing.point?.replace(/^硬闸：/, "").trim() ||
        "bash";
      this.sessions.grantHardGateOnce?.(
        existing.sessionId,
        toolName,
        existing.inputFingerprint,
      );
    }

    const remainingBlockers = await this.listBlockers({
      repoRoot: existing.repoRoot,
      includeResolved: false,
    });
    let clearedRepo = false;
    let settledReport: UnattendedReport | undefined;
    // Settle and delete the repo ledger once all blockers are resolved AND unattended is off for that repo
    if (
      remainingBlockers.length === 0 &&
      !this.isAnyScopeActiveForRepo(existing.repoRoot)
    ) {
      settledReport = await this.generateReport({
        repoRoot: existing.repoRoot,
        batchId: existing.batchId,
        clearIfNoBlockers: false,
      });
      clearedRepo = await this.clearRepoAndCheckEmpty(existing.repoRoot);
    }

    let resumedSession = false;
    let resumedSessionId: string | undefined;
    let createdHandoffSession = false;
    if (opts.resumeSession) {
      const delivery = await this.deliverSingleBlockerDecision(updatedEntry);
      resumedSession = delivery.delivered;
      resumedSessionId = delivery.sessionId;
      createdHandoffSession = delivery.createdHandoff === true;
    }

    this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
      action: clearedRepo ? "cleared" : "resolved",
      id: existing.id,
      code: existing.code,
      sessionId: existing.sessionId,
      repoRoot: existing.repoRoot,
    });
    this.invalidatePage();
    return {
      resolved: true,
      clearedRepo,
      ...(resumedSession ? { resumedSession: true } : {}),
      ...(resumedSessionId ? { resumedSessionId } : {}),
      ...(createdHandoffSession ? { createdHandoffSession: true } : {}),
      repoRoot: existing.repoRoot,
      entry: updatedEntry,
      ...(settledReport
        ? { report: { ...settledReport, clearedLedger: clearedRepo } }
        : {}),
    };
  }

  /**
   * Batch-ignore / resolve multiple unresolved blockers (e.g. false-positive hard-gate entries)
   * without resuming sessions.
   */
  /** Read-only lookup of all ledger entries that `resolveBlockersBatch` would mutate. */
  async previewResolveBlockersBatch(options: {
    readonly ids?: readonly string[];
    readonly topic?: string;
    readonly repoRoot?: string;
    readonly sessionId?: string;
  }): Promise<readonly UnattendedLedgerEntry[]> {
    const hasFilter =
      (options.ids && options.ids.length > 0) ||
      Boolean(options.topic) ||
      Boolean(options.repoRoot) ||
      Boolean(options.sessionId);
    if (!hasFilter) {
      throw new Error(
        "resolveBlockersBatch requires at least one filter (ids, topic, sessionId, or repoRoot).",
      );
    }
    const candidates = await this.listBlockers({
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      includeResolved: false,
    });
    const idSet =
      options.ids && options.ids.length > 0
        ? new Set(options.ids.map((v) => v.trim().toUpperCase()))
        : undefined;
    return candidates.filter((item) => {
      if (idSet) {
        return (
          idSet.has(item.id.toUpperCase()) ||
          (item.code ? idSet.has(item.code.toUpperCase()) : false)
        );
      }
      if (options.topic) {
        return item.topic === options.topic;
      }
      return true;
    });
  }

  async resolveBlockersBatch(options: {
    readonly ids?: readonly string[];
    readonly topic?: string;
    readonly repoRoot?: string;
    readonly sessionId?: string;
    readonly note?: string;
    readonly choice?: string;
  }): Promise<{ readonly resolvedCount: number; readonly resolvedIds: readonly string[] }> {
    const targets = await this.previewResolveBlockersBatch(options);

    const resolvedIds: string[] = [];
    const note = options.note?.trim() || "批量忽略";
    const explicitChoice = options.choice?.trim() || undefined;
    for (const item of targets) {
      const isHardGate = Boolean(item.topic?.startsWith(HARD_GATE_TOPIC_PREFIX));
      const itemChoice =
        explicitChoice ?? (isHardGate ? HARD_GATE_OPTION_DENY : "已归档忽略");
      const res = await this.resolveBlocker(item.id, {
        choice: itemChoice,
        note,
        repoRoot: item.repoRoot,
        sessionId: item.sessionId,
        resumeSession: false,
      });
      if (res.resolved) {
        resolvedIds.push(item.id);
      }
    }
    return { resolvedCount: resolvedIds.length, resolvedIds };
  }

  /**
   * When a session is archived or disposed, automatically resolve
   * its unresolved blocker ledger entries with reason `session-archived`.
   * Unarchiving later does not restore resolved entries.
   */
  private async resolveBlockersForArchivedSession(sessionId: string): Promise<number> {
    return this.resolveBlockersForSession(sessionId, {
      reason: "session-archived",
      choice: (entry) =>
        entry.topic?.startsWith(HARD_GATE_TOPIC_PREFIX)
          ? HARD_GATE_OPTION_DENY
          : undefined,
    });
  }

  /**
   * When a main session finishes with terminal outcome `done` or
   * `can_close`, automatically resolve its unresolved blockers with reason
   * `session-done` (recording hard-gate entries as `维持禁止`, never granting
   * bypass and never resuming the session).
   */
  private async resolveBlockersForCompletedSession(sessionId: string): Promise<number> {
    return this.resolveBlockersForSession(sessionId, {
      reason: "session-done",
      choice: (entry) =>
        entry.topic?.startsWith(HARD_GATE_TOPIC_PREFIX)
          ? HARD_GATE_OPTION_DENY
          : undefined,
    });
  }

  /**
   * When a main session is delivered, automatically close the
   * hard-gate blockers that already existed at that moment with reason
   * `session-delivered` and choice `维持禁止`.
   *
   * The cleanup is scoped to `createdAt <= deliveredAt`. Work the
   * session keeps doing after delivery (post-merge deploys, production checks)
   * can hit a hard gate again, and that blocker must stay open for the user to
   * 放行一次 instead of being swallowed by the next session update.
   */
  private async resolveBlockersForDeliveredSession(
    sessionId: string,
    deliveredAt: number,
  ): Promise<number> {
    return this.resolveBlockersForSession(sessionId, {
      reason: "session-delivered",
      filter: (entry) =>
        Boolean(entry.topic?.startsWith(HARD_GATE_TOPIC_PREFIX)) &&
        entry.createdAt <= deliveredAt,
      choice: HARD_GATE_OPTION_DENY,
    });
  }

  private async resolveBlockersForSession(
    sessionId: string,
    options: {
      readonly reason: string;
      readonly filter?: (entry: UnattendedLedgerEntry) => boolean;
      readonly choice?:
        | string
        | ((entry: UnattendedLedgerEntry) => string | undefined);
    },
  ): Promise<number> {
    if (!sessionId) return 0;
    return this.enqueueLogEntry(async () => {
      const allOpen = await this.listBlockers({
        includeResolved: false,
      });
      const open = allOpen.filter((b) => {
        const belongs =
          b.sessionId === sessionId ||
          (Boolean(b.sessionId) &&
            this.resolveTargetMainSessionId(b.sessionId) === sessionId);
        if (!belongs) return false;
        return options.filter ? options.filter(b) : true;
      });
      if (open.length === 0) {
        return 0;
      }

      const now = this.now();
      const store = this.getStore();
      const { reason } = options;
      let resolvedCount = 0;

      for (const existing of open) {
        const resolvedChoice =
          typeof options.choice === "function"
            ? options.choice(existing)
            : options.choice;
        let changed = false;
        if (store) {
          changed = await store.resolveLedger(
            existing.id,
            reason,
            now,
            resolvedChoice,
          );
        } else if (!existing.resolved) {
          this.fallbackLedger.set(existing.id, {
            ...existing,
            resolved: true,
            ...(resolvedChoice ? { resolvedChoice } : {}),
            resolvedNote: reason,
            resolvedAt: now,
          });
          changed = true;
        }
        if (!changed) continue;

        resolvedCount += 1;
        this.ledgerFoldOverrides.delete(existing.id);
        if (existing.topic) {
          const mainSid = this.resolveTargetMainSessionId(
            existing.sessionId || sessionId,
          );
          this.hardGateHits.delete(`${mainSid}:${existing.topic}`);
          this.hardGateHits.delete(`${sessionId}:${existing.topic}`);
          if (existing.sessionId) {
            this.hardGateHits.delete(`${existing.sessionId}:${existing.topic}`);
          }
        }
        if (existing.sessionId) {
          if (options.filter) {
            const prevCount = this.unresolvedCountsBySession.get(existing.sessionId) ?? 0;
            if (prevCount <= 1) {
              this.unresolvedCountsBySession.delete(existing.sessionId);
            } else {
              this.unresolvedCountsBySession.set(existing.sessionId, prevCount - 1);
            }
          } else {
            this.unresolvedCountsBySession.delete(existing.sessionId);
          }
        }
        this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
          action: "resolved",
          id: existing.id,
          code: existing.code,
          sessionId: existing.sessionId,
          repoRoot: existing.repoRoot,
        });
      }

      if (resolvedCount > 0) {
        if (!options.filter) {
          for (const key of this.hardGateHits.keys()) {
            if (key.startsWith(`${sessionId}:`)) {
              this.hardGateHits.delete(key);
            }
          }
          this.unresolvedCountsBySession.delete(sessionId);
        }
        this.guard.reset(sessionId);
        this.stalledSessions.delete(sessionId);
        this.invalidatePage();
      }
      return resolvedCount;
    });
  }

  /**
   * Shared delivery helper for both blocker decisions and user decision reversals:
   * handles running/idle sessions (via inbox or direct
   * prompt), unarchives archived sessions first, and spawns a handoff session in
   * `repoRoot` when the originating session was deleted or came from CLI.
   */
  private async deliverDecisionMessageToSession(params: {
    readonly sessionId: string;
    readonly repoRoot: string;
    readonly label: string;
    readonly shortTitle: string;
    readonly inboxTitle: string;
    readonly notice: SessionInboxNotice;
    readonly body: string;
    readonly sourceId: string;
  }): Promise<{
    readonly delivered: boolean;
    readonly sessionId?: string;
    readonly createdHandoff?: boolean;
    readonly error?: string;
  }> {
    const startPromptSafe = async (
      sid: string,
      text: string,
      opts?: { readonly source?: "system"; readonly noticeKind?: "context-handoff" },
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
      try {
        const turn = opts
          ? this.sessions.beginPrompt(sid, { text }, opts)
          : this.sessions.beginPrompt(sid, { text });
        let immediateErr: unknown;
        let failedImmediately = false;
        turn.catch((err) => {
          immediateErr = err;
          failedImmediately = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        if (failedImmediately) {
          return {
            ok: false,
            error:
              immediateErr instanceof Error
                ? immediateErr.message
                : String(immediateErr),
          };
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    try {
      const target =
        params.sessionId && params.sessionId !== "cli"
          ? this.sessions.getSession(params.sessionId)
          : undefined;

      if (target && target.status !== "disposed") {
        // A disabled secretary runs nothing: report the message as undelivered instead
        // of leaving it "delivered" in an inbox that stays paused.
        if (
          target.metadata?.role === "secretary" &&
          this.kernel.services
            .tryGet<{ isEnabled?: () => boolean }>("secretary")
            ?.isEnabled?.() === false
        ) {
          // A resolved blocker has no redelivery, so the inbox keeps its notice for
          // re-enabling; a reversal is retried by the user with `unattended.redeliver`.
          if (params.sourceId === "unattended.resolve") {
            await this.kernel.services.tryGet<SessionInboxService>("inbox")?.enqueue({
              sessionId: target.id,
              kind: "system.notice",
              sourceId: params.sourceId,
              payload: { title: params.inboxTitle, body: params.body, notice: params.notice },
            });
          }
          return { delivered: false, error: "秘书未启用，启用后再投递" };
        }

        // Unarchive first if the session was previously archived so inbox/prompt delivery never drops
        if (target.archived && typeof this.sessions.unarchiveSession === "function") {
          try {
            this.sessions.unarchiveSession(target.id);
          } catch {
            // Best-effort unarchive
          }
        }

        await this.ensureSessionHasModel(target.id);

        let lastErr: string | undefined;
        const inbox = this.kernel.services.tryGet<SessionInboxService>("inbox");
        if (inbox) {
          try {
            await inbox.enqueue({
              sessionId: target.id,
              kind: "system.notice",
              sourceId: params.sourceId,
              payload: {
                title: params.inboxTitle,
                body: params.body,
                notice: params.notice,
              },
            });
            return { delivered: true, sessionId: target.id };
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
            // Fallback to direct beginPrompt when idle
          }
        }

        if (target.status === "idle") {
          const started = await startPromptSafe(target.id, params.body);
          if (started.ok) {
            return { delivered: true, sessionId: target.id };
          }
          return { delivered: false, error: started.error };
        }
        return {
          delivered: false,
          error: lastErr ?? "目标会话当前忙且无法投递到会话收件箱",
        };
      }

      // Fallback when originating session was manually deleted or logged from CLI:
      // spawn a clean handoff session in `repoRoot` so the user's decision is never orphaned ("lost contact").
      if (
        typeof this.sessions.createSession === "function" &&
        params.repoRoot &&
        fs.existsSync(params.repoRoot)
      ) {
        const created = await this.sessions.createSession({
          cwd: params.repoRoot,
          permissionMode: "auto",
        });
        if (typeof this.sessions.updateSession === "function") {
          const shortQ = params.shortTitle.slice(0, 42);
          await this.sessions
            .updateSession(created.id, {
              title: `[续跑 ${params.label}] ${shortQ}`,
            })
            .catch(() => {});
        }
        await this.ensureSessionHasModel(created.id);
        const handoffBody = this.renderPrompt(
          "unattended.handoff",
          { label: params.label, body: params.body },
          params.repoRoot,
        );
        const started = await startPromptSafe(created.id, handoffBody, {
          source: "system",
          noticeKind: "context-handoff",
        });
        if (!started.ok) {
          return { delivered: false, error: started.error };
        }
        return {
          delivered: true,
          sessionId: created.id,
          createdHandoff: true,
        };
      }

      return {
        delivered: false,
        error: "原会话不可用且无法在原项目目录创建续跑会话",
      };
    } catch (err) {
      return {
        delivered: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async deliverSingleBlockerDecision(
    entry: UnattendedLedgerEntry,
  ): Promise<{
    readonly delivered: boolean;
    readonly sessionId?: string;
    readonly createdHandoff?: boolean;
  }> {
    const label = entry.code ?? entry.id;
    const question = entry.question ?? entry.summary;
    const chosen = entry.resolvedChoice ?? entry.recommend ?? "已人工确认";
    const isHardGate = Boolean(entry.topic?.startsWith(HARD_GATE_TOPIC_PREFIX));
    let resumeLine: string;
    if (isHardGate && chosen === HARD_GATE_OPTION_ALLOW_ONCE) {
      resumeLine = entry.resume
        ? `已允许执行一次，请直接执行：${entry.resume}`
        : "已允许执行一次，请直接重做被拦下的操作，然后继续剩余任务。";
    } else if (isHardGate && chosen === HARD_GATE_OPTION_DENY) {
      resumeLine = "仍不允许该操作，请勿换写法重试，跳过这一步继续其余工作。";
    } else {
      resumeLine = entry.resume
        ? `请按原计划继续：${entry.resume}`
        : "请按这个决定继续推进，已确认的内容无需重新调研。";
    }
    // Body doubles as the agent's resume prompt; keep it short and free of internal ids.
    const lines = [
      `用户已回复「${question}」：${chosen}`,
      ...(entry.resolvedNote ? [`补充：${entry.resolvedNote}`] : []),
      ...(entry.point || entry.scene
        ? [`卡住的地方：${[entry.point, entry.scene].filter(Boolean).join(" ")}`]
        : []),
      ...(entry.issue ? [`相关事项：${entry.issue}`] : []),
      resumeLine,
    ];
    return this.deliverDecisionMessageToSession({
      sessionId: entry.sessionId,
      repoRoot: entry.repoRoot,
      label,
      shortTitle: question,
      inboxTitle: `已决定：${chosen}`,
      notice: {
        code: "decisionResolved",
        agents: [],
        params: {
          question,
          choice: chosen,
          ...(entry.resolvedNote ? { note: entry.resolvedNote } : {}),
        },
      },
      body: lines.join("\n"),
      sourceId: "unattended.resolve",
    });
  }

  private buildReversalMessageBody(
    original: UnattendedLedgerEntry,
    reversal: UnattendedLedgerEntry,
    withdraw: boolean,
  ): { readonly inboxTitle: string; readonly body: string; readonly notice: SessionInboxNotice } {
    const topic = original.topic ?? original.summary;
    const prevChoice = original.choice ?? original.summary;
    const deciderText = formatDeciderDisplay(original.decider);
    const lines = [
      withdraw
        ? `【用户改判通知】用户已撤回此前由「${deciderText}」代替做出的决定「${topic}」（原选择：${prevChoice}）。`
        : `【用户改判通知】用户已修改此前由「${deciderText}」代替做出的决定「${topic}」（原选择：${prevChoice}）。`,
      ...(withdraw
        ? ["请撤销/停用基于原决定的假设，立即使用 `ask` 工具重新向用户确认，等待用户回复后再继续。"]
        : [
            ...(reversal.choice ? [`用户的新决定：${reversal.choice}`] : []),
            ...(reversal.basis ? [`用户补充说明：${reversal.basis}`] : []),
            "请以用户的这次改判为准，调整后续或已有实现后继续推进。",
          ]),
      ...(withdraw && reversal.basis ? [`用户补充说明：${reversal.basis}`] : []),
      ...(original.issue ? [`相关事项：${original.issue}`] : []),
      "重要边界：本消息仅传达用户对先前代决的修改，不授予任何工具审批放行或硬闸豁免；如涉及需要审批或硬闸的操作，仍须按正常流程请求审批。",
    ];
    return {
      inboxTitle: withdraw
        ? `用户撤回代决：${topic}`
        : `用户改判：${reversal.choice ?? topic}`,
      notice: {
        code: withdraw ? "decisionWithdrawn" : "decisionChanged",
        agents: [],
        params: {
          question: topic,
          previousChoice: prevChoice,
          ...(!withdraw && reversal.choice ? { choice: reversal.choice } : {}),
          ...(reversal.basis ? { note: reversal.basis } : {}),
        },
      },
      body: lines.join("\n"),
    };
  }

  private assertSessionPrNotMerged(entry: UnattendedLedgerEntry): void {
    const sid = entry.sessionId;
    if (!sid || sid === "cli") return;
    const sess = this.sessions.getSession(sid);
    const pr = sess?.delivery?.pr;
    const ap = this.getAutopilotDriverForSession(sid);
    if (pr?.state === "merged" || ap?.hasMergedPr === true) {
      throw new AppError(
        "DECISION_PR_MERGED",
        -32012,
        "该决策关联的改动 PR 已合并，无法直接改判；请另开一个新的修复任务来调整。",
        {
          id: entry.id,
          sessionId: sid,
          ...(pr?.url ? { prUrl: pr.url } : {}),
          ...(pr?.number !== undefined ? { prNumber: pr.number } : {}),
        },
      );
    }
  }

  private async reverseDecisionInStore(
    originalId: string,
    nextStatus: "reversed" | "withdrawn",
    reversalEntry: UnattendedLedgerEntry,
    seenAt: number,
  ): Promise<UnattendedReverseAtomicResult> {
    const store = this.getStore();
    if (store?.reverseDecisionAtomic) {
      return store.reverseDecisionAtomic(originalId, nextStatus, reversalEntry, seenAt);
    }
    if (store) {
      const existing = await store.getLedger(originalId);
      if (!existing) return { ok: false, reason: "not_found" };
      if (existing.kind !== "decision") {
        return { ok: false, reason: "not_decision", entry: existing };
      }
      if (existing.reversible === false) {
        return { ok: false, reason: "irreversible", entry: existing };
      }
      if ((existing.status ?? "active") !== "active") {
        return { ok: false, reason: "already_reversed", entry: existing };
      }
      await store.insertLedger(reversalEntry);
      return {
        ok: true,
        original: {
          ...existing,
          status: nextStatus,
          reversedById: reversalEntry.id,
          seenAt: existing.seenAt ?? seenAt,
        },
        reversal: reversalEntry,
      };
    }
    // In-memory fallback (synchronous CAS)
    const existing = this.fallbackLedger.get(originalId);
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.kind !== "decision") {
      return { ok: false, reason: "not_decision", entry: existing };
    }
    if (existing.reversible === false) {
      return { ok: false, reason: "irreversible", entry: existing };
    }
    if ((existing.status ?? "active") !== "active") {
      return { ok: false, reason: "already_reversed", entry: existing };
    }
    const updatedOriginal: UnattendedLedgerEntry = {
      ...existing,
      status: nextStatus,
      reversedById: reversalEntry.id,
      seenAt: existing.seenAt ?? seenAt,
    };
    this.fallbackLedger.set(originalId, updatedOriginal);
    this.fallbackLedger.set(reversalEntry.id, reversalEntry);
    return { ok: true, original: updatedOriginal, reversal: reversalEntry };
  }

  private async updateDeliveryStateInStore(
    id: string,
    state: UnattendedDeliveryState,
    opts?: {
      readonly error?: string;
      readonly sessionId?: string;
      readonly updatedAt?: number;
    },
  ): Promise<UnattendedLedgerEntry | undefined> {
    const updatedAt = opts?.updatedAt ?? this.now();
    const store = this.getStore();
    if (store?.updateDeliveryState) {
      return store.updateDeliveryState(id, state, { ...opts, updatedAt });
    }
    const existing = this.fallbackLedger.get(id);
    if (!existing) return undefined;
    const prev = existing.delivery ?? { state: "pending" as const, attempts: 1 };
    const next: UnattendedLedgerEntry = {
      ...existing,
      delivery: {
        state,
        attempts: prev.attempts,
        ...(state !== "delivered" && opts?.error ? { error: opts.error } : {}),
        ...(opts?.sessionId ?? prev.sessionId
          ? { sessionId: opts?.sessionId ?? prev.sessionId }
          : {}),
        updatedAt,
      },
    };
    this.fallbackLedger.set(id, next);
    return next;
  }

  /**
   * Reverses or withdraws an active delegated decision atomically and delivers
   * the user's change back to the originating session (or handoff session).
   */
  async reverseDecision(
    id: string,
    input: UnattendedReverseInput,
  ): Promise<UnattendedReverseResult> {
    const trimmedId = id.trim();
    const withdraw = input.withdraw === true;
    const rawChoice = input.choice?.trim() || undefined;
    const rawNote = input.note?.trim() || undefined;
    if (!withdraw && !rawChoice && !rawNote) {
      throw new AppError(
        "INVALID_PARAMS",
        -32602,
        "改判需要提供新选择（choice）、说明（note），或指定撤回（withdraw）。",
      );
    }

    const store = this.getStore();
    const precheck = store
      ? await store.getLedger(trimmedId)
      : this.fallbackLedger.get(trimmedId);
    if (!precheck) {
      throw new AppError(
        "LEDGER_ENTRY_NOT_FOUND",
        -32004,
        `未找到台账记录「${trimmedId}」。`,
        { id: trimmedId },
      );
    }
    if (precheck.kind !== "decision") {
      throw new AppError(
        "DECISION_NOT_REVERSIBLE",
        -32011,
        "仅支持对代决记录进行改判或撤回。",
        { id: trimmedId, kind: precheck.kind },
      );
    }
    if (precheck.reversible === false) {
      throw new AppError(
        "DECISION_IRREVERSIBLE",
        -32011,
        precheck.irreversibleReason?.trim() || "该决策不可撤回，无法直接改判。",
        {
          id: trimmedId,
          ...(precheck.irreversibleReason
            ? { reason: precheck.irreversibleReason }
            : {}),
        },
      );
    }
    if ((precheck.status ?? "active") !== "active") {
      throw new AppError(
        "DECISION_ALREADY_REVERSED",
        -32009,
        "该决策已被改判或撤回，不能重复操作。",
        {
          id: trimmedId,
          status: precheck.status,
          ...(precheck.reversedById ? { reversedById: precheck.reversedById } : {}),
        },
      );
    }

    this.assertSessionPrNotMerged(precheck);

    const now = this.now();
    const nextStatus: "reversed" | "withdrawn" = withdraw ? "withdrawn" : "reversed";
    const safeChoice = rawChoice ? redactHardGateText(rawChoice) : undefined;
    const safeNote = rawNote ? redactHardGateText(rawNote) : undefined;
    const topic = precheck.topic ?? precheck.summary;
    const effectiveChoice = withdraw
      ? "撤回原决定（重新询问）"
      : (safeChoice ?? safeNote ?? "用户已改判");
    const reversalId = `ul_${crypto.randomUUID().slice(0, 8)}`;

    const reversalDraft: UnattendedLedgerEntry = {
      id: reversalId,
      ...(precheck.batchId ? { batchId: precheck.batchId } : {}),
      repoRoot: precheck.repoRoot,
      sessionId: precheck.sessionId,
      kind: "decision",
      summary: withdraw
        ? `撤回「${topic}」的原决定`
        : `改判「${topic}」→ ${effectiveChoice}`,
      ...(safeNote ? { detail: `改判说明：${safeNote}` } : {}),
      topic,
      choice: effectiveChoice,
      ...(safeNote ? { basis: safeNote } : {}),
      decider: { kind: "user", label: "用户" },
      reversible: true,
      status: "active",
      reversesId: precheck.id,
      delivery: { state: "pending", attempts: 1, updatedAt: now },
      seenAt: now,
      ...(precheck.issue ? { issue: precheck.issue } : {}),
      source: "user",
      resolved: true,
      createdAt: now,
    };

    const atomic = await this.reverseDecisionInStore(
      precheck.id,
      nextStatus,
      reversalDraft,
      now,
    );
    if (!atomic.ok) {
      if (atomic.reason === "not_found") {
        throw new AppError(
          "LEDGER_ENTRY_NOT_FOUND",
          -32004,
          `未找到台账记录「${trimmedId}」。`,
          { id: trimmedId },
        );
      }
      if (atomic.reason === "not_decision") {
        throw new AppError(
          "DECISION_NOT_REVERSIBLE",
          -32011,
          "仅支持对代决记录进行改判或撤回。",
          { id: trimmedId },
        );
      }
      if (atomic.reason === "irreversible") {
        throw new AppError(
          "DECISION_IRREVERSIBLE",
          -32011,
          atomic.entry?.irreversibleReason?.trim() || "该决策不可撤回，无法直接改判。",
          {
            id: trimmedId,
            ...(atomic.entry?.irreversibleReason
              ? { reason: atomic.entry.irreversibleReason }
              : {}),
          },
        );
      }
      throw new AppError(
        "DECISION_ALREADY_REVERSED",
        -32009,
        "该决策已被改判或撤回，不能重复操作。",
        {
          id: trimmedId,
          ...(atomic.entry?.status ? { status: atomic.entry.status } : {}),
          ...(atomic.entry?.reversedById
            ? { reversedById: atomic.entry.reversedById }
            : {}),
        },
      );
    }

    let delivery: {
      readonly delivered: boolean;
      readonly sessionId?: string;
      readonly createdHandoff?: boolean;
      readonly error?: string;
    };
    try {
      const msg = this.buildReversalMessageBody(
        atomic.original,
        atomic.reversal,
        withdraw,
      );
      delivery = await this.deliverDecisionMessageToSession({
        sessionId: atomic.original.sessionId,
        repoRoot: atomic.original.repoRoot,
        label: atomic.reversal.id,
        shortTitle: topic,
        inboxTitle: msg.inboxTitle,
        notice: msg.notice,
        body: msg.body,
        sourceId: "unattended.reverse",
      });
    } catch (err) {
      delivery = {
        delivered: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const finalReversal =
      (await this.updateDeliveryStateInStore(
        atomic.reversal.id,
        delivery.delivered ? "delivered" : "undelivered",
        {
          ...(delivery.sessionId ? { sessionId: delivery.sessionId } : {}),
          ...(!delivery.delivered
            ? { error: delivery.error ?? "改判送达失败" }
            : {}),
          updatedAt: this.now(),
        },
      )) ?? atomic.reversal;

    this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
      action: "reversed",
      id: atomic.original.id,
      reversalId: finalReversal.id,
      sessionId: atomic.original.sessionId,
      repoRoot: atomic.original.repoRoot,
      entry: finalReversal,
    });
    this.invalidatePage();

    return {
      reversed: true,
      status: nextStatus,
      original: atomic.original,
      reversal: finalReversal,
      delivered: delivery.delivered,
      ...(delivery.sessionId ? { deliveredSessionId: delivery.sessionId } : {}),
      ...(delivery.createdHandoff ? { createdHandoffSession: true } : {}),
      ...(!delivery.delivered && delivery.error
        ? { deliveryError: delivery.error }
        : {}),
    };
  }

  /**
   * Retries delivering an `undelivered` reversal entry. Uses an atomic DB/memory
   * CAS (`undelivered -> pending`) so concurrent retries can never deliver twice.
   */
  async redeliverDecision(id: string): Promise<UnattendedRedeliverResult> {
    const trimmedId = id.trim();
    const store = this.getStore();
    let target = store
      ? await store.getLedger(trimmedId)
      : this.fallbackLedger.get(trimmedId);
    if (!target) {
      throw new AppError(
        "LEDGER_ENTRY_NOT_FOUND",
        -32004,
        `未找到台账记录「${trimmedId}」。`,
        { id: trimmedId },
      );
    }
    // Convenience: if caller passed the original reversed entry ID, follow the
    // `reversedById` chain to the latest reversal in the chain.
    if (!target.reversesId && target.reversedById) {
      const visited = new Set<string>([target.id]);
      let cursor: UnattendedLedgerEntry = target;
      while (cursor.reversedById) {
        if (visited.has(cursor.reversedById)) {
          throw new AppError(
            "DECISION_ALREADY_REVERSED",
            -32009,
            "改判链存在循环，无法定位最新生效的改判记录。",
            { id: trimmedId },
          );
        }
        const next = store
          ? await store.getLedger(cursor.reversedById)
          : this.fallbackLedger.get(cursor.reversedById);
        if (!next) {
          throw new AppError(
            "LEDGER_ENTRY_NOT_FOUND",
            -32004,
            `未找到改判链中的记录「${cursor.reversedById}」。`,
            { id: trimmedId, missingId: cursor.reversedById },
          );
        }
        visited.add(next.id);
        cursor = next;
      }
      target = cursor;
    }
    if (!target.reversesId || !target.delivery) {
      throw new AppError(
        "DECISION_NOT_REVERSAL",
        -32011,
        "该条目不是可重试投递的改判记录。",
        { id: target.id },
      );
    }
    if ((target.status ?? "active") !== "active") {
      throw new AppError(
        "DECISION_ALREADY_REVERSED",
        -32009,
        "该改判已被后续改判或撤回取代，不能重试投递。",
        {
          id: target.id,
          status: target.status,
          ...(target.reversedById ? { reversedById: target.reversedById } : {}),
        },
      );
    }
    if (target.delivery.state === "delivered") {
      throw new AppError(
        "DELIVERY_ALREADY_DELIVERED",
        -32009,
        "该改判已成功送达会话，无需重复投递。",
        { id: target.id },
      );
    }

    const original = store
      ? await store.getLedger(target.reversesId)
      : this.fallbackLedger.get(target.reversesId);

    this.assertSessionPrNotMerged(original ?? target);

    const now = this.now();
    let claimed = false;
    let claimedEntry: UnattendedLedgerEntry | undefined;
    if (store?.claimDeliveryAttempt) {
      const res = await store.claimDeliveryAttempt(target.id, now);
      claimed = res.claimed;
      claimedEntry = res.entry;
    } else if (!store) {
      const current = this.fallbackLedger.get(target.id);
      if (
        current?.delivery?.state === "undelivered" &&
        (current.status ?? "active") === "active"
      ) {
        claimedEntry = {
          ...current,
          delivery: {
            state: "pending",
            attempts: (current.delivery.attempts ?? 0) + 1,
            ...(current.delivery.sessionId
              ? { sessionId: current.delivery.sessionId }
              : {}),
            updatedAt: now,
          },
        };
        this.fallbackLedger.set(target.id, claimedEntry);
        claimed = true;
      } else {
        claimedEntry = current;
      }
    }

    if (!claimed) {
      if (claimedEntry && (claimedEntry.status ?? "active") !== "active") {
        throw new AppError(
          "DECISION_ALREADY_REVERSED",
          -32009,
          "该改判已被后续改判或撤回取代，不能重试投递。",
          {
            id: target.id,
            status: claimedEntry.status,
            ...(claimedEntry.reversedById
              ? { reversedById: claimedEntry.reversedById }
              : {}),
          },
        );
      }
      if (claimedEntry?.delivery?.state === "delivered") {
        throw new AppError(
          "DELIVERY_ALREADY_DELIVERED",
          -32009,
          "该改判已成功送达会话，无需重复投递。",
          { id: target.id },
        );
      }
      throw new AppError(
        "DELIVERY_IN_PROGRESS",
        -32009,
        "该改判正在投递中，请勿重复并发重试。",
        { id: target.id, state: claimedEntry?.delivery?.state ?? target.delivery.state },
      );
    }

    const activeReversal = claimedEntry ?? target;
    const origForMsg = original ?? activeReversal;
    const withdraw = original?.status === "withdrawn";
    let delivery: {
      readonly delivered: boolean;
      readonly sessionId?: string;
      readonly createdHandoff?: boolean;
      readonly error?: string;
    };
    try {
      const msg = this.buildReversalMessageBody(origForMsg, activeReversal, withdraw);
      delivery = await this.deliverDecisionMessageToSession({
        sessionId: origForMsg.sessionId,
        repoRoot: origForMsg.repoRoot,
        label: activeReversal.id,
        shortTitle: origForMsg.topic ?? origForMsg.summary,
        inboxTitle: msg.inboxTitle,
        notice: msg.notice,
        body: msg.body,
        sourceId: "unattended.redeliver",
      });
    } catch (err) {
      delivery = {
        delivered: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const finalEntry =
      (await this.updateDeliveryStateInStore(
        activeReversal.id,
        delivery.delivered ? "delivered" : "undelivered",
        {
          ...(delivery.sessionId ? { sessionId: delivery.sessionId } : {}),
          ...(!delivery.delivered
            ? { error: delivery.error ?? "改判送达失败" }
            : {}),
          updatedAt: this.now(),
        },
      )) ?? activeReversal;

    this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
      action: "redelivered",
      id: finalEntry.id,
      sessionId: origForMsg.sessionId,
      repoRoot: origForMsg.repoRoot,
      entry: finalEntry,
    });
    this.invalidatePage();

    return {
      id: finalEntry.id,
      delivered: delivery.delivered,
      entry: finalEntry,
      ...(delivery.sessionId ? { sessionId: delivery.sessionId } : {}),
      ...(delivery.createdHandoff ? { createdHandoffSession: true } : {}),
      ...(!delivery.delivered && delivery.error ? { error: delivery.error } : {}),
    };
  }

  /**
   * Explicitly marks delegated decisions as seen by the user so they may
   * later participate in automatic ledger cleanup.
   */
  async markDecisionsSeen(
    input: UnattendedSeenInput,
  ): Promise<UnattendedSeenResult> {
    const ids = input.ids
      ?.map((v) => v.trim())
      .filter((v) => v.length > 0);
    const repoRoot = input.repoRoot
      ? resolveMainRepoRoot(input.repoRoot)
      : undefined;
    const hasFilter =
      (ids && ids.length > 0) ||
      Boolean(repoRoot) ||
      Boolean(input.sessionId?.trim()) ||
      Boolean(input.decider) ||
      Boolean(input.status) ||
      input.all === true;
    if (!hasFilter) {
      throw new AppError(
        "INVALID_PARAMS",
        -32602,
        "unattended.seen 至少需要提供 ids、筛选条件（repoRoot/sessionId/decider/status）或 all: true。",
      );
    }

    const seenAt = this.now();
    const store = this.getStore();
    let res: UnattendedSeenResult;
    if (store?.markDecisionsSeen) {
      res = await store.markDecisionsSeen(
        {
          ...(ids && ids.length > 0 ? { ids } : {}),
          ...(repoRoot ? { repoRoot } : {}),
          ...(input.sessionId?.trim()
            ? { sessionId: input.sessionId.trim() }
            : {}),
          ...(input.decider ? { deciderKind: input.decider } : {}),
          ...(input.status ? { status: input.status } : {}),
          ...(input.all ? { all: true } : {}),
        },
        seenAt,
      );
    } else {
      const idSet = ids && ids.length > 0 ? new Set(ids) : undefined;
      const updatedIds: string[] = [];
      for (const [entryId, item] of this.fallbackLedger) {
        if (item.kind !== "decision" || item.seenAt !== undefined) continue;
        if (idSet && !idSet.has(entryId)) continue;
        if (repoRoot && item.repoRoot !== repoRoot) continue;
        if (input.sessionId?.trim() && item.sessionId !== input.sessionId.trim()) {
          continue;
        }
        const effDecider = item.decider?.kind ?? "session";
        if (input.decider && effDecider !== input.decider) continue;
        const effStatus = item.status ?? "active";
        if (input.status && effStatus !== input.status) continue;
        this.fallbackLedger.set(entryId, { ...item, seenAt });
        updatedIds.push(entryId);
      }
      res = { updatedCount: updatedIds.length, updatedIds };
    }

    if (res.updatedCount > 0) {
      for (const updatedId of res.updatedIds) {
        const ov = this.ledgerFoldOverrides.get(updatedId);
        if (ov?.patch?.clearSeenAt) {
          const { clearSeenAt: _ignore, ...restPatch } = ov.patch;
          this.ledgerFoldOverrides.set(updatedId, {
            occurrences: ov.occurrences,
            patch: restPatch,
          });
        }
      }
      this.kernel.events.emit(UNATTENDED_LEDGER_UPDATED_TOPIC, {
        action: "seen",
        ids: res.updatedIds,
        seenAt,
      });
      this.invalidatePage();
    }
    return res;
  }

  private collectProtectedIdsForFallback(
    entries: readonly UnattendedLedgerEntry[],
  ): Set<string> {
    const byId = new Map<string, UnattendedLedgerEntry>();
    for (const e of entries) {
      byId.set(e.id, e);
    }
    const protectedIds = new Set<string>();
    const queue: UnattendedLedgerEntry[] = [];
    for (const e of entries) {
      const isUnseenDelegated =
        e.kind === "decision" &&
        e.seenAt === undefined &&
        (e.decider?.kind ?? "session") !== "user";
      const isUndeliveredReversal =
        e.kind === "decision" &&
        Boolean(e.reversesId) &&
        (e.status ?? "active") === "active" &&
        (e.delivery?.state === "pending" || e.delivery?.state === "undelivered");
      if (isUnseenDelegated || isUndeliveredReversal) {
        protectedIds.add(e.id);
        queue.push(e);
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const linkedId of [cur.reversesId, cur.reversedById]) {
        if (!linkedId || protectedIds.has(linkedId)) continue;
        protectedIds.add(linkedId);
        const linked = byId.get(linkedId);
        if (linked) queue.push(linked);
      }
    }
    return protectedIds;
  }

  async clearLedgerForRepo(
    repoRoot: string,
    options?: UnattendedClearLedgerOptions,
  ): Promise<number> {
    const norm = path.resolve(repoRoot);
    const store = this.getStore();
    let removed = 0;
    if (store) {
      removed = await store.clearLedgerForRepo(norm, options);
    } else if (options?.force === true) {
      for (const [id, entry] of this.fallbackLedger) {
        if (entry.repoRoot === norm) {
          this.fallbackLedger.delete(id);
          removed += 1;
        }
      }
    } else {
      const repoEntries = [...this.fallbackLedger.values()].filter(
        (e) => e.repoRoot === norm,
      );
      const protectedIds = this.collectProtectedIdsForFallback(repoEntries);
      for (const entry of repoEntries) {
        if (!protectedIds.has(entry.id)) {
          this.fallbackLedger.delete(entry.id);
          removed += 1;
        }
      }
    }
    await this.rebuildUnresolvedSessionIndex();
    return removed;
  }

  /**
   * Runs automatic cleanup for `repoRoot` and returns `true` ONLY when no
   * ledger rows remain for that repository (i.e. nothing was retained by
   * unseen-decision or undelivered-reversal protection).
   */
  private async clearRepoAndCheckEmpty(repoRoot: string): Promise<boolean> {
    const norm = path.resolve(repoRoot);
    await this.clearLedgerForRepo(norm);
    const remaining = await this.listLedger({
      repoRoot: norm,
      includeResolved: true,
    });
    return remaining.length === 0;
  }

  async status(sessionId?: string): Promise<UnattendedStatusSnapshot> {
    const globalState = this.states.get("all");
    const globalOn = this.isGlobalOn();
    const sessionState = sessionId ? this.states.get(sessionId) : undefined;
    const activeScopes = [...this.states.values()].filter(
      (s) => s.on && (s.scope !== "all" || globalOn),
    );
    const activeForSession = sessionId ? this.isActiveForSession(sessionId) : globalOn;

    const allLedger = await this.listLedger({ includeResolved: true });
    const isSessionArchivedOrDisposed = (sid: string | undefined): boolean => {
      if (!sid) return false;
      const s = this.sessions.getSession(sid);
      return Boolean(s && (s.archived || s.status === "disposed"));
    };
    const unresolvedBlockerCount = allLedger.filter(
      (e) =>
        e.kind === "blocker" &&
        !e.resolved &&
        !isSessionArchivedOrDisposed(e.sessionId),
    ).length;
    const decisionCount = allLedger.filter((e) => e.kind === "decision").length;

    const effectiveActiveState =
      (sessionState?.on ? sessionState : undefined) ??
      (globalOn && globalState?.on ? globalState : undefined);
    const alert = effectiveActiveState?.alert;

    return {
      globalOn,
      ...(globalState ? { globalState } : {}),
      activeForSession,
      ...(sessionId ? { sessionId } : {}),
      ...(sessionState ? { sessionState } : {}),
      activeScopes,
      runningManagedCount: this.countRunningManagedSessions(),
      unresolvedBlockerCount,
      decisionCount,
      ...(alert ? { alert } : {}),
    };
  }

  async generateReport(options?: {
    readonly scope?: string;
    readonly sessionId?: string;
    readonly repoRoot?: string;
    readonly batchId?: string;
    readonly clearIfNoBlockers?: boolean;
  }): Promise<UnattendedReport> {
    const scope = options?.scope ?? options?.sessionId ?? "all";
    const state = this.states.get(scope) ?? this.states.get("all");
    const sess = options?.sessionId
      ? this.sessions.getSession(options.sessionId)
      : undefined;
    const repoRoot = options?.repoRoot
      ? resolveMainRepoRoot(options.repoRoot)
      : sess?.cwd
        ? resolveMainRepoRoot(sess.cwd)
        : state?.repoRoot;

    let entries = await this.listLedger({
      ...(repoRoot ? { repoRoot } : {}),
      ...(options?.sessionId && !repoRoot ? { sessionId: options.sessionId } : {}),
      ...(options?.batchId ? { batchId: options.batchId } : {}),
      includeResolved: true,
    });
    // Fallback to repo-wide entries when a legacy caller logged entries without batchId
    if (entries.length === 0 && options?.batchId) {
      entries = await this.listLedger({
        ...(repoRoot ? { repoRoot } : {}),
        ...(options?.sessionId && !repoRoot ? { sessionId: options.sessionId } : {}),
        includeResolved: true,
      });
    }

    const decisions = entries.filter((e) => e.kind === "decision");
    const unresolvedBlockers = entries.filter(
      (e) => e.kind === "blocker" && !e.resolved,
    );
    const resolvedBlockers = entries.filter(
      (e) => e.kind === "blocker" && e.resolved,
    );
    const incidents = entries.filter((e) => e.kind === "incident");

    const now = this.now();
    const startedAt = state?.startedAt;
    const durationMs = startedAt ? Math.max(0, now - startedAt) : 0;
    const autoContinueCount = state?.autoContinueCount ?? 0;

    let clearedLedger = false;
    if (options?.clearIfNoBlockers) {
      if (repoRoot) {
        const repoOpen = await this.listBlockers({
          repoRoot,
          includeResolved: false,
        });
        if (repoOpen.length === 0 && entries.length > 0) {
          clearedLedger = await this.clearRepoAndCheckEmpty(repoRoot);
        }
      } else if (scope === "all") {
        const allEntries = await this.listLedger({ includeResolved: true });
        const byRepo = new Map<string, UnattendedLedgerEntry[]>();
        for (const item of allEntries) {
          const list = byRepo.get(item.repoRoot) ?? [];
          list.push(item);
          byRepo.set(item.repoRoot, list);
        }
        let attemptedClear = false;
        let allCleared = true;
        for (const [rRoot, rItems] of byRepo) {
          if (!rItems.some((i) => i.kind === "blocker" && !i.resolved)) {
            attemptedClear = true;
            const emptied = await this.clearRepoAndCheckEmpty(rRoot);
            if (!emptied) allCleared = false;
          }
        }
        clearedLedger = attemptedClear && allCleared;
      }
    }

    const lines: string[] = [
      "## 无人值守运行报告",
      `- 范围：${scope === "all" ? "全局托管" : scope}`,
      ...(repoRoot ? [`- 仓库：\`${repoRoot}\``] : []),
      ...(state?.note ? [`- 备注：${state.note}`] : []),
      `- 自动续跑轮数：${autoContinueCount}`,
      `- 已替你决定：${decisions.length} 项`,
      `- 等你决定：${unresolvedBlockers.length} 项（已解除 ${resolvedBlockers.length} 项）`,
      ...(incidents.length > 0 ? [`- 失败运行/故障：${incidents.length} 项`] : []),
    ];

    if (unresolvedBlockers.length > 0) {
      lines.push("", "### 等你决定");
      for (const b of unresolvedBlockers) {
        const label = b.code ?? b.id;
        const title = b.question ?? b.summary;
        lines.push(`#### ${label} ${title}`);
        if (b.point) lines.push(`- 卡点：${b.point}`);
        if (b.options && b.options.length > 0) {
          b.options.forEach((o, idx) => {
            lines.push(
              `- 选项 ${idx + 1}：${o.label}${o.consequence ? ` —— ${o.consequence}` : ""}`,
            );
          });
        }
        if (b.recommend) lines.push(`- 推荐：${b.recommend}`);
        if (b.scene) lines.push(`- 现场：${b.scene}`);
        if (b.issue) lines.push(`- 关联：${b.issue}`);
        if (b.resume) lines.push(`- 恢复步骤：${b.resume}`);
        if (!b.options && !b.recommend && b.detail) {
          lines.push(`- 说明：${b.detail}`);
        }
      }
    }

    if (decisions.length > 0) {
      lines.push("", "### 已替你决定");
      lines.push(
        "| 事项 | 选择 | 依据 | 决策者 | 可撤回 | 状态 |",
        "|---|---|---|---|---|---|",
      );
      for (const d of decisions) {
        lines.push(
          `| ${escapeMarkdownCell(d.topic ?? d.summary)} | ${escapeMarkdownCell(d.choice ?? "-")} | ${escapeMarkdownCell(d.basis ?? d.detail ?? "-")} | ${escapeMarkdownCell(formatDeciderDisplay(d.decider))} | ${escapeMarkdownCell(formatReversibilityDisplay(d.reversible, d.irreversibleReason))} | ${escapeMarkdownCell(formatDecisionStatusDisplay(d.status, d.delivery))} |`,
        );
      }
    }

    if (resolvedBlockers.length > 0) {
      lines.push("", "### 已解除阻塞");
      for (const r of resolvedBlockers) {
        const label = r.code ?? r.id;
        const ans = [r.resolvedChoice, r.resolvedNote].filter(Boolean).join(" · ");
        lines.push(`- [${label}] ${r.question ?? r.summary}${ans ? ` → ${ans}` : ""}`);
      }
    }

    if (incidents.length > 0) {
      lines.push("", "### 失败运行 / 故障");
      for (const inc of incidents) {
        lines.push(`- ${inc.summary}${inc.detail ? ` — ${inc.detail}` : ""}`);
      }
    }

    return {
      scope,
      ...(options?.batchId ?? state?.batchId
        ? { batchId: options?.batchId ?? state?.batchId }
        : {}),
      ...(repoRoot ? { repoRoot } : {}),
      generatedAt: now,
      ...(startedAt ? { startedAt } : {}),
      durationMs,
      autoContinueCount,
      decisions,
      unresolvedBlockers,
      resolvedBlockers,
      incidents,
      clearedLedger,
      markdown: lines.join("\n"),
    };
  }

  async checkProjectReminder(cwd: string): Promise<readonly UnattendedLedgerEntry[]> {
    const repoRoot = resolveMainRepoRoot(cwd);
    const blockers = await this.listBlockers({ repoRoot, includeResolved: false });
    if (blockers.length === 0) {
      if (this.remindedRepos.delete(repoRoot)) {
        await this.persistRemindedRepos();
      }
      return [];
    }
    if (!this.remindedRepos.has(repoRoot)) {
      this.remindedRepos.add(repoRoot);
      await this.persistRemindedRepos();
      this.kernel.events.emit(UNATTENDED_REMINDER_TOPIC, {
        repoRoot,
        count: blockers.length,
        blockers,
      });
      const t = createCoreTranslator(this.resolveLang());
      this.emitNotification({
        title: t("unattended.pendingTitle"),
        message: t("unattended.pendingMessage", {
          repo: path.basename(repoRoot),
          count: blockers.length,
        }),
        tone: "warning",
        navigate: { kind: "page", pageId: UNATTENDED_PAGE_ID },
      });
    }
    return blockers;
  }

  private async setAlertForScope(
    sessionId: string,
    alert: UnattendedAlertKind | undefined,
  ): Promise<void> {
    const active = this.getActiveScopeForSession(sessionId);
    if (!active || active.alert === alert) {
      return;
    }
    const next: UnattendedStateRecord = {
      ...active,
      alert,
      updatedAt: this.now(),
    };
    await this.saveState(next);
    const status = await this.status(
      active.scope !== "all" ? active.scope : undefined,
    );
    this.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
      scope: active.scope,
      on: true,
      state: next,
      status,
    });
    this.invalidatePage();
  }

  private subscribeEvents(): void {
    this.unsubs.push(
      this.kernel.events.on<SessionRuntimeEventPayload>(
        SESSION_EVENT_TOPIC,
        (payload) => {
          if (!payload?.sessionId || !payload.event) return;
          const ev = payload.event;
          if (ev.type === "tool.start") {
            this.turnSawToolCall.add(payload.sessionId);
            this.awaitingModelReply.delete(payload.sessionId);
          } else if (ev.type === "text.delta" || ev.type === "thinking.delta") {
            this.awaitingModelReply.delete(payload.sessionId);
          } else if (
            ev.type === "approval.request" &&
            this.isActiveForSession(payload.sessionId)
          ) {
            void this.settleAwayApproval(
              payload.sessionId,
              ev.id,
              ev.action,
              ev.detail,
            ).catch(() => {
              // Approval already settled elsewhere (user, remote, or cancellation)
            });
          }
        },
      ),
    );

    // Presence is the single source of global unattended: mirror it into the "all" record.
    this.unsubs.push(
      this.kernel.events.on<PresenceChangedEvent>(PRESENCE_CHANGED_TOPIC, (evt) => {
        if (!evt) return;
        if (evt.state === "present" && evt.awaySince !== undefined) {
          this.lastAwaySince = evt.awaySince;
        }
        if (this.applyingPresence) return;
        void this.syncFromPresence(evt.state === "away").catch((err: unknown) => {
          console.error("[unattended] presence sync failed:", err);
        });
      }),
    );

    // Interactive user input proves the human is briefly interacting: clear stall alert & reset nudge counter
    this.unsubs.push(
      this.kernel.events.on<SessionWorkStoppedPayload>(
        SESSION_WORK_STOPPED_TOPIC,
        (payload) => {
          if (!payload?.sessionId || payload.scope !== "all") return;
          this.stoppedByWorkStop.add(payload.sessionId);
          this.awaitingModelReply.delete(payload.sessionId);
          this.guard.reset(payload.sessionId);
        },
      ),
    );
    this.unsubs.push(
      this.kernel.events.on<SessionUserPromptPayload>(
        SESSION_USER_PROMPT_TOPIC,
        (payload) => {
          if (!payload?.sessionId || (payload.source ?? "user") !== "user") return;
          this.stoppedByWorkStop.delete(payload.sessionId);
          if (!this.isActiveForSession(payload.sessionId)) return;
          const active = this.getActiveScopeForSession(payload.sessionId);
          if (!active) return;
          this.stalledSessions.delete(payload.sessionId);
          this.awaitingModelReply.delete(payload.sessionId);
          const counter = this.sessionCounters.get(payload.sessionId);
          if (counter) {
            counter.noToolTurns = 0;
          }
          if (active.alert && this.stalledSessions.size === 0) {
            void this.setAlertForScope(payload.sessionId, undefined);
          }
        },
      ),
    );

    this.unsubs.push(
      this.kernel.events.on<SessionOutcomeChangedPayload>(
        SESSION_OUTCOME_CHANGED_TOPIC,
        (payload) => {
          if (!payload?.sessionId) return;
          const state = payload.outcome?.state;
          if (state !== "done" && state !== "can_close") return;
          const sess = this.sessions.getSession(payload.sessionId);
          if (
            sess?.parentSessionId ||
            this.resolveTargetMainSessionId(payload.sessionId) !== payload.sessionId
          ) {
            return;
          }
          this.unresolvedCountsBySession.delete(payload.sessionId);
          void this.resolveBlockersForCompletedSession(payload.sessionId).catch(
            () => {},
          );
        },
      ),
    );

    this.unsubs.push(
      this.kernel.events.on<SessionDeliveryChangedPayload>(
        SESSION_DELIVERY_CHANGED_TOPIC,
        (payload) => {
          if (!payload?.sessionId) return;
          if (payload.delivery?.state !== "delivered") return;
          const sess = this.sessions.getSession(payload.sessionId);
          if (
            sess?.parentSessionId ||
            this.resolveTargetMainSessionId(payload.sessionId) !== payload.sessionId
          ) {
            return;
          }
          // Older payloads without timestamps still describe the
          // delivery transition itself, so the current instant is the cutoff.
          const deliveredAt =
            payload.delivery.deliveredAt ??
            payload.delivery.checkedAt ??
            this.now();
          void this.resolveBlockersForDeliveredSession(
            payload.sessionId,
            deliveredAt,
          ).catch(() => {});
        },
      ),
    );

    this.unsubs.push(
      this.kernel.events.on<SessionSummary>(SESSION_UPDATED_TOPIC, (summary) => {
        if (!summary?.id) return;
        if (summary.status === "disposed" || summary.archived === true) {
          this.unresolvedCountsBySession.delete(summary.id);
          void this.resolveBlockersForArchivedSession(summary.id).catch(() => {});
        } else if (
          !summary.parentSessionId &&
          summary.delivery?.state === "delivered" &&
          // Without a recorded delivery instant any cutoff would be a
          // guess, and a guessed cutoff silently swallows post-delivery hard gates.
          // Skipping only leaves a stale card the user can close.
          summary.delivery.deliveredAt !== undefined
        ) {
          void this.resolveBlockersForDeliveredSession(
            summary.id,
            summary.delivery.deliveredAt,
          ).catch(() => {});
        }
        if (summary.parentSessionId) return;
        if (summary.status === "disposed") {
          this.prevSessionStatus.delete(summary.id);
          this.turnSawToolCall.delete(summary.id);
          this.awaitingModelReply.delete(summary.id);
          this.stalledSessions.delete(summary.id);
          this.sessionCounters.delete(summary.id);
          for (const key of this.hardGateHits.keys()) {
            if (key.startsWith(`${summary.id}:`)) {
              this.hardGateHits.delete(key);
            }
          }
          if (this.states.has(summary.id)) {
            this.states.delete(summary.id);
            void this.getStore()?.deleteState(summary.id).catch(() => {});
          }
          return;
        }
        if (summary.archived === true) {
          this.prevSessionStatus.delete(summary.id);
          this.turnSawToolCall.delete(summary.id);
          this.awaitingModelReply.delete(summary.id);
          this.stalledSessions.delete(summary.id);
          return;
        }
        const prevStatus = this.prevSessionStatus.get(summary.id);
        this.prevSessionStatus.set(summary.id, summary.status);

        if (prevStatus === "running" && summary.status === "idle") {
          const sawTools = this.turnSawToolCall.has(summary.id);
          this.turnSawToolCall.delete(summary.id);
          void this.handleMainTurnEnded(summary, sawTools);
        } else if (summary.status === "running" && prevStatus !== "running") {
          this.turnSawToolCall.delete(summary.id);
        }
      }),
    );

    this.unsubs.push(
      this.kernel.events.on<{ workspaces?: readonly { path?: string }[] }>(
        "workspace.updated",
        (payload) => {
          for (const ws of payload?.workspaces ?? []) {
            if (ws.path) {
              void this.checkProjectReminder(ws.path);
            }
          }
        },
      ),
    );
  }

  private async handleMainTurnEnded(
    summary: SessionSummary,
    sawTools: boolean,
  ): Promise<void> {
    // The secretary has no `report_outcome` (its work is tracked per dispatch) and is woken by
    // dispatch reports / schedules; nudging it toward a terminal outcome only loops.
    if (summary.interrupted || summary.lastError || summary.metadata?.role === "secretary") {
      return;
    }
    // Native CLI bridges run their own tool loop; Mira sees no tool calls, so the
    // no-tool stall counter would trip on every turn. The bridge synthesizes the
    // outcome instead — never auto-continue these sessions.
    if (isToolLessServedModel(summary.servedModel)) {
      if (!this.toolLessSkipped.has(summary.id)) {
        this.toolLessSkipped.add(summary.id);
        await this.logEntry({
          sessionId: summary.id,
          kind: "decision",
          summary: "无调用方工具模型：跳过无人值守自动续跑",
          detail:
            "native CLI 在外部执行工具，Mira 看不到工具调用，自动续跑只会空转；等模型正文结案或人工处理。",
          source: "system",
        });
      }
      return;
    }
    // A user steer is replacing this turn: the idle edge belongs to the aborted turn, not a stop.
    if (this.sessions.isSteering(summary.id)) {
      return;
    }
    if (this.stoppedByWorkStop.has(summary.id)) {
      return;
    }
    const activeState = this.getActiveScopeForSession(summary.id);
    if (!activeState?.on || this.stalledSessions.has(summary.id)) {
      return;
    }

    // Waiting on own subagents / background jobs is not a stall. Their
    // delivery re-wakes the session, so neither count nor nudge.
    if (this.hasInFlightBackgroundWork(summary.id)) {
      return;
    }
    // Two nudges need a model reply in between. A nudge that got no
    // output at all means the model cannot progress; stop instead of stacking nudges.
    if (this.awaitingModelReply.has(summary.id)) {
      this.awaitingModelReply.delete(summary.id);
      this.stalledSessions.add(summary.id);
      await this.saveState({ ...activeState, alert: "stalled", updatedAt: this.now() });
      await this.logEntry({
        sessionId: summary.id,
        kind: "incident",
        summary: "自动续跑后模型无任何回复，判定停滞",
        detail: "无人值守自动续跑已停止，请检查模型与会话状态。",
        source: "system",
      });
      return;
    }

    // One Core breaker decides every system continuation (terminal outcome of this
    // turn, idle fingerprints, registration-only turns, cross-turn tool loops, backoff).
    const decision = this.guard.check(summary.id, "unattended-resume", summary.outcome);
    if (!decision.allow) {
      const counter = this.sessionCounters.get(summary.id);
      if (counter) counter.noToolTurns = 0;
      return;
    }

    const cfg = this.getConfig(summary.cwd);
    const counter = this.getSessionCounter(summary.id, activeState);
    const noToolTurns = sawTools ? 0 : counter.noToolTurns + 1;

    if (noToolTurns >= cfg.stallNoToolTurns) {
      this.stalledSessions.add(summary.id);
      counter.noToolTurns = 0;
      await this.saveState({
        ...activeState,
        alert: "stalled",
        noToolTurns: 0,
        updatedAt: this.now(),
      });
      await this.logEntry({
        sessionId: summary.id,
        kind: "incident",
        summary: `连续 ${noToolTurns} 轮无工具调用，判定停滞`,
        detail: "无人值守自动续跑已停止，请检查当前会话状态。",
        source: "system",
      });
      this.sessions.setSessionOutcome(summary.id, {
        state: "blocked",
        summary: `无人值守停滞（连续 ${noToolTurns} 轮无工具调用）`,
        source: "fallback",
        updatedAt: this.now(),
      });
      const status = await this.status(
        activeState.scope !== "all" ? activeState.scope : undefined,
      );
      this.kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
        scope: activeState.scope,
        on: true,
        state: this.states.get(activeState.scope) ?? activeState,
        status,
      });
      return;
    }

    if (counter.autoContinueCount >= cfg.autoContinueMax) {
      this.stalledSessions.add(summary.id);
      await this.saveState({
        ...activeState,
        alert: "stalled",
        updatedAt: this.now(),
      });
      await this.logEntry({
        sessionId: summary.id,
        kind: "incident",
        summary: `已达到自动续跑上限（${cfg.autoContinueMax} 轮）`,
        detail: "为防止无限循环，自动续跑已停止。",
        source: "system",
      });
      return;
    }

    counter.autoContinueCount += 1;
    counter.noToolTurns = noToolTurns;

    await this.saveState({
      ...activeState,
      autoContinueCount:
        activeState.scope === "all"
          ? activeState.autoContinueCount + 1
          : counter.autoContinueCount,
      noToolTurns: activeState.scope === "all" ? 0 : counter.noToolTurns,
      updatedAt: this.now(),
    });

    await this.ensureSessionHasModel(summary.id);

    // Sent as a `system` prompt: UIs fold it into a counted notice row, and the
    // user-prompt listener above ignores it (no stall-counter reset).
    const resumePrompt = this.getResumePrompt(summary.cwd);
    const progressHeader = this.renderPrompt(
      "unattended.resumeHeader",
      {
        count: counter.autoContinueCount,
        max: cfg.autoContinueMax,
        noToolTurns,
        stallLimit: cfg.stallNoToolTurns,
      },
      summary.cwd,
    );
    const text = [decision.correction, progressHeader, resumePrompt].filter(Boolean).join("\n");
    this.guard.schedule(summary.id, decision.delayMs, () => {
      try {
        this.awaitingModelReply.add(summary.id);
        const turn = this.sessions.beginPrompt(
          summary.id,
          { text },
          { source: "system", noticeKind: "unattended-resume" },
        );
        void turn.catch(() => {});
      } catch {
        // Session busy/disposed: skip this nudge; next turn end re-evaluates.
        this.awaitingModelReply.delete(summary.id);
      }
    });
  }

  /** Breaker tripped (any caller): record the rule as an incident and settle the session as blocked. */
  private async handleGuardTrip(trip: AutoContinueTrip): Promise<void> {
    this.stalledSessions.add(trip.sessionId);
    this.awaitingModelReply.delete(trip.sessionId);
    await this.logEntry({
      sessionId: trip.sessionId,
      kind: "incident",
      summary: `自动续跑熔断（规则 ${trip.rule}）`,
      detail: `${trip.reason}。续跑来源 ${trip.kind}；真人输入、处理阻塞、中止或归档后才会恢复续跑。`,
      source: "system",
    });
    this.sessions.setSessionOutcome(trip.sessionId, {
      state: "blocked",
      summary: `自动续跑熔断：${trip.reason}`,
      source: "fallback",
      updatedAt: this.now(),
    });
  }

  private invalidatePage(): void {
    const appHost = this.kernel.services.tryGet<{
      views?: { invalidate(pageId?: string): void };
    }>("app");
    appHost?.views?.invalidate(UNATTENDED_PAGE_ID);
  }

  private registerContributions(): void {
    const statusContributor: StatusItemContributor = {
      id: "unattended.mode",
      provide: async (ctx): Promise<StatusItem | null> => {
        const active = this.isActiveForSession(ctx.sessionId);
        const blockers = await this.listBlockers({ includeResolved: false });
        const state = this.getActiveScopeForSession(ctx.sessionId);
        if (!active && blockers.length === 0) {
          return {
            id: "unattended.mode",
            group: "left",
            priority: 42,
            text: "值守关",
            icon: "moon",
            tooltip: "全局无人值守已关闭（点击开启）",
            tone: "default",
            command: {
              id: "unattended.set",
              input: { scope: "all", on: true },
            },
          };
        }
        const suffix =
          blockers.length > 0 ? ` · ${blockers.length} 阻塞` : "";
        const alertLabel = state?.alert === "stalled" ? " · 停滞" : "";
        return {
          id: "unattended.mode",
          group: "left",
          priority: 42,
          text: active
            ? `值守中${suffix}${alertLabel}`
            : `${blockers.length} 阻塞`,
          icon: "moon",
          tooltip: active
            ? `无人值守已开启（已续跑 ${state?.autoContinueCount ?? 0} 轮，未决阻塞 ${blockers.length} 项；点击关闭）`
            : `存在 ${blockers.length} 项未决无人值守阻塞（点击开启或查看台账）`,
          tone: state?.alert
            ? "danger"
            : blockers.length > 0 || active
              ? "warning"
              : "default",
          command: {
            id: "unattended.set",
            input: { scope: "all", on: !active },
          },
        };
      },
    };
    this.kernel.contributions.add(
      STATUS_CONTRIBUTION_POINT,
      statusContributor,
      "core",
    );

    const page: PluginPageContribution = {
      id: UNATTENDED_PAGE_ID,
      slot: UI_PAGE_CONTRIBUTION_POINT,
      title: "无人值守台账",
      description: "查看与逐项拍板无人值守模式下的待决阻塞与自行决策记录",
      icon: "moon",
      order: 60,
      render: async (ctx: PluginViewContext): Promise<PluginViewDocument> => {
        const st = await this.status();
        const entries = await this.listLedger({ includeResolved: true });
        const allBlockers = entries.filter(
          (e) => e.kind === "blocker" && !e.resolved,
        );
        // Current batch = batches still running; otherwise the most recently closed
        // (or, after a restart, the newest recorded) batch. Open blockers ignore batches.
        const currentBatchIds = new Set<string>();
        for (const s of this.states.values()) {
          if (s.on && s.batchId) currentBatchIds.add(s.batchId);
        }
        if (currentBatchIds.size === 0) {
          const fallback =
            this.lastClosedBatchId ??
            entries.reduce<UnattendedLedgerEntry | undefined>(
              (latest, e) =>
                e.batchId && (!latest || e.createdAt > latest.createdAt) ? e : latest,
              undefined,
            )?.batchId;
          if (fallback) currentBatchIds.add(fallback);
        }
        const isCurrentBatch = (e: UnattendedLedgerEntry): boolean =>
          currentBatchIds.size === 0 ||
          (e.batchId !== undefined && currentBatchIds.has(e.batchId));
        const settled = entries.filter(
          (e) => e.kind === "decision" || (e.kind === "blocker" && e.resolved),
        );
        const allDecisions = settled.filter(
          (e) => e.kind === "decision" && isCurrentBatch(e),
        );
        const allResolved = settled.filter(
          (e) => e.kind === "blocker" && isCurrentBatch(e),
        );
        const allHistory = settled.filter((e) => !isCurrentBatch(e));

        const activeTab =
          ctx.filter === "decisions" ||
          ctx.filter === "resolved" ||
          ctx.filter === "history" ||
          ctx.filter === "all"
            ? ctx.filter
            : "blockers";
        const q = (ctx.query ?? "").trim().toLowerCase();
        const matchesQuery = (e: UnattendedLedgerEntry): boolean => {
          if (!q) return true;
          const hay = [
            e.code,
            e.id,
            e.summary,
            e.detail,
            e.topic,
            e.choice,
            e.basis,
            e.point,
            e.question,
            e.recommend,
            e.resume,
            e.scene,
            e.issue,
            path.basename(e.repoRoot),
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return hay.includes(q);
        };

        const blockers = allBlockers.filter(matchesQuery);
        const decisions = allDecisions.filter(matchesQuery);
        const resolvedBlockers = allResolved.filter(matchesQuery);
        const historyEntries = allHistory.filter(matchesQuery);

        const resolveSessionTitle = (sid: string): string => {
          if (!sid || sid === "cli") return "命令行";
          const s = this.sessions.getSession(sid);
          return s?.title?.trim() || "未命名会话";
        };

        const blocks: PluginViewBlock[] = [];

        const buildBlockerItem = (
          b: UnattendedLedgerEntry,
          idx: number,
          isResolved = false,
        ) => {
          const codeLabel =
            b.code && /^B\d+$/i.test(b.code.trim())
              ? b.code.trim().toUpperCase()
              : `#${idx + 1}`;
          const sessTitle = resolveSessionTitle(b.sessionId);
          const mdLines: string[] = [
            `### ${b.question ?? b.summary}`,
            "",
          ];
          if (b.point) {
            mdLines.push(`**卡点位置**：${b.point}`, "");
          }
          if (b.options && b.options.length > 0) {
            mdLines.push("#### 候选方案与后果评估", "");
            b.options.forEach((opt, i) => {
              mdLines.push(
                `${i + 1}. **${opt.label}**${opt.consequence ? `\n   - 影响与后果：${opt.consequence}` : ""}`,
              );
            });
            mdLines.push("");
          } else if (b.detail) {
            mdLines.push("#### 背景说明", "", b.detail, "");
          }
          if (b.recommend) {
            mdLines.push(`> **推荐方案与依据**：${b.recommend}`, "");
          }
          if (b.resume) {
            mdLines.push(`**拍板后恢复步骤**：${b.resume}`, "");
          }

          const kvEntries = [
            { label: "所属仓库", value: b.repoRoot, mono: true },
            { label: "关联会话", value: sessTitle },
            ...(b.point ? [{ label: "卡点环节", value: b.point }] : []),
            ...(b.scene ? [{ label: "代码现场", value: b.scene, mono: true }] : []),
            ...(b.issue ? [{ label: "关联事项", value: b.issue, mono: true }] : []),
            ...(isResolved && (b.resolvedChoice || b.resolvedNote)
              ? [
                  {
                    label: "最终拍板",
                    value: [b.resolvedChoice, b.resolvedNote]
                      .filter(Boolean)
                      .join(" · "),
                    tone: "success" as const,
                  },
                ]
              : []),
          ];

          const detailBlocks: PluginViewBlock[] = [
            { type: "key-value", title: "阻塞上下文", entries: kvEntries },
            { type: "markdown", title: "问题详情与方案对比", content: mdLines.join("\n") },
          ];

          if (!isResolved) {
            const selectOptions =
              b.options && b.options.length > 0
                ? b.options.map((o) => ({
                    value: o.label,
                    label: o.consequence ? `${o.label} — ${o.consequence}` : o.label,
                  }))
                : [{ value: b.recommend ?? "已确认处理", label: b.recommend ?? "已确认处理" }];
            detailBlocks.push({
              type: "form",
              id: `resolve_form_${b.id}`,
              title: "做出拍板决定",
              description: "选定处理方案或填写补充指示；勾选继续执行后将自动把决定发回原会话接着推进。",
              submitActionId: "resolve_form",
              submitLabel: "确认提交决定",
              fields: [
                {
                  name: "id",
                  label: "阻塞编号",
                  kind: "text",
                  defaultValue: b.id,
                },
                {
                  name: "choice",
                  label: "选择方案",
                  kind: "select",
                  options: selectOptions,
                  defaultValue: selectOptions[0]?.value,
                },
                {
                  name: "note",
                  label: "补充说明 / 自定义覆盖意见（可选）",
                  kind: "textarea",
                  placeholder: "如需微调执行细节或自定义其他方案，可在此填写…",
                },
                {
                  name: "resumeSession",
                  label: "核销后立即通知原会话按恢复步骤继续执行",
                  kind: "boolean",
                  defaultValue: Boolean(b.sessionId && b.sessionId !== "cli"),
                },
              ],
            });
          }

          const descParts = [
            b.point ? `卡在「${b.point}」` : undefined,
            b.recommend ? `推荐：${b.recommend}` : b.detail,
            b.resume ? `选定后将：${b.resume}` : undefined,
          ].filter(Boolean);

          return {
            id: b.id,
            numberBadge: codeLabel,
            statusIcon: isResolved ? ("done" as const) : ("paused" as const),
            statusTone: isResolved ? ("success" as const) : ("warning" as const),
            title: b.question ?? b.summary,
            subtitle: `${path.basename(b.repoRoot)} · ${sessTitle}`,
            description: descParts.join(" ｜ "),
            badges: [
              ...(b.options && b.options.length > 0
                ? [{ label: `${b.options.length} 个候选方案`, tone: "default" as const }]
                : []),
              ...(b.issue ? [{ label: b.issue, tone: "default" as const }] : []),
            ],
            detailSubtitle: `${path.basename(b.repoRoot)} · ${sessTitle}`,
            detail: detailBlocks,
            detailActions: [
              ...(b.sessionId && b.sessionId !== "cli"
                ? [
                    {
                      id: "open_session",
                      label: "跳转原会话",
                      variant: "default" as const,
                      payload: { sessionId: b.sessionId },
                    },
                  ]
                : []),
              ...(!isResolved
                ? [
                    {
                      id: "resolve",
                      label: "按推荐方案并继续执行",
                      variant: "primary" as const,
                      payload: {
                        id: b.id,
                        choice: b.options?.[0]?.label ?? b.recommend ?? "按推荐方案执行",
                        resumeSession: true,
                      },
                    },
                    {
                      id: "resolve",
                      label: "仅标记已解决",
                      variant: "ghost" as const,
                      payload: { id: b.id, resumeSession: false },
                    },
                  ]
                : []),
            ],
            actions: !isResolved
              ? [
                  ...(b.sessionId && b.sessionId !== "cli"
                    ? [
                        {
                          id: "open_session",
                          label: "打开会话",
                          variant: "ghost" as const,
                          payload: { sessionId: b.sessionId },
                        },
                      ]
                    : []),
                  {
                    id: "resolve",
                    label: "标记已解决",
                    variant: "default" as const,
                    payload: { id: b.id },
                  },
                ]
              : undefined,
          };
        };

        if (activeTab === "blockers" || activeTab === "all") {
          if (blockers.length === 0 && activeTab === "blockers") {
            blocks.push({
              type: "empty",
              title: q ? "未匹配到相关阻塞" : "暂无待拍板阻塞",
              description:
                "无人值守期间遇到业务取舍、高风险操作或外部依赖卡点会归档于此，也可从右上角月亮面板逐项快速拍板。",
            });
          } else if (blockers.length > 0) {
            blocks.push({
              type: "list",
              title: `待决阻塞 (${blockers.length})`,
              selectable: true,
              bulkActions: [
                {
                  id: "bulk_resolve",
                  label: "批量标记已解决",
                  variant: "primary",
                },
              ],
              items: blockers.map((b, idx) => buildBlockerItem(b, idx, false)),
            });
          }
        }

        const buildDecisionItem = (d: UnattendedLedgerEntry) => {
          const sessTitle = resolveSessionTitle(d.sessionId);
          const deciderLabel = formatDeciderDisplay(d.decider);
          const statusLabel = formatDecisionStatusDisplay(d.status, d.delivery);
          const revLabel = formatReversibilityDisplay(d.reversible, d.irreversibleReason);
          const isSeen = d.seenAt !== undefined;
          const canReverse =
            (d.status ?? "active") === "active" && d.reversible !== false;
          const canRedeliver =
            (d.status ?? "active") === "active" &&
            d.delivery?.state === "undelivered";

          const detailBlocks: PluginViewBlock[] = [
            {
              type: "key-value" as const,
              title: "代决留痕",
              entries: [
                { label: "所属仓库", value: d.repoRoot, mono: true },
                { label: "关联会话", value: sessTitle },
                { label: "决策者", value: deciderLabel },
                {
                  label: "状态",
                  value: statusLabel,
                  tone:
                    canRedeliver
                      ? ("warning" as const)
                      : d.status === "reversed" || d.status === "withdrawn"
                        ? ("default" as const)
                        : ("success" as const),
                },
                { label: "可撤回性", value: revLabel },
                { label: "查看状态", value: isSeen ? "已看过" : "未看过" },
                ...(d.topic ? [{ label: "决策事项", value: d.topic }] : []),
                ...(d.choice
                  ? [{ label: "选定方案", value: d.choice, tone: "success" as const }]
                  : []),
                ...(d.basis ? [{ label: "判断依据", value: d.basis }] : []),
                ...(d.issue ? [{ label: "关联事项", value: d.issue, mono: true }] : []),
                ...(d.reversesId
                  ? [{ label: "改判自", value: d.reversesId, mono: true }]
                  : []),
                ...(d.reversedById
                  ? [{ label: "已被改判", value: d.reversedById, mono: true }]
                  : []),
                ...(d.delivery?.error
                  ? [
                      {
                        label: "送达失败原因",
                        value: d.delivery.error,
                        tone: "danger" as const,
                      },
                    ]
                  : []),
              ],
            },
          ];

          if (canReverse) {
            detailBlocks.push({
              type: "form",
              id: `reverse_form_${d.id}`,
              title: "改判该决定",
              description: "填写新的决定或补充说明，提交后将自动把你的改判送回会话。",
              submitActionId: "reverse_form",
              submitLabel: "提交改判",
              fields: [
                {
                  name: "id",
                  label: "记录编号",
                  kind: "text",
                  defaultValue: d.id,
                },
                {
                  name: "choice",
                  label: "新的决定",
                  kind: "text",
                  placeholder: "填写你希望采用的新方案…",
                },
                {
                  name: "note",
                  label: "补充说明（可选）",
                  kind: "textarea",
                  placeholder: "说明调整要求或注意事项…",
                },
              ],
            });
          }

          const badges: { label: string; tone?: PluginTone }[] = [
            { label: deciderLabel, tone: "default" },
            {
              label: statusLabel,
              tone:
                canRedeliver
                  ? "warning"
                  : d.status === "reversed" || d.status === "withdrawn"
                    ? "default"
                    : "success",
            },
            ...(!isSeen ? [{ label: "未看过", tone: "warning" as const }] : []),
            ...(d.reversible === false
              ? [{ label: "不可撤回", tone: "default" as const }]
              : []),
            ...(d.occurrences && d.occurrences > 1
              ? [{ label: `×${d.occurrences}`, tone: "default" as const }]
              : []),
          ];

          const detailActions = [
            ...(d.sessionId && d.sessionId !== "cli"
              ? [
                  {
                    id: "open_session",
                    label: "跳转原会话",
                    variant: "default" as const,
                    payload: { sessionId: d.sessionId },
                  },
                ]
              : []),
            ...(!isSeen
              ? [
                  {
                    id: "mark_seen",
                    label: "标记已看过",
                    variant: "default" as const,
                    payload: { id: d.id },
                  },
                ]
              : []),
            ...(canReverse
              ? [
                  {
                    id: "withdraw",
                    label: "撤回并让会话重问",
                    variant: "ghost" as const,
                    payload: { id: d.id },
                  },
                ]
              : []),
            ...(canRedeliver
              ? [
                  {
                    id: "redeliver",
                    label: "重试送达",
                    variant: "primary" as const,
                    payload: { id: d.id },
                  },
                ]
              : []),
          ];

          return {
            id: d.id,
            statusIcon:
              canRedeliver
                ? ("paused" as const)
                : ("done" as const),
            statusTone:
              canRedeliver
                ? ("warning" as const)
                : ("success" as const),
            title: d.topic && d.choice ? `${d.topic} → ${d.choice}` : d.summary,
            subtitle: `${path.basename(d.repoRoot)} · ${sessTitle} · ${deciderLabel}`,
            description: d.basis ? `决策依据：${d.basis}` : d.detail,
            badges,
            detailSubtitle: `${path.basename(d.repoRoot)} · ${sessTitle}`,
            detail: detailBlocks,
            ...(detailActions.length > 0 ? { detailActions } : {}),
            actions: [
              ...(!isSeen
                ? [
                    {
                      id: "mark_seen",
                      label: "已看过",
                      variant: "ghost" as const,
                      payload: { id: d.id },
                    },
                  ]
                : []),
              ...(canRedeliver
                ? [
                    {
                      id: "redeliver",
                      label: "重试送达",
                      variant: "default" as const,
                      payload: { id: d.id },
                    },
                  ]
                : []),
            ],
          };
        };

        if (activeTab === "decisions" || activeTab === "all") {
          if (decisions.length === 0 && activeTab === "decisions") {
            blocks.push({
              type: "empty",
              title: q ? "未匹配到相关决策" : "暂无自治决策记录",
              description:
                "无人值守期间符合先例、可安全回退且不触碰生产环境的技术细节会由智能体自行决策并在此留痕。",
            });
          } else if (decisions.length > 0) {
            blocks.push({
              type: "list",
              title: `自行决策 (${decisions.length})`,
              items: decisions.map(buildDecisionItem),
            });
          }
        }

        if (activeTab === "resolved" || activeTab === "all") {
          if (resolvedBlockers.length === 0 && activeTab === "resolved") {
            blocks.push({
              type: "empty",
              title: "暂无已解除历史",
              description: "所有未决阻塞全部解除且退出无人值守后，该仓库台账会自动清理收尾。",
            });
          } else if (resolvedBlockers.length > 0) {
            blocks.push({
              type: "list",
              title: `已解除阻塞 (${resolvedBlockers.length})`,
              items: resolvedBlockers.map((r, idx) => buildBlockerItem(r, idx, true)),
            });
          }
        }

        if (activeTab === "history") {
          if (historyEntries.length === 0) {
            blocks.push({
              type: "empty",
              title: q ? "未匹配到相关历史" : "暂无历史批次记录",
              description: "更早批次的自行决策与已解除阻塞归档于此；未决阻塞始终显示在「待决阻塞」。",
            });
          } else {
            blocks.push({
              type: "list",
              title: `历史批次 (${historyEntries.length})`,
              items: historyEntries.map((e, idx) =>
                e.kind === "decision" ? buildDecisionItem(e) : buildBlockerItem(e, idx, true),
              ),
            });
          }
        }

        return {
          title: "无人值守台账",
          subtitle: "点击任一条目可阅读完整上下文、对比各方案后果并一键拍板交回原会话继续推进",
          filters: {
            searchPlaceholder: "搜索问题、卡点、推荐方案或仓库名…",
            activeTab,
            tabs: [
              { value: "blockers", label: "待决阻塞", count: allBlockers.length },
              { value: "decisions", label: "自治决策", count: allDecisions.length },
              { value: "resolved", label: "已解除", count: allResolved.length },
              { value: "history", label: "历史", count: allHistory.length },
              {
                value: "all",
                label: "全部",
                count: allBlockers.length + allDecisions.length + allResolved.length,
              },
            ],
          },
          headerActions: [
            ...(entries.some((e) => e.kind === "decision" && e.seenAt === undefined)
              ? [
                  {
                    id: "mark_all_seen",
                    label: "全部标为已看过",
                    variant: "default" as const,
                  },
                ]
              : []),
            {
              id: st.globalOn ? "toggle_off" : "toggle_on",
              label: st.globalOn ? "关闭无人值守" : "开启无人值守",
              variant: st.globalOn ? "default" : "primary",
            },
          ],
          blocks,
        };
      },
      onAction: async (
        actionId: string,
        payload?: Readonly<Record<string, unknown>>,
        viewCtx?: PluginViewContext,
      ): Promise<PluginActionResult> => {
        if (actionId === "reverse" || actionId === "reverse_form" || actionId === "withdraw") {
          assertUserOnlyAction(
            viewCtx?.caller,
            viewCtx?.invokerSessionId,
            "改判或撤回代决",
          );
          const id = typeof payload?.id === "string" ? payload.id.trim() : "";
          if (!id) {
            return { ok: false, refresh: false, message: "缺少记录编号", tone: "warning" };
          }
          const withdraw = actionId === "withdraw" || payload?.withdraw === true;
          const choice =
            typeof payload?.choice === "string" && payload.choice.trim()
              ? payload.choice.trim()
              : undefined;
          const note =
            typeof payload?.note === "string" && payload.note.trim()
              ? payload.note.trim()
              : undefined;
          const res = await this.reverseDecision(id, { choice, note, withdraw });
          return {
            ok: res.reversed,
            refresh: true,
            message: res.delivered
              ? withdraw
                ? "已撤回原决定并通知会话重新向你确认"
                : "已记录改判并送回原会话"
              : `已记录改判，但尚未送达会话（${res.deliveryError ?? "可稍后点击重试送达"}）`,
            tone: res.delivered ? "success" : "warning",
            data: res,
          };
        }
        if (actionId === "redeliver") {
          assertUserOnlyAction(
            viewCtx?.caller,
            viewCtx?.invokerSessionId,
            "重试送达改判",
          );
          const id = typeof payload?.id === "string" ? payload.id.trim() : "";
          if (!id) {
            return { ok: false, refresh: false, message: "缺少记录编号", tone: "warning" };
          }
          const res = await this.redeliverDecision(id);
          return {
            ok: res.delivered,
            refresh: true,
            message: res.delivered
              ? "改判已重新送达会话"
              : `重新送达失败：${res.error ?? "请稍后重试"}`,
            tone: res.delivered ? "success" : "warning",
            data: res,
          };
        }
        if (actionId === "mark_seen" || actionId === "mark_all_seen") {
          assertUserOnlyAction(
            viewCtx?.caller,
            viewCtx?.invokerSessionId,
            "标记代决已看过",
          );
          const res =
            actionId === "mark_all_seen"
              ? await this.markDecisionsSeen({ all: true })
              : await this.markDecisionsSeen({
                  ids:
                    typeof payload?.id === "string" && payload.id.trim()
                      ? [payload.id.trim()]
                      : Array.isArray(payload?.ids)
                        ? payload.ids.filter((v): v is string => typeof v === "string")
                        : [],
                });
          return {
            ok: true,
            refresh: true,
            message:
              res.updatedCount > 0
                ? `已将 ${res.updatedCount} 条代决标记为已看过`
                : "没有需要标记的未看代决",
            tone: "success",
            data: res,
          };
        }
        if (actionId === "toggle_on") {
          await this.set({ scope: "all", on: true });
          return {
            ok: true,
            refresh: true,
            message: "已开启无人值守模式",
            tone: "success",
          };
        }
        if (actionId === "toggle_off") {
          const res = await this.set({ scope: "all", on: false });
          return {
            ok: true,
            refresh: true,
            message: `已关闭无人值守（待拍板阻塞 ${res.report?.unresolvedBlockers.length ?? 0} 项）`,
            tone: "default",
          };
        }
        if (actionId === "open_session" && typeof payload?.sessionId === "string") {
          return {
            ok: true,
            refresh: false,
            navigate: { kind: "session", sessionId: payload.sessionId },
          };
        }
        if (actionId === "resume_session" && typeof payload?.sessionId === "string") {
          const res = await this.resumeWithBlockers({
            sessionId: payload.sessionId,
            repoRoot: typeof payload.repoRoot === "string" ? payload.repoRoot : undefined,
          });
          return {
            ok: res.started,
            refresh: true,
            message: res.started
              ? "已将恢复指令发送至会话，请在会话表单中确认"
              : "目标会话当前正在运行或不可用",
            tone: res.started ? "success" : "warning",
          };
        }
        if (actionId === "resolve_form" && typeof payload?.id === "string") {
          const choice =
            typeof payload.choice === "string" && payload.choice.trim()
              ? payload.choice.trim()
              : undefined;
          const note =
            typeof payload.note === "string" && payload.note.trim()
              ? payload.note.trim()
              : undefined;
          const resumeSession = payload.resumeSession === true;
          const res = await this.resolveBlocker(payload.id, {
            choice,
            note,
            resumeSession,
          });
          return {
            ok: res.resolved,
            refresh: true,
            message: res.resumedSession
              ? "已记录拍板决定并通知原会话继续执行"
              : res.clearedRepo
                ? "已解决最后一项阻塞并自动清理该仓库台账"
                : "已标记阻塞为已解决",
            tone: "success",
          };
        }
        if (actionId === "bulk_resolve" && Array.isArray(payload?.ids)) {
          let count = 0;
          for (const rawId of payload.ids) {
            if (typeof rawId === "string") {
              const r = await this.resolveBlocker(rawId);
              if (r.resolved) count += 1;
            }
          }
          return {
            ok: count > 0,
            refresh: true,
            message: `已批量解决 ${count} 项阻塞`,
            tone: "success",
          };
        }
        if (actionId === "resolve" && typeof payload?.id === "string") {
          const res = await this.resolveBlocker(payload.id, {
            choice: typeof payload.choice === "string" ? payload.choice : undefined,
            note: typeof payload.note === "string" ? payload.note : undefined,
            resumeSession: payload.resumeSession === true,
          });
          return {
            ok: res.resolved,
            refresh: true,
            message: res.resumedSession
              ? "已记录决定并通知原会话按恢复步骤继续执行"
              : res.clearedRepo
                ? "已解决最后一项阻塞并清理该仓库台账"
                : "已标记阻塞为已解决",
            tone: "success",
          };
        }
        return { ok: false, refresh: false };
      },
    };
    this.kernel.contributions.add(UI_PAGE_CONTRIBUTION_POINT, page, "core");
  }

  dispose(): void {
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
  }
}

const HARD_GATE_QUESTION_MAX = 120;

function redactLedgerEntry(entry: UnattendedLedgerEntry): UnattendedLedgerEntry {
  if (entry.kind !== "blocker" && entry.kind !== "decision") {
    return entry;
  }
  const summary = redactHardGateText(entry.summary);
  const detail =
    entry.detail !== undefined ? redactHardGateText(entry.detail) : undefined;
  const question =
    entry.question !== undefined ? redactHardGateText(entry.question) : undefined;
  const scene =
    entry.scene !== undefined ? redactHardGateText(entry.scene) : undefined;
  const choice =
    entry.choice !== undefined ? redactHardGateText(entry.choice) : undefined;
  const basis =
    entry.basis !== undefined ? redactHardGateText(entry.basis) : undefined;
  if (
    summary === entry.summary &&
    detail === entry.detail &&
    question === entry.question &&
    scene === entry.scene &&
    choice === entry.choice &&
    basis === entry.basis
  ) {
    return entry;
  }
  return {
    ...entry,
    summary,
    ...(detail !== undefined ? { detail } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(scene !== undefined ? { scene } : {}),
    ...(choice !== undefined ? { choice } : {}),
    ...(basis !== undefined ? { basis } : {}),
  };
}

/** Blocker card question: show the concrete redacted command/path, not just the tool name. */
function describeHardGateQuestion(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  reason: string | undefined,
): string {
  const raw = [
    input.command,
    input.CommandLine,
    input.path,
    input.Path,
    input.file_path,
    input.TargetFile,
    input.url,
  ].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  const target = raw ? redactHardGateText(raw).replace(/\s+/g, " ").trim() : undefined;
  const shown =
    target && target.length > HARD_GATE_QUESTION_MAX
      ? `${target.slice(0, HARD_GATE_QUESTION_MAX)}…`
      : target;
  const base = shown ? `是否放行「${toolName}」：${shown}？` : `是否放行「${toolName}」？`;
  return reason ? `${base}（${reason}）` : base;
}
