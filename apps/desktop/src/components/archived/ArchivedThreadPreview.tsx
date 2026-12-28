import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArchiveRestore,
  Clock,
  Copy,
  FileDiff,
  Folder,
  FolderDown,
  GitBranch,
  MessageSquare,
  Trash2,
  Users,
  Wrench,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import {
  lookupSlashCommandEntry,
  useSlashCommandCatalog,
} from "../../lib/slash-command-catalog.ts";
import { splitUserMessageTokens } from "../../lib/user-message-tokens.ts";
import { resolveUserStartPrompt } from "../../lib/user-start-display.ts";
import { useDelayedLoading } from "../../lib/use-ui-motion.ts";
import {
  reconstructFromHistoryEvents,
  type PersistedHistoryEvent,
} from "../../store/session/stream-reducers.ts";
import type { ChatMessage } from "../../store/session/types.ts";
import {
  getCoreClient,
  useSessionStore,
  type SessionSummary,
} from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { ModelDisplay } from "../models/ModelDisplay.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { UserSlashToken } from "../stream/UserSlashToken.tsx";
import { LegacyStartLeading, UserStartMessage } from "../stream/UserStartMessage.tsx";
import {
  formatArchivedFullDateTime,
  formatArchivedModelLabel,
  type ResolvedArchivedProject,
} from "./archived-helpers.ts";

const MESSAGE_COLLAPSE_LIMIT = 420;

export interface ArchivedThreadPreviewProps {
  readonly session: SessionSummary | null;
  readonly title: string;
  readonly project: ResolvedArchivedProject | null;
  readonly isTeamMode: boolean;
  readonly busy?: boolean;
  readonly hideFooter?: boolean;
  readonly onOpenViewOnly?: () => void;
  readonly onRestoreAndOpen: () => void;
  readonly onRestoreOnly: () => void;
  readonly onCopyId: () => void;
  readonly onRequestDelete: () => void;
}

