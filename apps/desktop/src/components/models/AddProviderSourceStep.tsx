import {
  ChevronRight,
  Download,
  Loader2,
  Puzzle,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type {
  DesktopRuntimeEntry,
  PluginInfoRecord,
  ProviderCatalogItem,
} from "../../store/session-store.ts";
import { isModelRoutedOnlyRuntime } from "../../store/session/types.ts";
import { IconButton } from "../ui/icon-button.tsx";
import {
  CLOUD_PRESETS,
  LOCAL_PRESETS,
  groupProviderCatalogItems,
  isSameNameRuntimeProvider,
  type ProviderPreset,
} from "./presets.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

export interface AddProviderSourceStepProps {
  readonly catalogItems: readonly ProviderCatalogItem[];
  readonly catalogLoading: boolean;
  readonly catalogError: string | null;
  readonly addedKeys: ReadonlySet<string>;
  readonly runtimes: readonly DesktopRuntimeEntry[];
  readonly plugins: readonly PluginInfoRecord[];
  readonly attachingKey: string | null;
  readonly actionError: string | null;
  readonly selectedPresetId: string | null;
  readonly onChooseCatalogItem: (item: ProviderCatalogItem) => void;
  readonly onInstallRuntime: (runtime: DesktopRuntimeEntry) => void;
  readonly onChoosePreset: (preset: ProviderPreset) => void;
  readonly onChooseCustom: () => void;
  readonly onChoosePlugins: () => void;
}

const CARD_BASE_CLASS =
  "ui-row flex items-center gap-2.5 rounded-[10px] border px-2.5 py-2 text-left transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]";

export function AddProviderSourceStep({
  catalogItems,
  catalogLoading,
  catalogError,
  addedKeys,
  runtimes,
  plugins,
  attachingKey,
  actionError,
  selectedPresetId,
  onChooseCatalogItem,
  onInstallRuntime,
  onChoosePreset,
  onChooseCustom,
  onChoosePlugins,
}: AddProviderSourceStepProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  const normalizedQuery = query.trim().toLowerCase();

  const { runtimeGroups, pluginItems } = useMemo(
    () => groupProviderCatalogItems(catalogItems, runtimes),
    [catalogItems, runtimes],
  );

  const matchesCatalogItem = (
    item: ProviderCatalogItem,
    groupSearchHint: string,
  ) => {
    if (!normalizedQuery) return true;
    return (
      item.providerId.toLowerCase().includes(normalizedQuery) ||
      item.key.toLowerCase().includes(normalizedQuery) ||
      item.label.toLowerCase().includes(normalizedQuery) ||
      (item.runtimeId?.toLowerCase().includes(normalizedQuery) ?? false) ||
      groupSearchHint.toLowerCase().includes(normalizedQuery)
    );
  };

  const filteredRuntimeGroups = useMemo(
    () =>
      runtimeGroups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) =>
            matchesCatalogItem(item, group.runtimeLabel),
          ),
        }))
        .filter((group) => group.items.length > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runtimeGroups, normalizedQuery],
  );

  const filteredPluginItems = useMemo(
    () =>
      pluginItems.filter((item) =>
        matchesCatalogItem(item, item.pluginId ?? "plugin"),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginItems, normalizedQuery],
  );

  const matchesPreset = (preset: ProviderPreset) => {
    if (!normalizedQuery) return true;
    const title = (
      preset.labelKey ? t(preset.labelKey) : preset.label
    ).toLowerCase();
    const desc = t(`models.wizard.shortDesc.${preset.id}`).toLowerCase();
    return (
      preset.id.toLowerCase().includes(normalizedQuery) ||
      title.includes(normalizedQuery) ||
      desc.includes(normalizedQuery) ||
      "mira".includes(normalizedQuery)
    );
  };

  const cloudItems = useMemo(
    () => CLOUD_PRESETS.filter(matchesPreset),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [normalizedQuery, t],
  );
  const localItems = useMemo(
    () => LOCAL_PRESETS.filter(matchesPreset),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [normalizedQuery, t],
  );

  const showCustom =
    !normalizedQuery ||
    t("models.wizard.customShortTitle")
      .toLowerCase()
      .includes(normalizedQuery) ||
    t("models.wizard.customShortDesc")
      .toLowerCase()
      .includes(normalizedQuery) ||
    "custom".includes(normalizedQuery) ||
    "mira".includes(normalizedQuery);

  const showPlugins =
    !normalizedQuery ||
    t("models.wizard.fromPluginTitle")
      .toLowerCase()
      .includes(normalizedQuery) ||
    t("models.wizard.fromPluginShortDesc")
      .toLowerCase()
      .includes(normalizedQuery) ||
    "plugin".includes(normalizedQuery);

  const hasMiraItems =
    filteredPluginItems.length > 0 ||
    cloudItems.length > 0 ||
    localItems.length > 0 ||
    showCustom ||
    showPlugins;

  // Engines that exist only to serve their own models have no catalog entry until
  // installed, so offer the installation itself here.
  const installableRuntimes = runtimes.filter(
    (rt) =>
      isModelRoutedOnlyRuntime(rt) &&
      rt.supportsInstall &&
      (rt.state === "not-installed" || rt.state === "installing") &&
      (!normalizedQuery ||
        rt.label.toLowerCase().includes(normalizedQuery) ||
        rt.id.toLowerCase().includes(normalizedQuery)),
  );

  const hasAny =
    filteredRuntimeGroups.length > 0 ||
    installableRuntimes.length > 0 ||
    hasMiraItems;
  const isBusy = Boolean(attachingKey);

  const renderCatalogCard = (
    item: ProviderCatalogItem,
    subtitle: string,
    needsSetupArrow = false,
  ) => {
    const isAdded = Boolean(item.added) || addedKeys.has(item.key);
    const isAttaching = attachingKey === item.key;
    const disabled = isAdded || isBusy;

    return (
      <button
        key={item.key}
        type="button"
        data-testid={`provider-catalog-${item.key}`}
        disabled={disabled}
        aria-disabled={isAdded}
        onClick={() => {
          if (!disabled) {
            onChooseCatalogItem(item);
          }
        }}
        className={cn(
          CARD_BASE_CLASS,
          isAdded
            ? "cursor-default border-[var(--border)] bg-[var(--surface)] opacity-65"
            : isBusy
              ? "cursor-wait border-[var(--border)] bg-[var(--surface-raised)] opacity-75"
              : "cursor-pointer border-[var(--border)] bg-[var(--surface-raised)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)]",
        )}
      >
        <ProviderIcon id={item.providerId} label={item.label} size={24} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-medium leading-4 tracking-[-0.008em] text-[var(--fg)]">
            {item.label}
          </div>
          <div className="mt-0.5 truncate text-[11px] leading-3.5 text-[var(--fg-subtle)]">
            {subtitle}
          </div>
        </div>
        {isAdded ? (
          <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface-raised)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
            {t("models.wizard.addedBadge")}
          </span>
        ) : isAttaching ? (
          <Loader2
            className="size-3.5 shrink-0 status-arc-spin text-[var(--fg-muted)]"
            strokeWidth={1.5}
          />
        ) : needsSetupArrow ? (
          <ChevronRight
            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
        ) : null}
      </button>
    );
  };

  const renderPresetCard = (preset: ProviderPreset) => {
    const title = preset.labelKey ? t(preset.labelKey) : preset.label;
    const isSelected = selectedPresetId === preset.id;

    return (
      <button
        key={`preset:${preset.id}`}
        type="button"
        disabled={isBusy}
        onClick={() => onChoosePreset(preset)}
        className={cn(
          CARD_BASE_CLASS,
          isBusy ? "cursor-wait opacity-75" : "cursor-pointer",
          isSelected
            ? "border-[var(--border-strong)] bg-[var(--selected)]"
            : "border-[var(--border)] bg-[var(--surface-raised)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)]",
        )}
      >
        <ProviderIcon
          id={preset.id}
          label={title}
          api={preset.api}
          baseUrl={preset.baseUrl}
          size={24}
        />
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px] font-medium leading-4 tracking-[-0.008em] text-[var(--fg)]">
            {title}
          </div>
          <div className="mt-0.5 truncate text-[11px] leading-3.5 text-[var(--fg-subtle)]">
            {t(`models.wizard.shortDesc.${preset.id}`)}
          </div>
        </div>
      </button>
    );
  };

  return (
    <div className="space-y-4">
      {/* Top search input */}
      <div className="ui-search-box flex h-[30px] items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
        <Search className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
        <input
          ref={searchInputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Escape" &&
              query &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            }
          }}
          placeholder={t("models.wizard.searchServices")}
          aria-label={t("models.wizard.searchServices")}
          className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
        />
        {query && (
          <IconButton
            small
            label={t("models.clearSearch")}
            onClick={() => {
              setQuery("");
              searchInputRef.current?.focus();
            }}
          >
            <X className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        )}
      </div>

      {(actionError || catalogError) && (
        <div className="rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
          {actionError ?? catalogError}
        </div>
      )}

      {!hasAny && !catalogLoading ? (
        <div className="py-10 text-center text-[13px] text-[var(--fg-subtle)]">
          {t("models.wizard.noMatchingServices")}
        </div>
      ) : (
        <div className="space-y-4">
          {/* Engine built-in groups (one per installed runtime) */}
          {filteredRuntimeGroups.map((group) => {
            const isSameNameGroup =
              group.items.length > 0 &&
              group.items.every((item) =>
                isSameNameRuntimeProvider(group.runtimeLabel, item.label),
              );
            return (
              <section key={group.runtimeId} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-[var(--fg-muted)]">
                    {isSameNameGroup
                      ? group.runtimeLabel
                      : t("models.wizard.groupEngineBuiltin", {
                          engine: group.runtimeLabel,
                        })}
                  </span>
                  <span className="text-[10.5px] text-[var(--fg-subtle)]">
                    {t("models.wizard.groupEngineNativeUaHint", {
                      engine: group.runtimeLabel,
                    })}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {group.items.map((item) => {
                    const subtitle = item.accountSignIn
                      ? t("models.wizard.catalogAccountSignIn")
                      : item.requiresApiKey === false
                        ? t("models.wizard.catalogNoKeyRequired")
                        : t("models.wizard.catalogEngineApiKey", {
                            engine: group.runtimeLabel,
                          });
                    return renderCatalogCard(item, subtitle);
                  })}
                </div>
              </section>
            );
          })}

          {installableRuntimes.length > 0 && (
            <section className="space-y-1.5">
              <span className="text-[11px] font-medium text-[var(--fg-muted)]">
                {t("models.wizard.groupInstallable")}
              </span>
              <div className="grid grid-cols-2 gap-2">
                {installableRuntimes.map((rt) => {
                  const installing = rt.state === "installing";
                  const percent = rt.installProgress?.percent;
                  return (
                    <button
                      key={rt.id}
                      type="button"
                      data-testid={`runtime-install-${rt.id}`}
                      disabled={installing || isBusy}
                      onClick={() => onInstallRuntime(rt)}
                      className={cn(
                        CARD_BASE_CLASS,
                        "border-[var(--border)] bg-[var(--surface-raised)]",
                        installing || isBusy
                          ? "cursor-wait opacity-75"
                          : "cursor-pointer hover:border-[var(--border-strong)] hover:bg-[var(--hover)]",
                      )}
                    >
                      <ProviderIcon id={rt.id} label={rt.label} size={24} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium leading-4 tracking-[-0.008em] text-[var(--fg)]">
                          {rt.label}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] leading-3.5 tabular-nums text-[var(--fg-subtle)]">
                          {!installing
                            ? t("models.wizard.installRuntimeHint")
                            : rt.installProgress?.phase === "downloading" &&
                                percent !== undefined
                              ? t("settings.runtime.progress.downloadingPercent", {
                                  percent,
                                })
                              : t("settings.runtime.state.installing")}
                        </div>
                      </div>
                      {installing ? (
                        <Loader2
                          className="size-3.5 shrink-0 status-arc-spin text-[var(--fg-muted)]"
                          strokeWidth={1.5}
                        />
                      ) : (
                        <Download
                          className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                          strokeWidth={1.5}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Subtle loading cue on cold open while catalog is still arriving */}
          {catalogLoading && catalogItems.length === 0 && (
            <div className="flex items-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--fg-subtle)]">
              <Loader2
                className="size-3.5 shrink-0 status-arc-spin"
                strokeWidth={1.5}
              />
              <span>{t("models.wizard.loadingCatalog")}</span>
            </div>
          )}

          {/* Mira-connected group (plugins + cloud/local direct presets + custom) */}
          {hasMiraItems && (
            <section className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--fg-muted)]">
                  {t("models.wizard.groupMiraConnected")}
                </span>
                <span className="text-[10.5px] text-[var(--fg-subtle)]">
                  {t("models.wizard.groupMiraUaHint")}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {filteredPluginItems.map((item) => {
                  const pluginRecord = item.pluginId
                    ? plugins.find((p) => p.id === item.pluginId)
                    : undefined;
                  const needsPluginSetup = Boolean(
                    item.pluginId &&
                      pluginRecord &&
                      pluginRecord.state !== "active" &&
                      pluginRecord.state !== "enabled",
                  );
                  const subtitle = needsPluginSetup
                    ? t("models.wizard.catalogPluginConfigure")
                    : t("models.wizard.catalogPluginSource");
                  return renderCatalogCard(item, subtitle, needsPluginSetup);
                })}

                {cloudItems.map(renderPresetCard)}
                {localItems.map(renderPresetCard)}

                {showCustom && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={onChooseCustom}
                    className={cn(
                      CARD_BASE_CLASS,
                      isBusy ? "cursor-wait opacity-75" : "cursor-pointer",
                      selectedPresetId === "custom"
                        ? "border-[var(--border-strong)] bg-[var(--selected)]"
                        : "border-[var(--border)] bg-[var(--surface-raised)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)]",
                    )}
                  >
                    <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-[var(--surface)] text-[var(--fg-muted)]">
                      <SlidersHorizontal
                        className="size-3.5"
                        strokeWidth={1.5}
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[12.5px] font-medium leading-4 tracking-[-0.008em] text-[var(--fg)]">
                        {t("models.wizard.customShortTitle")}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] leading-3.5 text-[var(--fg-subtle)]">
                        {t("models.wizard.customShortDesc")}
                      </div>
                    </div>
                  </button>
                )}

                {showPlugins && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={onChoosePlugins}
                    className={cn(
                      CARD_BASE_CLASS,
                      isBusy ? "cursor-wait opacity-75" : "cursor-pointer",
                      "border-[var(--border)] bg-[var(--surface-raised)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)]",
                    )}
                  >
                    <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-[var(--surface)] text-[var(--fg-muted)]">
                      <Puzzle className="size-3.5" strokeWidth={1.5} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[12.5px] font-medium leading-4 tracking-[-0.008em] text-[var(--fg)]">
                        {t("models.wizard.fromPluginTitle")}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] leading-3.5 text-[var(--fg-subtle)]">
                        {t("models.wizard.fromPluginShortDesc")}
                      </div>
                    </div>
                    <ChevronRight
                      className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                      strokeWidth={1.5}
                    />
                  </button>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
