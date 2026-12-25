import { formatTokenCount } from "@mira/ui-api";
import { ChevronRight, KeyRound, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { ShellCommandBlock } from "../ShellCommandBlock.tsx";
import { ToolKindIcon } from "../stream/ToolKindIcon.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../ui/segmented-control.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import type { WritableScope } from "./config-layer-utils.ts";
import { LayeredConfigTab } from "./LayeredConfigTab.tsx";
import {
  compactLspServers,
  partitionSettingsTools,
  type EffectiveToolItem,
  type LspServerStatusItem,
  type PresentedSettingTool,
} from "./tool-settings-catalog.ts";

interface WebSearchProviderStatusItem {
  readonly id: string;
  readonly label: string;
  readonly available: boolean;
  readonly status:
    | "ready"
    | "rate_limited"
    | "missing_key"
    | "missing_endpoint"
    | "keyless_disabled";
  readonly credentialSource?: "keychain" | "env" | "endpoint" | "keyless";
  readonly hasKeychainSecret: boolean;
  readonly hasEnvSecret: boolean;
  readonly supportsKeyless: boolean;
  readonly requiresEndpoint: boolean;
  readonly verticalOnly: boolean;
  readonly secretKey?: string;
  readonly envVar?: string;
}

interface WebSearchSnapshot {
  readonly effectiveProvider: string;
  readonly keylessEnabled: boolean;
  readonly providers: readonly WebSearchProviderStatusItem[];
}

interface RtkSavingsSummary {
  readonly totalCommands: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly savedTokens: number;
  readonly savingsPct: number;
}

interface RtkStatusSnapshot {
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly supported: boolean;
  readonly active: boolean;
  readonly disabledByEnv: boolean;
  readonly version: string | null;
  readonly binaryPath: string | null;
  readonly savings: RtkSavingsSummary | null;
  readonly projectSavings?: RtkSavingsSummary | null;
}

interface ToolsExtensionsSnapshot {
  readonly lspServers: readonly LspServerStatusItem[];
  readonly webSearch?: WebSearchSnapshot;
  readonly rtk?: RtkStatusSnapshot;
}

export interface ToolsSettingsTabProps {
  readonly projectPath?: string;
  readonly projectOnly?: boolean;
  readonly expandAdvancedNonce?: number;
}

export function ToolsSettingsTab({
  projectPath,
  projectOnly = false,
  expandAdvancedNonce,
}: ToolsSettingsTabProps = {}) {
  const { t, i18n } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSessionModel = useSessionStore((s) => {
    const active = s.sessions.find((item) => item.id === s.activeSessionId);
    if (!active?.model) return undefined;
    return active.model.provider
      ? `${active.model.provider}/${active.model.id}`
      : active.model.id;
  });

  const isProject = projectOnly && Boolean(projectPath?.trim());
  const effectiveCwd = isProject ? projectPath?.trim() : undefined;

  const [writeScope, setWriteScope] = useState<WritableScope>(
    isProject ? "local" : "global",
  );
  const [tools, setTools] = useState<readonly EffectiveToolItem[]>([]);
  const [lspServers, setLspServers] = useState<readonly LspServerStatusItem[]>(
    [],
  );
  const [webSearchProviders, setWebSearchProviders] = useState<
    readonly WebSearchProviderStatusItem[]
  >([]);
  const [rtkStatus, setRtkStatus] = useState<RtkStatusSnapshot | null>(null);
  const [editingKeyProviderId, setEditingKeyProviderId] = useState<
    string | null
  >(null);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [savingSearchKey, setSavingSearchKey] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyToolName, setBusyToolName] = useState<string | null>(null);
  const [inventoryOpen, setInventoryOpen] = useState(false);
  const [secondaryOpen, setSecondaryOpen] = useState(false);
  const [secondaryQuery, setSecondaryQuery] = useState("");

  useEffect(() => {
    if (expandAdvancedNonce) setInventoryOpen(true);
  }, [expandAdvancedNonce]);

  useEffect(() => {
    setWriteScope(isProject ? "local" : "global");
  }, [isProject]);

  const loadRuntimeState = useCallback(async () => {
    if (connectionState !== "connected") return;
    setRefreshing(true);
    try {
      const [toolList, extInfo] = await Promise.all([
        getCoreClient().query<
          { cwd?: string; model?: string },
          readonly EffectiveToolItem[]
        >({
          name: "tools.list",
          params: {
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(activeSessionModel ? { model: activeSessionModel } : {}),
          },
        }),
        getCoreClient().query<{ cwd?: string }, ToolsExtensionsSnapshot>({
          name: "tools.extensions",
          params: {
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          },
        }),
      ]);
      setTools(toolList ?? []);
      setLspServers(extInfo?.lspServers ?? []);
      setRtkStatus(extInfo?.rtk ?? null);
      setWebSearchProviders(
        (extInfo?.webSearch?.providers ?? []).filter((p) => !p.verticalOnly),
      );
    } catch {
      // Ignore transient query errors during reconnect.
    } finally {
      setRefreshing(false);
    }
  }, [connectionState, effectiveCwd, activeSessionModel]);

  useEffect(() => {
    void loadRuntimeState();
  }, [loadRuntimeState]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated") {
        void loadRuntimeState();
      }
    });
    return () => unsub();
  }, [connectionState, loadRuntimeState]);

  const scopeOptions: readonly SegmentedOption<WritableScope>[] = useMemo(
    () => [
      { value: "project", label: t("settings.layered.layers.project") },
      { value: "local", label: t("settings.layered.layers.local") },
    ],
    [t],
  );

  const handleToggleTool = async (toolName: string, nextEnabled: boolean) => {
    if (connectionState !== "connected") return;
    setBusyToolName(toolName);
    try {
      await getCoreClient().dispatch({
        name: nextEnabled ? "tools.enable" : "tools.disable",
        payload: {
          name: toolName,
          scope: writeScope,
          ...(writeScope !== "global" && effectiveCwd
            ? { cwd: effectiveCwd }
            : {}),
        },
      });
      await loadRuntimeState();
    } catch {
      // Error surfaced via config diagnostics if applicable.
    } finally {
      setBusyToolName(null);
    }
  };

  const compactLanguages = useMemo(
    () => compactLspServers(lspServers),
    [lspServers],
  );

  const { coreTools, secondaryTools } = useMemo(
    () => partitionSettingsTools(tools, t, i18n.language),
    [tools, t, i18n.language],
  );

  const enabledCoreCount = useMemo(
    () => coreTools.filter((entry) => entry.item.enabled).length,
    [coreTools],
  );

  const disabledSecondaryCount = useMemo(
    () => secondaryTools.filter((entry) => !entry.item.enabled).length,
    [secondaryTools],
  );

  const filteredSecondaryTools = useMemo(() => {
    const q = secondaryQuery.trim().toLowerCase();
    if (!q) return secondaryTools;
    return secondaryTools.filter((entry) =>
      `${entry.title} ${entry.item.name} ${entry.summary}`
        .toLowerCase()
        .includes(q),
    );
  }, [secondaryTools, secondaryQuery]);

  const renderToolCell = (
    entry: PresentedSettingTool,
    showSourceBadge: boolean,
  ) => {
    const { item, kind, title, summary } = entry;
    return (
      <div
        key={`${item.providerId}:${item.name}`}
        className={cn(
          "flex items-center justify-between gap-3 rounded-[8px] px-3 py-2 transition-colors duration-[120ms] hover:bg-[var(--hover)]",
          !item.enabled && "opacity-65",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <ToolKindIcon kind={kind} className="size-3.5 shrink-0" />
            <span className="truncate text-[13px] font-medium text-[var(--fg)]">
              {title}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]">
              {item.name}
            </span>
            {showSourceBadge && item.source !== "core" && (
              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                {t(`settings.toolsView.source.${item.source}`)}
              </span>
            )}
          </div>
          {summary && (
            <div className="mt-0.5 truncate pl-5 text-[11.5px] text-[var(--fg-muted)]">
              {summary}
            </div>
          )}
        </div>

        <Switch
          size="sm"
          aria-label={title}
          checked={item.enabled}
          disabled={busyToolName === item.name}
          onCheckedChange={(checked) =>
            void handleToggleTool(item.name, checked)
          }
        />
      </div>
    );
  };

  const handleSaveSearchKey = async (providerId: string) => {
    const trimmed = apiKeyDraft.trim();
    if (!trimmed || connectionState !== "connected") return;
    setSavingSearchKey(true);
    try {
      await getCoreClient().dispatch({
        name: "tools.search.setKey",
        payload: { provider: providerId, apiKey: trimmed },
      });
      setApiKeyDraft("");
      setEditingKeyProviderId(null);
      await loadRuntimeState();
    } catch {
      // ignore
    } finally {
      setSavingSearchKey(false);
    }
  };

  const handleClearSearchKey = async (providerId: string) => {
    if (connectionState !== "connected") return;
    setSavingSearchKey(true);
    try {
      await getCoreClient().dispatch({
        name: "tools.search.clearKey",
        payload: { provider: providerId },
      });
      setApiKeyDraft("");
      setEditingKeyProviderId(null);
      await loadRuntimeState();
    } catch {
      // ignore
    } finally {
      setSavingSearchKey(false);
    }
  };

  const editingProvider = useMemo(
    () =>
      editingKeyProviderId
        ? webSearchProviders.find((p) => p.id === editingKeyProviderId) ?? null
        : null,
    [editingKeyProviderId, webSearchProviders],
  );

  const webSearchStatusFooter =
    webSearchProviders.length > 0 ? (
      <div
        data-setting-id="tools.webSearch.status"
        className="border-t border-[var(--border)] px-4 py-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-[12px] text-[var(--fg-muted)]">
              {t("settings.toolsView.webSearchInlineLabel")}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {webSearchProviders.map((prov) => {
                const stateLabel =
                  prov.status === "rate_limited"
                    ? t("settings.toolsView.webSearchState.rateLimited")
                    : prov.status === "missing_endpoint"
                      ? t("settings.toolsView.webSearchState.missingEndpoint")
                      : prov.status === "keyless_disabled"
                        ? t("settings.toolsView.webSearchState.keylessDisabled")
                        : prov.status === "missing_key"
                          ? t("settings.toolsView.webSearchState.missingKey")
                          : prov.credentialSource === "keychain"
                            ? t("settings.toolsView.webSearchState.readyKeychain")
                            : prov.credentialSource === "env"
                              ? t("settings.toolsView.webSearchState.readyEnv")
                              : prov.credentialSource === "endpoint"
                                ? t("settings.toolsView.webSearchState.readyEndpoint")
                                : t("settings.toolsView.webSearchState.readyKeyless");
                const canConfigureKey = Boolean(prov.secretKey);
                const isSelected = editingKeyProviderId === prov.id;
                const dotTone =
                  prov.status === "ready"
                    ? "ok"
                    : prov.status === "rate_limited"
                      ? "waiting"
                      : "idle";
                const tooltipText = `${prov.label} · ${stateLabel}${prov.envVar ? ` (${prov.envVar})` : ""}`;

                return (
                  <Tooltip key={prov.id} content={tooltipText}>
                    <button
                      type="button"
                      disabled={!canConfigureKey}
                      onClick={() => {
                        if (!canConfigureKey) return;
                        if (isSelected) {
                          setEditingKeyProviderId(null);
                          setApiKeyDraft("");
                        } else {
                          setEditingKeyProviderId(prov.id);
                          setApiKeyDraft("");
                        }
                      }}
                      className={cn(
                        "inline-flex h-[22px] items-center gap-1.5 rounded-[6px] border px-2 text-[11.5px] leading-none transition-colors duration-[120ms]",
                        canConfigureKey
                          ? "cursor-pointer hover:border-[var(--border-strong)] hover:bg-[var(--hover)]"
                          : "cursor-default",
                        isSelected
                          ? "border-[var(--border-strong)] bg-[var(--selected)] font-medium text-[var(--fg)]"
                          : "border-[var(--border)] bg-[var(--surface)]",
                        prov.available
                          ? "font-medium text-[var(--fg)]"
                          : "text-[var(--fg-subtle)]",
                      )}
                    >
                      <StatusDot size="sm" tone={dotTone} />
                      <span>{prov.label}</span>
                      {prov.hasKeychainSecret && (
                        <KeyRound
                          className="size-3 text-[var(--fg-muted)]"
                          strokeWidth={1.5}
                        />
                      )}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        </div>

        <div className="ui-disclosure" data-open={Boolean(editingProvider)}>
          <div className="ui-disclosure-inner">
            {editingProvider && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border)]">
                <Input
                  size="sm"
                  type="password"
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && apiKeyDraft.trim()) {
                      void handleSaveSearchKey(editingProvider.id);
                    } else if (e.key === "Escape") {
                      setEditingKeyProviderId(null);
                      setApiKeyDraft("");
                    }
                  }}
                  placeholder={t("settings.toolsView.webSearchKeyPlaceholder", {
                    provider: editingProvider.label,
                  })}
                  aria-label={t("settings.toolsView.webSearchKeyPlaceholder", {
                    provider: editingProvider.label,
                  })}
                  className="min-w-[200px] flex-1 font-mono"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!apiKeyDraft.trim() || savingSearchKey}
                  onClick={() => void handleSaveSearchKey(editingProvider.id)}
                >
                  {t("settings.toolsView.webSearchSaveKey")}
                </Button>
                {editingProvider.hasKeychainSecret && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={savingSearchKey}
                    onClick={() => void handleClearSearchKey(editingProvider.id)}
                  >
                    {t("settings.toolsView.webSearchClearKey")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={savingSearchKey}
                  onClick={() => {
                    setEditingKeyProviderId(null);
                    setApiKeyDraft("");
                  }}
                >
                  {t("settings.toolsView.webSearchCancelKey")}
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
    ) : null;

  const lspStatusFooter =
    compactLanguages.length > 0 ? (
      <div
        data-setting-id="tools.lsp.status"
        className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-4 py-2.5"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-[12px] text-[var(--fg-muted)]">
            {t("settings.toolsView.lspStatusInlineLabel")}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {compactLanguages.map((lang) => {
              const installed = lang.status !== "not-installed";
              const stateText = t(`settings.toolsView.lspState.${lang.status}`);
              const workspaceSuffix =
                lang.activeWorkspaces > 0
                  ? ` · ${t("settings.toolsView.activeWorkspaces", {
                      count: lang.activeWorkspaces,
                    })}`
                  : "";
              const tooltipText = `${lang.serverLabel} · ${stateText}${workspaceSuffix} (${lang.extensions.slice(0, 4).join(" ")})`;
              return (
                <Tooltip key={lang.key} content={tooltipText}>
                  <span
                    className={cn(
                      "inline-flex h-[22px] cursor-default items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] leading-none",
                      installed
                        ? "font-medium text-[var(--fg)]"
                        : "text-[var(--fg-subtle)]",
                    )}
                  >
                    <StatusDot
                      size="sm"
                      tone={
                        lang.status === "running"
                          ? "running"
                          : installed
                            ? "ok"
                            : "idle"
                      }
                    />
                    <span>{lang.shortLabel}</span>
                    {lang.activeWorkspaces > 0 && (
                      <span className="font-mono text-[10.5px] tabular-nums text-[var(--fg-muted)]">
                        {lang.activeWorkspaces}
                      </span>
                    )}
                  </span>
                </Tooltip>
              );
            })}
          </div>
        </div>

        <IconButton
          small
          label={t("settings.toolsView.refreshStatus")}
          onClick={() => void loadRuntimeState()}
          disabled={refreshing}
        >
          <RefreshCw
            className={cn("size-3.5", refreshing && "status-arc-spin")}
            strokeWidth={1.5}
          />
        </IconButton>
      </div>
    ) : null;

  const handleRefreshRtk = useCallback(async () => {
    if (connectionState !== "connected") return;
    setRefreshing(true);
    try {
      const fresh = await getCoreClient().query<
        { cwd?: string; refresh?: boolean },
        RtkStatusSnapshot
      >({
        name: "tools.rtk.status",
        params: {
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          refresh: true,
        },
      });
      setRtkStatus(fresh ?? null);
    } catch {
      // Ignore transient query errors.
    } finally {
      setRefreshing(false);
    }
  }, [connectionState, effectiveCwd]);

  const rtkStatusFooter = rtkStatus ? (
    <div
      data-setting-id="tools.bash.rtk.status"
      className="space-y-2 border-t border-[var(--border)] px-4 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-[12px] text-[var(--fg-muted)]">
            {t("settings.toolsView.rtkInlineLabel")}
          </span>
          <Tooltip
            content={
              rtkStatus.installed
                ? `${rtkStatus.binaryPath ?? "rtk"}${
                    rtkStatus.disabledByEnv
                      ? ` · ${t("settings.toolsView.rtkState.disabledByEnv")}`
                      : !rtkStatus.supported
                        ? ` · ${t("settings.toolsView.rtkState.unsupported")}`
                        : rtkStatus.active
                          ? ` · ${t("settings.toolsView.rtkState.active")}`
                          : ` · ${t("settings.toolsView.rtkState.disabled")}`
                  }`
                : t("settings.toolsView.rtkInstallHint")
            }
          >
            <span
              className={cn(
                "inline-flex h-[22px] cursor-default items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] leading-none",
                rtkStatus.installed
                  ? "font-medium text-[var(--fg)]"
                  : "text-[var(--fg-subtle)]",
              )}
            >
              <StatusDot
                size="sm"
                tone={
                  rtkStatus.active
                    ? "ok"
                    : rtkStatus.installed &&
                        (!rtkStatus.supported || rtkStatus.disabledByEnv)
                      ? "waiting"
                      : "idle"
                }
              />
              <span className="font-mono">
                {rtkStatus.installed
                  ? `rtk ${rtkStatus.version ?? ""}`.trim()
                  : t("settings.toolsView.rtkState.notInstalled")}
              </span>
            </span>
          </Tooltip>

          {rtkStatus.installed &&
            (rtkStatus.savings && rtkStatus.savings.totalCommands > 0 ? (
              <span className="text-[12px] tabular-nums text-[var(--fg-muted)]">
                {t("settings.toolsView.rtkSavingsSummary", {
                  saved: formatTokenCount(rtkStatus.savings.savedTokens),
                  pct: rtkStatus.savings.savingsPct.toFixed(1),
                  commands: rtkStatus.savings.totalCommands.toLocaleString(),
                })}
              </span>
            ) : (
              <span className="text-[12px] text-[var(--fg-subtle)]">
                {t("settings.toolsView.rtkSavingsEmpty")}
              </span>
            ))}

          {isProject &&
            rtkStatus.projectSavings &&
            rtkStatus.projectSavings.totalCommands > 0 && (
              <span className="inline-flex h-[20px] items-center rounded-[5px] bg-[var(--surface)] px-2 text-[11px] tabular-nums text-[var(--fg-muted)]">
                {t("settings.toolsView.rtkProjectSavingsBadge", {
                  saved: formatTokenCount(
                    rtkStatus.projectSavings.savedTokens,
                  ),
                  pct: rtkStatus.projectSavings.savingsPct.toFixed(1),
                })}
              </span>
            )}
        </div>

        <IconButton
          small
          label={t("settings.toolsView.refreshStatus")}
          onClick={() => void handleRefreshRtk()}
          disabled={refreshing}
        >
          <RefreshCw
            className={cn("size-3.5", refreshing && "status-arc-spin")}
            strokeWidth={1.5}
          />
        </IconButton>
      </div>

      {!rtkStatus.installed && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-[var(--fg-subtle)]">
            {t("settings.toolsView.rtkInstallLabel")}
          </span>
          <ShellCommandBlock
            command="brew install rtk"
            variant="compact"
            cwd={effectiveCwd}
            onRunFinished={(res) => {
              if (res.status === "done") {
                void handleRefreshRtk();
              }
            }}
            className="min-w-[220px] flex-1"
          />
        </div>
      )}
    </div>
  ) : null;

  const toolsInventorySlot = (
    <div className="space-y-4">
      {coreTools.length > 0 && (
        <section data-setting-id="tools.inventory">
          <button
            type="button"
            onClick={() => setInventoryOpen((v) => !v)}
            aria-expanded={inventoryOpen}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
          >
            <ChevronRight
              className={cn(
                "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                inventoryOpen && "rotate-90",
              )}
              strokeWidth={1.5}
            />
            <span>{t("settings.toolsView.inventorySection")}</span>
            <span className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {enabledCoreCount}/{coreTools.length}
            </span>
          </button>
          <div className="ui-disclosure" data-open={inventoryOpen}>
            <div className="ui-disclosure-inner">
              <div className="grid grid-cols-1 gap-x-2 gap-y-0.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-1.5 shadow-[var(--shadow-card)] md:grid-cols-2 mt-2">
                {coreTools.map((entry) => renderToolCell(entry, false))}
              </div>
            </div>
          </div>
        </section>
      )}

      {secondaryTools.length > 0 && (
        <div className="pt-0.5">
          <button
            type="button"
            onClick={() => setSecondaryOpen((v) => !v)}
            aria-expanded={secondaryOpen}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
          >
            <ChevronRight
              className={cn(
                "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                secondaryOpen && "rotate-90",
              )}
              strokeWidth={1.5}
            />
            <span>{t("settings.toolsView.secondaryToolsToggle")}</span>
            <span className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {secondaryTools.length}
            </span>
            {disabledSecondaryCount > 0 && (
              <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 text-[10.5px] font-medium tabular-nums text-[var(--warning)]">
                {t("settings.toolsView.disabledCountBadge", {
                  count: disabledSecondaryCount,
                })}
              </span>
            )}
          </button>

          <div className="ui-disclosure" data-open={secondaryOpen}>
            <div className="ui-disclosure-inner">
              <div className="space-y-2.5 pt-2">
                {secondaryTools.length > 8 && (
                  <div className="ui-search-box flex h-[28px] max-w-[260px] items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
                    <Search
                      className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                      strokeWidth={1.5}
                    />
                    <input
                      type="text"
                      value={secondaryQuery}
                      onChange={(e) => setSecondaryQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (
                          e.key === "Escape" &&
                          secondaryQuery &&
                          !e.nativeEvent.isComposing &&
                          e.nativeEvent.keyCode !== 229
                        ) {
                          e.preventDefault();
                          e.stopPropagation();
                          setSecondaryQuery("");
                        }
                      }}
                      placeholder={t("settings.toolsView.searchToolsPlaceholder")}
                      aria-label={t("settings.toolsView.searchToolsPlaceholder")}
                      className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                    />
                    {secondaryQuery && (
                      <IconButton
                        small
                        label={t("models.clearSearch")}
                        onClick={() => setSecondaryQuery("")}
                      >
                        <X className="size-3" strokeWidth={1.5} />
                      </IconButton>
                    )}
                  </div>
                )}

                {filteredSecondaryTools.length === 0 ? (
                  <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] py-6 text-center text-[12.5px] text-[var(--fg-subtle)] shadow-[var(--shadow-card)]">
                    {t("composer.addMenu.mentionsEmpty")}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-x-2 gap-y-0.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-1.5 shadow-[var(--shadow-card)] md:grid-cols-2">
                    {filteredSecondaryTools.map((entry) =>
                      renderToolCell(entry, true),
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
          {isProject
            ? t("projectSettings.tools.subtitle")
            : t("settings.toolsView.subtitle")}
        </p>
        {isProject && (
          <SegmentedControl<WritableScope>
            size="sm"
            ariaLabel={t("settings.layered.writeTargetLabel")}
            value={writeScope}
            onValueChange={setWriteScope}
            options={scopeOptions}
          />
        )}
      </div>

      <LayeredConfigTab
        namespace="tools"
        cwdOverride={effectiveCwd}
        projectOnly={isProject}
        externalWriteScope={writeScope}
        onExternalWriteScopeChange={setWriteScope}
        hideScopeBar
        expandAdvancedNonce={expandAdvancedNonce}
        groupFooterSlots={{
          0: (
            <>
              {lspStatusFooter}
              {rtkStatusFooter}
            </>
          ),
          1: webSearchStatusFooter,
        }}
        afterPrimarySlot={
          <>
            <LayeredConfigTab
              namespace="heavyTasks"
              cwdOverride={effectiveCwd}
              projectOnly={isProject}
              externalWriteScope={writeScope}
              onExternalWriteScopeChange={setWriteScope}
              hideScopeBar
            />
            {toolsInventorySlot}
          </>
        }
      />
    </div>
  );
}
