import { copyText } from "../../lib/clipboard.ts";
import { errorRawText, formatUserError } from "../../lib/humanize-error.ts";
import {
  readProviderAuthRecovery,
  type ProviderAuthRecovery,
} from "../../lib/provider-auth-recovery.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import type { ModelInfo, ModelRef } from "@mira/runtime-api";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Download,
  Eye,
  EyeOff,
  ExternalLink,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  Search,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  useSessionStore,
  type DesktopModelEntry,
  type DesktopProviderRefreshResult,
  type DesktopProviderView,
  type DesktopRuntimeEntry,
  type DesktopTierView,
  type PluginInfoRecord,
  type ProviderLoginState,
  type UpdateProviderPayload,
} from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import type { DesktopModelHealthEntry } from "../../store/session/types.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { ManualModelForm } from "./ManualModelForm.tsx";
import { ModelSettingsDialog } from "./ModelSettingsDialog.tsx";
import { isRemoteShell } from "../../lib/core-client.ts";
import { ModelAvatar } from "./picker/MonoAvatar.tsx";
import {
  buildProviderModelRows,
  getModelDescription,
  getModelDisplayName,
  hasThinkingCapability,
  type EnrichedModelEntry,
} from "./model-display.ts";
import { findModelHealthEntry, formatHealthRemaining } from "./model-health-format.ts";
import { matchDirectModelRedirect } from "./model-redirect-match.ts";
import {
  isProviderSignInRequired,
  providerStatusTone,
  resolvePluginDisplayName,
  resolveProviderEngineLabel,
  resolveProviderSourceBadge,
  resolveProviderStatusReason,
  resolveRuntimeEngineBadgeLabel,
} from "./presets.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";
import { ProviderModelRow, type TierKey } from "./ProviderModelRow.tsx";

type CapabilityFilter = "all" | "thinking" | "tools";

const MODEL_ROW_HEIGHT = 34;
const MODEL_ROW_WITH_DESC_HEIGHT = 50;
const MODEL_GROUP_HEADER_HEIGHT = 28;

