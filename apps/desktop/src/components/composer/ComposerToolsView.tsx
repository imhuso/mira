import {
  ArrowLeft,
  ChevronRight,
  Folder,
  Plus,
  Puzzle,
  Settings,
  ShieldAlert,
  Sliders,
  Wrench,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  setMcpServerEnabledRpc,
  trustWorkspaceMcpRpc,
  type CapabilitySummaryView,
} from "../../lib/capabilities-client.ts";
import { useEffectiveActiveProject } from "../../store/effective-project.ts";
import { useProjectSettingsStore } from "../../store/project-settings-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { sortMcpServers } from "../capabilities/McpCard.tsx";
import {
  isBuiltinPlugin,
  type LocalizedPlugin,
  resolvePluginDisplayName,
} from "../plugins/plugin-types.ts";
import { BuiltInBadge } from "../plugins/plugin-visuals.tsx";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";

export interface ComposerPluginItem extends LocalizedPlugin {
  readonly name: string;
  readonly builtin?: boolean;
  readonly enabled: boolean;
  readonly essential: boolean;
  readonly state: string;
}

export interface ComposerToolsViewProps {
  readonly cwdPath: string;
  readonly summary: CapabilitySummaryView | null;
  readonly plugins: readonly ComposerPluginItem[];
  readonly onBack: () => void;
  readonly onCloseMenu: (suppressComposerFocus?: boolean) => void;
  readonly onOpenAddMcp: () => void;
  readonly onReloadPlugins: () => void;
}

