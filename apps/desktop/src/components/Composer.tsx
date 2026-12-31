import { copyText } from "../lib/clipboard.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import {
  ArrowUp,
  Eye,
  EyeOff,
  MessageSquareQuote,
  MoreHorizontal,
  Square,
  TextQuote,
  Users,
  X,
  Zap,
} from "lucide-react";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "../store/toast-store.ts";
import { promptWithReferences } from "../lib/referenced-sessions-hydrate.ts";
import { formatQuotedPrompt } from "../lib/quotes.ts";
import { sendOptions } from "../lib/send-options.ts";
import { sendToNewThread, useNewThreadSendStore } from "../lib/send-to-new-thread.ts";
import { SendOptionsMenu } from "./composer/SendOptionsMenu.tsx";
import {
  APPROVAL_BLOCKING_OVERLAY_SELECTOR,
  approvalRequiresClick,
  hasUnsentDraft,
  resolveApprovalShortcut,
} from "../lib/approval-display.ts";
import {
  extractFileUriListPaths,
  extractPastedImagePathCandidates,
  isLikelyImagePath,
  loadImageSrc,
  readNativeClipboardFiles,
  releaseImagePreviewUrl,
  resolveAttachmentPaths,
  saveClipboardImageBlob,
  toUserImageAttachment,
} from "../lib/attachment-client.ts";
import {
  CAPABILITIES_CHANGED_EVENT,
  fetchCapabilitySummary,
  requestOpenSkill,
  type CapabilitySummaryView,
} from "../lib/capabilities-client.ts";
import { cn } from "../lib/cn.ts";
import { primeSlashCommandCatalog } from "../lib/slash-command-catalog.ts";
import { isRemoteShell } from "../lib/core-client.ts";
import {
  extractLastCodeBlock,
  extractLastShellCommand,
  getNextThinkingLevel,
  matchesKeybindingString,
  parseComposerPrefixCommand,
} from "../lib/composer-prefixes.ts";
import { dispatchUserShellRun } from "../lib/user-shell-client.ts";
import {
  buildSessionDeepLinkUri,
  dispatchDeepLinkUri,
  requestScrollToBottom,
} from "../lib/app-navigator.ts";
import {
  onComposerAttachPathsRequest,
  onComposerDraftRequest,
  onComposerFocusRequest,
} from "../lib/composer-focus.ts";
import { createDoubleEsc, DOUBLE_ESC_MS } from "../lib/double-esc.ts";
import { requestRewindPicker } from "../lib/rewind-picker.ts";
import { sessionSupportsRewind } from "../store/session/turn-actions.ts";
import { requestOpenDiff, requestOpenFile } from "../lib/diff-parser.ts";
import { useIsCoarsePointer, useLayoutMode } from "../lib/layout-mode.ts";
import { useRetryCountdown } from "../lib/use-retry-countdown.ts";
import { isPendingAsk } from "../lib/pending-decisions.ts";
import { usePendingDecisions } from "../store/pending-decisions-store.ts";
import { fetchWorkspaceFiles } from "../lib/worktree-client.ts";
import { formatKeybindingDisplay, matchesKeybindingEvent } from "../lib/keybindings.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import { useEffectiveActiveProject, useIsSecretaryView } from "../store/effective-project.ts";
import { useProjectSettingsStore } from "../store/project-settings-store.ts";
import {
  draftScopeFor,
  migrateLegacyExtras,
  nextAttachmentId,
  readComposerDraft,
  reviveDraft,
  saveComposerDraft,
  toComposerAttachments,
  updateDraft,
  useDraftList,
} from "../lib/composer-drafts.ts";
import {
  needsTrailingSpace,
  replacesAddedSpace,
  useWordCompletion,
} from "../lib/word-completion.ts";
import {
  onComposerSessionReferenceRequest,
  subscribeSessionDragPreview,
  type ActiveSessionDragPreview,
} from "../lib/session-drag.ts";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { recordDebug } from "../store/debug-log-store.ts";
const AddMcpDialog = lazy(() =>
  import("./AddMcpDialog.tsx").then((m) => ({ default: m.AddMcpDialog })),
);
import { BranchChip } from "./BranchChip.tsx";
import { useWorktreeMode } from "./use-worktree-mode.ts";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { StatusLine } from "./StatusLine.tsx";
import { ComposerAddMenu } from "./composer/ComposerAddMenu.tsx";
import { ComposerAttachmentStrip } from "./composer/ComposerAttachmentStrip.tsx";
import type { ComposerAttachmentItem } from "../lib/draft-items.ts";
import { useAttachmentAvailability } from "./composer/use-attachment-availability.ts";
import {
  ComposerEditor,
  type ComposerEditorHandle,
} from "./composer/ComposerEditor.tsx";
import type {
  PathCompletionItem,
  PathCompletionResult,
  PromptHistoryEntry,
  SlashCommandEntry,
} from "@mira/ui-api";
import {
  buildTriggerSuggestions,
  ComposerTriggerMenu,
  parseCompactSlashCommand,
  parseMoveSlashCommand,
  parseShakeSlashCommand,
  type MentionableSession,
  type MentionBrowseScope,
  type TriggerSuggestion,
} from "./composer/ComposerTriggerMenu.tsx";
import { QueuedPromptsBar } from "./composer/QueuedPromptsBar.tsx";
import { RunningStatusBar } from "./composer/RunningStatusBar.tsx";
import { ComposerFigure } from "./skin/SkinFigure.tsx";
import { activityOf } from "../lib/skin-figure-state.ts";
import { isAgentEffectivelyActive, useAgentHubStore } from "../store/agent-hub-store.ts";
import { noteMessageSent } from "../store/skin-presence-store.ts";
import { TeamModeSuggestionBar } from "./composer/TeamModeSuggestionBar.tsx";
import { PlanSuggestionBar } from "./composer/PlanSuggestionBar.tsx";
const PlanDock = lazy(() =>
  import("./composer/PlanDock.tsx").then((m) => ({ default: m.PlanDock })),
);
import { BtwNotesPanel, type BtwNoteItem } from "./composer/BtwNotesPanel.tsx";
import { ComposerTopBanners } from "./composer/ComposerTopBanners.tsx";
import { TodoBar } from "./composer/TodoBar.tsx";
import { isSessionWorking } from "../lib/session-status.ts";
import type { ThinkingLevel, ToolProgressTodoItem } from "@mira/runtime-api";
import {
  cycleReasoningLevel,
  getEffectiveReasoningLevels,
  resolveDefaultReasoningLevel,
} from "./models/model-display.ts";
import { readReasoningLevelMap } from "./models/picker/storage.ts";
import {
  applyTokenReplacement,
  detectComposerTrigger,
  extractWorkspaceFolders,
  findComposerInlineTokens,
  formatWorkspaceRef,
  insertAtCursor,
  isTriggerOnCommittedToken,
  type ComposerInlineToken,
} from "./composer/composer-tokens.ts";
import { PrivacyUnsupportedBadge } from "./composer/PrivacyUnsupportedBadge.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { PermissionPicker } from "./PermissionPicker.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import { ThinkingEffortPicker } from "./ThinkingEffortPicker.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Switch } from "./ui/switch.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

const EMPTY_QUEUED: readonly import("../store/session-store.ts").QueuedPromptItem[] = [];
const EMPTY_MENTION_SESSIONS: readonly SessionSummary[] = [];
const EMPTY_SESSION_TITLES: Record<string, string> = {};

