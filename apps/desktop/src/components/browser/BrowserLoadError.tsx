import type { BrowserTabView } from "@mira/ui-api";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { Button } from "../ui/button.tsx";

/** Shown instead of the page when the main document failed to load. */
export function BrowserLoadError({
  url,
  error,
  retrying,
  onRetry,
  onOpenRules,
}: {
  readonly url: string;
  readonly error: NonNullable<BrowserTabView["loadError"]>;
  readonly retrying: boolean;
  readonly onRetry?: () => void;
  /** Opens the access rules in Browser settings. */
  readonly onOpenRules?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="ui-fade-in min-h-0 flex-1 overflow-y-auto bg-[var(--bg)] px-4 py-10">
      <div className="mx-auto flex w-full max-w-[440px] flex-col items-start gap-3">
        <TriangleAlert className="size-5 text-[var(--warning)]" strokeWidth={1.5} />
        <h2 className="text-[14px] font-medium text-[var(--fg)]">{t("browser.loadError.title")}</h2>
        <p className="max-w-full text-[12px] break-all text-[var(--fg-muted)]">{url}</p>
        <p className="text-[12px] leading-[18px] text-[var(--fg)]">
          {t(`browser.loadError.reason.${error.reason}`)}
        </p>
        <div className="flex flex-wrap gap-2">
          {onRetry && (
            <Button size="sm" variant="primary" disabled={retrying} onClick={onRetry}>
              <RefreshCw className={cn("size-3.5", retrying && "animate-spin")} strokeWidth={1.5} />
              <span>{t("browser.loadError.retry")}</span>
            </Button>
          )}
          {error.reason === "blocked_rule" && onOpenRules && (
            <Button size="sm" variant="secondary" onClick={onOpenRules}>
              {t("browser.loadError.openRules")}
            </Button>
          )}
        </div>
        <details className="text-[11.5px] text-[var(--fg-subtle)]">
          <summary className="cursor-pointer">{t("browser.loadError.details")}</summary>
          <code className="break-all">{error.code}</code>
        </details>
      </div>
    </div>
  );
}
