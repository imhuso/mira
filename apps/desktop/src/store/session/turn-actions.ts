import type {
  Decision,
  PermissionMode,
  ThinkingLevel,
  UserAttachment,
} from "@mira/runtime-api";
import type { CoreWsClient } from "../../lib/core-client.ts";
import { errorRawText, formatUserError } from "../../lib/humanize-error.ts";
import { i18n } from "../../i18n/index.ts";
import { returnToComposer } from "./composer-return.ts";
import { fetchSessionHistoryIfMissing } from "./hydration.ts";
import { showRollbackUndoToast } from "./rollback-undo-toast.ts";
import { nativeBridge } from "../../lib/native-bridge.ts";
import { toast } from "../toast-store.ts";
import {
  abortedDraftIds,
  closeOpenThinking,
  createInitialTurnMetrics,
  draftMeta,
  expireSessionApprovals,
  findTargetAssistantIndex,
  isDraftSessionId,
  nextDraftSessionId,
  nextMessageId,
  pendingDeltas,
  resolveApprovalAcrossSessions,
  retryingSessions,
  streamingMessageIdBySession,
  updateAssistantMessage,
  resolveNewChatWorktree,
} from "./stream-reducers.ts";
import type {
  ChatMessage,
  EditMessageResult,
  QueuedPromptItem,
  RollbackResult,
  RollbackUndoResult,
  SessionStoreGet,
  SessionStoreSet,
  SessionStoreState,
} from "./types.ts";

export type TurnActions = Pick<
  SessionStoreState,
  | "sendPrompt"
  | "queuePrompt"
  | "addToTurnPrompt"
  | "steerPrompt"
  | "dequeuePrompt"
  | "compactActiveSession"
  | "shakeActiveSession"
  | "continueActiveSession"
  | "retryMessage"
  | "retryUnresponsiveTurn"
  | "rollbackToMessage"
  | "editMessage"
  | "undoRollback"
  | "reloadSessionHistory"
  | "respondApproval"
  | "abortSession"
  | "abortActive"
  | "abortOrRetract"
>;

const STALE_APPROVAL_ERROR_RE =
  /absent|already resolved|no active runtime approval|not pending|not found|expired|disposed/i;

export function isStaleApprovalError(message: string): boolean {
  return STALE_APPROVAL_ERROR_RE.test(message);
}

/** Whether the session's runtime can rewind turns (`rewind !== "none"`); unknown caps → true. */
export function sessionSupportsRewind(
  state: SessionStoreState,
  sessionId: string,
): boolean {
  const session =
    state.sessionsById[sessionId] ??
    state.sessions.find((x) => x.id === sessionId);
  const caps = session?.runtimeId
    ? (state.runtimes.find((r) => r.id === session.runtimeId)?.capabilities ??
      state.capabilities)
    : state.capabilities;
  return caps ? caps.rewind !== "none" : true;
}

/** Drops a session whose draft was cancelled while Core was still creating it. */
function disposeOrphanSession(get: SessionStoreGet, sessionId: string): void {
  get()
    .disposeSession(sessionId)
    .catch((err: unknown) => {
      // It stays listed, so tell why an unwanted thread is there.
      toast.error(formatUserError(err));
    });
}

function assistantHasOutput(message: ChatMessage): boolean {
  return (
    message.text.length > 0 ||
    message.thinking.length > 0 ||
    message.toolCalls.length > 0 ||
    (message.segments?.length ?? 0) > 0
  );
}

/** Turn index of a user message (Core checkpoint first) and how many turns a rewind there drops. */
function locateUserTurn(
  list: readonly ChatMessage[],
  userMessageId: string,
): { msgIdx: number; turnIndex: number; droppedTurns: number } | null {
  const msgIdx = list.findIndex(
    (m) => m.id === userMessageId && m.role === "user",
  );
  if (msgIdx === -1) {
    return null;
  }
  let before = 0;
  let droppedTurns = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i]!.role !== "user" || list[i]!.addedToTurn) continue;
    if (i < msgIdx) before++;
    else droppedTurns++;
  }
  return {
    msgIdx,
    turnIndex: list[msgIdx]!.checkpoint?.turnIndex ?? before,
    droppedTurns,
  };
}

const SETTLE_INTERVAL_MS = 50;
const SETTLE_ATTEMPTS = 200;

