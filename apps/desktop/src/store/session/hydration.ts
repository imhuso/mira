import type {
  RuntimeCapabilities,
  ThinkingLevel,
} from "@mira/runtime-api";
import type { NotificationsConfig } from "@mira/ui-api";
import {
  readReasoningLevelMap,
  syncReasoningLevelsFromCore,
  syncStarsFromCore,
} from "../../components/models/picker/storage.ts";
import { isRemoteShell, type CoreWsClient } from "../../lib/core-client.ts";
import { desktopNotifications } from "../../lib/notifications.ts";
import {
  readLastActiveSessionId,
  saveLastActiveSessionId,
} from "../../lib/session-drafts.ts";
import {
  type ColorThemeId,
  type ThemeMode,
} from "../../lib/themes.ts";
import {
  pathKey,
  useProjectsStore,
  type RemoteWorkspaceEntry,
} from "../projects-store.ts";
import { usePowerStore } from "../power-store.ts";
import { useAutostartStore } from "../autostart-store.ts";
import { useDaemonStore } from "../daemon-store.ts";
import { useUpdateStore } from "../update-store.ts";
import { useSecretaryStore } from "../secretary-store.ts";
import { usePerfStore } from "../perf-store.ts";
import { useDebugLogStore } from "../debug-log-store.ts";
import { useSettingsStore } from "../settings-store.ts";
import { type TopbarLayout, useTopbarStore } from "../topbar-store.ts";
import {
  clearSessionHistoryStale,
  isDraftSessionId,
  markSessionsHistoryStale,
  pendingDeltas,
  reconstructFromHistoryEvents,
  streamingMessageIdBySession,
  type PersistedHistoryEvent,
} from "./stream-reducers.ts";
import type {
  PluginInfoRecord,
  SessionStoreGet,
  SessionStoreSet,
  SessionStoreState,
  SessionSummary,
} from "./types.ts";

const inFlightHistoryFetches = new Map<string, Promise<void>>();
const inFlightReplaceFetches = new Set<string>();
const INITIAL_HISTORY_TAIL_LIMIT = 600;
const OLDER_HISTORY_PAGE_LIMIT = 600;
const HISTORY_MAX_TOOL_OUTPUT_CHARS = 32_768;

