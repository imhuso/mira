import { CircleHelp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { Tooltip } from "./tooltip.tsx";

/**
 * Constant-size “?” icon next to a field label; hover/focus reveals a multi-line explanation.
 * Visual box stays 16×16 (no layout shift) while the hit area expands to 28×28 via `after`.
 */
export function FieldHint({
  label,
  content,
  className,
}: {
  readonly label: string;
  readonly content: string;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  return (
    <Tooltip
      rich
      side="top"
      contentClassName="max-w-[240px] whitespace-normal break-words"
      content={<p className="text-[11.5px] leading-4 text-[var(--fg-muted)]">{content}</p>}
    >
      <button
        type="button"
        aria-label={t("common.fieldHint", { label })}
        className={cn(
          "relative inline-flex size-4 shrink-0 cursor-help items-center justify-center rounded-full text-[var(--fg-subtle)] outline-none transition-colors duration-[120ms] after:absolute after:-inset-1.5 after:content-[''] hover:text-[var(--fg-muted)] focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
          className,
        )}
      >
        <CircleHelp className="size-3.5" strokeWidth={1.5} aria-hidden />
      </button>
    </Tooltip>
  );
}
