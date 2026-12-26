import { AlertTriangle, Play, RotateCw, Undo2 } from "lucide-react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";

export interface InterruptedCardProps {
  readonly messageId: string;
  readonly interruptReason?: "user" | "restart" | "system";
  readonly rollbackUserMessageId?: string;
  readonly onContinue?: () => void;
  readonly onRetry?: (messageId: string) => void;
  readonly onRollback?: (
    userMessageId: string,
    options?: { readonly defaultRestoreFiles?: boolean },
  ) => unknown;
}

export const InterruptedCard = memo(function InterruptedCard({
  messageId,
  interruptReason,
  rollbackUserMessageId,
  onContinue,
  onRetry,
  onRollback,
}: InterruptedCardProps) {
  const { t } = useTranslation();
  const titleKey =
    interruptReason === "system"
      ? "stream.interruptedSystemTitle"
      : "stream.interruptedTitle";
  const detailKey =
    interruptReason === "system"
      ? "stream.interruptedSystemDetail"
      : "stream.interruptedDetail";

  // Historical interrupted turn (already continued/retried): keep as quiet as "Stopped".
  if (!onContinue) {
    return (
      <div
        role="status"
        className="inline-flex items-center gap-1.5 text-[12px] text-[var(--fg-subtle)]"
      >
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-[var(--fg-subtle)]/55"
        />
        <span>{t("stream.interruptedHistoryLabel")}</span>
      </div>
    );
  }

  return (
    <div
      role="status"
      className="ui-fade-up flex flex-col gap-2.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5 shadow-[var(--shadow-card)] sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangle
          className="size-3.5 shrink-0 text-[var(--warning)]"
          strokeWidth={1.65}
        />

        <div className="min-w-0 text-[12.5px]">
          <span className="font-medium tracking-[-0.01em] text-[var(--fg)]">
            {t(titleKey)}
          </span>
          <span className="ml-1.5 text-[12px] text-[var(--fg-muted)]">
            {t(detailKey)}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
        {rollbackUserMessageId && onRollback && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              void onRollback(rollbackUserMessageId, { defaultRestoreFiles: true })
            }
          >
            <Undo2 className="size-3.5" strokeWidth={1.5} />
            {t("stream.interruptedRestoreFiles")}
          </Button>
        )}
        {onRetry && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onRetry(messageId)}
          >
            <RotateCw className="size-3.5" strokeWidth={1.5} />
            {t("stream.retry")}
          </Button>
        )}
        <Button variant="secondary" size="sm" onClick={onContinue}>
          <Play className="size-3.5" strokeWidth={1.5} />
          {t("stream.interruptedContinue")}
        </Button>
      </div>
    </div>
  );
});
