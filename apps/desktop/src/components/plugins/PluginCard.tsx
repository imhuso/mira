import type { PluginPageSummary } from "@mira/ui-api";
import { AlertCircle, AppWindow, Folder, GitBranch, Sliders } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { SettingsCard } from "../settings/settings-layout.tsx";
import { Button } from "../ui/button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { formatPluginOrigin } from "./PluginOriginRow.tsx";
import {
  isBuiltinPlugin,
  isLocalPlugin,
  type PluginListItem,
  resolvePluginDescription,
  resolvePluginDisplayName,
} from "./plugin-types.ts";
import {
  BuiltInBadge,
  EssentialBadge,
  LocalBadge,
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
  const local = isLocalPlugin(plugin);
  const { origin } = plugin;
  const displayName = resolvePluginDisplayName(plugin);
  const OriginIcon = local ? Folder : GitBranch;
  const openPage = plugin.enabled ? contributedPage : undefined;

  const toggle = (
    <Switch
      checked={plugin.enabled}
      disabled={plugin.essential || busy}
      onCheckedChange={onToggle}
      aria-label={t("settings.plugins.toggle", { id: displayName })}
    />
  );

  return (
    <SettingsCard className="relative flex flex-col justify-between p-3.5 transition-[border-color] duration-[140ms] hover:border-[var(--border-strong)] has-[[data-card-open]:focus-visible]:ring-2 has-[[data-card-open]:focus-visible]:ring-[var(--accent-soft)]">
      <div>
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <PluginIconTile pluginId={plugin.id} extensionPoints={plugin.extensionPoints} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                {/* The title button covers the whole card; the controls below sit above it. */}
                <button
                  type="button"
                  data-card-open=""
                  onClick={() => onSelect("readme")}
                  className="max-w-full cursor-pointer truncate text-left text-[13px] font-medium leading-4.5 tracking-[-0.008em] text-[var(--fg)] after:absolute after:inset-0 focus-visible:outline-none"
                >
                  {displayName}
                </button>
                <span className="relative z-10 flex flex-wrap items-center gap-1.5">
                  {isBuiltinPlugin(plugin) && <BuiltInBadge />}
                  {local && <LocalBadge />}
                  {plugin.recommended && <RecommendedBadge />}
                  {plugin.essential && <EssentialBadge />}
                </span>
              </div>

              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
                {plugin.version && (
                  <span className="shrink-0 font-mono tabular-nums">v{plugin.version}</span>
                )}
                {(plugin.state === "failed" || plugin.state === "pending") && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[var(--fg-muted)]">
                    <StatusDot tone={pluginStateTone(plugin.state)} />
                    <span>{t(`settings.plugins.state.${plugin.state}`)}</span>
                  </span>
                )}
                {origin && (
                  <Tooltip
                    content={local ? origin.dir : (origin.repository ?? origin.dir)}
                    side="top"
                  >
                    <span className="relative z-10 inline-flex min-w-0 items-center gap-1">
                      <OriginIcon className="size-3 shrink-0" strokeWidth={1.5} />
                      <span className="truncate font-mono">{formatPluginOrigin(origin)}</span>
                    </span>
                  </Tooltip>
                )}
              </div>
            </div>
          </div>

          <div className="relative z-10 shrink-0 pt-0.5">
            {plugin.essential ? (
              <Tooltip content={t("settings.plugins.essentialTooltip")} side="top">
                <span>{toggle}</span>
              </Tooltip>
            ) : (
              toggle
            )}
          </div>
        </div>

        <p className="mt-2.5 line-clamp-2 text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {resolvePluginDescription(t, plugin)}
        </p>

        {plugin.error && (
          <div className="mt-2 flex items-start gap-1.5 text-[11px] leading-4 text-[var(--danger)]">
            <AlertCircle className="mt-0.5 size-3 shrink-0" strokeWidth={1.5} />
            <span className="line-clamp-2">{formatUserError(plugin.error, t)}</span>
          </div>
        )}
      </div>

      {(openPage || plugin.hasSettings) && (
        <div className="relative z-10 mt-2 -mb-1 flex items-center justify-end gap-1 self-end">
          {openPage && (
            <CardAction
              tooltip={t(
                openPage.scope === "project"
                  ? "settings.plugins.openProjectPanelTab"
                  : "settings.plugins.openConsoleTab",
              )}
              icon={<AppWindow className="size-3" strokeWidth={1.5} />}
              label={t("settings.plugins.openConsoleShort")}
              onClick={() => {
                if (openPage.scope === "project" && onOpenProjectPage) {
                  onOpenProjectPage(openPage.id);
                } else {
                  onSelect("console");
                }
              }}
            />
          )}
          {plugin.hasSettings && (
            <CardAction
              tooltip={t("settings.plugins.openSettingsTab")}
              icon={<Sliders className="size-3" strokeWidth={1.5} />}
              label={t("settings.plugins.configureShort")}
              onClick={() => onSelect("settings")}
            />
          )}
        </div>
      )}
    </SettingsCard>
  );
}

function CardAction({
  tooltip,
  icon,
  label,
  onClick,
}: {
  readonly tooltip: string;
  readonly icon: ReactNode;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <Tooltip content={tooltip} side="top">
      <Button variant="ghost" size="sm" className="gap-1 px-2 text-[11px]" onClick={onClick}>
        {icon}
        <span>{label}</span>
      </Button>
    </Tooltip>
  );
}
