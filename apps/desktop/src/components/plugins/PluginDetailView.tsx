import { formatUserError } from "../../lib/humanize-error.ts";
import type { PluginPageSummary } from "@mira/ui-api";
import {
  AlertCircle,
  AppWindow,
  ArrowLeft,
  BookOpen,
  ExternalLink,
  FileCode2,
  Sliders,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useSubViewEscape } from "../../lib/use-subview-escape.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { PluginPageView } from "../PluginPageView.tsx";
import { SettingsCard, SettingsRow } from "../settings/settings-layout.tsx";
import { Button } from "../ui/button.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  isBuiltinPlugin,
  isLocalPlugin,
  resolvePluginDescription,
  resolvePluginDisplayName,
  resolvePluginReadme,
  type PluginListItem,
  type PluginSettingsSnapshot,
} from "./plugin-types.ts";
import {
  BuiltInBadge,
  EssentialBadge,
  LocalBadge,
  PluginIconTile,
  PluginStatePill,
  RecommendedBadge,
} from "./plugin-visuals.tsx";
import { GithubAppIdentitySection } from "./GithubAppIdentitySection.tsx";
import { GithubPreflightSection } from "./GithubPreflightSection.tsx";
import { PluginManageActions } from "./PluginManageActions.tsx";
import { PluginOriginRow } from "./PluginOriginRow.tsx";
import { PluginSettingsForm } from "./PluginSettingsForm.tsx";
import { PluginChannelSection } from "../settings/RemoteBindDialogs.tsx";

export type PluginDetailTab = "readme" | "console" | "settings" | "manifest";

export interface PluginDetailViewProps {
  readonly plugin: PluginListItem;
  readonly initialTab: PluginDetailTab;
  readonly activeTab?: PluginDetailTab;
  readonly onTabChange?: (tab: PluginDetailTab) => void;
  readonly contributedPage?: PluginPageSummary;
  readonly onOpenProjectPage?: (pageId: string) => void;
  readonly onCloseSettings?: () => void;
  readonly snapshot: PluginSettingsSnapshot | undefined;
  readonly busyId: string | null;
  readonly onBack: () => void;
  readonly onToggle: (enabled: boolean) => void;
  readonly onSaveField: (key: string, value: unknown) => Promise<boolean>;
  readonly onUpdate: () => void;
  readonly onRemove: () => void;
}

