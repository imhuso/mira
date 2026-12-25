import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { userPromptCleanText } from "../../lib/user-start-display.ts";
import type { ChatMessage } from "../../store/session/types.ts";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";

export interface RewindPointMeta {
  readonly turnsFromHere: number;
  readonly changedFilesFromHere: number;
}

export interface RewindPickerProps {
  readonly open: boolean;
  /** User messages of the active session, oldest first. */
  readonly messages: readonly ChatMessage[];
  /** Turns and changed files from each user message to the end (keyed by message id). */
  readonly meta: ReadonlyMap<string, RewindPointMeta>;
  /** Opens the rollback confirmation dialog for the picked message. */
  readonly onPick: (userMessageId: string) => void;
  readonly onClose: () => void;
}

/** Esc Esc rewind point list: newest at the bottom and preselected; ↑↓ move, Enter opens rollback confirmation. */
export function RewindPicker({ open, messages, meta, onPick, onClose }: RewindPickerProps) {
  const { t } = useTranslation();
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Reset only when the picker opens; live message updates keep the current selection.
    if (open) setIndex(Math.max(0, messages.length - 1));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${index}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, index]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || messages.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => Math.min(messages.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = messages[index];
      if (target) onPick(target.id);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={t("stream.rewindPicker.title")}
      size="md"
      align="top"
      testId="rewind-picker"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        listRef.current?.focus();
      }}
    >
      <DialogHeader
        leading={
          <span className="text-[13px] font-medium text-[var(--fg)]">
            {t("stream.rewindPicker.title")}
          </span>
        }
        onClose={onClose}
      />
      <div
        ref={listRef}
        role="listbox"
        tabIndex={0}
        aria-label={t("stream.rewindPicker.title")}
        aria-activedescendant={
          messages[index] ? `rewind-option-${messages[index]!.id}` : undefined
        }
        onKeyDown={handleKeyDown}
        className="h-[320px] overflow-y-auto px-2 pb-2 outline-none"
      >
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[13px] text-[var(--fg-subtle)]">
            {t("stream.rewindPicker.empty")}
          </div>
        ) : (
          messages.map((m, i) => (
            <div
              key={m.id}
              id={`rewind-option-${m.id}`}
              role="option"
              aria-selected={i === index}
              data-index={i}
              onMouseEnter={() => setIndex(i)}
              onClick={() => onPick(m.id)}
              className={cn(
                "flex h-9 cursor-default items-center gap-2 rounded-[8px] px-3 text-[13px] text-[var(--fg)] transition-colors duration-[120ms] ease-[var(--ease)]",
                i === index && "bg-[var(--hover)]",
              )}
            >
              <span className="w-6 shrink-0 text-right font-mono text-[11px] text-[var(--fg-subtle)]">
                {i + 1}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {userPromptCleanText(m).trim() ||
                  t("stream.rewindPicker.attachmentsOnly", {
                    count: m.attachments?.length ?? 0,
                  })}
              </span>
              {(() => {
                const rowMeta = meta.get(m.id);
                if (!rowMeta) return null;
                return (
                  <span className="flex shrink-0 items-center gap-2 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                    <span>
                      {t("stream.rewindPicker.turnsAfter", {
                        count: Math.max(1, rowMeta.turnsFromHere),
                      })}
                    </span>
                    {rowMeta.changedFilesFromHere > 0 && (
                      <span>
                        {t("stream.rewindPicker.files", {
                          count: rowMeta.changedFilesFromHere,
                        })}
                      </span>
                    )}
                  </span>
                );
              })()}
            </div>
          ))
        )}
      </div>
      <div className="border-t border-[var(--border)] px-4 py-2 text-[11.5px] text-[var(--fg-subtle)]">
        {t("stream.rewindPicker.footer")}
      </div>
    </Dialog>
  );
}
