import {
  Check,
  CheckCircle2,
  CircleDashed,
  CircleDot,
  Clock,
  FileText,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Globe,
  OctagonAlert,
  Plus,
  Search,
  Settings2,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import type {
  IssueLinkedPr,
  IssueProviderInfo,
  IssueStatus,
  IssueSummary,
} from "../../store/issue-board-store.ts";
import { Badge } from "../ui/badge.tsx";
import { Input } from "../ui/input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

export const ISSUE_STATUS_LIST: readonly IssueStatus[] = [
  "ready",
  "in_progress",
  "review",
  "blocked",
  "done",
];

export const ISSUE_STATUS_BADGE_VARIANT: Record<
  IssueStatus,
  "success" | "brand" | "warning" | "danger" | "muted"
> = {
  ready: "success",
  in_progress: "brand",
  review: "warning",
  blocked: "danger",
  done: "muted",
};

/** Compact label for narrow segmented controls (e.g. "GitHub Issues" -> "GitHub", "本地需求" -> "本地"). */
export function compactProviderLabel(provider: Pick<IssueProviderInfo, "label">): string {
  const trimmed = provider.label.trim();
  if (/^github\s+issues$/i.test(trimmed)) return "GitHub";
  if (trimmed === "本地需求") return "本地";
  if (trimmed.length > 10) return `${trimmed.slice(0, 9)}…`;
  return trimmed;
}

/** Colored status icon aligned with GitHub Issues conventions using semantic design tokens. */
export function IssueStatusIcon({
  status,
  className,
}: {
  readonly status: IssueStatus;
  readonly className?: string;
}) {
  const base = cn("size-3.5 shrink-0", className);
  switch (status) {
    case "ready":
      return <CircleDot className={cn(base, "text-[var(--success)]")} strokeWidth={1.75} />;
    case "in_progress":
      return <CircleDashed className={cn(base, "text-[var(--accent)]")} strokeWidth={1.75} />;
    case "review":
      return <Clock className={cn(base, "text-[var(--warning)]")} strokeWidth={1.75} />;
    case "blocked":
      return <OctagonAlert className={cn(base, "text-[var(--danger)]")} strokeWidth={1.75} />;
    case "done":
      return <CheckCircle2 className={cn(base, "text-[var(--fg-muted)]")} strokeWidth={1.75} />;
  }
}

export function IssueStatusPill({ status }: { readonly status: IssueStatus }) {
  const { t } = useTranslation();
  return (
    <Badge variant={ISSUE_STATUS_BADGE_VARIANT[status]} className="inline-flex items-center gap-1">
      <IssueStatusIcon status={status} className="size-3" />
      <span>{t(`issues.status.${status}`)}</span>
    </Badge>
  );
}

/** Source icon chosen purely by capabilities (sync/delivery), never by provider id. */
export function IssueSourceIcon({
  provider,
  hasUrl,
  className,
}: {
  readonly provider?: IssueProviderInfo;
  readonly hasUrl?: boolean;
  readonly className?: string;
}) {
  const isRemote = Boolean(provider?.capabilities.sync || provider?.externalUrl || hasUrl);
  const base = cn("size-3 shrink-0 text-[var(--fg-subtle)]", className);
  return isRemote ? (
    <Globe className={base} strokeWidth={1.5} />
  ) : (
    <FileText className={base} strokeWidth={1.5} />
  );
}

export function LinkedPrChip({
  pr,
  compact = false,
}: {
  readonly pr: IssueLinkedPr;
  readonly compact?: boolean;
}) {
  const { t } = useTranslation();
  const toneClass =
    pr.state === "merged"
      ? "text-[var(--accent)] border-[color-mix(in_srgb,var(--accent)_35%,var(--border))]"
      : pr.state === "closed"
        ? "text-[var(--fg-muted)] border-[var(--border)]"
        : pr.state === "draft"
          ? "text-[var(--fg-subtle)] border-[var(--border)]"
          : "text-[var(--success)] border-[color-mix(in_srgb,var(--success)_35%,var(--border))]";
  const Icon =
    pr.state === "merged"
      ? GitMerge
      : pr.state === "closed"
        ? GitPullRequestClosed
        : GitPullRequest;
  return (
    <Tooltip content={t("issues.openPrTitle", { number: pr.number })}>
      <button
        type="button"
        aria-label={t("issues.openPrTitle", { number: pr.number })}
        onClick={(e) => {
          e.stopPropagation();
          void openExternalUrl(pr.url);
        }}
        className={cn(
          "inline-flex items-center gap-1 rounded-full border bg-[var(--surface-raised)] font-mono transition-colors duration-150 hover:bg-[var(--hover)]",
          compact ? "h-5 px-1.5 text-[11px]" : "h-6 px-2 text-[11.5px]",
          toneClass,
        )}
      >
        <Icon className="size-3 shrink-0" strokeWidth={1.5} />
        <span>#{pr.number}</span>
      </button>
    </Tooltip>
  );
}

/** GitHub-style searchable multi-select popover for labels or dependencies. */
export function SearchablePickerPopover({
  title,
  placeholder,
  emptyLabel,
  selected,
  options,
  allowCustom = false,
  customPromptLabel,
  disabled = false,
  align = "end",
  trigger,
  onChange,
}: {
  readonly title: string;
  readonly placeholder: string;
  readonly emptyLabel: string;
  readonly selected: readonly string[];
  readonly options: readonly { readonly value: string; readonly label: string; readonly hint?: string }[];
  readonly allowCustom?: boolean;
  readonly customPromptLabel?: (value: string) => string;
  readonly disabled?: boolean;
  readonly align?: "start" | "center" | "end";
  readonly trigger?: ReactNode;
  readonly onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q) ||
        (o.hint?.toLowerCase().includes(q) ?? false),
    );
  }, [options, search]);

  const trimmed = search.trim();
  const canAddCustom =
    allowCustom &&
    trimmed.length > 0 &&
    !options.some((o) => o.value.toLowerCase() === trimmed.toLowerCase()) &&
    !selectedSet.has(trimmed);

  const toggle = (value: string) => {
    if (selectedSet.has(value)) {
      onChange(selected.filter((v) => v !== value));
    } else {
      onChange([...selected, value]);
    }
  };

  const addCustom = () => {
    if (!canAddCustom) return;
    onChange([...selected, trimmed]);
    setSearch("");
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        {trigger ?? (
          <button
            type="button"
            disabled={disabled}
            className={cn(
              "flex w-full items-center justify-between gap-1 rounded-[6px] px-1 py-1 text-left text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-150",
              disabled
                ? "cursor-default opacity-60"
                : "hover:bg-[var(--hover)] hover:text-[var(--fg)]",
            )}
          >
            <span>{title}</span>
            {!disabled && (
              <Settings2 className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            )}
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-[244px] p-2">
        <div className="relative mb-1.5">
          <Search
            className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <Input
            value={search}
            autoFocus
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canAddCustom) {
                e.preventDefault();
                addCustom();
              }
            }}
            placeholder={placeholder}
            className="h-7 w-full pl-7 text-[12px]"
          />
        </div>
        <div className="max-h-[200px] overflow-y-auto overscroll-contain">
          {canAddCustom && (
            <button
              type="button"
              onClick={addCustom}
              className="ui-row flex w-full items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-[var(--accent)]"
            >
              <Plus className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span className="truncate">
                {customPromptLabel ? customPromptLabel(trimmed) : trimmed}
              </span>
            </button>
          )}
          {filtered.length === 0 && !canAddCustom ? (
            <p className="px-2 py-4 text-center text-[12px] text-[var(--fg-subtle)]">
              {emptyLabel}
            </p>
          ) : (
            filtered.map((opt) => {
              const checked = selectedSet.has(opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => toggle(opt.value)}
                  className="ui-row flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px]"
                >
                  <span className="flex size-3.5 shrink-0 items-center justify-center text-[var(--accent)]">
                    {checked && <Check className="size-3.5" strokeWidth={1.75} />}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[var(--fg)]">{opt.label}</span>
                  {opt.hint && (
                    <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]">
                      {opt.hint}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Collect all unique labels from loaded issues for picker suggestions. */
export function collectKnownLabels(issues: readonly IssueSummary[]): string[] {
  const seen = new Set<string>();
  for (const item of issues) {
    for (const label of item.labels) {
      if (label.trim()) seen.add(label.trim());
    }
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}