export async function fetchSessionHistoryIfMissing(
  client: CoreWsClient,
  sessionId: string,
  set: SessionStoreSet,
  get: SessionStoreGet,
  options?: {
    /** Re-fetch even when messages are loaded and replace them (e.g. after a rollback undo). */
    readonly replace?: boolean;
  },
): Promise<void> {
  const explicitReplace = options?.replace === true;
  if (!sessionId || isDraftSessionId(sessionId)) {
    return;
  }
  const state = get();
  const staleVersionAtStart = state.staleHistoryBySession?.[sessionId];
  const replace = explicitReplace || staleVersionAtStart !== undefined;
  const existing = state.messagesBySession[sessionId];
  // A live event can land before history is fetched (e.g. opening a running lead session),
  // leaving only an assistant fragment without the earlier turns; still fetch in that case.
  const onlyLiveStreamFragment =
    Boolean(existing && existing.length > 0) &&
    !(sessionId in state.historyCursorBySession) &&
    !existing!.some((m) => m.role === "user");
  if (!replace && existing && existing.length > 0 && !onlyLiveStreamFragment) {
    return;
  }
  if (get().connectionState !== "connected") {
    return;
  }
  const inflight = inFlightHistoryFetches.get(sessionId);
  if (inflight) {
    if (!replace || inFlightReplaceFetches.has(sessionId)) {
      return inflight;
    }
    await inflight;
  }
  if (replace) {
    inFlightReplaceFetches.add(sessionId);
  }
  const run = (async () => {
    // A replace keeps the current list on screen until the new one lands (no skeleton flash).
    if (!replace) {
      set((s) => ({
        loadingHistoryBySession: {
          ...s.loadingHistoryBySession,
          [sessionId]: true,
        },
      }));
    }
    try {
      const res = await client.query<
        {
          sessionId: string;
          tailLimit?: number;
          maxToolOutputChars?: number;
        },
        {
          sessionId: string;
          events: PersistedHistoryEvent[];
          hasMore?: boolean;
          earliestSeq?: number | null;
        }
      >({
        name: "session.history",
        params: {
          sessionId,
          tailLimit: INITIAL_HISTORY_TAIL_LIMIT,
          maxToolOutputChars: HISTORY_MAX_TOOL_OUTPUT_CHARS,
        },
      });
      if (!res?.events || res.events.length === 0) {
        if (staleVersionAtStart !== undefined) {
          set((s) => {
            const nextStale = clearSessionHistoryStale(
              s.staleHistoryBySession,
              sessionId,
              explicitReplace ? undefined : staleVersionAtStart,
            );
            return nextStale !== s.staleHistoryBySession
              ? { staleHistoryBySession: nextStale }
              : {};
          });
        }
        return;
      }
      const sessionRunning = get().sessions.some(
        (s) => s.id === sessionId && s.status === "running",
      );
      const { messages, usage, approvals } = reconstructFromHistoryEvents(
        sessionId,
        res.events,
        { sessionRunning },
      );
      if (messages.length === 0) {
        if (staleVersionAtStart !== undefined) {
          set((s) => {
            const nextStale = clearSessionHistoryStale(
              s.staleHistoryBySession,
              sessionId,
              explicitReplace ? undefined : staleVersionAtStart,
            );
            return nextStale !== s.staleHistoryBySession
              ? { staleHistoryBySession: nextStale }
              : {};
          });
        }
        return;
      }
      const cursor = {
        hasMore: Boolean(res.hasMore),
        earliestSeq:
          typeof res.earliestSeq === "number"
            ? res.earliestSeq
            : typeof res.events[0]?.seq === "number"
              ? res.events[0].seq
              : null,
      };
      if (replace) {
        pendingDeltas.delete(sessionId);
        const lastMsg = messages[messages.length - 1];
        if (
          sessionRunning &&
          lastMsg?.role === "assistant" &&
          lastMsg.status === "streaming"
        ) {
          streamingMessageIdBySession.set(sessionId, lastMsg.id);
        } else {
          streamingMessageIdBySession.delete(sessionId);
        }
      }
      set((s) => {
        const currentMsgs = s.messagesBySession[sessionId];
        const onlyLiveStreamFragment =
          Boolean(currentMsgs && currentMsgs.length > 0) &&
          !(sessionId in s.historyCursorBySession) &&
          !currentMsgs!.some((m) => m.role === "user");
        const historyLoaded = sessionId in s.historyCursorBySession;
        if (!replace && historyLoaded && currentMsgs && currentMsgs.length > 0) {
          return {};
        }
        // Live messages (e.g. a user prompt) that arrived while history was in flight are kept
        // after the fetched history instead of discarding the whole batch. Live ids differ from
        // reconstructed ids, so anything not newer than the history tail is already in history.
        const historyTailTs = messages[messages.length - 1]?.timestamp ?? 0;
        const nextMessages =
          !replace && !onlyLiveStreamFragment && currentMsgs && currentMsgs.length > 0
            ? [...messages, ...currentMsgs.filter((m) => m.timestamp > historyTailTs)]
            : messages;
        const existingApprovals = s.approvalsBySession[sessionId] ?? [];
        const mergedApprovals =
          existingApprovals.length > 0
            ? [
                ...approvals.filter(
                  (a) => !existingApprovals.some((e) => e.id === a.id),
                ),
                ...existingApprovals,
              ]
            : approvals;
        const nextStale = clearSessionHistoryStale(
          s.staleHistoryBySession,
          sessionId,
          explicitReplace ? undefined : staleVersionAtStart,
        );
        return {
          messagesBySession: {
            ...s.messagesBySession,
            [sessionId]: nextMessages,
          },
          historyCursorBySession: {
            ...s.historyCursorBySession,
            [sessionId]: cursor,
          },
          ...(nextStale !== s.staleHistoryBySession
            ? { staleHistoryBySession: nextStale }
            : {}),
          ...(mergedApprovals.length > 0
            ? {
                approvalsBySession: {
                  ...s.approvalsBySession,
                  [sessionId]: mergedApprovals,
                },
              }
            : {}),
          usageBySession: {
            ...s.usageBySession,
            [sessionId]: usage,
          },
        };
      });
    } catch {
      // History endpoint is optional in isolated unit tests.
    } finally {
      inFlightHistoryFetches.delete(sessionId);
      inFlightReplaceFetches.delete(sessionId);
      set((s) => {
        if (!s.loadingHistoryBySession[sessionId]) {
          return {};
        }
        const { [sessionId]: _, ...rest } = s.loadingHistoryBySession;
        return { loadingHistoryBySession: rest };
      });
    }
  })();

  inFlightHistoryFetches.set(sessionId, run);
  return run;
}