export interface ProviderDetailProps {
  readonly provider: DesktopProviderView;
  readonly plugins?: readonly PluginInfoRecord[];
  readonly runtimes?: readonly DesktopRuntimeEntry[];
  readonly models: readonly DesktopModelEntry[];
  readonly tiers: readonly DesktopTierView[];
  readonly apiOptions: readonly string[];
  readonly selectedModel: ModelRef | null;
  readonly updating: boolean;
  readonly toggling: boolean;
  readonly testing: boolean;
  readonly refreshing: boolean;
  readonly removing: boolean;
  readonly loginState?: ProviderLoginState;
  readonly onUpdateProvider: (payload: UpdateProviderPayload) => Promise<void>;
  readonly onToggleEnabled: (id: string, enabled: boolean) => Promise<void>;
  readonly onToggleModelEnabled: (ref: string, enabled: boolean) => Promise<void>;
  readonly onRemoveProvider: (id: string) => Promise<void>;
  readonly onDetachProvider: (provider: DesktopProviderView) => Promise<void>;
  readonly onAttachProviderKey: (apiKey: string) => Promise<void>;
  readonly onTestProvider: (
    id: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  readonly onRefreshProvider: (
    id: string,
  ) => Promise<DesktopProviderRefreshResult>;
  readonly onLoginProvider: (id: string) => Promise<void>;
  readonly onLogoutProvider: (id: string) => Promise<void>;
  readonly onCancelLoginProvider: (id: string) => Promise<void>;
  readonly onClearLoginError: (id: string) => void;
  readonly onSetTier: (tier: TierKey, value: string) => void;
  readonly onSelectModel: (ref: ModelRef) => void;
  readonly onOpenPlugins: () => void;
}
const FIELD_CLASS = "ui-input w-full";

function shouldAutoCollapse(
  provider: DesktopProviderView,
  modelCount: number,
): boolean {
  return (
    provider.source === "manual" &&
    provider.status === "ok" &&
    modelCount > 0
  );
}

function toModelInfo(m: DesktopModelEntry): ModelInfo {
  return {
    id: m.id,
    name: m.name,
    ...(m.api ? { api: m.api } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
    ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(m.reasoningLevels?.length ? { reasoningLevels: m.reasoningLevels } : {}),
    ...(m.supportsThinking !== undefined
      ? { supportsThinking: m.supportsThinking }
      : {}),
    ...(m.supportsTools !== undefined
      ? { supportsTools: m.supportsTools }
      : {}),
    ...(m.priceTier ? { priceTier: m.priceTier } : {}),
  };
}

function CollapsibleErrorDetail({
  raw,
  headline,
  viewLabel,
  hideLabel,
}: {
  readonly raw?: string;
  readonly headline: string;
  readonly viewLabel: string;
  readonly hideLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const trimmedRaw = raw?.trim() ?? "";
  const hasDistinctRaw = Boolean(trimmedRaw && trimmedRaw !== headline.trim());
  const presence = useDisclosurePresence(open && hasDistinctRaw);
  if (!hasDistinctRaw) return null;
  return (
    <div className="mt-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
      >
        <ChevronRight
          className={cn(
            "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
            open && "rotate-90",
          )}
          strokeWidth={1.5}
        />
        <span>{open ? hideLabel : viewLabel}</span>
      </button>
      <div className="ui-disclosure" data-open={open ? "true" : "false"}>
        <div className="ui-disclosure-inner">
          {presence.mounted && (
            <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 font-mono text-[10.5px] leading-4 text-[var(--fg-subtle)]">
              {trimmedRaw}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}

export function ProviderDetail({
  provider,
  plugins,
  runtimes,
  models,
  tiers,
  apiOptions,
  selectedModel,
  updating,
  toggling,
  testing,
  refreshing,
  removing,
  loginState,
  onUpdateProvider,
  onToggleEnabled,
  onToggleModelEnabled,
  onRemoveProvider,
  onDetachProvider,
  onAttachProviderKey,
  onTestProvider,
  onRefreshProvider,
  onLoginProvider,
  onLogoutProvider,
  onCancelLoginProvider,
  onClearLoginError,
  onSetTier,
  onSelectModel,
  onOpenPlugins,
}: ProviderDetailProps) {
  const { t } = useTranslation();
  const modelRedirects = useSessionStore((s) => s.modelRedirects);
  const allModelEntries = useSessionStore((s) => s.modelEntries);
  const allProviders = useSessionStore((s) => s.providers);
  const modelHealthEntries = useSessionStore((s) => s.modelHealthEntries);
  const probeModelHealth = useSessionStore((s) => s.probeModelHealth);
  const setSettingsTab = useSettingsStore((s) => s.setActiveTab);
  const [configExpanded, setConfigExpanded] = useState(
    () => !shouldAutoCollapse(provider, models.length),
  );
  const [modelQuery, setModelQuery] = useState("");
  const [capabilityFilter, setCapabilityFilter] =
    useState<CapabilityFilter>("all");
  const [togglingModelRefs, setTogglingModelRefs] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [probingModelRefs, setProbingModelRefs] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [healthNow, setHealthNow] = useState(() => Date.now());
  const [editLabel, setEditLabel] = useState(provider.label);
  const [editApi, setEditApi] = useState(provider.api);
  const [editBaseUrl, setEditBaseUrl] = useState(provider.baseUrl);
  const [editKey, setEditKey] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [formRawError, setFormRawError] = useState<string | null>(null);
  const [manualModelError, setManualModelError] = useState<string | null>(null);
  const [manualModelRawError, setManualModelRawError] = useState<string | null>(
    null,
  );
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    error?: string;
    rawError?: string;
  } | null>(null);
  const [refreshResult, setRefreshResult] = useState<{
    ok: boolean;
    modelCount?: number;
    health?: DesktopProviderRefreshResult["health"];
    error?: string;
    rawError?: string;
  } | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [pendingRemoveModel, setPendingRemoveModel] =
    useState<EnrichedModelEntry | null>(null);
  const [removeModelError, setRemoveModelError] = useState<string | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState<{
    readonly message: string;
    readonly raw?: string;
    readonly recovery?: ProviderAuthRecovery;
  } | null>(null);
  const installRuntime = useSessionStore((s) => s.installRuntime);
  const [installingEngine, setInstallingEngine] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  const [runtimeApiKey, setRuntimeApiKey] = useState("");
  const [showRuntimeApiKey, setShowRuntimeApiKey] = useState(false);
  const [runtimeKeyError, setRuntimeKeyError] = useState<string | null>(null);
  const [runtimeKeyRawError, setRuntimeKeyRawError] = useState<string | null>(
    null,
  );
  const [runtimeKeyNotice, setRuntimeKeyNotice] = useState<string | null>(null);

  const listScrollRef = useRef<HTMLDivElement>(null);
  const saveNoticeTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const clearSaveNoticeTimer = () => {
    if (saveNoticeTimerRef.current !== null) {
      window.clearTimeout(saveNoticeTimerRef.current);
      saveNoticeTimerRef.current = null;
    }
  };

  const clearCopyTimer = () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearSaveNoticeTimer();
      clearCopyTimer();
    };
  }, []);

  useEffect(() => {
    clearSaveNoticeTimer();
    clearCopyTimer();
    setConfigExpanded(!shouldAutoCollapse(provider, models.length));
    setModelQuery("");
    setCapabilityFilter("all");
    setTestResult(null);
    setConfirmDeleteOpen(false);
    setDeleteError(null);
    setPendingRemoveModel(null);
    setRemoveModelError(null);
    setSettingsModel(null);
    setManualModelError(null);
    setManualModelRawError(null);
    setLogoutError(null);
    setCodeCopied(false);
    setRuntimeApiKey("");
    setShowRuntimeApiKey(false);
    setRuntimeKeyError(null);
    setRuntimeKeyRawError(null);
    setRuntimeKeyNotice(null);
    // Only re-evaluate auto-collapse & filters when switching providers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider.id]);

  useEffect(() => {
    clearSaveNoticeTimer();
    setEditLabel(provider.label);
    setEditApi(provider.api);
    setEditBaseUrl(provider.baseUrl);
    setEditKey("");
    setFormError(null);
    setFormRawError(null);
    setSaveNotice(null);
  }, [provider.id, provider.label, provider.api, provider.baseUrl]);
  const isDirty =
    editLabel.trim() !== provider.label.trim() ||
    editApi !== provider.api ||
    editBaseUrl.trim() !== provider.baseUrl.trim() ||
    editKey.trim().length > 0;

  const canEdit = !provider.readOnly && provider.source === "manual";
  const keyStatusLabel = provider.apiKeyNotPersisted
    ? t("models.keyTemporary")
    : provider.hasApiKey
      ? t("models.keyStored")
      : t("models.keyNotSet");
  // Core denies `model.update` to remote devices.
  const canEditModelSettings = canEdit && !isRemoteShell();
  const [settingsModel, setSettingsModel] = useState<DesktopModelEntry | null>(null);
  const isManualDelete = provider.source === "manual";

  const tiersByRef = useMemo(() => {
    const map = new Map<string, TierKey[]>();
    for (const view of tiers) {
      if (view.status === "ok" && view.configured) {
        const list = map.get(view.configured) ?? [];
        list.push(view.tier);
        map.set(view.configured, list);
      }
    }
    return map;
  }, [tiers]);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    return (models as readonly EnrichedModelEntry[]).filter((m) => {
      if (capabilityFilter === "thinking" && !hasThinkingCapability(m))
        return false;
      if (capabilityFilter === "tools" && !m.supportsTools) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        Boolean(m.displayName?.toLowerCase().includes(q)) ||
        Boolean(m.description?.toLowerCase().includes(q)) ||
        Boolean(m.group?.toLowerCase().includes(q))
      );
    });
  }, [models, modelQuery, capabilityFilter]);

  const isFiltered =
    Boolean(modelQuery.trim()) || capabilityFilter !== "all";

  // Groups start collapsed when there are several, expanded when there is only one.
  // Holds the headers the user flipped from that default; reset per provider,
  // ignored while filtering so hits stay visible.
  const [toggledGroups, setToggledGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setToggledGroups(new Set());
  }, [provider.id]);
  const toggleGroup = (key: string) => {
    setToggledGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const { listRows, collapsedByDefault } = useMemo(() => {
    // Disabled models sink to the bottom of their group; order is otherwise stable.
    const ordered = [...filteredModels].sort(
      (a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)),
    );
    const rows = buildProviderModelRows(ordered, provider.label);
    const collapsedByDefault =
      rows.filter((row) => row.kind === "header").length > 1;
    if (isFiltered) return { listRows: rows, collapsedByDefault };
    let hiding = false;
    const listRows = rows.filter((row) => {
      if (row.kind === "header") {
        hiding = toggledGroups.has(row.key) !== collapsedByDefault;
        return true;
      }
      return !hiding;
    });
    return { listRows, collapsedByDefault };
  }, [filteredModels, provider.label, isFiltered, toggledGroups]);

  const virtualizer = useVirtualizer({
    count: listRows.length,
    getScrollElement: () => listScrollRef.current,
    getItemKey: (index) => listRows[index]?.key ?? index,
    estimateSize: (index) => {
      const row = listRows[index];
      if (!row) return MODEL_ROW_HEIGHT;
      if (row.kind === "header") return MODEL_GROUP_HEADER_HEIGHT;
      return getModelDescription(row.model)
        ? MODEL_ROW_WITH_DESC_HEIGHT
        : MODEL_ROW_HEIGHT;
    },
    overscan: 12,
  });

