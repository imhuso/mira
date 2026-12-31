import { formatUserError } from "../../lib/humanize-error.ts";
import type { ModelInfo, ModelRef } from "@mira/runtime-api";
import {
  ArrowLeft,
  Eye,
  EyeOff,
  Loader2,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  useSessionStore,
  type DesktopRuntimeEntry,
  type ProviderCatalogItem,
  type ValidateProviderResult,
} from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { AddProviderForm } from "./AddProviderForm.tsx";
import { AddProviderSourceStep } from "./AddProviderSourceStep.tsx";
import {
  FALLBACK_APIS,
  PROVIDER_PRESETS,
  computeInitialDefaultModelId,
  findAttachedProvider,
  isSameNameRuntimeProvider,
  parseRuntimeIdFromProviderKey,
  resolveEffectiveProviderId,
  resolveProviderKey,
  resolveRuntimeDisplayLabel,
  resolveRuntimeEngineBadgeLabel,
  suggestUniqueProviderId,
  type ProviderPreset,
} from "./presets.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

type WizardStep = 1 | 2;

export interface AddProviderDialogResult {
  readonly providerId: string;
  readonly chosenModelRef?: ModelRef;
  readonly firstModelRef?: ModelRef;
  readonly autoLogin?: boolean;
}

export interface AddProviderDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onSuccess?: (result: AddProviderDialogResult) => void;
}

