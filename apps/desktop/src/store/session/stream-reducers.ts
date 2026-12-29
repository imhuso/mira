import {
  resolveContextTokens,
  type ModelInfo,
  type ModelRef,
  type PermissionMode,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type ThinkingLevel,
  type TokenUsage,
  type UserAttachment,
} from "@mira/runtime-api";
import { isUserPromptDisplay, type UserPromptDisplay } from "@mira/ui-api";
import type { ConnectionState } from "../../lib/core-client.ts";
import { stripSubagentPromptBoilerplate } from "../../lib/prompt-display.ts";
import { parseModelRefString } from "../../lib/turn-metrics.ts";
import type {
  ApprovalItem,
  AssistantSegment,
  ChatMessage,
  DesktopLeadCandidatesState,
  DesktopModelEntry,
  DesktopProviderView,
  DesktopRuntimeEntry,
  DesktopTierView,
  MessageUserShell,
  PluginInfoRecord,
  ProviderLoginState,
  SessionRetryState,
  SessionSummary,
  SessionUsage,
  SystemNoticeKind,
  TurnMetrics,
  TurnStepUsage,
} from "./types.ts";
import { MAX_TURN_STEP_SAMPLES } from "./types.ts";

let msgCounter = 0;

export function resetMsgCounter(): void {
  msgCounter = 0;
}

/** Validated start-prompt fields of a `session.user_prompt` payload. */
export function pickPromptDisplayFields(
  payload: { readonly display?: unknown; readonly programmatic?: unknown } | undefined,
): Pick<ChatMessage, "display" | "programmatic"> {
  const display = payload?.display;
  return {
    ...(isUserPromptDisplay(display) ? { display } : {}),
    ...(payload?.programmatic === true ? { programmatic: true } : {}),
  };
}

/**
 * Attaches Core's display data to a user message that was already added locally.
 * Targets the turn's own message and falls back to the latest user message.
 * Returns the same list when there is nothing to attach.
 */
export function mergePromptDisplayIntoMessages(
  list: readonly ChatMessage[],
  payload: { readonly display?: unknown; readonly programmatic?: unknown },
  turnIndex?: number,
): readonly ChatMessage[] {
  const fields = pickPromptDisplayFields(payload);
  if (!fields.display) return list;
  const users = list.filter((m) => m.role === "user" && !m.addedToTurn);
  const target =
    (turnIndex !== undefined
      ? (users.find((m) => m.checkpoint?.turnIndex === turnIndex) ?? users[turnIndex])
      : undefined) ?? users[users.length - 1];
  if (!target) return list;
  return list.map((m) => (m === target ? { ...m, ...fields } : m));
}

export type PendingDeltaChunk =
  | {
      readonly kind: "text" | "thinking";
      readonly text: string;
      readonly ts: number;
    }
  | {
      readonly kind: "tool.stream";
      readonly toolId: string;
      readonly chunk: string;
      readonly output: unknown;
      readonly progress: NonNullable<
        Extract<RuntimeEvent, { type: "tool.update" }>["progress"]
      >;
      readonly ts: number;
    }
  | {
      readonly kind: "shell.output";
      readonly runId: string;
      readonly output?: string;
      readonly chunk?: string;
      readonly truncated?: boolean;
      readonly ts: number;
    };

export const pendingDeltas = new Map<string, PendingDeltaChunk[]>();
export const draftMeta = new Map<
  string,
  {
    projectCwd?: string;
    systemPrompt?: string;
    worktree?: boolean;
    teamMode?: boolean;
    permissionMode?: PermissionMode;
    thinkingLevel?: ThinkingLevel;
  }
>();
export const streamingMessageIdBySession = new Map<string, string>();
let staleHistoryVersionSeq = 0;

export function markSessionHistoryStale(
  prev: Readonly<Record<string, number>> | undefined,
  sessionId: string,
): Readonly<Record<string, number>> {
  return {
    ...(prev ?? {}),
    [sessionId]: ++staleHistoryVersionSeq,
  };
}

export function markSessionsHistoryStale(
  prev: Readonly<Record<string, number>> | undefined,
  sessionIds: Iterable<string>,
): Readonly<Record<string, number>> {
  const base = prev ?? {};
  let next: Record<string, number> | null = null;
  for (const id of sessionIds) {
    if (!id) continue;
    if (!next) {
      next = { ...base };
    }
    next[id] = ++staleHistoryVersionSeq;
  }
  return next ?? base;
}

export function clearSessionHistoryStale(
  prev: Readonly<Record<string, number>> | undefined,
  sessionId: string,
  expectedVersion?: number,
): Readonly<Record<string, number>> {
  if (!prev || !(sessionId in prev)) {
    return prev ?? {};
  }
  if (expectedVersion !== undefined && prev[sessionId] !== expectedVersion) {
    return prev;
  }
  const { [sessionId]: _, ...rest } = prev;
  return rest;
}
export const retryingSessions = new Set<string>();
export const abortedDraftIds = new Set<string>();

/**
 * Mirrors Core's `session.history` `maxToolOutputChars` cap so a live session
 * cannot retain arbitrarily large tool outputs in the WebView heap while a
 * reloaded transcript is already bounded to the same budget.
 */
export const MAX_LIVE_TOOL_OUTPUT_CHARS = 32_768;
export const MAX_LIVE_TOOL_STREAM_CHARS = 65_536;

export function truncateLiveToolOutput<T>(value: T): T {
  if (typeof value !== "string" || value.length <= MAX_LIVE_TOOL_OUTPUT_CHARS) {
    return value;
  }
  const omitted = value.length - MAX_LIVE_TOOL_OUTPUT_CHARS;
  return `${value.slice(0, MAX_LIVE_TOOL_OUTPUT_CHARS)}\n… [truncated ${omitted} chars]` as T;
}

export function nextMessageId(): string {
  return `msg-${Date.now()}-${++msgCounter}`;
}

export function nextSegmentId(): string {
  return `seg-${++msgCounter}`;
}

export function createInitialTurnMetrics(startedAt: number): TurnMetrics {
  return {
    startedAt,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    steps: 0,
  };
}

export function markFirstToken(msg: ChatMessage, now: number): TurnMetrics {
  const prev = msg.turnMetrics ?? createInitialTurnMetrics(msg.timestamp || now);
  if (prev.firstTokenAt !== undefined) {
    return prev;
  }
  return {
    ...prev,
    firstTokenAt: now,
  };
}

/**
 * Folds one model call's usage into a turn's metrics. Shared by the live
 * stream reducer and history replay so both paths produce identical state.
 */
