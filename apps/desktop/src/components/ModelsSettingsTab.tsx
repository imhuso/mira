import type { ModelRef } from "@mira/runtime-api";
import { AlertCircle, Layers, Plus } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../lib/humanize-error.ts";
import { useDisclosurePresence } from "../lib/use-ui-motion.ts";
import {
  useSessionStore,
  type DesktopProviderView,
  type UpdateProviderPayload,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import { AddProviderDialog } from "./models/AddProviderDialog.tsx";
import {
  FALLBACK_APIS,
  resolveProviderKey,
  resolveProviderOriginTag,
  resolveProviderSourceBadge,
  sortProvidersByEnabled,
} from "./models/presets.ts";
import { ProviderDetail } from "./models/ProviderDetail.tsx";
import { ProviderList, type TierKey } from "./models/ProviderList.tsx";
import { Button } from "./ui/button.tsx";
export function ModelsSettingsTab() {
  const { t } = useTranslation();
  const providers = useSessionStore((s) => s.providers);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const tiers = useSessionStore((s) => s.tiers);
  const supportedApis = useSessionStore((s) => s.supportedApis);
  const modelsError = useSessionStore((s) => s.modelsError);
  const capabilities = useSessionStore((s) => s.capabilities);
  const selectedModel = useSessionStore((s) => s.selectedModel);
  const plugins = useSessionStore((s) => s.plugins);
  const runtimes = useSessionStore((s) => s.runtimes);
  const providerLoginById = useSessionStore((s) => s.providerLoginById);
  const refreshModels = useSessionStore((s) => s.refreshModels);
  const updateProvider = useSessionStore((s) => s.updateProvider);
  const setProviderEnabled = useSessionStore((s) => s.setProviderEnabled);
  const setModelEnabled = useSessionStore((s) => s.setModelEnabled);
  const removeProvider = useSessionStore((s) => s.removeProvider);
  const attachProvider = useSessionStore((s) => s.attachProvider);
  const detachProvider = useSessionStore((s) => s.detachProvider);
  const testProvider = useSessionStore((s) => s.testProvider);
  const refreshProvider = useSessionStore((s) => s.refreshProvider);
  const loginProvider = useSessionStore((s) => s.loginProvider);
  const logoutProvider = useSessionStore((s) => s.logoutProvider);
  const cancelProviderLogin = useSessionStore((s) => s.cancelProviderLogin);
  const clearProviderLoginError = useSessionStore(
    (s) => s.clearProviderLoginError,
  );
  const setModelTier = useSessionStore((s) => s.setModelTier);
  const setSelectedModel = useSessionStore((s) => s.setSelectedModel);
  const openPluginCategory = useSettingsStore((s) => s.openPluginCategory);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [providerQuery, setProviderQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [refreshingModelIds, setRefreshingModelIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [removingIds, setRemovingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    void refreshModels().catch(() => {});
  }, [refreshModels]);

  const sortedProviders = useMemo(
    () => sortProvidersByEnabled(providers),
    [providers],
  );

  const selectedProvider =
    sortedProviders.find((p) => p.id === selectedId) ??
    sortedProviders[0] ??
    null;

  const apiOptions = supportedApis.length > 0 ? supportedApis : FALLBACK_APIS;

  const filteredProviders = useMemo(() => {
    const q = providerQuery.trim().toLowerCase();
    if (!q) return sortedProviders;
    return sortedProviders.filter((p) => {
      const badge = resolveProviderSourceBadge(p, t, plugins).toLowerCase();
      const origin = (
        resolveProviderOriginTag(p, { plugins, runtimes, t }) ?? ""
      ).toLowerCase();
      return (
        p.id.toLowerCase().includes(q) ||
        (p.key?.toLowerCase().includes(q) ?? false) ||
        (p.runtimeId?.toLowerCase().includes(q) ?? false) ||
        p.label.toLowerCase().includes(q) ||
        p.sourceLabel.toLowerCase().includes(q) ||
        badge.includes(q) ||
        origin.includes(q)
      );
    });
  }, [sortedProviders, providerQuery, t, plugins, runtimes]);

  const selectedProviderModels = useMemo(() => {
    if (!selectedProvider) return [];
    return modelEntries.filter((m) => m.provider === selectedProvider.id);
  }, [modelEntries, selectedProvider]);

  const withBusyId = async <T,>(
    setter: Dispatch<SetStateAction<ReadonlySet<string>>>,
    id: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    setter((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    try {
      return await fn();
    } finally {
      setter((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshModels();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setRefreshing(false);
    }
  };

  const handleUpdateProvider = async (payload: UpdateProviderPayload) => {
    await withBusyId(updatingIdsSetter, payload.id, () =>
      updateProvider(payload),
    );
  };
  const updatingIdsSetter = setUpdatingIds;

  const handleToggleEnabled = async (id: string, enabled: boolean) => {
    try {
      await withBusyId(setTogglingIds, id, () =>
        setProviderEnabled(id, enabled),
      );
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleToggleModelEnabled = async (ref: string, enabled: boolean) => {
    try {
      await setModelEnabled(ref, enabled);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleRemoveProvider = async (id: string) => {
    await withBusyId(setRemovingIds, id, async () => {
      await removeProvider(id);
      setSelectedId((curr) => (curr === id ? null : curr));
    });
  };

  const handleDetachProvider = async (provider: DesktopProviderView) => {
    const key = resolveProviderKey(provider);
    await withBusyId(setRemovingIds, provider.id, async () => {
      await detachProvider(key);
      setSelectedId((curr) => (curr === provider.id ? null : curr));
    });
  };

  const handleAttachProviderKey = async (
    provider: DesktopProviderView,
    apiKey: string,
  ) => {
    const key = resolveProviderKey(provider);
    await withBusyId(setUpdatingIds, provider.id, () =>
      attachProvider({ key, apiKey }),
    );
  };

  const handleTestProvider = async (id: string) => {
    return withBusyId(setTestingIds, id, () => testProvider(id));
  };

  const handleRefreshProvider = async (id: string) => {
    return withBusyId(setRefreshingModelIds, id, () => refreshProvider(id));
  };

  const handleSetTier = async (tier: TierKey, value: string) => {
    try {
      await setModelTier(tier, value);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleSelectModel = async (ref: ModelRef) => {
    try {
      await setSelectedModel(ref);
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const runtimeUnsupportedOpen = Boolean(
    capabilities && !capabilities.modelProviders,
  );
  const runtimeUnsupportedPresence = useDisclosurePresence(
    runtimeUnsupportedOpen,
  );

  const humanizedModelsError = modelsError
    ? formatUserError(modelsError, t)
    : null;
  const lastModelsErrorRef = useRef("");
  if (humanizedModelsError) {
    lastModelsErrorRef.current = humanizedModelsError;
  }
  const modelsErrorOpen = Boolean(humanizedModelsError);
  const modelsErrorPresence = useDisclosurePresence(modelsErrorOpen);

  return (
    <div className="flex h-full flex-col">
      <div
        className="ui-disclosure"
        data-open={runtimeUnsupportedOpen ? "true" : "false"}
      >
        <div className="ui-disclosure-inner">
          {runtimeUnsupportedPresence.mounted && (
            <div className="pb-3">
              <div className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--warning)]/10 px-3.5 py-2.5 text-[12px] text-[var(--fg)]">
                <AlertCircle
                  className="mt-0.5 size-3.5 shrink-0 text-[var(--warning)]"
                  strokeWidth={1.5}
                />
                <span>{t("models.runtimeUnsupportedBanner")}</span>
              </div>
            </div>
          )}
        </div>
      </div>
      <div
        className="ui-disclosure"
        data-open={modelsErrorOpen ? "true" : "false"}
      >
        <div className="ui-disclosure-inner">
          {modelsErrorPresence.mounted && (
            <div className="pb-3">
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--danger)]/10 px-3.5 py-2.5 text-[12px] text-[var(--fg)]"
              >
                <AlertCircle
                  className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
                  strokeWidth={1.5}
                />
                <span>
                  {humanizedModelsError ?? lastModelsErrorRef.current}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
      {providers.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <div className="mb-3.5 flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg-subtle)] shadow-[var(--shadow-control)]">
            <Layers className="size-4" strokeWidth={1.5} />
          </div>
          <h3 className="text-[18px] font-medium leading-6 tracking-[-0.016em] text-[var(--fg)]">
            {t("models.emptyStateTitle")}
          </h3>
          <p className="mt-1.5 max-w-[360px] text-[13px] leading-5 text-[var(--fg-muted)]">
            {t("models.emptyStateDescription")}
          </p>
          <Button
            variant="primary"
            size="md"
            onClick={() => setAddDialogOpen(true)}
            className="mt-5 gap-1.5"
          >
            <Plus className="size-4" strokeWidth={1.75} />
            {t("models.addProviderButton")}
          </Button>
        </div>
      ) : (
        <section className="grid min-h-0 flex-1 grid-cols-[248px_1fr] overflow-hidden">
          <div className="flex min-h-0 flex-col border-r border-[var(--border)] pr-4">
            <ProviderList
              providers={filteredProviders}
              plugins={plugins}
              runtimes={runtimes}
              totalCount={providers.length}
              selectedProviderId={selectedProvider?.id ?? null}
              query={providerQuery}
              togglingIds={togglingIds}
              refreshing={refreshing}
              onQueryChange={setProviderQuery}
              onSelectProvider={(id) => setSelectedId(id)}
              onStartAdd={() => setAddDialogOpen(true)}
              onRefresh={() => void handleRefresh()}
              onToggleEnabled={(id, enabled) =>
                void handleToggleEnabled(id, enabled)
              }
              onOpenPlugins={() => openPluginCategory("model")}
            />
          </div>

          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden pl-5">
            {selectedProvider && (
              <ProviderDetail
                provider={selectedProvider}
                plugins={plugins}
                runtimes={runtimes}
                models={selectedProviderModels}
                tiers={tiers}
                apiOptions={apiOptions}
                selectedModel={selectedModel}
                updating={updatingIds.has(selectedProvider.id)}
                toggling={togglingIds.has(selectedProvider.id)}
                testing={testingIds.has(selectedProvider.id)}
                refreshing={refreshingModelIds.has(selectedProvider.id)}
                removing={removingIds.has(selectedProvider.id)}
                loginState={providerLoginById[selectedProvider.id]}
                onUpdateProvider={handleUpdateProvider}
                onToggleEnabled={handleToggleEnabled}
                onToggleModelEnabled={handleToggleModelEnabled}
                onRemoveProvider={handleRemoveProvider}
                onDetachProvider={handleDetachProvider}
                onAttachProviderKey={(apiKey) =>
                  handleAttachProviderKey(selectedProvider, apiKey)
                }
                onTestProvider={handleTestProvider}
                onRefreshProvider={handleRefreshProvider}
                onLoginProvider={loginProvider}
                onLogoutProvider={logoutProvider}
                onCancelLoginProvider={cancelProviderLogin}
                onClearLoginError={clearProviderLoginError}
                onSetTier={(tier, value) => void handleSetTier(tier, value)}
                onSelectModel={(ref) => void handleSelectModel(ref)}
                onOpenPlugins={() => openPluginCategory("model")}
              />
            )}
          </div>
        </section>
      )}

      <AddProviderDialog
        open={addDialogOpen}
        onClose={() => setAddDialogOpen(false)}
        onSuccess={(result) => {
          setSelectedId(result.providerId);
          if (result.autoLogin) {
            void loginProvider(result.providerId).catch(() => {});
          }
        }}
      />
    </div>
  );
}
