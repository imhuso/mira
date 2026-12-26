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
import { resolveLocalizedText } from "../../lib/tool-presentation.ts";
import { useSubViewEscape } from "../../lib/use-subview-escape.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { parseRefString } from "../models/presets.ts";
import { PermissionPicker, type PermissionMode } from "../PermissionPicker.tsx";
import { PluginPageView } from "../PluginPageView.tsx";
import {
  joinModelAndEffort,
  splitModelAndEffort,
} from "../settings/config-layer-utils.ts";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { Button } from "../ui/button.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  isBuiltinPlugin,
  resolvePluginDescription,
  resolvePluginDisplayName,
  resolvePluginEnumLabel,
  resolvePluginFieldText,
  type PluginListItem,
  type PluginSettingsSnapshot,
} from "./plugin-types.ts";
import {
  BuiltInBadge,
  EssentialBadge,
  PluginIconTile,
  PluginStatePill,
  RecommendedBadge,
} from "./plugin-visuals.tsx";
import { GithubAppIdentitySection } from "./GithubAppIdentitySection.tsx";
import { GithubPreflightSection } from "./GithubPreflightSection.tsx";
import { PluginManageActions } from "./PluginManageActions.tsx";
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
  readonly onSaveField: (key: string, value: unknown) => Promise<void>;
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
  const { t, i18n } = useTranslation();
  const [internalTab, setInternalTab] = useState<PluginDetailTab>(initialTab);
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});

  useSubViewEscape(onBack);

  useEffect(() => {
    setInternalTab(initialTab);
  }, [plugin.id, initialTab]);

  const rawTab = activeTab ?? internalTab;
  const hasConsole = Boolean(plugin.enabled && contributedPage);
  const tab: PluginDetailTab =
    rawTab === "console" && !hasConsole ? "readme" : rawTab;

  const selectTab = (next: PluginDetailTab) => {
    setInternalTab(next);
    onTabChange?.(next);
  };

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(snapshot?.values ?? {})) {
      if (typeof v === "string" || typeof v === "number") {
        next[k] = String(v);
      }
    }
    setDraftValues(next);
  }, [snapshot]);

  const builtin = isBuiltinPlugin(plugin);
  const displayName = resolvePluginDisplayName(t, plugin);
  const description = resolvePluginDescription(t, plugin);
  const readme = resolveLocalizedText(plugin.readme, i18n.language);

  const props = snapshot?.schema?.properties ?? {};
  const propEntries = Object.entries(props);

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
                    <span className="font-mono tabular-nums">
                      v{plugin.version}
                    </span>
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

              {!builtin && (
                <PluginManageActions
                  name={displayName}
                  busy={busyId === plugin.id}
                  onUpdate={onUpdate}
                  onRemove={onRemove}
                />
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5 pt-1">
            {hasConsole &&
              contributedPage?.scope === "project" &&
              onOpenProjectPage && (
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
              <Tooltip
                content={t("settings.plugins.essentialTooltip")}
                side="left"
              >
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
      <div
        role="tablist"
        className="flex items-center gap-5 border-b border-[var(--border)]"
      >
        {(
          [
            {
              id: "readme" as const,
              label: t("settings.plugins.tabs.readme"),
              icon: BookOpen,
              count: 0,
            },
            ...(hasConsole
              ? [
                  {
                    id: "console" as const,
                    label: t("settings.plugins.tabs.console"),
                    icon: AppWindow,
                    count: 0,
                  },
                ]
              : []),
            {
              id: "settings" as const,
              label: t("settings.plugins.tabs.settings"),
              icon: Sliders,
              count: propEntries.length,
            },
            {
              id: "manifest" as const,
              label: t("settings.plugins.tabs.manifest"),
              icon: FileCode2,
              count: 0,
            },
          ]
        ).map((item) => {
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
              {item.count > 0 && (
                <span className="rounded-full bg-[var(--surface)] px-1.5 py-px font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Tab panels */}
      {tab === "readme" && (
        <div className="pt-1 pb-4">
          {readme ? (
            <MarkdownContent
              content={readme}
              enableShellActions
              inlineShellOutput
            />
          ) : (
            <div className="flex flex-col items-center gap-2 py-10 text-center text-[13px] text-[var(--fg-subtle)]">
              <BookOpen className="size-5 opacity-70" strokeWidth={1.5} />
              <span>{t("settings.plugins.noReadme")}</span>
            </div>
          )}
        </div>
      )}

      {tab === "console" && contributedPage && (
        <div className="flex min-h-[440px] flex-col overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
          <PluginPageView
            pageId={contributedPage.id}
            closeOnSessionNavigate
            onCloseRequest={onCloseSettings}
          />
        </div>
      )}

      {tab === "settings" && plugin.extensionPoints?.includes("channel") && (
        <PluginChannelSection pluginId={plugin.id} />
      )}

      {tab === "settings" && plugin.id === "github-issues" && <GithubAppIdentitySection />}
      {tab === "settings" && plugin.id === "github-issues" && <GithubPreflightSection />}

      {tab === "settings" && (
        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3.5 shadow-[var(--shadow-card)]">
          {propEntries.length === 0 ? (
            <div className="py-6 text-center text-[13px] text-[var(--fg-subtle)]">
              {t("settings.plugins.noSettings")}
            </div>
          ) : (
            <div>
              {propEntries.map(([field, meta]) => {
                const currentVal = snapshot?.values?.[field];
                const draftKey = `${plugin.id}.${field}`;
                const fieldText = resolvePluginFieldText(t, plugin.id, field, meta);
                const fieldTitle = (
                  <span
                    className={cn(
                      "text-[13px] font-medium text-[var(--fg)]",
                      !fieldText.hasTranslatedLabel && "font-mono",
                    )}
                  >
                    {fieldText.label}
                  </span>
                );

                if (meta.type === "boolean") {
                  return (
                    <div
                      key={field}
                      className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0">
                        {fieldTitle}
                        {fieldText.description && (
                          <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                            {fieldText.description}
                          </div>
                        )}
                      </div>
                      <Switch
                        checked={Boolean(currentVal)}
                        disabled={busyId === draftKey}
                        onCheckedChange={(checked) =>
                          void onSaveField(field, checked)
                        }
                        aria-label={fieldText.label}
                      />
                    </div>
                  );
                }

                if (Array.isArray(meta.enum) && meta.enum.length > 0) {
                  const strVal = String(
                    currentVal ?? meta.default ?? meta.enum[0] ?? "",
                  );
                  const enumStrings = meta.enum.map(String);
                  const isPermissionEnum =
                    enumStrings.length === 4 &&
                    enumStrings.includes("review") &&
                    enumStrings.includes("default") &&
                    enumStrings.includes("auto") &&
                    enumStrings.includes("turbo");

                  if (isPermissionEnum) {
                    const permVal: PermissionMode =
                      strVal === "review" ||
                      strVal === "default" ||
                      strVal === "auto" ||
                      strVal === "turbo"
                        ? strVal
                        : "turbo";
                    return (
                      <div
                        key={field}
                        className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                      >
                        <div className="min-w-0">
                          {fieldTitle}
                          {fieldText.description && (
                            <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                              {fieldText.description}
                            </div>
                          )}
                        </div>
                        <PermissionPicker
                          triggerVariant="select"
                          side="bottom"
                          align="end"
                          value={permVal}
                          onChange={(next) => void onSaveField(field, next)}
                        />
                      </div>
                    );
                  }

                  const resolvedOptions = meta.enum.map((ev) => {
                    const raw = String(ev);
                    const opt = resolvePluginEnumLabel(t, plugin.id, field, raw);
                    return { value: raw, label: opt.label, translated: opt.translated };
                  });
                  const anyTranslated = resolvedOptions.some((o) => o.translated);
                  return (
                    <div
                      key={field}
                      className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0">
                        {fieldTitle}
                        {fieldText.description && (
                          <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                            {fieldText.description}
                          </div>
                        )}
                      </div>
                      <Select
                        size="sm"
                        mono={!anyTranslated}
                        disabled={busyId === draftKey}
                        aria-label={fieldText.label}
                        value={strVal}
                        options={resolvedOptions.map((o) => ({
                          value: o.value,
                          label: o.label,
                        }))}
                        onValueChange={(next) => void onSaveField(field, next)}
                        className="min-w-[160px]"
                      />
                    </div>
                  );
                }

                if (
                  meta.type === "string" &&
                  (field === "defaultModel" || field === "model")
                ) {
                  const rawSpec = String(currentVal ?? meta.default ?? "");
                  const parsed = splitModelAndEffort(rawSpec);
                  const modelRef = parsed.modelRef
                    ? parseRefString(parsed.modelRef)
                    : null;
                  return (
                    <div
                      key={field}
                      className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0">
                        {fieldTitle}
                        {fieldText.description && (
                          <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                            {fieldText.description}
                          </div>
                        )}
                      </div>
                      <UnifiedModelEffortControl
                        size="sm"
                        side="bottom"
                        align="end"
                        disabled={busyId === draftKey}
                        placeholder={t("pluginApps.launchModelFollowDefault")}
                        value={modelRef}
                        effortValue={parsed.effort ?? null}
                        onModelChange={(ref, lvl) => {
                          if (!ref) {
                            void onSaveField(field, "");
                            return;
                          }
                          const refStr = ref.provider
                            ? `${ref.provider}/${ref.id}`
                            : ref.id;
                          void onSaveField(field, joinModelAndEffort(refStr, lvl));
                        }}
                        onEffortChange={(lvl) => {
                          if (!parsed.modelRef) return;
                          void onSaveField(
                            field,
                            joinModelAndEffort(parsed.modelRef, lvl),
                          );
                        }}
                      />
                    </div>
                  );
                }

                const isNumeric = meta.type === "number" || meta.type === "integer";
                return (
                  <div key={field} className="space-y-1.5 py-3 first:pt-0 last:pb-0">
                    <label className="block">{fieldTitle}</label>
                    {fieldText.description && (
                      <p className="text-[12px] text-[var(--fg-muted)]">
                        {fieldText.description}
                      </p>
                    )}
                    <div className="flex items-center gap-2 pt-0.5">
                      <input
                        type="text"
                        inputMode={isNumeric ? "numeric" : undefined}
                        value={draftValues[field] ?? ""}
                        onChange={(e) =>
                          setDraftValues((prev) => ({
                            ...prev,
                            [field]: e.target.value,
                          }))
                        }
                        placeholder={
                          meta.default !== undefined ? String(meta.default) : ""
                        }
                        className={cn(
                          "ui-input flex-1 font-mono text-[12px]",
                          isNumeric && "tabular-nums",
                        )}
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busyId === draftKey}
                        onClick={() =>
                          void onSaveField(field, draftValues[field] ?? "")
                        }
                      >
                        {t("settings.plugins.save")}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "manifest" && (
        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 text-[12.5px] shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-4 py-3">
            <span className="text-[var(--fg-muted)]">
              {t("settings.plugins.manifest.id")}
            </span>
            <span className="font-mono text-[12px] text-[var(--fg)]">
              {plugin.id}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4 py-3">
            <span className="text-[var(--fg-muted)]">
              {t("settings.plugins.manifest.source")}
            </span>
            <span className="text-[var(--fg)]">
              {builtin
                ? t("settings.plugins.manifest.sourceBuiltin")
                : t("settings.plugins.manifest.sourceExternal")}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4 py-3">
            <span className="text-[var(--fg-muted)]">
              {t("settings.plugins.manifest.api")}
            </span>
            <span className="font-mono text-[12px] text-[var(--fg)]">
              {plugin.api ?? "^1"}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4 py-3">
            <span className="text-[var(--fg-muted)]">
              {t("settings.plugins.manifest.extensionPoints")}
            </span>
            <div className="flex flex-wrap justify-end gap-1">
              {(plugin.extensionPoints?.length ?? 0) > 0 ? (
                plugin.extensionPoints!.map((ep) => (
                  <span
                    key={ep}
                    className="rounded-md bg-[var(--surface)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--fg)]"
                  >
                    {ep}
                  </span>
                ))
              ) : (
                <span className="text-[var(--fg-subtle)]">—</span>
              )}
            </div>
          </div>
          <div className="flex items-center justify-between gap-4 py-3">
            <span className="text-[var(--fg-muted)]">
              {t("settings.plugins.manifest.requires")}
            </span>
            <div className="flex flex-wrap justify-end gap-1">
              {(plugin.requires?.length ?? 0) > 0 ? (
                plugin.requires!.map((req) => (
                  <span
                    key={req}
                    className="rounded-md bg-[var(--surface)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--fg)]"
                  >
                    {req}
                  </span>
                ))
              ) : (
                <span className="text-[var(--fg-subtle)]">—</span>
              )}
            </div>
          </div>
          <div className="flex items-center justify-between gap-4 py-3">
            <span className="text-[var(--fg-muted)]">
              {t("settings.plugins.manifest.provides")}
            </span>
            <div className="flex flex-wrap justify-end gap-1">
              {(plugin.provides?.length ?? 0) > 0 ? (
                plugin.provides!.map((prov) => (
                  <span
                    key={prov}
                    className="rounded-md bg-[var(--surface)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--fg)]"
                  >
                    {prov}
                  </span>
                ))
              ) : (
                <span className="text-[var(--fg-subtle)]">—</span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