const inFlightOlderHistoryFetches = new Map<string, Promise<void>>();

export async function loadOlderSessionHistory(
  client: CoreWsClient,
  sessionId: string,
  set: (
    partial:
      | Partial<SessionStoreState>
      | ((s: SessionStoreState) => Partial<SessionStoreState>),
  ) => void,
  get: () => SessionStoreState,
): Promise<void> {
  if (!sessionId || isDraftSessionId(sessionId)) return;
  const cursor = get().historyCursorBySession[sessionId];
  if (!cursor?.hasMore || cursor.earliestSeq === null || cursor.loadingOlder) {
    return;
  }
  const existingTask = inFlightOlderHistoryFetches.get(sessionId);
  if (existingTask) return existingTask;

  const beforeSeq = cursor.earliestSeq;
  const task = (async () => {
    set((s) => {
      const cur = s.historyCursorBySession[sessionId];
      if (!cur) return {};
      return {
        historyCursorBySession: {
          ...s.historyCursorBySession,
          [sessionId]: { ...cur, loadingOlder: true },
        },
      };
    });
    try {
      const res = await client.query<
        {
          sessionId: string;
          beforeSeq: number;
          tailLimit: number;
          maxToolOutputChars: number;
        },
        {
          sessionId: string;
          events: PersistedHistoryEvent[];
          hasMore?: boolean;
          earliestSeq?: number | null;
        }
      >({
        name: "session.history",
        params: {
          sessionId,
          beforeSeq,
          tailLimit: OLDER_HISTORY_PAGE_LIMIT,
          maxToolOutputChars: HISTORY_MAX_TOOL_OUTPUT_CHARS,
        },
      });
      const events = Array.isArray(res?.events) ? res.events : [];
      if (events.length === 0) {
        set((s) => ({
          historyCursorBySession: {
            ...s.historyCursorBySession,
            [sessionId]: { hasMore: false, earliestSeq: null, loadingOlder: false },
          },
        }));
        return;
      }
      const { messages: olderMessages } = reconstructFromHistoryEvents(
        sessionId,
        events,
        { sessionRunning: false },
      );
      const nextEarliest =
        typeof res.earliestSeq === "number"
          ? res.earliestSeq
          : typeof events[0]?.seq === "number"
            ? events[0].seq
            : null;
      set((s) => {
        const current = s.messagesBySession[sessionId] ?? [];
        const existingIds = new Set(current.map((m) => m.id));
        const uniqueOlder = olderMessages.filter((m) => !existingIds.has(m.id));
        return {
          messagesBySession: {
            ...s.messagesBySession,
            [sessionId]:
              uniqueOlder.length > 0 ? [...uniqueOlder, ...current] : current,
          },
          historyCursorBySession: {
            ...s.historyCursorBySession,
            [sessionId]: {
              hasMore: Boolean(res.hasMore),
              earliestSeq: nextEarliest,
              loadingOlder: false,
            },
          },
        };
      });
    } catch {
      set((s) => {
        const cur = s.historyCursorBySession[sessionId];
        if (!cur) return {};
        return {
          historyCursorBySession: {
            ...s.historyCursorBySession,
            [sessionId]: { ...cur, loadingOlder: false },
          },
        };
      });
    } finally {
      inFlightOlderHistoryFetches.delete(sessionId);
    }
  })();

  inFlightOlderHistoryFetches.set(sessionId, task);
  return task;
}