export function createTurnActions(
  client: CoreWsClient,
  set: SessionStoreSet,
  get: SessionStoreGet,
): TurnActions {
  const unresponsiveRetries = new Set<string>();
  return {
    async sendPrompt(
      text: string,
      systemPrompt?: string,
      projectCwd?: string,
      attachments?: readonly UserAttachment[],
    ) {
      const trimmed = text.trim();
      const validAttachments =
        attachments && attachments.length > 0 ? [...attachments] : undefined;
      if ((!trimmed && !validAttachments) || get().submitting) {
        return;
      }
      let sessionId = get().activeSessionId;
      if (!sessionId && !projectCwd) {
        return;
      }

      // Native shell feedback only (no-op on desktop); postToNative swallows bridge failures.
      nativeBridge.haptic("send");
      const existingUserTurns = sessionId
        ? (get().messagesBySession[sessionId]?.filter(
            (m) => m.role === "user" && !m.addedToTurn,
          ).length ?? 0)
        : 0;

      const now = Date.now();
      const userMsg: ChatMessage = {
        id: nextMessageId(),
        role: "user",
        text: trimmed,
        ...(validAttachments ? { attachments: validAttachments } : {}),
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        checkpoint: {
          turnIndex: existingUserTurns,
          canRestoreFiles: true,
        },
        status: "done",
        timestamp: now,
      };

      const assistantMsg: ChatMessage = {
        id: nextMessageId(),
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        turnMetrics: createInitialTurnMetrics(now),
        status: "streaming",
        hasEvent: false,
        timestamp: now,
      };

      if (!sessionId) {
        const pendingPerm = get().pendingPermissionMode;
        const pendingThinking = get().pendingThinkingLevel;
        const pendingTeam = get().pendingTeamMode;
        sessionId = nextDraftSessionId();
        draftMeta.set(sessionId, {
          projectCwd,
          systemPrompt,
          worktree: resolveNewChatWorktree(get(), projectCwd ?? get().cwd),
          ...(typeof pendingTeam === "boolean" ? { teamMode: pendingTeam } : {}),
          ...(pendingPerm ? { permissionMode: pendingPerm } : {}),
          ...(pendingThinking ? { thinkingLevel: pendingThinking } : {}),
        });
      }

      const targetSessionId = sessionId;
      const fallbackAttLabel = validAttachments?.[0]
        ? (validAttachments[0].name ??
          validAttachments[0].path?.split("/").pop() ??
          "Image")
        : "";
      const rawTitle = trimmed || fallbackAttLabel;
      const title = rawTitle.length > 48 ? `${rawTitle.slice(0, 48)}…` : rawTitle;
      abortedDraftIds.delete(targetSessionId);
      streamingMessageIdBySession.set(targetSessionId, assistantMsg.id);

      // Optimistically switch into conversation view with user message and streaming placeholder.
      set((s) => ({
        submitting: true,
        connectionError: null,
        activeSessionId: targetSessionId,
        sessionTitles: s.sessionTitles[targetSessionId]
          ? s.sessionTitles
          : { ...s.sessionTitles, [targetSessionId]: title },
        messagesBySession: {
          ...s.messagesBySession,
          [targetSessionId]: [
            ...(s.messagesBySession[targetSessionId] ?? []),
            userMsg,
            assistantMsg,
          ],
        },
      }));

      try {
        let resolvedSessionId = targetSessionId;
        if (isDraftSessionId(targetSessionId)) {
          const meta = draftMeta.get(targetSessionId);
          const pendingThinking =
            meta?.thinkingLevel ?? get().pendingThinkingLevel ?? undefined;
          const extraOpts: {
            worktree?: boolean;
            teamMode?: boolean;
            permissionMode?: PermissionMode;
            thinkingLevel?: ThinkingLevel;
          } = {
            ...(typeof meta?.worktree === "boolean"
              ? { worktree: meta.worktree }
              : {}),
            ...(typeof meta?.teamMode === "boolean"
              ? { teamMode: meta.teamMode }
              : {}),
            ...(meta?.permissionMode
              ? { permissionMode: meta.permissionMode }
              : {}),
            ...(pendingThinking ? { thinkingLevel: pendingThinking } : {}),
          };
          const created = await get().createSession(
            projectCwd ?? meta?.projectCwd,
            systemPrompt ?? meta?.systemPrompt,
            ...(Object.keys(extraOpts).length > 0 ? [extraOpts] : []),
          );
          if (abortedDraftIds.has(targetSessionId)) {
            abortedDraftIds.delete(targetSessionId);
            streamingMessageIdBySession.delete(targetSessionId);
            if (created) {
              disposeOrphanSession(get, created.id);
            }
            return;
          }
          if (!created) {
            streamingMessageIdBySession.delete(targetSessionId);
            const errMsg =
              get().lastActionError ||
              get().connectionError ||
              "Failed to create session";
            set((s) => ({
              messagesBySession: updateAssistantMessage(
                s.messagesBySession,
                targetSessionId,
                assistantMsg.id,
                { status: "error", error: errMsg },
              ),
            }));
            return;
          }
          resolvedSessionId = created.id;
          draftMeta.delete(targetSessionId);
          streamingMessageIdBySession.delete(targetSessionId);
          streamingMessageIdBySession.set(resolvedSessionId, assistantMsg.id);
          set((s) => {
            const draftMessages = s.messagesBySession[targetSessionId] ?? [];
            const existingMessages = s.messagesBySession[resolvedSessionId] ?? [];
            const { [targetSessionId]: _removedMsgs, ...restMsgs } =
              s.messagesBySession;
            const draftTitle = s.sessionTitles[targetSessionId];
            const { [targetSessionId]: _removedTitle, ...restTitles } =
              s.sessionTitles;
            return {
              activeSessionId:
                s.activeSessionId === targetSessionId ||
                s.activeSessionId === resolvedSessionId
                  ? resolvedSessionId
                  : s.activeSessionId,
              sessionTitles:
                draftTitle && !restTitles[resolvedSessionId]
                  ? { ...restTitles, [resolvedSessionId]: draftTitle }
                  : restTitles,
              messagesBySession: {
                ...restMsgs,
                [resolvedSessionId]: [...existingMessages, ...draftMessages],
              },
            };
          });
        }

        const firstTurnPendingTeamMode =
          existingUserTurns === 0 ? get().pendingTeamMode : null;
        try {
          await client.dispatch({
            name: "session.prompt",
            payload: {
              sessionId: resolvedSessionId,
              text: trimmed,
              ...(validAttachments ? { attachments: validAttachments } : {}),
              ...(typeof firstTurnPendingTeamMode === "boolean"
                ? { teamMode: firstTurnPendingTeamMode }
                : {}),
            },
          });
          if (typeof firstTurnPendingTeamMode === "boolean") {
            set({ pendingTeamMode: null });
          }
        } catch (err: unknown) {
          streamingMessageIdBySession.delete(resolvedSessionId);
          const message = err instanceof Error ? err.message : String(err);
          set((s) => ({
            messagesBySession: updateAssistantMessage(
              s.messagesBySession,
              resolvedSessionId,
              assistantMsg.id,
              { status: "error", error: message },
            ),
          }));
        }
      } finally {
        set({ submitting: false });
      }
    },

    async retryMessage(sessionId: string, assistantMessageId: string) {
      if (get().submitting) {
        return;
      }
      if (
        get().sessions.some(
          (s) => s.id === sessionId && s.status === "running",
        )
      ) {
        return;
      }
      const list = get().messagesBySession[sessionId] ?? [];
      const assistantIdx = list.findIndex((m) => m.id === assistantMessageId);
      if (assistantIdx === -1) {
        return;
      }
      let userIdx = -1;
      let userText: string | null = null;
      let userAttachments: readonly UserAttachment[] | undefined;
      for (let i = assistantIdx - 1; i >= 0; i--) {
        if (list[i]?.role === "user" && !list[i]?.addedToTurn) {
          userIdx = i;
          userText = list[i]!.text;
          userAttachments = list[i]!.attachments;
          break;
        }
      }
      if (
        userIdx === -1 ||
        userText === null ||
        (!userText && (!userAttachments || userAttachments.length === 0))
      ) {
        return;
      }
      let computedTurnIdx = 0;
      for (let i = 0; i < userIdx; i++) {
        if (list[i]?.role === "user" && !list[i]?.addedToTurn) {
          computedTurnIdx++;
        }
      }
      const retryTurnIndex = list[userIdx]!.checkpoint?.turnIndex ?? computedTurnIdx;
      const isTrailingTurn = !list
        .slice(assistantIdx + 1)
        .some((m) => m.role === "user");

      abortedDraftIds.delete(sessionId);
      streamingMessageIdBySession.set(sessionId, assistantMessageId);

      const retryNow = Date.now();
      set((s) => ({
        submitting: true,
        connectionError: null,
        messagesBySession: updateAssistantMessage(
          s.messagesBySession,
          sessionId,
          assistantMessageId,
          {
            text: "",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            segments: [],
            model: undefined,
            servedModel: undefined,
            servedModelVia: undefined,
            turnMetrics: createInitialTurnMetrics(retryNow),
            status: "streaming",
            error: undefined,
            hasEvent: false,
            timestamp: retryNow,
          },
        ),
      }));

      try {
        let resolvedSessionId = sessionId;
        if (isDraftSessionId(sessionId)) {
          const meta = draftMeta.get(sessionId);
          const extraOpts: {
            worktree?: boolean;
            teamMode?: boolean;
            permissionMode?: PermissionMode;
          } = {
            ...(typeof meta?.worktree === "boolean"
              ? { worktree: meta.worktree }
              : {}),
            ...(typeof meta?.teamMode === "boolean"
              ? { teamMode: meta.teamMode }
              : {}),
            ...(meta?.permissionMode
              ? { permissionMode: meta.permissionMode }
              : {}),
          };
          const created = await get().createSession(
            meta?.projectCwd,
            meta?.systemPrompt,
            ...(Object.keys(extraOpts).length > 0 ? [extraOpts] : []),
          );
          if (abortedDraftIds.has(sessionId)) {
            abortedDraftIds.delete(sessionId);
            streamingMessageIdBySession.delete(sessionId);
            if (created) {
              disposeOrphanSession(get, created.id);
            }
            return;
          }
          if (!created) {
            streamingMessageIdBySession.delete(sessionId);
            const errMsg =
              get().lastActionError ||
              get().connectionError ||
              "Failed to create session";
            set((s) => ({
              messagesBySession: updateAssistantMessage(
                s.messagesBySession,
                sessionId,
                assistantMessageId,
                { status: "error", error: errMsg },
              ),
            }));
            return;
          }
          resolvedSessionId = created.id;
          draftMeta.delete(sessionId);
          streamingMessageIdBySession.delete(sessionId);
          streamingMessageIdBySession.set(resolvedSessionId, assistantMessageId);
          set((s) => {
            const draftMessages = s.messagesBySession[sessionId] ?? [];
            const existingMessages = s.messagesBySession[resolvedSessionId] ?? [];
            const { [sessionId]: _removedMsgs, ...restMsgs } =
              s.messagesBySession;
            const draftTitle = s.sessionTitles[sessionId];
            const { [sessionId]: _removedTitle, ...restTitles } =
              s.sessionTitles;
            return {
              activeSessionId:
                s.activeSessionId === sessionId ||
                s.activeSessionId === resolvedSessionId
                  ? resolvedSessionId
                  : s.activeSessionId,
              sessionTitles:
                draftTitle && !restTitles[resolvedSessionId]
                  ? { ...restTitles, [resolvedSessionId]: draftTitle }
                  : restTitles,
              messagesBySession: {
                ...restMsgs,
                [resolvedSessionId]: [...existingMessages, ...draftMessages],
              },
            };
          });
        }

        // Best-effort rewind of the trailing turn before re-prompting so neither
        // runtime history nor persisted SQLite event_log accumulates duplicate user turns.
        if (!isDraftSessionId(sessionId) && isTrailingTurn) {
          retryingSessions.add(resolvedSessionId);
          try {
            await client.dispatch({
              name: "session.rollback",
              payload: {
                sessionId: resolvedSessionId,
                turnIndex: retryTurnIndex,
                restoreFiles: false,
                keepWork: true,
              },
            });
          } catch {
            // Fall back to direct re-prompt when runtime does not support rewind or no checkpoint exists.
          } finally {
            retryingSessions.delete(resolvedSessionId);
          }
        }

        try {
          await client.dispatch({
            name: "session.prompt",
            payload: {
              sessionId: resolvedSessionId,
              text: userText,
              ...(userAttachments && userAttachments.length > 0
                ? { attachments: userAttachments }
                : {}),
              ...(!isDraftSessionId(sessionId) &&
              !isDraftSessionId(resolvedSessionId)
                ? { retryTurnIndex }
                : {}),
            },
          });
        } catch (err: unknown) {
          streamingMessageIdBySession.delete(resolvedSessionId);
          const message = err instanceof Error ? err.message : String(err);
          set((s) => ({
            messagesBySession: updateAssistantMessage(
              s.messagesBySession,
              resolvedSessionId,
              assistantMessageId,
              { status: "error", error: message },
            ),
          }));
        }
      } finally {
        set({ submitting: false });
      }
    },

    async retryUnresponsiveTurn(sessionId: string, assistantMessageId: string) {
      if (unresponsiveRetries.has(sessionId)) {
        return;
      }
      unresponsiveRetries.add(sessionId);
      try {
        await get().abortSession(sessionId, { throwOnError: true });
        const isRunning = () =>
          get().sessions.some((s) => s.id === sessionId && s.status === "running");
        for (let i = 0; i < SETTLE_ATTEMPTS && isRunning(); i++) {
          await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
        }
        if (isRunning()) {
          // The indicator is gone once the turn is marked stopped, so report on the message.
          set((s) => ({
            messagesBySession: updateAssistantMessage(
              s.messagesBySession,
              sessionId,
              assistantMessageId,
              { status: "error", error: i18n.t("stream.retryStillRunning") },
            ),
          }));
          return;
        }
        await get().retryMessage(sessionId, assistantMessageId);
      } finally {
        unresponsiveRetries.delete(sessionId);
      }
    },

    async rollbackToMessage(
      sessionId: string,
      userMessageId: string,
      options?: { readonly restoreFiles?: boolean; readonly keepWork?: boolean },
    ): Promise<RollbackResult | null> {
      const list = get().messagesBySession[sessionId] ?? [];
      const target = locateUserTurn(list, userMessageId);
      if (!target) {
        return null;
      }
      const { msgIdx, turnIndex, droppedTurns } = target;
      const targetMsg = list[msgIdx]!;
      const fallbackText = targetMsg.text;
      const fallbackAttachments = targetMsg.attachments;

      pendingDeltas.delete(sessionId);
      streamingMessageIdBySession.delete(sessionId);

      if (isDraftSessionId(sessionId)) {
        abortedDraftIds.add(sessionId);
        if (msgIdx === 0) {
          const meta = draftMeta.get(sessionId);
          draftMeta.delete(sessionId);
          set((s) => {
            const { [sessionId]: _m, ...restMsgs } = s.messagesBySession;
            const { [sessionId]: _t, ...restTitles } = s.sessionTitles;
            return {
              submitting: false,
              activeSessionId:
                s.activeSessionId === sessionId ? null : s.activeSessionId,
              ...(meta?.worktree !== undefined
                ? { pendingWorktreeMode: meta.worktree }
                : {}),
              ...(meta?.permissionMode !== undefined
                ? { pendingPermissionMode: meta.permissionMode }
                : {}),
              messagesBySession: restMsgs,
              sessionTitles: restTitles,
              approvalsBySession: expireSessionApprovals(
                s.approvalsBySession,
                sessionId,
              ),
            };
          });
        } else {
          set((s) => ({
            submitting: false,
            messagesBySession: {
              ...s.messagesBySession,
              [sessionId]: list.slice(0, msgIdx),
            },
            approvalsBySession: expireSessionApprovals(
              s.approvalsBySession,
              sessionId,
            ),
          }));
        }
        return {
          promptText: fallbackText,
          ...(fallbackAttachments ? { attachments: fallbackAttachments } : {}),
          droppedTurns,
        };
      }

      try {
        const res = await client.dispatch<
          {
            sessionId: string;
            turnIndex: number;
            restoreFiles: boolean;
            keepWork?: boolean;
          },
          {
            ok: boolean;
            turnIndex: number;
            promptText: string;
            attachments?: readonly UserAttachment[];
            filesRestored: boolean;
            undoToken?: string;
            droppedTurns?: number;
            takenQueue?: readonly QueuedPromptItem[];
          }
        >({
          name: "session.rollback",
          payload: {
            sessionId,
            turnIndex,
            restoreFiles: options?.restoreFiles === true,
            ...(options?.keepWork ? { keepWork: true } : {}),
          },
        });

        // Rewinding to the first turn keeps the session (it stays undoable); only truncate.
        set((s) => {
          const curList = s.messagesBySession[sessionId] ?? [];
          const curIdx = curList.findIndex(
            (m) => m.id === userMessageId && m.role === "user",
          );
          return {
            submitting: false,
            lastActionError: null,
            messagesBySession: {
              ...s.messagesBySession,
              [sessionId]: curIdx !== -1 ? curList.slice(0, curIdx) : curList,
            },
            approvalsBySession: expireSessionApprovals(
              s.approvalsBySession,
              sessionId,
            ),
          };
        });

        const attachments =
          res?.attachments && res.attachments.length > 0
            ? res.attachments
            : fallbackAttachments;
        return {
          promptText: res?.promptText ?? fallbackText,
          ...(attachments ? { attachments } : {}),
          ...(res?.undoToken ? { undoToken: res.undoToken } : {}),
          ...(res?.takenQueue ? { takenQueue: res.takenQueue } : {}),
          droppedTurns:
            typeof res?.droppedTurns === "number"
              ? res.droppedTurns
              : droppedTurns,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        set({ lastActionError: message });
        return null;
      }
    },

    async editMessage(
      sessionId: string,
      userMessageId: string,
      input: {
        readonly text: string;
        readonly attachments?: readonly UserAttachment[];
        readonly restoreFiles?: boolean;
      },
    ): Promise<EditMessageResult | null> {
      if (isDraftSessionId(sessionId)) {
        return null;
      }
      const text = input.text.trim();
      const attachments =
        input.attachments && input.attachments.length > 0
          ? [...input.attachments]
          : undefined;
      if (!text && !attachments) {
        return null;
      }
      const list = get().messagesBySession[sessionId] ?? [];
      const target = locateUserTurn(list, userMessageId);
      if (!target) {
        return null;
      }
      const { msgIdx, turnIndex } = target;
      const now = Date.now();
      const userMsg: ChatMessage = {
        id: nextMessageId(),
        role: "user",
        text,
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        ...(attachments ? { attachments } : {}),
        checkpoint: { turnIndex, canRestoreFiles: true },
        status: "done",
        timestamp: now,
      };
      const assistantMsg: ChatMessage = {
        id: nextMessageId(),
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        status: "streaming",
        hasEvent: false,
        turnMetrics: createInitialTurnMetrics(now),
        timestamp: now,
      };

      pendingDeltas.delete(sessionId);
      // Core emits session.rolled_back before the new turn; this keeps it from truncating the
      // optimistic turn below (same guard retryMessage uses).
      retryingSessions.add(sessionId);
      streamingMessageIdBySession.set(sessionId, assistantMsg.id);
      set((s) => ({
        submitting: true,
        lastActionError: null,
        messagesBySession: {
          ...s.messagesBySession,
          [sessionId]: [...list.slice(0, msgIdx), userMsg, assistantMsg],
        },
        approvalsBySession: expireSessionApprovals(
          s.approvalsBySession,
          sessionId,
        ),
      }));

      try {
        const res = await client.dispatch<
          {
            sessionId: string;
            turnIndex: number;
            text: string;
            attachments?: readonly UserAttachment[];
            restoreFiles: boolean;
          },
          {
            ok: boolean;
            sessionId: string;
            turnIndex: number;
            undoToken?: string;
            filesRestored: boolean;
            takenQueue?: readonly QueuedPromptItem[];
          }
        >({
          name: "session.edit",
          payload: {
            sessionId,
            turnIndex,
            text,
            ...(attachments ? { attachments } : {}),
            restoreFiles: input.restoreFiles === true,
          },
        });
        returnToComposer(sessionId, get().activeSessionId === sessionId, res?.takenQueue ?? []);
        return {
          ...(res?.undoToken ? { undoToken: res.undoToken } : {}),
          filesRestored: res?.filesRestored === true,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (streamingMessageIdBySession.get(sessionId) === assistantMsg.id) {
          streamingMessageIdBySession.delete(sessionId);
        }
        set((s) => ({
          messagesBySession: updateAssistantMessage(
            s.messagesBySession,
            sessionId,
            assistantMsg.id,
            { status: "error", error: message },
          ),
        }));
        return null;
      } finally {
        retryingSessions.delete(sessionId);
        set({ submitting: false });
      }
    },

    async undoRollback(
      sessionId: string,
      undoToken: string,
    ): Promise<RollbackUndoResult> {
      const res = await client.dispatch<
        { sessionId: string; undoToken: string },
        { ok: boolean; sessionId: string; filesRestored: boolean }
      >({
        name: "session.rollbackUndo",
        payload: { sessionId, undoToken },
      });
      pendingDeltas.delete(sessionId);
      streamingMessageIdBySession.delete(sessionId);
      await get().reloadSessionHistory(sessionId);
      return { filesRestored: res?.filesRestored === true };
    },

    async reloadSessionHistory(sessionId: string) {
      await fetchSessionHistoryIfMissing(client, sessionId, set, get, {
        replace: true,
      });
    },

    async respondApproval(
      sessionId: string,
      requestId: string,
      decision: Decision,
    ) {
      const existing = get().approvalsBySession[sessionId]?.find(
        (x) => x.id === requestId,
      );
      if (existing && (existing.submitting || existing.status !== "pending")) {
        return;
      }
      nativeBridge.haptic(decision.kind === "allow" ? "approve" : "reject");

      set((s) => {
        const list = s.approvalsBySession[sessionId];
        if (!list) return {};
        return {
          approvalsBySession: {
            ...s.approvalsBySession,
            [sessionId]: list.map((x) =>
              x.id === requestId
                ? { ...x, submitting: true, error: undefined }
                : x,
            ),
          },
        };
      });

      try {
        await client.dispatch({
          name: "session.respond",
          payload: {
            sessionId,
            requestId,
            decision,
          },
        });
        set((s) => {
          const nowTs = Date.now();
          let nextMessagesBySession = s.messagesBySession;
          if (decision.kind === "allow") {
            const msgs = s.messagesBySession[sessionId];
            if (msgs && msgs.length > 0) {
              let changed = false;
              const updatedMsgs = msgs.map((m) => {
                if (
                  !m.toolCalls.some(
                    (tc) => tc.id === requestId && tc.status === "running",
                  )
                ) {
                  return m;
                }
                changed = true;
                return {
                  ...m,
                  toolCalls: m.toolCalls.map((tc) =>
                    tc.id === requestId && tc.status === "running"
                      ? { ...tc, startedAt: nowTs }
                      : tc,
                  ),
                };
              });
              if (changed) {
                nextMessagesBySession = {
                  ...s.messagesBySession,
                  [sessionId]: updatedMsgs,
                };
              }
            }
          }
          return {
            messagesBySession: nextMessagesBySession,
            approvalsBySession: resolveApprovalAcrossSessions(
              s.approvalsBySession,
              { requestId },
              decision.kind === "allow"
                ? {
                    status: "allowed",
                    scope: decision.scope ?? "once",
                  }
                : {
                    status: "denied",
                    ...(decision.reason ? { reason: decision.reason } : {}),
                  },
            ),
          };
        });
      } catch (err: unknown) {
        const stale = isStaleApprovalError(errorRawText(err));
        set((s) => {
          if (stale) {
            return {
              approvalsBySession: resolveApprovalAcrossSessions(
                s.approvalsBySession,
                { requestId },
                { status: "expired" },
              ),
            };
          }
          const list = s.approvalsBySession[sessionId];
          if (!list) return {};
          return {
            approvalsBySession: {
              ...s.approvalsBySession,
              [sessionId]: list.map((x) =>
                x.id === requestId
                  ? { ...x, submitting: false, error: formatUserError(err) }
                  : x,
              ),
            },
          };
        });
      }
    },

    async abortSession(
      sessionId: string,
      options?: {
        readonly cascade?: boolean;
        readonly jobs?: boolean;
        readonly throwOnError?: boolean;
        readonly takeQueue?: boolean;
      },
    ) {
      if (!sessionId) {
        return [];
      }
      let takenQueue: readonly QueuedPromptItem[] = [];
      pendingDeltas.delete(sessionId);
      if (isDraftSessionId(sessionId)) {
        abortedDraftIds.add(sessionId);
      } else {
        try {
          const res = await client.dispatch<
            Record<string, unknown>,
            { takenQueue?: readonly QueuedPromptItem[] }
          >({
            name: "session.abort",
            payload: {
              sessionId,
              ...(options?.cascade === true ? { cascade: true } : {}),
              ...(options?.jobs === true ? { jobs: true } : {}),
              ...(options?.takeQueue === true ? { takeQueue: true } : {}),
            },
          });
          takenQueue = res?.takenQueue ?? [];
        } catch (err) {
          if (options?.throwOnError) throw err;
          // Ignore abort race
        }
      }
      set((s) => {
        const isCurrentActive = s.activeSessionId === sessionId;
        const nextApprovals = expireSessionApprovals(
          s.approvalsBySession,
          sessionId,
        );
        const list = s.messagesBySession[sessionId];
        if (!list || list.length === 0) {
          return {
            ...(isCurrentActive ? { submitting: false } : {}),
            approvalsBySession: nextApprovals,
          };
        }
        const targetIdx = findTargetAssistantIndex(list, sessionId);
        if (targetIdx === -1) {
          return {
            ...(isCurrentActive ? { submitting: false } : {}),
            approvalsBySession: nextApprovals,
          };
        }
        const target = list[targetIdx]!;
        if (target.status !== "streaming") {
          return {
            ...(isCurrentActive ? { submitting: false } : {}),
            approvalsBySession: nextApprovals,
          };
        }
        const nextList = [...list];
        const nowAbort = Date.now();
        nextList[targetIdx] = {
          ...target,
          ...(target.segments
            ? { segments: closeOpenThinking(target.segments, nowAbort) }
            : {}),
          toolCalls: target.toolCalls.map((tc) =>
            tc.status === "running"
              ? { ...tc, status: "done", endedAt: nowAbort }
              : tc,
          ),
          status: "aborted",
        };
        return {
          messagesBySession: { ...s.messagesBySession, [sessionId]: nextList },
          approvalsBySession: nextApprovals,
          ...(isCurrentActive ? { submitting: false } : {}),
        };
      });
      return takenQueue;
    },

    async abortActive() {
      const sessionId = get().activeSessionId;
      if (!sessionId) {
        return;
      }
      const queue = await get().abortSession(sessionId, { takeQueue: true });
      returnToComposer(sessionId, get().activeSessionId === sessionId, queue);
    },

    async abortOrRetract() {
      const sessionId = get().activeSessionId;
      if (!sessionId) {
        return;
      }
      const list = get().messagesBySession[sessionId] ?? [];
      let userIdx = -1;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]!.role === "user" && !list[i]!.addedToTurn) {
          userIdx = i;
          break;
        }
      }
      const userMsg = userIdx === -1 ? undefined : list[userIdx]!;
      const hasOutput = list
        .slice(userIdx + 1)
        .some((m) => m.role === "assistant" && assistantHasOutput(m));
      const isActive = () => get().activeSessionId === sessionId;
      // Abort first and wait for it so stream events cannot re-mark the turn after rollback.
      const queue = await get().abortSession(sessionId, { takeQueue: true });
      if (!userMsg || hasOutput) {
        returnToComposer(sessionId, isActive(), queue);
        return;
      }
      if (!sessionSupportsRewind(get(), sessionId)) {
        returnToComposer(sessionId, isActive(), [userMsg, ...queue]);
        return;
      }
      const res = await get().rollbackToMessage(sessionId, userMsg.id, {
        restoreFiles: false,
        keepWork: true,
      });
      if (!res) {
        returnToComposer(sessionId, isActive(), queue);
        return;
      }
      const restoreComposer = returnToComposer(sessionId, isActive(), queue, {
        text: res.promptText,
        attachments: res.attachments,
      });
      if (res.undoToken) {
        const undoToken = res.undoToken;
        showRollbackUndoToast({
          message: i18n.t("stream.undo.rolledBack", {
            count: res.droppedTurns,
          }),
          undo: () => get().undoRollback(sessionId, undoToken),
          restoreComposer: () => restoreComposer(isActive()),
        });
      }
    },

    async queuePrompt(
      text: string,
      attachments?: readonly UserAttachment[],
    ) {
      const trimmed = text.trim();
      const validAttachments =
        attachments && attachments.length > 0 ? [...attachments] : undefined;
      if (!trimmed && !validAttachments) return;
      const sessionId = get().activeSessionId;
      if (!sessionId || isDraftSessionId(sessionId)) return;
      nativeBridge.haptic("send");

      await client.dispatch({
        name: "session.prompt",
        payload: {
          sessionId,
          text: trimmed,
          mode: "queue",
          ...(validAttachments ? { attachments: validAttachments } : {}),
        },
      });
    },

    async addToTurnPrompt(options: {
      readonly sessionId?: string;
      readonly text?: string;
      readonly attachments?: readonly UserAttachment[];
      readonly requestId?: string;
    }) {
      const sessionId = options.sessionId ?? get().activeSessionId;
      if (!sessionId || isDraftSessionId(sessionId)) return;

      const trimmed = options.text?.trim() ?? "";
      const validAttachments =
        options.attachments && options.attachments.length > 0
          ? [...options.attachments]
          : undefined;
      if (!trimmed && !validAttachments) return;
      nativeBridge.haptic("send");

      const requestId =
        options.requestId ??
        (typeof crypto?.randomUUID === "function"
          ? crypto.randomUUID()
          : `add-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

      await client.dispatch({
        name: "session.addToTurn",
        payload: {
          sessionId,
          text: trimmed,
          ...(validAttachments ? { attachments: validAttachments } : {}),
          requestId,
        },
      });
    },

    async steerPrompt(options: {
      readonly text?: string;
      readonly attachments?: readonly UserAttachment[];
      readonly queueId?: string;
    }) {
      const sessionId = get().activeSessionId;
      if (!sessionId || isDraftSessionId(sessionId)) return;

      const trimmed = options.text?.trim() ?? "";
      const validAttachments =
        options.attachments && options.attachments.length > 0
          ? [...options.attachments]
          : undefined;
      if (!options.queueId && !trimmed && !validAttachments) return;
      nativeBridge.haptic("send");

      pendingDeltas.delete(sessionId);
      await client.dispatch({
        name: "session.steer",
        payload: {
          sessionId,
          ...(options.queueId
            ? { queueId: options.queueId }
            : {
                text: trimmed,
                ...(validAttachments ? { attachments: validAttachments } : {}),
              }),
        },
      });
    },

    async dequeuePrompt(queueId?: string) {
      const sessionId = get().activeSessionId;
      if (!sessionId || isDraftSessionId(sessionId)) return null;
      const res = await client.dispatch<
        { sessionId: string; queueId?: string },
        {
          removed: import("./types.ts").QueuedPromptItem | null;
          queue: readonly import("./types.ts").QueuedPromptItem[];
        }
      >({
        name: "session.dequeue",
        payload: {
          sessionId,
          ...(queueId ? { queueId } : {}),
        },
      });
      if (Array.isArray(res?.queue)) {
        set((s) => ({
          queuedPromptsBySession: {
            ...s.queuedPromptsBySession,
            [sessionId]: res.queue,
          },
        }));
      }
      return res?.removed ?? null;
    },

    async shakeActiveSession(target: "all" | "images" = "all") {
      const sessionId = get().activeSessionId;
      if (!sessionId || isDraftSessionId(sessionId)) return true;
      set({ submitting: true });
      try {
        await client.dispatch({
          name: "session.shake",
          payload: { sessionId, target },
        });
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errMsg: ChatMessage = {
          id: nextMessageId(),
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "error",
          error: message,
          hasEvent: true,
          timestamp: Date.now(),
        };
        set((s) => ({
          messagesBySession: {
            ...s.messagesBySession,
            [sessionId]: [...(s.messagesBySession[sessionId] ?? []), errMsg],
          },
        }));
        return false;
      } finally {
        set({ submitting: false });
      }
    },

    async continueActiveSession(
      explicitSessionId?: string,
      options?: { readonly force?: boolean },
    ) {
      const sessionId = explicitSessionId ?? get().activeSessionId;
      if (!sessionId || isDraftSessionId(sessionId)) return;
      if (get().submitting) return;
      set({ submitting: true });
      try {
        await client.dispatch({
          name: "session.continue",
          payload: {
            sessionId,
            ...(options?.force ? { force: true } : {}),
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errMsg: ChatMessage = {
          id: nextMessageId(),
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "error",
          error: message,
          hasEvent: true,
          timestamp: Date.now(),
        };
        set((s) => ({
          messagesBySession: {
            ...s.messagesBySession,
            [sessionId]: [...(s.messagesBySession[sessionId] ?? []), errMsg],
          },
        }));
      } finally {
        set({ submitting: false });
      }
    },

    async compactActiveSession(instructions?: string) {
      const sessionId = get().activeSessionId;
      if (!sessionId) return true;
      if (isDraftSessionId(sessionId)) {
        const noticeMsg: ChatMessage = {
          id: nextMessageId(),
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          compaction: {},
          status: "error",
          error: "Nothing to compact (session too small)",
          hasEvent: true,
          timestamp: Date.now(),
        };
        set((s) => ({
          messagesBySession: {
            ...s.messagesBySession,
            [sessionId]: [...(s.messagesBySession[sessionId] ?? []), noticeMsg],
          },
        }));
        return true;
      }

      const assistantMsg: ChatMessage = {
        id: nextMessageId(),
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        compaction: {},
        status: "streaming",
        hasEvent: true,
        timestamp: Date.now(),
      };

      set((s) => ({
        submitting: true,
        messagesBySession: {
          ...s.messagesBySession,
          [sessionId]: [
            ...(s.messagesBySession[sessionId] ?? []),
            assistantMsg,
          ],
        },
      }));

      try {
        const res = await client.dispatch<
          { sessionId: string; instructions?: string },
          {
            ok: boolean;
            summary?: string;
            tokensBefore?: number;
            tokensAfter?: number;
          }
        >({
          name: "session.compact",
          payload: {
            sessionId,
            ...(instructions ? { instructions } : {}),
          },
        });

        set((s) => ({
          submitting: false,
          messagesBySession: updateAssistantMessage(
            s.messagesBySession,
            sessionId,
            assistantMsg.id,
            {
              status: "done",
              text: "",
              compaction: {
                ...(typeof res?.tokensBefore === "number"
                  ? { tokensBefore: res.tokensBefore }
                  : {}),
                ...(typeof res?.tokensAfter === "number"
                  ? { tokensAfter: res.tokensAfter }
                  : {}),
                ...(res?.summary?.trim() ? { summary: res.summary.trim() } : {}),
              },
            },
          ),
        }));
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        set((s) => ({
          submitting: false,
          messagesBySession: updateAssistantMessage(
            s.messagesBySession,
            sessionId,
            assistantMsg.id,
            { status: "error", error: msg },
          ),
        }));
        return true;
      }
    },
  };
}
