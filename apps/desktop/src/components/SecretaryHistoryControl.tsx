import type { SecretaryHistoryItem } from "@mira/ui-api";
import { Check, ChevronDown, History, Plus } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { useSecretaryStore } from "../store/secretary-store.ts";
import { toast } from "../store/toast-store.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { IconButton } from "./ui/icon-button.tsx";

export interface SecretaryHistoryDisplayRow {
  readonly item: SecretaryHistoryItem;
  readonly displayTitle: string;
  readonly dateLabel: string;
  readonly selected: boolean;
  readonly badgeKind: "current" | "archived" | null;
}

function isSameCalendarDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function formatSecretaryHistoryDate(
  timestampMs: number,
  nowMs: number,
  locale: string,
): string {
  const target = new Date(timestampMs);
  const now = new Date(nowMs);
  if (isSameCalendarDay(timestampMs, nowMs)) {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(target);
  }
  if (target.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    }).format(target);
  }
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(target);
}

export function buildSecretaryHistoryRows(input: {
  readonly items: readonly SecretaryHistoryItem[];
  readonly activeSessionId: string | null;
  readonly defaultTitle: string;
  readonly locale: string;
  readonly nowMs?: number;
}): readonly SecretaryHistoryDisplayRow[] {
  const nowMs = input.nowMs ?? Date.now();
  return input.items.map((item) => {
    const raw = item.title.trim();
    const isGeneric = !raw || raw === "秘书" || raw === "Secretary";
    return {
      item,
      displayTitle: isGeneric ? input.defaultTitle : raw,
      dateLabel: formatSecretaryHistoryDate(item.createdAt, nowMs, input.locale),
      selected: item.id === input.activeSessionId,
      badgeKind: item.active ? "current" : item.archived ? "archived" : null,
    };
  });
}

export interface SecretaryHistoryControlProps {
  readonly activeSessionId: string | null;
  readonly isViewingArchived: boolean;
  readonly onSelectHistory: (item: SecretaryHistoryItem) => void;
  readonly onNewSecretarySession: () => void;
  readonly compact?: boolean;
}

export const SecretaryHistoryControl = memo(function SecretaryHistoryControl({
  activeSessionId,
  isViewingArchived,
  onSelectHistory,
  onNewSecretarySession,
  compact = false,
}: SecretaryHistoryControlProps) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const history = useSecretaryStore((s) => s.history);
  const historyLoaded = useSecretaryStore((s) => s.historyLoaded);
  const historyLoading = useSecretaryStore((s) => s.historyLoading);
  const fetchHistory = useSecretaryStore((s) => s.fetchHistory);

  const rows = useMemo(
    () =>
      buildSecretaryHistoryRows({
        items: history,
        activeSessionId,
        defaultTitle: t("secretary.title"),
        locale: i18n.language || "zh-CN",
      }),
    [history, activeSessionId, t, i18n.language],
  );

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      void fetchHistory().catch((err: unknown) => {
        toast.error(formatUserError(err, t));
      });
    }
  };

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        {compact ? (
          <IconButton
            label={t("secretary.historyButton")}
            data-testid="secretary-history-trigger"
            className={cn(
              "touch-target",
              (open || isViewingArchived) && "bg-[var(--selected)] text-[var(--fg)]",
            )}
          >
            <History strokeWidth={1.5} />
          </IconButton>
        ) : (
          <button
            type="button"
            data-testid="secretary-history-trigger"
            className={cn(
              "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[12px] font-medium shadow-[var(--shadow-control)] transition-colors duration-[120ms] ease-[var(--ease)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] hover:text-[var(--fg)] active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
              isViewingArchived
                ? "text-[var(--fg)]"
                : "text-[var(--fg-muted)]",
            )}
          >
            <History className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span>{t("secretary.historyButton")}</span>
            <ChevronDown
              className="size-3 shrink-0 opacity-65"
              strokeWidth={1.5}
            />
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={compact ? "end" : "start"}
        className="w-[min(320px,calc(100vw-24px))]"
      >
        <DropdownMenuItem
          data-testid="secretary-history-new"
          onSelect={() => {
            onNewSecretarySession();
          }}
        >
          <Plus className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="truncate font-medium">
            {t("secretary.newConversation")}
          </span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t("secretary.historyHeading")}</DropdownMenuLabel>
        <div className="max-h-[min(340px,58vh)] overflow-y-auto">
          {historyLoading && !historyLoaded ? (
            <div className="px-2 py-2.5 text-[12px] text-[var(--fg-subtle)]">
              {t("secretary.historyLoading")}
            </div>
          ) : rows.length === 0 ? (
            <div className="px-2 py-2.5 text-[12px] text-[var(--fg-subtle)]">
              {t("secretary.historyEmpty")}
            </div>
          ) : (
            rows.map((row) => (
              <DropdownMenuItem
                key={row.item.id}
                data-testid={`secretary-history-item-${row.item.id}`}
                onSelect={() => {
                  onSelectHistory(row.item);
                }}
                className={cn(
                  "h-8 gap-2",
                  row.selected && "bg-[var(--selected)] font-medium",
                )}
              >
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                  {row.selected && (
                    <Check
                      className="size-3.5 text-[var(--brand)]"
                      strokeWidth={1.75}
                    />
                  )}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-[var(--fg-subtle)]">
                  {row.dateLabel}
                </span>
                <span className="min-w-0 flex-1 truncate text-[12.5px]">
                  {row.displayTitle}
                </span>
                {row.badgeKind === "current" && (
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--brand)_12%,transparent)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--brand)]">
                    {t("secretary.historyCurrentBadge")}
                  </span>
                )}
                {row.badgeKind === "archived" && (
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--hover)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                    {t("secretary.historyArchivedBadge")}
                  </span>
                )}
              </DropdownMenuItem>
            ))
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