export function accumulateTurnUsage(
  prev: TurnMetrics,
  tokens: TokenUsage,
  cost?: number,
  maxStepSamples: number = MAX_TURN_STEP_SAMPLES,
  thinkingLevel?: TurnMetrics["thinkingLevel"],
): TurnMetrics {
  const inp = tokens.inputTokens ?? 0;
  const out = tokens.outputTokens ?? 0;
  const cacheRead = tokens.cacheReadTokens ?? 0;
  const cacheWrite = tokens.cacheWriteTokens ?? 0;
  const reasoning = tokens.reasoningTokens ?? 0;
  const hasExplicitContext =
    typeof tokens.contextTokens === "number" &&
    Number.isFinite(tokens.contextTokens);
  const contextTokens = resolveContextTokens(tokens, { includeOutput: true });
  const upstream = inp + cacheRead + cacheWrite;
  const hasCost = typeof cost === "number" && Number.isFinite(cost);
  const nextCost = hasCost ? (prev.cost ?? 0) + cost : prev.cost;
  const step = prev.steps + 1;
  let stepUsages = prev.stepUsages;
  let peakUpstreamTokens = prev.peakUpstreamTokens;
  if (!hasExplicitContext) {
    const sample: TurnStepUsage = {
      step,
      inputTokens: inp,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: out,
    };
    const prevSamples = prev.stepUsages ?? [];
    const limit = Math.max(1, Math.floor(maxStepSamples));
    stepUsages =
      prevSamples.length >= limit
        ? [...prevSamples.slice(prevSamples.length - limit + 1), sample]
        : [...prevSamples, sample];
    peakUpstreamTokens =
      upstream > 0
        ? Math.max(prev.peakUpstreamTokens ?? 0, upstream)
        : prev.peakUpstreamTokens;
  }
  return {
    ...prev,
    inputTokens: prev.inputTokens + inp,
    outputTokens: prev.outputTokens + out,
    cacheReadTokens: prev.cacheReadTokens + cacheRead,
    cacheWriteTokens: prev.cacheWriteTokens + cacheWrite,
    reasoningTokens: prev.reasoningTokens + reasoning,
    ...(nextCost !== undefined ? { cost: nextCost } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    steps: step,
    ...(contextTokens > 0 ? { contextTokens } : {}),
    ...(stepUsages !== undefined ? { stepUsages } : {}),
    ...(peakUpstreamTokens !== undefined ? { peakUpstreamTokens } : {}),
  };
}

export function applyTurnUsage(
  msg: ChatMessage,
  tokens: TokenUsage,
  cost?: number,
  thinkingLevel?: TurnMetrics["thinkingLevel"],
): TurnMetrics {
  const prev = msg.turnMetrics ?? createInitialTurnMetrics(msg.timestamp);
  return accumulateTurnUsage(prev, tokens, cost, undefined, thinkingLevel);
}

export function finalizeTurnMetrics(
  msg: ChatMessage,
  endedAt: number,
): TurnMetrics {
  const prev = msg.turnMetrics ?? createInitialTurnMetrics(msg.timestamp || endedAt);
  return {
    ...prev,
    endedAt,
  };
}

export function closeOpenThinking(
  segments: readonly AssistantSegment[],
  now: number,
): AssistantSegment[] {
  let changed = false;
  const next = segments.map((seg) => {
    if (seg.kind === "thinking" && seg.endedAt === undefined) {
      changed = true;
      return { ...seg, endedAt: now };
    }
    return seg;
  });
  return changed ? next : [...segments];
}

export function appendThinkingDelta(
  msg: ChatMessage,
  deltaText: string,
  now: number,
): ChatMessage {
  if (!deltaText) return msg;
  const prevSegs = msg.segments ?? [];
  const last = prevSegs[prevSegs.length - 1];
  let nextSegs: AssistantSegment[];
  if (last?.kind === "thinking") {
    nextSegs = [
      ...prevSegs.slice(0, -1),
      { ...last, text: last.text + deltaText },
    ];
  } else {
    nextSegs = [
      ...closeOpenThinking(prevSegs, now),
      {
        kind: "thinking",
        id: nextSegmentId(),
        text: deltaText,
        startedAt: now,
      },
    ];
  }
  const sep =
    msg.thinking.length > 0 &&
    last?.kind !== "thinking" &&
    !msg.thinking.endsWith("\n") &&
    !deltaText.startsWith("\n")
      ? "\n\n"
      : "";
  return {
    ...msg,
    thinking: msg.thinking + sep + deltaText,
    segments: nextSegs,
    turnMetrics: markFirstToken(msg, now),
  };
}

export function appendTextDelta(
  msg: ChatMessage,
  deltaText: string,
  now: number,
): ChatMessage {
  if (!deltaText) return msg;
  const prevSegs = msg.segments ?? [];
  const last = prevSegs[prevSegs.length - 1];
  let nextSegs: AssistantSegment[];
  let nextFullText: string;

  if (last?.kind === "text") {
    nextSegs = [
      ...prevSegs.slice(0, -1),
      { ...last, text: last.text + deltaText },
    ];
    nextFullText = msg.text + deltaText;
  } else {
    nextSegs = [
      ...closeOpenThinking(prevSegs, now),
      {
        kind: "text",
        id: nextSegmentId(),
        text: deltaText,
      },
    ];
    const needsBreak =
      msg.text.length > 0 &&
      !msg.text.endsWith("\n") &&
      !deltaText.startsWith("\n");
    nextFullText = needsBreak ? `${msg.text}\n\n${deltaText}` : msg.text + deltaText;
  }
  return {
    ...msg,
    text: nextFullText,
    segments: nextSegs,
    turnMetrics: markFirstToken(msg, now),
  };
}

export function appendToolSegment(
  segments: readonly AssistantSegment[] | undefined,
  toolId: string,
  now: number,
): AssistantSegment[] {
  const closed = closeOpenThinking(segments ?? [], now);
  const last = closed[closed.length - 1];
  if (last?.kind === "tools") {
    if (last.toolIds.includes(toolId)) {
      return closed;
    }
    return [
      ...closed.slice(0, -1),
      { ...last, toolIds: [...last.toolIds, toolId] },
    ];
  }
  return [
    ...closed,
    {
      kind: "tools",
      id: nextSegmentId(),
      toolIds: [toolId],
    },
  ];
}

export function expireSessionApprovals(
  approvalsBySession: Record<string, readonly ApprovalItem[]>,
  sessionId: string,
): Record<string, readonly ApprovalItem[]> {
  const list = approvalsBySession[sessionId];
  if (!list?.some((a) => a.status === "pending")) {
    return approvalsBySession;
  }
  return {
    ...approvalsBySession,
    [sessionId]: list.map((a) =>
      a.status === "pending"
        ? { ...a, status: "expired" as const, submitting: false }
        : a,
    ),
  };
}

function approvalMatchesTarget(
  item: ApprovalItem,
  matcher: { readonly requestId?: string; readonly toolCallId?: string },
): boolean {
  if (matcher.requestId && item.id === matcher.requestId) {
    return true;
  }
  if (matcher.toolCallId) {
    if (item.id === matcher.toolCallId) {
      return true;
    }
    const detail = item.detail;
    if (
      detail &&
      typeof detail === "object" &&
      !Array.isArray(detail) &&
      (detail as Record<string, unknown>).toolCallId === matcher.toolCallId
    ) {
      return true;
    }
  }
  return false;
}

export function resolveApprovalAcrossSessions(
  approvalsBySession: Record<string, readonly ApprovalItem[]>,
  matcher: { readonly requestId?: string; readonly toolCallId?: string },
  resolution: {
    readonly status: "allowed" | "denied" | "expired";
    readonly scope?: ApprovalItem["scope"];
    readonly reason?: string;
  },
): Record<string, readonly ApprovalItem[]> {
  if (!matcher.requestId && !matcher.toolCallId) {
    return approvalsBySession;
  }
  let changed = false;
  const next: Record<string, readonly ApprovalItem[]> = {};
  for (const [sid, list] of Object.entries(approvalsBySession)) {
    let listChanged = false;
    const updated = list.map((item) => {
      if (
        (item.status !== "pending" && !item.submitting) ||
        !approvalMatchesTarget(item, matcher)
      ) {
        return item;
      }
      listChanged = true;
      if (resolution.status === "allowed") {
        return {
          ...item,
          status: "allowed" as const,
          ...(resolution.scope ? { scope: resolution.scope } : {}),
          submitting: false,
          error: undefined,
        };
      }
      if (resolution.status === "denied") {
        return {
          ...item,
          status: "denied" as const,
          ...(resolution.reason ? { reason: resolution.reason } : {}),
          submitting: false,
          error: undefined,
        };
      }
      return {
        ...item,
        status: "expired" as const,
        submitting: false,
        error: undefined,
      };
    });
    if (listChanged) {
      changed = true;
      next[sid] = updated;
    } else {
      next[sid] = list;
    }
  }
  return changed ? next : approvalsBySession;
}
export function nextDraftSessionId(): string {
  return `pending-${Date.now()}-${++msgCounter}`;
}

export function isDraftSessionId(
  sessionId: string | null | undefined,
): boolean {
  return Boolean(
    sessionId &&
      (sessionId.startsWith("pending-") || sessionId.startsWith("draft-")),
  );
}

/**
 * Returns true when a session has user-visible content, activity, or explicit
 * annotations and should appear in UI thread lists (Sidebar / Command Palette).
 * Empty idle sessions with no messages or title are hidden so starting a new
 * conversation never creates blank "New thread" rows.
 */
export function isVisibleThreadSession(
  session: SessionSummary,
  context: {
    readonly sessionTitles: Readonly<Record<string, string>>;
    readonly messagesBySession?: Readonly<Record<string, readonly ChatMessage[]>>;
    readonly hasMessagesBySession?: Readonly<Record<string, boolean>>;
    readonly waitingSessionIds?: ReadonlySet<string>;
  },
): boolean {
  if (session.metadata?.role === "secretary") return false;
  if (session.pinned || session.archived) return true;
  if (session.status === "running" || session.status === "error") return true;
  if (session.title?.trim() || context.sessionTitles[session.id]?.trim()) {
    return true;
  }
  if (context.hasMessagesBySession) {
    if (context.hasMessagesBySession[session.id]) return true;
  } else if ((context.messagesBySession?.[session.id]?.length ?? 0) > 0) {
    return true;
  }
  if (context.waitingSessionIds?.has(session.id)) return true;
  return false;
}

function normalizeProjectKey(pathValue: string | undefined): string {
  if (!pathValue) return "";
  const normalized = pathValue.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized || "/";
}

/**
 * Resolves the topmost ancestor root session ID for a given session ID
 * (cycle-safe). Returns `sessionId` itself if it has no parent.
 */
export function resolveRootSessionId(
  sessions: readonly SessionSummary[],
  sessionId: string,
): string {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const visited = new Set<string>([sessionId]);
  let current = sessionId;
  while (true) {
    const parentId = byId.get(current)?.parentSessionId;
    if (!parentId || visited.has(parentId)) {
      return current;
    }
    visited.add(parentId);
    current = parentId;
  }
}

const sessionsByIdCache = new WeakMap<
  readonly SessionSummary[],
  Map<string, SessionSummary>
>();

function getSessionsByIdMap(
  sessions: readonly SessionSummary[],
): Map<string, SessionSummary> {
  let map = sessionsByIdCache.get(sessions);
  if (!map) {
    map = new Map();
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i]!;
      map.set(s.id, s);
    }
    sessionsByIdCache.set(sessions, map);
  }
  return map;
}

