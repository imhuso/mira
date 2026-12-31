import { formatUserErrorOptional } from "../../lib/humanize-error.ts";
import { discardSessionDrafts, draftScopeFor, reviveDraft } from "../../lib/composer-drafts.ts";
import type {
  ModelRef,
  RuntimeEvent,
  ThinkingLevel,
  TokenUsage,
  UserAttachment,
} from "@mira/runtime-api";
import {
  DEBUG_LOG_CHANGED_TOPIC,
  type DebugLogState,
} from "@mira/ui-api";
import type {
  AutostartStatus,
  DaemonStatus,
  UpdateStatus,
  DevicePublicView,
  KeybindingsMap,
  PerfHudConfig,
  PowerStatusSnapshot,
  RemoteAccessStatus,
  SessionActivity,
  SessionOutcome,
  SessionPromptSuggestion,
  SessionShellFinishedPayload,
  SessionShellOutputPayload,
  SessionShellStartedPayload,
  SessionShellUpdatedPayload,
  StatusLineConfig,
  StatusSnapshot,
  UiEvent,
  UserPromptDisplay,
} from "@mira/ui-api";
import {
  applyCoreStars,
  writeReasoningLevelMap,
} from "../../components/models/picker/storage.ts";
import { DEFAULT_LANGUAGE_PREF, i18n } from "../../i18n/index.ts";
import { localizeNotice } from "../../lib/localized-notice.ts";
import {
  formatSystemNotification,
  type NotificationStatusKind,
} from "../../lib/notification-format.ts";
import { desktopNotifications } from "../../lib/notifications.ts";
import { stripSubagentPromptBoilerplate } from "../../lib/prompt-display.ts";
import { isColorThemeId, isThemeMode } from "../../lib/themes.ts";
import { useSkinStore } from "../skin-store.ts";
import { parseModelRefString } from "../../lib/turn-metrics.ts";
import { useKeybindingsStore } from "../keybindings-store.ts";
import { usePluginAppsStore } from "../plugin-apps-store.ts";
import { useContentRenderStore } from "../content-render-store.ts";
import { useToolMetadataStore } from "../tool-metadata-store.ts";
import { usePowerStore } from "../power-store.ts";
import { useAutostartStore } from "../autostart-store.ts";
import { useDaemonStore } from "../daemon-store.ts";
import { useUpdateStore } from "../update-store.ts";
import { useRemoteStore } from "../remote-store.ts";
import { useSecretaryStore } from "../secretary-store.ts";
import { usePerfStore } from "../perf-store.ts";
import { useDebugLogStore } from "../debug-log-store.ts";
import {
  useProjectsStore,
  type RemoteWorkspaceEntry,
} from "../projects-store.ts";
import {
  INSPECTOR_DEFAULT,
  coreStringToModelRef,
  useSettingsStore,
} from "../settings-store.ts";
import { useStatusStore } from "../status-store.ts";
import { useTopbarStore } from "../topbar-store.ts";
import {
  appendToolSegment,
  applyTurnUsage,
  closeOpenThinking,
  createInitialTurnMetrics,
  expireSessionApprovals,
  mergeRepeatedModelFallback,
  mergePromptDisplayIntoMessages,
  applyResolvedModel,
  finalizeTurnMetrics,
  findTargetAssistantIndex,
  isSameModelRef,
  isSessionOrDescendant,
  markSessionHistoryStale,
  MAX_LIVE_TOOL_STREAM_CHARS,
  mergeSessionSummaryWithArchiveCascade,
  nextMessageId,
  pendingDeltas,
  pickPromptDisplayFields,
  pickFallbackActiveSession,
  resolveApprovalAcrossSessions,
  retryingSessions,
  streamingMessageIdBySession,
  truncateLiveToolOutput,
  updateAssistantMessage,
} from "./stream-reducers.ts";
import { reportPinFields } from "./pin-overlay.ts";
import type {
  ChatMessage,
  SessionStoreGet,
  SessionStoreSet,
  SessionStoreState,
  SessionSummary,
  SystemNoticeKind,
} from "./types.ts";

