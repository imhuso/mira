import * as path from "node:path";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { AutomationRecord, Store } from "@mira/store-api";
import {
  classifyAgentsAttention,
  indexAttentionAlerts,
  isUserAttention,
  type AgentAttentionReason,
  type AttentionAction,
  type AttentionAlertLike,
  type ApprovalEffects,
  type AttentionChangedPayload,
  type AttentionItem,
  type AttentionKind,
} from "@mira/ui-api";
import type { AgentService } from "../agent-service.ts";
import {
  type AutomationService,
  isSourcePollHealthyRecoveryRun,
  isSourcePollStageFailure,
  isTransientSourcePollFailure,
} from "../automation-service.ts";
import { AppError } from "../errors.ts";
import { createScopedTranslator } from "../i18n/index.ts";
import attentionEn from "../locales/en/attention.json";
import attentionZhCn from "../locales/zh-CN/attention.json";
import {
  computeProjectStorageId,
  type MiraConfigStore,
  resolveCanonicalProjectRoot,
} from "../mira-config.ts";
import type {
  NotificationService,
} from "../notification-service.ts";
import type { PendingApprovalRecord, SessionService, SessionSummary } from "../session-service.ts";
import type { PendingAskView } from "../tools/ask-tool.ts";
import {
  redactHardGateText,
  type UnattendedService,
} from "../unattended-service.ts";

export const ATTENTION_SERVICE_NAME = "attention";
export const ATTENTION_CHANGED_TOPIC = "attention.changed";
const DISMISSED_KV_KEY = "attention:dismissed_v1";

/** Informational kinds safe to dismiss in bulk; approvals/asks/blockers/outcomes stay one-by-one. */
export type BatchDismissKind = "failed" | "automation-error" | "alert";
const BATCH_DISMISS_KINDS: Record<BatchDismissKind, true> = {
  failed: true,
  "automation-error": true,
  alert: true,
};
export function isBatchDismissKind(kind: string): kind is BatchDismissKind {
  return Object.hasOwn(BATCH_DISMISS_KINDS, kind);
}

const HIGH_RISK_COMMAND_RE =
  /\b(rm\s+-[a-zA-Z]*r[a-zA-Z]*f|git\s+push\b[^\n]*(--force|-f\b)|git\s+reset\s+--hard|DROP\s+(DATABASE|SCHEMA|TABLE)|mkfs|dd\s+if=|sudo\s+)/i;

interface AskServiceLookup {
  listPending(sessionId?: string): readonly PendingAskView[];
}

export type ExternalAttentionProvider = () =>
  | readonly AttentionItem[]
  | Promise<readonly AttentionItem[]>;

export interface AttentionServiceDeps {
  readonly kernel: Kernel;
  readonly sessions: SessionService;
  readonly agents: AgentService;
  readonly automations: AutomationService;
  readonly unattended: UnattendedService;
}

function summarizeApprovalDetail(rec: PendingApprovalRecord): {
  readonly summary: string;
  readonly detail?: string;
  readonly riskLevel: "low" | "medium" | "high";
} {
  let text = rec.action;
  let detailStr: string | undefined;
  let highRisk = false;

  if (typeof rec.detail === "string" && rec.detail.trim()) {
    detailStr = rec.detail.trim();
    text = detailStr;
  } else if (rec.detail && typeof rec.detail === "object") {
    const obj = rec.detail as Record<string, unknown>;
    if (
      obj.dangerFloor === true ||
      obj.severity === "critical" ||
      obj.severity === "high" ||
      typeof obj.ruleId === "string"
    ) {
      highRisk = true;
    }
    const cmd =
      typeof obj.command === "string"
        ? obj.command
        : typeof obj.path === "string"
          ? obj.path
          : typeof obj.summary === "string"
            ? obj.summary
            : typeof obj.reason === "string"
              ? obj.reason
              : undefined;
    if (cmd?.trim()) {
      text = cmd.trim();
    }
    try {
      detailStr = JSON.stringify(rec.detail, (key, value) =>
        key === "approvalGrant" || key === "approvalNoteDropped" ? undefined : value,
      );
    } catch {
      detailStr = undefined;
    }
  }

  if (!highRisk && HIGH_RISK_COMMAND_RE.test(text)) {
    highRisk = true;
  }

  const singleLine = text.replace(/\s+/g, " ").trim();
  const summary =
    singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
  return {
    summary: summary || rec.action,
    ...(detailStr ? { detail: detailStr } : {}),
    riskLevel: highRisk ? "high" : "low",
  };
}

const PROJECT_META_CACHE_LIMIT = 512;
const projectMetaCache = new Map<
  string,
  {
    readonly projectId?: string;
    readonly projectName?: string;
    readonly cwd?: string;
  }
>();

function deriveProjectMeta(cwd: string | undefined): {
  readonly projectId?: string;
  readonly projectName?: string;
  readonly cwd?: string;
} {
  if (!cwd || !cwd.trim()) return {};
  const trimmed = cwd.trim();
  const cached = projectMetaCache.get(trimmed);
  if (cached) {
    return cached;
  }
  let resolved: {
    readonly projectId?: string;
    readonly projectName?: string;
    readonly cwd?: string;
  };
  try {
    const root = resolveCanonicalProjectRoot(trimmed);
    resolved = {
      projectId: computeProjectStorageId(root),
      projectName: path.basename(root) || trimmed,
      cwd: trimmed,
    };
  } catch {
    resolved = {
      projectName: path.basename(trimmed) || trimmed,
      cwd: trimmed,
    };
  }
  if (projectMetaCache.size >= PROJECT_META_CACHE_LIMIT) {
    const oldestKey = projectMetaCache.keys().next().value;
    if (oldestKey !== undefined) {
      projectMetaCache.delete(oldestKey);
    }
  }
  projectMetaCache.set(trimmed, resolved);
  return resolved;
}

const ATTENTION_CATALOGS = { en: attentionEn, "zh-CN": attentionZhCn };
type AttentionTranslator = ReturnType<
  typeof createScopedTranslator<typeof attentionEn>