export async function hydrateFromCore(
  client: CoreWsClient,
  set: (
    partial:
      | Partial<SessionStoreState>
      | ((s: SessionStoreState) => Partial<SessionStoreState>),
  ) => void,
  get: () => SessionStoreState,
  connectedInMs?: number,
  options?: {
    /** Reconnect may have dropped WS events while offline; mark cached sessions stale so they resync. */
    readonly isReconnect?: boolean;
  },
): Promise<void> {
  // Collapse initial bootstrap from 2 sequential RTTs + 1.35 MB archived payload
  // into a single parallel RTT loading only active sessions (~1–20 KB), then merge
  // Fetch only active sessions at startup; archived sessions stay out of the live
  // store and are fetched on-demand when the Archived Threads modal opens.
  const [commandList, info, sessions] = await Promise.all([
    client.refreshCommands(),
    client.query<
      undefined,
      {
        apiVersion: string;
        runtimeId: string | null;
        capabilities: RuntimeCapabilities | null;
        plugins?: PluginInfoRecord[];
        archivedSessionCount?: number;
      }
    >({ name: "core.info" }),
    client.query<{ includeArchived?: boolean }, SessionSummary[]>({
      name: "session.list",
      params: { includeArchived: false },
    }),
  ]);
  const deniedCommands: Record<string, true> = {};
  const registeredCommands: Record<string, true> = {};
  for (const cmd of commandList) {
    registeredCommands[cmd.id] = true;
    if (cmd.allowed === false) deniedCommands[cmd.id] = true;
  }
  const initialArchivedCount =
    typeof info?.archivedSessionCount === "number" &&
    Number.isFinite(info.archivedSessionCount) &&
    info.archivedSessionCount >= 0
      ? Math.floor(info.archivedSessionCount)
      : 0;
  set({
    deniedCommands,
    registeredCommands,
    archivedSessionCount: initialArchivedCount,
  });
  const currentActive = get().activeSessionId;
  const activeSessions = sessions.filter((s) => !s.archived);
  const activeStillExists =
    currentActive !== null &&
    (isDraftSessionId(currentActive) ||
      sessions.some((s) => s.id === currentActive));

  let resolvedActive = activeStillExists ? currentActive : null;
  let restoredSession: SessionSummary | undefined;
  if (resolvedActive === null && currentActive === null) {
    const savedId = readLastActiveSessionId();
    if (savedId) {
      const found = activeSessions.find((s) => s.id === savedId);
      if (found) {
        resolvedActive = found.id;
        restoredSession = found;
      } else {
        saveLastActiveSessionId(null);
      }
    }
  }

  const nextTitles = { ...get().sessionTitles };
  for (const s of sessions) {
    if (s.title) {
      nextTitles[s.id] = s.title;
    }
  }

  set((s) => {
    const stalePatch = options?.isReconnect
      ? {
          staleHistoryBySession: markSessionsHistoryStale(
            s.staleHistoryBySession,
            Object.entries(s.messagesBySession)
              .filter(([id, msgs]) => !isDraftSessionId(id) && msgs.length > 0)
              .map(([id]) => id),
          ),
        }
      : {};
    return {
      ...(connectedInMs !== undefined ? { connectedInMs } : {}),
      apiVersion: info.apiVersion,
      runtimeId: info.runtimeId,
      capabilities: info.capabilities,
      plugins: info.plugins ?? [],
      sessions,
      sessionTitles: nextTitles,
      activeSessionId: resolvedActive,
      ...stalePatch,
      ...(restoredSession
        ? {
            cwd: restoredSession.cwd,
            ...(restoredSession.model
              ? { selectedModel: restoredSession.model }
              : {}),
          }
        : {}),
      connectionError: null,
    };
  });

  if (restoredSession) {
    const ps = useProjectsStore.getState();
    const targetCwd = restoredSession.projectCwd ?? restoredSession.cwd;
    const targetKey = pathKey(targetCwd);
    const matchedProj = ps.projects.find((p) => pathKey(p.path) === targetKey);
    if (matchedProj && ps.activeProjectId !== matchedProj.id) {
      ps.setActiveProject(matchedProj.id);
    }
  }

  if (resolvedActive) {
    void fetchSessionHistoryIfMissing(client, resolvedActive, set, get);
  }

  // Fetch registered runtimes and models in background via registered commands.
  void get()
    .refreshRuntimes()
    .catch(() => {});
  void get()
    .refreshModels()
    .catch(() => {
      // Model discovery is optional if no credentials are configured yet.
    });
  void useSecretaryStore
    .getState()
    .fetchStatus()
    .then((enabled) => {
      if (enabled) void useSecretaryStore.getState().fetchBoard();
    });

  // Sync Core-owned settings (theme, fonts, defaultCwd, systemPrompt,
  // defaultModel, stars, thinkingLevel, reasoningLevels…). Only the local Mac
  // may backfill legacy local values; remote shells adopt Core verbatim.
  const syncGen = ++coreSettingsSyncGeneration;
  if (pendingCoreSettingsRetryTimer !== null) {
    clearTimeout(pendingCoreSettingsRetryTimer);
    pendingCoreSettingsRetryTimer = null;
  }
  void syncCoreSettingsWithRetry(client, set, {
    migrateLegacy: !isRemoteShell(),
    isConnected: () => get().connectionState === "connected",
    isStale: () => syncGen !== coreSettingsSyncGeneration,
    onScheduleTimer: (timer) => {
      pendingCoreSettingsRetryTimer = timer;
    },
    onTimerFired: () => {
      pendingCoreSettingsRetryTimer = null;
    },
  });

  // Sync power settings and assertion state from Core on every connect/reconnect.
  void usePowerStore.getState().fetchPower();
  void useAutostartStore.getState().fetchAutostart();
  void useDaemonStore.getState().fetchDaemon();
  void useUpdateStore.getState().fetchUpdate();
  void usePerfStore.getState().fetchConfig();
  void useDebugLogStore.getState().fetch();

  // Sync registered workspaces between Core (SQLite / CLI) and Desktop sidebar.
  void client
    .query<undefined, RemoteWorkspaceEntry[]>({ name: "workspace.list" })
    .then(async (remote) => {
      if (!Array.isArray(remote)) return;
      const missingInCore = useProjectsStore
        .getState()
        .syncFromCoreWorkspaces(remote);
      for (const proj of missingInCore) {
        try {
          await client.dispatch({
            name: "workspace.add",
            payload: { path: proj.path, name: proj.name },
          });
          useProjectsStore.getState().markProjectSynced(proj.path);
        } catch {
          // Ignore transient sync errors; retried on next reconnect.
        }
      }
    })
    .catch(() => {
      // Optional in lightweight isolated mocks.
    });
}

