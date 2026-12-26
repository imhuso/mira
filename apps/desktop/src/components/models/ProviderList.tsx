import { Plus, Puzzle, RefreshCw, Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type {
  DesktopProviderView,
  DesktopRuntimeEntry,
  PluginInfoRecord,
} from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  isProviderSignInRequired,
  providerStatusTone,
  resolveProviderKey,
  resolveProviderOriginTag,
  resolveProviderStatusReason,
} from "./presets.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";
import type { TierKey } from "./ProviderModelRow.tsx";

export type { TierKey };

export interface ProviderListProps {
  readonly providers: readonly DesktopProviderView[];
  readonly plugins?: readonly PluginInfoRecord[];
  readonly runtimes?: readonly DesktopRuntimeEntry[];
  readonly totalCount: number;
  readonly selectedProviderId: string | null;
  readonly query: string;
  readonly togglingIds?: ReadonlySet<string>;
  readonly refreshing?: boolean;
  readonly onQueryChange: (query: string) => void;
  readonly onSelectProvider: (id: string) => void;
  readonly onStartAdd: () => void;
  readonly onRefresh: () => void;
  readonly onToggleEnabled: (id: string, enabled: boolean) => void;
  readonly onOpenPlugins: () => void;
}

export function ProviderList({
  providers,
  plugins,
  runtimes,
  totalCount,
  selectedProviderId,
  query,
  togglingIds,
  refreshing = false,
  onQueryChange,
  onSelectProvider,
  onStartAdd,
  onRefresh,
  onToggleEnabled,
  onOpenPlugins,
}: ProviderListProps) {
  const { t } = useTranslation();
  const showSearch = totalCount > 3 || query.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--fg)]">
          <span>{t("models.services")}</span>
          <span className="text-[12px] font-normal tabular-nums text-[var(--fg-subtle)]">
            {totalCount}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <IconButton
            small
            label={t("models.refreshAll")}
            disabled={refreshing}
            onClick={onRefresh}
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "status-arc-spin")}
              strokeWidth={1.5}
            />
          </IconButton>
          <Tooltip side="bottom" content={t("models.addProviderButton")}>
            <Button
              variant="primary"
              size="sm"
              onClick={onStartAdd}
              className="gap-1 [&_svg]:size-3.5"
            >
              <Plus className="size-3.5" strokeWidth={1.75} />
              {t("models.addShort")}
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Optional search */}
      {showSearch && (
        <div className="ui-search-box flex h-[30px] items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
          <Search
            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Escape" &&
                query &&
                !e.nativeEvent.isComposing &&
                e.nativeEvent.keyCode !== 229
              ) {
                e.preventDefault();
                e.stopPropagation();
                onQueryChange("");
              }
            }}
            placeholder={t("models.filterServices")}
            aria-label={t("models.filterServices")}
            className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
          />
          {query && (
            <IconButton
              small
              label={t("models.clearSearch")}
              onClick={() => onQueryChange("")}
            >
              <X className="size-3" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
      )}

      {/* Provider rows */}
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
        {providers.length === 0 ? (
          <div className="px-2 py-8 text-center text-[12px] text-[var(--fg-subtle)]">
            {t("models.noMatchingProviders")}
          </div>
        ) : (
          providers.map((p) => {
            const isSelected = selectedProviderId === p.id;
            const isUnsupported = p.status === "unsupported";
            const isDisabled = !p.enabled;
            const signInRequired = isProviderSignInRequired(p);
            const dot = providerStatusTone(p.status, signInRequired);
            const statusLabel = signInRequired
              ? t("models.notSignedIn")
              : t(`models.providerStatus.${p.status}`);
            const originTag = resolveProviderOriginTag(p, {
              plugins,
              runtimes,
              t,
            });
            const statusReasonInfo = resolveProviderStatusReason(p, t);

            const tooltipText = isDisabled
              ? t("models.providerDisabledTooltip", { name: p.label })
              : statusReasonInfo
                ? statusReasonInfo.message
                : signInRequired
                  ? `${p.label} (${t("models.notSignedIn")})`
                  : p.status !== "ok"
                    ? `${p.label} (${statusLabel})`
                    : p.label.length > 22
                      ? p.label
                      : null;
            const selectButton = (
              <button
                type="button"
                aria-current={isSelected ? "true" : undefined}
                onClick={() => onSelectProvider(p.id)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[9px] py-2 pr-1 pl-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <div className="relative shrink-0">
                  <ProviderIcon
                    id={p.id}
                    label={p.label}
                    api={p.api}
                    baseUrl={p.baseUrl}
                    size={28}
                    boxed
                  />
                  {!isDisabled && (
                    <StatusDot
                      tone={dot.tone}
                      variant="dot"
                      className={cn(
                        "absolute -right-0.5 -bottom-0.5 size-2 ring-2 ring-[var(--bg)]",
                        dot.className,
                      )}
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium leading-[18px] tracking-[-0.008em] text-[var(--fg)]">
                    {p.label}
                  </span>
                  <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-4 text-[var(--fg-subtle)]">
                    {originTag && (
                      <>
                        <span className="min-w-0 truncate">{originTag}</span>
                        <span className="shrink-0">·</span>
                      </>
                    )}
                    {p.source === "manual" && (
                      <>
                        <span className="min-w-0 truncate">
                          {t("models.source.manual")}
                        </span>
                        <span className="shrink-0">·</span>
                      </>
                    )}
                    <span className="shrink-0 tabular-nums">
                      {signInRequired
                        ? t("models.notSignedIn")
                        : t("models.modelCount", { count: p.modelCount })}
                    </span>
                  </div>
                </div>
              </button>
            );

            return (
              <div
                key={resolveProviderKey(p)}
                className={cn(
                  "ui-row flex items-center gap-1.5 rounded-[10px] pr-2.5",
                  isSelected && "bg-[var(--selected)]",
                  (isUnsupported || isDisabled) && "opacity-45",
                )}
              >
                {tooltipText ? (
                  <Tooltip side="right" content={tooltipText}>
                    {selectButton}
                  </Tooltip>
                ) : (
                  selectButton
                )}
                <Switch
                  size="sm"
                  checked={p.enabled}
                  disabled={isUnsupported || Boolean(togglingIds?.has(p.id))}
                  onCheckedChange={(checked) => onToggleEnabled(p.id, checked)}
                  aria-label={t("models.enableProvider", { name: p.label })}
                />
              </div>
            );
          })
        )}
      </div>

      {/* Subtle plugin management link */}
      <button
        type="button"
        onClick={onOpenPlugins}
        className="ui-row flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[var(--border)] text-[12px] text-[var(--fg-muted)]"
      >
        <Puzzle className="size-3.5" strokeWidth={1.5} />
        {t("models.managePlugins")}
      </button>
    </div>
  );
}