/**
 * Returns true when `candidateId` is `targetId` itself or any descendant
 * child session of `targetId` (via `parentSessionId`).
 */
export function isSessionOrDescendant(
  sessions: readonly SessionSummary[],
  candidateId: string | null | undefined,
  targetId: string,
  sessionsById?: Readonly<Record<string, SessionSummary>>,
): boolean {
  if (!candidateId) return false;
  if (candidateId === targetId) return true;
  if (sessionsById) {
    let current: string | undefined = sessionsById[candidateId]?.parentSessionId;
    if (!current) return false;
    if (current === targetId) return true;
    const visited = new Set<string>([candidateId, current]);
    current = sessionsById[current]?.parentSessionId;
    while (current) {
      if (current === targetId) return true;
      if (visited.has(current)) return false;
      visited.add(current);
      current = sessionsById[current]?.parentSessionId;
    }
    return false;
  }
  const byId = getSessionsByIdMap(sessions);
  let current: string | undefined = byId.get(candidateId)?.parentSessionId;
  if (!current) return false;
  if (current === targetId) return true;
  const visited = new Set<string>([candidateId, current]);
  current = byId.get(current)?.parentSessionId;
  while (current) {
    if (current === targetId) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    current = byId.get(current)?.parentSessionId;
  }
  return false;
}

function shallowEqualSessionSummary(
  a: SessionSummary,
  b: SessionSummary,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a) as Array<keyof SessionSummary>;
  const keysB = Object.keys(b) as Array<keyof SessionSummary>;
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Merges an updated session summary into `sessions`. When the summary marks a
 * session as archived, also marks any descendant child sessions archived so
 * fallback selection never lands on a child of the just-archived thread.
 */
export function mergeSessionSummaryWithArchiveCascade(
  sessions: readonly SessionSummary[],
  updated: SessionSummary,
): readonly SessionSummary[] {
  const existingIdx = sessions.findIndex((x) => x.id === updated.id);
  if (
    existingIdx >= 0 &&
    !updated.archived &&
    shallowEqualSessionSummary(sessions[existingIdx]!, updated)
  ) {
    return sessions;
  }
  const merged =
    existingIdx >= 0
      ? sessions.map((x, idx) => (idx === existingIdx ? updated : x))
      : [updated, ...sessions];
  if (!updated.archived) {
    return merged;
  }
  let cascaded = false;
  const next = merged.map((x) => {
    if (x.id === updated.id || x.archived) return x;
    if (isSessionOrDescendant(merged, x.id, updated.id)) {
      cascaded = true;
      return {
        ...x,
        archived: true,
        ...(updated.archivedAt !== undefined
          ? { archivedAt: updated.archivedAt }
          : {}),
      };
    }
    return x;
  });
  return cascaded ? next : merged;
}

/**
 * Picks the next active root session after `removedSessionId` (archived or
 * disposed) is closed. Only selects non-archived, visible root sessions in the
 * same project; returns `null` (EmptyHome) when none remain in that project so
 * archiving never jumps to a child tab or a different project.
 */