export function createUiEventHandler(
  set: SessionStoreSet,
  get: SessionStoreGet,
  applyPendingDeltas: () => void,
  scheduleDeltaFlush: () => void,
  flushSessionDeltas: (sessionId: string) => void = () => applyPendingDeltas(),
): SessionStoreState["handleUiEvent"] {
  return ({
    handleUiEvent(uiEvent: UiEvent) {
      if (uiEvent.topic === "kernel:plugin.state") {
        const ev = uiEvent.payload as { id?: string; to?: string };
        if (typeof ev.id === "string" && typeof ev.to === "string") {
          set((s) => {
            const exists = s.plugins.some((p) => p.id === ev.id);
            return {
              plugins: exists
                ? s.plugins.map((p) =>
                    p.id === ev.id ? { id: p.id, state: ev.to! } : p,
                  )
                : [...s.plugins, { id: ev.id!, state: ev.to! }],
            };
          });
        }
        usePluginAppsStore.getState().handleViewUpdated();
        void useContentRenderStore.getState().fetchDescriptors();
        void useToolMetadataStore.getState().fetchTools();
        return;
      }

      if (uiEvent.topic === "theme.updated") {
        void useSkinStore.getState().fetchSkins();
        return;
      }

      if (uiEvent.topic === "ui.content.updated") {
        void useContentRenderStore.getState().fetchDescriptors();
        return;
      }

      if (uiEvent.topic === "plugin.view.updated") {
        const payload = uiEvent.payload as { pageId?: string } | undefined;
        usePluginAppsStore.getState().handleViewUpdated(payload?.pageId);
        return;
      }

      if (uiEvent.topic === "plugin.notification") {
        const notice = uiEvent.payload as
          | import("@mira/ui-api").PluginNotificationPayload
          | undefined;
        if (notice && typeof notice.message === "string") {
          // R13: render coded notices through i18n (no language sniffing); the
          // producer (Core `NotificationService`) decides whether an OS
          // notification is due, so non-team warnings are never promoted here.
          const localized = localizeNotice(notice);
          usePluginAppsStore.getState().pushNotification(localized);
          if (localized.systemEvent) {
            const navSessionId =
              localized.navigate && "sessionId" in localized.navigate
                ? localized.navigate.sessionId
                : undefined;
            const navCwd =
              localized.navigate && "cwd" in localized.navigate
                ? localized.navigate.cwd
                : undefined;
            const targetSession = navSessionId
              ? get().sessions.find((x) => x.id === navSessionId)
              : undefined;
            const statusKind: NotificationStatusKind =
              localized.systemEvent === "needsInput"
                ? "needs_user"
                : localized.systemEvent === "done"
                  ? "done"
                  : localized.systemEvent === "error"
                    ? "error"
                    : localized.systemEvent === "stalled"
                      ? "stalled"
                      : "teamAlert";
            const formatted = formatSystemNotification({
              statusKind,
              session: targetSession,
              rawTitle: localized.title,
              rawBody: localized.message,
              projectCwd: navCwd,
            });
            void desktopNotifications.notify({
              sessionId: navSessionId ?? get().activeSessionId ?? localized.pluginId,
              eventType: localized.systemEvent,
              ...formatted,
            });
          }
        }
        return;
      }

      if (uiEvent.topic === "status.changed") {
        const snap = uiEvent.payload as StatusSnapshot | undefined;
        if (snap && typeof snap.sessionId === "string") {
          useStatusStore.getState().applySnapshot(snap);
        }
        return;
      }

      if (uiEvent.topic === "power.changed") {
        const snap = uiEvent.payload as PowerStatusSnapshot | undefined;
        if (snap?.config && typeof snap.state === "string") {
          usePowerStore.getState().applySnapshot(snap);
        }
        return;
      }

      if (uiEvent.topic === "autostart.changed") {
        const status = uiEvent.payload as AutostartStatus | undefined;
        if (status) {
          useAutostartStore.getState().applyStatus(status);
        }
        return;
      }

      if (uiEvent.topic === "daemon.changed") {
        const status = uiEvent.payload as DaemonStatus | undefined;
        if (status) {
          useDaemonStore.getState().applyStatus(status);
        }
        return;
      }

      if (uiEvent.topic === "update.changed") {
        useUpdateStore.getState().applyStatus(uiEvent.payload as UpdateStatus);
        return;
      }

      if (uiEvent.topic === "remote.changed") {
        const status = uiEvent.payload as RemoteAccessStatus | undefined;
        if (status && typeof status.enabled === "boolean") {
          useRemoteStore.getState().applyRemoteStatus(status);
        }
        return;
      }

      if (uiEvent.topic === "device.changed") {
        const payload = uiEvent.payload as
          | { readonly devices?: readonly DevicePublicView[] }
          | undefined;
        if (Array.isArray(payload?.devices)) {
          useRemoteStore.getState().applyDevices(payload.devices);
        }
        return;
      }

      if (uiEvent.topic === "secretary.changed") {
        useSecretaryStore.getState().handleSecretaryChanged();
        return;
      }

      if (uiEvent.topic === "remoteControl.changed") {
        void useRemoteStore.getState().fetchRemoteControl();
        return;
      }

      if (uiEvent.topic === DEBUG_LOG_CHANGED_TOPIC) {
        useDebugLogStore.getState().apply(uiEvent.payload as DebugLogState);
        return;
      }

      if (uiEvent.topic === "perf.config.changed") {
        const payload = uiEvent.payload as
          | { readonly config?: PerfHudConfig }
          | undefined;
        if (payload?.config && typeof payload.config.enabled === "boolean") {
          usePerfStore.getState().applyRemoteConfig(payload.config);
        }
        return;
      }

      if (uiEvent.topic === "memory.updated") {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("mira:memory-changed"));
        }
        return;
      }

      if (uiEvent.topic === "runtime.install.progress") {
        const progress = uiEvent.payload as
          | import("@mira/runtime-api").RuntimeInstallProgress
          | undefined;
        if (progress && typeof progress.runtimeId === "string") {
          set((s) => {
            const nextProgress = { ...s.runtimeInstallProgressById };
            if (progress.phase === "done" || progress.phase === "error") {
              delete nextProgress[progress.runtimeId];
            } else {
              nextProgress[progress.runtimeId] = progress;
            }
            const nextRuntimes =
              progress.phase === "done" || progress.phase === "error"
                ? s.runtimes
                : s.runtimes.map((rt) =>
                    rt.id === progress.runtimeId
                      ? { ...rt, state: "installing" as const, installProgress: progress }
                      : rt,
                  );
            return {
              runtimeInstallProgressById: nextProgress,
              runtimes: nextRuntimes,
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "runtime.updated") {
        void get()
          .refreshRuntimes()
          .catch(() => {});
        return;
      }
      if (uiEvent.topic === "model.provider.loginUrl") {
        const payload = uiEvent.payload as {
          providerId?: string;
          url?: string;
        };
        const providerId = payload?.providerId?.trim();
        const url = payload?.url?.trim();
        if (providerId && url) {
          set((s) => ({
            providerLoginById: {
              ...s.providerLoginById,
              [providerId]: {
                ...s.providerLoginById[providerId],
                busy: true,
                url,
                error: undefined,
                rawError: undefined,
              },
            },
          }));
        }
        return;
      }

      if (uiEvent.topic === "model.provider.loginProgress") {
        const payload = uiEvent.payload as {
          providerId?: string;
          message?: string;
        };
        const providerId = payload?.providerId?.trim();
        const message = payload?.message?.trim();
        if (providerId && message) {
          const codeMatch =
            /\bcode[:\s]+([A-Z0-9]{4,}(?:-[A-Z0-9]{3,})+|[A-Z0-9]{6,10})\b/i.exec(
              message,
            ) ?? /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(message);
          const deviceCode = codeMatch?.[1]?.toUpperCase();
          set((s) => ({
            providerLoginById: {
              ...s.providerLoginById,
              [providerId]: {
                ...s.providerLoginById[providerId],
                busy: true,
                progress: message,
                ...(deviceCode ? { deviceCode } : {}),
                error: undefined,
                rawError: undefined,
              },
            },
          }));
        }
        return;
      }


      if (uiEvent.topic === "model.health.updated") {
        const payload = uiEvent.payload as {
          entries?: readonly import("./types.ts").DesktopModelHealthEntry[];
        };
        if (Array.isArray(payload?.entries)) {
          set({ modelHealthEntries: payload.entries });
        }
        return;
      }

      if (uiEvent.topic === "model.updated") {
        void get()
          .refreshModels()
          .catch(() => {});
        return;
      }

      if (uiEvent.topic === "config.updated") {
        const payload = uiEvent.payload as {
          key?: string;
          value?: unknown;
          unset?: boolean;
        };
        if (payload?.key === "theme" && isThemeMode(payload.value)) {
          useSettingsStore
            .getState()
            .applyRemoteSetting({ theme: payload.value });
        } else if (
          payload?.key === "colorTheme" &&
          isColorThemeId(payload.value)
        ) {
          useSettingsStore
            .getState()
            .applyRemoteSetting({ colorTheme: payload.value });
        } else if (
          payload?.key === "language" &&
          (payload.value === "system" ||
            payload.value === "zh-CN" ||
            payload.value === "en" ||
            payload.unset === true)
        ) {
          useSettingsStore.getState().applyRemoteSetting({
            language:
              payload.unset === true
                ? DEFAULT_LANGUAGE_PREF
                : (payload.value as "system" | "zh-CN" | "en"),
          });
        } else if (
          payload?.key === "fontSize" &&
          (payload.value === "compact" ||
            payload.value === "default" ||
            payload.value === "comfortable" ||
            payload.unset === true)
        ) {
          useSettingsStore.getState().applyRemoteSetting({
            fontSize:
              payload.unset === true
                ? "default"
                : (payload.value as "compact" | "default" | "comfortable"),
          });
        } else if (
          payload?.key === "autoScroll" &&
          (typeof payload.value === "boolean" || payload.unset === true)
        ) {
          useSettingsStore.getState().applyRemoteSetting({
            autoScroll: payload.unset === true ? true : Boolean(payload.value),
          });
        } else if (
          payload?.key === "projectSortOrder" &&
          (payload.value === "manual" ||
            payload.value === "name" ||
            payload.value === "recent" ||
            payload.unset === true)
        ) {
          useProjectsStore.getState().applyRemoteSortOrder(
            payload.unset === true
              ? "manual"
              : (payload.value as "manual" | "name" | "recent"),
          );
        } else if (
          payload?.key === "fontFamily" &&
          typeof payload.value === "string"
        ) {
          useSettingsStore
            .getState()
            .applyRemoteSetting({ fontFamily: payload.value });
        } else if (
          payload?.key === "codeFontFamily" &&
          typeof payload.value === "string"
        ) {
          useSettingsStore
            .getState()
            .applyRemoteSetting({ codeFontFamily: payload.value });
        } else if (
          payload?.key === "showTurnMetrics" &&
          typeof payload.value === "boolean"
        ) {
          useSettingsStore
            .getState()
            .applyRemoteSetting({ showTurnMetrics: payload.value });
        } else if (
          payload?.key === "compactStream" &&
          (typeof payload.value === "boolean" || payload.unset === true)
        ) {
          useSettingsStore.getState().applyRemoteSetting({
            compactStream: payload.unset === true ? true : Boolean(payload.value),
          });
        } else if (
          payload?.key === "secretaryWidth" &&
          (typeof payload.value === "number" || payload.unset === true)
        ) {
          useSettingsStore.getState().applyRemoteSetting({
            secretaryWidth:
              payload.unset === true
                ? INSPECTOR_DEFAULT
                : Number(payload.value),
          });
        } else if (payload?.key === "topbar") {
          useTopbarStore.getState().applyRemote(payload.value);
        } else if (
          payload?.key === "keybindings" &&
          payload.value &&
          typeof payload.value === "object"
        ) {
          useKeybindingsStore
            .getState()
            .applyRemoteKeybindings(payload.value as KeybindingsMap);
        } else if (
          typeof payload?.key === "string" &&
          payload.key.startsWith("keybindings.")
        ) {
          void useKeybindingsStore.getState().fetchShortcuts();
        } else if (payload?.key === "runtime") {
          void get()
            .refreshRuntimes()
            .catch(() => {});
        } else if (payload?.key === "defaultCwd") {
          const nextCwd =
            typeof payload.value === "string" && payload.value.trim().length > 0
              ? payload.value.trim()
              : ".";
          useSettingsStore.getState().applyRemoteSetting({ defaultCwd: nextCwd });
          const ps = useProjectsStore.getState();
          if (!ps.projects.some((p) => p.id === ps.activeProjectId)) {
            set({ cwd: nextCwd });
          }
        } else if (payload?.key === "systemPrompt") {
          const nextPrompt =
            typeof payload.value === "string" ? payload.value : "";
          useSettingsStore
            .getState()
            .applyRemoteSetting({ systemPrompt: nextPrompt });
        } else if (
          payload?.key === "statusLine" &&
          payload.value &&
          typeof payload.value === "object"
        ) {
          useStatusStore
            .getState()
            .applyConfig(payload.value as StatusLineConfig);
        } else if (
          payload?.key === "permissionMode" &&
          (payload.value === "review" ||
            payload.value === "default" ||
            payload.value === "auto" ||
            payload.value === "turbo") &&
          typeof window !== "undefined"
        ) {
          window.dispatchEvent(
            new CustomEvent("mira:permission-mode-changed", {
              detail: payload.value,
            }),
          );
        } else if (
          payload?.key === "thinkingLevel" &&
          typeof payload.value === "string"
        ) {
          set({ defaultThinkingLevel: payload.value as ThinkingLevel });
        } else if (
          payload?.key === "reasoningLevels" &&
          payload.value &&
          typeof payload.value === "object" &&
          !Array.isArray(payload.value)
        ) {
          writeReasoningLevelMap(payload.value as Record<string, string>);
        } else if (payload?.key === "defaultModel") {
          useSettingsStore.getState().applyRemoteSetting({
            defaultModel:
              payload.unset === true
                ? null
                : coreStringToModelRef(payload.value),
          });
        } else if (payload?.key === "stars") {
          applyCoreStars(
            payload.unset !== true && Array.isArray(payload.value)
              ? payload.value
              : [],
          );
        } else if (
          typeof payload?.key === "string" &&
          payload.key.startsWith("notifications.")
        ) {
          desktopNotifications.patchKey(payload.key, payload.value);
        }
        return;
      }

      if (uiEvent.topic === "workspace.updated") {
        const payload = uiEvent.payload as {
          workspaces?: RemoteWorkspaceEntry[];
        };
        if (Array.isArray(payload?.workspaces)) {
          useProjectsStore
            .getState()
            .syncFromCoreWorkspaces(payload.workspaces);
        }
        return;
      }

      if (uiEvent.topic === "session.approval.resolved") {
        const payload = uiEvent.payload as
          | {
              requestId?: string;
              status?: "allowed" | "denied" | "expired";
              decision?: {
                kind?: "allow" | "deny";
                scope?: "once" | "session" | "always";
                reason?: string;
              };
            }
          | undefined;
        if (payload?.requestId) {
          const status =
            payload.status ??
            (payload.decision?.kind === "allow"
              ? "allowed"
              : payload.decision?.kind === "deny"
                ? "denied"
                : "expired");
          set((s) => {
            const next = resolveApprovalAcrossSessions(
              s.approvalsBySession,
              { requestId: payload.requestId },
              {
                status,
                ...(payload.decision?.scope
                  ? { scope: payload.decision.scope }
                  : {}),
                ...(payload.decision?.reason
                  ? { reason: payload.decision.reason }
                  : {}),
              },
            );
            return next === s.approvalsBySession
              ? {}
              : { approvalsBySession: next };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.delivery.changed") {
        const p = uiEvent.payload as
          | { sessionId?: string; delivery?: SessionSummary["delivery"] }
          | undefined;
        if (p?.sessionId && p.delivery) {
          const { sessionId, delivery } = p;
          set((s) =>
            s.sessions.some((x) => x.id === sessionId)
              ? {
                  sessions: s.sessions.map((x) =>
                    x.id === sessionId ? { ...x, delivery } : x,
                  ),
                }
              : {},
          );
        }
        return;
      }

      if (uiEvent.topic === "session.note.updated") {
        const p = uiEvent.payload as
          | { sessionId?: string; note?: SessionSummary["note"] | null }
          | undefined;
        if (p?.sessionId) {
          const { sessionId, note } = p;
          set((s) =>
            s.sessions.some((x) => x.id === sessionId)
              ? {
                  sessions: s.sessions.map((x) => {
                    if (x.id !== sessionId) return x;
                    if (note) {
                      return { ...x, note };
                    }
                    const { note: _removed, ...rest } = x;
                    return rest;
                  }),
                }
              : {},
          );
        }
        return;
      }

      if (uiEvent.topic === "session.updated") {
        const summary = uiEvent.payload as SessionSummary;
        let nextActiveToPrefetch: string | null = null;
        const disposedIdsToPurge: string[] = [];
        set((s) => {
          if (summary.status === "disposed") {
            const removedIds = new Set<string>([summary.id]);
            for (const x of s.sessions) {
              if (
                isSessionOrDescendant(
                  s.sessions,
                  x.id,
                  summary.id,
                  s.sessionsById,
                )
              ) {
                removedIds.add(x.id);
              }
            }
            disposedIdsToPurge.push(...removedIds);
            for (const id of removedIds) {
              pendingDeltas.delete(id);
              streamingMessageIdBySession.delete(id);
            }
            const removedSession = s.sessionsById[summary.id] ?? summary;
            const affectsActive = isSessionOrDescendant(
              s.sessions,
              s.activeSessionId,
              summary.id,
              s.sessionsById,
            );
            const remaining = s.sessions.filter((x) => !removedIds.has(x.id));
            const nextSession = affectsActive
              ? pickFallbackActiveSession(
                  remaining,
                  summary.id,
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
            const omitRemoved = <T>(
              rec: Readonly<Record<string, T>>,
            ): Readonly<Record<string, T>> => {
              let changed = false;
              for (const id of removedIds) {
                if (id in rec) {
                  changed = true;
                  break;
                }
              }
              if (!changed) return rec;
              const copy: Record<string, T> = {};
              for (const [k, v] of Object.entries(rec)) {
                if (!removedIds.has(k)) {
                  copy[k] = v;
                }
              }
              return copy;
            };
            return {
              sessions: remaining,
              activeSessionId: affectsActive
                ? (nextSession?.id ?? null)
                : s.activeSessionId,
              ...(affectsActive && nextSession
                ? {
                    cwd: nextSession.cwd,
                    selectedModel:
                      nextSession.modelSource === "auto"
                        ? null
                        : (nextSession.model ?? s.selectedModel),
                  }
                : {}),
              messagesBySession: omitRemoved(s.messagesBySession),
              hasMessagesBySession: omitRemoved(s.hasMessagesBySession),
              sessionTitles: omitRemoved(s.sessionTitles),
              approvalsBySession: omitRemoved(s.approvalsBySession),
              usageBySession: omitRemoved(s.usageBySession),
              retryBySession: omitRemoved(s.retryBySession),
              historyCursorBySession: omitRemoved(s.historyCursorBySession),
              staleHistoryBySession: omitRemoved(s.staleHistoryBySession ?? {}),
              queuedPromptsBySession: omitRemoved(s.queuedPromptsBySession),
              loadingHistoryBySession: omitRemoved(s.loadingHistoryBySession),
            };
          }
          reportPinFields(summary);
          const prevSummary = s.sessionsById[summary.id];
          const isUnfocused =
            summary.id !== s.activeSessionId &&
            (s.activeSessionId !== null || s.connectionState === "connected");
          const hasCachedMessages =
            (s.messagesBySession[summary.id]?.length ?? 0) > 0;
          const unfocusedActivityChanged =
            isUnfocused &&
            hasCachedMessages &&
            (summary.status === "running" ||
              prevSummary?.status === "running" ||
              (summary.lastActiveAt !== undefined &&
                summary.lastActiveAt !== prevSummary?.lastActiveAt) ||
              (summary.activity?.lastEventAt !== undefined &&
                summary.activity?.lastEventAt !==
                  prevSummary?.activity?.lastEventAt) ||
              (summary.outcome?.updatedAt !== undefined &&
                summary.outcome?.updatedAt !== prevSummary?.outcome?.updatedAt));
          if (unfocusedActivityChanged && summary.status !== "running") {
            streamingMessageIdBySession.delete(summary.id);
          }
          const nextApprovals =
            summary.status !== "running"
              ? expireSessionApprovals(s.approvalsBySession, summary.id)
              : s.approvalsBySession;
          // Archiving from outside this window (auto-archive on delivery, CLI) never moves the
          // user off the session they are viewing; the local archive action picks a fallback itself.
          const nextSessions = mergeSessionSummaryWithArchiveCascade(
            s.sessions,
            summary,
          );
          const shouldSyncModel =
            summary.id === s.activeSessionId &&
            summary.model !== undefined &&
            !isSameModelRef(s.selectedModel, summary.model);
          const shouldUpdateTitle =
            summary.title !== undefined &&
            s.sessionTitles[summary.id] !== summary.title;
          return {
            sessions: nextSessions,
            approvalsBySession: nextApprovals,
            ...(unfocusedActivityChanged
              ? {
                  staleHistoryBySession: markSessionHistoryStale(
                    s.staleHistoryBySession,
                    summary.id,
                  ),
                }
              : {}),
            ...(shouldUpdateTitle
              ? {
                  sessionTitles: {
                    ...s.sessionTitles,
                    [summary.id]: summary.title!,
                  },
                }
              : {}),
            ...(shouldSyncModel ? { selectedModel: summary.model } : {}),
          };
        });
        if (summary.status === "disposed") {
          discardSessionDrafts(disposedIdsToPurge);
        } else if (summary.archived) {
          discardSessionDrafts([summary.id]);
        } else {
          reviveDraft(draftScopeFor(summary.id, ""));
        }
        if (disposedIdsToPurge.length > 0) {
          useStatusStore.getState().removeSessions(disposedIdsToPurge);
        }
        if (nextActiveToPrefetch) {
          get().prefetchSessionHistory(nextActiveToPrefetch);
        }
        return;
      }

      if (uiEvent.topic === "session.queue_updated") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          queue?: readonly import("./types.ts").QueuedPromptItem[];
        };
        if (typeof payload?.sessionId === "string" && Array.isArray(payload.queue)) {
          const sid = payload.sessionId;
          const nextQueue = payload.queue;
          set((s) => ({
            queuedPromptsBySession: {
              ...s.queuedPromptsBySession,
              [sid]: nextQueue,
            },
          }));
        }
        return;
      }

      if (uiEvent.topic === "session.user_prompt") {
        const payload = uiEvent.payload as {
          sessionId?: string;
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
        if (typeof payload?.sessionId === "string") {
          const sid = payload.sessionId;
          if (payload.addedToTurn === true) {
            const evTs = uiEvent.timestamp || Date.now();
            set((s) => {
              const prevList = s.messagesBySession[sid] ?? [];
              if (
                payload.messageId &&
                prevList.some((m) => m.messageId === payload.messageId)
              ) {
                return {};
              }
              const list = [...prevList];
              const activeStreamingId = streamingMessageIdBySession.get(sid);
              if (activeStreamingId) {
                const idx = list.findIndex(
                  (m) => m.id === activeStreamingId && m.role === "assistant",
                );
                if (idx !== -1 && list[idx]?.status === "streaming") {
                  const activeMsg = list[idx]!;
                  list[idx] = {
                    ...activeMsg,
                    ...(activeMsg.segments
                      ? { segments: closeOpenThinking(activeMsg.segments, evTs) }
                      : {}),
                    status: "done",
                  };
                }
                streamingMessageIdBySession.delete(sid);
              }
              const addedMsg: ChatMessage = {
                id: nextMessageId(),
                role: "user",
                addedToTurn: true,
                ...(payload.messageId ? { messageId: payload.messageId } : {}),
                ...(payload.source ? { source: payload.source } : {}),
                ...(payload.noticeKind ? { noticeKind: payload.noticeKind } : {}),
                ...(payload.inboxMeta ? { inboxMeta: payload.inboxMeta } : {}),
                ...pickPromptDisplayFields(payload),
                text:
                  typeof payload.text === "string"
                    ? stripSubagentPromptBoilerplate(payload.text)
                    : "",
                ...(Array.isArray(payload.attachments) &&
                payload.attachments.length > 0
                  ? { attachments: payload.attachments }
                  : {}),
                thinking: "",
                toolCalls: [],
                changedFiles: [],
                status: "done",
                timestamp: evTs,
              };
              return {
                messagesBySession: {
                  ...s.messagesBySession,
                  [sid]: [...list, addedMsg],
                },
              };
            });
            return;
          }
          const streamingId = streamingMessageIdBySession.get(sid);
          if (payload.model && streamingId) {
            // The turn was already added optimistically (or is being retried); attach the model Core recorded for it.
            const model = payload.model;
            set((s) => ({
              messagesBySession: updateAssistantMessage(
                s.messagesBySession,
                sid,
                streamingId,
                { model },
              ),
            }));
          }
          const turnIdx =
            typeof payload.checkpoint?.turnIndex === "number"
              ? payload.checkpoint.turnIndex
              : undefined;
          set((s) => {
            const list = s.messagesBySession[sid] ?? [];
            const userCount = list.filter(
              (m) => m.role === "user" && !m.addedToTurn,
            ).length;
            // The local copy only has the typed text; upgrade it with Core's display data.
            const keepLocalTurn = () => {
              const merged = mergePromptDisplayIntoMessages(list, payload, turnIdx);
              return merged === list
                ? {}
                : { messagesBySession: { ...s.messagesBySession, [sid]: merged } };
            };
            // Skip inserting when the turn is already present locally (optimistic send or retry).
            const isUserSource = (payload.source ?? "user") === "user";
            if (turnIdx !== undefined && userCount > turnIdx) {
              return keepLocalTurn();
            }
            if (isUserSource && turnIdx === undefined && s.submitting && s.activeSessionId === sid) {
              return keepLocalTurn();
            }
            // Also skip when this UI client is already retrying/streaming into an existing assistant message.
            const activeStreamingId = streamingMessageIdBySession.get(sid);
            if (
              activeStreamingId &&
              list.some(
                (m) =>
                  m.id === activeStreamingId &&
                  m.role === "assistant" &&
                  m.status === "streaming",
              )
            ) {
              return keepLocalTurn();
            }
            const evTs = uiEvent.timestamp || Date.now();
            const userMsg: ChatMessage = {
              id: nextMessageId(),
              role: "user",
              ...(payload.source ? { source: payload.source } : {}),
              ...(payload.noticeKind ? { noticeKind: payload.noticeKind } : {}),
              ...(payload.inboxMeta ? { inboxMeta: payload.inboxMeta } : {}),
              ...pickPromptDisplayFields(payload),
              text:
                typeof payload.text === "string"
                  ? stripSubagentPromptBoilerplate(payload.text)
                  : "",
              ...(Array.isArray(payload.attachments) &&
              payload.attachments.length > 0
                ? { attachments: payload.attachments }
                : {}),
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              checkpoint: {
                turnIndex: turnIdx ?? userCount,
                canRestoreFiles: Boolean(payload.checkpoint?.canRestoreFiles),
              },
              status: "done",
              timestamp: evTs,
            };
            const assistantMsg: ChatMessage = {
              id: nextMessageId(),
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              turnMetrics: createInitialTurnMetrics(evTs),
              ...(payload.model ? { model: payload.model } : {}),
              status: "streaming",
              hasEvent: false,
              timestamp: evTs,
            };
            streamingMessageIdBySession.set(sid, assistantMsg.id);
            return {
              messagesBySession: {
                ...s.messagesBySession,
                [sid]: [...list, userMsg, assistantMsg],
              },
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.activity.changed") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          parentSessionId?: string;
          activity?: SessionActivity;
        };
        if (typeof payload?.sessionId === "string" && payload.activity) {
          const sid = payload.sessionId;
          const nextActivity = payload.activity;
          const prevSession = get().sessions.find((x) => x.id === sid);
          const prevActivity = prevSession?.activity;
          const prevActivityState = prevActivity?.state;
          if (
            prevSession &&
            (prevActivity?.state !== nextActivity.state ||
              prevActivity?.detail !== nextActivity.detail)
          ) {
            set((s) => ({
              sessions: s.sessions.map((item) =>
                item.id === sid ? { ...item, activity: nextActivity } : item,
              ),
            }));
          }
          if (
            nextActivity.state === "stalled" &&
            prevActivityState !== "stalled" &&
            !payload.parentSessionId &&
            !prevSession?.parentSessionId
          ) {
            const formatted = formatSystemNotification({
              statusKind: "stalled",
              session: prevSession,
              rawBody: nextActivity.detail,
            });
            void desktopNotifications.notify({
              sessionId: sid,
              eventType: "stalled",
              ...formatted,
            });
          } else if (
            (nextActivity.state === "waiting_approval" ||
              nextActivity.state === "waiting_input") &&
            prevActivityState !== nextActivity.state &&
            // A teammate's approval already notified under the teammate's own session.
            !get().sessions.some(
              (x) =>
                x.parentSessionId === sid &&
                nextActivity.state === "waiting_approval" &&
                x.activity?.state === "waiting_approval",
            )
          ) {
            const formatted = formatSystemNotification({
              statusKind: nextActivity.state,
              session: prevSession,
              rawBody: nextActivity.detail,
            });
            void desktopNotifications.notify({
              sessionId: sid,
              eventType: "needsInput",
              ...formatted,
            });
          }
        }
        return;
      }

      if (uiEvent.topic === "session.promptSuggestion.updated") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          suggestion?: SessionPromptSuggestion | null;
        };
        if (typeof payload?.sessionId === "string") {
          const sid = payload.sessionId;
          const nextSuggestion = payload.suggestion ?? undefined;
          set((s) => {
            const target = s.sessions.find((item) => item.id === sid);
            if (!target) return {};
            if (target.promptSuggestion?.text === nextSuggestion?.text) {
              return {};
            }
            return {
              sessions: s.sessions.map((item) =>
                item.id === sid
                  ? { ...item, promptSuggestion: nextSuggestion }
                  : item,
              ),
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.outcome.changed") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          outcome?: SessionOutcome | null;
          restored?: boolean;
        };
        if (typeof payload?.sessionId === "string") {
          const sid = payload.sessionId;
          const nextOutcome = payload.outcome ?? undefined;
          const prevSession = get().sessions.find((x) => x.id === sid);
          if (
            prevSession &&
            (prevSession.outcome?.state !== nextOutcome?.state ||
              prevSession.outcome?.summary !== nextOutcome?.summary ||
              (prevSession.outcome?.userTodo?.length ?? 0) !==
                (nextOutcome?.userTodo?.length ?? 0))
          ) {
            set((s) => ({
              sessions: s.sessions.map((item) =>
                item.id === sid ? { ...item, outcome: nextOutcome } : item,
              ),
            }));
          }
          if (nextOutcome && !payload.restored) {
            if (nextOutcome.state === "needs_user" || nextOutcome.state === "blocked") {
              const formatted = formatSystemNotification({
                statusKind: nextOutcome.state,
                session: prevSession,
                rawBody: nextOutcome.summary,
              });
              void desktopNotifications.notify({
                sessionId: sid,
                eventType: "needsInput",
                ...formatted,
              });
            } else if (nextOutcome.state === "done") {
              const formatted = formatSystemNotification({
                statusKind: "done",
                session: prevSession,
                rawBody: nextOutcome.summary,
              });
              void desktopNotifications.notify({
                sessionId: sid,
                eventType: "done",
                ...formatted,
              });
            }
          }
        }
        return;
      }

      if (uiEvent.topic === "team.alert") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          parentSessionId?: string;
          agentName?: string;
          rule?: string;
          title?: string;
          message?: string;
        };
        const targetSessionId =
          typeof payload?.sessionId === "string"
            ? payload.sessionId
            : typeof payload?.parentSessionId === "string"
              ? payload.parentSessionId
              : undefined;
        // R13: stall / external-wait alerts already raise exactly one system
        // notification via Core `NotificationService`; only other watch rules
        // keep the pre-existing `teamAlert` notification here.
        const isStall = payload?.rule === "stall" || payload?.rule === "externalWait";
        if (targetSessionId && !isStall) {
          const targetSession = get().sessions.find((x) => x.id === targetSessionId);
          const formatted = formatSystemNotification({
            statusKind: "teamAlert",
            session: targetSession,
            rawTitle: payload.agentName
              ? i18n.t("agentHub.notify.teamAlertTitleNamed", { name: payload.agentName })
              : payload.title,
            rawBody: payload.message,
          });
          void desktopNotifications.notify({
            sessionId: targetSessionId,
            eventType: "teamAlert",
            ...formatted,
          });
        }
        return;
      }

      if (uiEvent.topic === "session.shaken") {
        const payload = uiEvent.payload as {
          sessionId?: string;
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
        if (typeof payload?.sessionId === "string") {
          const sid = payload.sessionId;
          const evTs = uiEvent.timestamp || Date.now();
          const shaken = {
            target: (payload.target === "images" ? "images" : "all") as
              | "all"
              | "images",
            shakenCount:
              typeof payload.shakenCount === "number" ? payload.shakenCount : 0,
            freedChars:
              typeof payload.freedChars === "number" ? payload.freedChars : 0,
            freedTokens:
              typeof payload.freedTokens === "number" ? payload.freedTokens : 0,
            ...(typeof payload.tokensBefore === "number"
              ? { tokensBefore: payload.tokensBefore }
              : {}),
            ...(typeof payload.tokensAfter === "number"
              ? { tokensAfter: payload.tokensAfter }
              : {}),
            ...(payload.automatic ? { automatic: true } : {}),
            ...(payload.stillAboveThreshold
              ? { stillAboveThreshold: true }
              : {}),
            ...(typeof payload.nextMethod === "string" && payload.nextMethod
              ? { nextMethod: payload.nextMethod }
              : {}),
          };
          set((s) => {
            const list = [...(s.messagesBySession[sid] ?? [])];
            const recentDup = list.some(
              (m) =>
                m.role === "assistant" &&
                m.shaken &&
                Math.abs(m.timestamp - evTs) < 3000,
            );
            if (recentDup) {
              return s;
            }
            const dividerMsg: ChatMessage = {
              id: nextMessageId(),
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              shaken,
              status: "done",
              hasEvent: true,
              timestamp: evTs,
            };
            return {
              messagesBySession: {
                ...s.messagesBySession,
                [sid]: [...list, dividerMsg],
              },
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.shell.started") {
        const p = uiEvent.payload as Partial<SessionShellStartedPayload> | undefined;
        if (
          typeof p?.sessionId === "string" &&
          typeof p?.runId === "string" &&
          typeof p?.command === "string"
        ) {
          const sid = p.sessionId;
          const runId = p.runId;
          const command = p.command;
          const evTs = uiEvent.timestamp || Date.now();
          set((s) => {
            const list = [...(s.messagesBySession[sid] ?? [])];
            if (list.some((m) => m.userShell?.runId === runId)) {
              return s;
            }
            const shellMsg: ChatMessage = {
              id: nextMessageId(),
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              userShell: {
                sessionId: sid,
                runId,
                command,
                ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
                status: "running",
                output: "",
                exitCode: null,
                includeInContext: p.includeInContext !== false,
                sentToModel: false,
                ...(p.source ? { source: p.source } : {}),
                startedAt:
                  typeof p.startedAt === "number" ? p.startedAt : evTs,
              },
              status: "done",
              hasEvent: true,
              timestamp: evTs,
            };
            return {
              messagesBySession: {
                ...s.messagesBySession,
                [sid]: [...list, shellMsg],
              },
              hasMessagesBySession: s.hasMessagesBySession[sid]
                ? s.hasMessagesBySession
                : { ...s.hasMessagesBySession, [sid]: true },
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.shell.output") {
        const p = uiEvent.payload as Partial<SessionShellOutputPayload> | undefined;
        if (typeof p?.sessionId === "string" && typeof p?.runId === "string") {
          const sid = p.sessionId;
          const runId = p.runId;
          const existing = pendingDeltas.get(sid) ?? [];
          const lastChunk = existing[existing.length - 1];
          const ts = uiEvent.timestamp || Date.now();
          if (
            lastChunk &&
            lastChunk.kind === "shell.output" &&
            lastChunk.runId === runId
          ) {
            if (typeof p.output === "string") {
              existing[existing.length - 1] = {
                ...lastChunk,
                output: p.output,
                chunk: undefined,
                truncated: Boolean(lastChunk.truncated || p.truncated),
                ts,
              };
            } else {
              const delta = typeof p.chunk === "string" ? p.chunk : "";
              existing[existing.length - 1] = {
                ...lastChunk,
                ...(lastChunk.output !== undefined
                  ? { output: lastChunk.output + delta }
                  : { chunk: (lastChunk.chunk ?? "") + delta }),
                truncated: Boolean(lastChunk.truncated || p.truncated),
                ts,
              };
            }
          } else {
            existing.push({
              kind: "shell.output",
              runId,
              ...(typeof p.output === "string" ? { output: p.output } : {}),
              ...(typeof p.chunk === "string" ? { chunk: p.chunk } : {}),
              ...(p.truncated ? { truncated: true } : {}),
              ts,
            });
          }
          pendingDeltas.set(sid, existing);
          scheduleDeltaFlush();
        }
        return;
      }

      if (uiEvent.topic === "session.shell.finished") {
        const p = uiEvent.payload as Partial<SessionShellFinishedPayload> | undefined;
        if (
          typeof p?.sessionId === "string" &&
          typeof p?.runId === "string" &&
          typeof p?.command === "string"
        ) {
          const sid = p.sessionId;
          const runId = p.runId;
          const command = p.command;
          const evTs = uiEvent.timestamp || Date.now();
          flushSessionDeltas(sid);
          set((s) => {
            const list = [...(s.messagesBySession[sid] ?? [])];
            const idx = list.findIndex((m) => m.userShell?.runId === runId);
            const prevShell = idx !== -1 ? list[idx]?.userShell : undefined;
            const nextShell = {
              sessionId: sid,
              runId,
              command,
              ...(typeof p.cwd === "string"
                ? { cwd: p.cwd }
                : prevShell?.cwd
                  ? { cwd: prevShell.cwd }
                  : {}),
              status: (p.status === "error" ||
              p.status === "cancelled" ||
              p.status === "blocked"
                ? p.status
                : "done") as "done" | "error" | "cancelled" | "blocked",
              output: typeof p.output === "string" ? p.output : (prevShell?.output ?? ""),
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
                  : (prevShell?.startedAt ?? evTs),
              finishedAt:
                typeof p.finishedAt === "number" ? p.finishedAt : evTs,
            };
            if (idx !== -1) {
              list[idx] = {
                ...list[idx]!,
                userShell: nextShell,
              };
            } else {
              list.push({
                id: nextMessageId(),
                role: "assistant",
                text: "",
                thinking: "",
                toolCalls: [],
                changedFiles: [],
                userShell: nextShell,
                status: "done",
                hasEvent: true,
                timestamp: evTs,
              });
            }
            return {
              messagesBySession: {
                ...s.messagesBySession,
                [sid]: list,
              },
              hasMessagesBySession: s.hasMessagesBySession[sid]
                ? s.hasMessagesBySession
                : { ...s.hasMessagesBySession, [sid]: true },
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.shell.updated") {
        const p = uiEvent.payload as Partial<SessionShellUpdatedPayload> | undefined;
        if (typeof p?.sessionId === "string" && typeof p?.runId === "string") {
          const sid = p.sessionId;
          const runId = p.runId;
          set((s) => {
            const prevList = s.messagesBySession[sid];
            if (!prevList || prevList.length === 0) return s;
            const idx = prevList.findIndex((m) => m.userShell?.runId === runId);
            if (idx === -1) return s;
            const target = prevList[idx]!;
            if (!target.userShell) return s;
            const list = [...prevList];
            list[idx] = {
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
            return {
              messagesBySession: {
                ...s.messagesBySession,
                [sid]: list,
              },
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.compacted") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          automatic?: boolean;
          tokensBefore?: number;
          tokensAfter?: number;
          summary?: string;
          degraded?: boolean;
        };
        if (typeof payload?.sessionId === "string") {
          const sid = payload.sessionId;
          const evTs = uiEvent.timestamp || Date.now();
          const nextCompaction = {
            ...(typeof payload.automatic === "boolean"
              ? { automatic: payload.automatic }
              : {}),
            ...(typeof payload.tokensBefore === "number"
              ? { tokensBefore: payload.tokensBefore }
              : {}),
            ...(typeof payload.tokensAfter === "number"
              ? { tokensAfter: payload.tokensAfter }
              : {}),
            ...(typeof payload.summary === "string" && payload.summary.trim()
              ? { summary: payload.summary.trim() }
              : {}),
            ...(payload.degraded === true ? { degraded: true } : {}),
          };
          set((s) => {
            const list = [...(s.messagesBySession[sid] ?? [])];
            // Update an in-flight optimistic/streaming compaction divider if present.
            for (let i = list.length - 1; i >= 0; i--) {
              const m = list[i];
              if (m?.role === "assistant" && m.compaction && m.status === "streaming") {
                list[i] = {
                  ...m,
                  status: "done",
                  text: "",
                  compaction: nextCompaction,
                  timestamp: evTs,
                };
                return {
                  messagesBySession: { ...s.messagesBySession, [sid]: list },
                };
              }
            }
            // Deduplicate against a compaction divider already finalized in the last 3s.
            const recentDup = list.some(
              (m) =>
                m.role === "assistant" &&
                m.compaction &&
                m.status === "done" &&
                Math.abs(evTs - m.timestamp) < 3_000 &&
                m.compaction.tokensBefore === nextCompaction.tokensBefore &&
                m.compaction.tokensAfter === nextCompaction.tokensAfter &&
                Boolean(m.compaction.degraded) === Boolean(nextCompaction.degraded),
            );
            if (recentDup) {
              return {};
            }
            const dividerMsg: ChatMessage = {
              id: nextMessageId(),
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              compaction: nextCompaction,
              status: "done",
              hasEvent: true,
              timestamp: evTs,
            };
            const tail = list[list.length - 1];
            if (
              tail &&
              tail.role === "assistant" &&
              tail.status === "streaming" &&
              !tail.hasEvent
            ) {
              list.splice(list.length - 1, 0, dividerMsg);
              return {
                messagesBySession: {
                  ...s.messagesBySession,
                  [sid]: list,
                },
              };
            }
            return {
              messagesBySession: {
                ...s.messagesBySession,
                [sid]: [...list, dividerMsg],
              },
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.checkpoint") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          turnIndex?: number;
          canRestoreFiles?: boolean;
          attachments?: readonly UserAttachment[];
        };
        if (
          typeof payload.sessionId === "string" &&
          typeof payload.turnIndex === "number"
        ) {
          set((s) => {
            const list = s.messagesBySession[payload.sessionId!];
            if (!list || list.length === 0) return {};
            let seenUser = 0;
            let changed = false;
            const nextList = list.map((msg) => {
              if (msg.role !== "user") return msg;
              const isTarget = seenUser === payload.turnIndex;
              seenUser++;
              if (!isTarget) return msg;
              changed = true;
              return {
                ...msg,
                ...(Array.isArray(payload.attachments) &&
                payload.attachments.length > 0
                  ? { attachments: payload.attachments }
                  : {}),
                checkpoint: {
                  turnIndex: payload.turnIndex!,
                  canRestoreFiles: Boolean(payload.canRestoreFiles),
                },
              };
            });
            if (!changed) return {};
            return {
              messagesBySession: {
                ...s.messagesBySession,
                [payload.sessionId!]: nextList,
              },
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.rolled_back") {
        const payload = uiEvent.payload as {
          sessionId?: string;
          turnIndex?: number;
        };
        if (
          typeof payload.sessionId === "string" &&
          typeof payload.turnIndex === "number"
        ) {
          const sid = payload.sessionId;
          const targetTurn = payload.turnIndex;
          pendingDeltas.delete(sid);
          if (retryingSessions.has(sid)) {
            set((s) => ({
              approvalsBySession: expireSessionApprovals(
                s.approvalsBySession,
                sid,
              ),
            }));
            return;
          }
          streamingMessageIdBySession.delete(sid);
          set((s) => {
            const list = s.messagesBySession[sid];
            if (!list || list.length === 0) return {};
            let seenUser = 0;
            let cutIdx = list.length;
            for (let i = 0; i < list.length; i++) {
              if (list[i]?.role === "user") {
                if (seenUser === targetTurn) {
                  cutIdx = i;
                  break;
                }
                seenUser++;
              }
            }
            if (cutIdx === list.length) return {};
            return {
              submitting: false,
              messagesBySession: {
                ...s.messagesBySession,
                [sid]: list.slice(0, cutIdx),
              },
              approvalsBySession: expireSessionApprovals(
                s.approvalsBySession,
                sid,
              ),
            };
          });
        }
        return;
      }

      if (uiEvent.topic === "session.rollback_undone") {
        // Core rewrote the stashed turns back; the local list cannot be patched, so refetch it.
        const payload = uiEvent.payload as { sessionId?: string };
        if (typeof payload.sessionId === "string") {
          const sid = payload.sessionId;
          pendingDeltas.delete(sid);
          streamingMessageIdBySession.delete(sid);
          void get().reloadSessionHistory(sid);
        }
        return;
      }

      if (uiEvent.topic === "session.event") {
        const payload = uiEvent.payload as {
          sessionId: string;
          event: RuntimeEvent;
        };
        const { sessionId, event } = payload;

        // Batch high-frequency text/thinking deltas and streaming tool stdout per animation frame.
        if (event.type === "text.delta" || event.type === "thinking.delta") {
          const existing = pendingDeltas.get(sessionId) ?? [];
          const chunkKind = event.type === "text.delta" ? "text" : "thinking";
          const lastChunk = existing[existing.length - 1];
          const ts = uiEvent.timestamp || Date.now();
          if (lastChunk && lastChunk.kind === chunkKind) {
            existing[existing.length - 1] = {
              ...lastChunk,
              text: lastChunk.text + event.text,
            };
          } else {
            existing.push({ kind: chunkKind, text: event.text, ts });
          }
          pendingDeltas.set(sessionId, existing);
          scheduleDeltaFlush();
          return;
        }
        if (event.type === "tool.update" && event.progress?.kind === "stream") {
          const existing = pendingDeltas.get(sessionId) ?? [];
          const lastChunk = existing[existing.length - 1];
          const ts = uiEvent.timestamp || Date.now();
          if (
            lastChunk &&
            lastChunk.kind === "tool.stream" &&
            lastChunk.toolId === event.id
          ) {
            existing[existing.length - 1] = {
              ...lastChunk,
              chunk: (lastChunk.chunk + event.progress.chunk).slice(
                -MAX_LIVE_TOOL_STREAM_CHARS,
              ),
              output: truncateLiveToolOutput(event.output),
              progress: event.progress,
            };
          } else {
            existing.push({
              kind: "tool.stream",
              toolId: event.id,
              chunk: event.progress.chunk,
              output: truncateLiveToolOutput(event.output),
              progress: event.progress,
              ts,
            });
          }
          pendingDeltas.set(sessionId, existing);
          scheduleDeltaFlush();
          return;
        }

        // Flush buffered deltas only for this session so structural ordering is preserved
        // without shattering rAF coalescing on concurrently streaming sessions.
        flushSessionDeltas(sessionId);

        set((s) => {
          const prevList = s.messagesBySession[sessionId] ?? [];
          const evTs = uiEvent.timestamp || Date.now();
          const computeUsagePatch = (
            tokens: TokenUsage,
            cost?: number,
          ) => {
            const prevSessionUsage = s.usageBySession[sessionId] ?? {
              inputTokens: 0,
              outputTokens: 0,
              cost: 0,
            };
            return {
              usage: {
                inputTokens: s.usage.inputTokens + tokens.inputTokens,
                outputTokens: s.usage.outputTokens + tokens.outputTokens,
                cost: s.usage.cost + (cost ?? 0),
              },
              usageBySession: {
                ...s.usageBySession,
                [sessionId]: {
                  inputTokens: prevSessionUsage.inputTokens + tokens.inputTokens,
                  outputTokens: prevSessionUsage.outputTokens + tokens.outputTokens,
                  cost: prevSessionUsage.cost + (cost ?? 0),
                },
              },
            };
          };
          // Background usage (e.g. prompt-cache keep-alive) belongs only to session/global
          // totals; never attach it to a turn, spawn a ghost bubble, or mark history stale.
          if (event.type === "usage" && event.background) {
            return computeUsagePatch(event.tokens, event.cost);
          }
          // For unfocused sessions under `events.setFocus`, Core intentionally filters out
          // streaming deltas, tool events, and inbox prompts while forwarding control events
          // (approval.request, retry, turn.end, usage). Update session-level maps without
          // synthesizing a stub (when unhydrated) or mutating a now-stale cached transcript;
          // if messages are cached, mark the session stale so switching back resyncs cleanly.
          const isUnfocused =
            sessionId !== s.activeSessionId &&
            (s.activeSessionId !== null || s.connectionState === "connected");
          if (
            isUnfocused &&
            (event.type === "approval.request" ||
              event.type === "retry.start" ||
              event.type === "retry.end" ||
              event.type === "turn.end" ||
              event.type === "usage")
          ) {
            const stalePatch =
              prevList.length > 0
                ? {
                    staleHistoryBySession: markSessionHistoryStale(
                      s.staleHistoryBySession,
                      sessionId,
                    ),
                  }
                : {};
            if (event.type === "approval.request") {
              const prevApprovals = s.approvalsBySession[sessionId] ?? [];
              if (prevApprovals.some((a) => a.id === event.id)) {
                return stalePatch;
              }
              return {
                ...stalePatch,
                approvalsBySession: {
                  ...s.approvalsBySession,
                  [sessionId]: [
                    ...prevApprovals,
                    {
                      id: event.id,
                      sessionId,
                      action: event.action,
                      detail: event.detail,
                      status: "pending",
                      timestamp: evTs,
                    },
                  ],
                },
              };
            }
            if (event.type === "retry.start") {
              return {
                ...stalePatch,
                retryBySession: {
                  ...s.retryBySession,
                  [sessionId]: {
                    attempt: event.attempt,
                    ...(event.maxAttempts !== undefined
                      ? { maxAttempts: event.maxAttempts }
                      : {}),
                    ...(event.delayMs !== undefined ? { delayMs: event.delayMs } : {}),
                    ...(event.reason ? { reason: event.reason } : {}),
                    startedAt: evTs,
                  },
                },
              };
            }
            if (event.type === "retry.end") {
              if (!s.retryBySession[sessionId]) return stalePatch;
              return {
                ...stalePatch,
                retryBySession: {
                  ...s.retryBySession,
                  [sessionId]: undefined,
                },
              };
            }
            if (event.type === "usage") {
              return {
                ...stalePatch,
                ...computeUsagePatch(event.tokens, event.cost),
              };
            }
            // event.type === "turn.end"
            if (event.reason === "error") {
              const errSession = get().sessions.find((x) => x.id === sessionId);
              const formatted = formatSystemNotification({
                statusKind: "error",
                session: errSession,
                rawBody: formatUserErrorOptional(event.error),
              });
              void desktopNotifications.notify({
                sessionId,
                eventType: "error",
                ...formatted,
              });
            }
            streamingMessageIdBySession.delete(sessionId);
            const nextApprovals = expireSessionApprovals(
              s.approvalsBySession,
              sessionId,
            );
            const clearRetry =
              s.retryBySession[sessionId] &&
              (event.reason === "aborted" ||
                event.reason === "interrupted" ||
                event.reason === "done");
            if (nextApprovals === s.approvalsBySession && !clearRetry) {
              return stalePatch;
            }
            return {
              ...stalePatch,
              ...(nextApprovals !== s.approvalsBySession
                ? { approvalsBySession: nextApprovals }
                : {}),
              ...(clearRetry
                ? {
                    retryBySession: {
                      ...s.retryBySession,
                      [sessionId]: undefined,
                    },
                  }
                : {}),
            };
          }

          if (event.type === "usage") {
            const usagePatch = computeUsagePatch(event.tokens, event.cost);
            const existingIdx = findTargetAssistantIndex(prevList, sessionId);
            const existing = existingIdx !== -1 ? prevList[existingIdx] : undefined;
            if (existing && existing.status === "streaming") {
              const list = [...prevList];
              list[existingIdx] = {
                ...existing,
                turnMetrics: applyTurnUsage(
                  existing,
                  event.tokens,
                  event.cost,
                  event.thinkingLevel,
                ),
                hasEvent: true,
              };
              return {
                ...usagePatch,
                messagesBySession: {
                  ...s.messagesBySession,
                  [sessionId]: list,
                },
              };
            }
            if (!existing && s.sessionsById[sessionId]?.status === "running") {
              const base: ChatMessage = {
                id: nextMessageId(),
                role: "assistant",
                text: "",
                thinking: "",
                toolCalls: [],
                changedFiles: [],
                segments: [],
                turnMetrics: createInitialTurnMetrics(evTs),
                status: "streaming",
                hasEvent: true,
                timestamp: evTs,
              };
              const created: ChatMessage = {
                ...base,
                turnMetrics: applyTurnUsage(
                  base,
                  event.tokens,
                  event.cost,
                  event.thinkingLevel,
                ),
              };
              streamingMessageIdBySession.set(sessionId, created.id);
              return {
                ...usagePatch,
                messagesBySession: {
                  ...s.messagesBySession,
                  [sessionId]: [...prevList, created],
                },
              };
            }
            return usagePatch;
          }

          const list = [...prevList];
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
              turnMetrics: createInitialTurnMetrics(evTs),
              status: "streaming",
              timestamp: evTs,
            };
            list.push(target);
            targetIdx = list.length - 1;
            streamingMessageIdBySession.set(sessionId, target.id);
          }

          let nextApprovalsBySession = s.approvalsBySession;
          let nextRetryBySession = s.retryBySession;
          let nextSessions = s.sessions;
          let nextSessionsById = s.sessionsById;
          const alreadyAborted = target.status === "aborted";

          switch (event.type) {
            case "retry.start": {
              nextRetryBySession = {
                ...s.retryBySession,
                [sessionId]: {
                  attempt: event.attempt,
                  ...(event.maxAttempts !== undefined
                    ? { maxAttempts: event.maxAttempts }
                    : {}),
                  ...(event.delayMs !== undefined ? { delayMs: event.delayMs } : {}),
                  ...(event.reason ? { reason: event.reason } : {}),
                  startedAt: evTs,
                },
              };
              break;
            }

            case "retry.end": {
              if (s.retryBySession[sessionId]) {
                nextRetryBySession = {
                  ...s.retryBySession,
                  [sessionId]: undefined,
                };
              }
              break;
            }

            case "model.fallback": {
              // A turn that already produced output (or ended) keeps the model that produced it.
              if (
                target.status === "streaming" &&
                !target.text &&
                !target.thinking &&
                target.toolCalls.length === 0
              ) {
                list[targetIdx] = { ...target, model: parseModelRefString(event.to) };
              }
              if (mergeRepeatedModelFallback(list, event, evTs)) {
                break;
              }
              list.splice(targetIdx, 0, {
                id: nextMessageId(),
                role: "assistant",
                text: "",
                thinking: "",
                toolCalls: [],
                changedFiles: [],
                modelFallback: {
                  from: event.from,
                  to: event.to,
                  ...(event.role ? { role: event.role } : {}),
                  reason: event.reason,
                  ...(event.direction ? { direction: event.direction } : {}),
                  count: 1,
                },
                status: "done",
                hasEvent: true,
                timestamp: evTs,
              });
              targetIdx += 1;
              break;
            }

            case "compaction.start": {
              const compactMsg: ChatMessage = {
                id: nextMessageId(),
                role: "assistant",
                text: "",
                thinking: "",
                toolCalls: [],
                changedFiles: [],
                compaction: { automatic: event.automatic ?? true },
                status: "streaming",
                hasEvent: true,
                timestamp: evTs,
              };
              list.splice(targetIdx, 0, compactMsg);
              targetIdx += 1;
              break;
            }

            case "compaction.end": {
              let compactIdx = -1;
              for (let i = list.length - 1; i >= 0; i--) {
                const m = list[i];
                if (m?.role === "assistant" && m.compaction && m.status === "streaming") {
                  compactIdx = i;
                  break;
                }
              }
              if (event.error) {
                if (compactIdx !== -1) {
                  list.splice(compactIdx, 1);
                  if (compactIdx < targetIdx) {
                    targetIdx -= 1;
                  } else if (compactIdx === targetIdx) {
                    targetIdx = -1;
                  }
                }
              } else {
                const finished: ChatMessage = {
                  id: compactIdx !== -1 ? list[compactIdx]!.id : nextMessageId(),
                  role: "assistant",
                  text: "",
                  thinking: "",
                  toolCalls: [],
                  changedFiles: [],
                  compaction: {
                    automatic: event.automatic ?? true,
                    ...(typeof event.tokensBefore === "number"
                      ? { tokensBefore: event.tokensBefore }
                      : {}),
                    ...(typeof event.tokensAfter === "number"
                      ? { tokensAfter: event.tokensAfter }
                      : {}),
                    ...(typeof event.summary === "string" && event.summary.trim()
                      ? { summary: event.summary.trim() }
                      : {}),
                  },
                  status: "done",
                  hasEvent: true,
                  timestamp: evTs,
                };
                if (compactIdx !== -1) {
                  list[compactIdx] = finished;
                } else {
                  list.splice(targetIdx, 0, finished);
                  targetIdx += 1;
                }
              }
              break;
            }

            case "tool.start":
              if (!alreadyAborted) {
                const prevApprovals = nextApprovalsBySession[sessionId];
                if (
                  prevApprovals?.some(
                    (a) => a.id === event.id && a.status === "pending",
                  )
                ) {
                  nextApprovalsBySession = {
                    ...nextApprovalsBySession,
                    [sessionId]: prevApprovals.map((a) =>
                      a.id === event.id && a.status === "pending"
                        ? { ...a, status: "allowed" as const, submitting: false }
                        : a,
                    ),
                  };
                }
                list[targetIdx] = {
                  ...target,
                  toolCalls: [
                    ...target.toolCalls,
                    {
                      id: event.id,
                      name: event.name,
                      input: event.input,
                      status: "running",
                      startedAt: evTs,
                    },
                  ],
                  segments: appendToolSegment(target.segments, event.id, evTs),
                };
              }
              break;

            case "tool.update":
              if (!alreadyAborted) {
                list[targetIdx] = {
                  ...target,
                  toolCalls: target.toolCalls.map((tc) => {
                    if (tc.id !== event.id || tc.status !== "running") {
                      return tc;
                    }
                    const prog = event.progress;
                    const cappedOutput = truncateLiveToolOutput(event.output);
                    if (!prog) {
                      // Output means the command started: drop a stale slot wait.
                      if (tc.progress?.kind === "waiting" && cappedOutput) {
                        const { progress: _wait, ...rest } = tc;
                        return { ...rest, output: cappedOutput };
                      }
                      return { ...tc, output: cappedOutput };
                    }
                    if (prog.kind === "steps") {
                      return {
                        ...tc,
                        output: cappedOutput,
                        progress: prog,
                        steps: prog.steps,
                        ...(prog.current !== undefined
                          ? { currentStepId: prog.current }
                          : { currentStepId: undefined }),
                      };
                    }
                    if (prog.kind === "stream") {
                      const prevStream = tc.streamOutput ?? "";
                      const nextStream = (prevStream + prog.chunk).slice(
                        -MAX_LIVE_TOOL_STREAM_CHARS,
                      );
                      return {
                        ...tc,
                        output: cappedOutput,
                        progress: prog,
                        streamOutput: nextStream,
                      };
                    }
                    return {
                      ...tc,
                      output: cappedOutput,
                      progress: prog,
                    };
                  }),
                };
              }
              break;

            case "tool.end":
              if (!alreadyAborted) {
                const isInterruptedTool = event.error === "SESSION_INTERRUPTED";
                const denied =
                  typeof event.error === "string" && /\bdenied\b/i.test(event.error);
                nextApprovalsBySession = resolveApprovalAcrossSessions(
                  nextApprovalsBySession,
                  { toolCallId: event.id },
                  { status: denied ? "denied" : "allowed" },
                );
                list[targetIdx] = {
                  ...target,
                  toolCalls: target.toolCalls.map((tc) =>
                    tc.id === event.id
                      ? {
                          ...tc,
                          output: truncateLiveToolOutput(event.output),
                          streamOutput: undefined,
                          ...(!isInterruptedTool && event.error !== undefined
                            ? { error: event.error }
                            : {}),
                          ...(event.steps && event.steps.length > 0
                            ? {
                                steps: event.steps,
                                currentStepId: undefined,
                              }
                            : tc.steps
                              ? {
                                  steps: tc.steps.map((s) =>
                                    s.status === "running"
                                      ? {
                                          ...s,
                                          status: event.error
                                            ? ("error" as const)
                                            : ("ok" as const),
                                        }
                                      : s,
                                  ),
                                  currentStepId: undefined,
                                }
                              : {}),
                          status: isInterruptedTool
                            ? "interrupted"
                            : event.error
                              ? "error"
                              : "done",
                          endedAt: evTs,
                        }
                      : tc,
                  ),
                };
              }
              break;

            case "model.resolved":
              if (!alreadyAborted && event.servedModel) {
                if (event.via) {
                  const notice = applyResolvedModel(list, event.via, event.servedModel, evTs);
                  if (notice) {
                    list.splice(targetIdx, 0, notice);
                    targetIdx += 1;
                  }
                }
                list[targetIdx] = {
                  ...list[targetIdx]!,
                  servedModel: event.servedModel,
                  ...(event.via ? { servedModelVia: event.via } : {}),
                };
                const existingSession = nextSessionsById[sessionId];
                if (existingSession) {
                  const nextServed = {
                    id: event.servedModel,
                    via: event.via ?? existingSession.model?.id ?? "",
                  };
                  if (
                    existingSession.servedModel?.id !== nextServed.id ||
                    existingSession.servedModel?.via !== nextServed.via
                  ) {
                    const updatedSession = {
                      ...existingSession,
                      servedModel: nextServed,
                    };
                    nextSessionsById = {
                      ...nextSessionsById,
                      [sessionId]: updatedSession,
                    };
                    const idx = nextSessions.findIndex((x) => x.id === sessionId);
                    if (idx >= 0) {
                      const copy = nextSessions.slice();
                      copy[idx] = updatedSession;
                      nextSessions = copy;
                    }
                  }
                }
              }
              break;

            case "file.changed":
              if (!alreadyAborted && !target.changedFiles.includes(event.path)) {
                list[targetIdx] = {
                  ...target,
                  changedFiles: [...target.changedFiles, event.path],
                };
              }
              break;

            case "turn.end":
              if (
                s.retryBySession[sessionId] &&
                (event.reason === "aborted" ||
                  event.reason === "interrupted" ||
                  event.reason === "done")
              ) {
                nextRetryBySession = {
                  ...nextRetryBySession,
                  [sessionId]: undefined,
                };
              }
              if (event.reason === "error") {
                const errSession = get().sessions.find((x) => x.id === sessionId);
                const formatted = formatSystemNotification({
                  statusKind: "error",
                  session: errSession,
                  rawBody: formatUserErrorOptional(event.error),
                });
                void desktopNotifications.notify({
                  sessionId,
                  eventType: "error",
                  ...formatted,
                });
              }
              streamingMessageIdBySession.delete(sessionId);
              nextApprovalsBySession = expireSessionApprovals(
                nextApprovalsBySession,
                sessionId,
              );
              list[targetIdx] = {
                ...target,
                ...(target.segments
                  ? { segments: closeOpenThinking(target.segments, evTs) }
                  : {}),
                toolCalls: target.toolCalls.map((tc) =>
                  tc.status === "running"
                    ? {
                        ...tc,
                        status:
                          event.reason === "interrupted"
                            ? "interrupted"
                            : event.reason === "error"
                              ? "error"
                              : "done",
                        endedAt: evTs,
                      }
                    : tc,
                ),
                turnMetrics: finalizeTurnMetrics(target, evTs),
                status:
                  alreadyAborted && event.reason === "done"
                    ? "aborted"
                    : event.reason === "interrupted"
                      ? "interrupted"
                      : event.reason === "aborted"
                        ? "aborted"
                        : event.reason === "error"
                          ? "error"
                          : "done",
                ...(event.error ? { error: event.error } : {}),
              };
              break;

            case "approval.request":
              if (!alreadyAborted) {
                const prevApprovals = nextApprovalsBySession[sessionId] ?? [];
                if (!prevApprovals.some((a) => a.id === event.id)) {
                  nextApprovalsBySession = {
                    ...nextApprovalsBySession,
                    [sessionId]: [
                      ...prevApprovals,
                      {
                        id: event.id,
                        sessionId,
                        action: event.action,
                        detail: event.detail,
                        status: "pending",
                        timestamp: evTs,
                      },
                    ],
                  };
                }
                if (target.segments) {
                  list[targetIdx] = {
                    ...target,
                    segments: closeOpenThinking(target.segments, evTs),
                  };
                }
              }
              break;
          }

          if (targetIdx >= 0 && targetIdx < list.length && list[targetIdx]) {
            list[targetIdx] = {
              ...list[targetIdx]!,
              hasEvent: true,
            };
          }

          return {
            messagesBySession: {
              ...s.messagesBySession,
              [sessionId]: list,
            },
            approvalsBySession: nextApprovalsBySession,
            retryBySession: nextRetryBySession,
            ...(nextSessions !== s.sessions ? { sessions: nextSessions } : {}),
            ...(nextSessionsById !== s.sessionsById ? { sessionsById: nextSessionsById } : {}),
          };
        });
      }
    },
  }).handleUiEvent;
}