  useEffect(() => {
    listScrollRef.current?.scrollTo({ top: 0 });
    virtualizer.measure();
  }, [provider.id, modelQuery, capabilityFilter, virtualizer]);

  const signInRequired = isProviderSignInRequired(provider);
  const dot = providerStatusTone(provider.status, signInRequired);
  const statusLabel = provider.enabled
    ? signInRequired
      ? t("models.signInRequired")
      : t(`models.providerStatus.${provider.status}`)
    : t("models.providerDisabled");
  const engineLabel = resolveProviderEngineLabel(provider, runtimes);
  const sourceLabel =
    provider.source === "runtime" && engineLabel
      ? resolveRuntimeEngineBadgeLabel(engineLabel, provider.label, t)
      : resolveProviderSourceBadge(provider, t, plugins);
  const pluginDisplayName = resolvePluginDisplayName(provider, plugins, t);
  const statusReasonInfo = resolveProviderStatusReason(provider, t);

  const isSigningIn = Boolean(loginState?.busy);
  const activeAuthError = loginState?.error ?? logoutError?.message;
  const activeAuthRawError = loginState?.error
    ? loginState.rawError
    : logoutError?.raw;
  const authRecovery = loginState?.error
    ? loginState.recovery
    : logoutError?.recovery;

  const handleSaveEdit = async () => {
    setFormError(null);
    setFormRawError(null);
    clearSaveNoticeTimer();
    setSaveNotice(null);
    try {
      await onUpdateProvider({
        id: provider.id,
        label: editLabel.trim() || provider.id,
        api: editApi,
        baseUrl: editBaseUrl.trim(),
        ...(editKey.trim() ? { apiKey: editKey.trim() } : {}),
      });
      setEditKey("");
      setSaveNotice(t("models.savedNotice"));
      saveNoticeTimerRef.current = window.setTimeout(() => {
        saveNoticeTimerRef.current = null;
        setSaveNotice(null);
      }, 2000);
    } catch (err) {
      setFormError(formatUserError(err, t));
      setFormRawError(errorRawText(err));
    }
  };

  const handleSaveRuntimeKey = async () => {
    const trimmed = runtimeApiKey.trim();
    if (!trimmed) return;
    setRuntimeKeyError(null);
    setRuntimeKeyRawError(null);
    clearSaveNoticeTimer();
    setRuntimeKeyNotice(null);
    try {
      await onAttachProviderKey(trimmed);
      setRuntimeApiKey("");
      setShowRuntimeApiKey(false);
      setRuntimeKeyNotice(t("models.savedNotice"));
      saveNoticeTimerRef.current = window.setTimeout(() => {
        saveNoticeTimerRef.current = null;
        setRuntimeKeyNotice(null);
      }, 2000);
    } catch (err) {
      setRuntimeKeyError(formatUserError(err, t));
      setRuntimeKeyRawError(errorRawText(err));
    }
  };

  const handleTest = async () => {
    setTestResult(null);
    try {
      const res = await onTestProvider(provider.id);
      setTestResult({
        ok: res.ok,
        ...(res.error
          ? {
              error: formatUserError(res.error, t),
              rawError: res.error,
            }
          : {}),
      });
    } catch (err) {
      setTestResult({
        ok: false,
        error: formatUserError(err, t),
        rawError: errorRawText(err),
      });
    }
  };

  const handleRefreshModels = async () => {
    setRefreshResult(null);
    try {
      const res = await onRefreshProvider(provider.id);
      if (res.ok) {
        setRefreshResult({
          ok: true,
          modelCount: res.modelCount,
          ...(res.health ? { health: res.health } : {}),
        });
      } else {
        const rawError = res.error ?? "Refresh failed";
        setRefreshResult({
          ok: false,
          error: formatUserError(rawError, t),
          rawError: res.error,
        });
      }
    } catch (err) {
      setRefreshResult({
        ok: false,
        error: formatUserError(err, t),
        rawError: errorRawText(err),
      });
    }
  };

  const handleAuth = async () => {
    setLogoutError(null);
    onClearLoginError(provider.id);
    if (provider.runtimeAuth) {
      setLogoutBusy(true);
      try {
        await onLogoutProvider(provider.id);
      } catch (err) {
        const recovery = readProviderAuthRecovery(err);
        setLogoutError({
          message: formatUserError(err, t),
          raw: recovery?.detail ?? errorRawText(err),
          ...(recovery ? { recovery } : {}),
        });
      } finally {
        setLogoutBusy(false);
      }
      return;
    }
    try {
      await onLoginProvider(provider.id);
    } catch {
      // Error is stored per-provider in session store `providerLoginById`.
    }
  };

  const handleInstallEngine = async (runtimeId: string) => {
    setInstallingEngine(true);
    try {
      await installRuntime(runtimeId);
      setLogoutError(null);
      onClearLoginError(provider.id);
      await onLoginProvider(provider.id).catch(() => {
        // Stored per-provider in `providerLoginById`.
      });
    } catch (err) {
      onClearLoginError(provider.id);
      setLogoutError({
        message: formatUserError(err, t),
        raw: errorRawText(err),
        recovery: { reason: "not-installed", runtimeId },
      });
    } finally {
      setInstallingEngine(false);
    }
  };

