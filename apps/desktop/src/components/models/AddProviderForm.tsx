import type { ModelInfo } from "@mira/runtime-api";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  Search,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import type { ValidateProviderResult } from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Select } from "../ui/select.tsx";
import { ModelIcon } from "./ModelIcon.tsx";
import { classifyValidationError, type ProviderPreset } from "./presets.ts";

export interface AddProviderFormProps {
  readonly selectedPreset: ProviderPreset | null;
  readonly isCustom: boolean;
  readonly apiOptions: readonly string[];
  readonly id: string;
  readonly label: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly effectiveId: string;
  readonly idConflict: boolean;
  readonly suggestedId: string | null;
  readonly formError: string | null;
  readonly saveError: string | null;
  readonly validationResult: ValidateProviderResult | null;
  readonly validating: boolean;
  readonly saving: boolean;
  readonly discoveredModels: readonly ModelInfo[];
  readonly manualModels: readonly ModelInfo[];
  readonly defaultModelId: string | null;
  readonly onChangeId: (value: string) => void;
  readonly onChangeLabel: (value: string) => void;
  readonly onChangeApi: (value: string) => void;
  readonly onChangeBaseUrl: (value: string) => void;
  readonly onChangeApiKey: (value: string) => void;
  readonly onApplySuggestedId: (nextId: string) => void;
  readonly onTestConnection: (overrideApiKey?: string) => void;
  readonly onAddManualModels: (modelIds: readonly string[]) => void;
  readonly onRemoveManualModel: (modelId: string) => void;
  readonly onChangeDefaultModelId: (modelId: string | null) => void;
  readonly onSave: () => void;
}

const INPUT_CLASS = "ui-input w-full";