export const Composer = memo(function Composer() {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const cwd = useSessionStore((s) => s.cwd);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeProject = useEffectiveActiveProject();
  const draftScopeKey = draftScopeFor(
    activeSessionId && !isDraftSessionId(activeSessionId) ? activeSessionId : null,
    activeProject?.path ?? cwd,
  );
  const draftScopeRef = useRef(draftScopeKey);
  const [attachments, setAttachments] = useDraftList(draftScopeKey, "attachments");
  const [referencedSessions, setReferencedSessions] = useDraftList(
    draftScopeKey,
    "references",
  );
  const [quotes, setQuotes] = useDraftList(draftScopeKey, "quotes");
  const [sessionDragPreview, setSessionDragPreview] =
    useState<ActiveSessionDragPreview | null>(null);
  const [cursorPos, setCursorPos] = useState(0);
  const [composing, setComposing] = useState(false);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(
    null,
  );
  const [triggerIndex, setTriggerIndex] = useState(0);
  const [browseScope, setBrowseScope] = useState<MentionBrowseScope | null>(
    null,
  );
  const [addMcpOpen, setAddMcpOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // Responsive: compact keeps add + model in the tray, the rest moves into "More".
  const compactTray = useLayoutMode() === "compact";
  const coarsePointer = useIsCoarsePointer();
  // Soft keyboard (touch / phone width): the composer sits on top of it via `--keyboard-inset`.
  const keyboardAdaptive = compactTray || coarsePointer;
  const [trayMoreOpen, setTrayMoreOpen] = useState(false);
  const [summary, setSummary] = useState<CapabilitySummaryView | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<readonly string[]>([]);
  const [coreSlashCommands, setCoreSlashCommands] = useState<
    readonly SlashCommandEntry[]
  >([]);
  const [movePathItems, setMovePathItems] = useState<
    readonly PathCompletionItem[] | undefined
  >(undefined);
  const [historyEntries, setHistoryEntries] = useState<
    readonly PromptHistoryEntry[]
  >([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const historyDraftBackupRef = useRef<string>("");
  const [btwNotes, setBtwNotes] = useState<readonly BtwNoteItem[]>([]);
  const [prefixConfig, setPrefixConfig] = useState<{
    readonly btwPrefix: string;
    readonly shellPrefix: boolean;
    readonly pythonPrefix: boolean;
    readonly cycleEffortBinding: string;
  }>({
    btwPrefix: "?",
    shellPrefix: !isRemoteShell(),
    pythonPrefix: !isRemoteShell(),
    cycleEffortBinding: "Shift+Tab",
  });
  const loadedFilesCwdRef = useRef<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ComposerEditorHandle>(null);

  useEffect(() => migrateLegacyExtras(draftScopeRef.current), []);

  useEffect(
    () =>
      onComposerFocusRequest(() => {
        requestAnimationFrame(() => editorRef.current?.focus());
      }),
    [],
  );

  useEffect(() => subscribeSessionDragPreview(setSessionDragPreview), []);

  useEffect(
    () =>
      onComposerSessionReferenceRequest((ref) => {
        updateDraft(draftScopeRef.current, "references", (prev) =>
          prev.some((x) => x.sessionId === ref.sessionId)
            ? prev
            : [...prev, ref],
        );
        requestAnimationFrame(() => editorRef.current?.focus());
      }),
    [],
  );

  useEffect(
    () =>
      onComposerDraftRequest((incoming, draftAttachments, options) => {
        externalDraftAppliedRef.current = true;
        const current = textRef.current;
        const draft =
          options?.append && current.trim()
            ? `${current.replace(/\s+$/, "")}\n\n${incoming}`
            : options?.prepend
              ? [incoming, current].filter((part) => part.trim()).join("\n\n")
              : incoming;
        setText(draft);
        setCursorPos(draft.length);
        saveComposerDraft(draftScopeRef.current, draft);
        setDismissedTriggerKey(null);
        const restored = toComposerAttachments(draftAttachments);
        updateDraft(draftScopeRef.current, "attachments", (prev) =>
          options?.append
            ? [...prev, ...restored]
            : options?.prepend
              ? [...restored, ...prev]
              : restored,
        );
        requestAnimationFrame(() => {
          const el = editorRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(draft.length, draft.length);
          }
        });
      }),
    [],
  );

  const connectionState = useSessionStore((s) => s.connectionState);
  const connectionError = useSessionStore((s) => s.connectionError);
  const connect = useSessionStore((s) => s.connect);
  const connected = connectionState === "connected";

  useEffect(() => {
    if (!connected) return;
    const client = getCoreClient();
    let cancelled = false;
    const loadPrefixConfig = async () => {
      try {
        const [btwRes, shellRes, pyRes, keyRes] = await Promise.all([
          client
            .query<{ key: string }, { value?: unknown }>({
              name: "config.get",
              params: { key: "session.btw.prefix" },
            })
            .catch(() => null),
          client
            .query<{ key: string }, { value?: unknown }>({
              name: "config.get",
              params: { key: "composer.shellPrefix" },
            })
            .catch(() => null),
          client
            .query<{ key: string }, { value?: unknown }>({
              name: "config.get",
              params: { key: "composer.pythonPrefix" },
            })
            .catch(() => null),
          client
            .query<{ key: string }, { value?: unknown }>({
              name: "config.get",
              params: { key: "keybindings.cycleEffort" },
            })
            .catch(() => null),
        ]);
        if (cancelled) return;
        setPrefixConfig({
          btwPrefix:
            typeof btwRes?.value === "string" && btwRes.value.trim()
              ? btwRes.value.trim()
              : "?",
          // Host shell / Python runs are denied over the remote scope.
          shellPrefix:
            !isRemoteShell() &&
            (typeof shellRes?.value === "boolean" ? shellRes.value : true),
          pythonPrefix:
            !isRemoteShell() &&
            (typeof pyRes?.value === "boolean" ? pyRes.value : true),
          cycleEffortBinding:
            typeof keyRes?.value === "string" && keyRes.value.trim()
              ? keyRes.value.trim()
              : "Shift+Tab",
        });
      } catch {
        // Keep defaults
      }
    };
    void loadPrefixConfig();
    const prefixKeys = new Set([
      "session.btw.prefix",
      "composer.shellPrefix",
      "composer.pythonPrefix",
      "keybindings.cycleEffort",
    ]);
    const unsub = client.subscribe("config.updated", (ev) => {
      const payload = ev?.payload as { key?: string } | undefined;
      if (!payload?.key || prefixKeys.has(payload.key)) {
        void loadPrefixConfig();
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [connected]);
  const isRunning = useSessionStore((s) => {
    if (s.submitting) return true;
    const activeId = s.activeSessionId;
    if (!activeId) return false;
    if (s.sessionsById[activeId]?.status === "running") {
      return true;
    }
    const msgs = s.messagesBySession[activeId];
    if (!msgs || msgs.length === 0) return false;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.role === "assistant") {
        if (m.status === "streaming") return true;
        if (!m.compaction && !m.modelFallback) return false;
      }
    }
    return false;
  });
  const lastTurnFailed = useSessionStore((s) => {
    const msgs = s.activeSessionId ? s.messagesBySession[s.activeSessionId] : undefined;
    const last = msgs?.[msgs.length - 1];
    return last?.role === "assistant" && last.status === "error";
  });
  const completedAnswerId = useSessionStore((s) => {
    const msgs = s.activeSessionId ? s.messagesBySession[s.activeSessionId] : undefined;
    const last = msgs?.[msgs.length - 1];
    return last?.role === "assistant" && last.status === "done" ? last.id : undefined;
  });
  const isWaitingAgents = useSessionStore((s) =>
    s.activeSessionId
      ? s.sessionsById[s.activeSessionId]?.activity?.state === "waiting_agents"
      : false,
  );
  const hasActiveTeammates = useAgentHubStore((s) =>
    activeSessionId
      ? (s.agentsByParent[activeSessionId]?.some(isAgentEffectivelyActive) ?? false)
      : false,
  );
  const turnActivity = useSessionStore((s) =>
    activityOf(s.activeSessionId ? s.messagesBySession[s.activeSessionId] : undefined),
  );
  const activePendingApproval = useSessionStore((s) => {
    const activeId = s.activeSessionId;
    if (!activeId) return undefined;
    return s.approvalsBySession[activeId]?.find((a) => a.status === "pending");
  });
  const hasActivePendingApproval = Boolean(activePendingApproval);
  const respondApproval = useSessionStore((s) => s.respondApproval);
  const settingsOpen = useSettingsStore((s) => s.settingsOpen);
  const isEmpty = useSessionStore((s) => {
    if (!s.activeSessionId) return true;
    if (s.loadingHistoryBySession[s.activeSessionId]) return false;
    const hasMessages = s.hasMessagesBySession[s.activeSessionId];
    if (hasMessages !== undefined) return !hasMessages;
    return (s.messagesBySession[s.activeSessionId]?.length ?? 0) === 0;
  });
  // The approval card docked above; `compact` only shows a summary, so no blind shortcuts there.
  const dockedDecision = usePendingDecisions("task", activeSessionId)[0];
  const dockedApproval =
    !compactTray && dockedDecision && !isPendingAsk(dockedDecision) ? dockedDecision : undefined;
  const runtimes = useSessionStore((s) => s.runtimes);
  const globalCapabilities = useSessionStore((s) => s.capabilities);

  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined,
  );
  const isWorking =
    isRunning || (activeSession !== undefined && isSessionWorking(activeSession));
  const activeGhostSuggestion =
    connected &&
    !isRunning &&
    text.length === 0 &&
    attachments.length === 0 &&
    quotes.length === 0 &&
    !composing &&
    activeSession?.promptSuggestion?.text?.trim()
      ? activeSession.promptSuggestion.text.trim()
      : undefined;

  const clearActiveGhostSuggestion = useCallback(() => {
    if (!activeSessionId || isDraftSessionId(activeSessionId)) return;
    useSessionStore.setState((s) => ({
      sessions: s.sessions.map((item) =>
        item.id === activeSessionId
          ? { ...item, promptSuggestion: undefined }
          : item,
      ),
    }));
    void getCoreClient()
      .dispatch({
        name: "session.suggest",
        payload: { sessionId: activeSessionId, clear: true },
      })
      .catch(() => {});
  }, [activeSessionId]);
  const sessionRuntimeEntry =
    activeSession?.runtimeId && runtimes.length > 0
      ? runtimes.find((r) => r.id === activeSession.runtimeId)
      : undefined;
  const sessionRuntimeUnavailableReason =
    activeSession?.runtimeId &&
    runtimes.length > 0 &&
    sessionRuntimeEntry?.state !== "ready" &&
    sessionRuntimeEntry?.state !== "outdated"
      ? (sessionRuntimeEntry?.unavailableReason ??
        t("composer.runtimeUnavailable", { runtime: activeSession.runtimeId }))
      : null;
  const sessionRuntimeAvailable = !sessionRuntimeUnavailableReason;
  const sessionCapabilities =
    sessionRuntimeEntry?.capabilities ?? globalCapabilities;
  const supportsSteer = sessionCapabilities?.steer ?? true;
  const supportsAddToTurn = sessionCapabilities?.addToTurn === true;
  const supportsAddToTurnAttachments =
    sessionCapabilities?.addToTurnAttachments === true;
  const projects = useProjectsStore((s) => s.projects);
  const isSecretaryView = useIsSecretaryView();
  // A new thread leaves the secretary view, so it returns to the sidebar's own selection.
  const selectedProjectPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path,
  );
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const startNewThread = useSessionStore((s) => s.startNewThread);
  const pendingTeamMode = useSessionStore((s) => s.pendingTeamMode);
  const setPendingTeamMode = useSessionStore((s) => s.setPendingTeamMode);
  const [projectDefaultTeamMode, setProjectDefaultTeamMode] = useState(false);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const queuePrompt = useSessionStore((s) => s.queuePrompt);

  const worktreeMode = useWorktreeMode(activeProject?.path ?? cwd);
  const toggleWorktreeRef = useRef<() => void>(() => {});
  toggleWorktreeRef.current = () => {
    if (worktreeMode.lockedHint) {
      toast.message(t(worktreeMode.lockedHint));
      return;
    }
    void worktreeMode.setEnabled(!worktreeMode.enabled).catch((err: unknown) => {
      toast.error(formatUserError(err, t) || t("branchChip.worktreeError"));
    });
  };

  const textRef = useRef(text);
  textRef.current = text;
  const externalDraftAppliedRef = useRef(false);

  // Restore per-session composer draft on mount and whenever switching threads.
  useEffect(() => {
    const prevKey = draftScopeRef.current;
    if (prevKey !== draftScopeKey) {
      saveComposerDraft(prevKey, textRef.current);
      draftScopeRef.current = draftScopeKey;
    }
    reviveDraft(draftScopeKey);
    if (externalDraftAppliedRef.current) {
      externalDraftAppliedRef.current = false;
      saveComposerDraft(draftScopeKey, textRef.current);
      return;
    }
    const saved = readComposerDraft(draftScopeKey);
    setText(saved);
    setCursorPos(saved.length);
  }, [draftScopeKey]);

  // Debounce-persist composer draft so force-quitting never loses unsent text.
  useEffect(() => {
    const timer = setTimeout(() => {
      saveComposerDraft(draftScopeKey, text);
    }, 250);
    return () => clearTimeout(timer);
  }, [draftScopeKey, text]);
  const steerPrompt = useSessionStore((s) => s.steerPrompt);
  const addToTurnPrompt = useSessionStore((s) => s.addToTurnPrompt);
  const dequeuePrompt = useSessionStore((s) => s.dequeuePrompt);
  const compactActiveSession = useSessionStore((s) => s.compactActiveSession);
  const shakeActiveSession = useSessionStore((s) => s.shakeActiveSession);
  const continueActiveSession = useSessionStore((s) => s.continueActiveSession);
  const supportsContextShake = useMemo(() => {
    const rtId = activeSession?.runtimeId;
    if (rtId) {
      const match = runtimes.find((r) => r.id === rtId);
      if (match) return Boolean(match.capabilities.contextShake);
    }
    return Boolean(globalCapabilities?.contextShake);
  }, [activeSession?.runtimeId, runtimes, globalCapabilities]);
  const queuedPrompts = useSessionStore((s) => {
    const activeId = s.activeSessionId;
    if (!activeId) return EMPTY_QUEUED;
    return s.queuedPromptsBySession[activeId] ?? EMPTY_QUEUED;
  });
  const abortActive = useSessionStore((s) => s.abortActive);
  const abortOrRetract = useSessionStore((s) => s.abortOrRetract);
  const activeSupportsRewind = useSessionStore((s) =>
    s.activeSessionId ? sessionSupportsRewind(s, s.activeSessionId) : false,
  );
  // Esc Esc: the first press shows a hint; the second stops the turn, or opens the rewind picker when idle.
  const [escHint, setEscHint] = useState<"interrupt" | "rewind" | "unsupported" | null>(null);
  const [doubleEsc] = useState(createDoubleEsc);
  useEffect(() => {
    if (!escHint) return;
    const timer = window.setTimeout(() => setEscHint(null), DOUBLE_ESC_MS);
    return () => window.clearTimeout(timer);
  }, [escHint]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a hint is stale once the turn or thread changes.
  useEffect(() => {
    setEscHint(null);
    doubleEsc.reset();
  }, [isRunning, activeSessionId, doubleEsc]);
  const [todoItems, setTodoItems] = useState<readonly ToolProgressTodoItem[]>([]);
  const [todoLiveSeq, setTodoLiveSeq] = useState(0);
  const [promptSubmitSeq, setPromptSubmitSeq] = useState(0);

  useEffect(() => {
    setTodoLiveSeq(0);
    if (!activeSessionId || connectionState !== "connected") {
      setTodoItems([]);
      return;
    }
    let cancelled = false;
    const client = getCoreClient();
    void client
      .query<{ sessionId: string }, { items?: ToolProgressTodoItem[] }>({
        name: "session.todo",
        params: { sessionId: activeSessionId },
      })
      .then((res) => {
        if (!cancelled) {
          setTodoItems(Array.isArray(res?.items) ? res.items : []);
        }
      })
      .catch(() => {
        if (!cancelled) setTodoItems([]);
      });
    const unsub = client.subscribe<{
      sessionId?: string;
      items?: ToolProgressTodoItem[];
    }>("session.todo.updated", (ev) => {
      if (ev.payload?.sessionId === activeSessionId) {
        setTodoItems(Array.isArray(ev.payload.items) ? ev.payload.items : []);
        setTodoLiveSeq((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [activeSessionId, connectionState]);
  const submitting = useSessionStore((s) => s.submitting);

  const systemPrompt = useSettingsStore((s) => s.systemPrompt);
  const customWsUrl = useSettingsStore((s) => s.customWsUrl);
  const openProjectSettings = useProjectSettingsStore(
    (s) => s.openProjectSettings,
  );

  const cwdName =
    activeProject?.name ??
    (cwd === "."
      ? t("composer.currentDir")
      : (cwd.split("/").filter(Boolean).pop() ?? cwd));
  const cwdPath = activeProject?.path ?? cwd;
  useAttachmentAvailability(draftScopeKey, cwdPath, connected);

  useEffect(() => {
    if (!isEmpty || !connected || !cwdPath || cwdPath === ".") {
      setProjectDefaultTeamMode(false);
      return;
    }
    let cancelled = false;
    void getCoreClient()
      .query<Record<string, unknown>, { readonly mode?: "on" | "off" }>({
        name: "team.mode.get",
        params: { scope: "project", cwd: cwdPath },
      })
      .then((res) => {
        if (!cancelled) {
          setProjectDefaultTeamMode(res?.mode === "on");
        }
      })
      .catch(() => {
        if (!cancelled) setProjectDefaultTeamMode(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isEmpty, connected, cwdPath]);

  const effectivePendingTeamMode = pendingTeamMode ?? projectDefaultTeamMode;

  const reloadCapabilities = useCallback(async () => {
    if (!connected) return;
    try {
      const scoped = cwdPath && cwdPath !== "." ? cwdPath : undefined;
      setSummary(await fetchCapabilitySummary(scoped));
    } catch {
      // Ignore transient query failure.
    }
  }, [connected, cwdPath]);

  useEffect(() => {
    void reloadCapabilities();
  }, [reloadCapabilities]);

  useEffect(() => {
    const handler = () => void reloadCapabilities();
    window.addEventListener(CAPABILITIES_CHANGED_EVENT, handler);
    return () => window.removeEventListener(CAPABILITIES_CHANGED_EVENT, handler);
  }, [reloadCapabilities]);

  // Preload workspace file index when workspace changes so `@` / `#` mentions open in 0ms.
  const ensureWorkspaceFiles = useCallback(async () => {
    if (!cwdPath || cwdPath === ".") {
      setWorkspaceFiles([]);
      loadedFilesCwdRef.current = null;
      return;
    }
    if (loadedFilesCwdRef.current === cwdPath) return;
    try {
      const files = await fetchWorkspaceFiles(cwdPath);
      loadedFilesCwdRef.current = cwdPath;
      setWorkspaceFiles(files);
    } catch {
      // Leave loadedFilesCwdRef unset so next trigger retries.
    }
  }, [cwdPath]);

  useEffect(() => {
    loadedFilesCwdRef.current = null;
    if (connected) {
      void ensureWorkspaceFiles();
    }
  }, [connected, cwdPath, ensureWorkspaceFiles]);

  const refreshCoreSlashCommands = useCallback(() => {
    if (!connected) return;
    void getCoreClient()
      .query<{ kind: "slash"; cwd?: string }, SlashCommandEntry[]>({
        name: "commands.list",
        params: { kind: "slash", ...(cwdPath ? { cwd: cwdPath } : {}) },
      })
      .then((list) => {
        if (Array.isArray(list)) {
          setCoreSlashCommands(list);
          primeSlashCommandCatalog(cwdPath, list);
        }
      })
      .catch(() => {});
  }, [connected, cwdPath]);

  useEffect(() => {
    refreshCoreSlashCommands();
  }, [refreshCoreSlashCommands]);

  const refreshPromptHistory = useCallback(() => {
    if (!connected) return;
    void getCoreClient()
      .query<{ cwd?: string; limit: number }, PromptHistoryEntry[]>({
        name: "prompt.history.search",
        params: { ...(cwdPath ? { cwd: cwdPath } : {}), limit: 100 },
      })
      .then((list) => {
        if (Array.isArray(list)) {
          setHistoryEntries(list);
        }
      })
      .catch(() => {});
  }, [connected, cwdPath]);

  useEffect(() => {
    refreshPromptHistory();
  }, [refreshPromptHistory]);

  // E6: `/move <path>` directory completion (no sibling popup when input is an exact existing dir)
  const moveTriggerMatch = useMemo(() => {
    if (composing) return null;
    if (!text.startsWith("/move ")) return null;
    if (cursorPos < "/move ".length) return null;
    const rawPath = text.slice("/move ".length, cursorPos);
    if (rawPath.includes("\n")) return null;
    return {
      kind: "action" as const,
      marker: "/" as const,
      query: rawPath,
      replaceStart: 0,
      replaceEnd: cursorPos,
    };
  }, [composing, text, cursorPos]);

  useEffect(() => {
    if (!moveTriggerMatch || !connected) {
      setMovePathItems(undefined);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void getCoreClient()
        .query<{ path: string; cwd?: string }, PathCompletionResult>({
          name: "workspace.completePath",
          params: {
            path: moveTriggerMatch.query,
            ...(cwdPath ? { cwd: cwdPath } : {}),
          },
        })
        .then((res) => {
          if (cancelled) return;
          if (!res || res.exactMatch || !Array.isArray(res.items)) {
            setMovePathItems([]);
          } else {
            setMovePathItems(res.items);
          }
        })
        .catch(() => {
          if (!cancelled) setMovePathItems([]);
        });
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [moveTriggerMatch, connected, cwdPath]);

  const committedTokensRef = useRef<readonly ComposerInlineToken[]>([]);

  const rawTrigger = useMemo(() => {
    if (composing) return null;
    if (moveTriggerMatch) return moveTriggerMatch;
    const detected = detectComposerTrigger(text, cursorPos);
    if (isTriggerOnCommittedToken(text, detected, committedTokensRef.current)) {
      return null;
    }
    return detected;
  }, [composing, moveTriggerMatch, text, cursorPos]);
  const triggerKey = rawTrigger
    ? `${rawTrigger.marker}:${rawTrigger.replaceStart}`
    : null;
  const activeTrigger =
    rawTrigger && triggerKey !== dismissedTriggerKey ? rawTrigger : null;

  /** Text and caret right after an accepted word got a space, until the next key. */
  const addedSpaceRef = useRef<{ readonly text: string; readonly caret: number } | null>(null);
  const wordCompletion = useWordCompletion(
    text,
    cursorPos,
    connected && !composing && !activeTrigger,
  );

  useEffect(() => {
    setTriggerIndex(0);
  }, [activeTrigger?.marker, activeTrigger?.query, browseScope]);

  useEffect(() => {
    if (activeTrigger?.kind !== "mention") {
      setBrowseScope(null);
    }
  }, [activeTrigger]);

  useEffect(() => {
    if (activeTrigger?.kind === "mention" && connected) {
      void ensureWorkspaceFiles();
    }
  }, [activeTrigger?.kind, connected, ensureWorkspaceFiles]);

  // Dismiss floating trigger menu when clicking outside the composer container.
  useEffect(() => {
    if (!activeTrigger || !triggerKey) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setDismissedTriggerKey(triggerKey);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [activeTrigger, triggerKey]);

  const [ftsMentionSessions, setFtsMentionSessions] = useState<
    readonly SessionSummary[] | null
  >(null);

  const mentionSearchQuery =
    activeTrigger?.kind === "mention" ? activeTrigger.query.trim() : "";

  useEffect(() => {
    const shouldSearch =
      connected &&
      activeTrigger?.kind === "mention" &&
      mentionSearchQuery.length > 0 &&
      (browseScope === "conversations" || mentionSearchQuery.length >= 2);
    if (!shouldSearch) {
      setFtsMentionSessions(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void getCoreClient()
        .query<
          { search: string; includeArchived: boolean; limit: number },
          SessionSummary[]
        >({
          name: "session.list",
          params: {
            search: mentionSearchQuery,
            includeArchived: true,
            limit: 20,
          },
        })
        .then((res) => {
          if (!cancelled) {
            setFtsMentionSessions(Array.isArray(res) ? res : []);
          }
        })
        .catch(() => {
          if (!cancelled) setFtsMentionSessions(null);
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connected, activeTrigger?.kind, browseScope, mentionSearchQuery]);

  const isMentionTriggerActive = activeTrigger?.kind === "mention";
  const sessions = useSessionStore((s) =>
    isMentionTriggerActive ? s.sessions : EMPTY_MENTION_SESSIONS,
  );
  const sessionTitles = useSessionStore((s) =>
    isMentionTriggerActive ? s.sessionTitles : EMPTY_SESSION_TITLES,
  );
  const mentionableSessions = useMemo<readonly MentionableSession[]>(() => {
    if (!isMentionTriggerActive) {
      return [];
    }
    const projectNameByPath = new Map<string, string>();
    for (const p of projects) {
      projectNameByPath.set(pathKey(p.path), p.name);
    }
    const activeProjNorm = activeProject
      ? pathKey(activeProject.path)
      : null;

    const ftsSnippetById = new Map<string, string | undefined>();
    const ftsOrderById = new Map<string, number>();
    const mergedById = new Map<string, SessionSummary>();
    for (const s of sessions) {
      mergedById.set(s.id, s);
    }
    if (ftsMentionSessions) {
      ftsMentionSessions.forEach((hit, idx) => {
        ftsOrderById.set(hit.id, idx);
        ftsSnippetById.set(hit.id, hit.searchSnippet);
        if (!mergedById.has(hit.id)) {
          mergedById.set(hit.id, hit);
        }
      });
    }

    return [...mergedById.values()]
      .filter((s) => {
        if (s.id === activeSessionId || s.parentSessionId || s.status === "disposed") {
          return false;
        }
        const title = (sessionTitles[s.id] ?? s.title ?? "").trim();
        return title.length > 0 || ftsOrderById.has(s.id);
      })
      .sort((a, b) => {
        const aFts = ftsOrderById.get(a.id);
        const bFts = ftsOrderById.get(b.id);
        if (aFts !== undefined || bFts !== undefined) {
          if (aFts !== undefined && bFts === undefined) return -1;
          if (aFts === undefined && bFts !== undefined) return 1;
          if (aFts !== bFts) return (aFts ?? 0) - (bFts ?? 0);
        }
        const aSameProj =
          activeProjNorm !== null &&
          pathKey(a.projectCwd ?? a.cwd) === activeProjNorm;
        const bSameProj =
          activeProjNorm !== null &&
          pathKey(b.projectCwd ?? b.cwd) === activeProjNorm;
        if (aSameProj !== bSameProj) return Number(bSameProj) - Number(aSameProj);
        if (Boolean(a.archived) !== Boolean(b.archived)) {
          return Number(Boolean(a.archived)) - Number(Boolean(b.archived));
        }
        const aTime = a.lastActiveAt ?? a.archivedAt ?? a.createdAt;
        const bTime = b.lastActiveAt ?? b.archivedAt ?? b.createdAt;
        return bTime - aTime;
      })
      .map((s) => {
        const projPath = s.projectCwd ?? s.cwd;
        const resolvedTitle =
          (sessionTitles[s.id] ?? s.title ?? "").trim() || s.id.slice(0, 8);
        const snippet = ftsSnippetById.get(s.id);
        return {
          sessionId: s.id,
          title: resolvedTitle,
          cwd: s.cwd,
          projectName: projectNameByPath.get(pathKey(projPath)),
          archived: Boolean(s.archived),
          ...(snippet ? { searchSnippet: snippet } : {}),
        };
      });
  }, [
    isMentionTriggerActive,
    sessions,
    sessionTitles,
    activeSessionId,
    projects,
    activeProject,
    ftsMentionSessions,
  ]);

  const suggestions = useMemo(
    () =>
      buildTriggerSuggestions({
        trigger: activeTrigger,
        browseScope,
        workspaceFiles,
        sessions: mentionableSessions,
        summary,
        coreSlashCommands,
        movePathItems: moveTriggerMatch ? (movePathItems ?? []) : undefined,
        onConfigureRules: activeProject
          ? () =>
              openProjectSettings(
                {
                  projectName: activeProject.name,
                  projectPath: activeProject.path,
                },
                "instructions",
              )
          : undefined,
        slashActions: {
          onNewThread: () => startNewThread(selectedProjectPath),
          onOpenDiff: () => requestOpenDiff(),
          onToggleWorktree: () => toggleWorktreeRef.current(),
          onTogglePlan: () => {
            const sid = activeSession?.id;
            if (!sid || isDraftSessionId(sid)) return;
            const currentlyOn =
              activeSession?.planState === "planning" ||
              activeSession?.planState === "awaiting_approval";
            void getCoreClient()
              .dispatch({
                name: currentlyOn ? "session.plan.off" : "session.plan.on",
                payload: { sessionId: sid },
              })
              .catch(() => {});
          },
          ...(supportsContextShake
            ? { onShake: (target: "all" | "images") => void shakeActiveSession(target) }
            : {}),
          onStartWork: activeProject?.path
            ? () => {
                void getCoreClient()
                  .dispatch<{ cwd: string }, { sessionId?: string }>({
                    name: "commands.startWork",
                    payload: { cwd: activeProject.path },
                  })
                  .then(() => refreshCoreSlashCommands())
                  .catch(() => {});
              }
            : undefined,
          onRecordUsage: (name: string) => {
            void getCoreClient()
              .dispatch({ name: "commands.recordUsage", payload: { name } })
              .then(() => refreshCoreSlashCommands())
              .catch(() => {});
          },
          onOpenSettingsTab: (tab) => openSettings(tab),
        },
        t,
      }),
    [
      activeTrigger,
      browseScope,
      workspaceFiles,
      mentionableSessions,
      summary,
      coreSlashCommands,
      moveTriggerMatch,
      movePathItems,
      activeProject,
      selectedProjectPath,
      openProjectSettings,
      startNewThread,
      supportsContextShake,
      shakeActiveSession,
      refreshCoreSlashCommands,
      openSettings,
      t,
    ],
  );

  const focusAt = (pos: number) => {
    requestAnimationFrame(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const inlineTokenContext = useMemo(() => {
    const skillNames = new Set((summary?.skills ?? []).map((s) => s.name));
    const filePaths = new Set<string>(workspaceFiles);
    for (const ctx of summary?.contextFiles ?? []) {
      const base = ctx.path.split("/").pop() ?? ctx.path;
      if (base) filePaths.add(base);
    }
    for (const rf of summary?.ruleFiles ?? []) {
      filePaths.add(rf.relativePath);
    }
    const folderPaths = new Set(extractWorkspaceFolders(workspaceFiles));
    const toolNames = new Set<string>();
    for (const srv of summary?.mcpServers ?? []) {
      if (srv.enabled && srv.trustState !== "untrusted") {
        toolNames.add(srv.name);
      }
    }
    const commandNames = new Set(
      coreSlashCommands
        .filter((c) => c.kind !== "skill")
        .map((c) => c.name),
    );
    return {
      skillNames,
      commandNames,
      filePaths,
      folderPaths,
      toolNames,
    };
  }, [summary, workspaceFiles, coreSlashCommands]);

  const inlineTokens = useMemo(
    () => findComposerInlineTokens(text, inlineTokenContext, activeTrigger),
    [text, inlineTokenContext, activeTrigger],
  );

  useLayoutEffect(() => {
    committedTokensRef.current = inlineTokens;
  }, [inlineTokens]);

  const handleTokenClick = useCallback((token: ComposerInlineToken) => {
    if (token.kind === "skill" && token.skillName) {
      requestOpenSkill(token.skillName);
    } else if (token.kind === "file" && token.filePath) {
      requestOpenFile(token.filePath);
    } else if (token.kind === "git") {
      requestOpenDiff();
    }
  }, []);

  const insertToken = useCallback((token: string, withTrailingSpace = true) => {
    setDismissedTriggerKey(null);
    let targetCursor = 0;
    setText((prev) => {
      const sel = editorRef.current?.getSelection();
      const start = Math.min(prev.length, sel?.start ?? prev.length);
      const end = Math.min(prev.length, sel?.end ?? prev.length);
      const { nextText, nextCursor } = insertAtCursor(
        prev,
        start,
        end,
        token,
        withTrailingSpace,
      );
      targetCursor = nextCursor;
      return nextText;
    });
    setCursorPos(targetCursor);
    focusAt(targetCursor);
  }, []);

  const insertPlainTextRange = useCallback(
    (snippet: string, startHint: number, endHint: number) => {
      let targetCursor = 0;
      setText((prev) => {
        const start = Math.max(0, Math.min(prev.length, startHint));
        const end = Math.max(start, Math.min(prev.length, endHint));
        const nextText = `${prev.slice(0, start)}${snippet}${prev.slice(end)}`;
        targetCursor = start + snippet.length;
        return nextText;
      });
      setCursorPos(targetCursor);
      focusAt(targetCursor);
    },
    [],
  );

  /** Adds text to the thread a slow operation started in, wherever the reader is now. */
  const appendToStoredDraft = (scope: string, addition: string) => {
    const saved = readComposerDraft(scope);
    saveComposerDraft(scope, saved.trim() ? `${saved.replace(/\s+$/, "")} ${addition}` : addition);
  };

  const attachResolvedPaths = useCallback(
    async (
      rawPaths: readonly string[],
      options?: {
        readonly fallbackPlainText?: {
          readonly text: string;
          readonly start: number;
          readonly end: number;
        };
        readonly scope?: string;
      },
    ) => {
      if (rawPaths.length === 0) return;
      const scope = options?.scope ?? draftScopeRef.current;
      const insertFallback = (fallback: {
        readonly text: string;
        readonly start: number;
        readonly end: number;
      }) => {
        if (draftScopeRef.current === scope) {
          insertPlainTextRange(fallback.text, fallback.start, fallback.end);
        } else {
          appendToStoredDraft(scope, fallback.text);
        }
      };
      try {
        const resolved = await resolveAttachmentPaths(rawPaths, cwdPath);
        if (options?.fallbackPlainText) {
          const allExistingImages =
            resolved.length === rawPaths.length &&
            resolved.every((x) => x.exists && x.kind === "image");
          if (!allExistingImages) {
            insertFallback(options.fallbackPlainText);
            return;
          }
        }

        const newImages: ComposerAttachmentItem[] = [];
        const fileTokens: string[] = [];

        for (const item of resolved) {
          if (!item.exists) continue;
          if (item.kind === "image") {
            void loadImageSrc(item.path, cwdPath);
            newImages.push({
              id: nextAttachmentId(),
              status: "ready",
              name: item.name,
              path: item.path,
              ...(item.mimeType ? { mimeType: item.mimeType } : {}),
              ...(item.size !== undefined ? { size: item.size } : {}),
            });
          } else if (item.kind === "directory") {
            fileTokens.push(formatWorkspaceRef(item.path, cwdPath, true));
          } else if (item.kind === "file") {
            fileTokens.push(formatWorkspaceRef(item.path, cwdPath, false));
          }
        }

        if (newImages.length > 0) {
          updateDraft(scope, "attachments", (prev) => {
            const existingPaths = new Set(
              prev.map((x) => x.path).filter(Boolean),
            );
            const deduped = newImages.filter(
              (img) => !img.path || !existingPaths.has(img.path),
            );
            return deduped.length > 0 ? [...prev, ...deduped] : prev;
          });
        }
        if (fileTokens.length > 0) {
          if (draftScopeRef.current === scope) {
            insertToken(fileTokens.join(" "), true);
          } else {
            appendToStoredDraft(scope, fileTokens.join(" "));
          }
        }
      } catch {
        if (options?.fallbackPlainText) insertFallback(options.fallbackPlainText);
      }
    },
    [cwdPath, insertPlainTextRange, insertToken],
  );

  useEffect(
    () =>
      onComposerAttachPathsRequest((paths) => {
        void attachResolvedPaths(paths);
      }),
    [attachResolvedPaths],
  );

  const attachClipboardImageFile = useCallback(async (file: File, scope: string) => {
    const id = nextAttachmentId();
    const previewUrl =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined;
    const initialName = file.name?.trim() || "pasted-image.png";
    updateDraft(scope, "attachments", (prev) => [
      ...prev,
      {
        id,
        status: "saving",
        name: initialName,
        ...(file.type ? { mimeType: file.type } : {}),
        ...(file.size > 0 ? { size: file.size } : {}),
        ...(previewUrl ? { previewUrl } : {}),
      },
    ]);

    try {
      const saved = await saveClipboardImageBlob(file, file.name, previewUrl);
      updateDraft(scope, "attachments", (prev) => {
        const duplicate = prev.some(
          (x) => x.id !== id && x.status === "ready" && x.path === saved.path,
        );
        if (duplicate) {
          return prev.filter((x) => x.id !== id);
        }
        return prev.map((x) =>
          x.id === id
            ? {
                ...x,
                status: "ready" as const,
                name: saved.name,
                path: saved.path,
                mimeType: saved.mimeType,
                size: saved.size,
              }
            : x,
        );
      });
    } catch (err: unknown) {
      const msg = formatUserError(err, t);
      updateDraft(scope, "attachments", (prev) =>
        prev.map((x) =>
          x.id === id ? { ...x, status: "error" as const, error: msg } : x,
        ),
      );
    }
  }, []);

  const handlePaste = (
    e: ClipboardEvent,
    selection: { readonly start: number; readonly end: number },
  ): boolean => {
    if (!connected) return false;
    const cd = e.clipboardData;
    if (!cd) return false;

    const selStart = selection.start;
    const selEnd = selection.end;

    // 1. Explicit file:// URI list (browser / Linux / cross-app file drag-copy)
    const uriPaths = extractFileUriListPaths(cd.getData("text/uri-list"));
    if (uriPaths.length > 0) {
      e.preventDefault();
      void attachResolvedPaths(uriPaths);
      return true;
    }

    // 2. Clipboard contains File items (Finder ⌘C file copy OR raw screenshot / web image copy)
    const itemFiles: File[] = [];
    for (const item of Array.from(cd.items ?? [])) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) itemFiles.push(f);
      }
    }
    if (itemFiles.length === 0 && cd.files && cd.files.length > 0) {
      itemFiles.push(...Array.from(cd.files));
    }

    const plainText = cd.getData("text/plain");
    if (itemFiles.length > 0) {
      e.preventDefault();
      const scope = draftScopeRef.current;
      void (async () => {
        // Check macOS NSPasteboard file URLs first so Finder file copies attach the real file
        // rather than Finder's low-res file icon preview.
        const nativePaths = await readNativeClipboardFiles();
        if (nativePaths.length > 0) {
          await attachResolvedPaths(nativePaths, { scope });
          return;
        }
        const imageBlobs = itemFiles.filter((f) => f.type.startsWith("image/"));
        if (imageBlobs.length > 0) {
          await Promise.all(imageBlobs.map((img) => attachClipboardImageFile(img, scope)));
          return;
        }
        if (plainText) {
          if (draftScopeRef.current === scope) {
            insertPlainTextRange(plainText, selStart, selEnd);
          } else {
            appendToStoredDraft(scope, plainText);
          }
        }
      })();
      return true;
    }

    // 3. Plain-text paste: check if user copied one or more local image paths
    const pathCandidates = extractPastedImagePathCandidates(plainText);
    if (pathCandidates) {
      e.preventDefault();
      void attachResolvedPaths(pathCandidates, {
        fallbackPlainText: { text: plainText, start: selStart, end: selEnd },
      });
      return true;
    }
    return false;
  };

  const removeAttachment = useCallback(
    (id: string) => {
      releaseImagePreviewUrl(attachments.find((x) => x.id === id)?.previewUrl);
      setAttachments((prev) => prev.filter((x) => x.id !== id));
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [attachments, setAttachments],
  );

  const selectSuggestion = (item: TriggerSuggestion) => {
    if (!activeTrigger) return;
    if (item.kind === "browse" && item.browseTarget) {
      setBrowseScope(item.browseTarget);
      setTriggerIndex(0);
      requestAnimationFrame(() => editorRef.current?.focus());
      return;
    }
    if (item.kind === "conversation" && item.sessionRef) {
      const ref = item.sessionRef;
      setReferencedSessions((prev) =>
        prev.some((x) => x.sessionId === ref.sessionId) ? prev : [...prev, ref],
      );
      const prefix = text.slice(0, activeTrigger.replaceStart).replace(/\s+$/, "");
      const suffix = text.slice(activeTrigger.replaceEnd);
      const nextText =
        prefix && suffix
          ? `${prefix} ${suffix.trimStart()}`
          : `${prefix}${suffix}`.trimStart();
      setBrowseScope(null);
      setDismissedTriggerKey(null);
      setText(nextText);
      setCursorPos(prefix.length);
      focusAt(prefix.length);
      return;
    }
    if (
      item.kind === "file" &&
      item.insertText?.startsWith("@") &&
      isLikelyImagePath(item.insertText.slice(1))
    ) {
      const prefix = text.slice(0, activeTrigger.replaceStart).replace(/\s+$/, "");
      const suffix = text.slice(activeTrigger.replaceEnd);
      const nextText =
        prefix && suffix
          ? `${prefix} ${suffix.trimStart()}`
          : `${prefix}${suffix}`.trimStart();
      setBrowseScope(null);
      setDismissedTriggerKey(null);
      setText(nextText);
      setCursorPos(prefix.length);
      focusAt(prefix.length);
      void attachResolvedPaths([item.insertText.slice(1)]);
      return;
    }
    if (item.insertText) {
      const { nextText, nextCursor } = applyTokenReplacement(
        text,
        activeTrigger.replaceStart,
        activeTrigger.replaceEnd,
        item.insertText,
      );
      setBrowseScope(null);
      setDismissedTriggerKey(null);
      setText(nextText);
      setCursorPos(nextCursor);
      focusAt(nextCursor);
      return;
    }
    const prefix = text.slice(0, activeTrigger.replaceStart).replace(/\s+$/, "");
    const suffix = text.slice(activeTrigger.replaceEnd);
    const nextText = prefix && suffix ? `${prefix}${suffix}` : `${prefix}${suffix}`.trimStart();
    setBrowseScope(null);
    setDismissedTriggerKey(null);
    setText(nextText);
    setCursorPos(prefix.length);
    item.onExecute?.();
  };

  const readyAttachments = useMemo(
    () => attachments.filter((x) => x.status === "ready" && Boolean(x.path)),
    [attachments],
  );
  const hasSavingAttachments = useMemo(
    () => attachments.some((x) => x.status === "saving"),
    [attachments],
  );

  const hasOutgoingContent =
    text.trim().length > 0 || readyAttachments.length > 0 || quotes.length > 0;
  const canSend =
    connected &&
    sessionRuntimeAvailable &&
    !isRunning &&
    !submitting &&
    !hasSavingAttachments &&
    hasOutgoingContent &&
    Boolean(activeSessionId || activeProject);
  const canQueueOrSteer =
    connected &&
    sessionRuntimeAvailable &&
    isRunning &&
    !hasSavingAttachments &&
    hasOutgoingContent &&
    Boolean(activeSessionId);
  const nextRetryAt = useSessionStore((s) => s.nextRetryAt);
  const reconnectCountdown = useRetryCountdown(nextRetryAt);
  // Only show the disconnect/reconnect banner when the WebSocket is actually not connected;
  // never disguise a stale/non-transport error as a disconnect while connected.
  const showConnectionNotice = !connected;
  const connectionNoticeText =
    connectionState === "connecting"
      ? t("composer.reconnecting")
      : reconnectCountdown !== null && reconnectCountdown > 0
        ? t("composer.disconnectedRetryIn", { seconds: reconnectCountdown })
        : t("composer.disconnected");
  const connectionDotTone =
    connectionState === "connecting" ? "running" : "waiting";

  const outgoingAttachments = useMemo(
    () =>
      readyAttachments.map((item) =>
        toUserImageAttachment({
          path: item.path!,
          name: item.name,
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          ...(item.size !== undefined ? { size: item.size } : {}),
        }),
      ),
    [readyAttachments],
  );

  const clearComposer = () => {
    saveComposerDraft(draftScopeKey, "");
    setText("");
    setPromptSubmitSeq((n) => n + 1);
    // Files that could not be found were not sent, so they stay visible.
    setAttachments((prev) => prev.filter((x) => x.status === "error" && x.path));
    setReferencedSessions([]);
    setQuotes([]);
    setCursorPos(0);
    setDismissedTriggerKey(null);
    requestAnimationFrame(() => editorRef.current?.focus());
  };

  const sourceThread = useSessionStore((s) =>
    s.activeSessionId && !isDraftSessionId(s.activeSessionId)
      ? s.sessions.find((x) => x.id === s.activeSessionId)
      : undefined,
  );
  const creatingThread = useNewThreadSendStore((s) => s.sending);
  const commandText = text.trim();
  const localCommand =
    readyAttachments.length === 0 &&
    referencedSessions.length === 0 &&
    quotes.length === 0 &&
    (commandText === "." ||
      Boolean(
        parseComposerPrefixCommand(commandText, prefixConfig) ||
          (supportsContextShake && parseShakeSlashCommand(commandText)) ||
          parseMoveSlashCommand(commandText) ||
          parseCompactSlashCommand(commandText),
      ));
  const waysToSend = sendOptions({
    isRunning,
    connected,
    runtimeAvailable: sessionRuntimeAvailable,
    hasContent: hasOutgoingContent,
    savingAttachments: hasSavingAttachments,
    hasTarget: Boolean(activeSessionId || activeProject),
    submitting,
    supportsAddToTurn,
    supportsAddToTurnAttachments,
    hasAttachments: readyAttachments.length > 0,
    supportsSteer,
    hasSourceThread: Boolean(sourceThread),
    creatingThread,
    localCommand,
  });

  const submitToNewThread = () => {
    const option = waysToSend.find((o) => o.id === "newThread");
    // Read the store too: a repeated key can arrive before this component renders again.
    if (!sourceThread || !option || option.blocker || useNewThreadSendStore.getState().sending) {
      return;
    }
    const textBackup = text;
    const attachmentsBackup = attachments;
    const refsBackup = referencedSessions;
    const quotesBackup = quotes;
    const scope = draftScopeKey;
    const trimmed = text.trim();
    const sent = sendToNewThread({
      source: sourceThread,
      title: trimmed || (readyAttachments[0]?.name ?? quotesBackup[0]?.text ?? ""),
      buildText: () =>
        promptWithReferences(formatQuotedPrompt(trimmed, quotesBackup), refsBackup),
      attachments: outgoingAttachments,
    });
    clearComposer();
    void sent.then(
      (id) => {
        if (!id) return;
        refreshPromptHistory();
        toast.success(t("composer.sendOptions.sent"), {
          action: {
            label: t("composer.sendOptions.open"),
            onClick: () => useSessionStore.getState().selectSession(id),
          },
        });
      },
      (err: unknown) => {
        // Put it back in the thread it was typed in, ahead of anything typed since.
        const withBackup = (current: string) =>
          current.trim() ? `${textBackup}\n\n${current}` : textBackup;
        if (draftScopeRef.current === scope) {
          setText(withBackup);
          setCursorPos(textBackup.length);
        } else {
          saveComposerDraft(scope, withBackup(readComposerDraft(scope)));
        }
        updateDraft(scope, "attachments", (prev) => [
          ...attachmentsBackup.filter((a) => !prev.some((p) => p.id === a.id)),
          ...prev,
        ]);
        updateDraft(scope, "references", (prev) => [
          ...refsBackup.filter((r) => !prev.some((p) => p.sessionId === r.sessionId)),
          ...prev,
        ]);
        updateDraft(scope, "quotes", (prev) => [
          ...quotesBackup.filter((q) => !prev.some((p) => p.id === q.id)),
          ...prev,
        ]);
        const detail = formatUserError(err, t);
        toast.error(
          detail ? `${t("composer.sendFailed")} · ${detail}` : t("composer.sendFailed"),
        );
      },
    );
  };

  const submit = (
    delivery: "auto" | "queue" | "addToTurn" | "steer" = "auto",
  ) => {
    const mode =
      delivery === "auto" ? (isRunning ? "queue" : "normal") : delivery;
    if (mode === "normal" && !canSend) return;
    if (
      mode === "addToTurn" &&
      (!canQueueOrSteer ||
        !supportsAddToTurn ||
        (outgoingAttachments.length > 0 && !supportsAddToTurnAttachments))
    ) {
      return;
    }
    if (mode === "steer" && (!canQueueOrSteer || !supportsSteer)) return;
    if (mode === "queue" && !canQueueOrSteer) return;

    const trimmed = text.trim();
    const draftTextBackup = text;
    const draftAttachmentsBackup = attachments;
    const draftRefsBackup = referencedSessions;
    const scope = draftScopeKey;
    const targetSessionId = activeSessionId;
    const outgoing = outgoingAttachments;
    const refsToSend = referencedSessions;
    const quotesToSend = quotes;
    clearComposer();
    noteMessageSent();

    const dispatchPrompt = async () => {
      // E11 / E15 / E9 prefix & slash shortcuts
      // Anything collected besides the text makes it a message, never a local command.
      const textOnly =
        refsToSend.length === 0 && outgoing.length === 0 && quotesToSend.length === 0;
      const rawPrefixCmd =
        mode !== "steer" && mode !== "addToTurn" && textOnly
          ? parseComposerPrefixCommand(trimmed, prefixConfig)
          : null;
      const prefixCmd =
        mode === "normal" ||
        rawPrefixCmd?.kind === "shell" ||
        rawPrefixCmd?.kind === "copy" ||
        rawPrefixCmd?.kind === "btw"
          ? rawPrefixCmd
          : null;

      if (prefixCmd) {
        const client = getCoreClient();
        if (prefixCmd.kind === "copy") {
          const msgs = activeSessionId
            ? (useSessionStore.getState().messagesBySession[activeSessionId] ?? [])
            : [];
          const extracted =
            prefixCmd.target === "cmd"
              ? extractLastShellCommand(msgs)
              : extractLastCodeBlock(msgs);
          if (extracted) {
            void copyText(extracted).catch(() => {});
            toast.success(
              t("composer.copyCmd.copiedTitle", { target: prefixCmd.target }),
            );
          } else {
            toast.warning(
              prefixCmd.target === "cmd"
                ? t("composer.copyCmd.noCommandFound")
                : t("composer.copyCmd.noCodeFound"),
            );
          }
          return;
        }

        if (prefixCmd.kind === "unattended") {
          const method =
            prefixCmd.action === "on"
              ? "unattended.on"
              : prefixCmd.action === "off"
                ? "unattended.off"
                : prefixCmd.action === "report"
                  ? "unattended.report"
                  : prefixCmd.action === "resume"
                    ? "unattended.resume"
                    : "unattended.status";
          const payload =
            prefixCmd.action === "status"
              ? activeSessionId
                ? { sessionId: activeSessionId }
                : {}
              : prefixCmd.action === "report" || prefixCmd.action === "resume"
                ? {
                    ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                    ...(activeSession?.cwd ? { repoRoot: activeSession.cwd } : {}),
                  }
                : {
                    ...(prefixCmd.solo ? { solo: true } : {}),
                    ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                    ...(activeSession?.cwd ? { cwd: activeSession.cwd } : {}),
                    ...(prefixCmd.action === "off" ? { resumeSession: true } : {}),
                    ...(prefixCmd.note ? { note: prefixCmd.note } : {}),
                  };
          const res = await client.dispatch({ name: method, payload });
          if (prefixCmd.action === "report" && res && typeof (res as { markdown?: unknown }).markdown === "string") {
            setBtwNotes((prev) => [
              ...prev.slice(-4),
              {
                id: `unattended-${Date.now()}`,
                kind: "shell",
                title: "/unattended report",
                answer: (res as { markdown: string }).markdown,
                includeInContext: false,
              },
            ]);
          } else {
            setBtwNotes((prev) => [
              ...prev.slice(-4),
              {
                id: `unattended-${Date.now()}`,
                kind: "shell",
                title: `/unattended ${prefixCmd.action}`,
                answer: JSON.stringify(res, null, 2),
                includeInContext: false,
              },
            ]);
          }
          return;
        }

        if (prefixCmd.kind === "btw" && activeSessionId) {
          const noteId = `btw-${Date.now()}`;
          setBtwNotes((prev) => [
            ...prev.slice(-4),
            {
              id: noteId,
              kind: "btw",
              title: prefixCmd.question,
              answer: "",
              loading: true,
              turns: [{ role: "user", text: prefixCmd.question }],
            },
          ]);
          try {
            const res = await client.dispatch<
              { sessionId: string; question: string },
              { answer?: string }
            >({
              name: "session.btw",
              payload: { sessionId: activeSessionId, question: prefixCmd.question },
            });
            const ans = res?.answer ?? "";
            setBtwNotes((prev) =>
              prev.map((n) =>
                n.id === noteId
                  ? {
                      ...n,
                      loading: false,
                      answer: ans,
                      turns: [
                        ...(n.turns ?? []),
                        { role: "assistant" as const, text: ans },
                      ],
                    }
                  : n,
              ),
            );
          } catch (err) {
            setBtwNotes((prev) =>
              prev.map((n) =>
                n.id === noteId
                  ? {
                      ...n,
                      loading: false,
                      error: err instanceof Error ? err.message : String(err),
                    }
                  : n,
              ),
            );
          }
          return;
        }

        if (prefixCmd.kind === "shell") {
          try {
            const res = await dispatchUserShellRun({
              sessionId: activeSessionId,
              command: prefixCmd.command,
              includeInContext: prefixCmd.includeInContext,
              source: "composer",
            });
            if (res?.blocked && res.reason) {
              toast.warning(res.reason);
            }
          } catch (err) {
            toast.error(formatUserError(err, t));
          }
          return;
        }

        if (prefixCmd.kind === "python" && activeSessionId) {
          const noteId = `py-${Date.now()}`;
          const prefixMark = prefixCmd.includeInContext ? "$" : "$$";
          setBtwNotes((prev) => [
            ...prev.slice(-4),
            {
              id: noteId,
              kind: "python",
              title: `${prefixMark} ${prefixCmd.code.split("\n")[0]?.slice(0, 60) ?? "python"}`,
              answer: "",
              loading: true,
              includeInContext: prefixCmd.includeInContext,
            },
          ]);
          try {
            const res = await client.dispatch<
              { sessionId: string; code: string; includeInContext: boolean },
              { output?: string; isError?: boolean }
            >({
              name: "session.runPython",
              payload: {
                sessionId: activeSessionId,
                code: prefixCmd.code,
                includeInContext: prefixCmd.includeInContext,
              },
            });
            setBtwNotes((prev) =>
              prev.map((n) =>
                n.id === noteId
                  ? {
                      ...n,
                      loading: false,
                      answer:
                        res?.output ||
                        t("composer.btw.noOutput"),
                      ...(res?.isError
                        ? {
                            error:
                              res.output ||
                              t("composer.btw.pythonError"),
                          }
                        : {}),
                    }
                  : n,
              ),
            );
          } catch (err) {
            setBtwNotes((prev) =>
              prev.map((n) =>
                n.id === noteId
                  ? {
                      ...n,
                      loading: false,
                      error: err instanceof Error ? err.message : String(err),
                    }
                  : n,
              ),
            );
          }
          return;
        }
      }

      const shakeCmd =
        mode === "normal" && textOnly && supportsContextShake
          ? parseShakeSlashCommand(trimmed)
          : null;
      if (shakeCmd) {
        const handled = await shakeActiveSession(shakeCmd.target);
        if (handled) return;
      }

      if (mode === "normal" && textOnly && trimmed === "." && activeSessionId) {
        await continueActiveSession(activeSessionId, { force: true });
        return;
      }

      const moveCmd =
        mode === "normal" && textOnly && activeSessionId
          ? parseMoveSlashCommand(trimmed)
          : null;
      if (moveCmd) {
        await getCoreClient().dispatch({
          name: "session.move",
          payload: { sessionId: activeSessionId, cwd: moveCmd.targetPath },
        });
        void getCoreClient()
          .dispatch({ name: "commands.recordUsage", payload: { name: "move" } })
          .then(() => refreshCoreSlashCommands())
          .catch(() => {});
        return;
      }

      const compactCmd =
        mode === "normal" && textOnly
          ? parseCompactSlashCommand(trimmed)
          : null;
      if (compactCmd) {
        const handled = await compactActiveSession(compactCmd.instructions);
        if (handled) return;
      }

      // E8: Core expands slash commands (`session.prompt`) identically for CLI & UI
      const finalPrompt = await promptWithReferences(
        formatQuotedPrompt(trimmed, quotesToSend),
        refsToSend,
      );
      const nextAttachments = outgoing.length > 0 ? outgoing : undefined;
      // T9: When viewing a child subagent session, route message via `agents.message`
      const currentSession = useSessionStore
        .getState()
        .sessions.find((s) => s.id === activeSessionId);
      // Queued prompts are not in the thread yet, so they leave the reader in place.
      if (activeSessionId && (mode !== "queue" || currentSession?.parentSessionId)) {
        requestScrollToBottom(activeSessionId);
      }
      if (currentSession?.parentSessionId && activeSessionId) {
        await getCoreClient().dispatch({
          name: "agents.message",
          payload: { id: activeSessionId, text: finalPrompt },
        });
        return;
      }
      if (mode === "addToTurn") {
        await addToTurnPrompt({
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          text: finalPrompt,
          ...(nextAttachments ? { attachments: nextAttachments } : {}),
        });
        return;
      }
      if (mode === "steer") {
        await steerPrompt({
          text: finalPrompt,
          ...(nextAttachments ? { attachments: nextAttachments } : {}),
        });
        return;
      }
      if (mode === "queue") {
        await queuePrompt(finalPrompt, nextAttachments);
        return;
      }
      await sendPrompt(
        finalPrompt,
        systemPrompt,
        activeProject?.path,
        nextAttachments,
      );
      setHistoryCursor(-1);
      refreshPromptHistory();
      if (trimmed.startsWith("/")) {
        refreshCoreSlashCommands();
      }
    };
    void dispatchPrompt().catch((err: unknown) => {
      // Back into the thread it was typed in, without overwriting anything newer there.
      if (draftScopeRef.current === scope) {
        setText((prev) => (prev.trim().length > 0 ? prev : draftTextBackup));
      } else if (!readComposerDraft(scope).trim()) {
        saveComposerDraft(scope, draftTextBackup);
      }
      // Missing files stayed behind on send; anything else there is newer.
      updateDraft(scope, "attachments", (prev) =>
        prev.some((x) => x.status !== "error") ? prev : draftAttachmentsBackup,
      );
      updateDraft(scope, "quotes", (prev) => [
        ...quotesToSend.filter((q) => !prev.some((p) => p.id === q.id)),
        ...prev,
      ]);
      updateDraft(scope, "references", (prev) =>
        prev.length > 0 ? prev : draftRefsBackup,
      );
      requestAnimationFrame(() => editorRef.current?.focus());
      const detail = formatUserError(err, t);
      toast.error(
        detail ? `${t("composer.sendFailed")} · ${detail}` : t("composer.sendFailed"),
      );
    });
  };

  const restoreQueuedToComposer = useCallback(
    async (queueId?: string) => {
      const scope = draftScopeRef.current;
      const removed = await dequeuePrompt(queueId);
      if (!removed) return;
      const restored = toComposerAttachments(removed.attachments);
      updateDraft(scope, "attachments", (prev) => [...restored, ...prev]);
      if (draftScopeRef.current !== scope) {
        const saved = readComposerDraft(scope);
        saveComposerDraft(scope, saved.trim() ? `${removed.text}\n\n${saved}` : removed.text);
        return;
      }
      setText((prev) => {
        const next = prev.trim() ? `${removed.text}\n\n${prev}` : removed.text;
        saveComposerDraft(draftScopeRef.current, next);
        setCursorPos(removed.text.length);
        requestAnimationFrame(() => focusAt(removed.text.length));
        return next;
      });
    },
    [dequeuePrompt, focusAt],
  );

  const composerHasDraft =
    text.trim().length > 0 ||
    attachments.length > 0 ||
    referencedSessions.length > 0 ||
    quotes.length > 0;

  const handleKeyDown = (e: KeyboardEvent): boolean => {
    if (composing || e.isComposing || e.keyCode === 229) return false;

    if (activeTrigger) {
      if (e.key === "Escape") {
        e.preventDefault();
        if (browseScope) {
          setBrowseScope(null);
          setTriggerIndex(0);
        } else {
          setDismissedTriggerKey(triggerKey);
        }
        return true;
      }
      if (
        browseScope &&
        activeTrigger.query.length === 0 &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === "Backspace" || e.key === "ArrowLeft")
      ) {
        e.preventDefault();
        setBrowseScope(null);
        setTriggerIndex(0);
        return true;
      }
      if (suggestions.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setTriggerIndex((i) => (i + 1) % suggestions.length);
          return true;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setTriggerIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
          return true;
        }
        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
          e.preventDefault();
          const chosen =
            suggestions[Math.max(0, Math.min(suggestions.length - 1, triggerIndex))];
          if (chosen) selectSuggestion(chosen);
          return true;
        }
      }
    }

    if (dockedApproval) {
      if (!dockedApproval.submitting) {
        const hasBlockingOverlay =
          settingsOpen ||
          document.querySelector(APPROVAL_BLOCKING_OVERLAY_SELECTOR) !== null;
        const hasDraft = composerHasDraft || hasUnsentDraft();
        const approvalDecision = resolveApprovalShortcut(e, {
          hasBlockingOverlay,
          inEditable: true,
          inComposer: true,
          inEmptyComposer: !hasDraft,
          hasDraft,
          clickRequired: approvalRequiresClick(dockedApproval),
        });
        if (approvalDecision) {
          e.preventDefault();
          e.stopPropagation();
          if (approvalDecision.kind !== "click-required") {
            void respondApproval(
              dockedApproval.sessionId,
              dockedApproval.id,
              approvalDecision,
            );
          }
          return true;
        }
      } else if (
        e.key === "Escape" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        e.stopPropagation();
        return true;
      }
    }

    if (e.key !== "Shift") {
      const added = addedSpaceRef.current;
      addedSpaceRef.current = null;
      const selection = editorRef.current?.getSelection();
      if (
        added?.text === text &&
        selection?.start === added.caret &&
        selection.end === added.caret &&
        !e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        replacesAddedSpace(e.key)
      ) {
        e.preventDefault();
        editorRef.current?.replaceRange(added.caret - 1, added.caret, e.key);
        return true;
      }
    }

    if (
      wordCompletion &&
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      (e.key === "Tab" || e.key === "ArrowRight")
    ) {
      const selection = editorRef.current?.getSelection();
      if (selection?.start === cursorPos && selection.end === cursorPos) {
        e.preventDefault();
        const addSpace = e.key === "Tab" && needsTrailingSpace(wordCompletion);
        const inserted = addSpace ? `${wordCompletion} ` : wordCompletion;
        if (addSpace) {
          addedSpaceRef.current = {
            text: text.slice(0, cursorPos) + inserted + text.slice(cursorPos),
            caret: cursorPos + inserted.length,
          };
        }
        setHistoryCursor(-1);
        editorRef.current?.replaceRange(cursorPos, cursorPos, inserted);
        return true;
      }
    }

    // Accept inline next-prompt ghost suggestion on Tab or ArrowRight when composer is empty.
    if (
      activeGhostSuggestion &&
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      (e.key === "Tab" || e.key === "ArrowRight")
    ) {
      e.preventDefault();
      const accepted = activeGhostSuggestion;
      clearActiveGhostSuggestion();
      setHistoryCursor(-1);
      setText(accepted);
      setCursorPos(accepted.length);
      focusAt(accepted.length);
      return true;
    }

    if (
      activeGhostSuggestion &&
      !isRunning &&
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      e.key === "Escape"
    ) {
      e.preventDefault();
      clearActiveGhostSuggestion();
      return true;
    }

    // E7: Empty-composer ArrowUp/ArrowDown prompt history recall (current project prioritized)
    if (
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      historyEntries.length > 0 &&
      (text.length === 0 || historyCursor >= 0)
    ) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (historyCursor === -1) {
          historyDraftBackupRef.current = text;
        }
        const nextIdx = Math.min(historyCursor + 1, historyEntries.length - 1);
        const entry = historyEntries[nextIdx];
        if (entry) {
          setHistoryCursor(nextIdx);
          setText(entry.text);
          setCursorPos(entry.text.length);
          focusAt(entry.text.length);
        }
        return true;
      }
      if (e.key === "ArrowDown" && historyCursor >= 0) {
        e.preventDefault();
        const nextIdx = historyCursor - 1;
        if (nextIdx < 0) {
          setHistoryCursor(-1);
          const restored = historyDraftBackupRef.current;
          setText(restored);
          setCursorPos(restored.length);
          focusAt(restored.length);
        } else {
          const entry = historyEntries[nextIdx];
          if (entry) {
            setHistoryCursor(nextIdx);
            setText(entry.text);
            setCursorPos(entry.text.length);
            focusAt(entry.text.length);
          }
        }
        return true;
      }
    }

    if (
      e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      e.key === "ArrowUp" &&
      text.trim().length === 0 &&
      queuedPrompts.length > 0
    ) {
      e.preventDefault();
      void restoreQueuedToComposer();
      return true;
    }

    const composerBlank =
      text.trim().length === 0 && attachments.length === 0 && quotes.length === 0;
    if (
      !composerBlank &&
      sourceThread &&
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      e.shiftKey &&
      e.key === "Enter"
    ) {
      e.preventDefault();
      submitToNewThread();
      return true;
    }

    if (
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key === "Enter" &&
      (isRunning || composerBlank)
    ) {
      e.preventDefault();
      if (canQueueOrSteer) {
        submit("steer");
      } else if (isRunning && queuedPrompts.length > 0) {
        handleSteerQueued(queuedPrompts[0]!.id);
      } else if (composerBlank && activeSessionId) {
        requestScrollToBottom(activeSessionId);
      }
      return true;
    }

    // Cycle thinking effort shortcut (default Shift+Tab, synced via useKeybindingsStore)
    const cycleEffortBinding =
      useKeybindingsStore.getState().bindings.cycleEffort ||
      prefixConfig.cycleEffortBinding;
    if (
      matchesKeybindingEvent(e, cycleEffortBinding) ||
      matchesKeybindingString(e, cycleEffortBinding)
    ) {
      e.preventDefault();
      const state = useSessionStore.getState();
      const sess =
        activeSessionId && !isDraftSessionId(activeSessionId)
          ? state.sessions.find((s) => s.id === activeSessionId)
          : undefined;
      const targetRef = state.selectedModel ?? sess?.model ?? null;
      const defaultTier = state.tiers.find((x) => x.tier === "default");
      const effectiveEntry = targetRef
        ? (state.modelEntries.find(
            (m) =>
              m.id === targetRef.id &&
              (!targetRef.provider || m.provider === targetRef.provider),
          ) ?? null)
        : defaultTier?.configured
          ? (state.modelEntries.find((m) => m.ref === defaultTier.configured) ??
            null)
          : null;
      const levels = effectiveEntry
        ? getEffectiveReasoningLevels(effectiveEntry)
        : [];
      const savedForModel = effectiveEntry
        ? readReasoningLevelMap()[effectiveEntry.ref]
        : undefined;
      const currentCandidate =
        sess?.thinkingSource === "session" && sess.thinkingLevel
          ? sess.thinkingLevel
          : (state.pendingThinkingLevel ??
            savedForModel ??
            sess?.thinkingLevel ??
            state.defaultThinkingLevel);
      if (levels.length >= 2) {
        const activeResolved = resolveDefaultReasoningLevel(
          levels,
          currentCandidate,
        );
        const nextRaw = cycleReasoningLevel(levels, activeResolved, 1);
        if (nextRaw) {
          void state.setSessionThinkingLevel(
            nextRaw as ThinkingLevel,
            effectiveEntry?.ref,
          );
        }
      } else if (levels.length === 0) {
        const nextLevel = getNextThinkingLevel(
          currentCandidate as ThinkingLevel | undefined,
        );
        void state.setSessionThinkingLevel(nextLevel, effectiveEntry?.ref);
      }
      return true;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit("auto");
      return true;
    }
    if (
      e.key === "Escape" &&
      !activePendingApproval &&
      !dockedApproval &&
      !modelPickerOpen &&
      !trayMoreOpen &&
      !addMcpOpen
    ) {
      const canRewind =
        !isEmpty && text.length === 0 && attachments.length === 0 && quotes.length === 0;
      if (!isRunning && !canRewind) return false;
      e.preventDefault();
      // Holding the key down is one press.
      if (e.repeat) return true;
      if (!isRunning && !activeSupportsRewind) {
        setEscHint("unsupported");
        return true;
      }
      const action = isRunning ? "interrupt" : "rewind";
      const confirmed = doubleEsc.press(action, Date.now());
      recordDebug("composer.esc", {
        action,
        confirmed,
        sessionId: activeSessionId,
        queued: queuedPrompts.length,
      });
      if (!confirmed) {
        setEscHint(action);
        return true;
      }
      setEscHint(null);
      if (isRunning) void abortOrRetract();
      else requestRewindPicker();
      return true;
    }
    return false;
  };

  const handleOpenModelPicker = useCallback(() => setModelPickerOpen(true), []);
  const handleOpenAddMcp = useCallback(() => setAddMcpOpen(true), []);
  const handleStartMention = useCallback(() => insertToken("@", false), [insertToken]);
  const handleStartAction = useCallback(() => insertToken("/", false), [insertToken]);
  const handleInsertToolMention = useCallback(
    (name: string) => insertToken(`@${name}`, true),
    [insertToken],
  );
  const handleAttachFolder = useCallback(
    (folderPath: string) => {
      insertToken(formatWorkspaceRef(folderPath, cwdPath, true), true);
    },
    [insertToken, cwdPath],
  );
  const handleAttachFiles = useCallback(
    (paths: readonly string[]) => {
      void attachResolvedPaths(paths);
    },
    [attachResolvedPaths],
  );
  const handleAttachImages = useCallback(
    (files: readonly File[]) => {
      for (const file of files) void attachClipboardImageFile(file, draftScopeKey);
    },
    [attachClipboardImageFile, draftScopeKey],
  );
  const handleSteerQueued = useCallback(
    (queueId: string) => {
      if (activeSessionId) requestScrollToBottom(activeSessionId);
      void steerPrompt({ queueId });
    },
    [activeSessionId, steerPrompt],
  );
  const handleEditBackQueued = useCallback(
    (item: import("../store/session-store.ts").QueuedPromptItem) => {
      void restoreQueuedToComposer(item.id);
    },
    [restoreQueuedToComposer],
  );
  const handleRemoveQueued = useCallback(
    (queueId: string) => {
      void dequeuePrompt(queueId);
    },
    [dequeuePrompt],
  );
  const handleEditorChange = useCallback(
    (nextText: string, nextCursor: number) => {
      setText(nextText);
      setCursorPos(nextCursor);
      setDismissedTriggerKey(null);
    },
    [],
  );
  const handleEditorSelectionChange = useCallback((nextCursor: number) => {
    setCursorPos(nextCursor);
  }, []);

  return (
    <div
      className={cn(
        "mira-thread-gutter pb-2.5 pt-2",
        compactTray &&
          "!pl-[max(12px,var(--safe-left))] !pr-[max(12px,var(--safe-right))]",
      )}
      style={
        keyboardAdaptive
          ? {
              paddingBottom:
                "calc(10px + max(var(--safe-bottom), var(--keyboard-inset, 0px)))",
            }
          : undefined
      }
    >
      <div ref={containerRef} className="mira-thread-col relative">
        <ComposerTopBanners />
        <BtwNotesPanel
          notes={btwNotes}
          onDismiss={(id) =>
            setBtwNotes((prev) => prev.filter((n) => n.id !== id))
          }
          onFollowUp={async (id, question) => {
            if (!activeSessionId) return;
            const target = btwNotes.find((n) => n.id === id);
            if (!target) return;
            const history = target.turns ?? [];
            setBtwNotes((prev) =>
              prev.map((n) =>
                n.id === id
                  ? {
                      ...n,
                      loading: true,
                      turns: [...history, { role: "user" as const, text: question }],
                    }
                  : n,
              ),
            );
            try {
              const res = await getCoreClient().dispatch<
                {
                  sessionId: string;
                  question: string;
                  history: readonly { role: "user" | "assistant"; text: string }[];
                },
                { answer?: string }
              >({
                name: "session.btw",
                payload: { sessionId: activeSessionId, question, history },
              });
              const ans = res?.answer ?? "";
              setBtwNotes((prev) =>
                prev.map((n) =>
                  n.id === id
                    ? {
                        ...n,
                        loading: false,
                        answer: `${n.answer}\n\n---\n**${t("composer.btw.followUpHeading")}**：${question}\n\n${ans}`,
                        turns: [
                          ...(n.turns ?? []),
                          { role: "assistant" as const, text: ans },
                        ],
                      }
                    : n,
                ),
              );
            } catch (err) {
              setBtwNotes((prev) =>
                prev.map((n) =>
                  n.id === id
                    ? {
                        ...n,
                        loading: false,
                        error: err instanceof Error ? err.message : String(err),
                      }
                    : n,
                ),
              );
            }
          }}
          onInjectToSession={(note) => {
            const snippet = t("composer.btw.injectedSnippet", { title: note.title, answer: note.answer });
            setText((prev) => (prev.trim() ? `${prev}\n\n${snippet}` : snippet));
            requestAnimationFrame(() => editorRef.current?.focus());
          }}
          onForkToNewSession={(note) => {
            const promptText = t("composer.btw.forkPrompt", { title: note.title, answer: note.answer });
            void (async () => {
              const cwd = activeProject?.path;
              if (!cwd) return;
              const created = await getCoreClient().dispatch<
                { cwd: string },
                { id?: string }
              >({
                name: "session.create",
                payload: { cwd },
              });
              if (created?.id) {
                await getCoreClient().dispatch({
                  name: "session.prompt",
                  payload: { sessionId: created.id, text: promptText },
                });
              }
            })();
          }}
        />
        <QueuedPromptsBar
          items={queuedPrompts}
          onSteer={handleSteerQueued}
          onEditBack={handleEditBackQueued}
          onRemove={handleRemoveQueued}
        />

        {showConnectionNotice && (
          <div
            role="status"
            aria-live="polite"
            className="ui-fade-in mb-2.5 flex min-h-9 items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-[12.5px] text-[var(--fg-muted)] tabular-nums"
          >
            <StatusDot tone={connectionDotTone} />
            <Tooltip content={connectionError ? formatUserError(connectionError, t) : connectionNoticeText} side="top">
              <span className="min-w-0 flex-1 truncate text-[var(--fg)]">
                {connectionNoticeText}
              </span>
            </Tooltip>
            {connectionState !== "connecting" && (
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0"
                onClick={() => void connect(customWsUrl.trim() || undefined)}
              >
                {t("composer.reconnectNow")}
              </Button>
            )}
          </div>
        )}

        {!showConnectionNotice && sessionRuntimeUnavailableReason && (
          <div
            role="status"
            aria-live="polite"
            className="ui-fade-in mb-2.5 flex min-h-9 items-center gap-2 rounded-xl border border-[var(--warning)]/35 bg-[var(--surface)] px-3.5 py-1.5 text-[12.5px] text-[var(--fg-muted)]"
          >
            <StatusDot tone="waiting" />
            <span className="min-w-0 flex-1 truncate text-[var(--fg)]">
              {sessionRuntimeUnavailableReason}
            </span>
          </div>
        )}

        {activeTrigger && (
          <ComposerTriggerMenu
            trigger={activeTrigger}
            browseScope={browseScope}
            onExitBrowseScope={() => {
              setBrowseScope(null);
              setTriggerIndex(0);
              requestAnimationFrame(() => editorRef.current?.focus());
            }}
            selectedIndex={triggerIndex}
            onHoverIndex={setTriggerIndex}
            onSelect={selectSuggestion}
            suggestions={suggestions}
          />
        )}

        {/* Floating drop-target cue while dragging a sidebar session (zero layout jump) */}
        {sessionDragPreview && (
          <div
            aria-hidden="true"
            className={cn(
              "ui-fade-in pointer-events-none absolute -top-9 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px] font-medium whitespace-nowrap shadow-[var(--shadow-pop)] transition-colors duration-[120ms]",
              sessionDragPreview.hoveringComposer
                ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]"
                : "border-[var(--border-strong)] bg-[var(--surface-raised)]/95 text-[var(--fg-muted)] backdrop-blur-sm",
            )}
          >
            <MessageSquareQuote className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span>
              {sessionDragPreview.hoveringComposer
                ? t("composer.dropSessionActive", {
                    title: sessionDragPreview.title,
                  })
                : t("composer.dropSessionHint")}
            </span>
          </div>
        )}

        <RunningStatusBar
          open={isRunning && !hasActivePendingApproval}
          cwd={cwdPath}
          onStop={() => void abortActive()}
        />
        {escHint && (
          <div
            role="status"
            className="ui-fade-up pointer-events-none mb-1.5 text-center text-[11.5px] text-[var(--fg-subtle)]"
          >
            {t(`composer.escHint.${escHint}`)}
          </div>
        )}

        <TeamModeSuggestionBar
          sessionId={activeSession?.id ?? null}
          open={
            activeSession?.teamModeSuggested === true &&
            activeSession.teamModeState?.mode !== "on"
          }
          cwd={cwdPath}
        />

        <PlanSuggestionBar
          sessionId={activeSession?.id ?? null}
          open={
            Boolean(activeSession?.planSuggestion) &&
            (activeSession?.planState ?? "off") === "off"
          }
          reason={activeSession?.planSuggestion?.reason}
        />

        {(activeSession?.planState ?? "off") !== "off" && (
          <Suspense fallback={null}>
            <PlanDock
              sessionId={activeSession?.id ?? null}
              state={activeSession?.planState ?? "off"}
              sessionStatus={activeSession?.status}
              defaultPermissionMode={activeSession?.permissionMode}
            />
          </Suspense>
        )}

        <ComposerFigure
          key={activeSessionId ?? "new"}
          compact={compactTray}
          home={isEmpty}
          activity={isRunning || isWaitingAgents || hasActiveTeammates ? turnActivity : undefined}
          waiting={hasActivePendingApproval}
          failed={lastTurnFailed}
          answerId={completedAnswerId}
          draft={text}
        />

        {/* Stable wrapper so <textarea> never remounts when isEmpty flips true -> false. */}
        <div
          data-composer-dropzone
          data-has-draft={composerHasDraft ? "true" : undefined}
          className={cn(
            "overflow-hidden rounded-[20px] border border-[var(--border)] shadow-[var(--shadow-composer)] transition-[background-color,border-color,box-shadow] duration-[180ms] ease-[var(--ease)] focus-within:border-[var(--border-strong)]",
            isEmpty || todoItems.length > 0
              ? "bg-[var(--composer-tray)]"
              : "bg-[var(--surface-raised)]",
            sessionDragPreview &&
              (sessionDragPreview.hoveringComposer
                ? "ring-2 ring-[var(--brand)]"
                : "ring-1 ring-[var(--brand)]/45"),
          )}
        >
          <div
            className={cn("ui-disclosure", !isEmpty && "!transition-none")}
            data-open={isEmpty ? "true" : "false"}
            aria-hidden={!isEmpty || undefined}
          >
            <div className="ui-disclosure-inner" inert={!isEmpty || undefined}>
              <div className="flex h-10 items-center gap-1 px-3.5">
                {/* The secretary works across projects: no project or branch context to show. */}
                {!isSecretaryView && (
                  <>
                    <ProjectSwitcher cwdName={cwdName} cwdPath={cwdPath} />
                    <BranchChip cwdPath={cwdPath} />
                  </>
                )}
                <Tooltip
                  content={
                    effectivePendingTeamMode
                      ? pendingTeamMode === true
                        ? t("composer.teamMode.tooltipOnUser")
                        : t("composer.teamMode.tooltipOnProject")
                      : t("composer.teamMode.tooltipOff")
                  }
                  side="top"
                >
                  <label
                    data-testid="composer-team-mode-toggle"
                    className="ml-auto inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2 text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] select-none"
                  >
                    <Users
                      className={cn(
                        "size-3.5 shrink-0 transition-colors duration-[120ms]",
                        effectivePendingTeamMode
                          ? "text-[var(--tone-agent)]"
                          : "text-[var(--fg-subtle)]",
                      )}
                      strokeWidth={1.5}
                    />
                    <span>{t("composer.teamMode.label")}</span>
                    {pendingTeamMode === null && projectDefaultTeamMode && (
                      <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-normal leading-none text-[var(--fg-subtle)]">
                        {t("agentHub.teamSource.project")}
                      </span>
                    )}
                    <Switch
                      size="sm"
                      aria-label={t("composer.teamMode.label")}
                      checked={effectivePendingTeamMode}
                      onCheckedChange={(checked) => setPendingTeamMode(checked)}
                    />
                  </label>
                </Tooltip>
              </div>
            </div>
          </div>
          <div
            className="ui-disclosure"
            data-open={!isEmpty && todoItems.length > 0 ? "true" : "false"}
            aria-hidden={isEmpty || todoItems.length === 0 || undefined}
          >
            <div
              className="ui-disclosure-inner"
              inert={isEmpty || todoItems.length === 0 || undefined}
            >
              <TodoBar
                key={activeSessionId ?? "none"}
                variant="docked"
                items={todoItems}
                isRunning={isRunning}
                isWorking={isWorking}
                liveUpdateSeq={todoLiveSeq}
                promptSubmitSeq={promptSubmitSeq}
                onToggle={(id, nextStatus) => {
                  if (!activeSessionId) return;
                  void getCoreClient().dispatch({
                    name: "session.todo.update",
                    payload: { sessionId: activeSessionId, id, status: nextStatus },
                  });
                }}
                onEditText={(id, nextText) => {
                  if (!activeSessionId) return;
                  void getCoreClient().dispatch({
                    name: "session.todo.update",
                    payload: { sessionId: activeSessionId, id, text: nextText },
                  });
                }}
                onAdd={(taskText) => {
                  if (!activeSessionId) return;
                  void getCoreClient().dispatch({
                    name: "session.todo.add",
                    payload: { sessionId: activeSessionId, text: taskText },
                  });
                }}
                onRemove={(id) => {
                  if (!activeSessionId) return;
                  void getCoreClient().dispatch({
                    name: "session.todo.remove",
                    payload: { sessionId: activeSessionId, id },
                  });
                }}
                onClear={() => {
                  if (!activeSessionId) return;
                  return getCoreClient().dispatch({
                    name: "session.todo.clear",
                    payload: { sessionId: activeSessionId },
                  });
                }}
                onFocusTask={(item) => {
                  if (!activeSessionId) return;
                  void getCoreClient().dispatch({
                    name: "session.todo.update",
                    payload: { sessionId: activeSessionId, id: item.id, status: "active" },
                  });
                  setText(
                    t("composer.focusOnTaskPrompt", { task: item.text }),
                  );
                  requestAnimationFrame(() => editorRef.current?.focus());
                }}
              />
            </div>
          </div>
          <div
            className={cn(
              "relative bg-[var(--surface-raised)] transition-[min-height,border-color,background-color] duration-[180ms] ease-[var(--ease)]",
              isEmpty || todoItems.length > 0
                ? "rounded-t-[16px] border-t border-[var(--border)]"
                : "border-t border-transparent",
              sessionDragPreview?.hoveringComposer &&
                "bg-[color-mix(in_srgb,var(--brand)_4%,var(--surface-raised))]",
            )}
          >
            {quotes.length > 0 && (
              <ul className="ui-fade-in flex max-h-[132px] flex-col gap-1 overflow-y-auto px-3.5 pt-2.5">
                {quotes.map((quote) => (
                  <li
                    key={quote.id}
                    data-testid="composer-quote"
                    className="flex min-w-0 shrink-0 items-center gap-2 rounded-lg bg-[var(--hover)] py-0.5 pl-2.5 pr-1 text-[11.5px] text-[var(--fg-muted)]"
                  >
                    <TextQuote className="size-3.5 shrink-0" strokeWidth={1.5} />
                    <Tooltip content={quote.text.slice(0, 600)} side="top">
                      <span className="min-w-0 flex-1 truncate">
                        {quote.text.slice(0, 200).replace(/\s+/g, " ")}
                      </span>
                    </Tooltip>
                    <IconButton
                      small
                      label={t("composer.removeQuote")}
                      className="touch-target shrink-0"
                      onClick={() => {
                        setQuotes((prev) => prev.filter((item) => item.id !== quote.id));
                        editorRef.current?.focus();
                      }}
                    >
                      <X strokeWidth={1.5} />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
            {referencedSessions.length > 0 && (
              <div className="ui-fade-in flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5">
                {referencedSessions.map((ref) => (
                  <span
                    key={ref.sessionId}
                    className="inline-flex h-6 max-w-[240px] items-center gap-1 rounded-full bg-[var(--hover)] pl-2.5 pr-0.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--selected)]"
                  >
                    <Tooltip content={ref.title} side="top">
                      <button
                        type="button"
                        onClick={() =>
                          void dispatchDeepLinkUri(
                            buildSessionDeepLinkUri(ref.sessionId),
                            "ui",
                          )
                        }
                        className="inline-flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left transition-colors duration-[120ms] hover:text-[var(--fg)]"
                      >
                        <MessageSquareQuote
                          className="size-3 shrink-0 text-[var(--fg-subtle)]"
                          strokeWidth={1.5}
                        />
                        <span className="truncate">{ref.title}</span>
                      </button>
                    </Tooltip>
                    <button
                      type="button"
                      onClick={() =>
                        setReferencedSessions((prev) =>
                          prev.filter((x) => x.sessionId !== ref.sessionId),
                        )
                      }
                      aria-label={t("composer.removeSessionRef", {
                        title: ref.title,
                      })}
                      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--selected)] hover:text-[var(--fg)]"
                    >
                      <X className="size-2.5" strokeWidth={1.75} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <ComposerAttachmentStrip
              items={attachments}
              cwd={cwdPath}
              onRemove={removeAttachment}
            />

            <ComposerEditor
              ref={editorRef}
              value={text}
              tokens={inlineTokens}
              disabled={!connected || !sessionRuntimeAvailable}
              ariaLabel={t("composer.inputLabel")}
              ghostText={sessionRuntimeAvailable ? activeGhostSuggestion : undefined}
              ghostHintLabel="Tab"
              completion={
                wordCompletion ? { at: cursorPos, text: wordCompletion } : undefined
              }
              placeholder={
                connected
                  ? attachments.length > 0
                    ? t("composer.placeholderWithImages")
                    : t("composer.placeholder")
                  : connectionState === "connecting"
                    ? t("composer.connecting")
                    : t("composer.disconnected")
              }
              skillClickHint={t("composer.openSkillInInspector")}
              fileClickHint={t("composer.openFileInInspector")}
              gitClickHint={t("composer.openGitDiffInInspector")}
              onChange={handleEditorChange}
              onSelectionChange={handleEditorSelectionChange}
              onCompositionChange={setComposing}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              onTokenClick={handleTokenClick}
              className={cn(
                "min-h-[64px] px-4 pb-1.5 transition-[padding] duration-[180ms] ease-[var(--ease)]",
                attachments.length > 0 ? "pt-2.5" : "pt-3.5",
              )}
            />

            <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
              <div className="flex min-w-0 flex-1 items-center gap-1">
                <ComposerAddMenu
                  cwdPath={cwdPath}
                  summary={summary}
                  onAttachFiles={handleAttachFiles}
                  onAttachFolder={handleAttachFolder}
                  onAttachImages={handleAttachImages}
                  onStartMention={handleStartMention}
                  onStartAction={handleStartAction}
                  onInsertToolMention={handleInsertToolMention}
                  onOpenAddMcp={handleOpenAddMcp}
                />

                <ModelPicker
                  open={modelPickerOpen}
                  onOpenChange={setModelPickerOpen}
                  side="top"
                  align="start"
                  globalShortcut
                  hideTriggerEffort
                />
                {/* Compact: effort opens its own bottom sheet, so it sits in the tray (no popover-in-popover). */}
                <ThinkingEffortPicker onOpenModelPicker={handleOpenModelPicker} />
                <PrivacyUnsupportedBadge />
                {compactTray && (
                  <Popover open={trayMoreOpen} onOpenChange={setTrayMoreOpen}>
                    <PopoverTrigger asChild>
                      <IconButton
                        label={t("composer.moreControls")}
                        className={cn(
                          "touch-target !size-7 shrink-0 rounded-full",
                          trayMoreOpen && "bg-[var(--selected)] text-[var(--fg)]",
                        )}
                      >
                        <MoreHorizontal strokeWidth={1.5} className="!size-4" />
                      </IconButton>
                    </PopoverTrigger>
                    <PopoverContent
                      side="top"
                      align="start"
                      sideOffset={8}
                      className="flex flex-col items-start gap-0.5 p-1.5"
                    >
                      <PermissionPicker align="start" />
                    </PopoverContent>
                  </Popover>
                )}
                {prefixConfig.shellPrefix &&
                  attachments.length === 0 &&
                  referencedSessions.length === 0 &&
                  quotes.length === 0 &&
                  text.trimStart().startsWith("!") && (() => {
                    const isLocalOnly = text.trimStart().startsWith("!!");
                    return (
                      <Tooltip
                        content={
                          isLocalOnly
                            ? t("shell.composerLocalOnlyTooltip")
                            : t("shell.composerAiVisibleTooltip")
                        }
                        side="top"
                      >
                        <button
                          type="button"
                          data-testid="composer-shell-mode-pill"
                          onClick={() => {
                            setText((cur) => {
                              const leadMatch = /^(\s*)(!!?)(.*)$/s.exec(cur);
                              if (!leadMatch) return cur;
                              const nextBang = leadMatch[2] === "!!" ? "!" : "!!";
                              return `${leadMatch[1]}${nextBang}${leadMatch[3]}`;
                            });
                            requestAnimationFrame(() => editorRef.current?.focus());
                          }}
                          className={cn(
                            "ui-fade-in ml-0.5 inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors duration-[120ms]",
                            isLocalOnly
                              ? "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                              : "border-[color-mix(in_srgb,var(--tone-bash)_24%,transparent)] bg-[color-mix(in_srgb,var(--tone-bash)_10%,transparent)] text-[var(--tone-bash)] hover:bg-[color-mix(in_srgb,var(--tone-bash)_16%,transparent)]",
                          )}
                        >
                          {isLocalOnly ? (
                            <EyeOff className="size-3" strokeWidth={1.5} />
                          ) : (
                            <Eye className="size-3" strokeWidth={1.5} />
                          )}
                          <span>
                            {isLocalOnly
                              ? t("shell.composerLocalOnly")
                              : t("shell.composerAiVisible")}
                          </span>
                        </button>
                      </Tooltip>
                    );
                  })()}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {!compactTray && <PermissionPicker />}
                {isRunning ? (
                  <>
                    {canQueueOrSteer && (
                      <>
                        <IconButton
                          label={
                            supportsSteer
                              ? t("composer.queue.steerAction")
                              : t("composer.steerUnsupported")
                          }
                          shortcut={supportsSteer ? formatKeybindingDisplay("Mod+Enter") : undefined}
                          variant="secondary"
                          disabled={!supportsSteer}
                          className="touch-target !size-8 rounded-full text-[var(--brand)]"
                          onClick={() => submit("steer")}
                        >
                          <Zap className="!size-3.5" strokeWidth={1.8} />
                        </IconButton>
                        <IconButton
                          label={t("composer.queue.enqueue")}
                          shortcut={formatKeybindingDisplay("Enter")}
                          variant="send"
                          className="touch-target !size-8 rounded-full"
                          onClick={() => submit("queue")}
                        >
                          <ArrowUp className="!size-4" strokeWidth={2} />
                        </IconButton>
                      </>
                    )}
                    <IconButton
                      label={t("composer.stop")}
                      shortcut="Esc"
                      variant={
                        hasActivePendingApproval || canQueueOrSteer
                          ? "secondary"
                          : "send"
                      }
                      className="touch-target !size-8 rounded-full"
                      onClick={() => void abortActive()}
                    >
                      <Square className="!size-2.5 fill-current" />
                    </IconButton>
                  </>
                ) : (
                  <IconButton
                    label={t("composer.send")}
                    shortcut={formatKeybindingDisplay("Enter")}
                    variant="send"
                    className="touch-target !size-8 rounded-full"
                    disabled={!canSend}
                    onClick={() => submit("auto")}
                  >
                    <ArrowUp strokeWidth={2} className="!size-4" />
                  </IconButton>
                )}
                <SendOptionsMenu
                  options={waysToSend}
                  shortcutsTaken={dockedApproval ? ["steer", "newThread"] : []}
                  onSelect={(id) => {
                    if (id === "newThread") submitToNewThread();
                    else submit(id === "send" ? "auto" : id);
                  }}
                />
              </div>
            </div>
          </div>
        </div>

        <ErrorBoundary
          fallback={
            <div className="mt-1.5 h-[22px] shrink-0" aria-hidden="true" />
          }
        >
          <StatusLine
            sessionId={
              activeSessionId && !isDraftSessionId(activeSessionId)
                ? activeSessionId
                : null
            }
            cwdPath={cwdPath}
            isEmpty={isEmpty}
          />
        </ErrorBoundary>
      </div>

      {addMcpOpen && (
        <Suspense fallback={null}>
          <AddMcpDialog
            open={addMcpOpen}
            mode={activeProject ? "project" : "global"}
            projectName={activeProject?.name}
            projectPath={activeProject?.path}
            onClose={() => setAddMcpOpen(false)}
            onAdded={() => void reloadCapabilities()}
          />
        </Suspense>
      )}
    </div>
  );
});