export function AddProviderDialog({
  open,
  onClose,
  onSuccess,
}: AddProviderDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();

  const providers = useSessionStore((s) => s.providers);
  const runtimes = useSessionStore((s) => s.runtimes);
  const plugins = useSessionStore((s) => s.plugins);
  const supportedApis = useSessionStore((s) => s.supportedApis);
  const validateProvider = useSessionStore((s) => s.validateProvider);
  const addProvider = useSessionStore((s) => s.addProvider);
  const setModelTier = useSessionStore((s) => s.setModelTier);
  const fetchProviderCatalog = useSessionStore((s) => s.fetchProviderCatalog);
  const attachProvider = useSessionStore((s) => s.attachProvider);
  const installRuntime = useSessionStore((s) => s.installRuntime);
  const openPluginCategory = useSettingsStore((s) => s.openPluginCategory);

  const apiOptions = supportedApis.length > 0 ? supportedApis : FALLBACK_APIS;
  const defaultApi = apiOptions.includes("openai-completions")
    ? "openai-completions"
    : (apiOptions[0] ?? "openai-completions");

  const [step, setStep] = useState<WizardStep>(1);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [id, setId] = useState("");
  const [label, setLabel] = useState("");
  const [api, setApi] = useState<string>(defaultApi);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [validationResult, setValidationResult] =
    useState<ValidateProviderResult | null>(null);
  const [validating, setValidating] = useState(false);

  const [manualModels, setManualModels] = useState<ModelInfo[]>([]);
  const [defaultModelId, setDefaultModelId] = useState<string | null>(null);
  const [defaultTouched, setDefaultTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [catalogItems, setCatalogItems] = useState<
    readonly ProviderCatalogItem[]
  >([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [attachingKey, setAttachingKey] = useState<string | null>(null);
  const [catalogActionError, setCatalogActionError] = useState<string | null>(
    null,
  );
  const [selectedCatalogItem, setSelectedCatalogItem] =
    useState<ProviderCatalogItem | null>(null);
  const [runtimeApiKey, setRuntimeApiKey] = useState("");
  const [showRuntimeApiKey, setShowRuntimeApiKey] = useState(false);
  const validationSeqRef = useRef(0);
  // Changes whenever the dialog opens or closes: a long install must not act on a later one.
  const openSeqRef = useRef(0);
  useEffect(() => {
    openSeqRef.current += 1;
  }, [open]);
  // An engine that becomes ready while the dialog is open brings new catalog entries.
  const readyRuntimeIds = runtimes
    .filter((rt) => rt.state === "ready")
    .map((rt) => rt.id)
    .join(",");
  const busy = validating || saving || Boolean(attachingKey);

  // Reset wizard every time the dialog opens.
  useEffect(() => {
    if (!open) return;
    validationSeqRef.current += 1;
    setStep(1);
    setSelectedPresetId(null);
    setId("");
    setLabel("");
    setApi(defaultApi);
    setBaseUrl("");
    setApiKey("");
    setFormError(null);
    setValidationResult(null);
    setValidating(false);
    setManualModels([]);
    setDefaultModelId(null);
    setDefaultTouched(false);
    setSaving(false);
    setSaveError(null);
    setCatalogError(null);
    setAttachingKey(null);
    setCatalogActionError(null);
    setSelectedCatalogItem(null);
    setRuntimeApiKey("");
    setShowRuntimeApiKey(false);
  }, [open, defaultApi]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError(null);
    void fetchProviderCatalog()
      .then((items) => {
        if (!cancelled) {
          setCatalogItems(items);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setCatalogError(formatUserError(err, t));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setCatalogLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, fetchProviderCatalog, readyRuntimeIds, t]);

  const existingProviderIds = useMemo(
    () => new Set(providers.map((p) => p.id)),
    [providers],
  );
  const existingAddedKeys = useMemo(
    () => new Set(providers.map(resolveProviderKey)),
    [providers],
  );

  const selectedPreset = useMemo(
    () => PROVIDER_PRESETS.find((p) => p.id === selectedPresetId) ?? null,
    [selectedPresetId],
  );

  const isCustom = selectedPresetId === "custom";
  const effectiveId = resolveEffectiveProviderId(id, baseUrl);
  const idConflict = Boolean(
    effectiveId && existingProviderIds.has(effectiveId),
  );
  const suggestedId = idConflict
    ? suggestUniqueProviderId(effectiveId, existingProviderIds)
    : null;

  const discoveredModels = useMemo(
    () => (validationResult?.ok ? (validationResult.models ?? []) : []),
    [validationResult],
  );

  const resetValidation = () => {
    validationSeqRef.current += 1;
    setValidationResult(null);
    setFormError(null);
    setSaveError(null);
  };

  const handleChoosePreset = (preset: ProviderPreset) => {
    validationSeqRef.current += 1;
    const nextId = suggestUniqueProviderId(preset.id, existingProviderIds);
    const baseLabel = preset.labelKey ? t(preset.labelKey) : preset.label;
    setSelectedCatalogItem(null);
    setSelectedPresetId(preset.id);
    setId(nextId);
    setLabel(baseLabel);
    setApi(preset.api);
    setBaseUrl(preset.baseUrl);
    setApiKey("");
    setManualModels([]);
    setDefaultModelId(null);
    setDefaultTouched(false);
    setValidationResult(null);
    setFormError(null);
    setSaveError(null);
    setStep(2);
  };

  const handleChooseCustom = () => {
    validationSeqRef.current += 1;
    setSelectedCatalogItem(null);
    setSelectedPresetId("custom");
    setId("");
    setLabel("");
    setApi(defaultApi);
    setBaseUrl("");
    setApiKey("");
    setManualModels([]);
    setDefaultModelId(null);
    setDefaultTouched(false);
    setValidationResult(null);
    setFormError(null);
    setSaveError(null);
    setStep(2);
  };

  const handleChoosePlugins = () => {
    onClose();
    openPluginCategory("model");
  };

  const completeCatalogAttach = (
    item: ProviderCatalogItem,
    autoLogin = false,
  ) => {
    const state = useSessionStore.getState();
    const attached = findAttachedProvider(state.providers, item);
    const resolvedProviderId = attached?.id ?? item.providerId;
    const firstModel = state.modelEntries.find(
      (m) => m.provider === resolvedProviderId && m.available,
    );
    const firstModelRef: ModelRef | undefined = firstModel
      ? { provider: firstModel.provider, id: firstModel.id }
      : undefined;
    onSuccess?.({
      providerId: resolvedProviderId,
      ...(firstModelRef
        ? { firstModelRef, chosenModelRef: firstModelRef }
        : {}),
      ...(autoLogin ? { autoLogin: true } : {}),
    });
    onClose();
  };

  /** Installs the engine, then adds its account provider and starts signing in. */
  const handleInstallRuntime = async (runtime: DesktopRuntimeEntry) => {
    const seq = openSeqRef.current;
    setCatalogActionError(null);
    try {
      await installRuntime(runtime.id);
      const items = await fetchProviderCatalog();
      if (seq !== openSeqRef.current) return;
      setCatalogItems(items);
      const item = items.find(
        (entry) => entry.runtimeId === runtime.id && entry.accountSignIn,
      );
      if (item?.added) {
        completeCatalogAttach(item, true);
      } else if (item) {
        await handleChooseCatalogItem(item);
      }
    } catch (err) {
      if (seq === openSeqRef.current) {
        setCatalogActionError(formatUserError(err, t));
      }
    }
  };

  const handleChooseCatalogItem = async (item: ProviderCatalogItem) => {
    if (item.added || existingAddedKeys.has(item.key)) return;
    setCatalogActionError(null);
    setSaveError(null);

    if (item.source === "plugin") {
      const pluginRecord = item.pluginId
        ? plugins.find((p) => p.id === item.pluginId)
        : undefined;
      if (
        item.pluginId &&
        pluginRecord &&
        pluginRecord.state !== "active" &&
        pluginRecord.state !== "enabled"
      ) {
        onClose();
        openPluginCategory("model");
        return;
      }
      setAttachingKey(item.key);
      try {
        await attachProvider({ key: item.key });
        completeCatalogAttach(item);
      } catch (err) {
        setCatalogActionError(formatUserError(err, t));
      } finally {
        setAttachingKey(null);
      }
      return;
    }

    // Runtime built-in provider
    if (item.accountSignIn) {
      setAttachingKey(item.key);
      try {
        await attachProvider({ key: item.key });
        completeCatalogAttach(item, true);
      } catch (err) {
        setCatalogActionError(formatUserError(err, t));
      } finally {
        setAttachingKey(null);
      }
      return;
    }

    if (item.requiresApiKey === false) {
      setAttachingKey(item.key);
      try {
        await attachProvider({ key: item.key });
        completeCatalogAttach(item);
      } catch (err) {
        setCatalogActionError(formatUserError(err, t));
      } finally {
        setAttachingKey(null);
      }
      return;
    }

    // Runtime API-key provider -> Step 2 focused engine credential form
    validationSeqRef.current += 1;
    setSelectedPresetId(null);
    setSelectedCatalogItem(item);
    setRuntimeApiKey("");
    setShowRuntimeApiKey(false);
    setSaveError(null);
    setStep(2);
  };

  const handleSaveRuntimeCatalogItem = async () => {
    if (!selectedCatalogItem) return;
    setSaveError(null);
    setSaving(true);
    try {
      const trimmedKey = runtimeApiKey.trim();
      await attachProvider({
        key: selectedCatalogItem.key,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      });
      completeCatalogAttach(selectedCatalogItem);
    } catch (err) {
      setSaveError(formatUserError(err, t));
    } finally {
      setSaving(false);
    }
  };

  const runValidation = async (
    overrideApiKey?: string,
  ): Promise<ValidateProviderResult | null> => {
    setFormError(null);
    setSaveError(null);
    if (!baseUrl.trim()) {
      setFormError(t("models.errorBaseUrlRequired"));
      return null;
    }
    const keyMode = isCustom
      ? "optional"
      : (selectedPreset?.keyMode ?? "optional");
    const effectiveKey = (overrideApiKey ?? apiKey).trim();
    if (keyMode === "required" && !effectiveKey) {
      setFormError(t("models.wizard.errorApiKeyRequired"));
      return null;
    }

    const seq = ++validationSeqRef.current;
    setValidating(true);
    try {
      const res = await validateProvider({
        api: api || defaultApi,
        baseUrl: baseUrl.trim(),
        ...(keyMode !== "none" && effectiveKey ? { apiKey: effectiveKey } : {}),
      });
      if (seq !== validationSeqRef.current) return null;
      setValidationResult(res);
      if (res.ok && !defaultTouched) {
        const combined = [...(res.models ?? []), ...manualModels];
        setDefaultModelId(computeInitialDefaultModelId(combined));
      }
      return res;
    } catch (err) {
      if (seq !== validationSeqRef.current) return null;
      const res: ValidateProviderResult = {
        ok: false,
        status: "offline",
        error: err instanceof Error ? err.message : String(err),
      };
      setValidationResult(res);
      return res;
    } finally {
      if (seq === validationSeqRef.current) {
        setValidating(false);
      }
    }
  };

  const handleAddManualModels = (modelIds: readonly string[]) => {
    const existingIds = new Set([
      ...discoveredModels.map((m) => m.id),
      ...manualModels.map((m) => m.id),
    ]);
    const additions: ModelInfo[] = modelIds
      .filter((mid) => !existingIds.has(mid))
      .map((mid) => ({ id: mid, name: mid }));
    if (additions.length === 0) return;

    const nextManual = [...manualModels, ...additions];
    setManualModels(nextManual);
    if (!defaultTouched) {
      setDefaultModelId(
        computeInitialDefaultModelId([...discoveredModels, ...nextManual]),
      );
    }
  };

  const handleRemoveManualModel = (modelId: string) => {
    const nextManual = manualModels.filter((m) => m.id !== modelId);
    setManualModels(nextManual);
    if (defaultModelId === modelId) {
      setDefaultModelId(null);
    }
  };

  const handleSave = async () => {
    setFormError(null);
    setSaveError(null);
    if (!baseUrl.trim()) {
      setFormError(t("models.errorBaseUrlRequired"));
      return;
    }
    if (idConflict) return;

    setSaving(true);
    try {
      const keyMode = isCustom
        ? "optional"
        : (selectedPreset?.keyMode ?? "optional");
      const created = await addProvider({
        ...(effectiveId ? { id: effectiveId } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
        api: api || defaultApi,
        baseUrl: baseUrl.trim(),
        ...(keyMode !== "none" && apiKey.trim()
          ? { apiKey: apiKey.trim() }
          : {}),
        ...(manualModels.length > 0 ? { models: manualModels } : {}),
      });

      if (defaultModelId) {
        await setModelTier("default", `${created.id}/${defaultModelId}`);
      }

      const combinedModels = [...discoveredModels, ...manualModels];
      const firstModelId = combinedModels[0]?.id;
      const chosenModelRef: ModelRef | undefined = defaultModelId
        ? { provider: created.id, id: defaultModelId }
        : firstModelId
          ? { provider: created.id, id: firstModelId }
          : undefined;
      const firstModelRef: ModelRef | undefined = firstModelId
        ? { provider: created.id, id: firstModelId }
        : undefined;

      onSuccess?.({
        providerId: created.id,
        ...(chosenModelRef ? { chosenModelRef } : {}),
        ...(firstModelRef ? { firstModelRef } : {}),
      });
      onClose();
    } catch (err) {
      setSaveError(formatUserError(err, t));
    } finally {
      setSaving(false);
    }
  };

  const selectedCatalogEngineLabel = useMemo(() => {
    if (!selectedCatalogItem) return "";
    const rid =
      selectedCatalogItem.runtimeId ??
      parseRuntimeIdFromProviderKey(selectedCatalogItem.key) ??
      "";
    return resolveRuntimeDisplayLabel(
      rid,
      runtimes,
      selectedCatalogItem.runtimeLabel,
    );
  }, [selectedCatalogItem, runtimes]);

  const chosenServiceName = selectedCatalogItem
    ? selectedCatalogItem.label
    : isCustom
      ? t("models.wizard.customShortTitle")
      : selectedPreset
        ? selectedPreset.labelKey
          ? t(selectedPreset.labelKey)
          : selectedPreset.label
        : label || id;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      onEscape={() => {
        if (step === 2 && !busy) {
          resetValidation();
          setSelectedCatalogItem(null);
          setStep(1);
          return true;
        }
        return false;
      }}
      ariaLabel={t("models.addProviderButton")}
      layer="nested"
      size="auto"
      busy={busy}
      className="h-[min(580px,calc(100vh-48px))] w-full max-w-[540px]"
    >
        {/* Header: Step 1 shows dialog title; Step 2 shows back button + service icon + name */}
        <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-4">
          {step === 1 ? (
            <h2
              id={titleId}
              className="pl-1 text-[14px] leading-5 font-semibold tracking-[-0.01em] text-[var(--fg)]"
            >
              {t("models.addProviderButton")}
            </h2>
          ) : (
            <div className="flex min-w-0 items-center gap-2">
              <IconButton
                small
                label={t("models.wizard.backShort")}
                disabled={busy}
                onClick={() => {
                  resetValidation();
                  setSelectedCatalogItem(null);
                  setStep(1);
                }}
              >
                <ArrowLeft className="size-3.5" strokeWidth={1.5} />
              </IconButton>
              {selectedCatalogItem ? (
                <ProviderIcon
                  id={selectedCatalogItem.providerId}
                  label={selectedCatalogItem.label}
                  size={22}
                  boxed
                />
              ) : isCustom ? (
                <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)]">
                  <SlidersHorizontal className="size-3.5" strokeWidth={1.5} />
                </span>
              ) : (
                <ProviderIcon
                  id={selectedPreset?.id ?? id}
                  label={chosenServiceName}
                  api={api}
                  baseUrl={baseUrl}
                  size={22}
                  boxed
                />
              )}
              <h2
                id={titleId}
                className="truncate text-[14px] leading-5 font-semibold tracking-[-0.01em] text-[var(--fg)]"
              >
                {chosenServiceName}
              </h2>
              {selectedCatalogItem && selectedCatalogEngineLabel && (
                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
                  {resolveRuntimeEngineBadgeLabel(
                    selectedCatalogEngineLabel,
                    selectedCatalogItem.label,
                    t,
                  )}
                </span>
              )}
            </div>
          )}

          <IconButton
            label={t("models.closeAddForm")}
            shortcut="Esc"
            disabled={busy}
            onClick={onClose}
          >
            <X className="size-4" strokeWidth={1.5} />
          </IconButton>
        </header>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {step === 1 && (
            <AddProviderSourceStep
              catalogItems={catalogItems}
              catalogLoading={catalogLoading}
              catalogError={catalogError}
              addedKeys={existingAddedKeys}
              runtimes={runtimes}
              plugins={plugins}
              attachingKey={attachingKey}
              actionError={catalogActionError}
              selectedPresetId={selectedPresetId}
              onChooseCatalogItem={(item) => void handleChooseCatalogItem(item)}
              onInstallRuntime={(runtime) => void handleInstallRuntime(runtime)}
              onChoosePreset={handleChoosePreset}
              onChooseCustom={handleChooseCustom}
              onChoosePlugins={handleChoosePlugins}
            />
          )}

          {step === 2 && selectedCatalogItem && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!saving) {
                  void handleSaveRuntimeCatalogItem();
                }
              }}
              className="space-y-4"
            >
              <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-[12px] leading-5 text-[var(--fg-muted)]">
                {isSameNameRuntimeProvider(
                  selectedCatalogEngineLabel,
                  selectedCatalogItem.label,
                )
                  ? t("models.wizard.engineNativeIdentityCardSameName", {
                      engine: selectedCatalogEngineLabel,
                    })
                  : t("models.wizard.engineNativeIdentityCard", {
                      engine:
                        selectedCatalogEngineLabel ||
                        t("models.source.runtimeShort"),
                      provider: selectedCatalogItem.label,
                    })}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor={`${titleId}-runtime-key`}
                  className="block text-[12px] font-medium text-[var(--fg)]"
                >
                  {t("models.wizard.apiKeyLabel")}
                </label>
                <div className="relative flex items-center">
                  <input
                    id={`${titleId}-runtime-key`}
                    type={showRuntimeApiKey ? "text" : "password"}
                    autoFocus
                    value={runtimeApiKey}
                    onChange={(e) => {
                      setRuntimeApiKey(e.target.value);
                      setSaveError(null);
                    }}
                    placeholder={t("models.enterEngineApiKey", {
                      engine:
                        selectedCatalogEngineLabel ||
                        t("models.source.runtimeShort"),
                    })}
                    className="ui-input w-full pr-9 font-mono placeholder:font-sans"
                  />
                  <div className="absolute right-1 flex items-center">
                    <IconButton
                      small
                      label={
                        showRuntimeApiKey
                          ? t("models.hideApiKey")
                          : t("models.showApiKey")
                      }
                      onClick={() => setShowRuntimeApiKey((v) => !v)}
                    >
                      {showRuntimeApiKey ? (
                        <EyeOff className="size-3.5" strokeWidth={1.5} />
                      ) : (
                        <Eye className="size-3.5" strokeWidth={1.5} />
                      )}
                    </IconButton>
                  </div>
                </div>
                <p className="text-[11.5px] leading-4 text-[var(--fg-subtle)]">
                  {t("models.wizard.engineApiKeyHint", {
                    engine:
                      selectedCatalogEngineLabel ||
                      t("models.source.runtimeShort"),
                  })}
                </p>
              </div>

              {saveError && (
                <div className="rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
                  {saveError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 border-t border-[var(--border)] pt-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  disabled={saving}
                  onClick={() => {
                    setSelectedCatalogItem(null);
                    setSaveError(null);
                    setStep(1);
                  }}
                >
                  {t("models.cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  disabled={saving}
                >
                  {saving ? (
                    <Loader2
                      className="size-3.5 status-arc-spin"
                      strokeWidth={1.5}
                    />
                  ) : null}
                  {t("models.addProviderButton")}
                </Button>
              </div>
            </form>
          )}

          {step === 2 && !selectedCatalogItem && (
            <AddProviderForm
              selectedPreset={selectedPreset}
              isCustom={isCustom}
              apiOptions={apiOptions}
              id={id}
              label={label}
              api={api}
              baseUrl={baseUrl}
              apiKey={apiKey}
              effectiveId={effectiveId}
              idConflict={idConflict}
              suggestedId={suggestedId}
              formError={formError}
              saveError={saveError}
              validationResult={validationResult}
              validating={validating}
              saving={saving}
              discoveredModels={discoveredModels}
              manualModels={manualModels}
              defaultModelId={defaultModelId}
              onChangeId={(v) => {
                setId(v);
                setFormError(null);
              }}
              onChangeLabel={setLabel}
              onChangeApi={(v) => {
                setApi(v);
                resetValidation();
              }}
              onChangeBaseUrl={(v) => {
                setBaseUrl(v);
                resetValidation();
              }}
              onChangeApiKey={(v) => {
                setApiKey(v);
                resetValidation();
              }}
              onApplySuggestedId={(nextId) => {
                setId(nextId);
                setFormError(null);
              }}
              onTestConnection={(overrideKey) => void runValidation(overrideKey)}
              onAddManualModels={handleAddManualModels}
              onRemoveManualModel={handleRemoveManualModel}
              onChangeDefaultModelId={(mid) => {
                setDefaultTouched(true);
                setDefaultModelId(mid);
              }}
              onSave={() => void handleSave()}
            />
          )}
        </div>
    </Dialog>
  );
}
