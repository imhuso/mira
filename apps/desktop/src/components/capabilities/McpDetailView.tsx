import { copyText } from "../../lib/clipboard.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronRight,
  ChevronsUpDown,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  loginMcpServerRpc,
  logoutMcpServerRpc,
  setMcpToolsEnabledRpc,
  trustWorkspaceMcpRpc,
  untrustWorkspaceMcpRpc,
  type ConfigScope,
  type McpProbedToolItem,
  type McpProbeResultView,
  type McpServerItem,
} from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { useSubViewEscape } from "../../lib/use-subview-escape.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  formatHomePath,
  formatShortSourcePath,
  isProjectOwnedMcp,
  McpIconTile,
  mcpToolNamespacePrefix,
} from "./McpCard.tsx";
import {
  runMcpProbe,
  setCachedMcpProbeResult,
  useMcpProbeStates,
} from "./mcp-probe-cache.ts";

export type McpDetailTab = "tools" | "config" | "instructions";

export interface McpDetailViewProps {
  readonly item: McpServerItem;
  readonly contextMode: "global" | "project";
  readonly cwd?: string;
  readonly canDelete: boolean;
  readonly initialTab?: McpDetailTab;
  readonly onBack: () => void;
  readonly onToggle: (enabled: boolean) => void;
  readonly onRequestDelete?: () => void;
}

function CopyTextButton({
  value,
  label,
}: {
  readonly value: string;
  readonly label: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await copyText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard permission failure.
    }
  };

  return (
    <Tooltip content={label} side="top">
      <IconButton
        small
        label={label}
        onClick={(e) => void handleCopy(e)}
        className="text-[var(--fg-subtle)] hover:text-[var(--fg)]"
      >
        {copied ? (
          <Check className="size-3.5 text-[var(--success)]" strokeWidth={1.75} />
        ) : (
          <Copy className="size-3.5" strokeWidth={1.5} />
        )}
      </IconButton>
    </Tooltip>
  );
}

