import type {
  ModelRef,
  PermissionMode,
  ThinkingLevel,
} from "@mira/runtime-api";
import { comparePinnedOrder, mergePinnedOrder, resolvePinToTop } from "@mira/ui-api";
import { create } from "zustand";
import {
  readReasoningLevelMap,
  registerCoreReasoningBridge,
  registerCoreStarsBridge,
  writeReasoningLevelMap,
} from "../components/models/picker/storage.ts";
import {
  CoreWsClient,
  discoverCoreBootstrap,
  isSessionNotFoundError,
} from "../lib/core-client.ts";
import { isDesktopShell, listen } from "../lib/shell/index.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { i18n } from "../i18n/index.ts";
import { isNativeTokenRevoked } from "../lib/native-bridge.ts";
import {
  undeliveredFromError,
  type SkippedUndelivered,
  type UnarchiveManyResult,
} from "../lib/delivery.ts";
import { saveLastActiveSessionId } from "../lib/session-drafts.ts";
import { discardSessionDrafts } from "../lib/composer-drafts.ts";
import {
  registerCoreProjectSortOrderBridge,
  registerCoreWorkspaceBridge,
  useProjectsStore,
} from "./projects-store.ts";
import { registerCoreSettingsBridge } from "./settings-store.ts";
import { createCoreSettingsSync } from "./core-settings-sync.ts";
import { setContentRenderCoreClientGetter } from "./content-render-store.ts";
import { setSkinCoreClientGetter } from "./skin-store.ts";
import { setKeybindingsCoreClientGetter } from "./keybindings-store.ts";
import { setPluginAppsCoreClientGetter } from "./plugin-apps-store.ts";
import { setToolMetadataCoreClientGetter } from "./tool-metadata-store.ts";
import { setPowerCoreClientGetter } from "./power-store.ts";
import { setAutostartCoreClientGetter } from "./autostart-store.ts";
import { setDaemonCoreClientGetter } from "./daemon-store.ts";
import { setUpdateCoreClientGetter } from "./update-store.ts";
import { setRemoteCoreClientGetter } from "./remote-store.ts";
import { bindBrowserStoreClient } from "./browser-store.ts";
import { setSecretaryCoreClientGetter } from "./secretary-store.ts";
import { setPerfCoreClientGetter } from "./perf-store.ts";
import { setDebugLogCoreClientGetter } from "./debug-log-store.ts";
import {
  registerStatusClientGetter,
  useStatusStore,
} from "./status-store.ts";
import { toast, useToastStore } from "./toast-store.ts";
import { registerCoreTopbarBridge } from "./topbar-store.ts";
import { createUiEventHandler } from "./session/event-handler.ts";
import {
  applyPinOverlay,
  beginPinChange,
  type PinFields,
  resetPinOverlay,
  settlePinChange,
} from "./session/pin-overlay.ts";
import {
  fetchSessionHistoryIfMissing,
  hydrateFromCore,
  loadOlderSessionHistory,
} from "./session/hydration.ts";
import { createModelActions } from "./session/model-actions.ts";
import {
  abortedDraftIds,
  appendTextDelta,
  appendThinkingDelta,
  deriveHasMessagesBySession,
  draftMeta,
  expireSessionApprovals,
  findTargetAssistantIndex,
  INITIAL_DATA_STATE,
  isDraftSessionId,
  isVisibleThreadSession,
  markSessionHistoryStale,
  MAX_LIVE_TOOL_STREAM_CHARS,
  nextMessageId,
  isSessionOrDescendant,
  mergeSessionSummaryWithArchiveCascade,
  pendingDeltas,
  pickFallbackActiveSession,
  resetMsgCounter,
  resolveNewChatWorktree,
  streamingMessageIdBySession,
  truncateLiveToolOutput,
} from "./session/stream-reducers.ts";
import { createTurnActions } from "./session/turn-actions.ts";
import type {
  AddProviderPayload,
  ApprovalItem,
  AttachProviderPayload,
  ApprovalScope,
  AssistantSegment,
  ChatMessage,
  DesktopLeadCandidatesState,
  DesktopLeadCandidateView,
  DesktopModelEntry,
  DesktopModelRedirectRule,
  DesktopProviderRefreshResult,
  DesktopProviderView,
  DesktopRuntimeEntry,
  DesktopTierView,
  DetachProviderPayload,
  MessageCheckpoint,
  MessageUserShell,
  PluginInfoRecord,
  ProviderCatalogItem,
  ProviderCatalogResult,
  ProviderLoginState,
  QueuedPromptItem,
  SessionStatus,
  SessionStoreState,
  SessionSummary,
  SessionUsage,
  SessionWorktreeSummary,
  ToolCallItem,
  UpdateProviderPayload,
  ValidateProviderPayload,
  ValidateProviderResult,
} from "./session/types.ts";

export {
  isDraftSessionId,
  isVisibleThreadSession,
  type AddProviderPayload,
  type ApprovalItem,
  type AttachProviderPayload,
  type ApprovalScope,
  type AssistantSegment,
  type ChatMessage,
  type DesktopLeadCandidatesState,
  type DesktopLeadCandidateView,
  type DesktopModelEntry,
  type DesktopModelRedirectRule,
  type DesktopProviderRefreshResult,
  type DesktopProviderView,
  type DesktopRuntimeEntry,
  type DesktopTierView,
  type DetachProviderPayload,
  type MessageCheckpoint,
  type MessageUserShell,
  type PluginInfoRecord,
  type ProviderCatalogItem,
  type ProviderCatalogResult,
  type ProviderLoginState,
  type QueuedPromptItem,
  type SessionStatus,
  type SessionSummary,
  type SessionUsage,
  type SessionWorktreeSummary,
  type ToolCallItem,
  type UpdateProviderPayload,
  type ValidateProviderPayload,
  type ValidateProviderResult,
};

// Core runs on this computer, so trying often is cheap and a restart is noticed right away.
const client = new CoreWsClient(isDesktopShell() ? { maxReconnectDelayMs: 2_000 } : {});

export function getCoreClient(): CoreWsClient {
  return client;
}

registerStatusClientGetter(() => client);
setPowerCoreClientGetter(() => client);
setAutostartCoreClientGetter(() => client);
setDaemonCoreClientGetter(() => client);
setUpdateCoreClientGetter(() => client);
setRemoteCoreClientGetter(() => client);
bindBrowserStoreClient(
  () => client,
  () => useSessionStore.getState().activeSessionId,
);
setSecretaryCoreClientGetter(() => client);
setPerfCoreClientGetter(() => client);
setDebugLogCoreClientGetter(() => client);
setPluginAppsCoreClientGetter(() => client);
setContentRenderCoreClientGetter(() => client);
setSkinCoreClientGetter(() => client);
setToolMetadataCoreClientGetter(() => client);
setKeybindingsCoreClientGetter(() => client);
let connectInFlight: Promise<void> | null = null;

interface PendingArchiveUndo {
  readonly sessionId: string;
  readonly title: string;
  readonly toastId: string;
  readonly activeAfterArchive: string | null;
}

let pendingArchiveUndo: PendingArchiveUndo | null = null;

function resolveValidPendingArchiveUndo(state: {
  readonly activeSessionId: string | null;
  readonly sessions: readonly SessionSummary[];
}): PendingArchiveUndo | null {
  const pending = pendingArchiveUndo;
  if (!pending) return null;
  const toastAlive = useToastStore
    .getState()
    .items.some((item) => item.id === pending.toastId && !item.closing);
  if (!toastAlive) {
    pendingArchiveUndo = null;
    return null;
  }
  if (state.activeSessionId !== pending.activeAfterArchive) {
    pendingArchiveUndo = null;
    return null;
  }
  const target = state.sessions.find((s) => s.id === pending.sessionId);
  if (!target?.archived) {
    pendingArchiveUndo = null;
    return null;
  }
  return pending;
}
let sidecarListenerAttached = false;
let networkListenersAttached = false;
let bootstrapRetryTimer: ReturnType<typeof setTimeout> | null = null;
let bootstrapRetryAttempt = 0;
let lastRequestedCustomWsUrl: string | undefined;
let rafHandle: number | null = null;
let deltaThrottleTimer: ReturnType<typeof setTimeout> | null = null;
let lastDeltaFlushAt = 0;

