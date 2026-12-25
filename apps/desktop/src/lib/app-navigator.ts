import { copyText } from "./clipboard.ts";
import { formatUserError } from "./humanize-error.ts";
import {
  MIRA_DEEPLINK_SCHEME,
  UI_NAVIGATE_TOPIC,
  type PluginNavigateTarget,
  type SessionInspectorTargetTab,
  type UiNavigatePayload,
  type UiNavigateSource,
} from "@mira/ui-api";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { i18n } from "../i18n/index.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import { useProjectSettingsStore } from "../store/project-settings-store.ts";
import {
  pathKey,
  resolvePreferredProject,
  useProjectsStore,
} from "../store/projects-store.ts";
import {
  reconstructFromHistoryEvents,
  type PersistedHistoryEvent,
} from "../store/session/stream-reducers.ts";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import {
  isSettingsTab,
  useSettingsStore,
  type SettingsTab,
} from "../store/settings-store.ts";
import { useToastStore } from "../store/toast-store.ts";
import {
  requestComposerDraft,
  requestComposerFocus,
} from "./composer-focus.ts";
import { isTauriEnvironment } from "./core-client.ts";
import { requestOpenDiff, requestOpenFile } from "./diff-parser.ts";
import {
  enterProjectFolder,
  openExternalUrl,
  startThreadInProject,
} from "./project-actions.ts";
import { requestRevealSessionInSidebar } from "./sidebar-reveal.ts";

export interface ScrollToTurnRequest {
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly nonce: number;
}

const SCROLL_TURN_EVENT = "mira:scroll-to-turn";
const SCROLL_BOTTOM_EVENT = "mira:scroll-to-bottom";
const OPEN_INSPECTOR_TAB_EVENT = "mira:open-inspector-tab";

let scrollTurnNonce = 0;
let pendingTurnScroll: ScrollToTurnRequest | null = null;

export function requestScrollToTurn(sessionId: string, turnIndex: number): void {
  const req: ScrollToTurnRequest = {
    sessionId,
    turnIndex,
    nonce: ++scrollTurnNonce,
  };
  pendingTurnScroll = req;
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<ScrollToTurnRequest>(SCROLL_TURN_EVENT, { detail: req }),
    );
  }
}

export function consumePendingTurnScroll(
  sessionId: string,
): ScrollToTurnRequest | null {
  if (pendingTurnScroll && pendingTurnScroll.sessionId === sessionId) {
    const next = pendingTurnScroll;
    pendingTurnScroll = null;
    return next;
  }
  return null;
}

export function onScrollToTurnRequest(
  handler: (req: ScrollToTurnRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<ScrollToTurnRequest>).detail;
    if (detail) {
      if (pendingTurnScroll?.nonce === detail.nonce) {
        pendingTurnScroll = null;
      }
      handler(detail);
    }
  };
  window.addEventListener(SCROLL_TURN_EVENT, listener);
  return () => window.removeEventListener(SCROLL_TURN_EVENT, listener);
}

/** Returns the session's thread to the newest line and resumes follow-mode. */
export function requestScrollToBottom(sessionId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<{ sessionId: string }>(SCROLL_BOTTOM_EVENT, { detail: { sessionId } }),
  );
}

export function onScrollToBottomRequest(handler: (sessionId: string) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    handler((ev as CustomEvent<{ sessionId: string }>).detail.sessionId);
  };
  window.addEventListener(SCROLL_BOTTOM_EVENT, listener);
  return () => window.removeEventListener(SCROLL_BOTTOM_EVENT, listener);
}

export function requestOpenInspectorTab(tab: SessionInspectorTargetTab): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<{ tab: SessionInspectorTargetTab }>(
      OPEN_INSPECTOR_TAB_EVENT,
      { detail: { tab } },
    ),
  );
}

export function onOpenInspectorTabRequest(
  handler: (tab: SessionInspectorTargetTab) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<{ tab: SessionInspectorTargetTab }>)
      .detail;
    if (detail?.tab) {
      handler(detail.tab);
    }
  };
  window.addEventListener(OPEN_INSPECTOR_TAB_EVENT, listener);
  return () => window.removeEventListener(OPEN_INSPECTOR_TAB_EVENT, listener);
}

export function focusMainWindow(): void {
  if (!isTauriEnvironment()) return;
  void invoke("focus_main_window").catch(() => {});
}

export function resolveSettingsTabAlias(raw?: string): SettingsTab {
  const cleaned = raw?.trim();
  if (!cleaned) return "general";
  if (isSettingsTab(cleaned)) return cleaned;
  switch (cleaned.toLowerCase()) {
    case "teams":
      return "team";
    case "automations":
      return "automation";
    case "keybindings":
      return "shortcuts";
    case "default-models":
    case "models-default":
      return "defaultModels";
    default:
      return "general";
  }
}