export function ComposerToolsView({
  cwdPath,
  summary,
  plugins,
  onBack,
  onCloseMenu,
  onOpenAddMcp,
  onReloadPlugins,
}: ComposerToolsViewProps) {
  const { t } = useTranslation();
  const openSettings = useSettingsStore((s) => s.openSettings);
  const openProjectSettings = useProjectSettingsStore(
    (s) => s.openProjectSettings,
  );
  const activeProject = useEffectiveActiveProject();
  const refreshModels = useSessionStore((s) => s.refreshModels);

  const hasUntrusted = Boolean(
    summary?.trust?.required && !summary.trust.trusted,
  );
  const toggleScope = cwdPath && cwdPath !== "." ? "local" : "global";
  const scopedCwd = cwdPath && cwdPath !== "." ? cwdPath : undefined;

  const nonEssentialPlugins = plugins.filter(
    (p) => !p.essential && !p.id.startsWith("models-"),
  );

  const handleTogglePlugin = async (
    plugin: ComposerPluginItem,
    enabled: boolean,
  ) => {
    try {
      await getCoreClient().dispatch({
        name: enabled ? "plugin.enable" : "plugin.disable",
        payload: { id: plugin.id },
      });
      onReloadPlugins();
      void refreshModels().catch(() => {});
    } catch {
      // Ignore transient RPC error.
    }
  };

  return (
    <div className="w-full">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-2 pb-1.5 pt-0.5">
        <button
          type="button"
          onClick={onBack}
          className="ui-row inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[8px] px-1.5 text-[12.5px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
        >
          <ArrowLeft className="size-3.5" strokeWidth={1.5} />
          <span>{t("composer.addMenu.toolsAndPlugins")}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            onCloseMenu(true);
            onOpenAddMcp();
          }}
          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[8px] px-2 text-[12px] font-medium text-[var(--brand)] transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
        >
          <Plus className="size-3.5" strokeWidth={1.5} />
          <span>{t("composer.addMenu.addMcpShort")}</span>
        </button>
      </div>

      {activeProject && (
        <div className="flex items-center gap-1.5 border-b border-[var(--border)] px-3 py-1.5 text-[11.5px] text-[var(--fg-subtle)]">
          <Folder
            className="size-3 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <span className="truncate">
            {t("projectSettings.activeScopeHint", {
              project: activeProject.name,
            })}
          </span>
        </div>
      )}

      {hasUntrusted && scopedCwd && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlert
              className="size-3.5 shrink-0 text-[var(--warning)]"
              strokeWidth={1.5}
            />
            <span className="truncate text-[12px] text-[var(--fg)]">
              {t("capabilities.chip.untrustedHint")}
            </span>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="shrink-0"
            onClick={() => void trustWorkspaceMcpRpc(scopedCwd)}
          >
            {t("capabilities.trust.approve")}
          </Button>
        </div>
      )}

      <div className="max-h-[272px] space-y-2.5 overflow-y-auto px-1 py-2">
        <div>
          <div className="px-2 pb-1 text-[11px] font-medium text-[var(--fg-subtle)]">
            {t("capabilities.mcp.title")}
          </div>
          {(summary?.mcpServers.length ?? 0) === 0 ? (
            <div className="px-2 py-1.5 text-[12px] text-[var(--fg-subtle)]">
              {t("capabilities.mcp.empty")}
            </div>
          ) : (
            sortMcpServers(summary?.mcpServers ?? []).map((srv) => (
              <div
                key={srv.name}
                className="ui-row flex h-8 items-center justify-between gap-2 rounded-[8px] px-2"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[13px] text-[var(--fg)]">
                    {srv.name}
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                    {t(`capabilities.scopeBadge.${srv.source}`)}
                  </span>
                </div>
                <Switch
                  size="sm"
                  checked={srv.enabled}
                  aria-label={t("capabilities.mcp.toggle", { name: srv.name })}
                  onCheckedChange={(checked) =>
                    void setMcpServerEnabledRpc({
                      name: srv.name,
                      enabled: checked,
                      scope: toggleScope,
                      ...(scopedCwd ? { cwd: scopedCwd } : {}),
                    })
                  }
                />
              </div>
            ))
          )}
        </div>

        {nonEssentialPlugins.length > 0 && (
          <div>
            <div className="px-2 pb-1 text-[11px] font-medium text-[var(--fg-subtle)]">
              {t("settings.tabs.plugins")}
            </div>
            {nonEssentialPlugins.map((plugin) => {
              const displayName = resolvePluginDisplayName(plugin);
              return (
                <div
                  key={plugin.id}
                  className="ui-row flex h-8 items-center justify-between gap-2 rounded-[8px] px-2"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Puzzle
                      className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate text-[13px] text-[var(--fg)]">
                      {displayName}
                    </span>
                    {isBuiltinPlugin(plugin) && <BuiltInBadge />}
                  </div>
                  <Switch
                    size="sm"
                    checked={plugin.enabled}
                    aria-label={t("settings.plugins.toggle", { id: displayName })}
                    onCheckedChange={(checked) =>
                      void handleTogglePlugin(plugin, checked)
                    }
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="space-y-0.5 border-t border-[var(--border)] px-1 pt-1">
        <button
          type="button"
          onClick={() => {
            onCloseMenu(true);
            openSettings("tools");
          }}
          className="ui-row flex h-8 w-full cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left text-[12.5px] text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
        >
          <Wrench
            className="size-3.5 shrink-0 text-[var(--fg-muted)]"
            strokeWidth={1.5}
          />
          <span className="min-w-0 flex-1 truncate">
            {t("settings.tabs.tools")}
          </span>
          <ChevronRight
            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
        </button>
        <div className="flex items-center justify-between gap-1">
          {activeProject ? (
            <button
              type="button"
              onClick={() => {
                onCloseMenu(true);
                openProjectSettings(
                  {
                    projectName: activeProject.name,
                    projectPath: activeProject.path,
                  },
                  "tools",
                );
              }}
              className="ui-row flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-left text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
            >
              <Sliders className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span className="truncate">
                {t("projectSettings.openForProject", {
                  project: activeProject.name,
                })}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              onCloseMenu(true);
              openSettings("mcp");
            }}
            className="ui-row flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
          >
            <Settings className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span>{t("projectSettings.globalSettingsShort")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