export function ArchivedThreadPreview({
  session,
  title,
  project,
  isTeamMode,
  busy = false,
  hideFooter = false,
  onOpenViewOnly,
  onRestoreAndOpen,
  onRestoreOnly,
  onCopyId,
  onRequestDelete,
}: ArchivedThreadPreviewProps) {
  const { t, i18n } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const storeMessages = useSessionStore((s) =>
    session ? s.messagesBySession[session.id] : undefined,
  );

  const cacheRef = useRef<Map<string, readonly ChatMessage[]>>(new Map());
  const [loadedMessages, setLoadedMessages] = useState<
    readonly ChatMessage[] | null
  >(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [expandedMsgIds, setExpandedMsgIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const previewScrollRef = useRef<HTMLDivElement>(null);

  const sessionId = session?.id ?? null;
  const slashCatalog = useSlashCommandCatalog(session?.cwd);

  useEffect(() => {
    setExpandedMsgIds(new Set());
    if (!sessionId) {
      setLoadedMessages(null);
      setLoading(false);
      setLoadFailed(false);
      return;
    }

    if (storeMessages && storeMessages.length > 0) {
      setLoadedMessages(storeMessages);
      setLoading(false);
      setLoadFailed(false);
      return;
    }

    const cached = cacheRef.current.get(sessionId);
    if (cached) {
      setLoadedMessages(cached);
      setLoading(false);
      setLoadFailed(false);
      return;
    }

    if (connectionState !== "connected") {
      setLoadedMessages([]);
      setLoading(false);
      setLoadFailed(false);
      return;
    }

    let cancelled = false;
    setLoadedMessages(null);
    setLoading(true);
    setLoadFailed(false);

    void getCoreClient()
      .query<
        {
          sessionId: string;
          tailLimit?: number;
          maxToolOutputChars?: number;
        },
        { sessionId: string; events: PersistedHistoryEvent[] }
      >({
        name: "session.history",
        params: {
          sessionId,
          tailLimit: 120,
          maxToolOutputChars: 12_000,
        },
      })
      .then((res) => {
        if (cancelled) return;
        const events = Array.isArray(res?.events) ? res.events : [];
        const { messages } = reconstructFromHistoryEvents(sessionId, events, {
          sessionRunning: false,
        });
        cacheRef.current.set(sessionId, messages);
        setLoadedMessages(messages);
      })
      .catch(() => {
        if (!cancelled) {
          setLoadFailed(true);
          setLoadedMessages([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [sessionId, storeMessages, connectionState]);

  const showSkeleton = useDelayedLoading(loading, 180, 260);
  const messages = storeMessages?.length
    ? storeMessages
    : (loadedMessages ?? []);
  const previewVirtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => previewScrollRef.current,
    estimateSize: () => 96,
    overscan: 6,
  });

  if (!session || !project) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-8 text-center">
        <div className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-subtle)]">
          <FolderDown className="size-4" strokeWidth={1.5} />
        </div>
        <p className="text-[13px] font-medium text-[var(--fg-muted)]">
          {t("settings.archivedModal.previewEmptyTitle")}
        </p>
        <p className="max-w-[280px] text-[12px] leading-[18px] text-[var(--fg-subtle)]">
          {t("settings.archivedModal.previewEmptyHint", {
            shortcut: formatKeybindingDisplay("Enter"),
          })}
        </p>
      </div>
    );
  }

  const modelLabel = formatArchivedModelLabel(session);
  const archivedAtText = formatArchivedFullDateTime(
    session.archivedAt ?? session.lastActiveAt ?? session.createdAt,
    i18n.language,
  );
  const createdAtText = formatArchivedFullDateTime(
    session.createdAt,
    i18n.language,
  );
  const recapSummary = session.recap?.text ?? session.outcome?.summary;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {/* Preview metadata header */}
      <div className="shrink-0 border-b border-[var(--border)] bg-[var(--surface-raised)] px-5 pt-3.5 pb-3">
        <div className="flex items-start gap-2">
          {isTeamMode && (
            <span className="mt-0.5 inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_10%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--tone-agent)]">
              <Users className="size-3 shrink-0" strokeWidth={1.5} />
              <span>{t("settings.archivedModal.teamBadge")}</span>
            </span>
          )}
          <h3 className="min-w-0 flex-1 line-clamp-2 text-[14px] font-medium leading-[20px] tracking-[-0.012em] text-[var(--fg)] select-text">
            {title}
          </h3>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--fg-muted)]">
          <Tooltip content={project.fullPath}>
            <span className="inline-flex max-w-[220px] items-center gap-1">
              <Folder
                className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
              <span className="truncate">{project.name}</span>
            </span>
          </Tooltip>

          {session.worktree?.branch && (
            <span className="inline-flex max-w-[160px] items-center gap-1 text-[var(--fg-subtle)]">
              <GitBranch className="size-3 shrink-0" strokeWidth={1.5} />
              <span className="truncate font-mono text-[11px]">
                {session.worktree.branch}
              </span>
            </span>
          )}

          {modelLabel && (
            <ModelDisplay
              model={
                session.servedModel?.id ??
                (session.model?.id
                  ? session.model.provider
                    ? `${session.model.provider}/${session.model.id}`
                    : session.model.id
                  : modelLabel)
              }
              effort={session.thinkingLevel}
              iconSize={12}
              mono
              detail
              className="max-w-[220px] text-[var(--fg-subtle)]"
              nameClassName="truncate text-[11px]"
            />
          )}

          {archivedAtText && (
            <Tooltip
              content={t("settings.archivedModal.createdAtLabel", {
                time: createdAtText,
              })}
            >
              <span className="inline-flex items-center gap-1 tabular-nums text-[var(--fg-subtle)]">
                <Clock className="size-3 shrink-0" strokeWidth={1.5} />
                <span>
                  {t("settings.archivedModal.archivedAtLabel", {
                    time: archivedAtText,
                  })}
                </span>
              </span>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Optional recap/outcome banner */}
      {recapSummary && (
        <div className="shrink-0 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--surface)_55%,transparent)] px-5 py-2.5">
          <p className="text-[11px] font-medium text-[var(--fg-subtle)]">
            {t("settings.archivedModal.previewRecapLabel")}
          </p>
          <p className="mt-0.5 text-[12px] leading-[18px] text-[var(--fg-muted)] select-text">
            {recapSummary}
          </p>
        </div>
      )}

      {/* Read-only transcript preview */}
      <div
        ref={previewScrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
      >
        {showSkeleton ? (
          <ListSkeleton rows={4} className="px-0" />
        ) : loadFailed ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center">
            <MessageSquare
              className="size-5 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <p className="text-[12.5px] text-[var(--fg-subtle)]">
              {t("settings.archivedModal.previewLoadFailed")}
            </p>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center">
            <MessageSquare
              className="size-5 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <p className="text-[12.5px] text-[var(--fg-subtle)]">
              {t("settings.archivedModal.previewNoMessages")}
            </p>
          </div>
        ) : (
          <div
            style={{
              height: `${previewVirtualizer.getTotalSize()}px`,
              position: "relative",
              width: "100%",
            }}
          >
            {previewVirtualizer.getVirtualItems().map((vRow) => {
              const msg = messages[vRow.index]!;
              const startPrompt = msg.role === "user" ? resolveUserStartPrompt(msg) : null;
              const legacyStart = startPrompt?.kind === "legacy" ? startPrompt : null;
              const trimmedText = (legacyStart ? legacyStart.restText : msg.text).trim();
              const isExpanded = expandedMsgIds.has(msg.id);
              const isLong = trimmedText.length > MESSAGE_COLLAPSE_LIMIT;
              const displayText =
                isLong && !isExpanded
                  ? `${trimmedText.slice(0, MESSAGE_COLLAPSE_LIMIT).trimEnd()}…`
                  : trimmedText;

              if (msg.role === "user") {
                return (
                  <div
                    key={msg.id}
                    data-index={vRow.index}
                    ref={previewVirtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    className="flex flex-col items-end gap-1.5 pb-3.5"
                  >
                    {startPrompt?.kind === "structured" && (
                      <UserStartMessage
                        messageId={msg.id}
                        text={msg.text}
                        display={startPrompt.display}
                        attachments={msg.attachments}
                        cwd={session.cwd}
                        textSizeClass="text-[12.5px]"
                      />
                    )}
                    {legacyStart && (
                      <LegacyStartLeading
                        messageId={msg.id}
                        skill={legacyStart.skill}
                        fullPrompt={legacyStart.fullPrompt}
                        cwd={session.cwd}
                      />
                    )}
                    {startPrompt?.kind !== "structured" && (!legacyStart || displayText) && (
                    <div className="max-w-[85%] rounded-[14px] bg-[var(--user-bubble)] px-3.5 py-2 text-[12.5px] leading-[19px] text-[var(--fg)] select-text">
                      {displayText ? (
                        <div
                          className={cn(
                            "whitespace-pre-wrap break-words",
                            isExpanded &&
                              "max-h-[280px] overflow-y-auto overscroll-contain pr-1",
                          )}
                        >
                          {splitUserMessageTokens(displayText, slashCatalog).map(
                            (segment, index) =>
                              segment.kind === "token" ? (
                                <UserSlashToken
                                  key={`token-${index}-${segment.token.from}`}
                                  token={segment.token}
                                  entry={lookupSlashCommandEntry(
                                    slashCatalog,
                                    segment.token,
                                  )}
                                />
                              ) : (
                                <span key={`text-${index}`}>{segment.text}</span>
                              ),
                          )}
                        </div>
                      ) : msg.attachments?.length ? (
                        <p className="text-[var(--fg-muted)]">
                          {t("settings.archivedModal.previewAttachment", {
                            count: msg.attachments.length,
                          })}
                        </p>
                      ) : null}
                      {isLong && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedMsgIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(msg.id)) next.delete(msg.id);
                              else next.add(msg.id);
                              return next;
                            })
                          }
                          className="mt-1 cursor-pointer text-[11px] font-medium text-[var(--brand)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                        >
                          {isExpanded
                            ? t("settings.archivedModal.previewShowLess")
                            : t("settings.archivedModal.previewShowMore")}
                        </button>
                      )}
                    </div>
                    )}
                  </div>
                );
              }

              const toolCount = msg.toolCalls.length;
              const changedCount = msg.changedFiles.length;

              return (
                <div
                  key={msg.id}
                  data-index={vRow.index}
                  ref={previewVirtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vRow.start}px)`,
                  }}
                  className="space-y-1.5 pb-3.5"
                >
                  {(toolCount > 0 || changedCount > 0) && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-subtle)]">
                      {toolCount > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 tabular-nums">
                          <Wrench className="size-3" strokeWidth={1.5} />
                          <span>
                            {t("settings.archivedModal.previewToolCalls", {
                              count: toolCount,
                            })}
                          </span>
                        </span>
                      )}
                      {changedCount > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 tabular-nums">
                          <FileDiff className="size-3" strokeWidth={1.5} />
                          <span>
                            {t("settings.archivedModal.previewChangedFiles", {
                              count: changedCount,
                            })}
                          </span>
                        </span>
                      )}
                    </div>
                  )}

                  {displayText && (
                    <div className="text-[12.5px] leading-[20px] text-[var(--fg)] select-text">
                      <p className="whitespace-pre-wrap break-words">
                        {displayText}
                      </p>
                      {isLong && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedMsgIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(msg.id)) next.delete(msg.id);
                              else next.add(msg.id);
                              return next;
                            })
                          }
                          className="mt-1 cursor-pointer text-[11px] font-medium text-[var(--brand)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                        >
                          {isExpanded
                            ? t("settings.archivedModal.previewShowLess")
                            : t("settings.archivedModal.previewShowMore")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Preview action footer */}
      {!hideFooter && (
        <footer className="flex h-12 shrink-0 items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--surface-raised)] px-5">
        <div className="flex items-center gap-1">
          <IconButton
            small
            label={t("sidebar.deleteThread")}
            disabled={busy}
            onClick={onRequestDelete}
            className="text-[var(--fg-subtle)] hover:text-[var(--danger)]"
          >
            <Trash2 strokeWidth={1.5} />
          </IconButton>
          <IconButton
            small
            label={t("sidebar.copyThreadId")}
            onClick={onCopyId}
            className="text-[var(--fg-subtle)] hover:text-[var(--fg)]"
          >
            <Copy strokeWidth={1.5} />
          </IconButton>
          {messages.length > 0 && (
            <span className="ml-1.5 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
              {t("settings.archivedModal.previewTurnCount", {
                count: messages.length,
              })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {onOpenViewOnly && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={onOpenViewOnly}
            >
              <MessageSquare className="size-3.5" strokeWidth={1.5} />
              <span>{t("settings.archivedModal.openWithoutRestore")}</span>
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={onRestoreOnly}
          >
            <ArchiveRestore className="size-3.5" strokeWidth={1.5} />
            <span>{t("settings.archivedModal.restoreOnly")}</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={onRestoreAndOpen}
          >
            <ArchiveRestore className="size-3.5" strokeWidth={1.5} />
            <span>{t("settings.archivedModal.restoreAndOpen")}</span>
            <span
              aria-hidden="true"
              className={cn("ml-0.5 text-[11px] opacity-70")}
            >
              {formatKeybindingDisplay("Enter")}
            </span>
          </Button>
        </div>
        </footer>
      )}
    </div>
  );
}
