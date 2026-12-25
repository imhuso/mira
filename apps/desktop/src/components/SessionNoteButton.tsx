import { StickyNote } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { useSessionStore } from "../store/session-store.ts";
import { Tooltip } from "./ui/tooltip.tsx";

export interface SessionNoteButtonProps {
  readonly sessionId: string;
  readonly editing: boolean;
  readonly onEditingChange: (editing: boolean) => void;
  readonly hideWhenEmpty?: boolean;
}

/** Top-bar toggle for the inline note editor rendered by `SessionNoteBanner`. */
export function SessionNoteButton({
  sessionId,
  editing,
  onEditingChange,
  hideWhenEmpty = false,
}: SessionNoteButtonProps) {
  const { t } = useTranslation();
  const hasNote = useSessionStore((s) => Boolean(s.sessionsById[sessionId]?.note));
  if (hideWhenEmpty && !hasNote && !editing) return null;
  const label = hasNote ? t("sessionNote.editLabel") : t("sessionNote.addLabel");

  return (
    <Tooltip content={label} side="bottom">
      <button
        type="button"
        aria-label={label}
        aria-pressed={editing}
        onClick={() => onEditingChange(!editing)}
        className={cn(
          "touch-target relative inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
          editing && "bg-[var(--hover)]",
          hasNote ? "text-[var(--brand)]" : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
        )}
      >
        <StickyNote className="h-[14px] w-[14px]" strokeWidth={1.5} aria-hidden />
        {hasNote && (
          <span
            aria-hidden
            className="pointer-events-none absolute right-1 top-1 h-[5px] w-[5px] rounded-full bg-[var(--brand)]"
          />
        )}
      </button>
    </Tooltip>
  );
}
