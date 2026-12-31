import * as crypto from "node:crypto";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type {
  AgentReasonCode,
  AgentReasonParams,
  InboxInsertInput,
  InboxKind,
  InboxRecord,
  AgentModelSwitchRecord,
  AgentTerminationRecord,
  InboxStore,
  Store,
} from "@mira/store-api";
import type { MiraConfigStore } from "./mira-config.ts";
import type { PromptTemplateRegistry } from "./config/index.ts";
import { readInboxParityConfig, type InboxParityConfig } from "./parity-config.ts";
import { getAutoContinueGuard } from "./auto-continue-guard.ts";
import {
  MISSING_OUTCOME_FALLBACK_SUMMARY,
  SESSION_EVENT_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  type SessionInboxDeliveryItemMeta,
  type SessionInboxDisposeHandler,
  type SessionInboxNotice,
  type SessionInboxDeliveryMeta,
  type SessionOutcomeChangedPayload,
  type SessionRuntimeEventPayload,
  type SessionService,
  type SessionSummary,
  type SessionUserPromptPayload,
} from "./session-service.ts";
import { SESSION_ASK_RESOLVED_TOPIC } from "./session-activity.ts";
import { trimBodyStructurally } from "./yield-delivery.ts";

export const SESSION_INBOX_UPDATED_TOPIC = "session.inbox.updated";

export interface SessionInboxUpdatedPayload {
  readonly sessionId: string;
  readonly pendingCount: number;
  readonly paused: boolean;
  readonly items: readonly InboxRecord[];
}

export interface SessionInboxDeliverResult {
  readonly delivered: boolean;
  readonly count: number;
  readonly reason?:
    | "empty"
    | "paused"
    | "archived"
    | "disposed"
    | "busy"
    | "user_queue_first"
    | "missing_session"
    | "error";
  readonly error?: string;
}

class MemoryInboxStore implements InboxStore {
  private readonly rows: InboxRecord[] = [];

  async insert(item: InboxInsertInput): Promise<InboxRecord> {
    const rec: InboxRecord = {
      id: item.id ?? `inbox_${crypto.randomUUID()}`,
      sessionId: item.sessionId,
      kind: item.kind,
      sourceId: item.sourceId,
      payload: item.payload,
      createdAt: item.createdAt ?? Date.now(),
      attempt: 0,
    };
    this.rows.push(rec);
    return rec;
  }

  async list(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<readonly InboxRecord[]> {
    return this.rows
      .filter(
        (r) =>
          r.sessionId === sessionId &&
          (options?.includeDelivered || r.deliveredAt === undefined),
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async listAllPending(): Promise<readonly InboxRecord[]> {
    return this.rows
      .filter((r) => r.deliveredAt === undefined)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async markDelivered(
    ids: readonly string[],
    deliveredAt = Date.now(),
  ): Promise<number> {
    const set = new Set(ids);
    let count = 0;
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i]!;
      if (set.has(r.id) && r.deliveredAt === undefined) {
        this.rows[i] = { ...r, deliveredAt };
        count++;
      }
    }
    return count;
  }

  async delete(ids: readonly string[]): Promise<number> {
    const set = new Set(ids);
    let removed = 0;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      if (set.has(this.rows[i]!.id)) {
        this.rows.splice(i, 1);
        removed++;
      }
    }
    return removed;
  }

  async incrementAttempt(ids: readonly string[]): Promise<void> {
    const set = new Set(ids);
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i]!;
      if (set.has(r.id)) {
        this.rows[i] = { ...r, attempt: r.attempt + 1 };
      }
    }
  }

  async clear(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<number> {
    let removed = 0;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const r = this.rows[i]!;
      if (
        r.sessionId === sessionId &&
        (options?.includeDelivered || r.deliveredAt === undefined)
      ) {
        this.rows.splice(i, 1);
        removed++;
      }
    }
    return removed;
  }
}

export interface FormattedInboxDelivery {
  readonly text: string;
  readonly meta: SessionInboxDeliveryMeta;
}

export function isNonWakingInboxItem(
  item: Pick<InboxRecord, "kind"> & {
    readonly sourceId?: string;
    readonly payload?: Readonly<Record<string, unknown>>;
  },
): boolean {
  if (item.kind === "agent.cc") return true;
  const payload = item.payload;
  if (payload?.nonWaking === true || payload?.priority === "low") {
    return true;
  }
  if (
    item.kind === "system.notice" &&
    (payload?.rule === "handoffNoticeAt" ||
      (typeof item.sourceId === "string" &&
        item.sourceId.endsWith(":handoffNoticeAt")))
  ) {
    return true;
  }
  return false;
}

function defaultRefUrl(item: InboxRecord): string | undefined {
  const payloadRef =
    typeof item.payload.refUrl === "string" && item.payload.refUrl.trim().length > 0
      ? item.payload.refUrl.trim()
      : undefined;
  if (payloadRef) return payloadRef;
  if (
    item.kind === "agent.result" ||
    item.kind === "agent.message" ||
    item.kind === "agent.progress" ||
    item.kind === "agent.cc"
  ) {
    const agentId =
      typeof item.payload.agentId === "string"
        ? item.payload.agentId
        : item.sourceId;
    return `agent://${agentId}`;
  }
  if (item.kind === "job.finished" || item.kind === "job.notify") {
    return `proc://${item.sourceId}`;
  }
  return undefined;
}

function itemTitle(item: InboxRecord): string {
  if (typeof item.payload.title === "string" && item.payload.title.trim()) {
    return item.payload.title.trim();
  }
  const name =
    typeof item.payload.name === "string" && item.payload.name.trim()
      ? item.payload.name.trim()
      : item.sourceId;
  switch (item.kind) {
    case "agent.result":
      return `Agent ${name}`;
    case "agent.message":
      return `Message from ${name}`;
    case "agent.progress":
      return `Progress from ${name}`;
    case "agent.cc":
      return `CC: ${name}`;
    case "job.finished":
      return `Background job ${name} finished`;
    case "job.notify":
      return `Background job ${name} notification`;
    case "schedule.result":
      return `Scheduled task ${name}`;
    case "secretary.update":
      return `Dispatched session update (${name})`;
    case "system.notice":
      return `System notice (${name})`;
  }
}

function itemBody(item: InboxRecord): string {
  if (typeof item.payload.body === "string") return item.payload.body;
  if (typeof item.payload.text === "string") return item.payload.text;
  if (typeof item.payload.summary === "string") return item.payload.summary;
  if (typeof item.payload.message === "string") return item.payload.message;
  if (typeof item.payload.error === "string") return `Error: ${item.payload.error}`;
  return JSON.stringify(item.payload, null, 2);
}

function extractSummaryLine(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  const fence = /^```(?:json)?\s*/i.exec(trimmed)?.[0] ?? "";
  const fenceEnd = fence.includes("\n") ? trimmed.indexOf("\n```", fence.length) : -1;
  const jsonCandidate =
    fenceEnd >= 0 ? trimmed.slice(fence.length, fenceEnd).trim() : trimmed;
  if (jsonCandidate.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(jsonCandidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        for (const key of ["summary", "result", "output", "message", "error"]) {
          const val = rec[key];
          if (typeof val === "string" && val.trim()) {
            return val.trim().split(/\r?\n/)[0]?.slice(0, 160) ?? "";
          }
        }
      }
    } catch {
      // Fall through to plain line extraction
    }
  }
  const firstLine = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("```"));
  return (firstLine ?? "").slice(0, 160);
}

/** Whether a text was written by {@link formatInboxDelivery} rather than by the user. */
export function isInboxDelivery(text: string): boolean {
  return /^#{2,3} [^\n]+\n\n- Kind: \S+\n- Source: |^## CC Summary \(\d+\)\n/m.test(text);
}

/**
 * Formats one or more pending inbox records into a single clean Markdown message.
 * Never uses pseudo-XML tags. Truncates individual items exceeding `maxItemChars`
 * with a reference URL (`agent://<id>` or `proc://<id>`).
 */