/** Shape of the Core `config.get` snapshot fields owned by the desktop UI. */
export interface CoreSettingsSnapshot {
  theme?: ThemeMode | null;
  colorTheme?: ColorThemeId | null;
  language?: "system" | "zh-CN" | "en" | null;
  languageConfigured?: boolean | null;
  fontSize?: "compact" | "default" | "comfortable" | null;
  autoScroll?: boolean | null;
  projectSortOrder?: "manual" | "name" | "recent" | null;
  fontFamily?: string | null;
  codeFontFamily?: string | null;
  showTurnMetrics?: boolean | null;
  compactStream?: boolean | null;
  secretaryWidth?: number | null;
  topbar?: TopbarLayout | null;
  defaultCwd?: string | null;
  systemPrompt?: string | null;
  defaultModel?: string | null;
  stars?: readonly string[] | null;
  thinkingLevel?: ThinkingLevel;
  reasoningLevels?: Record<string, string>;
  notifications?: NotificationsConfig;
}

type CoreSettingsClient = Pick<CoreWsClient, "query" | "dispatch">;

const DEFAULT_CORE_SETTINGS_RETRY_DELAYS_MS = [500, 1500, 3000, 5000] as const;

let coreSettingsSyncGeneration = 0;
let pendingCoreSettingsRetryTimer: ReturnType<typeof setTimeout> | null = null;

export interface SyncCoreSettingsRetryOptions {
  readonly migrateLegacy: boolean;
  readonly isConnected: () => boolean;
  readonly retryDelaysMs?: readonly number[];
  readonly schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly isStale?: () => boolean;
  readonly onScheduleTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  readonly onTimerFired?: () => void;
}

/**
 * Syncs Core-owned settings with bounded backoff retries on transient failures
 * (e.g. during Core restart/upgrade handoff) while staying connected and current.
 */
export async function syncCoreSettingsWithRetry(
  client: CoreSettingsClient,
  set: (partial: Partial<SessionStoreState>) => void,
  options: SyncCoreSettingsRetryOptions,
): Promise<void> {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_CORE_SETTINGS_RETRY_DELAYS_MS;
  const schedule = options.schedule ?? setTimeout;
  const attemptSync = async (attempt: number): Promise<void> => {
    if (options.isStale?.() || !options.isConnected()) {
      return;
    }
    try {
      await syncCoreSettingsFromCore(client, set, {
        migrateLegacy: options.migrateLegacy,
      });
    } catch {
      if (
        options.isStale?.() ||
        !options.isConnected() ||
        attempt >= retryDelays.length
      ) {
        return;
      }
      const delay = retryDelays[attempt]!;
      const timer = schedule(() => {
        options.onTimerFired?.();
        void attemptSync(attempt + 1);
      }, delay);
      options.onScheduleTimer?.(timer);
    }
  };
  await attemptSync(0);
}