export function pickFallbackActiveSession(
  sessions: readonly SessionSummary[],
  removedSessionId: string,
  context: {
    readonly sessionTitles: Readonly<Record<string, string>>;
    readonly messagesBySession?: Readonly<Record<string, readonly ChatMessage[]>>;
    readonly hasMessagesBySession?: Readonly<Record<string, boolean>>;
  },
  removedSessionHint?: SessionSummary,
): SessionSummary | null {
  const removed =
    removedSessionHint ?? sessions.find((x) => x.id === removedSessionId);
  const rootId = removed
    ? resolveRootSessionId(sessions, removed.id)
    : removedSessionId;
  const rootSession =
    sessions.find((x) => x.id === rootId) ?? removed;
  const projectKey = normalizeProjectKey(
    rootSession?.projectCwd ?? rootSession?.cwd,
  );

  let fallbackUntitled: SessionSummary | null = null;
  for (const candidate of sessions) {
    if (candidate.archived) continue;
    if (candidate.status === "disposed") continue;
    if (candidate.parentSessionId) continue;
    if (candidate.metadata?.role === "secretary") continue;
    if (isDraftSessionId(candidate.id)) continue;
    if (isSessionOrDescendant(sessions, candidate.id, removedSessionId)) {
      continue;
    }
    if (
      projectKey &&
      normalizeProjectKey(candidate.projectCwd ?? candidate.cwd) !== projectKey
    ) {
      continue;
    }
    if (isVisibleThreadSession(candidate, context)) {
      return candidate;
    }
    if (!fallbackUntitled) {
      fallbackUntitled = candidate;
    }
  }
  return fallbackUntitled;
}

/**
 * Returns the exact previous `hasMessagesBySession` object when no session's
 * non-empty boolean changed, preventing 60fps re-renders in Sidebar/modals.
 */
export function deriveHasMessagesBySession(
  prev: Readonly<Record<string, boolean>>,
  messagesBySession: Readonly<Record<string, readonly ChatMessage[]>>,
): Readonly<Record<string, boolean>> {
  let changed = false;
  for (const id of Object.keys(messagesBySession)) {
    const has = (messagesBySession[id]?.length ?? 0) > 0;
    if (Boolean(prev[id]) !== has) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    for (const id of Object.keys(prev)) {
      if (prev[id] && (messagesBySession[id]?.length ?? 0) === 0) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) {
    return prev;
  }
  const next: Record<string, boolean> = {};
  for (const [id, list] of Object.entries(messagesBySession)) {
    if (list.length > 0) {
      next[id] = true;
    }
  }
  return next;
}

export function isSameModelRef(a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.id === b.id && (a.provider ?? "") === (b.provider ?? "");
}

/**
 * Collapses repeated role fallbacks: when the session already shows the same
 * `from → to` switch, bump its counter in place (returns true) instead of
 * inserting another notice. Each new subagent / turn re-hits an exhausted
 * provider, so without this the thread fills with identical cards.
 */
export function mergeRepeatedModelFallback(
  list: (ChatMessage | null)[],
  event: {
    readonly from: string;
    readonly to: string;
    readonly reason: string;
    readonly direction?: "fallback" | "revert";
  },
  at: number,
): boolean {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const prev = list[i]?.modelFallback;
    if (
      !prev ||
      prev.from !== event.from ||
      prev.to !== event.to ||
      prev.direction !== event.direction
    ) {
      continue;
    }
    list[i] = {
      ...list[i]!,
      modelFallback: {
        ...prev,
        reason: event.reason,
        ...(event.direction ? { direction: event.direction } : {}),
        count: prev.count + 1,
        lastAt: at,
      },
    };
    return true;
  }
  return false;
}

function sameModelRefTail(ref: string, via: string): boolean {
  return ref === via || ref.endsWith(`/${via}`) || via.endsWith(`/${ref}`);
}

/**
 * Applies a `model.resolved` (routing group `via` actually served by `served`):
 * - fills `served` on the latest role-fallback notice whose target is that group;
 * - when an earlier reply in the session was served by a different member of the
 *   same group, returns a group-switch notice to insert (or merges into an
 *   identical earlier one and returns null).
 * Mutates `list` in place.
 */
export function applyResolvedModel(
  list: (ChatMessage | null)[],
  via: string,
  served: string,
  at: number,
): ChatMessage | null {
  let previous: string | undefined;
  let filledFallback = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m) continue;
    const fb = m.modelFallback;
    if (!filledFallback && fb && fb.scope !== "group" && sameModelRefTail(fb.to, via)) {
      filledFallback = true;
      if (!fb.served) {
        list[i] = { ...m, modelFallback: { ...fb, served } };
      }
    }
    if (previous === undefined && m.servedModelVia === via && m.servedModel) {
      previous = m.servedModel;
    }
    if (previous !== undefined && filledFallback) break;
  }
  if (!previous || previous === served) return null;
  const event = { from: previous, to: served, reason: "" };
  if (mergeRepeatedModelFallback(list, event, at)) return null;
  return {
    id: nextMessageId(),
    role: "assistant",
    text: "",
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    modelFallback: { ...event, count: 1, scope: "group", group: via },
    status: "done",
    hasEvent: true,
    timestamp: at,
  };
}

export function findTargetAssistantIndex(
  list: readonly ChatMessage[],
  sessionId: string,
): number {
  const trackedId = streamingMessageIdBySession.get(sessionId);
  if (trackedId) {
    const idx = list.findIndex(
      (m) => m.id === trackedId && m.role === "assistant",
    );
    if (idx !== -1) {
      return idx;
    }
  }
  const lastIdx = list.length - 1;
  const last = lastIdx >= 0 ? list[lastIdx] : undefined;
  if (
    last &&
    last.role === "assistant" &&
    !last.userShell &&
    !last.shaken &&
    !last.compaction &&
    !last.modelFallback
  ) {
    return lastIdx;
  }
  return -1;
}

export function updateAssistantMessage(
  messagesBySession: Record<string, readonly ChatMessage[]>,
  sessionId: string,
  assistantMessageId: string,
  patch: Partial<ChatMessage>,
): Record<string, readonly ChatMessage[]> {
  const list = messagesBySession[sessionId];
  if (!list || list.length === 0) {
    return messagesBySession;
  }
  let updated = false;
  const nextList = list.map((msg) => {
    if (msg.id === assistantMessageId && msg.role === "assistant") {
      updated = true;
      return { ...msg, ...patch };
    }
    return msg;
  });
  if (!updated) {
    return messagesBySession;
  }
  return { ...messagesBySession, [sessionId]: nextList };
}

/** Whether the next new chat in `cwd` uses a worktree; undefined until the project's choice is loaded. */
export function resolveNewChatWorktree(
  state: {
    readonly pendingWorktreeMode: boolean | null;
    readonly newSessionWorktreeByCwd: Readonly<Record<string, boolean>>;
  },
  cwd: string,
): boolean | undefined {
  return state.pendingWorktreeMode ?? state.newSessionWorktreeByCwd[cwd];
}

