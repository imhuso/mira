import { Check, ChevronDown, Clock, Pencil, Send, StickyNote, Trash2 } from "lucide-react";
import { IconButton } from "./ui/icon-button.tsx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import {
  countNoteChars,
  formatNoteRelativeTime,
  isSessionNotePossiblyStale,
  noteSingleLinePreview,
  SESSION_NOTE_MAX_LENGTH,
} from "../lib/session-note.ts";
import { usePresence } from "../lib/use-ui-motion.ts";
import { useSessionStore } from "../store/session-store.ts";
import { toast } from "../store/toast-store.ts";
import { Button } from "./ui/button.tsx";

export interface SessionNoteBannerProps {
  readonly sessionId: string;
  /** Inline editor state, shared with the top-bar `SessionNoteButton`. */
  readonly editing: boolean;
  readonly onEditingChange: (editing: boolean) => void;
}

/**
 * Note card pinned above the message stream, as wide as the thread column.
 * Reading: collapsible, long text scrolls inside a capped body.
 * Editing: happens in place (no popover), textarea grows with the text.
 */
export function SessionNoteBanner({
  sessionId,
  editing,
  onEditingChange,
}: SessionNoteBannerProps) {
  const { t, i18n } = useTranslation();
  const session = useSessionStore((s) => s.sessionsById[sessionId]);
  const setSessionNote = useSessionStore((s) => s.setSessionNote);
  const clearSessionNote = useSessionStore((s) => s.clearSessionNote);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const queuePrompt = useSessionStore((s) => s.queuePrompt);

  // Quiet by default: the pinned note stays a single summary row until the user
  // expands it (or opens the inline editor, which always expands).
  const [expandedBySession, setExpandedBySession] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [busy, setBusy] = useState<"valid" | "clear" | "send" | "save" | null>(
    null,
  );
  const [draft, setDraft] = useState("");
  const [fullText, setFullText] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLParagraphElement>(null);

  const note = session?.note;

  useEffect(() => {
    if (!editing) return;
    setDraft(note?.text ?? "");
    const el = textareaRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
    // Seed only when the editor opens; later note updates must not clobber typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, sessionId]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || !editing) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft, editing]);

  const noteText = session?.note?.text;
  useLayoutEffect(() => {
    setFullText(false);
  }, [sessionId, noteText]);
  // Measure against the clamped height so the "show all" toggle only appears when needed.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => setOverflowing(el.scrollHeight > el.clientHeight + 1 || fullText);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [noteText, fullText, editing]);

  const presence = usePresence(Boolean(note) || editing, 180);
  if (!presence.mounted || !session) return null;

  const collapsed = !editing && expandedBySession[sessionId] !== true;
  const toggleCollapsed = () => {
    if (editing) return;
    setExpandedBySession((prev) => ({
      ...prev,
      [sessionId]: prev[sessionId] !== true,
    }));
  };

  const stale = note ? isSessionNotePossiblyStale(session) : false;
  const authorLabel = note
    ? note.author === "agent"
      ? t("sessionNote.authorAgent")
      : t("sessionNote.authorUser")
    : null;
  const updatedRelative = note
    ? formatNoteRelativeTime(note.updatedAt, i18n.language)
    : null;

  const trimmed = draft.trim();
  const charCount = countNoteChars(draft);
  const tooLong = charCount > SESSION_NOTE_MAX_LENGTH;
  const canSave =
    busy === null && trimmed.length > 0 && !tooLong && trimmed !== note?.text;

  const run = async (
    kind: NonNullable<typeof busy>,
    action: () => Promise<unknown>,
    successKey: string,
  ) => {
    if (busy) return;
    setBusy(kind);
    try {
      await action();
      toast.success(t(successKey));
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleSave = () => {
    if (!canSave) return;
    void run(
      "save",
      async () => {
        await setSessionNote(sessionId, trimmed);
        onEditingChange(false);
      },
      "sessionNote.savedToast",
    );
  };

  const handleClear = () =>
    void run(
      "clear",
      async () => {
        await clearSessionNote(sessionId);
        onEditingChange(false);
      },
      "sessionNote.clearedToast",
    );

  const handleSendToAgent = () => {
    if (!note) return;
    const running = session.status === "running";
    void run(
      "send",
      () => (running ? queuePrompt(note.text) : sendPrompt(note.text)),
      running ? "sessionNote.queuedToAgentToast" : "sessionNote.sentToAgentToast",
    );
  };

  return (
    <div
      data-state={presence.closing ? "closed" : "open"}
      className="ui-fade-up mira-thread-gutter shrink-0 pt-2 pb-1"
    >
      <div className="mira-thread-col">
        <div
          className={cn(
            "group/note rounded-[12px] border bg-[var(--surface-raised)] shadow-[var(--shadow-card)] transition-[border-color,box-shadow] duration-[160ms] ease-[var(--ease)]",
            editing
              ? "border-[var(--border-strong)]"
              : stale
                ? "border-[color-mix(in_srgb,var(--warning)_28%,var(--border))]"
                : "border-[var(--border)]",
          )}
        >
          <div className="flex h-9 items-center gap-1 pr-1.5 pl-3">
            <button
              type="button"
              onClick={toggleCollapsed}
              aria-expanded={!collapsed}
              aria-label={
                collapsed ? t("sessionNote.expand") : t("sessionNote.collapse")
              }
              className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none"
            >
              <StickyNote
                className={cn(
                  "size-3.5 shrink-0",
                  stale ? "text-[var(--warning)]" : "text-[var(--brand)]",
                )}
                strokeWidth={1.5}
                aria-hidden
              />
              <span className="shrink-0 text-[12.5px] font-medium text-[var(--fg)]">
                {t("sessionNote.title")}
              </span>
              {collapsed && note ? (
                <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--fg-muted)]">
                  {noteSingleLinePreview(note)}
                </span>
              ) : (
                <span className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] text-[var(--fg-subtle)]">
                  {authorLabel && <span>{authorLabel}</span>}
                  {authorLabel && updatedRelative && <span aria-hidden>·</span>}
                  {updatedRelative && <span className="tabular-nums">{updatedRelative}</span>}
                  {stale && !editing && (
                    <Clock className="size-3 text-[var(--warning)]" strokeWidth={1.5} aria-label={t("sessionNote.possiblyStale")} />
                  )}
                </span>
              )}
            </button>

            {note && !editing && (
              <div className="flex shrink-0 items-center gap-0.5">
                <IconButton
                  small
                  label={t("sessionNote.sendToAgent")}
                  disabled={busy !== null}
                  onClick={handleSendToAgent}
                >
                  <Send className="size-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  small
                  label={t("sessionNote.editLabel")}
                  disabled={busy !== null}
                  onClick={() => onEditingChange(true)}
                >
                  <Pencil className="size-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  small
                  label={t("sessionNote.clear")}
                  disabled={busy !== null}
                  onClick={handleClear}
                  className="hover:text-[var(--danger)]"
                >
                  <Trash2 className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            )}
            {!editing && (
              <IconButton
                small
                label={collapsed ? t("sessionNote.expand") : t("sessionNote.collapse")}
                onClick={toggleCollapsed}
              >
                <ChevronDown
                  className={cn(
                    "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                    collapsed && "-rotate-90",
                  )}
                  strokeWidth={1.5}
                />
              </IconButton>
            )}
          </div>

          <div className="ui-disclosure" data-open={!collapsed}>
            <div className="ui-disclosure-inner" inert={collapsed || undefined}>
              <div className="px-3 pb-3">
                {editing ? (
                  <>
                    <textarea
                      ref={textareaRef}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                          e.preventDefault();
                          handleSave();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          onEditingChange(false);
                        }
                      }}
                      rows={3}
                      placeholder={t("sessionNote.placeholder")}
                      disabled={busy !== null}
                      className={cn(
                        "ui-input block max-h-[min(50vh,420px)] min-h-[72px] w-full resize-none overflow-y-auto rounded-[8px] py-2 pr-2.5 pl-[21px] text-[13px] leading-[1.6] [@media(pointer:coarse)]:text-[16px]",
                      )}
                    />
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span
                        className={cn(
                          "min-w-0 truncate text-[11px] tabular-nums",
                          tooLong
                            ? "font-medium text-[var(--danger)]"
                            : "text-[var(--fg-subtle)]",
                        )}
                      >
                        {tooLong
                          ? t("sessionNote.tooLong", { max: SESSION_NOTE_MAX_LENGTH })
                          : t("sessionNote.charCount", {
                              count: charCount,
                              max: SESSION_NOTE_MAX_LENGTH,
                            })}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => onEditingChange(false)}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={!canSave}
                          onClick={handleSave}
                        >
                          {busy === "save" ? t("sessionNote.saving") : t("sessionNote.save")}
                        </Button>
                      </div>
                    </div>
                  </>
                ) : note ? (
                  <>
                    <div className="relative">
                      <p
                        ref={bodyRef}
                        onDoubleClick={() => onEditingChange(true)}
                        className={cn(
                          "pl-[22px] whitespace-pre-wrap break-words text-[13px] leading-[1.6] text-[var(--fg)]",
                          fullText
                            ? "max-h-[min(50vh,420px)] overflow-y-auto"
                            : "max-h-[calc(13px*1.6*5)] overflow-hidden",
                        )}
                      >
                        {note.text}
                      </p>
                      {overflowing && !fullText && (
                        <div
                          aria-hidden
                          className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-[var(--surface-raised)] to-transparent"
                        />
                      )}
                    </div>
                    {overflowing && (
                      <button
                        type="button"
                        onClick={() => setFullText((v) => !v)}
                        className="mt-1 ml-[22px] cursor-pointer rounded-[5px] text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
                      >
                        {fullText ? t("sessionNote.showLess") : t("sessionNote.showAll")}
                      </button>
                    )}
                    {stale && (
                      <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[8px] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] py-1 pr-1 pl-[22px] text-[12px] text-[var(--fg-muted)]">
                        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                          <Clock className="size-3 shrink-0 text-[var(--warning)]" strokeWidth={1.5} aria-hidden />
                          {t("sessionNote.possiblyStale")}
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() =>
                            void run(
                              "valid",
                              () => setSessionNote(sessionId, note.text),
                              "sessionNote.stillValidToast",
                            )
                          }
                        >
                          <Check className="size-3.5" strokeWidth={1.5} aria-hidden />
                          <span>{t("sessionNote.stillValid")}</span>
                        </Button>
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
