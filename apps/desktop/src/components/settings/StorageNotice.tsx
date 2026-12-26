import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";

/** Inline error of one storage section, with an optional retry. */
export function StorageNotice({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--fg)]"
    >
      <span className="min-w-0 break-words">{message}</span>
      {onRetry && (
        <Button variant="ghost" size="sm" className="touch-target" onClick={onRetry}>
          {t("settings.storage.retry")}
        </Button>
      )}
    </div>
  );
}