>;

function buildAgentAttentionPresentation(
  agent: {
    readonly id: string;
    readonly name: string;
    readonly role: string;
  },
  reason: Exclude<AgentAttentionReason, "approval">,
  t: AttentionTranslator,
): {
  readonly title: string;
  readonly summary: string;
  readonly actions: readonly AttentionAction[];
} {
  const who = `${agent.name} (${agent.role})`;
  switch (reason) {
    case "failed_capability":
      return {
        title: t("agent.failedCapability.title", { who }),
        summary: t("agent.failedCapability.summary"),
        actions: [
          {
            id: "tell_lead",
            label: t("actions.tellLead"),
            command: "agents.tellLead",
            params: { id: agent.id },
            primary: true,
          },
          {
            id: "dismiss",
            label: t("actions.dismiss"),
            command: "agents.dismiss",
            params: { id: agent.id },
          },
        ],
      };
    case "failed":
      return {
        title: t("agent.failed.title", { who }),
        summary: t("agent.failed.summary"),
        actions: [
          {
            id: "redispatch",
            label: t("actions.redispatch"),
            command: "agents.redispatch",
            params: { id: agent.id },
            primary: true,
          },
          {
            id: "dismiss",
            label: t("actions.dismiss"),
            command: "agents.dismiss",
            params: { id: agent.id },
          },
        ],
      };
    case "conflict":
      return {
        title: t("agent.conflict.title", { who }),
        summary: t("agent.conflict.summary"),
        actions: [
          {
            id: "tell_lead",
            label: t("actions.tellLead"),
            command: "agents.tellLead",
            params: { id: agent.id },
            primary: true,
          },
          {
            id: "discard_isolation",
            label: t("actions.discardChanges"),
            command: "agents.isolation",
            params: { id: agent.id, action: "discard" },
            destructive: true,
          },
        ],
      };
    case "unmerged":
      return {
        title: t("agent.unmerged.title", { who }),
        summary: t("agent.unmerged.summary"),
        actions: [
          {
            id: "apply_isolation",
            label: t("actions.mergeChanges"),
            command: "agents.isolation",
            params: { id: agent.id, action: "apply" },
            primary: true,
          },
          {
            id: "discard_isolation",
            label: t("actions.discardChanges"),
            command: "agents.isolation",
            params: { id: agent.id, action: "discard" },
            destructive: true,
          },
        ],
      };
    case "stalled":
      return {
        title: t("agent.stalled.title", { who }),
        summary: t("agent.stalled.summary"),
        actions: [
          {
            id: "stop",
            label: t("actions.stopSubagent"),
            command: "agents.stop",
            params: { id: agent.id },
            destructive: true,
          },
        ],
      };
    case "hard_cap":
      return {
        title: t("agent.hardCap.title", { who }),
        summary: t("agent.hardCap.summary"),
        actions: [
          {
            id: "tell_lead",
            label: t("actions.tellLead"),
            command: "agents.tellLead",
            params: { id: agent.id },
            primary: true,
          },
          {
            id: "stop",
            label: t("actions.stopSubagent"),
            command: "agents.stop",
            params: { id: agent.id },
            destructive: true,
          },
        ],
      };
  }
}

function itemFingerprint(item: AttentionItem): string {
  return JSON.stringify({
    kind: item.kind,
    title: item.title,
    summary: item.summary,
    detail: item.detail,
    needsDecision: item.needsDecision,
    card: item.card,
    riskLevel: item.riskLevel,
    actions: item.actions.map((a) => ({
      id: a.id,
      label: a.label,
      command: a.command,
    })),
  });
}

export class AttentionService {
  private readonly deps: AttentionServiceDeps;
  private readonly externalProviders = new Set<ExternalAttentionProvider>();
  private readonly dismissedStamps = new Map<string, number>();
  private readonly unsubs: Unsubscribe[] = [];
  private previousItems = new Map<string, { item: AttentionItem; fp: string }>();
  private cachedBlockers: Awaited<ReturnType<UnattendedService["listBlockers"]>> | null =
    null;
  private blockersCacheDirty = true;
  private readonly cachedAutomationRuns = new Map<
    string,
    {
      readonly stamp: string;
      readonly runs: readonly import("@mira/store-api").AutomationRunRecord[];
    }
  >();
  private hydratedDismissals = false;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private leadOwnedParentIds = new Set<string>();
  private userAgentParentIds = new Set<string>();
  private readonly lastActivityStateBySession = new Map<string, string>();

  constructor(deps: AttentionServiceDeps) {
    this.deps = deps;
    this.subscribeSourceEvents();
  }

  private getStore(): Store | undefined {
    return this.deps.kernel.services.tryGet<Store>("store");
  }

  registerProvider(provider: ExternalAttentionProvider): Unsubscribe {
    this.externalProviders.add(provider);
    this.scheduleRefresh();
    return () => {
      this.externalProviders.delete(provider);
      this.scheduleRefresh();
    };
  }