export function formatInboxDelivery(
  items: readonly InboxRecord[],
  maxItemChars: number,
  headerText?: string,
): FormattedInboxDelivery {
  const limit = Math.max(200, Math.floor(maxItemChars));
  const itemMetas: SessionInboxDeliveryItemMeta[] = [];
  const sections: string[] = [];
  const ccLines: string[] = [];
  const wakingCount = items.filter((it) => !isNonWakingInboxItem(it)).length;
  let wakingIdx = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const title = itemTitle(item);
    const name =
      typeof item.payload.name === "string" && item.payload.name.trim()
        ? item.payload.name.trim()
        : undefined;
    const refUrl = defaultRefUrl(item);
    const status =
      typeof item.payload.status === "string" ? item.payload.status : undefined;
    const role =
      typeof item.payload.role === "string" ? item.payload.role : undefined;
    const model =
      typeof item.payload.model === "string" ? item.payload.model : undefined;
    const durationMs =
      typeof item.payload.durationMs === "number"
        ? item.payload.durationMs
        : undefined;
    const agentId =
      typeof item.payload.agentId === "string" ? item.payload.agentId : undefined;
    const childSessionId =
      typeof item.payload.childSessionId === "string"
        ? item.payload.childSessionId
        : undefined;
    const continuable =
      typeof item.payload.continuable === "boolean"
        ? item.payload.continuable
        : undefined;
    const inPlaceRecoverable = item.payload.inPlaceRecoverable === true;
    const reportedEarly = item.payload.reportedEarly === true;
    const completed =
      typeof item.payload.completed === "boolean"
        ? item.payload.completed
        : undefined;
    const reasonText =
      typeof item.payload.reasonText === "string" && item.payload.reasonText.trim()
        ? item.payload.reasonText.trim()
        : undefined;
    const reasonCode =
      typeof item.payload.reasonCode === "string" && item.payload.reasonCode
        ? (item.payload.reasonCode as AgentReasonCode)
        : undefined;
    const reasonParams =
      item.payload.reasonParams && typeof item.payload.reasonParams === "object"
        ? (item.payload.reasonParams as AgentReasonParams)
        : undefined;
    const termination =
      item.payload.termination &&
      typeof item.payload.termination === "object" &&
      !Array.isArray(item.payload.termination)
        ? (item.payload.termination as AgentTerminationRecord)
        : undefined;
    const modelSwitch =
      item.payload.modelSwitch &&
      typeof item.payload.modelSwitch === "object" &&
      !Array.isArray(item.payload.modelSwitch)
        ? (item.payload.modelSwitch as AgentModelSwitchRecord)
        : undefined;
    const stalled = item.payload.stalled === true;
    const notice =
      (item.kind === "system.notice" || item.kind === "secretary.update") &&
      item.payload.notice &&
      typeof item.payload.notice === "object"
        ? (item.payload.notice as SessionInboxNotice)
        : undefined;
    const job =
      (item.kind === "job.finished" || item.kind === "job.notify") &&
      typeof item.payload.command === "string"
        ? {
            command: item.payload.command,
            ...(typeof item.payload.exitCode === "number"
              ? { exitCode: item.payload.exitCode }
              : {}),
          }
        : undefined;

    let body = itemBody(item).trim();
    let truncated = false;
    let originalChars: number | undefined;
    if (body.length > limit) {
      const trimmedResult = trimBodyStructurally(body, limit);
      truncated = trimmedResult.truncated;
      originalChars = trimmedResult.originalChars;
      const suffix = refUrl
        ? `\n\n_(Truncated to ${limit} chars. Read full output via \`read ${refUrl}\`.)_`
        : `\n\n_(Truncated to ${limit} chars.)_`;
      body = `${trimmedResult.text}${suffix}`;
    }

    if (isNonWakingInboxItem(item)) {
      const concise = extractSummaryLine(body) || title;
      ccLines.push(`- ${concise}${refUrl ? ` (\`${refUrl}\`)` : ""}`);
    } else {
      wakingIdx += 1;
      const metaLines: string[] = [];
      metaLines.push(`- Kind: ${item.kind}`);
      metaLines.push(`- Source: ${item.sourceId}`);
      if (role) metaLines.push(`- Role: ${role}`);
      if (status) metaLines.push(`- Status: ${reportedEarly ? `${status} (reported_early)` : status}`);
      if (reasonText) metaLines.push(`- Reason: ${reasonText}`);
      if (model) metaLines.push(`- Model: ${model}`);
      if (durationMs !== undefined) {
        const sec = (durationMs / 1000).toFixed(1);
        metaLines.push(`- Duration: ${sec}s`);
      }
      if (refUrl) metaLines.push(`- Reference: \`${refUrl}\``);
      if ((continuable === true || inPlaceRecoverable) && refUrl) {
        metaLines.push(`- Follow-up: Use \`write ${refUrl}\` to continue or ask follow-up questions.`);
      }

      const heading =
        wakingCount === 1 ? `## Report: ${title}` : `### ${wakingIdx}. ${title}`;
      sections.push(`${heading}\n\n${metaLines.join("\n")}\n\n${body || "(no content)"}`);
    }

    itemMetas.push({
      id: item.id,
      kind: item.kind,
      sourceId: item.sourceId,
      title,
      ...(name ? { name } : {}),
      ...(status ? { status } : {}),
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(agentId ? { agentId } : {}),
      ...(childSessionId ? { childSessionId } : {}),
      ...(refUrl ? { refUrl } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(truncated && originalChars !== undefined ? { originalChars } : {}),
      ...(reportedEarly ? { reportedEarly: true } : {}),
      ...(completed !== undefined ? { completed } : {}),
      ...(reasonText ? { reasonText } : {}),
      ...(reasonCode ? { reasonCode } : {}),
      ...(reasonParams ? { reasonParams } : {}),
      ...(termination ? { termination } : {}),
      ...(modelSwitch ? { modelSwitch } : {}),
      ...(continuable !== undefined ? { continuable } : {}),
      ...(stalled ? { stalled: true } : {}),
      ...(notice ? { notice } : {}),
      ...(job ? { job } : {}),
      summary: extractSummaryLine(body),
      ...(body ? { body } : {}),
    });
  }

  let bodyText: string;
  if (sections.length === 0) {
    bodyText = `## CC Summary (${ccLines.length})\n\n${ccLines.join("\n")}`;
  } else {
    const reportsText =
      sections.length === 1
        ? sections[0]!
        : `## Incoming Reports (${sections.length})\n\n${sections.join("\n\n---\n\n")}`;
    bodyText =
      ccLines.length > 0
        ? `${reportsText}\n\n---\n\n### CC Summary (${ccLines.length})\n\n${ccLines.join("\n")}`
        : reportsText;
  }
  const text = headerText?.trim() ? `${headerText.trim()}\n\n${bodyText}` : bodyText;

  return {
    text,
    meta: {
      mergedCount: items.length,
      items: itemMetas,
    },
  };
}

export interface SessionInboxServiceOptions {
  readonly configStore?: MiraConfigStore;
  /** Optional override for config reading (useful in tests). */
  readonly getConfig?: (cwd?: string) => InboxParityConfig;
  /** Base delay in ms for exponential backoff retries on delivery error (default 1000). */
  readonly baseRetryDelayMs?: number;
  /** Maximum delay in ms for exponential backoff retries (default 30000). */
  readonly maxRetryDelayMs?: number;
  /** Maximum consecutive failed delivery retry attempts before stopping auto-retry (default 5). */
  readonly maxRetryAttempts?: number;
  /**
   * Interval of the background sweep that expires stale items, cleans items of dead sessions
   * and re-schedules stranded deliveries (default 60000; 0 disables the timer).
   */
  readonly sweepIntervalMs?: number;
  /** Undelivered items older than this are expired by the sweep (default 24h). */
  readonly maxItemAgeMs?: number;
  /** Undelivered items whose failed-attempt count reached this are expired by the sweep (default 10). */
  readonly maxTotalAttempts?: number;
}

const DEFAULT_BASE_RETRY_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRY_ATTEMPTS = 5;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_MAX_ITEM_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_TOTAL_ATTEMPTS = 10;
/** Items of an unknown session are only treated as orphaned after this grace period. */
const ORPHAN_GRACE_MS = 60_000;
/** Re-check delay while the target child's AgentService turn is still settling. */
const CHILD_TURN_PENDING_RECHECK_MS = 250;

export interface SessionInboxSweepResult {
  readonly expired: number;
  readonly cleaned: number;
  readonly rerouted: number;
  readonly retried: number;
}

/** The target session is running a turn: wait for it, never count it as a failed delivery. */
function isSessionBusyError(err: unknown): boolean {
  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  return code === "SESSION_BUSY" || /already has an active turn/i.test(msg);
}

/** The target session is gone: its items must be rerouted or dropped, not retried. */
function isSessionDisposedError(err: unknown): boolean {
  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === "SESSION_DISPOSED" ||
    code === "SESSION_NOT_FOUND" ||
    /is (?:already )?disposed/i.test(msg)
  );
}

function isSilenceNoticeItem(
  item: Pick<InboxRecord, "kind" | "sourceId">,
): boolean {
  return item.kind === "system.notice" && item.sourceId.startsWith("silence:");
}

interface InboxAgentServiceLike {
  trackInboxTurn?(childSessionId: string, turn: Promise<void>): void;
  isChildTurnPending?(childSessionId: string): boolean;
  getByChildSessionId?(childSessionId: string): { readonly parentSessionId: string } | undefined;
  /**
   * Revalidates a pending `silence:<fingerprint>` notice before delivery.
   * Returns `"keep"` if it still holds, `"withdraw"` if stale (active teammate or
   * verdicts complete), or `"defer"` if the lead is running / awaiting user.
   */
  revalidateSilenceNotice?(
    sessionId: string,
    fingerprint: string,
  ): Promise<"keep" | "withdraw" | "defer">;
  /**
   * Releases a withdrawn silence-watch fingerprint from memory and persisted kv
   * so a genuine later gap notifies again.
   */
  releaseSilenceFingerprint?(sessionId: string, fingerprint: string): Promise<void>;
  /**
   * Synchronous check for whether any descendant teammate of `sessionId` is active
   * (`queued` / `running` / `waiting_approval`).
   */
  hasActiveDescendantAgents?(sessionId: string): boolean;
}

