import { copyText } from "../../lib/clipboard.ts";
import {
  Check,
  ChevronRight,
  Copy,
  CornerDownRight,
  ExternalLink,
  HelpCircle,
  Send,
  Terminal,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

export interface BtwNoteTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface BtwNoteItem {
  readonly id: string;
  readonly kind: "btw" | "shell" | "python";
  readonly title: string;
  readonly answer: string;
  readonly loading?: boolean;
  readonly error?: string;
  readonly turns?: readonly BtwNoteTurn[];
  readonly includeInContext?: boolean;
}

export function BtwNotesPanel({
  notes,
  onDismiss,
  onFollowUp,
  onInjectToSession,
  onForkToNewSession,
}: {
  readonly notes: readonly BtwNoteItem[];
  readonly onDismiss: (id: string) => void;
  readonly onFollowUp: (id: string, question: string) => Promise<void>;
  readonly onInjectToSession: (note: BtwNoteItem) => void;
  readonly onForkToNewSession: (note: BtwNoteItem) => void;
}) {
  const { t } = useTranslation();
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [followUpDrafts, setFollowUpDrafts] = useState<Record<string, string>>({});

  if (notes.length === 0) return null;

  const toggleCollapse = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCopy = (note: BtwNoteItem) => {
    void copyText(note.answer).catch(() => {});
    setCopiedId(note.id);
    setTimeout(() => {
      setCopiedId((cur) => (cur === note.id ? null : cur));
    }, 1500);
  };

  const dismissLabel = t("composer.btw.dismiss");
  const sendFollowUpLabel = t("composer.btw.sendFollowUp");

  return (
    <div data-testid="btw-notes-panel" className="mb-2 space-y-1.5">
      {notes.map((note) => {
        const collapsed = collapsedIds.has(note.id);
        const draft = followUpDrafts[note.id] ?? "";
        return (
          <div
            key={note.id}
            className="ui-fade-in overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] text-[12.5px]"
          >
            <div className="flex h-8 items-center gap-1.5 px-3">
              <button
                type="button"
                aria-expanded={!collapsed}
                onClick={() => toggleCollapse(note.id)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[6px] py-0.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                <ChevronRight
                  className={cn(
                    "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                    !collapsed && "rotate-90",
                  )}
                  strokeWidth={1.5}
                />
                {note.kind === "btw" ? (
                  <HelpCircle
                    className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                ) : (
                  <Terminal
                    className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                )}
                <span className="truncate font-medium text-[var(--fg)]">
                  {note.title}
                </span>
                {note.loading && (
                  <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                    {t("composer.btw.processing")}
                  </span>
                )}
                {note.includeInContext === false && (
                  <span className="shrink-0 rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-subtle)]">
                    {t("composer.btw.localOnly")}
                  </span>
                )}
              </button>

              <IconButton
                small
                label={dismissLabel}
                onClick={() => onDismiss(note.id)}
              >
                <X className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            </div>

            <div
              className="ui-disclosure"
              data-open={!collapsed ? "true" : "false"}
            >
              <div
                className="ui-disclosure-inner"
                inert={collapsed || undefined}
              >
                <div className="space-y-2 border-t border-[var(--border)] px-3 py-2">
                  {note.error ? (
                    <div className="text-[12px] text-[var(--danger)]">
                      {note.error}
                    </div>
                  ) : (
                    <pre
                      className={cn(
                        "max-h-48 overflow-auto whitespace-pre-wrap text-[12.5px] leading-[19px] text-[var(--fg)] [overflow-wrap:anywhere]",
                        note.kind !== "btw" && "font-mono text-[12px]",
                      )}
                    >
                      {note.answer ||
                        (note.loading
                          ? t("composer.btw.generating")
                          : t("composer.btw.noOutput"))}
                    </pre>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11.5px]"
                        onClick={() => handleCopy(note)}
                      >
                        {copiedId === note.id ? (
                          <Check
                            className="size-3 text-[var(--success)]"
                            strokeWidth={1.75}
                          />
                        ) : (
                          <Copy className="size-3" strokeWidth={1.5} />
                        )}
                        <span>
                          {copiedId === note.id
                            ? t("code.copied")
                            : t("code.copy")}
                        </span>
                      </Button>
                      {note.kind === "btw" && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[11.5px]"
                            onClick={() => onInjectToSession(note)}
                          >
                            <CornerDownRight
                              className="size-3"
                              strokeWidth={1.5}
                            />
                            <span>
                              {t("composer.btw.injectToSession")}
                            </span>
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[11.5px]"
                            onClick={() => onForkToNewSession(note)}
                          >
                            <ExternalLink
                              className="size-3"
                              strokeWidth={1.5}
                            />
                            <span>
                              {t("composer.btw.forkToNewSession")}
                            </span>
                          </Button>
                        </>
                      )}
                    </div>

                    {note.kind === "btw" && !note.loading && (
                      <form
                        className="flex min-w-[200px] flex-1 items-center gap-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const q = draft.trim();
                          if (!q) return;
                          setFollowUpDrafts((prev) => ({
                            ...prev,
                            [note.id]: "",
                          }));
                          void onFollowUp(note.id, q);
                        }}
                      >
                        <input
                          type="text"
                          value={draft}
                          aria-label={t("composer.btw.followUpPlaceholder")}
                          onChange={(e) =>
                            setFollowUpDrafts((prev) => ({
                              ...prev,
                              [note.id]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (
                              e.key === "Enter" &&
                              (e.nativeEvent.isComposing || e.keyCode === 229)
                            ) {
                              e.preventDefault();
                            }
                          }}
                          placeholder={t("composer.btw.followUpPlaceholder")}
                          className="ui-input h-6 min-w-0 flex-1 px-2 text-[12px]"
                        />
                        <Tooltip content={sendFollowUpLabel} side="top">
                          <span className="inline-flex">
                            <Button
                              type="submit"
                              variant="secondary"
                              size="sm"
                              aria-label={sendFollowUpLabel}
                              disabled={!draft.trim()}
                              className="h-6 w-6 p-0 text-[11.5px]"
                            >
                              <Send className="size-3" strokeWidth={1.5} />
                            </Button>
                          </span>
                        </Tooltip>
                      </form>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