export function buildSessionDeepLinkUri(sessionId: string): string {
  return `${MIRA_DEEPLINK_SCHEME}://session/${encodeURIComponent(sessionId)}`;
}

export async function copySessionDeepLink(sessionId: string): Promise<void> {
  const uri = buildSessionDeepLinkUri(sessionId);
  try {
    await copyText(uri);
    useToastStore.getState().push({
      message: i18n.t("sidebar.copiedThreadLink"),
      tone: "success",
      durationMs: 2200,
    });
  } catch {
    // Ignore clipboard failure in restricted contexts
  }
}

function closeBlockingOverlays(): void {
  useSettingsStore.getState().closeSettings();
  useSettingsStore.setState({ archivedModalOpen: false });
  useProjectSettingsStore.getState().closeProjectSettings();
  usePluginAppsStore.getState().closePage();
}

function activateWorkspacePath(cwd: string): void {
  const trimmed = cwd.trim();
  if (!trimmed) return;
  const projStore = useProjectsStore.getState();
  projStore.ensureProjectsFromSessions([trimmed]);
  const existing = useProjectsStore
    .getState()
    .projects.find((p) => pathKey(p.path) === pathKey(trimmed));
  const project = existing ?? useProjectsStore.getState().addProject(trimmed);
  useProjectsStore.getState().setActiveProject(project.id);
  if (project.collapsed) {
    useProjectsStore.getState().toggleProjectCollapsed(project.id);
  }
  useSessionStore.getState().setCwd(project.path);
}

export interface NavigateOptions {
  readonly focusWindow?: boolean;
  readonly closeOverlays?: boolean;
  /** Record previous session on the jump-return stack (defaults to true). */
  readonly recordReturn?: boolean;
}

export interface SessionJumpFrame {
  readonly fromSessionId: string;
  readonly toSessionId: string;
}

const MAX_SESSION_JUMP_FRAMES = 12;
let sessionJumpStack: readonly SessionJumpFrame[] = [];
const sessionJumpListeners = new Set<() => void>();

function emitSessionJumpStackChanged(): void {
  for (const listener of sessionJumpListeners) {
    listener();
  }
}

export function getSessionJumpStackSnapshot(): readonly SessionJumpFrame[] {
  return sessionJumpStack;
}

export function subscribeSessionJumpStack(listener: () => void): () => void {
  sessionJumpListeners.add(listener);
  return () => {
    sessionJumpListeners.delete(listener);
  };
}

export function clearSessionJumpStack(): void {
  if (sessionJumpStack.length === 0) return;
  sessionJumpStack = [];
  emitSessionJumpStackChanged();
}

export function recordSessionJump(
  fromSessionId: string | null | undefined,
  toSessionId: string,
): void {
  if (
    !fromSessionId ||
    isDraftSessionId(fromSessionId) ||
    !toSessionId ||
    fromSessionId === toSessionId
  ) {
    return;
  }

  const top = sessionJumpStack[sessionJumpStack.length - 1];
  // If jumping via link directly back to the immediate origin, pop instead of creating a ping-pong loop.
  if (
    top &&
    top.fromSessionId === toSessionId &&
    top.toSessionId === fromSessionId
  ) {
    sessionJumpStack = sessionJumpStack.slice(0, -1);
    emitSessionJumpStackChanged();
    return;
  }

  if (top && top.toSessionId === fromSessionId) {
    const deduped = sessionJumpStack.filter(
      (f) => f.fromSessionId !== toSessionId,
    );
    const next = [...deduped, { fromSessionId, toSessionId }];
    sessionJumpStack =
      next.length > MAX_SESSION_JUMP_FRAMES
        ? next.slice(next.length - MAX_SESSION_JUMP_FRAMES)
        : next;
  } else {
    sessionJumpStack = [{ fromSessionId, toSessionId }];
  }
  emitSessionJumpStackChanged();
}

export function resolveSessionJumpReturnTarget(
  activeSessionId: string | null | undefined,
  stack: readonly SessionJumpFrame[] = sessionJumpStack,
): string | null {
  if (!activeSessionId || stack.length === 0) return null;
  const top = stack[stack.length - 1];
  if (!top || top.toSessionId !== activeSessionId) {
    return null;
  }
  return top.fromSessionId;
}

