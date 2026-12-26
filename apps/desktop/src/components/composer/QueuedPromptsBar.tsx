import { Clock, X, Zap } from "lucide-react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { QueuedPromptItem } from "../../store/session-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { Kbd } from "../ui/tooltip.tsx";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";

export interface QueuedPromptsBarProps {
  readonly items: readonly QueuedPromptItem[];
  readonly onSteer: (queueId: string) => void;
  readonly onEditBack: (item: QueuedPromptItem) => void;
  readonly onRemove: (queueId: string) => void;
}

/**
 * Messages waiting behind the running turn, stacked above the input as one pill each: clock icon,
 * one-line text, the total on the first pill when several wait, and an Edit control (⌥↑ edits the
 * newest) that pulls the message, with its images, back into the input.
 */
export const QueuedPromptsBar = memo(function QueuedPromptsBar({
  items,
  onSteer,
  onEditBack,
  onRemove,
}: QueuedPromptsBarProps) {
  const { t } = useTranslation();

  if (items.length === 0) return null;
  const lastIdx = items.length - 1;

  return (
    <ul
      aria-label={t("composer.queue.title", { count: items.length })}
      className="ui-fade-up mb-2 flex flex-col gap-1"
    >
      {items.map((item, idx) => {
        const preview =
          item.text.trim().replace(/\s+/g, " ") ||
          (item.attachments?.length
            ? t("composer.queue.imageOnly", { count: item.attachments.length })
            : "");
        return (
          <li
            key={item.id}
            className="flex h-8 items-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] pr-1 pl-2.5 text-[12.5px] shadow-[var(--shadow-control)]"
          >
            <Clock
              aria-hidden="true"
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <span className="min-w-0 flex-1 truncate text-[var(--fg-muted)]">{preview}</span>
            {idx === 0 && items.length > 1 && (
              <span className="shrink-0 rounded-full bg-[var(--hover)] px-1.5 text-[11px] leading-[18px] text-[var(--fg-subtle)] tabular-nums">
                {t("composer.queue.title", { count: items.length })}
              </span>
            )}
            <button
              type="button"
              onClick={() => onEditBack(item)}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
            >
              {idx === lastIdx && <Kbd>{formatKeybindingDisplay("Alt+↑")}</Kbd>}
              <span>{t("composer.queue.edit")}</span>
            </button>
            <IconButton small label={t("composer.queue.steerAction")} onClick={() => onSteer(item.id)}>
              <Zap className="size-3.5 text-[var(--brand)]" strokeWidth={1.5} />
            </IconButton>
            <IconButton small label={t("composer.queue.remove")} onClick={() => onRemove(item.id)}>
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </li>
        );
      })}
    </ul>
  );
});