/**
 * Minimum interval between rAF-aligned streaming delta flushes (~30fps).
 * Cuts React + Markdown re-parse CPU in half during high-throughput token
 * streams while keeping text reveal visually smooth and freeing main-thread
 * budget for scrolling, typing, and clicks. Non-delta events (tool calls,
 * done, error) still flush synchronously via `applyPendingDeltas()`.
 */
const STREAM_DELTA_FLUSH_INTERVAL_MS = 32;

const BOOTSTRAP_RETRY_BASE_MS = 1_000;
const BOOTSTRAP_RETRY_MAX_MS = 15_000;

function clearBootstrapRetryTimer(): void {
  if (bootstrapRetryTimer !== null) {
    clearTimeout(bootstrapRetryTimer);
    bootstrapRetryTimer = null;
  }
}

const MAX_CACHED_SESSION_MESSAGES = 8;
const sessionMessageLruOrder = new Map<string, number>();
let sessionMessageLruSeq = 0;

function deriveSessionsById(
  sessions: readonly SessionSummary[],
): Readonly<Record<string, SessionSummary>> {
  const map: Record<string, SessionSummary> = {};
  for (const s of sessions) {
    map[s.id] = s;
  }
  return map;
}

const EMPTY_CHILD_IDS_BY_PARENT: Readonly<Record<string, readonly string[]>> =
  Object.freeze({});

function deriveChildIdsByParent(
  prevSessions: readonly SessionSummary[] | undefined,
  nextSessions: readonly SessionSummary[],
  prevIndex: Readonly<Record<string, readonly string[]>> | undefined,
): Readonly<Record<string, readonly string[]>> {
  if (
    prevIndex &&
    prevSessions &&
    prevSessions.length === nextSessions.length
  ) {
    let topologySame = true;
    for (let i = 0; i < nextSessions.length; i++) {
      const a = prevSessions[i]!;
      const b = nextSessions[i]!;
      if (a.id !== b.id || a.parentSessionId !== b.parentSessionId) {
        topologySame = false;
        break;
      }
    }
    if (topologySame) {
      return prevIndex;
    }
  }
  const map: Record<string, string[]> = {};
  let hasAny = false;
  for (const s of nextSessions) {
    if (!s.parentSessionId) continue;
    hasAny = true;
    const list = map[s.parentSessionId];
    if (list) list.push(s.id);
    else map[s.parentSessionId] = [s.id];
  }
  return hasAny ? map : EMPTY_CHILD_IDS_BY_PARENT;
}

function capMessagesBySession(
  prev: Readonly<Record<string, readonly ChatMessage[]>>,
  next: Readonly<Record<string, readonly ChatMessage[]>>,
  activeSessionId: string | null,
  sessionsById: Readonly<Record<string, SessionSummary>>,
): Readonly<Record<string, readonly ChatMessage[]>> {
  for (const id of Object.keys(next)) {
    if (next[id] !== prev[id]) {
      sessionMessageLruOrder.set(id, ++sessionMessageLruSeq);
    }
  }
  const keys = Object.keys(next);
  if (keys.length <= MAX_CACHED_SESSION_MESSAGES) {
    return next;
  }
  const evictable = keys
    .filter((id) => {
      if (id === activeSessionId) return false;
      const summary = sessionsById[id];
      if (summary?.status === "running") return false;
      return true;
    })
    .sort(
      (a, b) =>
        (sessionMessageLruOrder.get(a) ?? 0) -
        (sessionMessageLruOrder.get(b) ?? 0),
    );
  const toDropCount = keys.length - MAX_CACHED_SESSION_MESSAGES;
  if (toDropCount <= 0) {
    return next;
  }
  let dropCandidates = evictable;
  if (dropCandidates.length < toDropCount) {
    const runningBackground = keys
      .filter((id) => {
        if (id === activeSessionId) return false;
        return sessionsById[id]?.status === "running";
      })
      .sort(
        (a, b) =>
          (sessionMessageLruOrder.get(a) ?? 0) -
          (sessionMessageLruOrder.get(b) ?? 0),
      );
    dropCandidates = [...evictable, ...runningBackground];
  }
  if (dropCandidates.length === 0) {
    return next;
  }
  const dropSet = new Set(dropCandidates.slice(0, toDropCount));
  const trimmed: Record<string, readonly ChatMessage[]> = {};
  for (const id of keys) {
    if (dropSet.has(id)) {
      sessionMessageLruOrder.delete(id);
      continue;
    }
    trimmed[id] = next[id]!;
  }
  return trimmed;
}

function applyDerivedSessionFields(
  state: SessionStoreState | undefined,
  patch: Partial<SessionStoreState>,
): Partial<SessionStoreState> {
  if (!state) return patch;
  let result = patch;
  let effectiveSessionsById = state.sessionsById ?? {};
  if ("sessions" in result && result.sessions) {
    const incoming = result.sessions;
    const nextSessions = applyPinOverlay(state.sessionsById ?? {}, incoming);
    if (nextSessions !== incoming) {
      const { sessionsById: _stale, ...rest } = result;
      result = { ...rest, sessions: nextSessions };
    }
    effectiveSessionsById =
      "sessionsById" in result && result.sessionsById
        ? result.sessionsById
        : deriveSessionsById(nextSessions);
    const nextChildIdsByParent = deriveChildIdsByParent(
      state.sessions,
      nextSessions,
      state.childIdsByParent,
    );
    // Keep archivedSessionCount accurate when sessions transition archived <-> active in-place
    let archivedDelta = 0;
    if (!("archivedSessionCount" in result) && state.sessionsById) {
      for (const nextS of nextSessions) {
        if (nextS.parentSessionId) continue;
        const prevS = state.sessionsById[nextS.id];
        if (!prevS) {
          if (nextS.archived) archivedDelta += 1;
        } else if (Boolean(prevS.archived) !== Boolean(nextS.archived)) {
          archivedDelta += nextS.archived ? 1 : -1;
        }
      }
    }
    result = {
      ...result,
      sessionsById: effectiveSessionsById,
      childIdsByParent: nextChildIdsByParent,
      ...(archivedDelta !== 0
        ? {
            archivedSessionCount: Math.max(
              0,
              (state.archivedSessionCount ?? 0) + archivedDelta,
            ),
          }
        : {}),
    };
  }
  if ("activeSessionId" in result) {
    const prevActive = state.activeSessionId;
    const nextActive = result.activeSessionId ?? null;
    if (prevActive && prevActive !== nextActive && !isDraftSessionId(prevActive)) {
      const effectiveMessages = result.messagesBySession ?? state.messagesBySession;
      const prevMsgs = effectiveMessages[prevActive];
      const prevRunning =
        effectiveSessionsById[prevActive]?.status === "running" ||
        streamingMessageIdBySession.has(prevActive);
      if (prevMsgs && prevMsgs.length > 0 && prevRunning) {
        result = {
          ...result,
          staleHistoryBySession: markSessionHistoryStale(
            result.staleHistoryBySession ?? state.staleHistoryBySession,
            prevActive,
          ),
        };
      }
    }
  }
  if ("messagesBySession" in result && result.messagesBySession) {
    const activeId =
      "activeSessionId" in result
        ? (result.activeSessionId ?? null)
        : state.activeSessionId;
    const capped = capMessagesBySession(
      state.messagesBySession,
      result.messagesBySession,
      activeId,
      effectiveSessionsById,
    );
    const hasMessagesBySession = deriveHasMessagesBySession(
      state.hasMessagesBySession,
      capped,
    );
    if (
      capped !== result.messagesBySession ||
      hasMessagesBySession !== state.hasMessagesBySession
    ) {
      result = {
        ...result,
        messagesBySession: capped,
        hasMessagesBySession,
      };
    }
    if (capped !== result.messagesBySession || capped !== state.messagesBySession) {
      // Evicted transcripts must not leave per-session cursors/loading flags
      // behind: they would keep stale state alive and skip a clean reload.
      const dropped = new Set<string>();
      for (const id of Object.keys(state.messagesBySession)) {
        if (!(id in capped)) dropped.add(id);
      }
      if (dropped.size > 0) {
        const nextCursors =
          result.historyCursorBySession ?? state.historyCursorBySession;
        const nextLoading =
          result.loadingHistoryBySession ?? state.loadingHistoryBySession;
        const nextStale =
          result.staleHistoryBySession ?? state.staleHistoryBySession ?? {};
        const cursors: Record<string, (typeof nextCursors)[string]> = {};
        for (const [id, value] of Object.entries(nextCursors)) {
          if (!dropped.has(id)) cursors[id] = value;
        }
        const loading: Record<string, boolean> = {};
        for (const [id, value] of Object.entries(nextLoading)) {
          if (!dropped.has(id)) loading[id] = value;
        }
        const stale: Record<string, number> = {};
        for (const [id, value] of Object.entries(nextStale)) {
          if (!dropped.has(id)) stale[id] = value;
        }
        result = {
          ...result,
          historyCursorBySession: cursors,
          loadingHistoryBySession: loading,
          staleHistoryBySession: stale,
        };
      }
    }
  }
  return result;
}