  /** Triggers an incremental diff check and emits `attention.changed` if anything changed. */
  notifyChanged(): void {
    this.scheduleRefresh();
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydratedDismissals) return;
    this.hydratedDismissals = true;
    const store = this.getStore();
    if (!store) return;
    const saved = await store.kv.get<Record<string, number>>(DISMISSED_KV_KEY);
    if (saved && typeof saved === "object") {
      for (const [k, v] of Object.entries(saved)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          this.dismissedStamps.set(k, v);
        }
      }
    }
  }

  private async persistDismissals(): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    const obj: Record<string, number> = {};
    for (const [k, v] of this.dismissedStamps) {
      obj[k] = v;
    }
    await store.kv.set(DISMISSED_KV_KEY, obj);
  }

  private createTranslator() {
    return createScopedTranslator(
      ATTENTION_CATALOGS,
      this.deps.kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );
  }

  private isDismissed(id: string, itemTimestamp: number): boolean {
    const stamp = this.dismissedStamps.get(id);
    if (stamp === undefined) return false;
    return stamp >= itemTimestamp;
  }

  async list(options?: {
    readonly kind?: AttentionKind;
    readonly sessionId?: string;
    readonly projectId?: string;
  }): Promise<readonly AttentionItem[]> {
    await this.ensureHydrated();
    const all = await this.collectAll();
    return all.filter((item) => {
      if (options?.kind && item.kind !== options.kind) return false;
      if (options?.sessionId && item.sessionId !== options.sessionId) return false;
      if (options?.projectId && item.projectId !== options.projectId) return false;
      return true;
    });
  }

  async dismiss(
    id: string,
    onExternalDismiss?: (id: string) => Promise<boolean> | boolean,
  ): Promise<{ readonly ok: boolean; readonly id: string }> {
    await this.ensureHydrated();
    const trimmed = id.trim();
    if (!trimmed) {
      throw new AppError("ATTENTION_NOT_FOUND", -32602, "Attention item ID is required.");
    }

    if (
      trimmed.startsWith("approval:") ||
      trimmed.startsWith("ask:") ||
      trimmed.startsWith("blocker:")
    ) {
      throw new AppError(
        "ATTENTION_NOT_DISMISSIBLE",
        -32044,
        `Blocking attention item "${trimmed}" cannot be dismissed without resolving it.`,
        { id: trimmed },
      );
    }

    if (trimmed.startsWith("agent-attention:")) {
      const agentId = trimmed.slice("agent-attention:".length);
      await this.deps.agents.dismiss({ id: agentId });
      await this.refreshAndEmit();
      return { ok: true, id: trimmed };
    }

    if (onExternalDismiss && (await onExternalDismiss(trimmed))) {
      await this.refreshAndEmit();
      return { ok: true, id: trimmed };
    }

    const current = await this.collectAll();
    const match = current.find((i) => i.id === trimmed);
    const stamp = Math.max(Date.now(), match?.createdAt ?? 0);
    this.dismissedStamps.set(trimmed, stamp);
    await this.persistDismissals();
    await this.refreshAndEmit();
    return { ok: true, id: trimmed };
  }

  /**
   * Batch-dismisses informational items (failed sessions, automation errors) by kind or ids.
   * Blocking kinds are never touched; returns the dismissed ids so `restore` can undo.
   */
  async dismissMany(options: {
    readonly kind?: BatchDismissKind;
    readonly ids?: readonly string[];
  }): Promise<{ readonly dismissedIds: readonly string[] }> {
    await this.ensureHydrated();
    const wantedIds = options.ids ? new Set(options.ids) : null;
    const now = Date.now();
    const dismissedIds: string[] = [];
    for (const item of await this.collectAll()) {
      if (!isBatchDismissKind(item.kind)) continue;
      if (options.kind && item.kind !== options.kind) continue;
      if (wantedIds && !wantedIds.has(item.id)) continue;
      this.dismissedStamps.set(item.id, Math.max(now, item.createdAt));
      dismissedIds.push(item.id);
    }
    if (dismissedIds.length > 0) {
      await this.persistDismissals();
      await this.refreshAndEmit();
    }
    return { dismissedIds };
  }

  /** Undoes `dismiss`/`dismissMany` for the given ids; items reappear if still current. */
  async restore(ids: readonly string[]): Promise<{ readonly restoredIds: readonly string[] }> {
    await this.ensureHydrated();
    const restoredIds = ids.filter((id) => this.dismissedStamps.delete(id));
    if (restoredIds.length > 0) {
      await this.persistDismissals();
      await this.refreshAndEmit();
    }
    return { restoredIds };
  }

  private hasAnyItemForSession(sessionId: string): boolean {
    if (
      this.previousItems.has(`outcome:${sessionId}`) ||
      this.previousItems.has(`failed:${sessionId}`) ||
      this.userAgentParentIds.has(sessionId)
    ) {
      return true;
    }
    for (const entry of this.previousItems.values()) {
      if (entry.item.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  private async collectAll(options?: {
    readonly useEventCache?: boolean;
  }): Promise<readonly AttentionItem[]> {
    const useEventCache = options?.useEventCache === true;
    const items: AttentionItem[] = [];

    type AttentionSessionMeta = {
      readonly id: string;
      readonly title?: string;
      readonly cwd: string;
      readonly projectCwd?: string;
      readonly archived?: boolean;
      readonly parentSessionId?: string;
      readonly status: SessionSummary["status"];
      readonly activity?: SessionSummary["activity"];
      readonly outcome?: SessionSummary["outcome"];
      readonly lastError?: string;
      readonly interrupted?: SessionSummary["interrupted"];
      readonly lastActiveAt?: number;
      readonly createdAt: number;
      readonly metadata?: SessionSummary["metadata"];
      readonly stallInfo?: {
        readonly stalledAt: number;
        readonly minutes?: number;
        readonly toolName?: string;
      };
    };

    const fastSessions = this.deps.sessions as SessionService & {
      getAttentionSessionMeta?: (id: string) => AttentionSessionMeta | undefined;
      listAttentionSessionCandidates?: () => readonly AttentionSessionMeta[];
      getSessionVisibilityFast?: (
        id: string,
      ) => { readonly hidden: boolean; readonly parentSessionId?: string } | undefined;
    };

    let fallbackSessionsById: Map<string, AttentionSessionMeta> | null = null;
    const ensureFallbackMap = (): Map<string, AttentionSessionMeta> => {
      if (!fallbackSessionsById) {
        fallbackSessionsById = new Map<string, AttentionSessionMeta>();
        for (const s of this.deps.sessions.listSessions({ includeArchived: true })) {
          fallbackSessionsById.set(s.id, s);
        }
      }
      return fallbackSessionsById;
    };

    const sessionMetaMemo = new Map<string, AttentionSessionMeta | undefined>();
    const getSessionMeta = (
      sessionId: string | undefined,
    ): AttentionSessionMeta | undefined => {
      if (!sessionId) return undefined;
      if (sessionMetaMemo.has(sessionId)) {
        return sessionMetaMemo.get(sessionId);
      }
      const resolved =
        typeof fastSessions.getAttentionSessionMeta === "function"
          ? fastSessions.getAttentionSessionMeta(sessionId)
          : ensureFallbackMap().get(sessionId);
      sessionMetaMemo.set(sessionId, resolved);
      return resolved;
    };

    const candidateSessions: readonly AttentionSessionMeta[] =
      typeof fastSessions.listAttentionSessionCandidates === "function"
        ? fastSessions.listAttentionSessionCandidates()
        : [...ensureFallbackMap().values()];

    const isSessionArchivedOrDisposed = (sessionId: string | undefined): boolean => {
      if (!sessionId) return false;
      if (typeof fastSessions.getSessionVisibilityFast === "function") {
        const vis = fastSessions.getSessionVisibilityFast(sessionId);
        return Boolean(vis?.hidden);
      }
      const session = getSessionMeta(sessionId);
      return Boolean(session && (session.archived || session.status === "disposed"));
    };

    // 1. Pending tool approvals
    for (const rec of this.deps.sessions.listPendingApprovals()) {
      if (isSessionArchivedOrDisposed(rec.sessionId)) {
        continue;
      }
      const session = getSessionMeta(rec.sessionId);
      const proj = deriveProjectMeta(session?.projectCwd ?? session?.cwd);
      const parsed = summarizeApprovalDetail(rec);
      const sessionLabel = session?.title || rec.sessionId.slice(0, 8);
      items.push({
        id: `approval:${rec.sessionId}:${rec.id}`,
        kind: "approval",
        sessionId: rec.sessionId,
        ...(session?.title ? { sessionTitle: session.title } : {}),
        ...proj,
        sourceId: String(rec.id),
        title: `待审批 · ${rec.action} (${sessionLabel})`,
        summary: parsed.summary,
        ...(parsed.detail ? { detail: parsed.detail } : {}),
        subject: rec.action,
        riskLevel: parsed.riskLevel,
        createdAt: rec.createdAt,
        actions: [
          {
            id: "allow_once",
            label: "允许一次",
            command: "session.respond",
            params: {
              sessionId: rec.sessionId,
              requestId: rec.id,
              kind: "allow",
              scope: "once",
            },
            primary: true,
          },
          // Offered only where a session grant differs from allowing once.
          ...((rec.detail as ApprovalEffects | undefined)?.approvalGrant
            ? []
            : [
                {
                  id: "allow_session",
                  label: "本会话允许",
                  command: "session.respond",
                  params: {
                    sessionId: rec.sessionId,
                    requestId: rec.id,
                    kind: "allow",
                    scope: "session",
                  },
                },
              ]),
          {
            id: "deny",
            label: "拒绝",
            command: "session.respond",
            params: {
              sessionId: rec.sessionId,
              requestId: rec.id,
              kind: "deny",
            },
            destructive: true,
          },
        ],
      });
    }

    // 2. Pending interactive ask forms
    const askManager = this.deps.kernel.services.tryGet<AskServiceLookup>("asks");
    if (askManager) {
      for (const ask of askManager.listPending()) {
        if (isSessionArchivedOrDisposed(ask.sessionId)) {
          continue;
        }
        const session = getSessionMeta(ask.sessionId);
        const proj = deriveProjectMeta(session?.projectCwd ?? session?.cwd);
        const firstField = ask.fields[0];
        const actions: AttentionAction[] = [];
        if (
          ask.fields.length === 1 &&
          firstField &&
          (firstField.type === "single" || firstField.type === "cards") &&
          firstField.options &&
          firstField.options.length > 0
        ) {
          for (const [idx, opt] of firstField.options.slice(0, 4).entries()) {
            actions.push({
              id: `opt_${idx}`,
              label: opt.label,
              command: "session.answer",
              params: {
                sessionId: ask.sessionId,
                askId: ask.askId,
                answers: { [firstField.name]: opt.value },
              },
              ...((
                firstField.defaultValue !== undefined
                  ? opt.value === firstField.defaultValue
                  : idx === 0
              )
                ? { primary: true }
                : {}),
            });
          }
        }
        actions.push({
          id: "cancel",
          label: "取消提问",
          command: "session.answer",
          params: {
            sessionId: ask.sessionId,
            askId: ask.askId,
            cancelled: true,
          },
          destructive: true,
        });

        items.push({
          id: `ask:${ask.sessionId}:${ask.askId}`,
          kind: "ask",
          sessionId: ask.sessionId,
          ...(session?.title ? { sessionTitle: session.title } : {}),
          ...proj,
          sourceId: ask.askId,
          title: ask.title?.trim() || `待回答 · ${session?.title || ask.sessionId.slice(0, 8)}`,
          summary:
            ask.description?.trim() ||
            firstField?.label ||
            "需要你的选择或输入以继续执行",
          ...((ask.title?.trim() || firstField?.label)
            ? { subject: ask.title?.trim() || firstField?.label }
            : {}),
          createdAt: ask.createdAt,
          actions,
        });
      }
    }

    // 2b. Sessions stopped as needs_user/blocked without a pending choice card.
    // Outcomes that carry options are surfaced only through their ask above.
    const pendingAskSessions = new Set(
      (askManager?.listPending() ?? []).map((a) => a.sessionId),
    );
    const t = this.createTranslator();
    for (const session of candidateSessions) {
      const outcome = session.outcome;
      if (
        !outcome ||
        (outcome.state !== "needs_user" && outcome.state !== "blocked") ||
        session.archived ||
        session.parentSessionId ||
        session.status === "disposed" ||
        session.status === "running" ||
        pendingAskSessions.has(session.id)
      ) {
        continue;
      }
      const id = `outcome:${session.id}`;
      if (this.isDismissed(id, outcome.updatedAt)) continue;
      const proj = deriveProjectMeta(session.projectCwd ?? session.cwd);
      const label = session.title || session.id.slice(0, 8);
      const stateLabel =
        outcome.state === "blocked" ? t("outcome.blocked") : t("outcome.needsUser");
      items.push({
        id,
        kind: "outcome",
        sessionId: session.id,
        ...(session.title ? { sessionTitle: session.title } : {}),
        ...proj,
        sourceId: session.id,
        title: `${stateLabel} · ${label}`,
        summary: outcome.summary,
        ...(outcome.userTodo?.length ? { detail: outcome.userTodo.join("\n") } : {}),
        createdAt: outcome.updatedAt,
        actions: [
          {
            id: "continue",
            label: t("actions.continue"),
            command: "session.continue",
            params: { sessionId: session.id, force: true },
            primary: true,
          },
          {
            id: "archive",
            label: t("actions.archive"),
            command: "session.archive",
            params: { sessionId: session.id },
          },
        ],
      });
    }

    // 3. Unresolved unattended blockers
    let blockers: Awaited<ReturnType<UnattendedService["listBlockers"]>>;
    if (useEventCache && !this.blockersCacheDirty && this.cachedBlockers !== null) {
      blockers = this.cachedBlockers;
    } else {
      blockers = await this.deps.unattended.listBlockers({
        includeResolved: false,
      });
      this.cachedBlockers = blockers;
      this.blockersCacheDirty = false;
    }
    for (const blocker of blockers) {
      if (isSessionArchivedOrDisposed(blocker.sessionId)) {
        continue;
      }
      const session = getSessionMeta(blocker.sessionId);
      const proj = deriveProjectMeta(blocker.repoRoot || session?.projectCwd || session?.cwd);
      const actions: AttentionAction[] = [];
      const isHardGate = Boolean(blocker.topic?.startsWith("hard-gate:"));
      if (blocker.options && blocker.options.length > 0) {
        for (const [idx, opt] of blocker.options.slice(0, 4).entries()) {
          actions.push({
            id: `choice_${idx}`,
            label: opt.label,
            command: "unattended.resolve",
            params: {
              id: blocker.id,
              choice: opt.label,
              sessionId: blocker.sessionId,
              repoRoot: blocker.repoRoot,
              resumeSession: true,
            },
            ...(blocker.recommend === opt.label || (idx === 0 && !blocker.recommend)
              ? { primary: true }
              : {}),
          });
        }
      }
      // Hard-gate blockers expose only their explicit binary options (维持禁止 / 放行一次),
      // without an ambiguous "标记已解决" fallback button.
      if (!isHardGate || actions.length === 0) {
        actions.push({
          id: "resolve",
          label: "标记已解决",
          command: "unattended.resolve",
          params: {
            id: blocker.id,
            sessionId: blocker.sessionId,
            repoRoot: blocker.repoRoot,
          },
          ...(actions.length === 0 ? { primary: true } : {}),
        });
      }

      items.push({
        id: `blocker:${blocker.id}`,
        kind: "unattended-blocker",
        sessionId: blocker.sessionId,
        ...(session?.title ? { sessionTitle: session.title } : {}),
        ...proj,
        sourceId: blocker.code ?? blocker.id,
        title: `无人值守阻塞${blocker.code ? ` · ${blocker.code}` : ""}`,
        summary: redactHardGateText(blocker.question ?? blocker.summary),
        ...(blocker.detail ? { detail: redactHardGateText(blocker.detail) } : {}),
        createdAt: blocker.createdAt,
        actions,
      });
    }

    const automationsById = new Map<string, AutomationRecord>();
    for (const auto of this.deps.automations.list()) {
      automationsById.set(auto.id, auto);
    }

    // 4. Failed main sessions
    for (const session of candidateSessions) {
      if (
        session.archived ||
        session.parentSessionId ||
        session.status === "disposed" ||
        session.status === "running"
      ) {
        continue;
      }
      const sessionAutoId =
        typeof session.metadata?.automationId === "string"
          ? session.metadata.automationId.trim()
          : "";
      if (sessionAutoId && automationsById.has(sessionAutoId)) {
        // Automation failures are deduplicated per automation under `automation-error:<id>`
        // and cleared when that automation's next run succeeds.
        continue;
      }
      const isFailed =
        session.status === "error" ||
        (Boolean(session.lastError) && !session.interrupted);
      if (!isFailed) continue;

      const id = `failed:${session.id}`;
      const stamp = session.lastActiveAt ?? session.createdAt;
      if (this.isDismissed(id, stamp)) continue;

      const proj = deriveProjectMeta(session.projectCwd ?? session.cwd);
      items.push({
        id,
        kind: "failed",
        sessionId: session.id,
        ...(session.title ? { sessionTitle: session.title } : {}),
        ...proj,
        sourceId: session.id,
        title: `会话失败 · ${session.title || session.id.slice(0, 8)}`,
        summary: session.lastError || session.outcome?.summary || "会话回合执行异常",
        createdAt: stamp,
        actions: [
          {
            id: "retry",
            label: "继续重试",
            command: "session.prompt",
            params: { sessionId: session.id, input: "." },
            primary: true,
          },
          {
            id: "dismiss",
            label: "忽略",
            command: "attention.dismiss",
            params: { id },
          },
        ],
      });
    }

    // 4b. Stalled main sessions (active & running; never stopped automatically)
    for (const session of candidateSessions) {
      if (
        session.archived ||
        session.parentSessionId ||
        session.status !== "running" ||
        session.activity?.state !== "stalled"
      ) {
        continue;
      }
      const stalledAt = session.stallInfo?.stalledAt ?? session.activity.since;
      const id = `stalled:${session.id}:${stalledAt}`;
      if (this.isDismissed(id, stalledAt)) continue;

      const proj = deriveProjectMeta(session.projectCwd ?? session.cwd);
      const label = session.title || session.id.slice(0, 8);
      const minutes = session.stallInfo?.minutes;
      const toolName = session.stallInfo?.toolName?.trim() || undefined;
      const summary =
        minutes !== undefined && toolName
          ? t("stalled.summaryWithTool", { minutes, tool: toolName })
          : minutes !== undefined
            ? t("stalled.summary", { minutes })
            : session.activity.detail || t("stalled.summaryFallback");
      const detailObj =
        minutes !== undefined || toolName
          ? {
              ...(minutes !== undefined ? { minutes } : {}),
              ...(toolName ? { toolName } : {}),
            }
          : undefined;
      items.push({
        id,
        kind: "stalled",
        sessionId: session.id,
        ...(session.title ? { sessionTitle: session.title } : {}),
        ...proj,
        sourceId: session.id,
        title: t("stalled.title", { who: label }),
        summary,
        ...(detailObj ? { detail: JSON.stringify(detailObj) } : {}),
        ...(toolName ? { subject: toolName } : {}),
        createdAt: stalledAt,
        actions: [
          {
            id: "stop",
            label: t("actions.stopTurn"),
            command: "session.abort",
            params: { sessionId: session.id },
            destructive: true,
          },
          {
            id: "dismiss",
            label: t("actions.dismiss"),
            command: "attention.dismiss",
            params: { id },
          },
        ],
      });
    }

    // 5. Automation errors (keep only latest per automation; clear on next success)
    for (const auto of automationsById.values()) {
      const hasFailure =
        auto.state.pausedReason === "failures" ||
        auto.state.consecutiveFailures > 0;
      if (!hasFailure) continue;

      const runCacheStamp = `${auto.updatedAt}:${auto.state.lastRunId ?? ""}:${auto.state.consecutiveFailures}:${auto.state.pausedReason ?? ""}:${auto.enabled}`;
      const cachedRuns = useEventCache
        ? this.cachedAutomationRuns.get(auto.id)
        : undefined;
      const recentRuns =
        cachedRuns && cachedRuns.stamp === runCacheStamp
          ? cachedRuns.runs
          : // Frequent `skipped` runs (e.g. no_items polls) can bury the failing run; read
            // the full retained history (MAX_RUNS_PER_AUTOMATION) so its error is found.
            await this.deps.automations.listRuns(auto.id, { limit: 200 });
      this.cachedAutomationRuns.set(auto.id, {
        stamp: runCacheStamp,
        runs: recentRuns,
      });
      const latestTerminalRun = recentRuns.find(
        (r) => r.status === "ok" || r.status === "error" || r.status === "timeout",
      );
      if (latestTerminalRun?.status === "ok") {
        continue;
      }
      const latestFailedRun =
        latestTerminalRun ??
        recentRuns.find((r) => r.status === "error" || r.status === "timeout");
      if (auto.state.pausedReason !== "failures" && isSourcePollStageFailure(auto, latestFailedRun)) {
        const failedIdx = latestFailedRun ? recentRuns.indexOf(latestFailedRun) : -1;
        // A later healthy source poll (no_items / active_sessions_full) or an active
        // run that already fetched items proves polling recovered: clear the stale error.
        if (
          failedIdx > 0 &&
          recentRuns.slice(0, failedIdx).some(isSourcePollHealthyRecoveryRun)
        ) {
          continue;
        }
        // Single transient scheduled poll timeout/network hiccup: let the next tick retry
        // before surfacing an inbox item (require >= 2 consecutive failures or auto-pause).
        if (
          auto.state.consecutiveFailures < 2 &&
          isTransientSourcePollFailure(auto, latestFailedRun)
        ) {
          continue;
        }
      }
      // Linked sessions archived/disposed → the failure travels with them (hidden on
      // archive, back on unarchive), same as approvals/asks/outcomes.
      const linkedSessionIds = latestFailedRun?.sessionIds ?? [];
      if (
        linkedSessionIds.length > 0 &&
        linkedSessionIds.every((sid) => isSessionArchivedOrDisposed(sid))
      ) {
        continue;
      }
      const stamp =
        latestFailedRun?.finishedAt ??
        latestFailedRun?.startedAt ??
        auto.updatedAt;
      // The run timed out/failed, but every linked session later reported a non-blocking
      // conclusion on its own: the work recovered, nothing is left for the user.
      if (
        linkedSessionIds.length > 0 &&
        linkedSessionIds.every((sid) => {
          const outcome = getSessionMeta(sid)?.outcome;
          return Boolean(
            outcome &&
              outcome.updatedAt > stamp &&
              outcome.state !== "needs_user" &&
              outcome.state !== "blocked",
          );
        })
      ) {
        continue;
      }
      const id = `automation-error:${auto.id}`;
      if (this.isDismissed(id, stamp)) continue;
      const proj =
        auto.scope.kind === "project"
          ? deriveProjectMeta(auto.scope.cwd)
          : {};
      const actions: AttentionAction[] = [];
      if (auto.state.pausedReason === "failures" || !auto.enabled) {
        actions.push({
          id: "enable",
          label: "重新启用",
          command: "automation.enable",
          params: { id: auto.id, origin: "attention" },
          primary: true,
        });
      }
      actions.push({
        id: "run_now",
        label: "立即运行",
        command: "automation.run",
        params: { id: auto.id },
        ...(actions.length === 0 ? { primary: true } : {}),
      });
      actions.push({
        id: "dismiss",
        label: "忽略",
        command: "attention.dismiss",
        params: { id },
      });

      items.push({
        id,
        kind: "automation-error",
        ...proj,
        sourceId: auto.id,
        title: `自动化报错 · ${auto.name}`,
        summary:
          latestFailedRun?.error ||
          (auto.state.pausedReason === "failures"
            ? `连续失败 ${auto.state.consecutiveFailures} 次后已自动暂停`
            : `最近运行失败（连续 ${auto.state.consecutiveFailures} 次）`),
        createdAt: stamp,
        actions,
      });
    }

    // 6. Subagent attention (shared rule from @mira/ui-api: only owner === "user", excluding approvals)
    const fastAgents = this.deps.agents as typeof this.deps.agents & {
      listAttentionCandidates?: () => readonly import("@mira/store-api").AgentRecord[];
      getByChildSessionId?: (
        childSessionId: string,
      ) => import("@mira/store-api").AgentRecord | undefined;
    };
    const agentCandidates =
      typeof fastAgents.listAttentionCandidates === "function"
        ? fastAgents.listAttentionCandidates()
        : this.deps.agents.listAgents({ includeArchived: false });
    const teamWatch =
      this.deps.kernel.services.tryGet<{
        listAlerts(): readonly AttentionAlertLike[];
      }>("teamWatch") ??
      this.deps.kernel.services.tryGet<{
        listAlerts(): readonly AttentionAlertLike[];
      }>("team.watch");
    const teamAlerts = teamWatch ? teamWatch.listAlerts() : [];
    const attentionMap = classifyAgentsAttention(agentCandidates, {
      alerts: teamAlerts,
      getSession: (sid) => getSessionMeta(sid),
      getAgentByChildSession:
        typeof fastAgents.getByChildSessionId === "function"
          ? (sid) => fastAgents.getByChildSessionId!(sid)
          : undefined,
    });
    const nextLeadOwnedParents = new Set<string>();
    const nextUserAgentParents = new Set<string>();
    const recordAncestorChain = (startSessionId: string, target: Set<string>) => {
      let cur: string | undefined = startSessionId;
      for (let hops = 0; cur && hops < 16; hops++) {
        if (target.has(cur)) break;
        target.add(cur);
        const owner: import("@mira/store-api").AgentRecord | undefined =
          typeof fastAgents.getByChildSessionId === "function"
            ? fastAgents.getByChildSessionId(cur)
            : undefined;
        const nextParent: string | undefined =
          owner?.parentSessionId ?? getSessionMeta(cur)?.parentSessionId;
        if (!nextParent || nextParent === cur) break;
        cur = nextParent;
      }
    };
    for (const agent of agentCandidates) {
      const att = attentionMap.get(agent.id);
      if (!att) continue;
      if (att.owner === "lead") {
        recordAncestorChain(agent.parentSessionId, nextLeadOwnedParents);
        continue;
      }
      if (!isUserAttention(att) || !att.reason) continue;
      // Approvals already have their own `approval` item in section 1.
      if (att.reason === "approval") continue;
      if (isSessionArchivedOrDisposed(agent.parentSessionId)) {
        continue;
      }
      recordAncestorChain(agent.parentSessionId, nextUserAgentParents);
      const parent = getSessionMeta(agent.parentSessionId);
      const proj = deriveProjectMeta(parent?.projectCwd ?? parent?.cwd);
      const { title, summary, actions } = buildAgentAttentionPresentation(
        agent,
        att.reason,
        t,
      );

      items.push({
        id: `agent-attention:${agent.id}`,
        kind: "agent-attention",
        sessionId: agent.parentSessionId,
        ...(parent?.title ? { sessionTitle: parent.title } : {}),
        ...proj,
        sourceId: agent.id,
        title,
        summary,
        subject: agent.name,
        createdAt: agent.endedAt ?? agent.stalledAt ?? agent.lastActivityAt ?? 0,
        actions,
      });
    }
    this.leadOwnedParentIds = nextLeadOwnedParents;
    this.userAgentParentIds = nextUserAgentParents;

    // 6b. Persisted system/model alerts (e.g. provider quota exhausted) from NotificationService
    const notifications =
      this.deps.kernel.services.tryGet<NotificationService>("notifications");
    if (notifications) {
      await notifications.hydrateFromStore();
      for (const alert of notifications.listAlerts()) {
        if (this.isDismissed(alert.id, alert.createdAt)) {
          continue;
        }
        const linkedSession = alert.sessionId
          ? getSessionMeta(alert.sessionId)
          : undefined;
        const sessionValid =
          linkedSession &&
          !linkedSession.archived &&
          linkedSession.status !== "disposed";
        const proj = sessionValid
          ? deriveProjectMeta(linkedSession.projectCwd ?? linkedSession.cwd)
          : {};
        items.push({
          id: alert.id,
          kind: "alert",
          ...(sessionValid ? { sessionId: linkedSession.id } : {}),
          ...(sessionValid && linkedSession.title
            ? { sessionTitle: linkedSession.title }
            : {}),
          ...proj,
          sourceId: alert.code ?? alert.source,
          title: alert.title,
          summary: alert.message,
          riskLevel: alert.level === "error" ? "high" : "medium",
          ...(alert.navigate ? { navigate: alert.navigate } : {}),
          createdAt: alert.createdAt,
          actions: [
            {
              id: "dismiss",
              label: t("actions.dismiss"),
              command: "attention.dismiss",
              params: { id: alert.id },
            },
          ],
        });
      }
    }

    // 7. External attention providers (e.g. P5 secretary-report)
    for (const provider of this.externalProviders) {
      const extra = await provider();
      for (const item of extra) {
        if (isSessionArchivedOrDisposed(item.sessionId)) {
          continue;
        }
        if (!this.isDismissed(item.id, item.createdAt)) {
          items.push(item);
        }
      }
    }

    const kindRank: Record<AttentionKind, number> = {
      approval: 0,
      ask: 1,
      outcome: 2,
      "unattended-blocker": 3,
      stalled: 4,
      "secretary-report": 5,
      failed: 6,
      alert: 7,
      "automation-error": 8,
      "agent-attention": 9,
    };

    return items.sort((a, b) => {
      const rankDiff = kindRank[a.kind] - kindRank[b.kind];
      if (rankDiff !== 0) return rankDiff;
      return b.createdAt - a.createdAt;
    });
  }

  private subscribeSourceEvents(): void {
    // Only `approval.request` on `session.event` affects AttentionService; ignoring
    // streaming `text.delta` / `thinking.delta` / `tool.*` / `usage` prevents 25 Hz
    // full-system scans during active model turns.
    this.unsubs.push(
      this.deps.kernel.events.on<{
        readonly event?: { readonly type?: string };
      }>("session.event", (payload) => {
        if (payload?.event?.type === "approval.request") {
          this.scheduleRefresh();
        }
      }),
    );

    this.unsubs.push(
      this.deps.kernel.events.on<Partial<SessionSummary>>(
        "session.updated",
        (summary) => {
          if (!summary?.id) {
            this.scheduleRefresh();
            return;
          }
          if (summary.parentSessionId) {
            return;
          }
          // Skip routine `thinking` <-> `tool` activity updates on healthy running root
          // sessions that hold no active attention item.
          if (
            summary.status === "running" &&
            !summary.archived &&
            summary.activity?.state !== "stalled" &&
            !this.hasAnyItemForSession(summary.id)
          ) {
            return;
          }
          this.scheduleRefresh();
        },
      ),
    );

    this.unsubs.push(
      this.deps.kernel.events.on<{
        readonly sessionId?: string;
        readonly parentSessionId?: string;
        readonly activity?: { readonly state?: string };
      }>("session.activity.changed", (payload) => {
        const sid = payload?.sessionId;
        const nextState = payload?.activity?.state;
        if (!sid || !nextState) return;
        if (payload.parentSessionId) return;
        const prevState = this.lastActivityStateBySession.get(sid);
        this.lastActivityStateBySession.set(sid, nextState);
        if (prevState === nextState) return;
        if (nextState === "stalled" || prevState === "stalled") {
          this.scheduleRefresh();
          return;
        }
        // Skip routine thinking <-> tool oscillations during active turns.
        if (
          (prevState === "thinking" || prevState === "tool") &&
          (nextState === "thinking" || nextState === "tool")
        ) {
          return;
        }
        const isWorkingState =
          nextState === "thinking" ||
          nextState === "tool" ||
          nextState === "waiting_agents" ||
          nextState === "waiting_input" ||
          nextState === "waiting_approval";
        if (
          isWorkingState &&
          !this.hasAnyItemForSession(sid) &&
          !this.leadOwnedParentIds.has(sid)
        ) {
          return;
        }
        if (
          !isWorkingState &&
          !this.hasAnyItemForSession(sid) &&
          !this.leadOwnedParentIds.has(sid)
        ) {
          return;
        }
        this.scheduleRefresh();
      }),
    );

    this.unsubs.push(
      this.deps.kernel.events.on<{
        readonly id?: string;
        readonly parentSessionId?: string;
        readonly status?: string;
        readonly stalled?: boolean;
        readonly dismissedAt?: number;
        readonly takenOverBy?: string;
        readonly isolation?: { readonly status?: string };
      }>("agent.updated", (agent) => {
        if (!agent?.id) {
          this.scheduleRefresh();
          return;
        }
        const itemId = `agent-attention:${agent.id}`;
        const isoStatus = agent.isolation?.status;
        const isDismissed =
          agent.dismissedAt !== undefined && agent.dismissedAt > 0;
        const isTakenOver =
          typeof agent.takenOverBy === "string" &&
          agent.takenOverBy.trim().length > 0;
        const needsNow =
          isoStatus === "conflict" ||
          isoStatus === "patch_ready" ||
          agent.stalled === true ||
          (agent.status === "failed" && !isDismissed && !isTakenOver);
        const siblingFinishedUnderLeadOwnedParent =
          Boolean(agent.parentSessionId) &&
          this.leadOwnedParentIds.has(agent.parentSessionId!) &&
          agent.status !== "running" &&
          agent.status !== "queued";
        if (
          needsNow ||
          this.previousItems.has(itemId) ||
          siblingFinishedUnderLeadOwnedParent
        ) {
          this.scheduleRefresh();
        }
      }),
    );

    this.unsubs.push(
      this.deps.kernel.events.on<AttentionAlertLike>("team.alert", (alert) => {
        if (!alert?.agentId || typeof alert.rule !== "string") return;
        const idx = indexAttentionAlerts([alert]);
        if (idx.stallAgentIds.size > 0 || idx.hardCapAgentIds.size > 0) {
          this.scheduleRefresh();
        }
      }),
    );

    const unattendedTopics = [
      "unattended.updated",
      "unattended.changed",
      "unattended.ledger.updated",
    ];
    for (const topic of unattendedTopics) {
      this.unsubs.push(
        this.deps.kernel.events.on(topic, () => {
          this.blockersCacheDirty = true;
          this.scheduleRefresh();
        }),
      );
    }

    const automationTopics = [
      "automation.updated",
      "automation.run.started",
      "automation.run.finished",
    ];
    for (const topic of automationTopics) {
      this.unsubs.push(
        this.deps.kernel.events.on(topic, () => {
          this.cachedAutomationRuns.clear();
          this.scheduleRefresh();
        }),
      );
    }

    const topics = [
      "session.approval.resolved",
      "session.ask.request",
      "session.ask.resolved",
      "session.outcome.changed",
      "session.agents.updated",
    ];
    for (const topic of topics) {
      this.unsubs.push(
        this.deps.kernel.events.on(topic, () => {
          this.scheduleRefresh();
        }),
      );
    }
  }

  private scheduleRefresh(): void {
    if (this.disposed || this.refreshTimer !== null) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshAndEmit({ useEventCache: true }).catch(() => {});
    }, 40);
  }

  async refreshAndEmit(options?: {
    readonly useEventCache?: boolean;
  }): Promise<AttentionChangedPayload | null> {
    if (this.disposed) return null;
    await this.ensureHydrated();
    const items = await this.collectAll(options);
    const nextMap = new Map<string, { item: AttentionItem; fp: string }>();
    const added: AttentionItem[] = [];
    const updated: AttentionItem[] = [];

    for (const item of items) {
      const fp = itemFingerprint(item);
      nextMap.set(item.id, { item, fp });
      const prev = this.previousItems.get(item.id);
      if (!prev) {
        added.push(item);
      } else if (prev.fp !== fp) {
        updated.push(item);
      }
    }

    const removedIds: string[] = [];
    for (const prevId of this.previousItems.keys()) {
      if (!nextMap.has(prevId)) {
        removedIds.push(prevId);
      }
    }

    this.previousItems = nextMap;
    if (added.length === 0 && updated.length === 0 && removedIds.length === 0) {
      return null;
    }

    const payload: AttentionChangedPayload = {
      added,
      updated,
      removedIds,
      total: items.length,
    };
    this.deps.kernel.events.emit(ATTENTION_CHANGED_TOPIC, payload);
    return payload;
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
  }
}
