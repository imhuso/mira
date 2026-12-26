import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useToastStore, type ToastItem } from "../../store/toast-store.ts";
import { Button } from "./button.tsx";
import { IconButton } from "./icon-button.tsx";

export function ToastToneIcon({ tone }: { readonly tone: ToastItem["tone"] }) {
  switch (tone) {
    case "success":
      return (
        <CheckCircle2
          className="mt-0.5 size-4 shrink-0 text-[var(--success)]"
          strokeWidth={1.5}
        />
      );
    case "warning":
      return (
        <AlertTriangle
          className="mt-0.5 size-4 shrink-0 text-[var(--warning)]"
          strokeWidth={1.5}
        />
      );
    case "error":
      return (
        <AlertCircle
          className="mt-0.5 size-4 shrink-0 text-[var(--danger)]"
          strokeWidth={1.5}
        />
      );
    default:
      return (
        <Info
          className="mt-0.5 size-4 shrink-0 text-[var(--fg-muted)]"
          strokeWidth={1.5}
        />
      );
  }
}

export function ToastCard({
  item,
  onDismiss,
}: {
  readonly item: ToastItem;
  readonly onDismiss: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    if (hovered || item.closing || item.durationMs <= 0) return;
    const timer = setTimeout(() => {
      onDismiss(item.id);
    }, item.durationMs);
    return () => clearTimeout(timer);
  }, [hovered, item.closing, item.durationMs, item.id, onDismiss]);

  return (
    <div
      role="status"
      data-closing={item.closing ? "true" : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="ui-fade-up ui-menu-surface pointer-events-auto flex items-start gap-2.5 rounded-[12px] border border-[var(--border-strong)] px-3.5 py-2.5 text-[12.5px] text-[var(--fg)]"
    >
      <ToastToneIcon tone={item.tone} />
      <div className="min-w-0 flex-1">
        {item.title && (
          <div className="font-medium leading-[18px] text-[var(--fg)]">
            {item.title}
          </div>
        )}
        <div
          className={
            item.title
              ? "mt-0.5 leading-[18px] text-[var(--fg-muted)]"
              : "leading-[18px] text-[var(--fg)]"
          }
        >
          {item.message}
        </div>
        {item.action && (
          <div className="mt-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                item.action?.onClick();
                onDismiss(item.id);
              }}
            >
              {item.action.label}
            </Button>
          </div>
        )}
      </div>
      <IconButton
        label={t("common.close")}
        small
        onClick={() => onDismiss(item.id)}
      >
        <X className="size-3.5" strokeWidth={1.5} />
      </IconButton>
    </div>
  );
}

export interface ToasterProps {
  readonly items?: readonly ToastItem[];
  readonly leading?: ReactNode;
  readonly offsetForBottomHud?: boolean;
}

/**
 * Pure UI bottom-right frosted Toast stack.
 * Business-specific notification banners (plugin notices, power notices) are composed in `AppToaster.tsx`.
 */
export function Toaster({
  items: itemsProp,
  leading,
  offsetForBottomHud = false,
}: ToasterProps) {
  const { t } = useTranslation();
  const storeItems = useToastStore((s) => s.items);
  const items = itemsProp ?? storeItems;
  const dismiss = useToastStore((s) => s.dismiss);

  if (items.length === 0 && !leading) {
    return null;
  }

  return (
    <section
      aria-live="polite"
      aria-label={t("settings.tabs.notifications")}
      className={cn(
        "pointer-events-none fixed right-5 z-[75] flex w-full max-w-[360px] flex-col gap-2 transition-[bottom] duration-[160ms] ease-[var(--ease)]",
        offsetForBottomHud ? "bottom-10" : "bottom-5",
      )}
    >
      {leading}
      {items.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={dismiss} />
      ))}
    </section>
  );
}