export function PluginDetailView({
  plugin,
  initialTab,
  activeTab,
  onTabChange,
  contributedPage,
  onOpenProjectPage,
  onCloseSettings,
  snapshot,
  busyId,
  onBack,
  onToggle,
  onSaveField,
  onUpdate,
  onRemove,
}: PluginDetailViewProps) {
  const { t } = useTranslation();
  const [internalTab, setInternalTab] = useState<PluginDetailTab>(initialTab);

  useSubViewEscape(onBack);

  useEffect(() => {
    setInternalTab(initialTab);
  }, [plugin.id, initialTab]);

  const rawTab = activeTab ?? internalTab;
  const hasConsole = Boolean(plugin.enabled && contributedPage);
  const hasFields = Object.keys(snapshot?.schema?.properties ?? {}).length > 0;
  const hasSettingsTab =
    plugin.hasSettings !== false ||
    hasFields ||
    plugin.id === "github-issues" ||
    Boolean(plugin.extensionPoints?.includes("channel"));
  const tab: PluginDetailTab =
    (rawTab === "console" && !hasConsole) || (rawTab === "settings" && !hasSettingsTab)
      ? "readme"
      : rawTab;

  const selectTab = (next: PluginDetailTab) => {
    setInternalTab(next);
    onTabChange?.(next);
  };

  const builtin = isBuiltinPlugin(plugin);
  const local = isLocalPlugin(plugin);
  const displayName = resolvePluginDisplayName(plugin);
  const description = resolvePluginDescription(t, plugin);
  const readme = resolvePluginReadme(plugin);

  const toggleSwitch = (
    <Switch
      checked={plugin.enabled}
      disabled={plugin.essential || busyId === plugin.id}
      onCheckedChange={onToggle}
      aria-label={t("settings.plugins.toggle", { id: displayName })}
    />
  );

  return (
    <div className="space-y-4">
      <div>
        <button
          type="button"
          onClick={onBack}
          className="ui-row -ml-2 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <ArrowLeft className="size-4" strokeWidth={1.5} />
          <span>{t("settings.plugins.backToList")}</span>
        </button>
      </div>

      {/* Editorial header (flat, separated by underline tablist hairline below) */}
      <div className="pb-1">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3.5">
            <PluginIconTile
              pluginId={plugin.id}
              extensionPoints={plugin.extensionPoints}
              size="lg"
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[15px] font-medium leading-6 tracking-[-0.012em] text-[var(--fg)]">
                  {displayName}
                </h3>
                {builtin && <BuiltInBadge />}
                {local && <LocalBadge />}
                {plugin.recommended && <RecommendedBadge />}
                {plugin.essential && <EssentialBadge />}
                {(plugin.state === "failed" || plugin.state === "pending") && (
                  <PluginStatePill state={plugin.state} />
                )}
              </div>

              <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-[var(--fg-subtle)]">
                <span className="font-mono">{plugin.id}</span>
                {plugin.version && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">v{plugin.version}</span>
                  </>
                )}
                {plugin.author && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{plugin.author}</span>
                  </>
                )}
              </div>

              <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
                {description}
              </p>

              {plugin.origin && (
                <div className="mt-2">
                  <PluginOriginRow origin={plugin.origin} />
                </div>
              )}

              {plugin.origin && (
                <div className="mt-3 space-y-1.5">
                  {plugin.origin.managed ? (
                    <PluginManageActions
                      name={displayName}
                      local={local}
                      busy={busyId === plugin.id}
                      onUpdate={onUpdate}
                      onRemove={onRemove}
                    />
                  ) : null}
                  {local && (
                    <p className="text-[11.5px] text-[var(--fg-subtle)]">
                      {t(
                        plugin.origin.managed
                          ? "settings.plugins.manage.reloadHint"
                          : "settings.plugins.manage.unmanagedHint",
                      )}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5 pt-1">
            {hasConsole && contributedPage?.scope === "project" && onOpenProjectPage && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onOpenProjectPage(contributedPage.id)}
                className="gap-1.5"
              >
                <ExternalLink className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.plugins.openInWorkspace")}</span>
              </Button>
            )}
            {plugin.essential ? (
              <Tooltip content={t("settings.plugins.essentialTooltip")} side="left">
                <div>{toggleSwitch}</div>
              </Tooltip>
            ) : (
              toggleSwitch
            )}
          </div>
        </div>

        {plugin.error && (
          <div className="mt-3 flex items-center gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
            <AlertCircle className="size-4 shrink-0" strokeWidth={1.5} />
            <span>{formatUserError(plugin.error, t)}</span>
          </div>
        )}
      </div>

      {/* Underline tabs */}
      <div role="tablist" className="flex items-center gap-5 border-b border-[var(--border)]">
        {[
          {
            id: "readme" as const,
            label: t("settings.plugins.tabs.readme"),
            icon: BookOpen,
          },
          ...(hasConsole
            ? [
                {
                  id: "console" as const,
                  label: t("settings.plugins.tabs.console"),
                  icon: AppWindow,
                },
              ]
            : []),
          ...(hasSettingsTab
            ? [
                {
                  id: "settings" as const,
                  label: t("settings.plugins.tabs.settings"),
                  icon: Sliders,
                },
              ]
            : []),
          {
            id: "manifest" as const,
            label: t("settings.plugins.tabs.manifest"),
            icon: FileCode2,
          },
        ].map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(item.id)}
              className={cn(
                "relative -mb-px inline-flex h-[34px] cursor-pointer items-center gap-1.5 border-b-[1.5px] text-[12.5px] font-medium transition-colors duration-[120ms]",
                active
                  ? "border-[var(--fg)] text-[var(--fg)]"
                  : "border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]",
              )}
            >
              <Icon className="size-3.5" strokeWidth={1.5} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab panels */}
      {tab === "readme" && (
        <div className="pt-1 pb-4">
          {readme ? (
            <MarkdownContent content={readme} enableShellActions inlineShellOutput />
          ) : (
            <div className="flex flex-col items-center gap-2 py-10 text-center text-[13px] text-[var(--fg-subtle)]">
              <BookOpen className="size-5 opacity-70" strokeWidth={1.5} />
              <span>{t("settings.plugins.noReadme")}</span>
            </div>
          )}
        </div>
      )}

      {tab === "console" && contributedPage && (
        <SettingsCard className="flex min-h-[440px] flex-col">
          <PluginPageView
            pageId={contributedPage.id}
            closeOnSessionNavigate
            onCloseRequest={onCloseSettings}
          />
        </SettingsCard>
      )}

      {tab === "settings" && plugin.extensionPoints?.includes("channel") && (
        <PluginChannelSection pluginId={plugin.id} />
      )}

      {tab === "settings" && plugin.id === "github-issues" && <GithubAppIdentitySection />}
      {tab === "settings" && plugin.id === "github-issues" && <GithubPreflightSection />}

      {tab === "settings" &&
        (hasFields && snapshot ? (
          <PluginSettingsForm
            plugin={plugin}
            snapshot={snapshot}
            busyId={busyId}
            onSaveField={onSaveField}
          />
        ) : !snapshot && plugin.hasSettings ? (
          <SettingsCard>
            <ListSkeleton rows={3} />
          </SettingsCard>
        ) : null)}

      {tab === "manifest" && (
        <SettingsCard>
          <SettingsRow title={t("settings.plugins.manifest.id")}>
            <span className="font-mono text-[12px] select-text">{plugin.id}</span>
          </SettingsRow>
          <SettingsRow title={t("settings.plugins.manifest.source")}>
            <span className="text-[12.5px]">
              {t(
                builtin
                  ? "settings.plugins.manifest.sourceBuiltin"
                  : local
                    ? "settings.plugins.manifest.sourceLocal"
                    : "settings.plugins.manifest.sourceExternal",
              )}
            </span>
          </SettingsRow>
          {plugin.origin && (
            <SettingsRow title={t("settings.plugins.manifest.folder")}>
              <PluginOriginRow origin={{ ...plugin.origin, source: "local" }} />
            </SettingsRow>
          )}
          <SettingsRow title={t("settings.plugins.manifest.api")}>
            <span className="font-mono text-[12px]">{plugin.api ?? "^1"}</span>
          </SettingsRow>
          <ManifestTags
            title={t("settings.plugins.manifest.extensionPoints")}
            tags={plugin.extensionPoints}
          />
          <ManifestTags title={t("settings.plugins.manifest.requires")} tags={plugin.requires} />
          <ManifestTags title={t("settings.plugins.manifest.provides")} tags={plugin.provides} />
        </SettingsCard>
      )}
    </div>
  );
}

function ManifestTags({
  title,
  tags,
}: {
  readonly title: string;
  readonly tags: readonly string[] | undefined;
}) {
  if (!tags || tags.length === 0) return null;
  return (
    <SettingsRow title={title}>
      <div className="flex flex-wrap justify-end gap-1">
        {tags.map((tag) => (
          <span
            key={tag}
            className="rounded-md bg-[var(--surface)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--fg)]"
          >
            {tag}
          </span>
        ))}
      </div>
    </SettingsRow>
  );
}