export const useSessionStore = create<SessionStoreState>((rawSet, get) => {
  const set: typeof rawSet = ((partial, replace) => {
    if (typeof partial === "function") {
      return rawSet((state) => {
        const next = partial(state);
        if (next && typeof next === "object") {
          return applyDerivedSessionFields(state, next) as SessionStoreState;
        }
        return next;
      }, replace as never);
    }
    if (partial && typeof partial === "object") {
      return rawSet(
        (state) => applyDerivedSessionFields(state, partial) as SessionStoreState,
        replace as never,
      );
    }
    return rawSet(partial, replace as never);
  }) as typeof rawSet;

  client.onStateChange((connectionState) => {
    if (connectionState === "connected") {
      clearBootstrapRetryTimer();
      bootstrapRetryAttempt = 0;
      set({
        connectionState,
        connectionError: null,
        reconnectAttempt: 0,
        nextRetryAt: null,
      });
    } else {
      set({ connectionState });
    }
  });

  client.onReconnectSchedule(({ attempt, nextRetryAt }) => {
    set({ reconnectAttempt: attempt, nextRetryAt });
  });

  client.onEvent((uiEvent) => {
    get().handleUiEvent(uiEvent);
  });

  /** Shows a pin / order change at once, then keeps Core's answer or drops it on failure. */
  const runPinChange = async (
    fields: ReadonlyMap<string, PinFields>,
    request: () => Promise<readonly SessionSummary[]>,
  ): Promise<void> => {
    const change = beginPinChange(get().sessions, fields);
    const refresh = () => set((s) => ({ sessions: s.sessions }));
    refresh();
    try {
      settlePinChange(change, await request());
      refresh();
    } catch (err: unknown) {
      settlePinChange(change, null);
      refresh();
      set({ lastActionError: err instanceof Error ? err.message : String(err) });
      toast.error(formatUserError(err));
    }
  };

  const coreSettingsSync = createCoreSettingsSync({
    client,
    set,
    isConnected: () => get().connectionState === "connected",
  });
  const hydrateWithPendingFlush = async (
    connectedInMs?: number,
    options?: { readonly isReconnect?: boolean },
  ) => {
    // Replay offline preference edits before Core values are hydrated back.
    await coreSettingsSync.writer.flushPending();
    await hydrateFromCore(client, set, get, connectedInMs, options);
  };

  registerCoreProjectSortOrderBridge((sortOrder) => {
    coreSettingsSync.onProjectSortOrder(sortOrder);
  });

  client.onReconnect(() => {
    void hydrateWithPendingFlush(undefined, { isReconnect: true }).catch(
      () => {},
    );
  });

  registerCoreSettingsBridge((patch) => {
    coreSettingsSync.onSettingsPatch(patch);
  });

  registerCoreTopbarBridge((layout) => {
    coreSettingsSync.onTopbar(layout);
  });

  registerCoreStarsBridge((stars) => {
    coreSettingsSync.onStars(stars);
  });

  registerCoreReasoningBridge((modelRef, level) => {
    coreSettingsSync.onReasoning(modelRef, level);
  });

  registerCoreWorkspaceBridge({
    onAdd(project) {
      if (get().connectionState !== "connected") {
        return;
      }
      void client
        .dispatch({
          name: "workspace.add",
          payload: { path: project.path, name: project.name },
        })
        .then(() => {
          useProjectsStore.getState().markProjectSynced(project.path);
        })
        .catch(() => {});
    },
    onRemove(path, options) {
      if (get().connectionState !== "connected") {
        return;
      }
      return client
        .dispatch({
          name: "workspace.remove",
          payload: {
            target: path,
            ...(options?.abortRunning !== undefined
              ? { abortRunning: options.abortRunning }
              : {}),
            ...(options?.purgeSessions ? { purgeSessions: true } : {}),
            ...(options?.removeWorktrees ? { removeWorktrees: true } : {}),
            ...(options?.removeSchedules ? { removeSchedules: true } : {}),
          },
        })
        .then(() => undefined);
    },
    onRename(path, name) {
      if (get().connectionState !== "connected") {
        return;
      }
      void client
        .dispatch({
          name: "workspace.rename",
          payload: { target: path, name },
        })
        .catch(() => {});
    },
    onPin(path, pinned) {
      if (get().connectionState !== "connected") {
        return;
      }
      void client
        .dispatch({
          name: "workspace.pin",
          payload: { target: path, pinned },
        })
        .catch(() => {});
    },
  });

  const flushDeltaEntries = (
    batch: Iterable<readonly [string, ReturnType<typeof pendingDeltas.get> & object]>,
  ) => {
    rawSet((s) => {
      const nextBySession: Record<string, readonly ChatMessage[]> = {
        ...s.messagesBySession,
      };
      let mutated = false;
      for (const [sessionId, chunks] of batch) {
        if (!chunks || chunks.length === 0) continue;
        const prevList = nextBySession[sessionId] ?? [];
        let list: ChatMessage[] | null = null;
        let sessionMutated = false;

        // 1. Apply batched user-shell stdout updates without spawning a phantom assistant message.
        for (const chunk of chunks) {
          if (chunk.kind !== "shell.output") continue;
          const curList = list ?? prevList;
          let shellIdx = -1;
          for (let i = curList.length - 1; i >= 0; i--) {
            if (curList[i]?.userShell?.runId === chunk.runId) {
              shellIdx = i;
              break;
            }
          }
          if (shellIdx === -1) continue;
          const shellTarget = curList[shellIdx]!;
          if (!shellTarget.userShell || shellTarget.userShell.status !== "running") {
            continue;
          }
          const nextOutput =
            typeof chunk.output === "string"
              ? chunk.output
              : shellTarget.userShell.output + (chunk.chunk ?? "");
          if (!list) list = [...prevList];
          list[shellIdx] = {
            ...shellTarget,
            userShell: {
              ...shellTarget.userShell,
              output: nextOutput,
              ...(chunk.truncated ? { truncated: true } : {}),
            },
          };
          sessionMutated = true;
        }

        // 2. Apply streaming assistant text / thinking / tool.stream chunks if any.
        let hasAssistantChunks = false;
        for (const chunk of chunks) {
          if (chunk.kind !== "shell.output") {
            hasAssistantChunks = true;
            break;
          }
        }
        if (hasAssistantChunks) {
          if (!list) list = [...prevList];
          let targetIdx = findTargetAssistantIndex(list, sessionId);
          let target = targetIdx !== -1 ? list[targetIdx] : undefined;
          if (!target) {
            target = {
              id: nextMessageId(),
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              segments: [],
              status: "streaming",
              timestamp: Date.now(),
            };
            list.push(target);
            targetIdx = list.length - 1;
            streamingMessageIdBySession.set(sessionId, target.id);
          }
          // Ignore late deltas after the user already aborted this turn.
          if (target.status !== "aborted") {
            let updated: ChatMessage = { ...target, hasEvent: true };
            let mutableToolCalls: ToolCallItem[] | null = null;
            for (const chunk of chunks) {
              if (chunk.kind === "shell.output") continue;
              if (chunk.kind === "tool.stream") {
                const baseTools = mutableToolCalls ?? updated.toolCalls;
                const tcIdx = baseTools.findIndex(
                  (tc) => tc.id === chunk.toolId && tc.status === "running",
                );
                if (tcIdx !== -1) {
                  if (!mutableToolCalls) {
                    mutableToolCalls = [...updated.toolCalls];
                  }
                  const tc = mutableToolCalls[tcIdx]!;
                  const prevStream = tc.streamOutput ?? "";
                  const nextStream = (prevStream + chunk.chunk).slice(
                    -MAX_LIVE_TOOL_STREAM_CHARS,
                  );
                  mutableToolCalls[tcIdx] = {
                    ...tc,
                    output: truncateLiveToolOutput(chunk.output),
                    progress: chunk.progress,
                    streamOutput: nextStream,
                  };
                }
              } else {
                if (mutableToolCalls) {
                  updated = { ...updated, toolCalls: mutableToolCalls };
                  mutableToolCalls = null;
                }
                updated =
                  chunk.kind === "thinking"
                    ? appendThinkingDelta(updated, chunk.text, chunk.ts)
                    : appendTextDelta(updated, chunk.text, chunk.ts);
              }
            }
            if (mutableToolCalls) {
              updated = { ...updated, toolCalls: mutableToolCalls };
            }
            list[targetIdx] = updated;
            sessionMutated = true;
          }
        }

        if (sessionMutated && list) {
          nextBySession[sessionId] = list;
          sessionMessageLruOrder.set(sessionId, ++sessionMessageLruSeq);
          mutated = true;
        }
      }
      if (!mutated) {
        return {};
      }
      return applyDerivedSessionFields(s, {
        messagesBySession: nextBySession,
      });
    });
  };

  const applyPendingDeltas = () => {
    if (deltaThrottleTimer !== null) {
      clearTimeout(deltaThrottleTimer);
      deltaThrottleTimer = null;
    }
    if (rafHandle !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafHandle);
    }
    rafHandle = null;
    if (pendingDeltas.size === 0) {
      return;
    }
    lastDeltaFlushAt =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const batch = [...pendingDeltas.entries()];
    pendingDeltas.clear();
    flushDeltaEntries(batch);
  };

  const flushSessionPendingDeltas = (sessionId: string) => {
    const chunks = pendingDeltas.get(sessionId);
    if (!chunks || chunks.length === 0) {
      return;
    }
    pendingDeltas.delete(sessionId);
    if (pendingDeltas.size === 0) {
      if (deltaThrottleTimer !== null) {
        clearTimeout(deltaThrottleTimer);
        deltaThrottleTimer = null;
      }
      if (rafHandle !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafHandle);
      }
      rafHandle = null;
      lastDeltaFlushAt =
        typeof performance !== "undefined" ? performance.now() : Date.now();
    }
    flushDeltaEntries([[sessionId, chunks]]);
  };

  const scheduleDeltaFlush = () => {
    if (typeof requestAnimationFrame !== "function") {
      applyPendingDeltas();
      return;
    }
    if (rafHandle !== null || deltaThrottleTimer !== null) {
      return;
    }
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsed = now - lastDeltaFlushAt;
    if (elapsed >= STREAM_DELTA_FLUSH_INTERVAL_MS) {
      rafHandle = requestAnimationFrame(() => {
        rafHandle = null;
        applyPendingDeltas();
      });
    } else {
      deltaThrottleTimer = setTimeout(() => {
        deltaThrottleTimer = null;
        if (rafHandle === null) {
          rafHandle = requestAnimationFrame(() => {
            rafHandle = null;
            applyPendingDeltas();
          });
        }
      }, STREAM_DELTA_FLUSH_INTERVAL_MS - elapsed);
    }
  };

  return {
    ...INITIAL_DATA_STATE,

    flushPendingDeltas: applyPendingDeltas,

    ...createModelActions(client, set, get),

    async refreshRuntimes() {
      if (get().connectionState !== "connected") {
        return;
      }
      const list = await client.query<undefined, DesktopRuntimeEntry[]>({
        name: "runtime.list",
      });
      if (!Array.isArray(list)) {
        return;
      }
      const active = list.find((r) => r.active);
      set((s) => {
        const nextProgress = { ...s.runtimeInstallProgressById };
        for (const rt of list) {
          if (rt.installProgress) {
            nextProgress[rt.id] = rt.installProgress;
          } else if (rt.state !== "installing") {
            delete nextProgress[rt.id];
          }
        }
        return {
          runtimes: list,
          runtimeInstallProgressById: nextProgress,
          ...(active
            ? {
                runtimeId: active.id,
                capabilities: active.capabilities,
              }
            : {
                runtimeId: s.runtimeId,
                capabilities: s.capabilities,
              }),
        };
      });
    },

    async setGlobalRuntime(id: string) {
      await client.dispatch({
        name: "runtime.set",
        payload: { id },
      });
      await get().refreshRuntimes();
      void get()
        .refreshModels()
        .catch(() => {});
    },

    async restartRuntime(id: string) {
      await client.dispatch({
        name: "runtime.restart",
        payload: { id },
      });
      await get().refreshRuntimes();
    },

    async installRuntime(id: string) {
      await client.dispatch({
        name: "runtime.install",
        payload: { id },
      });
      await get().refreshRuntimes();
    },

    async uninstallRuntime(id: string, force?: boolean) {
      await client.dispatch({
        name: "runtime.uninstall",
        payload: { id, ...(force ? { force: true } : {}) },
      });
      await get().refreshRuntimes();
      void get()
        .refreshModels()
        .catch(() => {});
    },

    async setRuntimePath(id: string, customPath?: string) {
      await client.dispatch({
        name: "runtime.path.set",
        payload: { id, path: customPath ?? "" },
      });
      await get().refreshRuntimes();
    },

    async connect(customWsUrl?: string) {
      // Deduplicate concurrent connect() calls (e.g. React StrictMode double-mount).
      if (connectInFlight) {
        return connectInFlight;
      }
      // Native shell reported the device token revoked: never reconnect.
      if (isNativeTokenRevoked()) {
        return;
      }
      if (!customWsUrl && get().connectionState === "connected") {
        return;
      }

      lastRequestedCustomWsUrl = customWsUrl;
      clearBootstrapRetryTimer();

      // Attach desktop shell sidecar restart listeners immediately so late sidecar readiness always connects.
      if (isDesktopShell() && !sidecarListenerAttached) {
        sidecarListenerAttached = true;
        void listen<{
          ws_url: string | null;
          token: string | null;
          startup_ms: number | null;
        }>("core:ready", (ev) => {
          const { ws_url, token, startup_ms } = ev.payload;
          if (ws_url) {
            clearBootstrapRetryTimer();
            bootstrapRetryAttempt = 0;
            set({
              wsUrl: ws_url,
              sidecarStartupMs: startup_ms ?? null,
              connectionError: null,
              reconnectAttempt: 0,
              nextRetryAt: null,
            });
            void client
              .connect(ws_url, token ?? undefined)
              .then(() => hydrateWithPendingFlush())
              .catch(() => {});
          }
        }).catch(() => {});
        void listen<{ code: number | null; retry_in_ms: number }>(
          "core:crashed",
          (ev) => {
            if (get().connectionState !== "connected") {
              set({
                connectionError: `Mira Core restarted (retrying in ${ev.payload.retry_in_ms}ms)`,
              });
            }
          },
        ).catch(() => {});
      }

      // Trigger an immediate retry when the window regains focus or network returns.
      if (typeof window !== "undefined" && !networkListenersAttached) {
        networkListenersAttached = true;
        const retryIfDisconnected = () => {
          if (
            get().connectionState === "disconnected" &&
            !connectInFlight
          ) {
            clearBootstrapRetryTimer();
            void get().connect(lastRequestedCustomWsUrl);
          }
        };
        window.addEventListener("online", retryIfDisconnected);
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") {
            retryIfDisconnected();
          }
        });
      }

      const task = (async () => {
        const t0 = performance.now();
        set({
          connectionError: null,
          connectionState: "connecting",
          nextRetryAt: null,
        });
        try {
          const bootstrap = customWsUrl
            ? { wsUrl: customWsUrl }
            : await discoverCoreBootstrap();

          set({
            wsUrl: bootstrap.wsUrl,
            sidecarStartupMs: bootstrap.sidecarStartupMs ?? null,
          });

          await client.connect(bootstrap.wsUrl, bootstrap.token);
          bootstrapRetryAttempt = 0;
          clearBootstrapRetryTimer();
          const connectedInMs = Math.round(performance.now() - t0);
          await hydrateWithPendingFlush(connectedInMs);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          bootstrapRetryAttempt += 1;
          const delay = Math.min(
            BOOTSTRAP_RETRY_BASE_MS * 2 ** Math.min(bootstrapRetryAttempt - 1, 4),
            BOOTSTRAP_RETRY_MAX_MS,
          );
          const nextRetryAt = Date.now() + delay;
          set({
            connectionError: message,
            connectionState: "disconnected",
            reconnectAttempt: bootstrapRetryAttempt,
            nextRetryAt,
          });

          // Schedule automatic retry (even if CoreWsClient never opened a socket).
          clearBootstrapRetryTimer();
          bootstrapRetryTimer = setTimeout(() => {
            bootstrapRetryTimer = null;
            if (get().connectionState !== "connected" && !connectInFlight) {
              void get().connect(lastRequestedCustomWsUrl);
            }
          }, delay);
        } finally {
          connectInFlight = null;
        }
      })();

      connectInFlight = task;
      return task;
    },

    setCwd(cwd: string) {
      const prevCwd = get().cwd;
      set((s) => ({
        cwd,
        ...(s.cwd !== cwd
          ? {
              pendingWorktreeMode: null,
              pendingTeamMode: null,
              pendingPermissionMode: null,
            }
          : {}),
      }));
      if (prevCwd !== cwd && get().connectionState === "connected") {
        void get()
          .refreshModels()
          .catch(() => {});
      }
    },

    startNewThread(cwdOverride?: string) {
      const nextCwd = (cwdOverride ?? get().cwd).trim() || ".";
      const prevId = get().activeSessionId;
      let emptySessionToDispose: string | null = null;

      if (prevId) {
        if (isDraftSessionId(prevId)) {
          if ((get().messagesBySession[prevId]?.length ?? 0) === 0) {
            draftMeta.delete(prevId);
          }
        } else {
          const prevSession = get().sessions.find((x) => x.id === prevId);
          if (
            prevSession &&
            prevSession.status === "idle" &&
            prevSession.metadata?.role !== "secretary" &&
            !isVisibleThreadSession(prevSession, {
              sessionTitles: get().sessionTitles,
              messagesBySession: get().messagesBySession,
            })
          ) {
            emptySessionToDispose = prevId;
          }
        }
      }

      set((s) => {
        if (!emptySessionToDispose) {
          return {
            activeSessionId: null,
            cwd: nextCwd,
            selectedModel: null,
            pendingWorktreeMode: null,
            pendingTeamMode: null,
            pendingPermissionMode: null,
            pendingThinkingLevel: null,
            lastActionError: null,
          };
        }
        const { [emptySessionToDispose]: _m, ...restMsgs } = s.messagesBySession;
        const { [emptySessionToDispose]: _t, ...restTitles } = s.sessionTitles;
        const { [emptySessionToDispose]: _a, ...restApprovals } =
          s.approvalsBySession;
        const { [emptySessionToDispose]: _u, ...restUsage } = s.usageBySession;
        return {
          sessions: s.sessions.filter((x) => x.id !== emptySessionToDispose),
          activeSessionId: null,
          cwd: nextCwd,
          selectedModel: null,
          pendingWorktreeMode: null,
          pendingTeamMode: null,
          pendingPermissionMode: null,
          pendingThinkingLevel: null,
          lastActionError: null,
          messagesBySession: restMsgs,
          sessionTitles: restTitles,
          approvalsBySession: restApprovals,
          usageBySession: restUsage,
        };
      });

      if (emptySessionToDispose) {
        void client
          .dispatch({
            name: "session.dispose",
            payload: { sessionId: emptySessionToDispose },
          })
          .catch(() => {});
      }
    },

    setPendingTeamMode(enabled: boolean | null) {
      set({ pendingTeamMode: enabled });
    },

    setPendingPermissionMode(mode: PermissionMode | null) {
      set({ pendingPermissionMode: mode });
    },

    async setSessionThinkingLevel(
      level: ThinkingLevel,
      modelRefKey?: string,
    ) {
      if (modelRefKey) {
        const prev = readReasoningLevelMap();
        if (prev[modelRefKey] !== level) {
          writeReasoningLevelMap({ ...prev, [modelRefKey]: level });
        }
        if (get().connectionState === "connected") {
          void client
            .dispatch({
              name: "model.reasoning.set",
              payload: { model: modelRefKey, level },
            })
            .catch(() => {});
        }
      }

      const activeId = get().activeSessionId;
      if (
        activeId &&
        !isDraftSessionId(activeId) &&
        get().connectionState === "connected"
      ) {
        try {
          const updated = await client.dispatch<
            { sessionId: string; level: ThinkingLevel },
            SessionSummary
          >({
            name: "session.setThinkingLevel",
            payload: { sessionId: activeId, level },
          });
          set((s) => ({
            pendingThinkingLevel: null,
            sessions: s.sessions.some((x) => x.id === updated.id)
              ? s.sessions.map((x) => (x.id === updated.id ? updated : x))
              : [updated, ...s.sessions],
            lastActionError: null,
          }));
          return;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          set({ lastActionError: message });
          toast.error(formatUserError(err));
        }
      } else {
        set({ pendingThinkingLevel: level });
      }
    },

    setNewSessionWorktree(projectCwd: string, enabled: boolean) {
      if (get().newSessionWorktreeByCwd[projectCwd] === enabled) return;
      set((s) => ({
        newSessionWorktreeByCwd: {
          ...s.newSessionWorktreeByCwd,
          [projectCwd]: enabled,
        },
      }));
    },

    async setWorktreeMode(enabled: boolean, projectCwd?: string) {
      const activeId = get().activeSessionId;
      if (activeId && !isDraftSessionId(activeId)) {
        try {
          const updated = await client.dispatch<
            { sessionId: string; enabled: boolean },
            SessionSummary
          >({
            name: "session.setWorktree",
            payload: { sessionId: activeId, enabled },
          });
          set((s) => ({
            pendingWorktreeMode: null,
            sessions: s.sessions.some((x) => x.id === updated.id)
              ? s.sessions.map((x) => (x.id === updated.id ? updated : x))
              : [updated, ...s.sessions],
            lastActionError: null,
          }));
          return;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          set({ lastActionError: message });
          throw err;
        }
      }
      set({ pendingWorktreeMode: enabled });
      const cwd = (projectCwd ?? get().cwd).trim();
      if (!cwd || cwd === ".") return;
      get().setNewSessionWorktree(cwd, enabled);
      if (get().connectionState !== "connected") return;
      try {
        await client.dispatch({
          name: "git.worktree.config.set",
          payload: { cwd, newSessionWorktree: enabled },
        });
      } catch (err: unknown) {
        // This chat still uses the choice; only remembering it failed.
        toast.error(formatUserError(err));
      }
    },

    async setSelectedModel(
      model: ModelRef | null,
      thinkingLevel?: ThinkingLevel,
    ) {
      if (model && thinkingLevel) {
        const refKey = model.provider
          ? `${model.provider}/${model.id}`
          : model.id;
        const prev = readReasoningLevelMap();
        if (prev[refKey] !== thinkingLevel) {
          writeReasoningLevelMap({ ...prev, [refKey]: thinkingLevel });
        }
        if (get().connectionState === "connected") {
          void client
            .dispatch({
              name: "model.reasoning.set",
              payload: { model: refKey, level: thinkingLevel },
            })
            .catch(() => {});
        }
      }

      const activeId = get().activeSessionId;
      if (!activeId || isDraftSessionId(activeId)) {
        set({
          selectedModel: model,
          ...(thinkingLevel ? { pendingThinkingLevel: thinkingLevel } : {}),
        });
        return;
      }

      set({ selectedModel: model });
      try {
        await client.dispatch({
          name: "session.setModel",
          payload: {
            sessionId: activeId,
            model: model ?? "auto",
            operatorInitiated: true,
            ...(thinkingLevel ? { thinkingLevel } : {}),
          },
        });
        set({ lastActionError: null });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        set({ lastActionError: message });
        toast.error(formatUserError(err));
      }
    },

    async createSession(
      cwdOverride?: string,
      systemPrompt?: string,
      options?: {
        readonly worktree?: boolean;
        readonly teamMode?: boolean;
        readonly permissionMode?: PermissionMode;
        readonly thinkingLevel?: ThinkingLevel;
      },
    ) {
      const cwd = (cwdOverride ?? get().cwd).trim() || ".";
      const model = get().selectedModel;
      const trimmedPrompt = systemPrompt?.trim();
      const useTeamMode =
        options?.teamMode !== undefined
          ? options.teamMode
          : get().pendingTeamMode;
      const usePermissionMode =
        options?.permissionMode ?? get().pendingPermissionMode;
      const useThinkingLevel =
        options?.thinkingLevel ?? get().pendingThinkingLevel;
      const activeBefore = get().activeSessionId;
      try {
        let useWorktree = options?.worktree ?? resolveNewChatWorktree(get(), cwd);
        if (useWorktree === undefined && get().connectionState === "connected") {
          // Sent before the project's remembered choice finished loading.
          const config = await client
            .query<{ cwd: string }, { readonly newSessionWorktree?: boolean }>({
              name: "git.worktree.config.get",
              params: { cwd },
            })
            .catch(() => undefined);
          useWorktree = config?.newSessionWorktree === true;
        }
        const summary = await client.dispatch<
          Record<string, unknown>,
          SessionSummary
        >({
          name: "session.create",
          payload: {
            cwd,
            ...(model ? { model } : {}),
            ...(trimmedPrompt ? { systemPrompt: trimmedPrompt } : {}),
            ...(useWorktree ? { worktree: true } : {}),
            ...(typeof useTeamMode === "boolean"
              ? { teamMode: useTeamMode }
              : {}),
            ...(usePermissionMode ? { permissionMode: usePermissionMode } : {}),
            ...(useThinkingLevel ? { thinkingLevel: useThinkingLevel } : {}),
          },
        });
        // R11: `session.create` applies `teamMode` in Core before the first turn;
        // the returned summary is the single source of truth (no second set, no
        // optimistic overwrite).
        set((s) => {
          const draftTitle =
            activeBefore && isDraftSessionId(activeBefore)
              ? s.sessionTitles[activeBefore]
              : undefined;
          return {
            sessions: [summary, ...s.sessions.filter((x) => x.id !== summary.id)],
            // A draft whose send is under way keeps the view until the sender moves its
            // messages over; switching now would show an empty home page in between.
            activeSessionId:
              s.activeSessionId === activeBefore &&
              !(activeBefore && streamingMessageIdBySession.has(activeBefore))
                ? summary.id
                : s.activeSessionId,
            pendingWorktreeMode: null,
            pendingTeamMode: null,
            pendingPermissionMode: null,
            pendingThinkingLevel: null,
            ...(draftTitle && !s.sessionTitles[summary.id]
              ? {
                  sessionTitles: {
                    ...s.sessionTitles,
                    [summary.id]: draftTitle,
                  },
                }
              : {}),
            messagesBySession: {
              ...s.messagesBySession,
              [summary.id]: s.messagesBySession[summary.id] ?? [],
            },
            lastActionError: null,
          };
        });
        return summary;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        set({ lastActionError: message });
        return null;
      }
    },

    async renameSession(sessionId: string, title: string) {
      const trimmed = title.trim();
      if (!trimmed) {
        return;
      }
      set((s) => ({
        sessionTitles: { ...s.sessionTitles, [sessionId]: trimmed },
      }));
      if (isDraftSessionId(sessionId)) {
        return;
      }
      try {
        const updated = await client.dispatch<
          { sessionId: string; title: string },
          SessionSummary
        >({
          name: "session.update",
          payload: { sessionId, title: trimmed },
        });
        set((s) => ({
          sessions: s.sessions.some((x) => x.id === updated.id)
            ? s.sessions.map((x) => (x.id === updated.id ? updated : x))
            : [updated, ...s.sessions],
          sessionTitles: updated.title
            ? { ...s.sessionTitles, [updated.id]: updated.title }
            : s.sessionTitles,
        }));
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        set({ lastActionError: message });
        toast.error(formatUserError(err));
      }
    },

    async togglePinSession(sessionId: string) {
      if (isDraftSessionId(sessionId)) {
        return;
      }
      const { sessions } = get();
      const current = sessions.find((x) => x.id === sessionId);
      const nextPinned = !current?.pinned;
      const fields = new Map<string, PinFields>();
      if (nextPinned && !current?.parentSessionId) {
        const { top, normalized } = resolvePinToTop(
          sessions.filter((s) => s.pinned && !s.parentSessionId),
        );
        for (const [id, sortOrder] of normalized) {
          fields.set(id, { pinned: true, sortOrder });
        }
        fields.set(sessionId, { pinned: true, sortOrder: top });
      } else {
        fields.set(sessionId, { pinned: nextPinned, sortOrder: undefined });
      }
      await runPinChange(fields, async () => {
        const updated = await client.dispatch<
          { sessionId: string; pinned: boolean },
          SessionSummary
        >({
          name: "session.update",
          payload: { sessionId, pinned: nextPinned },
        });
        // Pinning from an archived list or search result: the thread may not be loaded yet.
        if (!get().sessions.some((x) => x.id === updated.id)) {
          set((s) => ({ sessions: [updated, ...s.sessions] }));
        }
        return [updated];
      });
    },

    async setSessionNote(sessionId: string, text: string) {
      if (isDraftSessionId(sessionId)) {
        return false;
      }
      const res = await client.dispatch<
        { sessionId: string; text: string; author: "user" },
        {
          readonly sessionId: string;
          readonly note: SessionSummary["note"];
          readonly updated: boolean;
        }
      >({
        name: "session.note.set",
        payload: { sessionId, text, author: "user" },
      });
      if (res.note) {
        const nextNote = res.note;
        set((s) => ({
          sessions: s.sessions.map((x) =>
            x.id === sessionId ? { ...x, note: nextNote } : x,
          ),
        }));
      }
      return res.updated;
    },

    async clearSessionNote(sessionId: string) {
      if (isDraftSessionId(sessionId)) {
        return false;
      }
      const res = await client.dispatch<
        { sessionId: string },
        { readonly sessionId: string; readonly cleared: boolean }
      >({
        name: "session.note.clear",
        payload: { sessionId },
      });
      set((s) => ({
        sessions: s.sessions.map((x) => {
          if (x.id !== sessionId) return x;
          const { note: _removed, ...rest } = x;
          return rest;
        }),
      }));
      return res.cleared;
    },

    async reorderSessions(options) {
      const movedId = options.movedSessionId;
      if (movedId && isDraftSessionId(movedId)) {
        return;
      }
      const pinnedAfter = (s: SessionSummary): boolean =>
        s.id === movedId && options.pinned !== undefined ? options.pinned : Boolean(s.pinned);
      const { sessions } = get();
      const roots = sessions.filter((s) => !s.parentSessionId);
      const pinnedIds = new Set(roots.filter(pinnedAfter).map((s) => s.id));
      const currentIds = roots
        .filter((s) => pinnedIds.has(s.id))
        .sort(comparePinnedOrder)
        .map((s) => s.id);
      const requestedIds = options.sessionIds.filter((id) => pinnedIds.has(id));
      const fields = new Map<string, PinFields>();
      if (requestedIds.length > 0) {
        mergePinnedOrder(currentIds, requestedIds, movedId).forEach((id, sortOrder) => {
          fields.set(id, { pinned: true, sortOrder });
        });
      }
      if (movedId && options.pinned === false) {
        fields.set(movedId, { pinned: false, sortOrder: undefined });
      }
      if (fields.size === 0) {
        return;
      }
      await runPinChange(fields, () =>
        client.dispatch<typeof options, readonly SessionSummary[]>({
          name: "session.reorder",
          payload: options,
        }),
      );
    },

    async archiveSession(sessionId: string, options) {
      if (isDraftSessionId(sessionId)) {
        await get().disposeSession(sessionId);
        return undefined;
      }
      const stateBefore = get();
      const targetBefore = stateBefore.sessions.find((s) => s.id === sessionId);
      const wasArchived = Boolean(targetBefore?.archived);
      const wasActive = isSessionOrDescendant(
        stateBefore.sessions,
        stateBefore.activeSessionId,
        sessionId,
      );
      const fallbackTitle =
        stateBefore.sessionTitles[sessionId]?.trim() ||
        targetBefore?.title?.trim() ||
        i18n.t("sidebar.untitledThread");
      pendingDeltas.delete(sessionId);
      streamingMessageIdBySession.delete(sessionId);
      try {
        const updated = await client.dispatch<
          { sessionId: string; force?: boolean },
          SessionSummary
        >({
          name: "session.archive",
          payload: { sessionId, ...(options?.force ? { force: true } : {}) },
        });
        discardSessionDrafts([sessionId]);
        let nextActiveToPrefetch: string | null = null;
        set((s) => {
          const nextSessions = mergeSessionSummaryWithArchiveCascade(
            s.sessions,
            updated,
          );
          const affectsActive = isSessionOrDescendant(
            nextSessions,
            s.activeSessionId,
            sessionId,
          );
          const nextSession = affectsActive
            ? pickFallbackActiveSession(
                nextSessions,
                sessionId,
                {
                  sessionTitles: s.sessionTitles,
                  hasMessagesBySession: s.hasMessagesBySession,
                },
                updated,
              )
            : null;
          if (affectsActive && nextSession) {
            nextActiveToPrefetch = nextSession.id;
          }
          let nextApprovals = expireSessionApprovals(
            s.approvalsBySession,
            sessionId,
          );
          const archivedIds = new Set<string>([sessionId]);
          for (const candidate of nextSessions) {
            if (
              candidate.id !== sessionId &&
              isSessionOrDescendant(nextSessions, candidate.id, sessionId)
            ) {
              archivedIds.add(candidate.id);
              nextApprovals = expireSessionApprovals(
                nextApprovals,
                candidate.id,
              );
            }
          }
          const nextActiveId = affectsActive
            ? (nextSession?.id ?? null)
            : s.activeSessionId;
          const dropIds = new Set(archivedIds);
          if (nextActiveId) dropIds.delete(nextActiveId);
          for (const id of dropIds) {
            sessionMessageLruOrder.delete(id);
          }
          const omitDropped = <T>(
            rec: Readonly<Record<string, T>>,
          ): Readonly<Record<string, T>> => {
            const copy: Record<string, T> = {};
            for (const [id, value] of Object.entries(rec)) {
              if (!dropIds.has(id)) copy[id] = value;
            }
            return copy;
          };
          return {
            sessions: nextSessions,
            activeSessionId: nextActiveId,
            ...(affectsActive && nextSession
              ? {
                  cwd: nextSession.cwd,
                  selectedModel: nextSession.model ?? null,
                }
              : {}),
            approvalsBySession: nextApprovals,
            messagesBySession: omitDropped(s.messagesBySession),
            hasMessagesBySession: omitDropped(s.hasMessagesBySession),
            historyCursorBySession: omitDropped(s.historyCursorBySession),
            loadingHistoryBySession: omitDropped(s.loadingHistoryBySession),
          };
        });
        if (nextActiveToPrefetch) {
          void fetchSessionHistoryIfMissing(
            client,
            nextActiveToPrefetch,
            set,
            get,
          );
        }
        if (!wasArchived && !options?.silent) {
          const titleForToast = updated.title?.trim() || fallbackTitle;
          const toastId = `archive:${sessionId}`;
          if (wasActive) {
            pendingArchiveUndo = {
              sessionId,
              title: titleForToast,
              toastId,
              activeAfterArchive: get().activeSessionId,
            };
          }
          toast.success(
            i18n.t("sidebar.archivedToast", { title: titleForToast }),
            {
              id: toastId,
              durationMs: 6000,
              action: {
                label: i18n.t("common.undo"),
                onClick: () => {
                  if (pendingArchiveUndo?.sessionId === sessionId) {
                    pendingArchiveUndo = null;
                  }
                  void get()
                    .unarchiveSession(sessionId, { activate: wasActive })
                    .then((restored) => {
                      if (restored) {
                        toast.success(
                          i18n.t("sidebar.archiveUndoneToast", {
                            title: titleForToast,
                          }),
                          { durationMs: 2400 },
                        );
                      }
                    });
                },
              },
            },
          );
        }
      } catch (err: unknown) {
        if (options?.silent) throw err;
        const undelivered = undeliveredFromError(err);
        if (undelivered) return { undelivered };
        const message = err instanceof Error ? err.message : String(err);
        set({ lastActionError: message });
        toast.error(formatUserError(err));
      }
    },

    canUndoRecentArchiveByShortcut() {
      return resolveValidPendingArchiveUndo(get()) !== null;
    },

    async undoRecentArchiveByShortcut() {
      const pending = resolveValidPendingArchiveUndo(get());
      if (!pending) return false;
      pendingArchiveUndo = null;
      toast.dismiss(pending.toastId);
      const restored = await get().unarchiveSession(pending.sessionId, {
        activate: true,
      });
      if (restored) {
        toast.success(
          i18n.t("sidebar.archiveUndoneToast", { title: pending.title }),
          { durationMs: 2400 },
        );
      }
      return true;
    },

    async unarchiveSession(
      sessionId: string,
      options?: { readonly activate?: boolean; readonly silent?: boolean },
    ) {
      const shouldActivate = options?.activate !== false;
      try {
        const updated = await client.dispatch<
          { sessionId: string },
          SessionSummary
        >({
          name: "session.unarchive",
          payload: { sessionId },
        });
        if (pendingArchiveUndo?.sessionId === sessionId) {
          pendingArchiveUndo = null;
        }
        toast.dismiss(`archive:${sessionId}`);
        set((s) => {
          const nextSessions = s.sessions.some((x) => x.id === updated.id)
            ? s.sessions.map((x) => (x.id === updated.id ? updated : x))
            : [updated, ...s.sessions];
          if (!shouldActivate) {
            return { sessions: nextSessions };
          }
          return {
            sessions: nextSessions,
            activeSessionId: updated.id,
            cwd: updated.cwd,
            ...(updated.model ? { selectedModel: updated.model } : {}),
          };
        });
        if (shouldActivate) {
          void fetchSessionHistoryIfMissing(client, updated.id, set, get);
        }
        return true;
      } catch (err: unknown) {
        if (options?.silent) throw err;
        const message = err instanceof Error ? err.message : String(err);
        set({ lastActionError: message });
        toast.error(formatUserError(err));
        return false;
      }
    },

    async disposeSession(sessionId: string) {
      if (!isDraftSessionId(sessionId)) {
        try {
          await client.dispatch({
            name: "session.dispose",
            payload: { sessionId },
          });
        } catch (err: unknown) {
          // Already gone in Core: only the local copy is left to remove.
          if (!isSessionNotFoundError(err)) throw err;
        }
      }
      discardSessionDrafts([sessionId]);
      pendingDeltas.delete(sessionId);
      streamingMessageIdBySession.delete(sessionId);
      abortedDraftIds.delete(sessionId);
      draftMeta.delete(sessionId);
      let nextActiveToPrefetch: string | null = null;
      set((s) => {
        const removedSession = s.sessions.find((x) => x.id === sessionId);
        const affectsActive = isSessionOrDescendant(
          s.sessions,
          s.activeSessionId,
          sessionId,
        );
        const remaining = s.sessions.filter(
          (x) => !isSessionOrDescendant(s.sessions, x.id, sessionId),
        );
        const nextSession = affectsActive
          ? pickFallbackActiveSession(
              remaining,
              sessionId,
              {
                sessionTitles: s.sessionTitles,
                hasMessagesBySession: s.hasMessagesBySession,
              },
              removedSession,
            )
          : null;
        if (affectsActive && nextSession) {
          nextActiveToPrefetch = nextSession.id;
        }
        const { [sessionId]: _, ...restMessages } = s.messagesBySession;
        const { [sessionId]: _approvals, ...restApprovals } =
          s.approvalsBySession;
        const { [sessionId]: _usage, ...restUsage } = s.usageBySession;
        return {
          sessions: remaining,
          activeSessionId: affectsActive
            ? (nextSession?.id ?? null)
            : s.activeSessionId,
          ...(affectsActive && nextSession
            ? {
                cwd: nextSession.cwd,
                selectedModel: nextSession.model ?? null,
              }
            : {}),
          messagesBySession: restMessages,
          approvalsBySession: restApprovals,
          usageBySession: restUsage,
        };
      });
      if (nextActiveToPrefetch) {
        void fetchSessionHistoryIfMissing(
          client,
          nextActiveToPrefetch,
          set,
          get,
        );
      }
    },

    async cleanSessions(options) {
      const mode = options.mode === "dispose" ? "dispose" : "archive";
      try {
        const res = await client.dispatch<
          {
            readonly projectCwd?: string;
            readonly mode: "archive" | "dispose";
            readonly keepRecent?: number;
            readonly excludeSessionIds?: readonly string[];
            readonly sessionIds?: readonly string[];
            readonly includePinned?: boolean;
            readonly includeUndelivered?: boolean;
          },
          {
            readonly cleanedCount?: number;
            readonly sessionIds?: readonly string[];
            readonly skippedUndelivered?: readonly SkippedUndelivered[];
            readonly archivedSessionIds?: readonly string[];
          }
        >({
          name: "session.clean",
          payload: {
            ...(options.projectCwd ? { projectCwd: options.projectCwd } : {}),
            mode,
            ...(options.keepRecent !== undefined
              ? { keepRecent: options.keepRecent }
              : {}),
            ...(options.excludeSessionIds && options.excludeSessionIds.length > 0
              ? { excludeSessionIds: options.excludeSessionIds }
              : {}),
            ...(options.sessionIds ? { sessionIds: options.sessionIds } : {}),
            ...(options.includePinned ? { includePinned: true } : {}),
            ...(options.includeUndelivered ? { includeUndelivered: true } : {}),
          },
        });
        const cleanedIds = Array.isArray(res?.sessionIds) ? res.sessionIds : [];
        discardSessionDrafts(cleanedIds);
        if (cleanedIds.length > 0) {
          const now = Date.now();
          set((s) => {
            const isCleanedOrDescendant = (candidateId: string): boolean =>
              cleanedIds.some((rootId) =>
                isSessionOrDescendant(s.sessions, candidateId, rootId),
              );
            if (mode === "dispose") {
              const remaining = s.sessions.filter(
                (x) => !isCleanedOrDescendant(x.id),
              );
              const nextMessages = { ...s.messagesBySession };
              const nextApprovals = { ...s.approvalsBySession };
              const nextUsage = { ...s.usageBySession };
              for (const item of s.sessions) {
                if (isCleanedOrDescendant(item.id)) {
                  delete nextMessages[item.id];
                  delete nextApprovals[item.id];
                  delete nextUsage[item.id];
                }
              }
              return {
                sessions: remaining,
                messagesBySession: nextMessages,
                approvalsBySession: nextApprovals,
                usageBySession: nextUsage,
              };
            }
            const nextSessions = s.sessions.map((x) =>
              isCleanedOrDescendant(x.id)
                ? { ...x, archived: true, archivedAt: x.archivedAt ?? now }
                : x,
            );
            return { sessions: nextSessions };
          });
        }
        return {
          cleanedCount: res?.cleanedCount ?? cleanedIds.length,
          sessionIds: cleanedIds,
          skippedUndelivered: res?.skippedUndelivered ?? [],
          archivedSessionIds:
            mode === "archive"
              ? Array.isArray(res?.archivedSessionIds)
                ? res.archivedSessionIds
                : cleanedIds
              : [],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        set({ lastActionError: message });
        toast.error(formatUserError(err));
        return {
          cleanedCount: 0,
          sessionIds: [],
          skippedUndelivered: [],
          archivedSessionIds: [],
        };
      }
    },

    async unarchiveSessions(sessionIds: readonly string[]) {
      const res = await client.dispatch<
        { sessionIds: readonly string[] },
        UnarchiveManyResult
      >({ name: "session.unarchiveMany", payload: { sessionIds } });
      const restored = new Set(res.restored);
      if (restored.size > 0) {
        set((s) => ({
          sessions: s.sessions.map((x) =>
            restored.has(x.id) ? { ...x, archived: false } : x,
          ),
        }));
      }
      return res;
    },

    prefetchSessionHistory(sessionId: string) {
      void fetchSessionHistoryIfMissing(client, sessionId, set, get);
    },

    async loadOlderHistory(sessionId: string) {
      await loadOlderSessionHistory(client, sessionId, set, get);
    },

    upsertSessionSummary(summary: SessionSummary) {
      set((s) => {
        const exists = s.sessions.some((x) => x.id === summary.id);
        const nextSessions = exists
          ? s.sessions.map((x) => (x.id === summary.id ? summary : x))
          : [summary, ...s.sessions];
        return {
          sessions: nextSessions,
          ...(summary.title
            ? {
                sessionTitles: {
                  ...s.sessionTitles,
                  [summary.id]: summary.title,
                },
              }
            : {}),
        };
      });
    },

    selectSession(sessionId: string) {
      const prevId = get().activeSessionId;
      let emptySessionToDispose: string | null = null;
      if (prevId && prevId !== sessionId && !isDraftSessionId(prevId)) {
        const prevSession = get().sessions.find((x) => x.id === prevId);
        if (
          prevSession &&
          prevSession.status === "idle" &&
          prevSession.metadata?.role !== "secretary" &&
          !isVisibleThreadSession(prevSession, {
            sessionTitles: get().sessionTitles,
            messagesBySession: get().messagesBySession,
          })
        ) {
          emptySessionToDispose = prevId;
        }
      }

      set((s) => {
        const target = s.sessions.find((x) => x.id === sessionId);
        return {
          ...(emptySessionToDispose
            ? {
                sessions: s.sessions.filter(
                  (x) => x.id !== emptySessionToDispose,
                ),
              }
            : {}),
          activeSessionId: sessionId,
          pendingWorktreeMode: null,
          pendingPermissionMode: null,
          pendingThinkingLevel: null,
          ...(target?.cwd ? { cwd: target.cwd } : {}),
          selectedModel: target?.model ?? null,
        };
      });

      if (emptySessionToDispose) {
        void client
          .dispatch({
            name: "session.dispose",
            payload: { sessionId: emptySessionToDispose },
          })
          .catch(() => {});
      }
      void fetchSessionHistoryIfMissing(client, sessionId, set, get);
    },

    ...createTurnActions(client, set, get),

    handleUiEvent: createUiEventHandler(
      set,
      get,
      applyPendingDeltas,
      scheduleDeltaFlush,
      flushSessionPendingDeltas,
    ),
  };
});