export async function navigateBackSession(): Promise<boolean> {
  const activeSessionId = useSessionStore.getState().activeSessionId;
  const targetSessionId = resolveSessionJumpReturnTarget(activeSessionId);
  if (!targetSessionId) {
    return false;
  }
  sessionJumpStack = sessionJumpStack.slice(0, -1);
  emitSessionJumpStackChanged();
  return navigateToTarget(
    { kind: "session", sessionId: targetSessionId },
    { recordReturn: false, closeOverlays: true },
  );
}

/**
 * Unified desktop navigation executor for Core `ui.navigate` events, Tauri
 * OS deep links, notification actions, Command Palette links, and plugin actions.
 */
export async function navigateToTarget(
  target: PluginNavigateTarget,
  options?: NavigateOptions,
): Promise<boolean> {
  if (options?.focusWindow) {
    focusMainWindow();
  }

  switch (target.kind) {
    case "session": {
      const store = useSessionStore.getState();
      const previousActiveSessionId = store.activeSessionId;
      let resolvedSession: SessionSummary | undefined = store.sessions.find(
        (s) => s.id === target.sessionId,
      );

      if (store.connectionState === "connected") {
        try {
          const fetched = await getCoreClient().query<
            { sessionId: string },
            SessionSummary | null
          >({
            name: "session.get",
            params: { sessionId: target.sessionId },
          });
          if (!fetched || fetched.status === "disposed") {
            useToastStore.getState().push({
              message: i18n.t("pluginApps.sessionUnavailable"),
              tone: "warning",
            });
            return false;
          }
          resolvedSession = fetched;
          useSessionStore.setState((s) => ({
            sessions: s.sessions.some((x) => x.id === fetched.id)
              ? s.sessions.map((x) => (x.id === fetched.id ? fetched : x))
              : [fetched, ...s.sessions],
            ...(fetched.title
              ? {
                  sessionTitles: {
                    ...s.sessionTitles,
                    [fetched.id]: fetched.title,
                  },
                }
              : {}),
          }));
        } catch {
          // Fall back to local store snapshot if query fails
        }
      }

      if (!resolvedSession) {
        useToastStore.getState().push({
          message: i18n.t("pluginApps.sessionUnavailable"),
          tone: "warning",
        });
        return false;
      }

      if (options?.closeOverlays !== false) {
        closeBlockingOverlays();
      }

      // Viewing an archived session opens it non-destructively without unarchiving into the sidebar.
      const projectCwd =
        resolvedSession.projectCwd ?? target.cwd ?? resolvedSession.cwd;
      if (projectCwd) {
        activateWorkspacePath(projectCwd);
        useSessionStore.getState().setCwd(resolvedSession.cwd ?? projectCwd);
      }

      // Pre-hydrate messages so switching session never flashes empty or collapses right panel.
      if (
        useSessionStore.getState().connectionState === "connected" &&
        (useSessionStore.getState().messagesBySession[target.sessionId]
          ?.length ?? 0) === 0
      ) {
        try {
          const res = await getCoreClient().query<
            { sessionId: string },
            { sessionId: string; events: PersistedHistoryEvent[] }
          >({
            name: "session.history",
            params: { sessionId: target.sessionId },
          });
          if (res?.events && res.events.length > 0) {
            const sessionRunning =
              resolvedSession.status === "running" ||
              useSessionStore
                .getState()
                .sessions.some(
                  (s) => s.id === target.sessionId && s.status === "running",
                );
            const { messages, usage, approvals } = reconstructFromHistoryEvents(
              target.sessionId,
              res.events,
              { sessionRunning },
            );
            if (messages.length > 0) {
              useSessionStore.setState((s) => ({
                messagesBySession:
                  (s.messagesBySession[target.sessionId]?.length ?? 0) > 0
                    ? s.messagesBySession
                    : {
                        ...s.messagesBySession,
                        [target.sessionId]: messages,
                      },
                hasMessagesBySession: {
                  ...s.hasMessagesBySession,
                  [target.sessionId]: true,
                },
                ...(approvals.length > 0 &&
                !s.approvalsBySession[target.sessionId]?.length
                  ? {
                      approvalsBySession: {
                        ...s.approvalsBySession,
                        [target.sessionId]: approvals,
                      },
                    }
                  : {}),
                usageBySession: {
                  ...s.usageBySession,
                  [target.sessionId]: usage,
                },
              }));
            }
          }
        } catch {
          // selectSession below also triggers background hydration
        }
      }

      if (options?.recordReturn !== false) {
        recordSessionJump(previousActiveSessionId, target.sessionId);
      }
      useSessionStore.getState().selectSession(target.sessionId);
      requestRevealSessionInSidebar(target.sessionId);

      if (target.turn !== undefined) {
        requestScrollToTurn(target.sessionId, target.turn);
      }

      if (target.file) {
        if (target.tab === "review") {
          requestOpenDiff(target.file);
        } else {
          requestOpenFile({
            path: target.file,
            ...(target.line !== undefined ? { startLine: target.line } : {}),
            ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
          });
        }
      } else if (target.tab === "review") {
        requestOpenDiff();
      } else if (target.tab === "overview") {
        requestOpenInspectorTab("overview");
      }

      if (options?.focusWindow) {
        focusMainWindow();
      }
      return true;
    }

    case "workspace": {
      if (options?.closeOverlays !== false) {
        closeBlockingOverlays();
      }
      activateWorkspacePath(target.cwd);
      return true;
    }

    case "new-session": {
      if (options?.closeOverlays !== false) {
        closeBlockingOverlays();
      }
      if (target.cwd) {
        await enterProjectFolder(target.cwd);
      } else {
        const { projects, activeProjectId } = useProjectsStore.getState();
        const activeProj = resolvePreferredProject(projects, activeProjectId);
        if (activeProj) {
          await startThreadInProject(activeProj);
        }
      }
      if (target.prompt) {
        // Security invariant: deep links only pre-fill composer draft; never auto-submit.
        requestComposerDraft(target.prompt);
      }
      requestComposerFocus();
      return true;
    }

    case "page": {
      useSettingsStore.getState().closeSettings();
      useProjectSettingsStore.getState().closeProjectSettings();
      if (target.cwd) {
        activateWorkspacePath(target.cwd);
      }
      usePluginAppsStore.getState().openPage(target.pageId);
      if (target.itemId) {
        usePluginAppsStore
          .getState()
          .requestOpenItem(target.pageId, target.itemId, target.filter);
      }
      return true;
    }

    case "plugin-settings": {
      usePluginAppsStore.getState().closePage();
      useProjectSettingsStore.getState().closeProjectSettings();
      if (target.pluginId) {
        useSettingsStore
          .getState()
          .openPluginSettings(target.pluginId, "settings");
      } else {
        useSettingsStore.getState().openSettings("plugins");
      }
      return true;
    }

    case "settings": {
      usePluginAppsStore.getState().closePage();
      useProjectSettingsStore.getState().closeProjectSettings();
      useSettingsStore
        .getState()
        .openSettings(resolveSettingsTabAlias(target.section));
      return true;
    }

    case "url": {
      void openExternalUrl(target.url);
      return true;
    }
  }
}