export class SessionInboxService implements SessionInboxDisposeHandler {
  private readonly kernel: Kernel;
  private readonly sessions: SessionService;
  private readonly configStore?: MiraConfigStore;
  private readonly getConfigOverride?: (cwd?: string) => InboxParityConfig;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly maxRetryAttempts: number;
  private readonly fallbackStore = new MemoryInboxStore();
  private readonly pausedSessions = new Set<string>();
  private readonly deliveryHolds = new Map<string, number>();
  private readonly dropGenerations = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly debounceBatchStart = new Map<string, number>();
  private readonly retryAttempts = new Map<string, number>();
  private readonly delivering = new Set<string>();
  private readonly disposedSessions = new Set<string>();
  private readonly disposedSessionParents = new Map<string, string | undefined>();
  private readonly handledDeadItemIds = new Set<string>();
  private readonly seenDeliveryKeys = new Map<string, InboxRecord>();
  private readonly inflightDeliveryKeys = new Set<string>();
  private readonly unsubs: Unsubscribe[] = [];
  private readonly maxItemAgeMs: number;
  private readonly maxTotalAttempts: number;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private sweeping: Promise<SessionInboxSweepResult> | undefined;
  private shuttingDown = false;

  constructor(
    kernel: Kernel,
    sessions: SessionService,
    options: SessionInboxServiceOptions = {},
  ) {
    this.kernel = kernel;
    this.sessions = sessions;
    this.configStore =
      options.configStore ??
      kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    this.getConfigOverride = options.getConfig;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.maxRetryAttempts = options.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS;
    this.maxItemAgeMs = options.maxItemAgeMs ?? DEFAULT_MAX_ITEM_AGE_MS;
    this.maxTotalAttempts = options.maxTotalAttempts ?? DEFAULT_MAX_TOTAL_ATTEMPTS;
    const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweep().catch((err: unknown) => {
          console.error("[session-inbox] Inbox sweep failed:", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }, sweepIntervalMs);
      this.sweepTimer.unref?.();
    }

    // Pause auto-delivery on user manual abort; deliver on any terminal turn state
    this.unsubs.push(
      kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
        const payload = raw as SessionRuntimeEventPayload | undefined;
        if (!payload?.sessionId || !payload.event) return;
        const { sessionId, event } = payload;
        if (event.type === "turn.end") {
          const summary = this.sessions.getSession(sessionId);
          const cfg = this.readConfig(summary?.cwd);
          if (
            event.reason === "aborted" &&
            cfg.pauseAfterUserAbort &&
            this.sessions.wasManualAbort(sessionId)
          ) {
            this.pausedSessions.add(sessionId);
            this.cancelTimer(sessionId);
            this.debounceBatchStart.delete(sessionId);
            void this.emitUpdated(sessionId);
            return;
          }
          if (!this.pausedSessions.has(sessionId) && summary && !summary.archived) {
            void this.maybeScheduleAfterTerminalTurn(sessionId);
          }
        }
      }),
    );

    this.unsubs.push(
      kernel.events.on(SESSION_USER_PROMPT_TOPIC, (raw) => {
        const payload = raw as SessionUserPromptPayload | undefined;
        if (!payload?.sessionId) return;
        // Normal user prompt resumes delivery after a manual abort
        if ((payload.source ?? "user") === "user" && this.pausedSessions.delete(payload.sessionId)) {
          void this.emitUpdated(payload.sessionId);
        }
      }),
    );

    this.unsubs.push(
      kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
        const summary = raw as SessionSummary | undefined;
        if (!summary?.id) return;
        if (summary.status === "disposed") {
          // `disposeSession` emits after unregistering (and, unless kept persisted, clearing)
          // the session: drop its timers so no delivery races the dead runtime.
          if (!this.shuttingDown) {
            this.rememberDisposedSession(summary.id, summary.parentSessionId);
            void this.handleDeadSession(summary.id, summary.parentSessionId, {
              forceDisposed: true,
            });
          }
          return;
        }
        this.disposedSessions.delete(summary.id);
        this.disposedSessionParents.delete(summary.id);
        if (
          (summary.status === "idle" || summary.status === "error") &&
          !summary.archived
        ) {
          void this.maybeScheduleAfterTerminalTurn(summary.id);
        }
      }),
    );

    this.unsubs.push(
      kernel.events.on<{ readonly sessionId: string }>(
        SESSION_ASK_RESOLVED_TOPIC,
        (payload) => {
          queueMicrotask(() => {
            const summary = this.sessions.getSession(payload.sessionId);
            if (
              summary &&
              summary.status === "idle" &&
              !summary.archived &&
              !this.isSessionAwaitingUserForSilence(summary)
            ) {
              void this.maybeScheduleAfterTerminalTurn(payload.sessionId);
            }
          });
        },
      ),
    );

    this.unsubs.push(
      kernel.events.on<SessionOutcomeChangedPayload>(
        SESSION_OUTCOME_CHANGED_TOPIC,
        (payload) => {
          queueMicrotask(() => {
            const summary = this.sessions.getSession(payload.sessionId);
            if (
              summary &&
              summary.status === "idle" &&
              !summary.archived &&
              !this.isSessionAwaitingUserForSilence(summary)
            ) {
              void this.maybeScheduleAfterTerminalTurn(payload.sessionId);
            }
          });
        },
      ),
    );
  }

  dispose(): void {
    this.shuttingDown = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.debounceBatchStart.clear();
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
  }

  private isSessionAwaitingUserForSilence(summary: SessionSummary): boolean {
    const activityState = summary.activity?.state;
    if (activityState === "waiting_input" || activityState === "waiting_approval") {
      return true;
    }
    const outcome = summary.outcome;
    const isMissingOutcomeFallback =
      outcome?.source === "fallback" &&
      outcome.state === "needs_user" &&
      outcome.summary === MISSING_OUTCOME_FALLBACK_SUMMARY;
    if (
      !isMissingOutcomeFallback &&
      (outcome?.state === "needs_user" || outcome?.state === "blocked")
    ) {
      return true;
    }
    const asks = this.kernel.services.tryGet<{
      listPending?: (sessionId?: string) => readonly unknown[];
    }>("asks");
    if ((asks?.listPending?.(summary.id)?.length ?? 0) > 0) {
      return true;
    }
    return false;
  }

  private getInboxStore(): InboxStore {
    const store = this.kernel.services.tryGet<Store>("store");
    return store?.inbox ?? this.fallbackStore;
  }

  private readConfig(cwd?: string): InboxParityConfig {
    if (this.getConfigOverride) {
      return this.getConfigOverride(cwd);
    }
    return readInboxParityConfig(this.configStore, cwd);
  }

  private cancelTimer(sessionId: string): void {
    const existing = this.timers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(sessionId);
    }
  }

  isPaused(sessionId: string): boolean {
    return this.pausedSessions.has(sessionId);
  }

  markUserAborted(sessionId: string): void {
    const summary = this.sessions.getSession(sessionId);
    const cfg = this.readConfig(summary?.cwd);
    if (cfg.pauseAfterUserAbort) {
      this.pausedSessions.add(sessionId);
      this.cancelTimer(sessionId);
      this.debounceBatchStart.delete(sessionId);
      void this.emitUpdated(sessionId);
    }
  }

  private async emitUpdated(sessionId: string): Promise<readonly InboxRecord[]> {
    const pending = await this.getInboxStore().list(sessionId, {
      includeDelivered: false,
    });
    const payload: SessionInboxUpdatedPayload = {
      sessionId,
      pendingCount: pending.length,
      paused: this.pausedSessions.has(sessionId),
      items: pending,
    };
    this.kernel.events.emit(SESSION_INBOX_UPDATED_TOPIC, payload);
    return pending;
  }

  private computeSiblingCoalesceDelayMs(
    sessionId: string,
    pending: readonly InboxRecord[],
  ): number | undefined {
    const waking = pending.filter((i) => !isNonWakingInboxItem(i));
    if (waking.length === 0) {
      return undefined;
    }
    const allCleanAgentResults = waking.every(
      (item) =>
        item.kind === "agent.result" &&
        !item.payload.error &&
        item.payload.status !== "failed" &&
        item.payload.status !== "aborted",
    );
    if (!allCleanAgentResults) {
      return undefined;
    }
    const agentSvc = this.kernel.services.tryGet<{
      listAgents?(opts: { readonly sessionId: string }): readonly {
        readonly status: string;
        readonly blocking?: boolean;
      }[];
    }>("agents");
    if (!agentSvc?.listAgents) {
      return undefined;
    }
    const siblings = agentSvc.listAgents({ sessionId });
    if (siblings.length <= 1) {
      return undefined;
    }
    const summary = this.sessions.getSession(sessionId);
    const cfg = this.readConfig(summary?.cwd);
    const hasInflightSiblings = siblings.some(
      (a) =>
        !a.blocking &&
        (a.status === "running" ||
          a.status === "spawning" ||
          a.status === "queued"),
    );
    if (hasInflightSiblings) {
      // Wait longer so staggered sibling deliveries coalesce into a single lead turn
      // instead of waking a 70K-180K lead context N separate times.
      return Math.min(10_000, Math.max(cfg.mergeWindowMs, cfg.mergeWindowMs * 4));
    }
    // All sibling subagents for this lead have now settled: deliver promptly.
    return Math.min(150, cfg.mergeWindowMs);
  }

  private extractDeliveryDedupeKey(
    sessionId: string,
    kind: InboxKind,
    sourceId: string,
    payload: Readonly<Record<string, unknown>>,
  ): string | undefined {
    const explicit =
      typeof payload.deliveryKey === "string" && payload.deliveryKey.trim().length > 0
        ? payload.deliveryKey.trim()
        : undefined;
    if (explicit) {
      return `${sessionId}\0${kind}\0${explicit}`;
    }
    if (kind === "agent.result") {
      const agentId =
        typeof payload.agentId === "string" && payload.agentId.trim().length > 0
          ? payload.agentId.trim()
          : sourceId.trim();
      const turnSeq =
        typeof payload.turnSeq === "number" && Number.isFinite(payload.turnSeq)
          ? payload.turnSeq
          : undefined;
      if (agentId && turnSeq !== undefined) {
        const cont =
          typeof payload.continuationCount === "number" &&
          Number.isFinite(payload.continuationCount)
            ? payload.continuationCount
            : 0;
        const status =
          typeof payload.status === "string" && payload.status.trim().length > 0
            ? payload.status.trim()
            : "idle";
        return `${sessionId}\0${kind}\0${agentId}:c${cont}:t${turnSeq}:${status}`;
      }
    }
    return undefined;
  }

  private rememberDeliveryDedupeKey(key: string, rec: InboxRecord): void {
    this.seenDeliveryKeys.delete(key);
    if (this.seenDeliveryKeys.size >= 2048) {
      const oldest = this.seenDeliveryKeys.keys().next().value;
      if (oldest !== undefined) {
        this.seenDeliveryKeys.delete(oldest);
      }
    }
    this.seenDeliveryKeys.set(key, rec);
  }

  async enqueue(input: InboxInsertInput): Promise<InboxRecord> {
    let effective = input;
    if (!this.shuttingDown && !this.sessions.isDraining()) {
      const summary = this.sessions.getSession(input.sessionId);
      const explicitlyDisposed =
        summary?.status === "disposed" || this.disposedSessions.has(input.sessionId);
      const rerouteTarget = this.resolveDeadSessionRerouteTarget(
        input.sessionId,
        input.kind,
        summary?.parentSessionId ?? this.disposedSessionParents.get(input.sessionId),
      );
      // A missing summary that is neither persisted nor known to be disposed may simply not
      // be hydrated yet (e.g. a parent session on restart), so only reroute it when a live
      // target exists; never drop it merely because it is absent from memory.
      const isDead =
        explicitlyDisposed ||
        (!summary &&
          !(await this.isSessionStillPersisted(input.sessionId)) &&
          rerouteTarget !== undefined);
      if (isDead) {
        const reroutedSessionId = rerouteTarget;
        if (!reroutedSessionId) {
          const now = Date.now();
          await this.emitUpdated(input.sessionId);
          return {
            id: input.id ?? `inb_dropped_${now}`,
            sessionId: input.sessionId,
            kind: input.kind,
            sourceId: input.sourceId,
            payload: input.payload,
            createdAt: input.createdAt ?? now,
            deliveredAt: now,
            attempt: 0,
          };
        }
        effective = { ...input, sessionId: reroutedSessionId };
      }
    }
    const dedupeKey = this.extractDeliveryDedupeKey(
      effective.sessionId,
      effective.kind,
      effective.sourceId,
      effective.payload,
    );
    if (dedupeKey) {
      const cached = this.seenDeliveryKeys.get(dedupeKey);
      if (cached) {
        return cached;
      }
      if (this.inflightDeliveryKeys.has(dedupeKey)) {
        const now = Date.now();
        return {
          id: effective.id ?? `inb_dedup_${now}`,
          sessionId: effective.sessionId,
          kind: effective.kind,
          sourceId: effective.sourceId,
          payload: effective.payload,
          createdAt: effective.createdAt ?? now,
          deliveredAt: now,
          attempt: 0,
        };
      }
      this.inflightDeliveryKeys.add(dedupeKey);
      try {
        const existingItems = await this.getInboxStore().list(effective.sessionId, {
          includeDelivered: true,
        });
        const duplicate = existingItems.find(
          (item) =>
            this.extractDeliveryDedupeKey(
              item.sessionId,
              item.kind,
              item.sourceId,
              item.payload,
            ) === dedupeKey,
        );
        if (duplicate) {
          this.rememberDeliveryDedupeKey(dedupeKey, duplicate);
          return duplicate;
        }
      } catch (err) {
        this.inflightDeliveryKeys.delete(dedupeKey);
        throw err;
      }
    }
    let rec: InboxRecord;
    try {
      rec = await this.getInboxStore().insert(effective);
      if (dedupeKey) {
        this.rememberDeliveryDedupeKey(dedupeKey, rec);
      }
    } finally {
      if (dedupeKey) {
        this.inflightDeliveryKeys.delete(dedupeKey);
      }
    }

    // The session may have been disposed while the insert was in flight. Either a dead-session
    // cleanup already rerouted/claimed this record, or the row was wiped by dispose; reroute
    // the in-memory record ourselves so it is never lost.
    if (!this.shuttingDown) {
      const postSummary = this.sessions.getSession(effective.sessionId);
      let postDisposed =
        postSummary?.status === "disposed" ||
        this.disposedSessions.has(effective.sessionId);
      if (!postDisposed && !postSummary) {
        const parentId = this.disposedSessionParents.get(effective.sessionId);
        const reroutable = this.resolveDeadSessionRerouteTarget(
          effective.sessionId,
          effective.kind,
          parentId,
        );
        if (reroutable && !(await this.isSessionStillPersisted(effective.sessionId))) {
          postDisposed = true;
        }
      }
      if (postDisposed) {
        return this.handleInsertedRecordForDeadSession(rec, postSummary?.parentSessionId);
      }
    }

    const pending = await this.emitUpdated(effective.sessionId);
    if (!pending.some((i) => !isNonWakingInboxItem(i))) {
      return rec;
    }
    const coalesceDelay = pending.some(isPriorityInboxItem)
      ? 0
      : this.computeSiblingCoalesceDelayMs(effective.sessionId, pending);
    this.scheduleDelivery(effective.sessionId, coalesceDelay);
    return rec;
  }

  /**
   * Called by `SessionService.disposeSession` before it wipes the session's inbox rows, so
   * pending items are rerouted to their live target instead of disappearing.
   */
  handleDisposedSession(
    sessionId: string,
    parentSessionId?: string,
  ): Promise<{ readonly cleaned: number; readonly rerouted: number }> {
    if (this.shuttingDown) return Promise.resolve({ cleaned: 0, rerouted: 0 });
    this.rememberDisposedSession(sessionId, parentSessionId);
    return this.handleDeadSession(sessionId, parentSessionId, { forceDisposed: true });
  }

  private rememberDisposedSession(
    sessionId: string,
    parentSessionId?: string,
  ): void {
    // Bounded like handledDeadItemIds: both collections are written together, so evicting
    // the oldest disposedSessions entry keeps them in lockstep.
    this.disposedSessions.delete(sessionId);
    this.disposedSessionParents.delete(sessionId);
    if (this.disposedSessions.size >= 512) {
      const oldest = this.disposedSessions.values().next().value;
      if (oldest !== undefined) {
        this.disposedSessions.delete(oldest);
        this.disposedSessionParents.delete(oldest);
      }
    }
    this.disposedSessions.add(sessionId);
    this.disposedSessionParents.set(sessionId, parentSessionId);
  }

  private rememberHandledDeadItem(itemId: string): void {
    if (this.handledDeadItemIds.size >= 512) {
      const oldest = this.handledDeadItemIds.values().next().value;
      if (oldest !== undefined) this.handledDeadItemIds.delete(oldest);
    }
    this.handledDeadItemIds.add(itemId);
  }

  private async handleInsertedRecordForDeadSession(
    rec: InboxRecord,
    parentSessionId?: string,
  ): Promise<InboxRecord> {
    if (this.handledDeadItemIds.delete(rec.id)) {
      return rec;
    }
    const store = this.getInboxStore();
    const sessionId = rec.sessionId;
    const knownParentId =
      parentSessionId ??
      this.sessions.getSession(sessionId)?.parentSessionId ??
      this.disposedSessionParents.get(sessionId);
    const pending = await store.list(sessionId, { includeDelivered: false });
    if (pending.some((item) => item.id === rec.id)) {
      const claimed = await store.markDelivered([rec.id]);
      if (claimed > 0) {
        this.rememberHandledDeadItem(rec.id);
        await this.rerouteDeadRecord(rec, knownParentId);
        return rec;
      }
      if (this.handledDeadItemIds.delete(rec.id)) {
        return rec;
      }
    } else if (this.handledDeadItemIds.delete(rec.id)) {
      return rec;
    }
    // The row was wiped (e.g. dispose cleared the inbox mid-insert) without a cleanup
    // claiming it: reroute the still-held record so the message is not lost.
    await this.rerouteDeadRecord(rec, knownParentId);
    return rec;
  }

  private async rerouteDeadRecord(
    rec: InboxRecord,
    parentSessionId?: string,
  ): Promise<void> {
    const target = this.resolveDeadSessionRerouteTarget(
      rec.sessionId,
      rec.kind,
      parentSessionId,
    );
    if (!target) return;
    await this.enqueue({
      sessionId: target,
      kind: rec.kind,
      sourceId: rec.sourceId,
      payload: rec.payload,
      createdAt: rec.createdAt,
    });
  }

  async list(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<readonly InboxRecord[]> {
    return this.getInboxStore().list(sessionId, options);
  }

  async pendingCount(sessionId: string): Promise<number> {
    const items = await this.getInboxStore().list(sessionId, {
      includeDelivered: false,
    });
    return items.length;
  }

  async clear(
    sessionId: string,
    options?: { readonly includeDelivered?: boolean },
  ): Promise<{ readonly cleared: number }> {
    this.cancelTimer(sessionId);
    this.retryAttempts.delete(sessionId);
    if (options?.includeDelivered) {
      const prefix = `${sessionId}\0`;
      for (const key of this.seenDeliveryKeys.keys()) {
        if (key.startsWith(prefix)) {
          this.seenDeliveryKeys.delete(key);
        }
      }
    }
    const cleared = await this.getInboxStore().clear(sessionId, options);
    await this.emitUpdated(sessionId);
    return { cleared };
  }

  /**
   * Marks matching undelivered inbox items as delivered without waking the session
   * (used when work is explicitly stopped so queued reports from stopped agents/jobs
   * never wake the lead). Cancels any pending delivery timer if no waking items remain.
   */
  async dropPendingByFilter(
    sessionId: string,
    predicate: (item: InboxRecord) => boolean,
  ): Promise<number> {
    const store = this.getInboxStore();
    const pending = await store.list(sessionId, { includeDelivered: false });
    if (pending.length === 0) return 0;
    const matchedIds = pending.filter(predicate).map((item) => item.id);
    if (matchedIds.length === 0) return 0;
    const dropped = await store.markDelivered(matchedIds);
    if (dropped > 0) {
      this.dropGenerations.set(sessionId, (this.dropGenerations.get(sessionId) ?? 0) + 1);
    }
    const remaining = await this.emitUpdated(sessionId);
    if (!remaining.some((item) => !isNonWakingInboxItem(item))) {
      this.cancelTimer(sessionId);
      this.debounceBatchStart.delete(sessionId);
      this.retryAttempts.delete(sessionId);
    }
    return dropped;
  }

  /**
   * Called on Core startup to resume delivery of any undelivered inbox items
   * persisted in SQLite before restart. Stale and orphaned items are swept first.
   */
  async hydratePending(): Promise<void> {
    await this.sweep();
    const bySession = groupBySession(await this.getInboxStore().listAllPending());
    for (const [sid, records] of bySession) {
      await this.emitUpdated(sid);
      if (records.some((r) => !isNonWakingInboxItem(r))) {
        this.scheduleDelivery(sid);
      }
    }
  }

  /**
   * Housekeeping over every undelivered item:
   * - items of sessions that no longer exist are rerouted (see `handleDeadSession`) or dropped;
   * - items older than `maxItemAgeMs` or with `maxTotalAttempts` failed attempts are expired;
   * - live idle sessions holding waking items with no pending timer get a fresh delivery attempt,
   *   so items whose backoff budget ran out are retried instead of stranded.
   * Concurrent calls share one run.
   */
  sweep(now = Date.now()): Promise<SessionInboxSweepResult> {
    if (this.sweeping) return this.sweeping;
    const run = this.runSweep(now).finally(() => {
      this.sweeping = undefined;
    });
    this.sweeping = run;
    return run;
  }

  private async runSweep(now: number): Promise<SessionInboxSweepResult> {
    let expired = 0;
    let cleaned = 0;
    let rerouted = 0;
    let retried = 0;
    if (this.shuttingDown) return { expired, cleaned, rerouted, retried };
    const store = this.getInboxStore();
    const bySession = groupBySession(await store.listAllPending());
    for (const [sid, records] of bySession) {
      if (this.shuttingDown) break;
      const summary = this.sessions.getSession(sid);
      if (!summary || summary.status === "disposed") {
        if (records.every((r) => now - r.createdAt >= ORPHAN_GRACE_MS)) {
          const outcome = await this.handleDeadSession(sid);
          cleaned += outcome.cleaned;
          rerouted += outcome.rerouted;
        }
        continue;
      }
      const stale = records.filter(
        (r) => now - r.createdAt >= this.maxItemAgeMs || r.attempt >= this.maxTotalAttempts,
      );
      if (stale.length > 0) {
        expired += await store.markDelivered(
          stale.map((r) => r.id),
          now,
        );
        console.warn("[session-inbox] Expired undelivered inbox items:", {
          sessionId: sid,
          itemIds: stale.map((r) => r.id),
        });
        await this.emitUpdated(sid);
      }
      const staleIds = new Set(stale.map((r) => r.id));
      const live = records.filter((r) => !staleIds.has(r.id));
      if (
        live.some((r) => !isNonWakingInboxItem(r)) &&
        !summary.archived &&
        (summary.status === "idle" || summary.status === "error") &&
        !this.pausedSessions.has(sid) &&
        !this.delivering.has(sid) &&
        !this.timers.has(sid)
      ) {
        this.retryAttempts.delete(sid);
        this.scheduleDelivery(sid, 0);
        retried++;
      }
    }
    return { expired, cleaned, rerouted, retried };
  }

  /**
   * Stops delivery to a disposed/missing session and moves its undelivered items to where
   * they still matter: secretary updates to the latest live secretary session, subagent
   * results/messages to the dead child's parent (lead). Everything else is session-local
   * (job notices, reminders, system notices) and dropped.
   */
  private resolveDeadSessionRerouteTarget(
    sessionId: string,
    kind: InboxKind,
    parentSessionId?: string,
  ): string | undefined {
    const parentId =
      parentSessionId ??
      this.kernel.services
        .tryGet<InboxAgentServiceLike>("agents")
        ?.getByChildSessionId?.(sessionId)?.parentSessionId;
    const target =
      kind === "secretary.update"
        ? this.findLiveSecretarySessionId(sessionId)
        : kind === "agent.result" || kind === "agent.message"
          ? parentId
          : undefined;
    return target && target !== sessionId && this.isLiveSession(target)
      ? target
      : undefined;
  }

  private async handleDeadSession(
    sessionId: string,
    parentSessionId?: string,
    options?: { readonly forceDisposed?: boolean },
  ): Promise<{ readonly cleaned: number; readonly rerouted: number }> {
    this.cancelTimer(sessionId);
    this.debounceBatchStart.delete(sessionId);
    this.retryAttempts.delete(sessionId);
    this.pausedSessions.delete(sessionId);
    const summary = this.sessions.getSession(sessionId);
    const activelyDisposed = options?.forceDisposed === true || summary?.status === "disposed";
    if (!activelyDisposed && (await this.isSessionStillPersisted(sessionId))) {
      // Unloaded but persisted (kept on shutdown dispose, or not hydrated yet): its items
      // belong to it and are delivered once it is live again.
      return { cleaned: 0, rerouted: 0 };
    }
    const store = this.getInboxStore();
    const pending = await store.list(sessionId, { includeDelivered: false });
    if (pending.length === 0) {
      return { cleaned: 0, rerouted: 0 };
    }
    // Record handling up front so an in-flight enqueue that inserted the same record does
    // not reroute it a second time.
    for (const item of pending) {
      this.rememberHandledDeadItem(item.id);
    }
    let rerouted = 0;
    let cleaned = 0;
    const knownParentId =
      parentSessionId ??
      summary?.parentSessionId ??
      this.disposedSessionParents.get(sessionId);
    for (const item of pending) {
      const claimed = await store.markDelivered([item.id]);
      if (claimed === 0) {
        continue;
      }
      cleaned++;
      const target = this.resolveDeadSessionRerouteTarget(
        sessionId,
        item.kind,
        knownParentId,
      );
      if (!target) {
        continue;
      }
      await this.enqueue({
        sessionId: target,
        kind: item.kind,
        sourceId: item.sourceId,
        payload: item.payload,
        createdAt: item.createdAt,
      });
      rerouted++;
    }
    await store.clear(sessionId, { includeDelivered: true });
    await this.emitUpdated(sessionId);
    if (cleaned > 0) {
      console.warn("[session-inbox] Cleaned inbox items of a disposed session:", {
        sessionId,
        cleaned,
        rerouted,
      });
    }
    return { cleaned, rerouted };
  }

  private async isSessionStillPersisted(sessionId: string): Promise<boolean> {
    const kv = this.kernel.services.tryGet<Store>("store")?.kv;
    if (!kv) return false;
    const persisted = await kv
      .get<{ readonly status?: string }>(`session:${sessionId}`)
      .catch(() => undefined);
    return Boolean(persisted && persisted.status !== "disposed");
  }

  private isLiveSession(sessionId: string): boolean {
    const summary = this.sessions.getSession(sessionId);
    return Boolean(summary && summary.status !== "disposed");
  }

  private findLiveSecretarySessionId(excludeId: string): string | undefined {
    const secretary = this.kernel.services.tryGet<{ isEnabled?: () => boolean }>(
      "secretary",
    );
    if (
      secretary &&
      typeof secretary.isEnabled === "function" &&
      !secretary.isEnabled()
    ) {
      return undefined;
    }
    // `listSessions` is ordered by last activity: the first match is the current secretary.
    return this.sessions
      .listSessions()
      .find(
        (s) =>
          s.id !== excludeId &&
          s.metadata?.role === "secretary" &&
          !s.parentSessionId &&
          s.status !== "disposed",
      )?.id;
  }

  /**
   * Drains pending non-waking reminders (e.g. `handoffNoticeAt`, `agent.cc`, or
   * low-priority notices) so they can be attached to the next actual turn (such as
   * a user prompt) instead of waking an idle session on their own.
   */
  async drainNonWakingForTurn(sessionId: string): Promise<string | undefined> {
    if (this.shuttingDown) return undefined;
    const store = this.getInboxStore();
    const pending = await store.list(sessionId, { includeDelivered: false });
    const nonWaking = pending.filter((i) => isNonWakingInboxItem(i));
    if (nonWaking.length === 0) return undefined;
    const lines = nonWaking.map((item) => {
      const title = itemTitle(item);
      const body = itemBody(item).trim();
      const refUrl = defaultRefUrl(item);
      const concise = extractSummaryLine(body) || title;
      return `- ${concise}${refUrl ? ` (\`${refUrl}\`)` : ""}`;
    });
    await store.markDelivered(nonWaking.map((i) => i.id));
    await this.emitUpdated(sessionId);
    return `## Background Reminders (${lines.length})\n\n${lines.join("\n")}`;
  }

  private async maybeScheduleAfterTerminalTurn(sessionId: string): Promise<void> {
    if (this.shuttingDown) return;
    if (this.pausedSessions.has(sessionId)) return;
    if (this.delivering.has(sessionId)) return;
    // Preserve an active debounce window rather than shortening it to 20ms.
    if (this.timers.has(sessionId)) return;
    const pending = await this.getInboxStore().list(sessionId, {
      includeDelivered: false,
    });
    if (
      this.shuttingDown ||
      pending.length === 0 ||
      !pending.some((i) => !isNonWakingInboxItem(i))
    ) {
      return;
    }
    this.scheduleDelivery(
      sessionId,
      pending.some(isPriorityInboxItem) ? 0 : 20,
    );
  }

  isDeliveryHeld(sessionId: string): boolean {
    return (this.deliveryHolds.get(sessionId) ?? 0) > 0;
  }

  /**
   * Temporarily pauses automatic (non-forced) inbox delivery for `sessionId`
   * without marking it user-paused. Supports overlapping holds; returns an
   * idempotent release function that reschedules delivery when the last hold
   * is released and waking items remain.
   */
  holdDelivery(sessionId: string): () => void {
    this.deliveryHolds.set(sessionId, (this.deliveryHolds.get(sessionId) ?? 0) + 1);
    this.cancelTimer(sessionId);
    this.debounceBatchStart.delete(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.deliveryHolds.get(sessionId) ?? 1) - 1;
      if (next <= 0) {
        this.deliveryHolds.delete(sessionId);
        if (!this.shuttingDown) {
          void this.rescheduleAfterHoldRelease(sessionId).catch((err: unknown) => {
            console.warn("[session-inbox] Failed to reschedule after hold release:", {
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      } else {
        this.deliveryHolds.set(sessionId, next);
      }
    };
  }

  private async rescheduleAfterHoldRelease(sessionId: string): Promise<void> {
    if (
      this.shuttingDown ||
      this.isDeliveryHeld(sessionId) ||
      this.pausedSessions.has(sessionId) ||
      this.delivering.has(sessionId)
    ) {
      return;
    }
    const pending = await this.getInboxStore().list(sessionId, {
      includeDelivered: false,
    });
    if (
      this.shuttingDown ||
      this.isDeliveryHeld(sessionId) ||
      this.pausedSessions.has(sessionId) ||
      this.delivering.has(sessionId)
    ) {
      return;
    }
    if (pending.some((i) => !isNonWakingInboxItem(i))) {
      this.scheduleDelivery(sessionId);
    }
  }

  scheduleDelivery(sessionId: string, overrideDelayMs?: number): void {
    if (this.shuttingDown) {
      return;
    }
    const summary = this.sessions.getSession(sessionId);
    if (!summary || summary.status === "disposed") {
      this.cancelTimer(sessionId);
      this.debounceBatchStart.delete(sessionId);
      return;
    }
    if (summary.archived || this.pausedSessions.has(sessionId) || this.isDeliveryHeld(sessionId)) {
      return;
    }
    const cfg = this.readConfig(summary.cwd);
    const rawDelay = Math.max(
      0,
      overrideDelayMs !== undefined ? overrideDelayMs : cfg.mergeWindowMs,
    );
    let delay = rawDelay;
    if (rawDelay > 0) {
      const now = Date.now();
      let batchStart = this.debounceBatchStart.get(sessionId);
      if (batchStart === undefined) {
        batchStart = now;
        this.debounceBatchStart.set(sessionId, batchStart);
      }
      // Bounded debounce window: coalesce bursts within `rawDelay`, but never starve.
      const maxWaitMs = Math.max(rawDelay * 3, 10_000);
      const remainingMaxWait = Math.max(0, batchStart + maxWaitMs - now);
      delay = Math.min(rawDelay, remainingMaxWait);
    } else {
      this.debounceBatchStart.delete(sessionId);
    }

    this.cancelTimer(sessionId);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.debounceBatchStart.delete(sessionId);
      void this.deliver(sessionId, { force: false }).catch((err: unknown) => {
        console.error("[session-inbox] Scheduled delivery threw unexpectedly:", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, delay);
    this.timers.set(sessionId, timer);
  }

  async hasDeliverablePending(sessionId: string): Promise<boolean> {
    if (
      this.shuttingDown ||
      this.delivering.has(sessionId) ||
      this.pausedSessions.has(sessionId) ||
      this.isDeliveryHeld(sessionId) ||
      this.sessions.isDraining()
    ) {
      return false;
    }
    const summary = this.sessions.getSession(sessionId);
    if (!summary || summary.status === "disposed" || summary.archived) {
      return false;
    }
    const pending = await this.getInboxStore().list(sessionId, {
      includeDelivered: false,
    });
    if (pending.length === 0) {
      return false;
    }
    const awaitingUser = this.isSessionAwaitingUserForSilence(summary);
    const candidates = awaitingUser
      ? pending.filter((i) => !isSilenceNoticeItem(i))
      : pending;
    return candidates.some((i) => !isNonWakingInboxItem(i));
  }

  async deliver(
    sessionId: string,
    options: { readonly force?: boolean } = {},
  ): Promise<SessionInboxDeliverResult> {
    if (this.shuttingDown) {
      return { delivered: false, count: 0, reason: "disposed" };
    }
    const force = options.force === true;
    this.cancelTimer(sessionId);
    this.debounceBatchStart.delete(sessionId);

    if (force) {
      this.pausedSessions.delete(sessionId);
      this.retryAttempts.delete(sessionId);
    }

    if (this.delivering.has(sessionId)) {
      return { delivered: false, count: 0, reason: "busy" };
    }
    if (!force && this.isDeliveryHeld(sessionId)) {
      return { delivered: false, count: 0, reason: "paused" };
    }
    // Upgrade drain: items stay pending; the new Core delivers them on hydrate.
    if (!force && this.sessions.isDraining()) {
      return { delivered: false, count: 0, reason: "busy" };
    }

    const dropGen = this.dropGenerations.get(sessionId) ?? 0;
    const store = this.getInboxStore();
    const pending = await store.list(sessionId, { includeDelivered: false });
    if (pending.length === 0) {
      await this.emitUpdated(sessionId);
      return { delivered: false, count: 0, reason: "empty" };
    }
    if (!force && !pending.some((i) => !isNonWakingInboxItem(i))) {
      return { delivered: false, count: 0, reason: "empty" };
    }

    const summary = this.sessions.getSession(sessionId);
    if (!summary) {
      await this.handleDeadSession(sessionId);
      return { delivered: false, count: 0, reason: "missing_session" };
    }
    if (summary.status === "disposed") {
      await this.handleDeadSession(sessionId, summary.parentSessionId, {
        forceDisposed: true,
      });
      return { delivered: false, count: 0, reason: "disposed" };
    }
    if (summary.archived) {
      return { delivered: false, count: 0, reason: "archived" };
    }
    if (summary.metadata?.role === "secretary") {
      const secretary = this.kernel.services.tryGet<{ isEnabled?: () => boolean }>(
        "secretary",
      );
      if (
        secretary &&
        typeof secretary.isEnabled === "function" &&
        !secretary.isEnabled()
      ) {
        return { delivered: false, count: 0, reason: "paused" };
      }
    }
    if (!force && this.pausedSessions.has(sessionId)) {
      return { delivered: false, count: 0, reason: "paused" };
    }

    const cfg = this.readConfig(summary.cwd);

    // If user has queued prompts and userPromptFirst is enabled, let user prompts go first.
    if (
      !force &&
      cfg.userPromptFirst &&
      this.sessions.hasQueuedUserPrompts(sessionId)
    ) {
      return { delivered: false, count: 0, reason: "user_queue_first" };
    }

    // Defer auto-delivery while a restarted session is awaiting triggerAutoResume()
    // so its restart recovery brief is delivered first without being preempted.
    if (!force && this.sessions.willAutoResume(sessionId)) {
      return { delivered: false, count: 0, reason: "busy" };
    }

    // Reminders (`remind_me`) are their own system turn: never steered into a
    // running turn, never merged with background reports.
    // High-priority items (e.g. actionable autopilot events for Secretary) are
    // delivered first without merging into normal background reports, and may steer non-user turns.
    const reminders = pending.filter(isReminderItem);
    const priorityItems = pending.filter(isPriorityInboxItem);
    if (reminders.length > 0 && priorityItems.length === 0 && summary.status !== "running") {
      // A tripped auto-continue breaker holds reminders until a human resets it.
      const decision = getAutoContinueGuard(this.kernel)?.check(sessionId, "reminder", summary.outcome);
      if (decision && !decision.allow) {
        return { delivered: false, count: 0, reason: "busy" };
      }
      return this.deliverReminders(sessionId, reminders);
    }
    const rawBatch =
      priorityItems.length > 0
        ? priorityItems
        : reminders.length > 0
          ? pending.filter((p) => !isReminderItem(p))
          : pending;
    const awaitingUser = !force && this.isSessionAwaitingUserForSilence(summary);
    let batch = awaitingUser
      ? rawBatch.filter((p) => !isSilenceNoticeItem(p))
      : rawBatch;
    if (batch.length === 0 || (!force && !batch.some((i) => !isNonWakingInboxItem(i)))) {
      return { delivered: false, count: 0, reason: awaitingUser ? "paused" : "busy" };
    }

    if (this.sessions.isSteering(sessionId)) {
      return { delivered: false, count: 0, reason: "busy" };
    }

    // If parent session is currently running, either steer it when configured and supported,
    // or wait for turn end. `delivering` is held until the delivered turn ends, so reports
    // arriving meanwhile are merged into one follow-up delivery.
    // Never steer into a user-started turn or an in-progress context handoff.
    const canSteerRunning =
      summary.status === "running" &&
      cfg.steerWhileRunning === true &&
      !this.sessions.isUserTurnActive(sessionId) &&
      !this.sessions.isContextHandoffInProgress(sessionId) &&
      this.sessions.supportsSteer(sessionId);

    if (summary.status === "running" && !canSteerRunning) {
      return { delivered: false, count: 0, reason: "busy" };
    }

    // Never steer a `silence:*` notice into a running turn; leave it pending
    // so it is revalidated at turn end once the lead finishes dispatching teammates.
    if (canSteerRunning && batch.some(isSilenceNoticeItem)) {
      batch = batch.filter((p) => !isSilenceNoticeItem(p));
      if (batch.length === 0 || (!force && !batch.some((i) => !isNonWakingInboxItem(i)))) {
        return { delivered: false, count: 0, reason: "busy" };
      }
    }

    const agentSvc = this.kernel.services.tryGet<InboxAgentServiceLike>("agents");
    // The child's subagent turn is still settling (post-turn follow-up, yield reminder):
    // starting an inbox turn now would race it into SESSION_BUSY.
    if (summary.status !== "running" && agentSvc?.isChildTurnPending?.(sessionId)) {
      this.scheduleDelivery(sessionId, CHILD_TURN_PENDING_RECHECK_MS);
      return { delivered: false, count: 0, reason: "busy" };
    }

    this.delivering.add(sessionId);
    let ids: string[] = [];
    try {
      // Revalidate pending `silence:*` notices before delivery.
      let validBatch: InboxRecord[] = [...batch];
      let hadDeferredSilence = false;
      let silenceValidationError: string | undefined;
      if (agentSvc?.revalidateSilenceNotice && validBatch.some(isSilenceNoticeItem)) {
        const nextBatch: InboxRecord[] = [];
        const withdrawnSilence: InboxRecord[] = [];
        for (const item of validBatch) {
          if (!isSilenceNoticeItem(item)) {
            nextBatch.push(item);
            continue;
          }
          const fp = item.sourceId.slice("silence:".length);
          let decision: "keep" | "withdraw" | "defer";
          try {
            decision = await agentSvc.revalidateSilenceNotice(sessionId, fp);
          } catch (valErr) {
            // Never lose the item if validation throws; leave it pending for retry.
            const errMsg = valErr instanceof Error ? valErr.message : String(valErr);
            silenceValidationError = errMsg;
            console.warn("[session-inbox] Silence notice revalidation threw; keeping item pending:", {
              sessionId,
              itemId: item.id,
              error: errMsg,
            });
            continue;
          }
          if (decision === "withdraw") {
            withdrawnSilence.push(item);
          } else if (decision === "defer") {
            hadDeferredSilence = true;
          } else {
            nextBatch.push(item);
          }
        }
        if (withdrawnSilence.length > 0) {
          await this.withdrawSilenceItems(sessionId, withdrawnSilence, store, agentSvc);
        }
        validBatch = nextBatch;
        if (
          validBatch.length === 0 ||
          (!force && !validBatch.some((i) => !isNonWakingInboxItem(i)))
        ) {
          if (silenceValidationError !== undefined) {
            return {
              delivered: false,
              count: 0,
              reason: "error",
              error: silenceValidationError,
            };
          }
          return {
            delivered: false,
            count: 0,
            reason: hadDeferredSilence ? "paused" : "empty",
          };
        }
      }

      // Synchronous recheck right before starting the turn, because session state
      // or active teammates can change during async revalidation above.
      let latestSummary = this.sessions.getSession(sessionId);
      if (!latestSummary) {
        await this.handleDeadSession(sessionId);
        return { delivered: false, count: 0, reason: "missing_session" };
      }
      if (latestSummary.status === "disposed") {
        await this.handleDeadSession(sessionId, latestSummary.parentSessionId, {
          forceDisposed: true,
        });
        return { delivered: false, count: 0, reason: "disposed" };
      }
      if (latestSummary.archived) {
        return { delivered: false, count: 0, reason: "archived" };
      }
      if (latestSummary.metadata?.role === "secretary") {
        const secretary = this.kernel.services.tryGet<{ isEnabled?: () => boolean }>(
          "secretary",
        );
        if (
          secretary &&
          typeof secretary.isEnabled === "function" &&
          !secretary.isEnabled()
        ) {
          return { delivered: false, count: 0, reason: "paused" };
        }
      }
      if (!force && (this.pausedSessions.has(sessionId) || this.isDeliveryHeld(sessionId))) {
        return { delivered: false, count: 0, reason: "paused" };
      }
      // If items were dropped while this delivery was in flight (e.g. across a hold),
      // exclude them so dropped reports can never start or steer a turn.
      if ((this.dropGenerations.get(sessionId) ?? 0) !== dropGen) {
        const stillPending = new Set(
          (await store.list(sessionId, { includeDelivered: false })).map((i) => i.id),
        );
        validBatch = validBatch.filter((i) => stillPending.has(i.id));
        if (
          validBatch.length === 0 ||
          (!force && !validBatch.some((i) => !isNonWakingInboxItem(i)))
        ) {
          return { delivered: false, count: 0, reason: "empty" };
        }
      }

      if (validBatch.some(isSilenceNoticeItem)) {
        if (!force && this.isSessionAwaitingUserForSilence(latestSummary)) {
          validBatch = validBatch.filter((p) => !isSilenceNoticeItem(p));
          hadDeferredSilence = true;
        } else if (latestSummary.status === "running") {
          validBatch = validBatch.filter((p) => !isSilenceNoticeItem(p));
          hadDeferredSilence = true;
        } else if (agentSvc?.hasActiveDescendantAgents?.(sessionId)) {
          const lateStale = validBatch.filter(isSilenceNoticeItem);
          validBatch = validBatch.filter((p) => !isSilenceNoticeItem(p));
          await this.withdrawSilenceItems(sessionId, lateStale, store, agentSvc);
          latestSummary = this.sessions.getSession(sessionId);
          if (!latestSummary || latestSummary.status === "disposed") {
            return { delivered: false, count: 0, reason: "disposed" };
          }
          if (latestSummary.archived) {
            return { delivered: false, count: 0, reason: "archived" };
          }
        }
        if (
          validBatch.length === 0 ||
          (!force && !validBatch.some((i) => !isNonWakingInboxItem(i)))
        ) {
          return {
            delivered: false,
            count: 0,
            reason: hadDeferredSilence ? "paused" : "empty",
          };
        }
      }

      const canSteerNow =
        latestSummary.status === "running" &&
        cfg.steerWhileRunning === true &&
        !this.sessions.isUserTurnActive(sessionId) &&
        !this.sessions.isContextHandoffInProgress(sessionId) &&
        this.sessions.supportsSteer(sessionId);
      if (latestSummary.status === "running" && !canSteerNow) {
        return { delivered: false, count: 0, reason: "busy" };
      }

      ids = validBatch.map((p) => p.id);
      const prompts = this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
      const inboxHeader = prompts?.show("inbox.result", latestSummary.cwd).content;
      const formatted = formatInboxDelivery(validBatch, cfg.maxItemChars, inboxHeader);

      // Synchronously validate & start the turn first so SESSION_BUSY leaves items undelivered.
      const turnPromise = canSteerNow
        ? (
            await this.sessions.steerSession(sessionId, {
              input: { text: formatted.text },
              promptOptions: { source: "inbox", inboxMeta: formatted.meta },
            })
          ).turn
        : this.sessions.beginPrompt(
            sessionId,
            { text: formatted.text },
            { source: "inbox", inboxMeta: formatted.meta },
          );

      // Notify AgentService if this inbox delivery started a turn in a child subagent session
      agentSvc?.trackInboxTurn?.(sessionId, turnPromise);

      await store.markDelivered(ids);
      this.retryAttempts.delete(sessionId);
      await this.emitUpdated(sessionId);

      // Await turn completion, logging any turn error without swallowing silently
      let sessionGone = false;
      await turnPromise.catch((err: unknown) => {
        if (isSessionDisposedError(err)) {
          sessionGone = true;
          return;
        }
        console.error("[session-inbox] Delivered turn ended with error:", {
          sessionId,
          itemIds: ids,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      if (sessionGone) {
        return { delivered: true, count: ids.length };
      }

      // Check if more items arrived during the turn
      const remaining = await store.list(sessionId, { includeDelivered: false });
      if (
        remaining.some((i) => !isNonWakingInboxItem(i)) &&
        !this.pausedSessions.has(sessionId)
      ) {
        this.scheduleDelivery(
          sessionId,
          remaining.some(isPriorityInboxItem) ? 0 : 20,
        );
      }

      return { delivered: true, count: ids.length };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const settled = await this.settleUnstartedDelivery(sessionId, err);
      if (settled) {
        return settled;
      }
      console.error("[session-inbox] Failed to deliver inbox items:", {
        sessionId,
        itemIds: ids,
        error: msg,
      });
      await store.incrementAttempt(ids).catch((incErr: unknown) => {
        console.error("[session-inbox] Failed to increment inbox attempt count:", {
          sessionId,
          itemIds: ids,
          error: incErr instanceof Error ? incErr.message : String(incErr),
        });
      });
      const attempt = (this.retryAttempts.get(sessionId) ?? 0) + 1;
      this.retryAttempts.set(sessionId, attempt);
      if (attempt <= this.maxRetryAttempts && !this.pausedSessions.has(sessionId)) {
        const backoffMs = Math.min(
          this.maxRetryDelayMs,
          this.baseRetryDelayMs * 2 ** (attempt - 1),
        );
        this.scheduleDelivery(sessionId, backoffMs);
      }
      return { delivered: false, count: 0, reason: "error", error: msg };
    } finally {
      this.delivering.delete(sessionId);
    }
  }

  /**
   * Withdraws stale `silence:*` inbox items, clears any matching dedupe keys, and releases
   * their silence-watch fingerprints (in memory and persisted kv) so a genuine later gap
   * can notify again.
   */
  private async withdrawSilenceItems(
    sessionId: string,
    items: readonly InboxRecord[],
    store: InboxStore,
    agentSvc?: InboxAgentServiceLike,
  ): Promise<void> {
    if (items.length === 0) return;
    const ids = items.map((i) => i.id);
    if (store.delete) {
      await store.delete(ids);
    } else {
      await store.markDelivered(ids);
    }
    for (const item of items) {
      const dedupeKey = this.extractDeliveryDedupeKey(
        item.sessionId,
        item.kind,
        item.sourceId,
        item.payload,
      );
      if (dedupeKey) {
        this.seenDeliveryKeys.delete(dedupeKey);
      }
      const fp = item.sourceId.slice("silence:".length);
      if (fp && agentSvc?.releaseSilenceFingerprint) {
        try {
          await agentSvc.releaseSilenceFingerprint(sessionId, fp);
        } catch (err) {
          console.warn("[session-inbox] Failed to release silence fingerprint:", {
            sessionId,
            fingerprint: fp,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    await this.emitUpdated(sessionId);
  }

  /**
   * Starts one `source: "system"` / `noticeKind: "reminder"` turn carrying the reminder prompts
   * the model wrote for itself, plus when each was set and how long ago.
   */
  private async deliverReminders(
    sessionId: string,
    reminders: readonly InboxRecord[],
  ): Promise<SessionInboxDeliverResult> {
    const store = this.getInboxStore();
    const ids = reminders.map((r) => r.id);
    this.delivering.add(sessionId);
    try {
      const turnPromise = this.sessions.beginPrompt(
        sessionId,
        { text: formatReminderDelivery(reminders, Date.now()) },
        { source: "system", noticeKind: "reminder" },
      );
      const agentSvc = this.kernel.services.tryGet<{
        trackInboxTurn?(childSessionId: string, turn: Promise<void>): void;
      }>("agents");
      agentSvc?.trackInboxTurn?.(sessionId, turnPromise);
      await store.markDelivered(ids);
      this.retryAttempts.delete(sessionId);
      await this.emitUpdated(sessionId);
      let sessionGone = false;
      await turnPromise.catch((err: unknown) => {
        if (isSessionDisposedError(err)) {
          sessionGone = true;
          return;
        }
        console.error("[session-inbox] Reminder turn ended with error:", {
          sessionId,
          itemIds: ids,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      if (sessionGone) {
        return { delivered: true, count: ids.length };
      }
      const remaining = await store.list(sessionId, { includeDelivered: false });
      if (
        remaining.some((i) => !isNonWakingInboxItem(i)) &&
        !this.pausedSessions.has(sessionId)
      ) {
        this.scheduleDelivery(
          sessionId,
          remaining.some(isPriorityInboxItem) ? 0 : 20,
        );
      }
      return { delivered: true, count: ids.length };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const settled = await this.settleUnstartedDelivery(sessionId, err);
      if (settled) {
        return settled;
      }
      await store.incrementAttempt(ids).catch(() => {});
      const attempt = (this.retryAttempts.get(sessionId) ?? 0) + 1;
      this.retryAttempts.set(sessionId, attempt);
      if (attempt <= this.maxRetryAttempts && !this.pausedSessions.has(sessionId)) {
        this.scheduleDelivery(
          sessionId,
          Math.min(this.maxRetryDelayMs, this.baseRetryDelayMs * 2 ** (attempt - 1)),
        );
      }
      return { delivered: false, count: 0, reason: "error", error: msg };
    } finally {
      this.delivering.delete(sessionId);
    }
  }

  /**
   * A delivery whose turn could not start because the session is busy or gone is not a
   * failed attempt: busy items stay pending for the next terminal-turn event (or the
   * sweep), items of a dead session are rerouted/cleaned. Returns undefined for real errors.
   */
  private async settleUnstartedDelivery(
    sessionId: string,
    err: unknown,
  ): Promise<SessionInboxDeliverResult | undefined> {
    if (isSessionBusyError(err)) {
      return { delivered: false, count: 0, reason: "busy" };
    }
    if (isSessionDisposedError(err)) {
      const summary = this.sessions.getSession(sessionId);
      await this.handleDeadSession(sessionId, summary?.parentSessionId, {
        forceDisposed: summary?.status === "disposed",
      });
      return { delivered: false, count: 0, reason: "disposed" };
    }
    return undefined;
  }
}

function groupBySession(records: readonly InboxRecord[]): Map<string, InboxRecord[]> {
  const bySession = new Map<string, InboxRecord[]>();
  for (const r of records) {
    let list = bySession.get(r.sessionId);
    if (!list) {
      list = [];
      bySession.set(r.sessionId, list);
    }
    list.push(r);
  }
  return bySession;
}

function isReminderItem(item: InboxRecord): boolean {
  return item.kind === "schedule.result" && item.payload.reminder === true;
}

function isPriorityInboxItem(item: InboxRecord): boolean {
  return item.payload.priority === "high";
}

function formatElapsed(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Minimal system-turn text: the model's own prompt, when it was set, and the time since. */
export function formatReminderDelivery(reminders: readonly InboxRecord[], now: number): string {
  return reminders
    .map((r) => {
      const setAt = typeof r.payload.setAt === "number" ? r.payload.setAt : r.createdAt;
      const body = typeof r.payload.body === "string" ? r.payload.body.trim() : "";
      const repeat = typeof r.payload.cron === "string" ? `, repeats \`${r.payload.cron}\`` : "";
      return `Reminder you set at ${new Date(setAt).toISOString()} (${formatElapsed(now - setAt)} ago${repeat}; id \`${r.sourceId}\`):\n\n${body}`;
    })
    .join("\n\n---\n\n");
}