// Ensure direct `useSessionStore.setState(...)` calls (bridges, resets, tests)
// maintain derived indices (`sessionsById`, `childIdsByParent`, `archivedSessionCount`,
// `hasMessagesBySession`) identically to internal store `set(...)` calls.
const _rawStoreSetState = useSessionStore.setState;
useSessionStore.setState = ((partial, replace) => {
  if (typeof partial === "function") {
    return _rawStoreSetState((state) => {
      const next = partial(state);
      if (next && typeof next === "object") {
        return applyDerivedSessionFields(state, next) as SessionStoreState;
      }
      return next;
    }, replace as never);
  }
  if (partial && typeof partial === "object") {
    return _rawStoreSetState(
      (state) => applyDerivedSessionFields(state, partial) as SessionStoreState,
      replace as never,
    );
  }
  return _rawStoreSetState(partial, replace as never);
}) as typeof useSessionStore.setState;

function syncClientFocusedSessions(state: SessionStoreState): void {
  if (state.connectionState !== "connected") {
    return;
  }
  const activeId = state.activeSessionId;
  client.setFocusedSessions(
    activeId && !isDraftSessionId(activeId) ? [activeId] : [],
  );
}

let suppressingActivePersist = false;
useSessionStore.subscribe((state, prev) => {
  if (
    state.activeSessionId !== prev.activeSessionId ||
    state.connectionState !== prev.connectionState
  ) {
    syncClientFocusedSessions(state);
  }
  if (suppressingActivePersist) return;
  if (state.activeSessionId !== prev.activeSessionId) {
    saveLastActiveSessionId(state.activeSessionId);
  }
});

export function resetSessionStore(): void {
  if (deltaThrottleTimer !== null) {
    clearTimeout(deltaThrottleTimer);
    deltaThrottleTimer = null;
  }
  if (rafHandle !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(rafHandle);
  }
  rafHandle = null;
  lastDeltaFlushAt = 0;
  pendingDeltas.clear();
  draftMeta.clear();
  streamingMessageIdBySession.clear();
  resetPinOverlay();
  abortedDraftIds.clear();
  sessionMessageLruOrder.clear();
  sessionMessageLruSeq = 0;
  connectInFlight = null;
  pendingArchiveUndo = null;
  client.setFocusedSessions(null);
  useStatusStore.getState().clearSnapshots();
  resetMsgCounter();
  suppressingActivePersist = true;
  try {
    useSessionStore.setState({ ...INITIAL_DATA_STATE });
  } finally {
    suppressingActivePersist = false;
  }
}

