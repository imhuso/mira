import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { Button } from "../ui/button.tsx";
import { DisclosurePresence } from "../ui/disclosure.tsx";

/** Building blocks of every settings page. The rules are in docs/guidelines/settings-ui.md. */

/** A titled group. `id` is the anchor used by the settings search. */
export function SettingsSection({
  id,
  title,
  actions,
  children,
}: {
  readonly id?: string;
  readonly title: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section data-setting-id={id} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">{title}</h3>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function SettingsCard({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** One setting: what it is on the left, its control on the right. Wraps on narrow screens. */
export function SettingsRow({
  title,
  hint,
  children,
}: {
  readonly title: ReactNode;
  readonly hint?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[var(--border)] px-4 py-3 first:border-t-0">
      <div className="min-w-0 flex-1 basis-[200px]">
        <div className="text-[13px] font-medium text-[var(--fg)]">{title}</div>
        {hint && <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">{hint}</p>}
      </div>
      {children && <div className="ml-auto flex items-center gap-2">{children}</div>}
    </div>
  );
}

/** Row of a card that opens in place, for details and rarely used content. */
export function SettingsDisclosure({
  summary,
  children,
}: {
  readonly summary: ReactNode;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-[var(--border)] first:border-t-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]"
      >
        <span className="min-w-0 flex-1">{summary}</span>
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
            open && "rotate-90",
          )}
          strokeWidth={1.5}
        />
      </button>
      <div className="ui-disclosure" data-open={open}>
        <div className="ui-disclosure-inner" inert={!open || undefined}>
          <DisclosurePresence open={open}>{children}</DisclosurePresence>
        </div>
      </div>
    </div>
  );
}

/** Inline problem of one section, with an optional retry. */
export function SettingsNotice({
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
          {t("common.retry")}
        </Button>
      )}
    </div>
  );
}