/**
 * Reads Core's preferences and applies them to the local stores. Core always
 * wins. With `migrateLegacy` (local Mac only) legacy local values
 * that Core does not have yet are uploaded once; remote shells
 * (`migrateLegacy: false`) never push local values back to Core.
 */
export async function syncCoreSettingsFromCore(
  client: CoreSettingsClient,
  set: (partial: Partial<SessionStoreState>) => void,
  options: { readonly migrateLegacy: boolean },
): Promise<void> {
  const { migrateLegacy } = options;
  const cfg = await client.query<undefined, CoreSettingsSnapshot>({
    name: "config.get",
  });
  if (!cfg || typeof cfg !== "object") return;
  if (cfg.notifications) {
    desktopNotifications.setConfig(cfg.notifications);
  }
  const backfill = useSettingsStore.getState().syncSettingsFromCore(
    {
      theme: cfg.theme ?? null,
      colorTheme: cfg.colorTheme ?? null,
      language: cfg.language ?? null,
      languageConfigured: cfg.languageConfigured ?? null,
      fontSize: cfg.fontSize ?? null,
      autoScroll: typeof cfg.autoScroll === "boolean" ? cfg.autoScroll : null,
      fontFamily: cfg.fontFamily ?? null,
      codeFontFamily: cfg.codeFontFamily ?? null,
      showTurnMetrics:
        typeof cfg.showTurnMetrics === "boolean" ? cfg.showTurnMetrics : null,
      compactStream:
        typeof cfg.compactStream === "boolean" ? cfg.compactStream : null,
      secretaryWidth:
        typeof cfg.secretaryWidth === "number" ? cfg.secretaryWidth : null,
      defaultCwd: cfg.defaultCwd ?? null,
      systemPrompt: cfg.systemPrompt ?? null,
      defaultModel: cfg.defaultModel ?? null,
    },
    { migrateLegacy },
  );
  if (cfg.topbar !== undefined) {
    useTopbarStore.getState().applyRemote(cfg.topbar);
  }
  if (cfg.projectSortOrder) {
    useProjectsStore.getState().applyRemoteSortOrder(cfg.projectSortOrder);
  }
  if (cfg.thinkingLevel) {
    set({ defaultThinkingLevel: cfg.thinkingLevel });
  }

  const uploads: { key: string; value: unknown }[] = [];
  if (cfg.reasoningLevels && typeof cfg.reasoningLevels === "object") {
    const missingReasoning = syncReasoningLevelsFromCore(cfg.reasoningLevels, {
      migrateLegacy,
    });
    if (Object.keys(missingReasoning).length > 0) {
      uploads.push({ key: "reasoningLevels", value: readReasoningLevelMap() });
    }
  }
  const starsUpload = syncStarsFromCore(
    Array.isArray(cfg.stars) ? cfg.stars : [],
    { migrateLegacy },
  );
  if (starsUpload) {
    uploads.push({ key: "stars", value: starsUpload });
  }

  const ps = useProjectsStore.getState();
  if (!ps.projects.some((p) => p.id === ps.activeProjectId)) {
    set({ cwd: useSettingsStore.getState().defaultCwd });
  }

  if (!migrateLegacy) return;
  if (backfill.backfillTheme) {
    uploads.push({ key: "theme", value: backfill.backfillTheme });
  }
  if (backfill.backfillColorTheme) {
    uploads.push({ key: "colorTheme", value: backfill.backfillColorTheme });
  }
  if (backfill.backfillFontFamily) {
    uploads.push({ key: "fontFamily", value: backfill.backfillFontFamily });
  }
  if (backfill.backfillCodeFontFamily) {
    uploads.push({
      key: "codeFontFamily",
      value: backfill.backfillCodeFontFamily,
    });
  }
  if (backfill.backfillDefaultCwd) {
    uploads.push({ key: "defaultCwd", value: backfill.backfillDefaultCwd });
  }
  if (backfill.backfillSystemPrompt) {
    uploads.push({ key: "systemPrompt", value: backfill.backfillSystemPrompt });
  }
  if (backfill.backfillLanguage) {
    uploads.push({ key: "language", value: backfill.backfillLanguage });
  }
  if (backfill.backfillDefaultModel) {
    uploads.push({ key: "defaultModel", value: backfill.backfillDefaultModel });
  }
  for (const { key, value } of uploads) {
    // One-time legacy migration; a failure is retried on the next connect
    // because the local value stays and Core still lacks it.
    void client
      .dispatch({ name: "config.set", payload: { key, value } })
      .catch(() => {});
  }
}