export function AddProviderForm({
  selectedPreset,
  isCustom,
  apiOptions,
  id,
  label,
  api,
  baseUrl,
  apiKey,
  effectiveId,
  idConflict,
  suggestedId,
  formError,
  saveError,
  validationResult,
  validating,
  saving,
  discoveredModels,
  manualModels,
  defaultModelId,
  onChangeId,
  onChangeLabel,
  onChangeApi,
  onChangeBaseUrl,
  onChangeApiKey,
  onApplySuggestedId,
  onTestConnection,
  onAddManualModels,
  onRemoveManualModel,
  onChangeDefaultModelId,
  onSave,
}: AddProviderFormProps) {
  const { t } = useTranslation();
  const [showKey, setShowKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [manualInput, setManualInput] = useState("");
  const [showManualAdder, setShowManualAdder] = useState(false);
  const [errorDetailOpen, setErrorDetailOpen] = useState(false);

  const apiKeyInputRef = useRef<HTMLInputElement>(null);
  const baseUrlInputRef = useRef<HTMLInputElement>(null);

  const busy = validating || saving;
  const keyMode = isCustom ? "optional" : (selectedPreset?.keyMode ?? "optional");

  useEffect(() => {
    const target = isCustom ? baseUrlInputRef.current : apiKeyInputRef.current;
    target?.focus();
  }, [isCustom, selectedPreset?.id]);

  // Reset inline result UI helpers when validation is cleared.
  useEffect(() => {
    if (!validationResult) {
      setModelsExpanded(false);
      setModelQuery("");
      setShowManualAdder(false);
      setErrorDetailOpen(false);
    }
  }, [validationResult]);

  const manualIdSet = useMemo(
    () => new Set(manualModels.map((m) => m.id)),
    [manualModels],
  );

  const allModels = useMemo(() => {
    const byId = new Map<string, ModelInfo>();
    for (const m of discoveredModels) {
      byId.set(m.id, m);
    }
    for (const m of manualModels) {
      byId.set(m.id, m);
    }
    return [...byId.values()];
  }, [discoveredModels, manualModels]);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return allModels;
    return allModels.filter(
      (m) =>
        m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [allModels, modelQuery]);

  const selectedDefaultModel = useMemo(
    () => allModels.find((m) => m.id === defaultModelId) ?? null,
    [allModels, defaultModelId],
  );

  const classifiedError =
    validationResult && !validationResult.ok
      ? classifyValidationError(validationResult)
      : null;

  const isValidatedOk = Boolean(validationResult?.ok);
  const isValidatedFailed = Boolean(validationResult && !validationResult.ok);
  const errorDetailPresence = useDisclosurePresence(
    Boolean(errorDetailOpen && classifiedError?.detail),
  );

  const handleManualAdd = () => {
    const ids = manualInput
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) return;
    onAddManualModels(ids);
    setManualInput("");
  };

  const handleKeyPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    if (!pasted) return;
    const input = e.currentTarget;
    const start = input.selectionStart ?? apiKey.length;
    const end = input.selectionEnd ?? apiKey.length;
    const nextValue = (
      apiKey.slice(0, start) +
      pasted +
      apiKey.slice(end)
    ).trim();
    if (nextValue && baseUrl.trim() && !busy) {
      // Trigger validation automatically after paste completes.
      queueMicrotask(() => {
        onTestConnection(nextValue);
      });
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        if (isValidatedOk && !idConflict) {
          onSave();
        } else {
          onTestConnection();
        }
      }}
      className="space-y-3.5"
    >
      {/* Custom mode: Base URL + Protocol shown directly */}
      {isCustom && (
        <div className="space-y-2.5">
          <label className="block space-y-1 text-[12px] text-[var(--fg-muted)]">
            <span>{t("models.baseUrl")}</span>
            <input
              ref={baseUrlInputRef}
              value={baseUrl}
              onChange={(e) => onChangeBaseUrl(e.target.value)}
              placeholder={t("models.baseUrlPlaceholder")}
              className={cn(INPUT_CLASS, "font-mono")}
            />
          </label>
          <div className="space-y-1 text-[12px] text-[var(--fg-muted)]">
            <span>{t("models.protocol")}</span>
            <Select
              aria-label={t("models.protocol")}
              align="start"
              mono
              value={api}
              options={apiOptions.map((option) => ({
                value: option,
                label: option,
              }))}
              onValueChange={onChangeApi}
              className="w-full"
            />
          </div>
        </div>
      )}

      {/* API Key (omitted for local inference presets) */}
      {keyMode === "none" ? (
        <div className="flex items-center justify-between gap-2 rounded-[8px] bg-[var(--surface)]/65 px-3 py-2 text-[12px] text-[var(--fg-muted)]">
          <span>{t("models.wizard.localNoKeyHint")}</span>
          <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]">
            {baseUrl}
          </span>
        </div>
      ) : (
        <label className="block space-y-1.5 text-[12px] text-[var(--fg-muted)]">
          <span className="flex items-center gap-1.5">
            <KeyRound className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <span className="font-medium text-[var(--fg)]">
              {t("models.wizard.apiKeyLabel")}
            </span>
            {keyMode === "optional" && (
              <span className="rounded bg-[var(--hover)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-subtle)]">
                {t("models.optional")}
              </span>
            )}
          </span>
          <div className="relative">
            <input
              ref={apiKeyInputRef}
              type={showKey ? "text" : "password"}
              value={apiKey}
              onChange={(e) => onChangeApiKey(e.target.value)}
              onPaste={handleKeyPaste}
              placeholder={t("models.apiKeyPlaceholder")}
              className={cn(INPUT_CLASS, "pr-8")}
            />
            <div className="absolute inset-y-0 right-1 flex items-center">
              <IconButton
                small
                label={
                  showKey
                    ? t("models.wizard.hideKey")
                    : t("models.wizard.showKey")
                }
                onClick={() => setShowKey((v) => !v)}
                className="text-[var(--fg-subtle)] hover:text-[var(--fg)]"
              >
                {showKey ? (
                  <EyeOff className="size-3.5" strokeWidth={1.5} />
                ) : (
                  <Eye className="size-3.5" strokeWidth={1.5} />
                )}
              </IconButton>
            </div>
          </div>
          <span className="block text-[11px] text-[var(--fg-subtle)]">
            {keyMode === "required"
              ? t("models.wizard.keychainShortHint")
              : t("models.wizard.keyOptionalShortHint")}
          </span>
        </label>
      )}

      {/* Inline ID conflict notice */}
      {idConflict && suggestedId && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--fg)]">
          <span className="inline-flex items-center gap-1.5">
            <AlertCircle
              className="size-3.5 shrink-0 text-[var(--danger)]"
              strokeWidth={1.5}
            />
            {t("models.wizard.idConflictInline", {
              id: effectiveId,
              suggestion: suggestedId,
            })}
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => onApplySuggestedId(suggestedId)}
            className="h-6 px-2 text-[11px]"
          >
            {t("models.wizard.useSuggestedId", { suggestion: suggestedId })}
          </Button>
        </div>
      )}

      {/* Advanced collapsible: Base URL / Protocol / ID / Display name */}
      <div className="border-t border-[var(--border)] pt-3">
        <button
          type="button"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] py-0.5 text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        >
          <ChevronRight
            className={cn(
              "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
              advancedOpen && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <span>{t("models.wizard.advancedShort")}</span>
        </button>

        <div className="ui-disclosure" data-open={advancedOpen}>
          <div className="ui-disclosure-inner">
            <div className="space-y-2.5 pt-2.5">
              {!isCustom && (
                <>
                  <label className="block space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                    <span>{t("models.baseUrl")}</span>
                    <input
                      tabIndex={advancedOpen ? 0 : -1}
                      value={baseUrl}
                      onChange={(e) => onChangeBaseUrl(e.target.value)}
                      placeholder={t("models.baseUrlPlaceholder")}
                      className={cn(INPUT_CLASS, "font-mono text-[12px]")}
                    />
                  </label>
                  <div className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                    <span>{t("models.protocol")}</span>
                    <Select
                      aria-label={t("models.protocol")}
                      align="start"
                      mono
                      disabled={!advancedOpen}
                      value={api}
                      options={apiOptions.map((option) => ({
                        value: option,
                        label: option,
                      }))}
                      onValueChange={onChangeApi}
                      className="w-full"
                    />
                  </div>
                </>
              )}

              <div className="grid grid-cols-2 gap-2.5">
                <label className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                  <span>{t("models.providerIdOptional")}</span>
                  <input
                    tabIndex={advancedOpen ? 0 : -1}
                    value={id}
                    onChange={(e) => onChangeId(e.target.value)}
                    placeholder={t("models.providerIdPlaceholder")}
                    className={cn(
                      INPUT_CLASS,
                      "font-mono text-[12px]",
                      idConflict && "border-[var(--danger)]",
                    )}
                  />
                </label>
                <label className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                  <span>{t("models.displayName")}</span>
                  <input
                    tabIndex={advancedOpen ? 0 : -1}
                    value={label}
                    onChange={(e) => onChangeLabel(e.target.value)}
                    placeholder={t("models.displayNamePlaceholder")}
                    className={INPUT_CLASS}
                  />
                </label>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Form or save error */}
      {(formError || saveError) && (
        <div className="flex items-center gap-1.5 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
          <AlertCircle
            className="size-3.5 shrink-0 text-[var(--danger)]"
            strokeWidth={1.5}
          />
          <span>{formError ?? saveError}</span>
        </div>
      )}

      {/* Inline validation result */}
      {validating && (
        <div className="flex items-center gap-2 border-t border-[var(--border)] pt-3 text-[12px] text-[var(--fg-muted)]">
          <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.5} />
          <span>{t("models.wizard.testing")}</span>
        </div>
      )}

      {!validating && validationResult && (
        <div className="space-y-2.5 border-t border-[var(--border)] pt-3 text-[12px] text-[var(--fg)]">
          {isValidatedOk ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <CheckCircle2
                    className="size-4 shrink-0 text-[var(--success)]"
                    strokeWidth={1.5}
                  />
                  <span className="font-medium tabular-nums">
                    {allModels.length > 0
                      ? t("models.wizard.validateOkCount", {
                          count: allModels.length,
                        })
                      : t("models.wizard.validateOkEmptyInline")}
                  </span>
                </div>
                {allModels.length > 0 && (
                  <button
                    type="button"
                    aria-expanded={modelsExpanded}
                    onClick={() => setModelsExpanded((v) => !v)}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11.5px] font-medium tabular-nums text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                  >
                    <span>
                      {modelsExpanded
                        ? t("models.wizard.hideModels")
                        : t("models.wizard.showAllModels", {
                            count: allModels.length,
                          })}
                    </span>
                    <ChevronDown
                      className={cn(
                        "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                        !modelsExpanded && "-rotate-90",
                      )}
                      strokeWidth={1.5}
                    />
                  </button>
                )}
              </div>

              {/* Expandable full model list (flat hairline, no triple-nested boxes) */}
              <div
                className="ui-disclosure"
                data-open={modelsExpanded && allModels.length > 0}
              >
                <div className="ui-disclosure-inner">
                  <div className="space-y-2 pt-1">
                    <div className="flex items-center justify-between gap-2">
                      {allModels.length > 5 ? (
                        <div className="ui-search-box flex h-7 flex-1 items-center gap-1.5 rounded-[7px] pr-0.5 pl-2.5">
                          <Search
                            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                            strokeWidth={1.5}
                          />
                          <input
                            tabIndex={modelsExpanded ? 0 : -1}
                            value={modelQuery}
                            onChange={(e) => setModelQuery(e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.key === "Escape" &&
                                modelQuery &&
                                !e.nativeEvent.isComposing &&
                                e.nativeEvent.keyCode !== 229
                              ) {
                                e.preventDefault();
                                e.stopPropagation();
                                setModelQuery("");
                              }
                            }}
                            placeholder={t("models.searchProviderModels")}
                            aria-label={t("models.searchProviderModels")}
                            className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                          />
                          {modelQuery && (
                            <IconButton
                              small
                              label={t("models.clearSearch")}
                              onClick={() => setModelQuery("")}
                            >
                              <X className="size-3" strokeWidth={1.5} />
                            </IconButton>
                          )}
                        </div>
                      ) : (
                        <span className="text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                          {t("models.wizard.discoveredModels", {
                            count: allModels.length,
                          })}
                        </span>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        tabIndex={modelsExpanded ? 0 : -1}
                        disabled={busy}
                        onClick={() => setShowManualAdder((v) => !v)}
                        className="h-7 gap-1 px-2 text-[11.5px] [&_svg]:size-3"
                      >
                        <Plus className="size-3" strokeWidth={1.5} />
                        {t("models.add")}
                      </Button>
                    </div>

                    <div className="max-h-[180px] divide-y divide-[var(--border)] overflow-y-auto rounded-[8px] border border-[var(--border)]">
                      {filteredModels.length === 0 ? (
                        <div className="px-3 py-4 text-center text-[11.5px] text-[var(--fg-subtle)]">
                          {t("models.noMatchingModels")}
                        </div>
                      ) : (
                        filteredModels.map((m) => {
                          const isDefault = defaultModelId === m.id;
                          const isManual = manualIdSet.has(m.id);
                          return (
                            <div
                              key={m.id}
                              className="flex h-8 items-center justify-between gap-2 px-2.5 text-[12px]"
                            >
                              <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-[var(--fg)]">
                                <ModelIcon
                                  modelId={m.id}
                                  modelName={m.name}
                                  providerId={effectiveId || id}
                                  providerLabel={label}
                                  providerApi={api}
                                  providerBaseUrl={baseUrl}
                                  size={13}
                                />
                                <span className="min-w-0 truncate">{m.name}</span>
                              </span>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  tabIndex={modelsExpanded ? 0 : -1}
                                  disabled={busy}
                                  onClick={() =>
                                    onChangeDefaultModelId(isDefault ? null : m.id)
                                  }
                                  className={cn(
                                    "inline-flex h-5 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium transition-colors duration-[120ms]",
                                    isDefault
                                      ? "bg-[var(--selected)] text-[var(--fg)]"
                                      : "text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                                  )}
                                >
                                  {isDefault && (
                                    <Check className="size-2.5" strokeWidth={2} />
                                  )}
                                  {isDefault
                                    ? t("models.wizard.isDefault")
                                    : t("models.wizard.setAsDefault")}
                                </button>
                                {isManual && (
                                  <IconButton
                                    small
                                    tabIndex={modelsExpanded ? 0 : -1}
                                    disabled={busy}
                                    label={t("models.removeModel")}
                                    onClick={() => onRemoveManualModel(m.id)}
                                    className="text-[var(--fg-subtle)] hover:text-[var(--danger)]"
                                  >
                                    <Trash2 className="size-3" strokeWidth={1.5} />
                                  </IconButton>
                                )}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Manual model ID fallback when 0 models or toggled */}
              <div
                className="ui-disclosure"
                data-open={allModels.length === 0 || showManualAdder}
              >
                <div className="ui-disclosure-inner">
                  <div className="flex items-center gap-2 pt-0.5">
                    <input
                      tabIndex={
                        allModels.length === 0 || showManualAdder ? 0 : -1
                      }
                      value={manualInput}
                      onChange={(e) => setManualInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleManualAdd();
                        }
                      }}
                      placeholder={t("models.manualModelsPlaceholder")}
                      aria-label={t("models.wizard.manualFallbackTitle")}
                      className="ui-input h-7 flex-1 font-mono text-[11.5px]"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      tabIndex={
                        allModels.length === 0 || showManualAdder ? 0 : -1
                      }
                      disabled={!manualInput.trim() || busy}
                      onClick={handleManualAdd}
                      className="h-7 gap-1 px-2.5 text-[11.5px] [&_svg]:size-3"
                    >
                      <Plus className="size-3" strokeWidth={1.5} />
                      {t("models.add")}
                    </Button>
                  </div>
                </div>
              </div>

              {/* Set as default toggle */}
              {allModels.length > 0 && (
                <Checkbox
                  checked={Boolean(selectedDefaultModel)}
                  disabled={busy}
                  className="w-full"
                  onCheckedChange={(next) => {
                    if (!next) {
                      onChangeDefaultModelId(null);
                    } else {
                      onChangeDefaultModelId(
                        defaultModelId ?? allModels[0]?.id ?? null,
                      );
                    }
                  }}
                  label={
                    selectedDefaultModel
                      ? t("models.wizard.setAsDefaultNamed", {
                          model: selectedDefaultModel.name,
                        })
                      : t("models.wizard.setAsDefaultCheckbox")
                  }
                />
              )}
            </>
          ) : classifiedError ? (
            <div className="flex items-start gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2.5">
              <AlertCircle
                className="mt-0.5 size-4 shrink-0 text-[var(--danger)]"
                strokeWidth={1.5}
              />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">
                  {t(`models.wizard.errorCategory.${classifiedError.category}.title`)}
                </div>
                <div className="text-[11px] text-[var(--fg-muted)]">
                  {t(`models.wizard.errorCategory.${classifiedError.category}.hint`)}
                </div>
                {classifiedError.detail && (
                  <div className="pt-0.5">
                    <button
                      type="button"
                      aria-expanded={errorDetailOpen}
                      onClick={() => setErrorDetailOpen((v) => !v)}
                      className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                    >
                      <ChevronRight
                        className={cn(
                          "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                          errorDetailOpen && "rotate-90",
                        )}
                        strokeWidth={1.5}
                      />
                      <span>
                        {errorDetailOpen
                          ? t("models.hideErrorDetails")
                          : t("models.viewErrorDetails")}
                      </span>
                    </button>
                    <div
                      className="ui-disclosure"
                      data-open={errorDetailOpen ? "true" : "false"}
                    >
                      <div className="ui-disclosure-inner">
                        {errorDetailPresence.mounted && (
                          <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 font-mono text-[10.5px] leading-4 text-[var(--fg-subtle)]">
                            {classifiedError.detail}
                          </pre>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      )}

      {/* Footer actions */}
      <div className="sticky -bottom-4 z-10 -mx-5 -mb-4 flex items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--surface-raised)] px-5 py-3">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => onTestConnection()}
          className="gap-1.5 [&_svg]:size-3.5"
        >
          {validating ? (
            <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.5} />
          ) : (
            <Zap className="size-3.5" strokeWidth={1.5} />
          )}
          {validating
            ? t("models.wizard.testing")
            : validationResult
              ? t("models.wizard.retestConnection")
              : t("models.testConnection")}
        </Button>

        <div className="flex items-center gap-2">
          {isValidatedFailed && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || idConflict}
              onClick={onSave}
            >
              {saving ? t("models.wizard.saving") : t("models.wizard.addAnyway")}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            disabled={!isValidatedOk || busy || idConflict}
            onClick={onSave}
          >
            {saving && (
              <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.5} />
            )}
            {saving ? t("models.wizard.saving") : t("models.add")}
          </Button>
        </div>
      </div>
    </form>
  );
}
