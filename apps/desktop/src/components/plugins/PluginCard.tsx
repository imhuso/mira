import type { PluginPageSummary } from "@mira/ui-api";
import { AlertCircle, AppWindow, ChevronRight, Sliders } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  isBuiltinPlugin,
  type PluginListItem,
  resolvePluginDescription,
  resolvePluginDisplayName,
} from "./plugin-types.ts";
import {
  BuiltInBadge,
  EssentialBadge,
  PluginIconTile,
  pluginStateTone,
  RecommendedBadge,
} from "./plugin-visuals.tsx";

export interface PluginCardProps {
  readonly plugin: PluginListItem;
  readonly busy: boolean;
  readonly contributedPage?: PluginPageSummary;
  readonly onSelect: (initialTab?: "readme" | "settings" | "console") => void;
  readonly onOpenProjectPage?: (pageId: string) => void;
  readonly onToggle: (enabled: boolean) => void;
}

export function PluginCard({
  plugin,
  busy,
  contributedPage,
  onSelect,
  onOpenProjectPage,
  onToggle,
}: PluginCardProps) {
  const { t } = useTranslation();
  const builtin = isBuiltinPlugin(plugin);

  const displayName = resolvePluginDisplayName(t, plugin);
  const description = resolvePluginDescription(t, plugin);

  const stateKey =
    plugin.state === "active" || plugin.state === "failed" || plugin.state === "pending"
      ? plugin.state
      : "disabled";

  const tags = plugin.extensionPoints?.length ? plugin.extensionPoints : (plugin.provides ?? []);

  const toggleControl = (
    <div
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      className="shrink-0 pt-0.5"
    >
      <Switch
        checked={plugin.enabled}
        disabled={plugin.essential || busy}
        onCheckedChange={onToggle}
        aria-label={t("settings.plugins.toggle", { id: displayName })}
      />
    </div>
  );

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect("readme")}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect("readme");
        }
      }}
      className={cn(
        "group relative flex cursor-pointer flex-col justify-between rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-3.5 text-left shadow-[var(--shadow-card)] transition-[border-color,opacity] duration-[140ms] hover:border-[var(--border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
        !plugin.enabled && "opacity-85 hover:opacity-100",
      )}
    >
      <div>
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <PluginIconTile pluginId={plugin.id} extensionPoints={plugin.extensionPoints} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[13px] font-medium leading-4.5 tracking-[-0.008em] text-[var(--fg)]">
                  {displayName}
                </span>
                {builtin && <BuiltInBadge />}
                {plugin.recommended && <RecommendedBadge />}
                {plugin.essential && <EssentialBadge />}
              </div>

              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
                {displayName.toLowerCase() !== plugin.id.toLowerCase() && !builtin && (
                  <span className="font-mono">{plugin.id}</span>
                )}
                {plugin.version && (
                  <span className="font-mono tabular-nums">v{plugin.version}</span>
                )}
                {(plugin.state === "failed" || plugin.state === "pending") && (
                  <span className="inline-flex items-center gap-1 text-[var(--fg-muted)]">
                    <StatusDot tone={pluginStateTone(plugin.state)} />
                    <span>{t(`settings.plugins.state.${stateKey}`)}</span>
                  </span>
                )}
              </div>
            </div>
          </div>

          {plugin.essential ? (
            <Tooltip content={t("settings.plugins.essentialTooltip")} side="top">
              {toggleControl}
            </Tooltip>
          ) : (
            toggleControl
          )}
        </div>

        <p className="mt-2.5 line-clamp-2 text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {description}
        </p>

        {plugin.error && (
          <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--danger)]">
            <AlertCircle className="size-3 shrink-0" strokeWidth={1.5} />
            <span className="truncate">{formatUserError(plugin.error, t)}</span>
          </div>
        )}
      </div>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-[var(--fg-subtle)]">
          {tags.length > 0 ? (
            tags.slice(0, 2).map((tag, idx) => (
              <span key={tag} className="inline-flex items-center gap-1.5 truncate">
                {idx > 0 && <span aria-hidden="true">·</span>}
                <span>{tag}</span>
              </span>
            ))
          ) : (
            <span>api {plugin.api ?? "^1"}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {plugin.enabled && contributedPage && (
            <Tooltip
              content={
                contributedPage.scope === "project"
                  ? t("settings.plugins.openProjectPanelTab")
                  : t("settings.plugins.openConsoleTab")
              }
              side="top"
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (contributedPage.scope === "project" && onOpenProjectPage) {
                    onOpenProjectPage(contributedPage.id);
                    return;
                  }
                  onSelect("console");
                }}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <AppWindow className="size-3" strokeWidth={1.5} />
                <span>{t("settings.plugins.openConsoleShort")}</span>
              </button>
            </Tooltip>
          )}
          {plugin.hasSettings && (
            <Tooltip content={t("settings.plugins.openSettingsTab")} side="top">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect("settings");
                }}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <Sliders className="size-3" strokeWidth={1.5} />
                <span>{t("settings.plugins.configureShort")}</span>
              </button>
            </Tooltip>
          )}
          <span className="inline-flex h-7 items-center gap-0.5 rounded-[6px] px-1.5 text-[11px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] group-hover:text-[var(--fg)]">
            <span>{t("settings.plugins.tabs.readme")}</span>
            <ChevronRight
              className="size-3 opacity-65 transition-transform duration-[140ms] group-hover:translate-x-0.5 group-hover:opacity-100"
              strokeWidth={1.5}
            />
          </span>
        </div>
      </div>
    </div>
  );
}