export const INITIAL_DATA_STATE = {
  connectionState: "disconnected" as ConnectionState,
  connectionError: null as string | null,
  lastActionError: null as string | null,
  reconnectAttempt: 0,
  nextRetryAt: null as number | null,
  wsUrl: null as string | null,
  sidecarStartupMs: null as number | null,
  connectedInMs: null as number | null,
  deniedCommands: {} as Readonly<Record<string, true>>,
  registeredCommands: {} as Readonly<Record<string, true>>,
  apiVersion: null as string | null,
  runtimeId: null as string | null,
  capabilities: null as RuntimeCapabilities | null,
  runtimes: [] as readonly DesktopRuntimeEntry[],
  runtimeInstallProgressById: {} as Readonly<
    Record<string, import("@mira/runtime-api").RuntimeInstallProgress>
  >,
  plugins: [] as readonly PluginInfoRecord[],
  models: [] as readonly ModelInfo[],
  modelEntries: [] as readonly DesktopModelEntry[],
  providers: [] as readonly DesktopProviderView[],
  tiers: [] as readonly DesktopTierView[],
  providerLoginById: {} as Readonly<Record<string, ProviderLoginState>>,
  leadCandidates: null as DesktopLeadCandidatesState | null,
  modelHealthEntries: [] as readonly import("./types.ts").DesktopModelHealthEntry[],
  modelRedirects: [] as readonly import("./types.ts").DesktopModelRedirectRule[],
  recentModels: [] as readonly string[],
  supportedApis: [] as readonly string[],
  modelsError: null as string | null,
  sessions: [] as readonly SessionSummary[],
  sessionsById: {} as Readonly<Record<string, SessionSummary>>,
  childIdsByParent: {} as Readonly<Record<string, readonly string[]>>,
  archivedSessionCount: 0,
  activeSessionId: null as string | null,
  cwd: ".",
  pendingWorktreeMode: null as boolean | null,
  newSessionWorktreeByCwd: {} as Readonly<Record<string, boolean>>,
  pendingTeamMode: null as boolean | null,
  pendingPermissionMode: null as PermissionMode | null,
  pendingThinkingLevel: null as ThinkingLevel | null,
  defaultThinkingLevel: "medium" as ThinkingLevel,
  selectedModel: null as ModelRef | null,
  sessionTitles: {} as Record<string, string>,
  messagesBySession: {} as Record<string, readonly ChatMessage[]>,
  retryBySession: {} as Record<string, SessionRetryState | undefined>,
  hasMessagesBySession: {} as Readonly<Record<string, boolean>>,
  loadingHistoryBySession: {} as Readonly<Record<string, boolean>>,
  historyCursorBySession: {} as Readonly<
    Record<string, import("./types.ts").SessionHistoryCursor>
  >,
  staleHistoryBySession: {} as Readonly<Record<string, number>>,
  approvalsBySession: {} as Record<string, readonly ApprovalItem[]>,
  queuedPromptsBySession: {} as Record<
    string,
    readonly import("./types.ts").QueuedPromptItem[]
  >,
  submitting: false,
  usage: { inputTokens: 0, outputTokens: 0, cost: 0 } as SessionUsage,
  usageBySession: {} as Record<string, SessionUsage>,
};

export interface PersistedHistoryEvent {
  readonly seq: number;
  readonly type: string;
  readonly timestamp: number;
  readonly payload: unknown;
}

const INTERRUPTED_TOOL_SENTINEL = "SESSION_INTERRUPTED";

type MutableSegment =
  | {
      kind: "thinking";
      id: string;
      chunks: string[];
      startedAt?: number;
      endedAt?: number;
    }
  | {
      kind: "text";
      id: string;
      chunks: string[];
    }
  | {
      kind: "tools";
      id: string;
      toolIds: string[];
      toolIdSet: Set<string>;
    };

interface MutableAssistantBuilder {
  msgIndex: number;
  id: string;
  timestamp: number;
  textChunks: string[];
  textLastChar: string;
  thinkingChunks: string[];
  thinkingLastChar: string;
  segments: MutableSegment[];
  hasSegments: boolean;
  openThinkingIndices: number[];
  toolCalls: ChatMessage["toolCalls"][number][];
  toolCallIndexById: Map<string, number>;
  changedFiles: string[];
  changedFileSet: Set<string>;
  turnMetrics: TurnMetrics;
  model?: ModelRef;
  servedModel?: string;
  servedModelVia?: string;
  status: ChatMessage["status"];
  error?: string;
}

function finalizeAssistantBuilder(b: MutableAssistantBuilder): ChatMessage {
  const segments: AssistantSegment[] | undefined = b.hasSegments
    ? b.segments.map((seg): AssistantSegment => {
        if (seg.kind === "thinking") {
          return {
            kind: "thinking",
            id: seg.id,
            text: seg.chunks.length === 1 ? seg.chunks[0]! : seg.chunks.join(""),
            ...(seg.startedAt !== undefined ? { startedAt: seg.startedAt } : {}),
            ...(seg.endedAt !== undefined ? { endedAt: seg.endedAt } : {}),
          };
        }
        if (seg.kind === "text") {
          return {
            kind: "text",
            id: seg.id,
            text: seg.chunks.length === 1 ? seg.chunks[0]! : seg.chunks.join(""),
          };
        }
        return {
          kind: "tools",
          id: seg.id,
          toolIds: seg.toolIds,
        };
      })
    : undefined;
  return {
    id: b.id,
    role: "assistant",
    text:
      b.textChunks.length === 0
        ? ""
        : b.textChunks.length === 1
          ? b.textChunks[0]!
          : b.textChunks.join(""),
    thinking:
      b.thinkingChunks.length === 0
        ? ""
        : b.thinkingChunks.length === 1
          ? b.thinkingChunks[0]!
          : b.thinkingChunks.join(""),
    toolCalls: b.toolCalls,
    changedFiles: b.changedFiles,
    ...(segments ? { segments } : {}),
    turnMetrics: b.turnMetrics,
    ...(b.model ? { model: b.model } : {}),
    ...(b.servedModel ? { servedModel: b.servedModel } : {}),
    ...(b.servedModelVia ? { servedModelVia: b.servedModelVia } : {}),
    status: b.status,
    ...(b.error ? { error: b.error } : {}),
    hasEvent: true,
    timestamp: b.timestamp,
  };
}