function DetailRow({
  label,
  children,
}: {
  readonly label: string;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[152px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
      <div className="text-[12px] font-medium text-[var(--fg-subtle)]">
        {label}
      </div>
      <div className="min-w-0 text-[12.5px] text-[var(--fg)]">{children}</div>
    </div>
  );
}

function summarizeFirstLine(raw?: string): string {
  if (!raw) return "";
  const first = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  if (!first) return "";
  return first.length > 160 ? `${first.slice(0, 157).trimEnd()}…` : first;
}

export function McpDetailView({
  item,
  contextMode,
  cwd,
  canDelete,
  initialTab = "tools",
  onBack,
  onToggle,
  onRequestDelete,
}: McpDetailViewProps) {
  const { t } = useTranslation();
  useSubViewEscape(onBack);

  const { getEntry } = useMcpProbeStates([item], cwd, true);
  const cachedEntry = getEntry(item.name);
  const probeResult: McpProbeResultView | undefined = cachedEntry?.result;
  const isProbing = Boolean(cachedEntry?.probing);

  const [activeTab, setActiveTab] = useState<McpDetailTab>(initialTab);
  const [toolQuery, setToolQuery] = useState("");
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [optimisticDisabled, setOptimisticDisabled] =
    useState<ReadonlySet<string> | null>(null);
  const [toolsBusy, setToolsBusy] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const untrusted = item.trustState === "untrusted";
  const targetScope: ConfigScope = contextMode === "project" ? "local" : "global";

  const persistedDisabledKey = (item.disabledTools ?? []).join("\0");
  useEffect(() => {
    setOptimisticDisabled(null);
  }, [item.name, persistedDisabledKey]);

  const disabledToolSet = useMemo(
    () => optimisticDisabled ?? new Set(item.disabledTools ?? []),
    [optimisticDisabled, item.disabledTools],
  );

  // Reset tab, search, and expanded tool rows when switching to another MCP server.
  useEffect(() => {
    setActiveTab(initialTab);
    setToolQuery("");
    setExpandedTools(new Set());
    setActionError(null);
  }, [item.name, initialTab]);

  // Automatically probe on detail view mount (even for disabled servers) so
  // users can inspect tools and auth requirements before enabling.
  useEffect(() => {
    if (untrusted) return;
    if (!cachedEntry?.result && !cachedEntry?.probing) {
      void runMcpProbe(item.name, cwd);
    }
  }, [item.name, cwd, untrusted, cachedEntry?.result, cachedEntry?.probing]);

  const hasAuth =
    probeResult?.hasStoredAuth !== undefined
      ? probeResult.hasStoredAuth
      : Boolean(item.hasStoredAuth);
  const needsAuth = probeResult?.state === "needs-auth";
  const isConnected = probeResult?.state === "connected";
  const isFailed = probeResult?.state === "failed";

  const projectOwned = isProjectOwnedMcp(item);
  const isExternalSource =
    item.source === "compat" ||
    item.source === "plugin" ||
    item.source === "runtime";

  let sourceBadgeText =
    item.sourceLabel ?? t(`capabilities.scopeBadge.${item.source}`);
  if (!isExternalSource && contextMode === "project") {
    if (item.source === "project") {
      sourceBadgeText = t("capabilities.badges.teamShared");
    } else if (item.source === "local") {
      sourceBadgeText = t("capabilities.badges.localOnly");
    } else if (item.source === "global") {
      sourceBadgeText = t("capabilities.badges.inheritedGlobal");
    }
  }

  const tools: readonly McpProbedToolItem[] = useMemo(
    () =>
      probeResult?.tools?.length
        ? probeResult.tools
        : (probeResult?.toolNames ?? []).map((n) => ({ name: n })),
    [probeResult],
  );

  const filteredTools = useMemo(() => {
    const q = toolQuery.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter((tool) => {
      const paramNames = (tool.params ?? [])
        .map((p) => `${p.name} ${p.description ?? ""}`)
        .join(" ");
      return [tool.name, tool.title ?? "", tool.description ?? "", paramNames]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [tools, toolQuery]);

  const readOnlyCount = useMemo(
    () => tools.filter((x) => x.readOnlyHint === true).length,
    [tools],
  );

  const enabledToolCount = useMemo(
    () => tools.filter((x) => !disabledToolSet.has(x.name)).length,
    [tools, disabledToolSet],
  );
  const hasDisabledToolsInList =
    tools.length > 0 && enabledToolCount < tools.length;

  const hasInstructions = Boolean(probeResult?.instructions?.trim());
  const effectiveTab: McpDetailTab =
    activeTab === "instructions" && !hasInstructions ? "tools" : activeTab;

  const toolPrefix = mcpToolNamespacePrefix(item.name);
  const primaryTarget =
    item.transport === "http"
      ? (item.url ?? "")
      : [item.command, ...(item.args ?? [])].filter(Boolean).join(" ");

  const envEntries = Object.entries(item.env ?? {});
  const headerEntries = Object.entries(item.headers ?? {});

  let authDetailText: string;
  let authBadgeLabel: string | null = null;
  if (item.transport === "stdio") {
    authDetailText = t("capabilities.mcp.detail.authStdio");
  } else if (hasAuth) {
    authDetailText = t("capabilities.mcp.detail.authOAuthConnected");
    authBadgeLabel = t("capabilities.mcp.oauthAuthorized");
  } else if (needsAuth) {
    authDetailText = t("capabilities.mcp.detail.authOAuthRequired");
    authBadgeLabel = t("capabilities.mcp.oauthNeedsAuth");
  } else if (item.authMode === "bearer") {
    authDetailText = t("capabilities.mcp.detail.authBearerDesc");
    authBadgeLabel = t("capabilities.mcp.authBearer");
  } else if (item.authMode === "headers") {
    authDetailText = t("capabilities.mcp.detail.authHeadersDesc");
    authBadgeLabel = t("capabilities.mcp.authHeaders");
  } else if (isConnected) {
    authDetailText = t("capabilities.mcp.detail.authPublicDesc");
    authBadgeLabel = t("capabilities.mcp.authPublic");
  } else {
    authDetailText = t("capabilities.mcp.detail.authAutoDetect");
  }

  const headerSummary =
    item.description?.trim() || summarizeFirstLine(probeResult?.instructions);

  const handleProbeRefresh = async () => {
    setActionError(null);
    await runMcpProbe(item.name, cwd, { force: true });
  };

  const handleLogin = async () => {
    setAuthBusy(true);
    setActionError(null);
    try {
      const res = await loginMcpServerRpc({
        name: item.name,
        ...(cwd ? { cwd } : {}),
        ...(hasAuth ? { force: true } : {}),
      });
      setCachedMcpProbeResult(item.name, cwd, {
        name: item.name,
        state: "connected",
        toolNames: res.toolNames,
        hasStoredAuth: true,
      });
      await runMcpProbe(item.name, cwd, { force: true });
    } catch (err) {
      setActionError(formatUserError(err, t));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    setAuthBusy(true);
    setActionError(null);
    try {
      await logoutMcpServerRpc({
        name: item.name,
        ...(cwd ? { cwd } : {}),
      });
      setCachedMcpProbeResult(item.name, cwd, null);
      await runMcpProbe(item.name, cwd, { force: true });
    } catch (err) {
      setActionError(formatUserError(err, t));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleTrust = async () => {
    if (!cwd) return;
    setTrustBusy(true);
    setActionError(null);
    try {
      await trustWorkspaceMcpRpc(cwd);
      await runMcpProbe(item.name, cwd, { force: true });
    } catch (err) {
      setActionError(formatUserError(err, t));
    } finally {
      setTrustBusy(false);
    }
  };

  const handleUntrust = async () => {
    if (!cwd) return;
    setTrustBusy(true);
    setActionError(null);
    try {
      await untrustWorkspaceMcpRpc(cwd);
      setCachedMcpProbeResult(item.name, cwd, null);
    } catch (err) {
      setActionError(formatUserError(err, t));
    } finally {
      setTrustBusy(false);
    }
  };

  const toggleToolRow = (toolName: string) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(toolName)) {
        next.delete(toolName);
      } else {
        next.add(toolName);
      }
      return next;
    });
  };

  const allVisibleExpanded =
    filteredTools.length > 0 &&
    filteredTools.every((tool) => expandedTools.has(tool.name));

  const toggleAllVisibleTools = () => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (allVisibleExpanded) {
        for (const tool of filteredTools) {
          next.delete(tool.name);
        }
      } else {
        for (const tool of filteredTools) {
          next.add(tool.name);
        }
      }
      return next;
    });
  };

  const handleToggleSingleTool = async (toolName: string, enabled: boolean) => {
    setActionError(null);
    const nextOptimistic = new Set(disabledToolSet);
    if (enabled) {
      nextOptimistic.delete(toolName);
    } else {
      nextOptimistic.add(toolName);
    }
    setOptimisticDisabled(nextOptimistic);
    setToolsBusy(true);
    try {
      await setMcpToolsEnabledRpc({
        name: item.name,
        tools: [toolName],
        enabled,
        scope: targetScope,
        ...(cwd ? { cwd } : {}),
      });
    } catch (err) {
      setOptimisticDisabled(null);
      setActionError(formatUserError(err, t));
    } finally {
      setToolsBusy(false);
    }
  };

  const handleEnableAllTools = async () => {
    const toEnable = [
      ...new Set([
        ...tools.filter((x) => disabledToolSet.has(x.name)).map((x) => x.name),
        ...(item.disabledTools ?? []),
      ]),
    ];
    if (toEnable.length === 0) return;
    setActionError(null);
    setOptimisticDisabled(new Set());
    setToolsBusy(true);
    try {
      await setMcpToolsEnabledRpc({
        name: item.name,
        tools: toEnable,
        enabled: true,
        scope: targetScope,
        ...(cwd ? { cwd } : {}),
      });
    } catch (err) {
      setOptimisticDisabled(null);
      setActionError(formatUserError(err, t));
    } finally {
      setToolsBusy(false);
    }
  };

  const handleKeepReadOnlyOnly = async () => {
    const readOnlyNames = tools
      .filter((x) => x.readOnlyHint === true)
      .map((x) => x.name);
    const nonReadOnlyNames = tools
      .filter((x) => x.readOnlyHint !== true)
      .map((x) => x.name);
    if (readOnlyNames.length === 0 || nonReadOnlyNames.length === 0) return;

    setActionError(null);
    setOptimisticDisabled(new Set(nonReadOnlyNames));
    setToolsBusy(true);
    try {
      const disabledReadOnly = readOnlyNames.filter((n) =>
        disabledToolSet.has(n),
      );
      if (disabledReadOnly.length > 0) {
        await setMcpToolsEnabledRpc({
          name: item.name,
          tools: disabledReadOnly,
          enabled: true,
          scope: targetScope,
          ...(cwd ? { cwd } : {}),
        });
      }
      await setMcpToolsEnabledRpc({
        name: item.name,
        tools: nonReadOnlyNames,
        enabled: false,
        scope: targetScope,
        ...(cwd ? { cwd } : {}),
      });
    } catch (err) {
      setOptimisticDisabled(null);
      setActionError(formatUserError(err, t));
    } finally {
      setToolsBusy(false);
    }
  };

  const showOAuthActions =
    !untrusted && Boolean(item.supportsOAuth) && (needsAuth || hasAuth);

  const shortSource = formatShortSourcePath(item.sourcePath);

  return (
    <div className="space-y-4">
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="ui-row -ml-2 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <ArrowLeft className="size-4" strokeWidth={1.5} />
          <span>{t("capabilities.mcp.backToList")}</span>
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {item.sourcePath && (
            <OpenInControl
              targetPath={item.sourcePath}
              targetKind="file"
              variant="split"
            />
          )}

          {!untrusted && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={isProbing || authBusy}
              onClick={() => void handleProbeRefresh()}
            >
              {isProbing ? (
                <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} />
              ) : (
                <RefreshCw className="size-3.5" strokeWidth={1.5} />
              )}
              <span>{t("capabilities.mcp.probe")}</span>
            </Button>
          )}

          {showOAuthActions && (
            <>
              <Button
                type="button"
                variant={needsAuth ? "primary" : "secondary"}
                size="sm"
                disabled={authBusy || isProbing}
                onClick={() => void handleLogin()}
              >
                {authBusy ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} />
                ) : (
                  <KeyRound className="size-3.5" strokeWidth={1.5} />
                )}
                <span>
                  {authBusy
                    ? t("capabilities.mcp.signingIn")
                    : hasAuth
                      ? t("capabilities.mcp.reauthorize")
                      : t("capabilities.mcp.signIn")}
                </span>
              </Button>

              {hasAuth && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={authBusy || isProbing}
                  onClick={() => void handleLogout()}
                  className="text-[var(--fg-muted)] hover:text-[var(--danger)]"
                >
                  <LogOut className="size-3.5" strokeWidth={1.5} />
                  <span>{t("capabilities.mcp.signOut")}</span>
                </Button>
              )}
            </>
          )}

          {canDelete && onRequestDelete && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onRequestDelete}
              className="text-[var(--fg-muted)] hover:text-[var(--danger)]"
            >
              <Trash2 className="size-3.5" strokeWidth={1.5} />
              <span>{t("capabilities.mcp.confirmRemoveButton")}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Editorial Header */}
      <div className="pb-1">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <McpIconTile name={item.name} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[15px] font-medium leading-6 tracking-[-0.012em] text-[var(--fg)]">
                  {item.name}
                </h3>
                <span
                  className={cn(
                    "inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                    projectOwned && contextMode === "project"
                      ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                      : "bg-[var(--surface)] text-[var(--fg-muted)]",
                  )}
                >
                  {sourceBadgeText}
                </span>

                {!item.enabled && (
                  <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                    {contextMode === "project" && item.disabledBy === "local"
                      ? t("capabilities.badges.disabledInProject")
                      : t("capabilities.mcp.disabledBadge")}
                  </span>
                )}

                {untrusted ? (
                  <span className="inline-flex h-[18px] items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--warning)]">
                    <StatusDot tone="waiting" variant="dot" />
                    <span>{t("capabilities.trust.untrustedBadge")}</span>
                  </span>
                ) : isProbing ? (
                  <span className="inline-flex h-[18px] items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                    <Loader2 className="size-3 animate-spin" strokeWidth={1.5} />
                    <span>{t("capabilities.mcp.probingShort")}</span>
                  </span>
                ) : isConnected ? (
                  <span className="inline-flex h-[18px] items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--success)] tabular-nums">
                    <StatusDot tone="ok" variant="dot" />
                    <span>
                      {item.enabled
                        ? hasDisabledToolsInList
                          ? t("capabilities.mcp.probeConnectedFiltered", {
                              enabled: enabledToolCount,
                              total: tools.length,
                            })
                          : t("capabilities.mcp.probeConnected", {
                              count: tools.length,
                            })
                        : hasDisabledToolsInList
                          ? t("capabilities.mcp.probeReadyFiltered", {
                              enabled: enabledToolCount,
                              total: tools.length,
                            })
                          : t("capabilities.mcp.probeReadyDisabled", {
                              count: tools.length,
                            })}
                    </span>
                  </span>
                ) : needsAuth ? (
                  <span className="inline-flex h-[18px] items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--warning)]">
                    <StatusDot tone="waiting" variant="dot" />
                    <span>{t("capabilities.mcp.oauthNeedsAuth")}</span>
                  </span>
                ) : isFailed ? (
                  <span className="inline-flex h-[18px] items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--danger)]">
                    <StatusDot tone="error" variant="dot" />
                    <span>{t("capabilities.mcp.probeFailedShort")}</span>
                  </span>
                ) : null}

                {authBadgeLabel && !needsAuth && (
                  <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
                    {authBadgeLabel}
                  </span>
                )}
              </div>

              {/* Compact Technical Metadata Bar */}
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--fg-subtle)]">
                <span className="font-mono text-[var(--fg-muted)]">
                  @{item.name}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono">{toolPrefix}*</span>
                <span aria-hidden="true">·</span>
                <span>
                  {item.transport === "http"
                    ? t("capabilities.mcp.transportHttpShort")
                    : t("capabilities.mcp.transportStdioShort")}
                </span>
                {probeResult?.serverInfo && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {probeResult.serverInfo.title ??
                        probeResult.serverInfo.name}
                      {probeResult.serverInfo.version
                        ? ` v${probeResult.serverInfo.version}`
                        : ""}
                    </span>
                  </>
                )}
                {probeResult?.protocolVersion && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      MCP {probeResult.protocolVersion}
                    </span>
                  </>
                )}
                {shortSource && (
                  <>
                    <span aria-hidden="true">·</span>
                    <Tooltip content={formatHomePath(item.sourcePath)} side="bottom">
                      <span className="font-mono">{shortSource}</span>
                    </Tooltip>
                  </>
                )}
              </div>

              {headerSummary && (
                <p className="mt-2 line-clamp-2 text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
                  {headerSummary}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2 pt-1">
            <span className="text-[12px] text-[var(--fg-muted)]">
              {item.enabled ? t("common.enabled") : t("common.disabled")}
            </span>
            <Switch
              checked={item.enabled}
              aria-label={t("capabilities.mcp.toggle", { name: item.name })}
              onCheckedChange={onToggle}
            />
          </div>
        </div>
      </div>

      {actionError && (
        <div className="flex items-start gap-2 rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface))] px-3.5 py-2.5 text-[12px] text-[var(--danger)]">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="break-words">{actionError}</span>
        </div>
      )}

      {/* Underline Tabs */}
      <div
        role="tablist"
        className="flex items-center gap-5 border-b border-[var(--border)]"
      >
        {(
          [
            {
              id: "tools" as const,
              label: t("capabilities.mcp.detail.tabs.tools"),
              icon: Wrench,
              badge: isConnected
                ? hasDisabledToolsInList
                  ? `${enabledToolCount}/${tools.length}`
                  : String(tools.length)
                : null,
            },
            {
              id: "config" as const,
              label: t("capabilities.mcp.detail.tabs.config"),
              icon: Sliders,
              badge: null,
            },
            ...(hasInstructions
              ? [
                  {
                    id: "instructions" as const,
                    label: t("capabilities.mcp.detail.tabs.instructions"),
                    icon: BookOpen,
                    badge: null,
                  },
                ]
              : []),
          ]
        ).map((tabItem) => {
          const Icon = tabItem.icon;
          const active = effectiveTab === tabItem.id;
          return (
            <button
              key={tabItem.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tabItem.id)}
              className={cn(
                "relative -mb-px inline-flex h-[34px] cursor-pointer items-center gap-1.5 border-b-[1.5px] text-[12.5px] font-medium transition-colors duration-[120ms]",
                active
                  ? "border-[var(--fg)] text-[var(--fg)]"
                  : "border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]",
              )}
            >
              <Icon className="size-3.5" strokeWidth={1.5} />
              <span>{tabItem.label}</span>
              {tabItem.badge !== null && (
                <span className="rounded-full bg-[var(--surface)] px-1.5 py-px font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                  {tabItem.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Tab 1: Tools Inventory (descriptions collapsed by default, click row to expand) */}
      {effectiveTab === "tools" && (
        <section className="space-y-3 pb-4">
          {untrusted ? (
            <div className="flex flex-col items-center gap-2.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-8 text-center shadow-[var(--shadow-card)]">
              <ShieldAlert
                className="size-5 text-[var(--warning)]"
                strokeWidth={1.5}
              />
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("capabilities.trust.untrustedBadge")}
              </div>
              <p className="max-w-[440px] text-[12px] text-[var(--fg-muted)]">
                {t("capabilities.trust.bannerDesc")}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setActiveTab("config")}
                >
                  <Sliders className="size-3.5" strokeWidth={1.5} />
                  <span>{t("capabilities.mcp.detail.tabs.config")}</span>
                </Button>
                {cwd && (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={trustBusy}
                    onClick={() => void handleTrust()}
                  >
                    <span>{t("capabilities.trust.approve")}</span>
                  </Button>
                )}
              </div>
            </div>
          ) : isProbing && !probeResult ? (
            <div className="flex items-center justify-center gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] py-10 text-[12.5px] text-[var(--fg-muted)] shadow-[var(--shadow-card)]">
              <Loader2 className="size-4 animate-spin" strokeWidth={1.5} />
              <span>{t("capabilities.mcp.detail.probingTools")}</span>
            </div>
          ) : needsAuth ? (
            <div className="flex flex-col items-center gap-2.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-8 text-center shadow-[var(--shadow-card)]">
              <KeyRound
                className="size-5 text-[var(--warning)]"
                strokeWidth={1.5}
              />
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("capabilities.mcp.detail.needsAuthTitle")}
              </div>
              <p className="max-w-[440px] text-[12px] leading-relaxed text-[var(--fg-muted)]">
                {t("capabilities.mcp.detail.needsAuthDesc")}
              </p>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={authBusy}
                onClick={() => void handleLogin()}
              >
                {authBusy ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} />
                ) : (
                  <KeyRound className="size-3.5" strokeWidth={1.5} />
                )}
                <span>
                  {authBusy
                    ? t("capabilities.mcp.signingIn")
                    : t("capabilities.mcp.signIn")}
                </span>
              </Button>
            </div>
          ) : isFailed ? (
            <div className="space-y-2.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-4 shadow-[var(--shadow-card)]">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--danger)]">
                  <AlertCircle className="size-4 shrink-0" strokeWidth={1.5} />
                  <span>{t("capabilities.mcp.detail.failedTitle")}</span>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={isProbing}
                  onClick={() => void handleProbeRefresh()}
                >
                  <RefreshCw className="size-3.5" strokeWidth={1.5} />
                  <span>{t("common.retry")}</span>
                </Button>
              </div>
              {probeResult?.error && (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-[var(--fg-muted)]">
                  {formatUserError(probeResult.error, t)}
                </pre>
              )}
            </div>
          ) : tools.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] py-8 text-center text-[12.5px] text-[var(--fg-subtle)] shadow-[var(--shadow-card)]">
              <Wrench className="size-4 opacity-70" strokeWidth={1.5} />
              <span>{t("capabilities.mcp.detail.emptyTools")}</span>
            </div>
          ) : (
            <>
              {/* Tool filter + expand/collapse toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="ui-search-box flex h-[28px] min-w-[200px] max-w-[280px] flex-1 items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
                  <Search
                    className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                  <input
                    type="text"
                    value={toolQuery}
                    onChange={(e) => setToolQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        e.key === "Escape" &&
                        toolQuery &&
                        !e.nativeEvent.isComposing &&
                        e.nativeEvent.keyCode !== 229
                      ) {
                        e.preventDefault();
                        e.stopPropagation();
                        setToolQuery("");
                      }
                    }}
                    placeholder={t("capabilities.mcp.detail.searchToolsPlaceholder")}
                    aria-label={t("capabilities.mcp.detail.searchToolsPlaceholder")}
                    className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                  />
                  {toolQuery && (
                    <IconButton
                      small
                      label={t("models.clearSearch")}
                      onClick={() => setToolQuery("")}
                    >
                      <X className="size-3" strokeWidth={1.5} />
                    </IconButton>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--fg-subtle)]">
                  <span className="mr-1 tabular-nums">
                    {t("capabilities.mcp.detail.enabledToolsSummary", {
                      enabled: enabledToolCount,
                      total: tools.length,
                    })}
                  </span>

                  {readOnlyCount > 0 && readOnlyCount < tools.length && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={toolsBusy}
                      onClick={() => void handleKeepReadOnlyOnly()}
                      className="h-7 px-2 text-[12px] text-[var(--fg-muted)]"
                    >
                      <span>{t("capabilities.mcp.detail.keepReadOnlyTools")}</span>
                    </Button>
                  )}

                  {hasDisabledToolsInList && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={toolsBusy}
                      onClick={() => void handleEnableAllTools()}
                      className="h-7 px-2 text-[12px] text-[var(--fg-muted)]"
                    >
                      <span>{t("capabilities.mcp.detail.enableAllTools")}</span>
                    </Button>
                  )}

                  {filteredTools.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={toggleAllVisibleTools}
                      className="h-7 px-2 text-[12px] text-[var(--fg-muted)]"
                    >
                      <ChevronsUpDown className="size-3.5" strokeWidth={1.5} />
                      <span>
                        {allVisibleExpanded
                          ? t("capabilities.mcp.detail.collapseAllTools")
                          : t("capabilities.mcp.detail.expandAllTools")}
                      </span>
                    </Button>
                  )}
                </div>
              </div>

              {filteredTools.length === 0 ? (
                <div className="py-10 text-center text-[12.5px] text-[var(--fg-subtle)]">
                  {t("capabilities.mcp.detail.noMatchingTools")}
                </div>
              ) : (
                <div className="divide-y divide-[var(--border)] rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
                  {filteredTools.map((tool) => {
                    const fullToolName = `${toolPrefix}${tool.name.replace(/[^A-Za-z0-9_]/g, "_")}`;
                    const isExpanded = expandedTools.has(tool.name);
                    const isToolEnabled = !disabledToolSet.has(tool.name);
                    const params = tool.params ?? [];
                    const hasExpandableDetail =
                      Boolean(tool.description?.trim()) || params.length > 0;

                    return (
                      <div key={tool.name}>
                        <div className="flex items-center justify-between gap-2 px-3.5 py-2 transition-colors duration-[120ms] hover:bg-[var(--hover)]">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => toggleToolRow(tool.name)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-0.5 text-left"
                          >
                            <ChevronRight
                              className={cn(
                                "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms]",
                                isExpanded && "rotate-90 text-[var(--fg)]",
                              )}
                              strokeWidth={1.5}
                            />
                            <span
                              className={cn(
                                "truncate font-mono text-[12.5px] font-medium",
                                isToolEnabled
                                  ? "text-[var(--fg)]"
                                  : "text-[var(--fg-muted)]",
                              )}
                            >
                              {tool.name}
                            </span>
                            {tool.title && tool.title !== tool.name && (
                              <span className="hidden truncate text-[12px] text-[var(--fg-muted)] sm:inline">
                                {tool.title}
                              </span>
                            )}
                            {!isToolEnabled && (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                                {t("capabilities.mcp.disabledBadge")}
                              </span>
                            )}
                            {tool.readOnlyHint === true && (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
                                {t("capabilities.mcp.detail.readOnlyBadge")}
                              </span>
                            )}
                            {tool.destructiveHint === true && (
                              <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--warning)]">
                                {t("capabilities.mcp.detail.destructiveBadge")}
                              </span>
                            )}
                            {tool.idempotentHint === true &&
                              tool.readOnlyHint !== true && (
                                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
                                  {t("capabilities.mcp.detail.idempotentBadge")}
                                </span>
                              )}
                            {params.length > 0 && (
                              <span className="shrink-0 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                                {t("capabilities.mcp.detail.paramsCount", {
                                  count: params.length,
                                })}
                              </span>
                            )}
                          </button>

                          <div
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                            className="flex shrink-0 items-center gap-2"
                          >
                            <span className="hidden font-mono text-[11px] text-[var(--fg-subtle)] xl:inline">
                              {fullToolName}
                            </span>
                            <CopyTextButton
                              value={fullToolName}
                              label={t("capabilities.mcp.detail.copyToolName")}
                            />
                            <Switch
                              size="sm"
                              checked={isToolEnabled}
                              disabled={toolsBusy}
                              aria-label={t("capabilities.mcp.detail.toggleTool", {
                                name: tool.name,
                              })}
                              onCheckedChange={(checked) =>
                                void handleToggleSingleTool(tool.name, checked)
                              }
                            />
                          </div>
                        </div>

                        {/* Collapsible tool description + input parameter schema (collapsed by default) */}
                        <div
                          className="ui-disclosure"
                          data-open={isExpanded ? "true" : "false"}
                          inert={!isExpanded || undefined}
                        >
                          <div className="ui-disclosure-inner">
                            <div className="space-y-2.5 px-3.5 pb-3.5 pl-9 pt-0.5">
                              {tool.title && tool.title !== tool.name && (
                                <div className="text-[12px] font-medium text-[var(--fg)] sm:hidden">
                                  {tool.title}
                                </div>
                              )}

                              {tool.description?.trim() ? (
                                <p className="whitespace-pre-line text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
                                  {tool.description.trim()}
                                </p>
                              ) : (
                                !hasExpandableDetail && (
                                  <p className="text-[12px] text-[var(--fg-subtle)]">
                                    {t("capabilities.mcp.detail.noToolDescription")}
                                  </p>
                                )
                              )}

                              {params.length > 0 && (
                                <div className="space-y-1.5 border-t border-[var(--border)] pt-2.5">
                                  <div className="text-[11px] font-medium text-[var(--fg-subtle)]">
                                    {t("capabilities.mcp.detail.paramsHeading")}
                                  </div>
                                  <div className="space-y-1.5">
                                    {params.map((param) => (
                                      <div
                                        key={param.name}
                                        className="text-[12px] leading-relaxed"
                                      >
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          <span className="font-mono text-[12px] font-medium text-[var(--fg)]">
                                            {param.name}
                                          </span>
                                          {param.type && (
                                            <span className="font-mono text-[11px] text-[var(--fg-subtle)]">
                                              {param.type}
                                            </span>
                                          )}
                                          {param.required ? (
                                            <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--brand-soft)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--brand)]">
                                              {t("capabilities.mcp.detail.paramRequired")}
                                            </span>
                                          ) : (
                                            <span className="text-[10.5px] text-[var(--fg-subtle)]">
                                              {t("capabilities.mcp.detail.paramOptional")}
                                            </span>
                                          )}
                                        </div>
                                        {param.description && (
                                          <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                                            {param.description}
                                          </div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              <div className="flex items-center gap-1.5 border-t border-[var(--border)] pt-2 font-mono text-[11px] text-[var(--fg-subtle)] lg:hidden">
                                <span>{fullToolName}</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Tab 2: Structured Connection, Authentication & Source Details */}
      {effectiveTab === "config" && (
        <div className="space-y-4 pb-4">
          {/* Group 1: Connection & Protocol */}
          <section className="space-y-2">
            <h4 className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
              {t("capabilities.mcp.detail.configSectionTitle")}
            </h4>
            <div className="divide-y divide-[var(--border)] rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
              <DetailRow label={t("capabilities.mcp.detail.namespaceLabel")}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[12px]">
                    <span>@{item.name}</span>
                    <span className="text-[var(--fg-subtle)]">·</span>
                    <span className="text-[var(--fg-muted)]">{toolPrefix}*</span>
                  </div>
                  <CopyTextButton
                    value={toolPrefix}
                    label={t("capabilities.mcp.detail.copyToolName")}
                  />
                </div>
              </DetailRow>

              <DetailRow label={t("capabilities.mcp.detail.transportLabel")}>
                <span>
                  {item.transport === "http"
                    ? t("capabilities.mcp.detail.transportHttpFull")
                    : t("capabilities.mcp.detail.transportStdioFull")}
                </span>
              </DetailRow>

              <DetailRow
                label={
                  item.transport === "http"
                    ? t("capabilities.mcp.detail.endpointLabel")
                    : t("capabilities.mcp.detail.commandLabel")
                }
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="break-all font-mono text-[12px] text-[var(--fg)]">
                    {item.transport === "http"
                      ? (item.url ?? "—")
                      : (item.command ?? "—")}
                  </span>
                  {primaryTarget && (
                    <CopyTextButton
                      value={primaryTarget}
                      label={t("capabilities.mcp.detail.copyTarget")}
                    />
                  )}
                </div>
              </DetailRow>

              {item.transport === "stdio" && (
                <>
                  <DetailRow label={t("capabilities.mcp.detail.argsLabel")}>
                    {item.args && item.args.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {item.args.map((arg, idx) => (
                          <span
                            key={`${idx}-${arg}`}
                            className="inline-flex items-center rounded-[5px] bg-[var(--surface)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--fg)]"
                          >
                            {arg}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[var(--fg-subtle)]">
                        {t("capabilities.mcp.detail.noneConfigured")}
                      </span>
                    )}
                  </DetailRow>

                  <DetailRow label={t("capabilities.mcp.detail.cwdLabel")}>
                    {item.serverCwd ? (
                      <span className="break-all font-mono text-[12px]">
                        {formatHomePath(item.serverCwd)}
                      </span>
                    ) : (
                      <span className="text-[var(--fg-muted)]">
                        {t("capabilities.addDialog.workingDirInherit")}
                      </span>
                    )}
                  </DetailRow>
                </>
              )}

              {(probeResult?.serverInfo || probeResult?.protocolVersion) && (
                <DetailRow label={t("capabilities.mcp.detail.serverImplLabel")}>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[12px]">
                    {probeResult?.serverInfo && (
                      <span>
                        {probeResult.serverInfo.title ??
                          probeResult.serverInfo.name}
                        {probeResult.serverInfo.version
                          ? ` v${probeResult.serverInfo.version}`
                          : ""}
                      </span>
                    )}
                    {probeResult?.serverInfo && probeResult?.protocolVersion && (
                      <span className="text-[var(--fg-subtle)]">·</span>
                    )}
                    {probeResult?.protocolVersion && (
                      <span className="text-[var(--fg-muted)]">
                        MCP {probeResult.protocolVersion}
                      </span>
                    )}
                  </div>
                </DetailRow>
              )}

              {isConnected && (
                <DetailRow label={t("capabilities.mcp.detail.capabilitiesLabel")}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex h-[20px] items-center rounded-[5px] bg-[var(--surface)] px-2 text-[11px] font-medium text-[var(--fg)] tabular-nums">
                      {t("capabilities.mcp.probeConnected", {
                        count: tools.length,
                      })}
                    </span>
                    {probeResult?.hasResources && (
                      <span className="inline-flex h-[20px] items-center rounded-[5px] bg-[var(--surface)] px-2 text-[11px] font-medium text-[var(--fg-muted)]">
                        {t("capabilities.mcp.detail.supportsResources")}
                      </span>
                    )}
                    {probeResult?.hasPrompts && (
                      <span className="inline-flex h-[20px] items-center rounded-[5px] bg-[var(--surface)] px-2 text-[11px] font-medium text-[var(--fg-muted)]">
                        {t("capabilities.mcp.detail.supportsPrompts")}
                      </span>
                    )}
                  </div>
                </DetailRow>
              )}
            </div>
          </section>

          {/* Group 2: Authentication, Environment & Source */}
          <section className="space-y-2">
            <h4 className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
              {t("capabilities.mcp.detail.securitySectionTitle")}
            </h4>
            <div className="divide-y divide-[var(--border)] rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
              <DetailRow label={t("capabilities.mcp.detail.authLabel")}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{authDetailText}</span>
                  {showOAuthActions && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={authBusy || isProbing}
                        onClick={() => void handleLogin()}
                      >
                        <KeyRound className="size-3.5" strokeWidth={1.5} />
                        <span>
                          {hasAuth
                            ? t("capabilities.mcp.reauthorize")
                            : t("capabilities.mcp.signIn")}
                        </span>
                      </Button>
                    </div>
                  )}
                </div>
              </DetailRow>

              {envEntries.length > 0 && (
                <DetailRow label={t("capabilities.mcp.detail.envLabel")}>
                  <div className="space-y-1 font-mono text-[11.5px]">
                    {envEntries.map(([k, v]) => (
                      <div key={k} className="break-all">
                        <span className="text-[var(--fg)]">{k}</span>
                        <span className="text-[var(--fg-subtle)]"> = </span>
                        <span className="text-[var(--fg-muted)]">{v}</span>
                      </div>
                    ))}
                  </div>
                </DetailRow>
              )}

              {headerEntries.length > 0 && (
                <DetailRow label={t("capabilities.mcp.detail.headersLabel")}>
                  <div className="space-y-1 font-mono text-[11.5px]">
                    {headerEntries.map(([k, v]) => (
                      <div key={k} className="break-all">
                        <span className="text-[var(--fg)]">{k}</span>
                        <span className="text-[var(--fg-subtle)]">: </span>
                        <span className="text-[var(--fg-muted)]">{v}</span>
                      </div>
                    ))}
                  </div>
                </DetailRow>
              )}

              <DetailRow label={t("capabilities.mcp.detail.sourceFileLabel")}>
                <div className="space-y-1.5">
                  {item.sourcePath ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="break-all font-mono text-[12px]">
                        {formatHomePath(item.sourcePath)}
                      </span>
                      <CopyTextButton
                        value={item.sourcePath}
                        label={t("capabilities.mcp.detail.copyPath")}
                      />
                    </div>
                  ) : (
                    <span className="text-[var(--fg-muted)]">
                      {sourceBadgeText}
                    </span>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--fg-muted)]">
                    {untrusted ? (
                      <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                        <ShieldAlert className="size-3.5" strokeWidth={1.5} />
                        <span>{t("capabilities.trust.cardHint")}</span>
                      </span>
                    ) : item.trustState === "trusted" ? (
                      <span className="inline-flex items-center gap-1 text-[var(--success)]">
                        <ShieldCheck className="size-3.5" strokeWidth={1.5} />
                        <span>{t("capabilities.mcp.detail.trustVerified")}</span>
                      </span>
                    ) : (
                      <span>
                        {isExternalSource
                          ? t("capabilities.mcp.detail.compatOverrideDesc")
                          : t("capabilities.mcp.detail.globalScopeDesc")}
                      </span>
                    )}

                    {cwd && item.trustState === "trusted" && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={trustBusy}
                        onClick={() => void handleUntrust()}
                        className="h-6 px-2 text-[11.5px] text-[var(--fg-muted)] hover:text-[var(--danger)]"
                      >
                        {t("capabilities.trust.revoke")}
                      </Button>
                    )}
                    {cwd && untrusted && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={trustBusy}
                        onClick={() => void handleTrust()}
                      >
                        {t("capabilities.trust.approve")}
                      </Button>
                    )}
                  </div>
                </div>
              </DetailRow>
            </div>
          </section>
        </div>
      )}

      {/* Tab 3: Server Instructions (Markdown) */}
      {effectiveTab === "instructions" && probeResult?.instructions && (
        <section className="pb-4">
          <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-4 shadow-[var(--shadow-card)]">
            <MarkdownContent
              content={probeResult.instructions}
              className="text-[13px] text-[var(--fg)]"
            />
          </div>
        </section>
      )}
    </div>
  );
}