  const handleCopyDeviceCode = (code: string) => {
    void copyText(code);
    clearCopyTimer();
    setCodeCopied(true);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCodeCopied(false);
    }, 1800);
  };

  useEffect(() => {
    if (modelHealthEntries.length === 0) return;
    const id = window.setInterval(() => setHealthNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [modelHealthEntries.length]);

  const handleProbeModelHealth = async (
    model: EnrichedModelEntry,
    health: DesktopModelHealthEntry,
  ) => {
    if (probingModelRefs.has(model.ref)) return;
    setProbingModelRefs((prev) => {
      const next = new Set(prev);
      next.add(model.ref);
      return next;
    });
    try {
      const res = await probeModelHealth(model.ref);
      if (res.ok) {
        toast.success(
          health.kind === "manual-pause"
            ? t("models.healthProbePausedStill", { target: model.ref })
            : t("models.healthProbeRecovered", { target: model.ref }),
        );
      } else {
        toast.error(
          t("models.healthProbeStillUnavailable", {
            target: model.ref,
            reason: formatUserError(
              res.error ?? t("models.healthProbeFailedFallback"),
              t,
            ),
          }),
        );
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setProbingModelRefs((prev) => {
        if (!prev.has(model.ref)) return prev;
        const next = new Set(prev);
        next.delete(model.ref);
        return next;
      });
    }
  };

  const handleToggleModelEnabled = async (model: EnrichedModelEntry) => {
    setTogglingModelRefs((prev) => {
      const next = new Set(prev);
      next.add(model.ref);
      return next;
    });
    try {
      // Toggle: a disabled model gets enabled, an enabled one gets disabled.
      await onToggleModelEnabled(model.ref, Boolean(model.disabled));
    } finally {
      setTogglingModelRefs((prev) => {
        if (!prev.has(model.ref)) return prev;
        const next = new Set(prev);
        next.delete(model.ref);
        return next;
      });
    }
  };

  const handleAddManualModel = async (model: ModelInfo) => {
    setManualModelError(null);
    setManualModelRawError(null);
    try {
      const existing = models.map(toModelInfo);
      const next = existing.some((m) => m.id === model.id)
        ? existing.map((m) => (m.id === model.id ? model : m))
        : [...existing, model];
      await onUpdateProvider({ id: provider.id, models: next });
    } catch (err) {
      setManualModelError(formatUserError(err, t));
      setManualModelRawError(errorRawText(err));
      throw err;
    }
  };

  const handleConfirmRemoveManualModel = async () => {
    if (!pendingRemoveModel) return;
    setRemoveModelError(null);
    try {
      const remaining = models
        .filter((m) => m.id !== pendingRemoveModel.id)
        .map(toModelInfo);
      await onUpdateProvider({ id: provider.id, models: remaining });
      setPendingRemoveModel(null);
    } catch (err) {
      setRemoveModelError(formatUserError(err, t));
    }
  };

  const handleConfirmDeleteProvider = async () => {
    setDeleteError(null);
    try {
      if (isManualDelete) {
        await onRemoveProvider(provider.id);
      } else {
        await onDetachProvider(provider);
      }
      setConfirmDeleteOpen(false);
    } catch (err) {
      setDeleteError(formatUserError(err, t));
    }
  };

  const lastStatusReasonRef = useRef<{
    readonly message: string;
    readonly raw?: string;
  } | null>(null);
  if (statusReasonInfo) {
    lastStatusReasonRef.current = statusReasonInfo;
  }
  const statusReasonOpen = Boolean(statusReasonInfo);
  const statusReasonPresence = useDisclosurePresence(statusReasonOpen);
  const renderedStatusReason = statusReasonInfo ?? lastStatusReasonRef.current;

  const loginProgressPresence = useDisclosurePresence(isSigningIn);

  const lastAuthErrorRef = useRef<{
    readonly message: string;
    readonly raw?: string;
  } | null>(null);
  if (activeAuthError) {
    lastAuthErrorRef.current = {
      message: activeAuthError,
      raw: activeAuthRawError,
    };
  }
  const authErrorOpen = Boolean(activeAuthError && !isSigningIn);
  const authErrorPresence = useDisclosurePresence(authErrorOpen);
  const renderedAuthError = activeAuthError
    ? { message: activeAuthError, raw: activeAuthRawError }
    : lastAuthErrorRef.current;

  const lastTestResultRef = useRef<typeof testResult>(null);
  if (testResult) {
    lastTestResultRef.current = testResult;
  }
  const testResultOpen = Boolean(testResult);
  const testResultPresence = useDisclosurePresence(testResultOpen);
  const renderedTestResult = testResult ?? lastTestResultRef.current;

  const lastRefreshResultRef = useRef<typeof refreshResult>(null);
  if (refreshResult) {
    lastRefreshResultRef.current = refreshResult;
  }
  const refreshResultOpen = Boolean(refreshResult);
  const refreshResultPresence = useDisclosurePresence(refreshResultOpen);
  const renderedRefreshResult = refreshResult ?? lastRefreshResultRef.current;
  const refreshHealth = renderedRefreshResult?.health;
  const refreshBlocked =
    refreshHealth?.blocked.find((e) => e.scope === "provider") ??
    refreshHealth?.blocked[0];

  const lastManualErrorRef = useRef<{
    readonly message: string;
    readonly raw?: string;
  } | null>(null);
  if (manualModelError) {
    lastManualErrorRef.current = {
      message: manualModelError,
      raw: manualModelRawError ?? undefined,
    };
  }
  const manualErrorOpen = Boolean(manualModelError);
  const manualErrorPresence = useDisclosurePresence(manualErrorOpen);
  const renderedManualError = manualModelError
    ? { message: manualModelError, raw: manualModelRawError ?? undefined }
    : lastManualErrorRef.current;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {/* Clean header */}
      <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] pb-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <ProviderIcon
            id={provider.id}
            label={provider.label}
            api={provider.api}
            baseUrl={provider.baseUrl}
            size={32}
            boxed
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="truncate text-[15px] font-medium leading-5 tracking-[-0.012em] text-[var(--fg)]">
                {provider.label}
              </h3>
              <span className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fg-muted)]">
                {sourceLabel}
              </span>
              {provider.source === "runtime" && provider.accountSignIn && (
                <span className="shrink-0 rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[11px] text-[var(--fg-subtle)]">
                  {t("models.source.account")}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-[12px] text-[var(--fg-subtle)]">
              <span className="inline-flex shrink-0 items-center gap-1.5">
                {provider.enabled && (
                  <StatusDot
                    tone={dot.tone}
                    variant="dot"
                    className={cn("size-1.5", dot.className)}
                  />
                )}
                {statusLabel}
                {provider.stale ? t("models.cachedSuffix") : ""}
              </span>
              {provider.baseUrl && (
                <>
                  <span>·</span>
                  <span className="truncate font-mono text-[11px]">
                    {provider.baseUrl}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Switch
            size="sm"
            checked={provider.enabled}
            disabled={
              provider.status === "unsupported" || toggling || removing
            }
            onCheckedChange={(checked) =>
              void onToggleEnabled(provider.id, checked)
            }
            aria-label={t("models.enableProvider", { name: provider.label })}
          />
          {provider.supportsModelRefresh && (
            <Button
              variant="secondary"
              size="sm"
              disabled={refreshing || testing || updating || removing}
              onClick={() => void handleRefreshModels()}
              className="gap-1.5 [&_svg]:size-3.5"
            >
              {refreshing ? (
                <Loader2
                  className="size-3.5 status-arc-spin"
                  strokeWidth={1.5}
                />
              ) : (
                <RefreshCw className="size-3.5" strokeWidth={1.5} />
              )}
              {refreshing
                ? t("models.refreshingModels")
                : t("models.refreshModels")}
            </Button>
          )}
          {!provider.readOnly && provider.source !== "runtime" && (
            <Button
              variant="secondary"
              size="sm"
              disabled={testing || updating || removing}
              onClick={() => void handleTest()}
              className="gap-1.5 [&_svg]:size-3.5"
            >
              {testing ? (
                <Loader2
                  className="size-3.5 status-arc-spin"
                  strokeWidth={1.5}
                />
              ) : (
                <Zap className="size-3.5" strokeWidth={1.5} />
              )}
              {testing
                ? t("models.testingConnection")
                : t("models.testConnection")}
            </Button>
          )}
          {provider.source === "runtime" && provider.accountSignIn && (
            <Button
              variant="secondary"
              size="sm"
              disabled={isSigningIn || logoutBusy || removing}
              onClick={() => void handleAuth()}
              className="gap-1.5 [&_svg]:size-3.5"
            >
              {isSigningIn || logoutBusy ? (
                <Loader2
                  className="size-3.5 status-arc-spin"
                  strokeWidth={1.5}
                />
              ) : provider.runtimeAuth ? (
                <LogOut className="size-3.5" strokeWidth={1.5} />
              ) : (
                <LogIn className="size-3.5" strokeWidth={1.5} />
              )}
              {isSigningIn
                ? t("models.signingIn")
                : provider.runtimeAuth
                  ? t("models.signOut")
                  : t("models.signIn")}
            </Button>
          )}
          <IconButton
            small
            data-testid="provider-remove-button"
            disabled={removing || updating || isSigningIn || logoutBusy}
            label={
              isManualDelete
                ? t("models.deleteProvider")
                : t("models.detachProvider")
            }
            onClick={() => {
              setDeleteError(null);
              setConfirmDeleteOpen(true);
            }}
            className="text-[var(--fg-subtle)] hover:text-[var(--danger)]"
          >
            <Trash2 className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>
      </div>

      {/* In-flight account sign-in progress card */}
      <div
        className="ui-disclosure -my-2"
        data-open={isSigningIn ? "true" : "false"}
      >
        <div className="ui-disclosure-inner">
          {loginProgressPresence.mounted && (
            <div className="py-2">
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5 text-[12px] text-[var(--fg)] shadow-[var(--shadow-card)]">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <Loader2
                      className="size-3.5 shrink-0 status-arc-spin text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate">
                      {loginState?.progress || t("models.loginWaitingBrowser")}
                    </span>
                  </div>
                  {loginState?.deviceCode && (
                    <div className="flex items-center gap-2 pl-5.5">
                      <span className="text-[11px] text-[var(--fg-muted)]">
                        {t("models.deviceCodeLabel")}:
                      </span>
                      <code className="rounded bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[11.5px] font-medium text-[var(--fg)]">
                        {loginState.deviceCode}
                      </code>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          loginState.deviceCode &&
                          handleCopyDeviceCode(loginState.deviceCode)
                        }
                        className="h-6 gap-1 px-1.5 text-[11px] [&_svg]:size-3"
                      >
                        {codeCopied ? (
                          <Check className="size-3 text-[var(--success)]" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        {codeCopied
                          ? t("models.deviceCodeCopied")
                          : t("models.copyDeviceCode")}
                      </Button>
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {loginState?.url && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        if (loginState.url) {
                          void openExternalUrl(loginState.url);
                        }
                      }}
                      className="gap-1.5 [&_svg]:size-3.5"
                    >
                      <ExternalLink className="size-3.5" strokeWidth={1.5} />
                      {t("models.reopenAuthPage")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void onCancelLoginProvider(provider.id).catch(() => {})
                    }
                  >
                    {t("models.cancelLogin")}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Status reason / yielded-to-runtime notice */}
      <div
        className="ui-disclosure -my-2"
        data-open={statusReasonOpen ? "true" : "false"}
      >
        <div className="ui-disclosure-inner">
          {statusReasonPresence.mounted && renderedStatusReason && (
            <div className="py-2">
              <div className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--warning)]/10 px-3 py-2 text-[12px] text-[var(--fg)]">
                <AlertCircle
                  className="mt-0.5 size-3.5 shrink-0 text-[var(--warning)]"
                  strokeWidth={1.5}
                />
                <div className="min-w-0 flex-1">
                  <div>{renderedStatusReason.message}</div>
                  <CollapsibleErrorDetail
                    raw={renderedStatusReason.raw}
                    headline={renderedStatusReason.message}
                    viewLabel={t("models.viewErrorDetails")}
                    hideLabel={t("models.hideErrorDetails")}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Auth error feedback */}
      <div
        className="ui-disclosure -my-2"
        data-open={authErrorOpen ? "true" : "false"}
      >
        <div className="ui-disclosure-inner">
          {authErrorPresence.mounted && renderedAuthError && (
            <div className="py-2">
              <div className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--fg)]">
                <AlertCircle
                  className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
                  strokeWidth={1.5}
                />
                <div className="min-w-0 flex-1">
                  <div>{renderedAuthError.message}</div>
                  {authRecovery?.command && (
                    <div className="mt-1.5 space-y-1">
                      <div className="text-[11px] text-[var(--fg-muted)]">
                        {t(
                          authRecovery.shell === "powershell"
                            ? "models.authRecovery.runInPowerShell"
                            : "models.authRecovery.runInTerminal",
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <code className="min-w-0 flex-1 break-all rounded-[7px] bg-[var(--surface)] px-2 py-1 font-mono text-[11px]">
                          {authRecovery.command}
                        </code>
                        <IconButton
                          small
                          label={t("models.authRecovery.copyCommand")}
                          onClick={() =>
                            authRecovery.command &&
                            handleCopyDeviceCode(authRecovery.command)
                          }
                        >
                          {codeCopied ? (
                            <Check className="size-3 text-[var(--success)]" />
                          ) : (
                            <Copy className="size-3" strokeWidth={1.5} />
                          )}
                        </IconButton>
                      </div>
                    </div>
                  )}
                  {authRecovery?.reason === "not-installed" &&
                    authRecovery.runtimeId && (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="mt-1.5 gap-1.5 [&_svg]:size-3.5"
                        disabled={installingEngine}
                        onClick={() =>
                          authRecovery.runtimeId &&
                          void handleInstallEngine(authRecovery.runtimeId)
                        }
                      >
                        {installingEngine ? (
                          <Loader2 className="status-arc-spin" strokeWidth={1.5} />
                        ) : (
                          <Download strokeWidth={1.5} />
                        )}
                        {t(
                          installingEngine
                            ? "settings.runtime.state.installing"
                            : "models.authRecovery.installAndSignIn",
                        )}
                      </Button>
                    )}
                  <CollapsibleErrorDetail
                    raw={renderedAuthError.raw}
                    headline={renderedAuthError.message}
                    viewLabel={t("models.viewErrorDetails")}
                    hideLabel={t("models.hideErrorDetails")}
                  />
                </div>
                <IconButton
                  small
                  label={t("models.cancel")}
                  onClick={() => {
                    setLogoutError(null);
                    onClearLoginError(provider.id);
                  }}
                >
                  <X className="size-3" strokeWidth={1.5} />
                </IconButton>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Model refresh feedback */}
      <div
        className="ui-disclosure -my-2"
        data-open={refreshResultOpen ? "true" : "false"}
      >
        <div className="ui-disclosure-inner">
          {refreshResultPresence.mounted && renderedRefreshResult && (
            <div className="py-2">
              <div
                className={cn(
                  "flex items-start gap-2 rounded-xl border border-[var(--border)] px-3 py-2 text-[12px] text-[var(--fg)]",
                  !renderedRefreshResult.ok
                    ? "bg-[var(--danger)]/10"
                    : refreshBlocked
                      ? "bg-[var(--warning)]/10"
                      : "bg-[var(--success)]/10",
                )}
              >
                {renderedRefreshResult.ok && refreshBlocked ? (
                  <>
                    <AlertCircle
                      className="mt-0.5 size-3.5 shrink-0 text-[var(--warning)]"
                      strokeWidth={1.5}
                    />
                    <div className="min-w-0 flex-1">
                      <div>
                        {refreshBlocked.kind === "quota-exhausted"
                          ? t("models.refreshHealthQuota", {
                              target: refreshBlocked.key,
                              remaining: formatHealthRemaining(
                                refreshBlocked,
                                Date.now(),
                                t,
                              ),
                            })
                          : t("models.healthProbeStillUnavailable", {
                              target: refreshBlocked.key,
                              reason: formatUserError(refreshBlocked.reason, t),
                            })}
                      </div>
                      <CollapsibleErrorDetail
                        raw={refreshBlocked.reason}
                        headline=""
                        viewLabel={t("models.viewErrorDetails")}
                        hideLabel={t("models.hideErrorDetails")}
                      />
                    </div>
                  </>
                ) : renderedRefreshResult.ok ? (
                  <>
                    <CheckCircle2
                      className="mt-0.5 size-3.5 shrink-0 text-[var(--success)]"
                      strokeWidth={1.5}
                    />
                    <span>
                      {refreshHealth
                        ? t("models.refreshHealthRecovered")
                        : (renderedRefreshResult.modelCount ?? 0) > 0
                        ? t("models.refreshSuccessWithCount", {
                            count: renderedRefreshResult.modelCount ?? 0,
                          })
                        : t("models.refreshSuccess")}
                    </span>
                  </>
                ) : (
                  <>
                    <AlertCircle
                      className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
                      strokeWidth={1.5}
                    />
                    <div className="min-w-0 flex-1">
                      <div>
                        {t("models.refreshFailed", {
                          error: renderedRefreshResult.error ?? "",
                        })}
                      </div>
                      <CollapsibleErrorDetail
                        raw={renderedRefreshResult.rawError}
                        headline={renderedRefreshResult.error ?? ""}
                        viewLabel={t("models.viewErrorDetails")}
                        hideLabel={t("models.hideErrorDetails")}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
      {/* Test connection feedback */}
      <div
        className="ui-disclosure -my-2"
        data-open={testResultOpen ? "true" : "false"}
      >
        <div className="ui-disclosure-inner">
          {testResultPresence.mounted && renderedTestResult && (
            <div className="py-2">
              <div
                className={cn(
                  "flex items-start gap-2 rounded-xl border border-[var(--border)] px-3 py-2 text-[12px] text-[var(--fg)]",
                  renderedTestResult.ok
                    ? "bg-[var(--success)]/10"
                    : "bg-[var(--danger)]/10",
                )}
              >
                {renderedTestResult.ok ? (
                  <>
                    <CheckCircle2
                      className="mt-0.5 size-3.5 shrink-0 text-[var(--success)]"
                      strokeWidth={1.5}
                    />
                    <span>
                      {models.length > 0
                        ? t("models.testSuccessWithCount", {
                            count: models.length,
                          })
                        : t("models.testSuccess")}
                    </span>
                  </>
                ) : (
                  <>
                    <AlertCircle
                      className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
                      strokeWidth={1.5}
                    />
                    <div className="min-w-0 flex-1">
                      <div>
                        {t("models.testFailed", {
                          error: renderedTestResult.error ?? "",
                        })}
                      </div>
                      <CollapsibleErrorDetail
                        raw={renderedTestResult.rawError}
                        headline={renderedTestResult.error ?? ""}
                        viewLabel={t("models.viewErrorDetails")}
                        hideLabel={t("models.hideErrorDetails")}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
      {provider.apiKeyNotPersisted && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--warning)]/10 px-3 py-2 text-[12px] leading-5 text-[var(--fg)]"
        >
          <AlertCircle
            className="mt-0.5 size-3.5 shrink-0 text-[var(--warning)]"
            strokeWidth={1.5}
          />
          <p className="min-w-0 flex-1">{t("models.keyNotPersistedNotice")}</p>
        </div>
      )}

      {/* Connection config: subtle inline note for readOnly; hairline collapsible section for manual/plugin */}
      {provider.source === "runtime" ? (
        <div className="space-y-2.5 border-b border-[var(--border)] pb-3.5">
          {provider.accountName && (
            <div className="flex min-w-0 items-baseline gap-2 text-[12px] leading-5">
              <span className="shrink-0 text-[var(--fg-muted)]">
                {t("models.signedInAccount")}
              </span>
              <span
                className="select-text truncate font-medium text-[var(--fg)]"
                title={provider.accountName}
              >
                {provider.accountName}
              </span>
            </div>
          )}
          <p className="text-[12px] leading-5 text-[var(--fg-subtle)]">
            {provider.accountSignIn
              ? t("models.runtimeAccountIdentityNotice", {
                  engine: engineLabel || t("models.source.runtimeShort"),
                })
              : t("models.runtimeApiKeyIdentityNotice", {
                  engine: engineLabel || t("models.source.runtimeShort"),
                })}
          </p>
          {!provider.accountSignIn && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (runtimeApiKey.trim() && !updating) {
                  void handleSaveRuntimeKey();
                }
              }}
              className="space-y-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="shrink-0 text-[11.5px] text-[var(--fg-muted)]">
                  {t("models.apiKeyStatus", { status: keyStatusLabel })}
                </span>
                <div className="relative flex min-w-[200px] flex-1 items-center">
                  <input
                    type={showRuntimeApiKey ? "text" : "password"}
                    value={runtimeApiKey}
                    onChange={(e) => {
                      setRuntimeApiKey(e.target.value);
                      setRuntimeKeyError(null);
                      setRuntimeKeyRawError(null);
                    }}
                    placeholder={
                      provider.hasApiKey
                        ? t("models.apiKeyKeepUnchanged")
                        : t("models.enterEngineApiKey", {
                            engine:
                              engineLabel || t("models.source.runtimeShort"),
                          })
                    }
                    aria-label={t("models.wizard.apiKeyLabel")}
                    className={cn(FIELD_CLASS, "pr-8 font-mono text-[12px]")}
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
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={!runtimeApiKey.trim() || updating || removing}
                >
                  {updating ? (
                    <Loader2
                      className="size-3.5 status-arc-spin"
                      strokeWidth={1.5}
                    />
                  ) : null}
                  {t("models.saveApiKey")}
                </Button>
                {runtimeKeyNotice && (
                  <span className="text-[11px] text-[var(--success)]">
                    {runtimeKeyNotice}
                  </span>
                )}
              </div>
              {runtimeKeyError && (
                <div className="rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
                  <div>{runtimeKeyError}</div>
                  <CollapsibleErrorDetail
                    raw={runtimeKeyRawError ?? undefined}
                    headline={runtimeKeyError}
                    viewLabel={t("models.viewErrorDetails")}
                    hideLabel={t("models.hideErrorDetails")}
                  />
                </div>
              )}
            </form>
          )}
        </div>
      ) : provider.readOnly ? (
        <p className="border-b border-[var(--border)] pb-3 text-[12px] leading-5 text-[var(--fg-subtle)]">
          {t("models.piReadOnlyNotice")}
        </p>
      ) : (
        <div className="border-b border-[var(--border)] pb-3">
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              aria-expanded={configExpanded}
              onClick={() => setConfigExpanded((v) => !v)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[6px] py-0.5 text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
            >
              <ChevronRight
                className={cn(
                  "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                  configExpanded && "rotate-90",
                )}
                strokeWidth={1.5}
              />
              <span>{t("models.connectionConfig")}</span>
            </button>
            <span className="min-w-0 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
              {provider.api}
            </span>
          </div>

          <div className="ui-disclosure" data-open={configExpanded}>
            <div className="ui-disclosure-inner">
              <div className="pt-3">
                {provider.source === "plugin" ? (
                  <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--fg-muted)]">
                    <span className="truncate">
                      {t("models.pluginProvidedBy", {
                        pluginId: pluginDisplayName,
                      })}
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      tabIndex={configExpanded ? 0 : -1}
                      onClick={onOpenPlugins}
                      className="shrink-0"
                    >
                      {t("models.pluginSettings")}
                    </Button>
                  </div>
                ) : canEdit ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (isDirty && !updating) {
                        void handleSaveEdit();
                      }
                    }}
                    className="space-y-2.5"
                  >
                    <div className="grid grid-cols-2 gap-2.5">
                      <label className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                        <span>{t("models.displayName")}</span>
                        <input
                          tabIndex={configExpanded ? 0 : -1}
                          value={editLabel}
                          onChange={(e) => setEditLabel(e.target.value)}
                          className={FIELD_CLASS}
                        />
                      </label>
                      <div className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                        <span>{t("models.protocol")}</span>
                        <Select
                          aria-label={t("models.protocol")}
                          align="start"
                          mono
                          disabled={!configExpanded}
                          value={editApi}
                          options={apiOptions.map((option) => ({
                            value: option,
                            label: option,
                          }))}
                          onValueChange={setEditApi}
                          className="w-full"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5">
                      <label className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                        <span>{t("models.baseUrl")}</span>
                        <input
                          tabIndex={configExpanded ? 0 : -1}
                          value={editBaseUrl}
                          onChange={(e) => setEditBaseUrl(e.target.value)}
                          className={cn(FIELD_CLASS, "font-mono text-[12px]")}
                        />
                      </label>
                      <label className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                        <span>
                          {t("models.apiKeyStatus", { status: keyStatusLabel })}
                        </span>
                        <input
                          type="password"
                          tabIndex={configExpanded ? 0 : -1}
                          value={editKey}
                          onChange={(e) => setEditKey(e.target.value)}
                          placeholder={t("models.apiKeyKeepUnchanged")}
                          className={FIELD_CLASS}
                        />
                      </label>
                    </div>

                    {formError && (
                      <div className="rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
                        <div>{formError}</div>
                        <CollapsibleErrorDetail
                          raw={formRawError ?? undefined}
                          headline={formError}
                          viewLabel={t("models.viewErrorDetails")}
                          hideLabel={t("models.hideErrorDetails")}
                        />
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-0.5">
                      {saveNotice && (
                        <span className="text-[11px] text-[var(--success)]">
                          {saveNotice}
                        </span>
                      )}
                      <Button
                        type="submit"
                        variant="secondary"
                        size="sm"
                        tabIndex={configExpanded ? 0 : -1}
                        disabled={!isDirty || updating}
                      >
                        {t("models.saveConfig")}
                      </Button>
                    </div>
                  </form>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Virtualized models list */}
      <div className="flex min-h-0 flex-1 flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px] font-medium tabular-nums text-[var(--fg)]">
            <span>{t("models.modelsCountHeading", { count: models.length })}</span>
            {isFiltered && (
              <span className="text-[12px] font-normal text-[var(--fg-subtle)]">
                {t("models.searchResultCount", { count: filteredModels.length })}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {models.length > 0 && (
              <SegmentedControl<CapabilityFilter>
                size="sm"
                ariaLabel={t("models.capabilityFilter")}
                value={capabilityFilter}
                onValueChange={setCapabilityFilter}
                options={[
                  { value: "all", label: t("models.filterAll") },
                  { value: "thinking", label: t("models.filterThinking") },
                  { value: "tools", label: t("models.filterTools") },
                ]}
              />
            )}
            <div className="ui-search-box flex h-7 items-center gap-1.5 rounded-[7px] pr-0.5 pl-2.5">
              <Search
                className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
              <input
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
                className="h-full w-40 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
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
          </div>
        </div>

        {canEdit && (
          <div>
            <ManualModelForm
              apiOptions={apiOptions}
              busy={updating}
              onAddModel={handleAddManualModel}
            />
            <div
              className="ui-disclosure"
              data-open={manualErrorOpen ? "true" : "false"}
            >
              <div className="ui-disclosure-inner">
                {manualErrorPresence.mounted && renderedManualError && (
                  <div className="pt-2">
                    <div className="flex items-start gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
                      <AlertCircle
                        className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
                        strokeWidth={1.5}
                      />
                      <div className="min-w-0 flex-1">
                        <div>{renderedManualError.message}</div>
                        <CollapsibleErrorDetail
                          raw={renderedManualError.raw}
                          headline={renderedManualError.message}
                          viewLabel={t("models.viewErrorDetails")}
                          hideLabel={t("models.hideErrorDetails")}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        <div
          ref={listScrollRef}
          className="min-h-0 flex-1 overflow-y-auto rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]"
        >
          {filteredModels.length === 0 ? (
            <div className="flex h-full min-h-[160px] flex-col items-center justify-center gap-2 px-4 text-center text-[12px] text-[var(--fg-subtle)]">
              <Search className="size-5 opacity-60" strokeWidth={1.5} />
              <span className="max-w-[340px]">
                {isFiltered
                  ? t("models.noMatchingModels")
                  : provider.source === "runtime" && signInRequired
                    ? t("models.emptyRuntimeSignInRequired")
                    : provider.source === "runtime"
                      ? t("models.emptyRuntimeNoModels")
                      : t("models.emptyProviderModels")}
              </span>
              {isFiltered && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setModelQuery("");
                    setCapabilityFilter("all");
                  }}
                >
                  {t("models.clearSearch")}
                </Button>
              )}
            </div>
          ) : (
            <div
              style={{
                height: `${virtualizer.getTotalSize()}px`,
                position: "relative",
                width: "100%",
              }}
            >
              {virtualizer.getVirtualItems().map((virtualRow) => {
                const row = listRows[virtualRow.index]!;
                if (row.kind === "header") {
                  const groupCollapsed =
                    !isFiltered &&
                    toggledGroups.has(row.key) !== collapsedByDefault;
                  return (
                    <button
                      type="button"
                      key={row.key}
                      aria-expanded={!groupCollapsed}
                      disabled={isFiltered}
                      onClick={() => toggleGroup(row.key)}
                      data-provider-group-header={row.label}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: `${virtualRow.size}px`,
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                      className={cn(
                        "flex cursor-pointer items-center justify-between gap-2 bg-[var(--surface-sunken)]/55 px-3 text-left text-[11px] font-medium tracking-[0.01em] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:cursor-default disabled:hover:text-[var(--fg-subtle)]",
                        virtualRow.index > 0 &&
                          "border-t border-[var(--border)]",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ChevronRight
                          className={cn(
                            "size-3 shrink-0 transition-transform duration-[160ms] [transition-timing-function:var(--ease)]",
                            !groupCollapsed && "rotate-90",
                          )}
                          strokeWidth={1.5}
                        />
                        <ModelAvatar
                          upstream={row.label}
                          owner={row.owner}
                          ownerIcon={row.ownerIcon}
                          providerId={provider.id}
                          providerLabel={provider.label}
                          providerApi={provider.api}
                          providerBaseUrl={provider.baseUrl}
                          preferUpstreamIcon
                          size={14}
                        />
                        <span className="min-w-0 truncate">{row.label}</span>
                      </span>
                      <span className="shrink-0 text-[10.5px] tabular-nums opacity-80">
                        {row.count}
                      </span>
                    </button>
                  );
                }
                const m = row.model;
                const assignedTiers = tiersByRef.get(m.ref) ?? [];
                const redirectMatch =
                  modelRedirects.length > 0
                    ? matchDirectModelRedirect(
                        m.ref,
                        modelRedirects,
                        allModelEntries,
                        allProviders,
                        modelHealthEntries,
                      )
                    : null;
                const health =
                  findModelHealthEntry(modelHealthEntries, m.provider, m.id) ?? null;
                return (
                  <div
                    key={row.key}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${virtualRow.size}px`,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    className={cn(
                      virtualRow.index > 0 && "border-t border-[var(--border)]",
                    )}
                  >
                    <ProviderModelRow
                      model={m}
                      isManualProvider={canEdit}
                      {...(row.sectionLabel ? { sectionLabel: row.sectionLabel } : {})}
                      redirectMatch={redirectMatch}
                      health={health}
                      healthNow={Math.max(healthNow, Date.now())}
                      probing={probingModelRefs.has(m.ref)}
                      {...(health
                        ? {
                            onProbeHealth: () =>
                              void handleProbeModelHealth(m, health),
                          }
                        : {})}
                      onOpenRedirects={() => setSettingsTab("defaultModels")}
                      {...(canEditModelSettings
                        ? { onEditSettings: () => setSettingsModel(m) }
                        : {})}
                      busy={
                        updating ||
                        togglingModelRefs.has(m.ref) ||
                        probingModelRefs.has(m.ref)
                      }
                      onToggleEnabled={() => void handleToggleModelEnabled(m)}
                      isActive={
                        selectedModel?.id === m.id &&
                        (!selectedModel.provider ||
                          selectedModel.provider === m.provider)
                      }
                      assignedTiers={assignedTiers}
                      onUse={() => {
                        if (m.available && !m.disabled) {
                          onSelectModel({ id: m.id, provider: m.provider });
                        }
                      }}
                      onToggleTier={(tier) =>
                        onSetTier(tier, assignedTiers.includes(tier) ? "" : m.ref)
                      }
                      onRemove={() => {
                        setRemoveModelError(null);
                        setPendingRemoveModel(m);
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title={
          isManualDelete
            ? t("models.deleteConfirmTitle", { name: provider.label })
            : t("models.detachConfirmTitle", { name: provider.label })
        }
        description={
          isManualDelete
            ? t("models.deleteConfirmDescription")
            : provider.source === "runtime"
              ? t("models.detachRuntimeConfirmDescription", {
                  engine: engineLabel || t("models.source.runtimeShort"),
                })
              : t("models.detachPluginConfirmDescription")
        }
        confirmLabel={
          isManualDelete
            ? t("models.deleteConfirmAction")
            : t("models.detachConfirmAction")
        }
        cancelLabel={t("models.cancel")}
        busy={removing}
        onCancel={() => {
          if (!removing) {
            setConfirmDeleteOpen(false);
            setDeleteError(null);
          }
        }}
        onConfirm={() => {
          void handleConfirmDeleteProvider();
        }}
      >
        {deleteError && (
          <div className="mt-2.5 flex items-start gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
            <AlertCircle
              className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
              strokeWidth={1.5}
            />
            <span>{deleteError}</span>
          </div>
        )}
      </ConfirmDialog>

      {settingsModel && (
        <ModelSettingsDialog model={settingsModel} onClose={() => setSettingsModel(null)} />
      )}

      <ConfirmDialog
        open={pendingRemoveModel !== null}
        title={t("models.removeModelConfirmTitle", {
          name: pendingRemoveModel
            ? getModelDisplayName(pendingRemoveModel)
            : "",
        })}
        description={t("models.removeModelConfirmDescription", {
          id: pendingRemoveModel?.id ?? "",
        })}
        confirmLabel={t("models.removeModel")}
        cancelLabel={t("models.cancel")}
        busy={updating}
        onCancel={() => {
          if (!updating) {
            setPendingRemoveModel(null);
            setRemoveModelError(null);
          }
        }}
        onConfirm={() => {
          void handleConfirmRemoveManualModel();
        }}
      >
        {removeModelError && (
          <div className="mt-2.5 flex items-start gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--fg)]">
            <AlertCircle
              className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
              strokeWidth={1.5}
            />
            <span>{removeModelError}</span>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