export function reconstructFromHistoryEvents(
  sessionId: string,
  events: readonly PersistedHistoryEvent[],
  options?: { readonly sessionRunning?: boolean },
): { messages: ChatMessage[]; usage: SessionUsage; approvals: ApprovalItem[] } {
  const messages: ChatMessage[] = [];
  const approvals: ApprovalItem[] = [];
  const approvalIndexById = new Map<string, number>();
  const pendingApprovalIndices = new Set<number>();

  let currentBuilder: MutableAssistantBuilder | null = null;
  let lastEventTimestamp = 0;
  let lastUserPromptTs: number | undefined;
  let turnModel: ModelRef | undefined;
  let userTurnCount = 0;
  let inputTokensTotal = 0;
  let outputTokensTotal = 0;
  let costTotal = 0;

  const commitCurrentAssistant = () => {
    if (currentBuilder) {
      messages[currentBuilder.msgIndex] = finalizeAssistantBuilder(currentBuilder);
      currentBuilder = null;
    }
  };

  const closeBuilderOpenThinking = (b: MutableAssistantBuilder, now: number) => {
    const open = b.openThinkingIndices;
    if (open.length === 0) return;
    for (let i = 0; i < open.length; i++) {
      const seg = b.segments[open[i]!];
      if (seg && seg.kind === "thinking" && seg.endedAt === undefined) {
        seg.endedAt = now;
      }
    }
    open.length = 0;
  };

  const ensureAssistant = (ts: number): MutableAssistantBuilder => {
    if (currentBuilder) {
      return currentBuilder;
    }
    const startedAt =
      lastUserPromptTs !== undefined && lastUserPromptTs <= ts
        ? lastUserPromptTs
        : ts;
    lastUserPromptTs = undefined;
    const msgIndex = messages.length;
    const id = nextMessageId();
    // Reserve slot; populated via finalizeAssistantBuilder on commit.
    messages.push(null as unknown as ChatMessage);
    currentBuilder = {
      msgIndex,
      id,
      timestamp: ts,
      textChunks: [],
      textLastChar: "",
      thinkingChunks: [],
      thinkingLastChar: "",
      segments: [],
      hasSegments: false,
      openThinkingIndices: [],
      toolCalls: [],
      toolCallIndexById: new Map(),
      changedFiles: [],
      changedFileSet: new Set(),
      turnMetrics: createInitialTurnMetrics(startedAt),
      ...(turnModel ? { model: turnModel } : {}),
      status: "done",
    };
    return currentBuilder;
  };

  const shellIndexByRunId = new Map<string, number>();
  const seenAddedMessageIds = new Set<string>();

  for (let ei = 0; ei < events.length; ei++) {
    const row = events[ei]!;
    lastEventTimestamp = row.timestamp;
    if (row.type === "session.user_prompt") {
      const p = row.payload as {
        text?: string;
        attachments?: readonly UserAttachment[];
        checkpoint?: { turnIndex?: number; canRestoreFiles?: boolean };
        source?: "user" | "inbox" | "system";
        noticeKind?: SystemNoticeKind;
        inboxMeta?: import("./types.ts").InboxDeliveryMeta;
        display?: UserPromptDisplay;
        programmatic?: boolean;
        addedToTurn?: boolean;
        messageId?: string;
        model?: ModelRef;
      };
      if (p?.addedToTurn === true) {
        if (typeof p.messageId === "string" && p.messageId.length > 0) {
          if (seenAddedMessageIds.has(p.messageId)) {
            continue;
          }
          seenAddedMessageIds.add(p.messageId);
        }
        commitCurrentAssistant();
        lastUserPromptTs = row.timestamp;
        if (p.model) {
          turnModel = p.model;
        }
        messages.push({
          id: nextMessageId(),
          role: "user",
          addedToTurn: true,
          ...(typeof p.messageId === "string" ? { messageId: p.messageId } : {}),
          ...(p.source ? { source: p.source } : {}),
          ...(p.noticeKind ? { noticeKind: p.noticeKind } : {}),
          ...(p.inboxMeta ? { inboxMeta: p.inboxMeta } : {}),
          ...pickPromptDisplayFields(p),
          text:
            typeof p.text === "string"
              ? stripSubagentPromptBoilerplate(p.text)
              : "",
          ...(Array.isArray(p.attachments) && p.attachments.length > 0
            ? { attachments: p.attachments }
            : {}),
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "done",
          timestamp: row.timestamp,
        });
        continue;
      }
      const turnIndex =
        typeof p?.checkpoint?.turnIndex === "number"
          ? p.checkpoint.turnIndex
          : userTurnCount;
      userTurnCount++;
      commitCurrentAssistant();
      lastUserPromptTs = row.timestamp;
      turnModel = p?.model;
      messages.push({
        id: nextMessageId(),
        role: "user",
        ...(p?.source ? { source: p.source } : {}),
        ...(p?.noticeKind ? { noticeKind: p.noticeKind } : {}),
        ...(p?.inboxMeta ? { inboxMeta: p.inboxMeta } : {}),
        ...pickPromptDisplayFields(p),
        text:
          typeof p?.text === "string"
            ? stripSubagentPromptBoilerplate(p.text)
            : "",
        ...(Array.isArray(p?.attachments) && p.attachments.length > 0
          ? { attachments: p.attachments }
          : {}),
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        checkpoint: {
          turnIndex,
          canRestoreFiles: Boolean(p?.checkpoint?.canRestoreFiles),
        },
        status: "done",
        timestamp: row.timestamp,
      });
      continue;
    }

    if (row.type === "session.compacted") {
      const p = row.payload as {
        automatic?: boolean;
        tokensBefore?: number;
        tokensAfter?: number;
        summary?: string;
        degraded?: boolean;
      };
      commitCurrentAssistant();
      messages.push({
        id: nextMessageId(),
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        compaction: {
          ...(typeof p?.automatic === "boolean"
            ? { automatic: p.automatic }
            : {}),
          ...(typeof p?.tokensBefore === "number"
            ? { tokensBefore: p.tokensBefore }
            : {}),
          ...(typeof p?.tokensAfter === "number"
            ? { tokensAfter: p.tokensAfter }
            : {}),
          ...(typeof p?.summary === "string" && p.summary.trim()
            ? { summary: p.summary.trim() }
            : {}),
          ...(p?.degraded === true ? { degraded: true } : {}),
        },
        status: "done",
        hasEvent: true,
        timestamp: row.timestamp,
      });
      continue;
    }

    if (row.type === "session.shaken") {
      const p = row.payload as {
        target?: "all" | "images";
        shakenCount?: number;
        freedChars?: number;
        freedTokens?: number;
        tokensBefore?: number;
        tokensAfter?: number;
        automatic?: boolean;
        stillAboveThreshold?: boolean;
        nextMethod?: string;
      };
      commitCurrentAssistant();
      messages.push({
        id: nextMessageId(),
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        shaken: {
          target: p?.target === "images" ? "images" : "all",
          shakenCount: typeof p?.shakenCount === "number" ? p.shakenCount : 0,
          freedChars: typeof p?.freedChars === "number" ? p.freedChars : 0,
          freedTokens: typeof p?.freedTokens === "number" ? p.freedTokens : 0,
          ...(typeof p?.tokensBefore === "number"
            ? { tokensBefore: p.tokensBefore }
            : {}),
          ...(typeof p?.tokensAfter === "number"
            ? { tokensAfter: p.tokensAfter }
            : {}),
          ...(p?.automatic ? { automatic: true } : {}),
          ...(p?.stillAboveThreshold ? { stillAboveThreshold: true } : {}),
          ...(typeof p?.nextMethod === "string" && p.nextMethod
            ? { nextMethod: p.nextMethod }
            : {}),
        },
        status: "done",
        hasEvent: true,
        timestamp: row.timestamp,
      });
      continue;
    }

    if (row.type === "session.shell.started") {
      const p = row.payload as {
        sessionId?: string;
        runId?: string;
        command?: string;
        cwd?: string;
        includeInContext?: boolean;
        source?: "composer" | "codeblock" | "cli";
        startedAt?: number;
      };
      if (typeof p?.runId === "string" && typeof p?.command === "string") {
        if (!currentBuilder) {
          commitCurrentAssistant();
        }
        const userShell: MessageUserShell = {
          sessionId: typeof p.sessionId === "string" ? p.sessionId : "",
          runId: p.runId,
          command: p.command,
          ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
          status: "cancelled",
          output: "",
          exitCode: null,
          includeInContext: p.includeInContext !== false,
          sentToModel: false,
          cancelled: true,
          ...(p.source ? { source: p.source } : {}),
          startedAt:
            typeof p.startedAt === "number" ? p.startedAt : row.timestamp,
        };
        const idx = messages.length;
        messages.push({
          id: nextMessageId(),
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          userShell,
          status: "done",
          hasEvent: true,
          timestamp: row.timestamp,
        });
        shellIndexByRunId.set(p.runId, idx);
      }
      continue;
    }

    if (row.type === "session.shell.finished") {
      const p = row.payload as {
        sessionId?: string;
        runId?: string;
        command?: string;
        cwd?: string;
        status?: "done" | "error" | "cancelled" | "blocked";
        output?: string;
        exitCode?: number | null;
        durationMs?: number;
        includeInContext?: boolean;
        sentToModel?: boolean;
        cancelled?: boolean;
        truncated?: boolean;
        blocked?: boolean;
        ruleId?: string;
        reason?: string;
        source?: "composer" | "codeblock" | "cli";
        startedAt?: number;
        finishedAt?: number;
      };
      if (typeof p?.runId === "string" && typeof p?.command === "string") {
        const existingIdx = shellIndexByRunId.get(p.runId);
        const prevShell =
          existingIdx !== undefined
            ? messages[existingIdx]?.userShell
            : undefined;
        const userShell: MessageUserShell = {
          sessionId:
            typeof p.sessionId === "string"
              ? p.sessionId
              : (prevShell?.sessionId ?? ""),
          runId: p.runId,
          command: p.command,
          ...(typeof p.cwd === "string"
            ? { cwd: p.cwd }
            : prevShell?.cwd
              ? { cwd: prevShell.cwd }
              : {}),
          status:
            p.status === "error" ||
            p.status === "cancelled" ||
            p.status === "blocked"
              ? p.status
              : "done",
          output: typeof p.output === "string" ? p.output : "",
          exitCode: typeof p.exitCode === "number" ? p.exitCode : null,
          ...(typeof p.durationMs === "number"
            ? { durationMs: p.durationMs }
            : {}),
          includeInContext: p.includeInContext === true,
          sentToModel: p.sentToModel === true,
          ...(p.cancelled ? { cancelled: true } : {}),
          ...(p.truncated ? { truncated: true } : {}),
          ...(p.blocked ? { blocked: true } : {}),
          ...(typeof p.ruleId === "string" ? { ruleId: p.ruleId } : {}),
          ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
          ...(p.source
            ? { source: p.source }
            : prevShell?.source
              ? { source: prevShell.source }
              : {}),
          startedAt:
            typeof p.startedAt === "number"
              ? p.startedAt
              : (prevShell?.startedAt ?? row.timestamp),
          finishedAt:
            typeof p.finishedAt === "number" ? p.finishedAt : row.timestamp,
        };
        if (existingIdx !== undefined && messages[existingIdx]) {
          messages[existingIdx] = {
            ...messages[existingIdx]!,
            userShell,
          };
        } else {
          if (!currentBuilder) {
            commitCurrentAssistant();
          }
          const idx = messages.length;
          messages.push({
            id: nextMessageId(),
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            userShell,
            status: "done",
            hasEvent: true,
            timestamp: row.timestamp,
          });
          shellIndexByRunId.set(p.runId, idx);
        }
      }
      continue;
    }

    if (row.type === "session.shell.updated") {
      const p = row.payload as {
        runId?: string;
        includeInContext?: boolean;
        sentToModel?: boolean;
      };
      if (typeof p?.runId === "string") {
        const existingIdx = shellIndexByRunId.get(p.runId);
        const target =
          existingIdx !== undefined ? messages[existingIdx] : undefined;
        if (target?.userShell) {
          messages[existingIdx!] = {
            ...target,
            userShell: {
              ...target.userShell,
              ...(typeof p.includeInContext === "boolean"
                ? { includeInContext: p.includeInContext }
                : {}),
              ...(typeof p.sentToModel === "boolean"
                ? { sentToModel: p.sentToModel }
                : {}),
            },
          };
        }
      }
      continue;
    }

    if (row.type !== "session.event") {
      continue;
    }
    const payload = row.payload as { event?: RuntimeEvent };
    const ev = payload?.event;
    if (!ev) {
      continue;
    }
    if (ev.type === "model.fallback") {
      // Applies to output that follows; what an open turn already produced keeps its model.
      turnModel = parseModelRefString(ev.to);
      if (mergeRepeatedModelFallback(messages, ev, row.timestamp)) {
        continue;
      }
      messages.push({
        id: nextMessageId(),
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        modelFallback: {
          from: ev.from,
          to: ev.to,
          ...(ev.role ? { role: ev.role } : {}),
          reason: ev.reason,
          ...(ev.direction ? { direction: ev.direction } : {}),
          count: 1,
        },
        status: "done",
        hasEvent: true,
        timestamp: row.timestamp,
      });
      continue;
    }
    if (ev.type === "compaction.start") {
      continue;
    }
    if (ev.type === "compaction.end") {
      if (!ev.error) {
        messages.push({
          id: nextMessageId(),
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          compaction: {
            automatic: ev.automatic ?? true,
            ...(typeof ev.tokensBefore === "number"
              ? { tokensBefore: ev.tokensBefore }
              : {}),
            ...(typeof ev.tokensAfter === "number"
              ? { tokensAfter: ev.tokensAfter }
              : {}),
            ...(typeof ev.summary === "string" && ev.summary.trim()
              ? { summary: ev.summary.trim() }
              : {}),
          },
          status: "done",
          hasEvent: true,
          timestamp: row.timestamp,
        });
      }
      continue;
    }

    if (ev.type === "usage") {
      inputTokensTotal += ev.tokens.inputTokens ?? 0;
      outputTokensTotal += ev.tokens.outputTokens ?? 0;
      costTotal += ev.cost ?? 0;
      if (ev.background) {
        continue;
      }
      // Attach to an open assistant turn, or open one when a user prompt is awaiting
      // a response. Standalone usage after a completed turn (e.g. legacy untagged
      // prompt-cache keep-alive) must not synthesize a dangling turn that looks interrupted.
      const b =
        currentBuilder ??
        (lastUserPromptTs !== undefined ? ensureAssistant(row.timestamp) : null);
      if (b) {
        b.turnMetrics = accumulateTurnUsage(
          b.turnMetrics,
          ev.tokens,
          ev.cost,
          undefined,
          ev.thinkingLevel,
        );
      }
      continue;
    }

    const b = ensureAssistant(row.timestamp);

    switch (ev.type) {
      case "thinking.delta": {
        const deltaText = ev.text;
        if (!deltaText) break;
        b.hasSegments = true;
        const last = b.segments[b.segments.length - 1];
        if (last?.kind === "thinking") {
          last.chunks.push(deltaText);
        } else {
          closeBuilderOpenThinking(b, row.timestamp);
          const segIdx = b.segments.length;
          b.segments.push({
            kind: "thinking",
            id: nextSegmentId(),
            chunks: [deltaText],
            startedAt: row.timestamp,
          });
          b.openThinkingIndices.push(segIdx);
          if (
            b.thinkingChunks.length > 0 &&
            b.thinkingLastChar !== "\n" &&
            !deltaText.startsWith("\n")
          ) {
            b.thinkingChunks.push("\n\n");
          }
        }
        b.thinkingChunks.push(deltaText);
        b.thinkingLastChar = deltaText[deltaText.length - 1]!;
        if (b.turnMetrics.firstTokenAt === undefined) {
          b.turnMetrics = { ...b.turnMetrics, firstTokenAt: row.timestamp };
        }
        break;
      }
      case "text.delta": {
        const deltaText = ev.text;
        if (!deltaText) break;
        b.hasSegments = true;
        const last = b.segments[b.segments.length - 1];
        if (last?.kind === "text") {
          last.chunks.push(deltaText);
        } else {
          closeBuilderOpenThinking(b, row.timestamp);
          b.segments.push({
            kind: "text",
            id: nextSegmentId(),
            chunks: [deltaText],
          });
          if (
            b.textChunks.length > 0 &&
            b.textLastChar !== "\n" &&
            !deltaText.startsWith("\n")
          ) {
            b.textChunks.push("\n\n");
          }
        }
        b.textChunks.push(deltaText);
        b.textLastChar = deltaText[deltaText.length - 1]!;
        if (b.turnMetrics.firstTokenAt === undefined) {
          b.turnMetrics = { ...b.turnMetrics, firstTokenAt: row.timestamp };
        }
        break;
      }
      case "tool.start": {
        const approvalIdx = approvalIndexById.get(ev.id);
        if (approvalIdx !== undefined) {
          approvals[approvalIdx] = {
            ...approvals[approvalIdx]!,
            status: "allowed",
          };
          pendingApprovalIndices.delete(approvalIdx);
        }
        const tcIdx = b.toolCalls.length;
        b.toolCalls.push({
          id: ev.id,
          name: ev.name,
          input: ev.input,
          status: "running",
          startedAt: row.timestamp,
        });
        b.toolCallIndexById.set(ev.id, tcIdx);
        b.hasSegments = true;
        closeBuilderOpenThinking(b, row.timestamp);
        const last = b.segments[b.segments.length - 1];
        if (last?.kind === "tools") {
          if (!last.toolIdSet.has(ev.id)) {
            last.toolIdSet.add(ev.id);
            last.toolIds.push(ev.id);
          }
        } else {
          b.segments.push({
            kind: "tools",
            id: nextSegmentId(),
            toolIds: [ev.id],
            toolIdSet: new Set([ev.id]),
          });
        }
        break;
      }
      case "tool.end": {
        const isInterruptedTool = ev.error === INTERRUPTED_TOOL_SENTINEL;
        if (pendingApprovalIndices.size > 0) {
          for (const approvalIdx of pendingApprovalIndices) {
            const a = approvals[approvalIdx]!;
            if (approvalMatchesTarget(a, { toolCallId: ev.id })) {
              const denied =
                typeof ev.error === "string" && /\bdenied\b/i.test(ev.error);
              approvals[approvalIdx] = {
                ...a,
                status: denied ? "denied" : "allowed",
              };
              pendingApprovalIndices.delete(approvalIdx);
              break;
            }
          }
        }
        const tcIdx = b.toolCallIndexById.get(ev.id);
        if (tcIdx !== undefined) {
          const tc = b.toolCalls[tcIdx]!;
          b.toolCalls[tcIdx] = {
            ...tc,
            output: ev.output,
            ...(!isInterruptedTool && ev.error !== undefined
              ? { error: ev.error }
              : {}),
            ...(ev.steps && ev.steps.length > 0 ? { steps: ev.steps } : {}),
            status: isInterruptedTool
              ? "interrupted"
              : ev.error
                ? "error"
                : "done",
            endedAt: row.timestamp,
          };
        }
        break;
      }
      case "model.resolved":
        if (ev.servedModel) {
          if (ev.via) {
            const notice = applyResolvedModel(messages, ev.via, ev.servedModel, row.timestamp);
            if (notice) {
              messages.splice(b.msgIndex, 0, notice);
              b.msgIndex += 1;
            }
          }
          b.servedModel = ev.servedModel;
          if (ev.via) {
            b.servedModelVia = ev.via;
          }
        }
        break;
      case "file.changed":
        if (!b.changedFileSet.has(ev.path)) {
          b.changedFileSet.add(ev.path);
          b.changedFiles.push(ev.path);
        }
        break;
      case "turn.end": {
        const isInterrupted = ev.reason === "interrupted";
        if (b.hasSegments) {
          closeBuilderOpenThinking(b, row.timestamp);
        }
        for (let i = 0; i < b.toolCalls.length; i++) {
          const tc = b.toolCalls[i]!;
          if (tc.status === "running") {
            b.toolCalls[i] = {
              ...tc,
              status: isInterrupted
                ? "interrupted"
                : ev.reason === "error"
                  ? "error"
                  : "done",
              endedAt: row.timestamp,
            };
          }
        }
        b.turnMetrics = { ...b.turnMetrics, endedAt: row.timestamp };
        b.status = isInterrupted
          ? "interrupted"
          : ev.reason === "aborted"
            ? "aborted"
            : ev.reason === "error"
              ? "error"
              : "done";
        if (ev.error) {
          b.error = ev.error;
        }
        if (pendingApprovalIndices.size > 0) {
          for (const i of pendingApprovalIndices) {
            approvals[i] = { ...approvals[i]!, status: "expired" };
          }
          pendingApprovalIndices.clear();
        }
        commitCurrentAssistant();
        break;
      }
      case "approval.request":
        if (!approvalIndexById.has(ev.id)) {
          const status = options?.sessionRunning ? "pending" : "expired";
          const aIdx = approvals.length;
          approvals.push({
            id: ev.id,
            sessionId,
            action: ev.action,
            detail: ev.detail,
            status,
            timestamp: row.timestamp,
          });
          approvalIndexById.set(ev.id, aIdx);
          if (status === "pending") {
            pendingApprovalIndices.add(aIdx);
          }
        }
        if (b.hasSegments) {
          closeBuilderOpenThinking(b, row.timestamp);
        }
        break;
    }
  }

  // A running turn whose model has produced nothing has no assistant event yet; keep its
  // placeholder so the wait stays visible after a reload or session switch.
  if (options?.sessionRunning && !currentBuilder && messages.at(-1)?.role === "user") {
    ensureAssistant(messages.at(-1)!.timestamp);
  }

  // If the last turn never received a `turn.end` event (e.g. abrupt termination
  // before reconciliation), mark it accurately rather than pretending it finished.
  const dangling = currentBuilder as MutableAssistantBuilder | null;
  if (dangling) {
    if (options?.sessionRunning) {
      dangling.status = "streaming";
    } else {
      const closedTs = lastEventTimestamp || dangling.timestamp;
      if (dangling.hasSegments) {
        closeBuilderOpenThinking(dangling, closedTs);
      }
      for (let i = 0; i < dangling.toolCalls.length; i++) {
        const tc = dangling.toolCalls[i]!;
        if (tc.status === "running") {
          dangling.toolCalls[i] = {
            ...tc,
            status: "interrupted",
            endedAt: closedTs,
          };
        }
      }
      dangling.status = "interrupted";
    }
    commitCurrentAssistant();
  }

  return {
    messages,
    usage: {
      inputTokens: inputTokensTotal,
      outputTokens: outputTokensTotal,
      cost: costTotal,
    },
    approvals,
  };
}