export async function dispatchDeepLinkUri(
  uri: string,
  source: UiNavigateSource = "ui",
): Promise<boolean> {
  const trimmed = uri.trim();
  if (!trimmed) return false;
  if (useSessionStore.getState().connectionState !== "connected") {
    useToastStore.getState().push({
      message: i18n.t("composer.disconnected"),
      tone: "warning",
    });
    return false;
  }
  try {
    await getCoreClient().dispatch({
      name: "deeplink.open",
      payload: { uri: trimmed, source },
    });
    return true;
  } catch (err) {
    const message = formatUserError(err);
    useToastStore.getState().push({
      message,
      tone: "warning",
    });
    return false;
  }
}

export function isDeepLinkLikeInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith(`${MIRA_DEEPLINK_SCHEME}://`) ||
    lower.startsWith("mira-dev://") ||
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/open(?:-done)?\//i.test(
      trimmed,
    )
  );
}

export async function drainPendingShellDeepLinks(): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    const pending = await invoke<string[]>("take_pending_deep_links");
    if (!Array.isArray(pending) || pending.length === 0) return;
    for (const uri of pending) {
      await dispatchDeepLinkUri(uri, "shell");
    }
  } catch {
    // Ignore when running outside full Tauri shell
  }
}

export function subscribeDeepLinkEvents(
  onBeforeNavigate?: () => void,
): () => void {
  const unsubCore = getCoreClient().subscribe<UiNavigatePayload>(
    UI_NAVIGATE_TOPIC,
    (event) => {
      const payload = event.payload;
      if (!payload?.target) return;
      onBeforeNavigate?.();
      void navigateToTarget(payload.target, {
        focusWindow: payload.source !== "ui",
        closeOverlays: true,
      });
    },
  );

  let shellActive = true;
  const unlistenShellPromise = isTauriEnvironment()
    ? listen<string>("deeplink:open", (event) => {
        if (!shellActive || !event.payload) return;
        void dispatchDeepLinkUri(event.payload, "shell");
      })
    : null;

  return () => {
    shellActive = false;
    unsubCore();
    if (unlistenShellPromise) {
      void unlistenShellPromise.then((unlisten) => unlisten());
    }
  };
}
