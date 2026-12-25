import { formatUserError } from "../../lib/humanize-error.ts";
import {
  AlertCircle,
  Blocks,
  BookOpen,
  ChevronRight,
  Cloud,
  Database,
  Gauge,
  GitBranch,
  Globe,
  Hammer,
  KeyRound,
  Loader2,
  PenTool,
  RefreshCw,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  loginMcpServerRpc,
  type McpProbeResultView,
  type McpServerItem,
} from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { resolveToolIconCategory } from "../composer/composer-tokens.ts";
import { Button } from "../ui/button.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { runMcpProbe, setCachedMcpProbeResult } from "./mcp-probe-cache.ts";

export function isProjectOwnedMcp(item: McpServerItem): boolean {
  return (
    item.source === "project" ||
    item.source === "local" ||
    item.inRepo === true
  );
}

/**
 * Sorts MCP servers with enabled servers first, then alphabetically by name.
 */
export function sortMcpServers(
  items: readonly McpServerItem[],
): readonly McpServerItem[] {
  return [...items].sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name),
  );
}

export function formatHomePath(rawPath?: string): string {
  if (!rawPath) return "";
  return rawPath.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

export function formatShortSourcePath(rawPath?: string): string {
  if (!rawPath) return "";
  const homeRel = formatHomePath(rawPath);
  const parts = homeRel.split("/").filter(Boolean);
  if (homeRel.startsWith("~") && parts.length > 4) {
    return `${parts[0]}/${parts[1]}/…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return homeRel;
}

export function mcpToolNamespacePrefix(serverName: string): string {
  const clean = serverName.replace(/[^A-Za-z0-9_]/g, "_");
  return `mcp__${clean}__`;
}

export function McpIconTile({ name }: { readonly name: string }) {
  const lower = name.toLowerCase();
  const category = resolveToolIconCategory(name);
  let Icon = Blocks;
  let toneVar = "var(--tone-mcp)";

  if (lower.includes("docs") || lower.includes("doc")) {
    Icon = BookOpen;
    toneVar = "var(--tone-read)";
  } else if (
    lower.includes("observability") ||
    lower.includes("monitor") ||
    lower.includes("sentry") ||
    lower.includes("perf")
  ) {
    Icon = Gauge;
    toneVar = "var(--tone-edit)";
  } else if (lower.includes("build") || lower.includes("deploy")) {
    Icon = Hammer;
    toneVar = "var(--tone-rust)";
  } else if (
    lower.includes("cloudflare") ||
    lower.includes("worker") ||
    lower.includes("cloud")
  ) {
    Icon = Cloud;
    toneVar = "var(--tone-edit)";
  } else if (
    lower.includes("pencil") ||
    lower.includes("figma") ||
    lower.includes("design")
  ) {
    Icon = PenTool;
    toneVar = "var(--tone-search)";
  } else if (category === "browser") {
    Icon = Globe;
    toneVar = "var(--tone-web)";
  } else if (category === "database") {
    Icon = Database;
    toneVar = "var(--tone-agent)";
  } else if (category === "git") {
    Icon = GitBranch;
    toneVar = "var(--tone-bash)";
  } else if (category === "terminal") {
    Icon = Terminal;
    toneVar = "var(--tone-bash)";
  }

  return (
    <span
      aria-hidden="true"
      style={{
        color: toneVar,
        background: `color-mix(in srgb, ${toneVar} 8%, transparent)`,
      }}
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-[8px]"
    >
      <Icon className="size-4" strokeWidth={1.5} />
    </span>
  );
}

export interface McpCardProps {
  readonly item: McpServerItem;
  readonly contextMode: "global" | "project";
  readonly cwd?: string;
  readonly canDelete?: boolean;
  readonly probeResult?: McpProbeResultView;
  readonly probing?: boolean;
  readonly onSelect?: () => void;
  readonly onToggle: (enabled: boolean) => void;
  readonly onRequestDelete?: () => void;
}

export function McpCard({
  item,
  contextMode,
  cwd,
  probeResult,
  probing = false,
  onSelect,
  onToggle,
}: McpCardProps) {
  const { t } = useTranslation();
  const [authBusy, setAuthBusy] = useState(false);
  const [localProbing, setLocalProbing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isProbing = probing || localProbing;

  const targetSummary =
    item.transport === "stdio"
      ? [item.command, ...(item.args ?? [])].filter(Boolean).join(" ")
      : (item.url ?? "");

  const projectOwned = isProjectOwnedMcp(item);
  const isInheritedGlobal = contextMode === "project" && !projectOwned;
  const overriddenOffHere =
    isInheritedGlobal &&
    !item.enabled &&
    (item.disabledBy === "local" || item.disabledBy === "project");
  const untrusted = item.trustState === "untrusted";
  const isExternalSource =
    item.source === "compat" ||
    item.source === "plugin" ||
    item.source === "runtime";

  let scopeBadgeLabel: string | null = null;
  let scopeBadgeBrand = false;
  if (isExternalSource && item.sourceLabel) {
    scopeBadgeLabel = item.sourceLabel;
    scopeBadgeBrand = projectOwned && contextMode === "project";
  } else if (contextMode === "project") {
    if (item.source === "project") {
      scopeBadgeLabel = t("capabilities.badges.teamShared");
      scopeBadgeBrand = true;
    } else if (item.source === "local") {
      scopeBadgeLabel = t("capabilities.badges.localOnly");
    } else if (item.source === "global") {
      scopeBadgeLabel = t("capabilities.badges.inheritedGlobal");
    }
  } else if (item.source === "global") {
    scopeBadgeLabel = t("capabilities.scopeBadge.global");
  }

  const hasAuth =
    probeResult?.hasStoredAuth !== undefined
      ? probeResult.hasStoredAuth
      : Boolean(item.hasStoredAuth);
  const needsAuth = probeResult?.state === "needs-auth";
  const isConnected = probeResult?.state === "connected";
  const isFailed = probeResult?.state === "failed";

  // Accurate auth classification: never label a public keyless HTTP server as OAuth
  // unless stored OAuth tokens exist or probing confirmed 401 OAuth challenge.
  let authSummary: string | null = null;
  if (hasAuth) {
    authSummary = t("capabilities.mcp.oauthAuthorized");
  } else if (item.authMode === "bearer") {
    authSummary = t("capabilities.mcp.authBearer");
  } else if (item.authMode === "headers") {
    authSummary = t("capabilities.mcp.authHeaders");
  } else if (isConnected && item.transport === "http" && !hasAuth) {
    authSummary = t("capabilities.mcp.authPublic");
  }

  const summaryText =
    item.description?.trim() ||
    (probeResult?.instructions
      ? probeResult.instructions.split(/\r?\n/)[0]?.trim()
      : "");

  const envKeys = Object.keys(item.env ?? {});
  const headerKeys = Object.keys(item.headers ?? {});
  const extraConfigTokens: string[] = [];
  if (item.transport === "stdio") {
    if (item.args && item.args.length > 0) {
      extraConfigTokens.push(
        t("capabilities.mcp.argsCount", { count: item.args.length }),
      );
    }
    if (item.serverCwd) {
      extraConfigTokens.push(
        `${t("capabilities.mcp.cwdShort")}: ${formatHomePath(item.serverCwd)}`,
      );
    }
    if (envKeys.length > 0) {
      extraConfigTokens.push(
        t("capabilities.mcp.envCount", { count: envKeys.length }),
      );
    }
  } else if (headerKeys.length > 0) {
    extraConfigTokens.push(
      t("capabilities.mcp.headersCount", { count: headerKeys.length }),
    );
  }
  if (probeResult?.serverInfo?.version) {
    extraConfigTokens.push(`v${probeResult.serverInfo.version}`);
  }

  const toolList = probeResult?.tools?.length
    ? probeResult.tools.map((x) => x.name)
    : (probeResult?.toolNames ?? []);
  const disabledToolSet = new Set(item.disabledTools ?? []);
  const enabledToolList = toolList.filter((n) => !disabledToolSet.has(n));
  const hasFilteredTools =
    toolList.length > 0 && enabledToolList.length < toolList.length;
  const visibleToolSource =
    enabledToolList.length > 0 ? enabledToolList : toolList;
  const previewTools = visibleToolSource.slice(0, 3);
  const remainingToolCount = Math.max(
    0,
    visibleToolSource.length - previewTools.length,
  );

  const diagnosticError =
    actionError || (isFailed && probeResult?.error ? formatUserError(probeResult.error, t) : null);

  const handleLogin = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setAuthBusy(true);
    setActionError(null);
    try {
      const res = await loginMcpServerRpc({
        name: item.name,
        ...(cwd ? { cwd } : {}),
      });
      setCachedMcpProbeResult(item.name, cwd, {
        name: item.name,
        state: "connected",
        toolNames: res.toolNames,
        hasStoredAuth: true,
      });
      void runMcpProbe(item.name, cwd, { force: true });
    } catch (err) {
      setActionError(formatUserError(err, t));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleQuickProbe = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setLocalProbing(true);
    setActionError(null);
    try {
      await runMcpProbe(item.name, cwd, { force: true });
    } finally {
      setLocalProbing(false);
    }
  };

  const showNeedsSignInPrimary =
    !untrusted && Boolean(item.supportsOAuth) && needsAuth;

  const shortSource = formatShortSourcePath(item.sourcePath);

  return (
    <div
      role={onSelect ? "button" : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={
        onSelect
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect();
              }
            }
          : undefined
      }
      className={cn(
        "group flex flex-col justify-between rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-3.5 text-left shadow-[var(--shadow-card)] transition-[border-color,opacity] duration-[140ms] hover:border-[var(--border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
        onSelect && "cursor-pointer",
        !item.enabled && "opacity-80 hover:opacity-100",
      )}
    >
      <div>
        {/* 1. Header: Icon + Name + Source Badge + Switch */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <McpIconTile name={item.name} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[13px] font-medium leading-4.5 tracking-[-0.008em] text-[var(--fg)]">
                  {item.name}
                </span>
                {scopeBadgeLabel && (
                  <span
                    className={cn(
                      "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                      scopeBadgeBrand
                        ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                        : "bg-[var(--surface)] text-[var(--fg-muted)]",
                    )}
                  >
                    {scopeBadgeLabel}
                  </span>
                )}
              </div>

              {/* 2. Live Status + Protocol + Auth Metadata */}
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
                {untrusted ? (
                  <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                    <StatusDot tone="waiting" variant="dot" />
                    <span>{t("capabilities.trust.untrustedBadge")}</span>
                  </span>
                ) : isProbing ? (
                  <span className="inline-flex items-center gap-1 text-[var(--fg-muted)]">
                    <Loader2 className="size-3 animate-spin" strokeWidth={1.5} />
                    <span>{t("capabilities.mcp.probingShort")}</span>
                  </span>
                ) : isConnected ? (
                  <span className="inline-flex items-center gap-1 text-[var(--success)] tabular-nums">
                    <StatusDot tone="ok" variant="dot" />
                    <span>
                      {item.enabled
                        ? hasFilteredTools
                          ? t("capabilities.mcp.probeConnectedFiltered", {
                              enabled: enabledToolList.length,
                              total: toolList.length,
                            })
                          : t("capabilities.mcp.probeConnected", {
                              count: toolList.length,
                            })
                        : hasFilteredTools
                          ? t("capabilities.mcp.probeReadyFiltered", {
                              enabled: enabledToolList.length,
                              total: toolList.length,
                            })
                          : t("capabilities.mcp.probeReadyDisabled", {
                              count: toolList.length,
                            })}
                    </span>
                  </span>
                ) : needsAuth ? (
                  <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                    <StatusDot tone="waiting" variant="dot" />
                    <span>{t("capabilities.mcp.oauthNeedsAuth")}</span>
                  </span>
                ) : isFailed ? (
                  <span className="inline-flex items-center gap-1 text-[var(--danger)]">
                    <StatusDot tone="error" variant="dot" />
                    <span>{t("capabilities.mcp.probeFailedShort")}</span>
                  </span>
                ) : !item.enabled ? (
                  <span className="text-[var(--fg-muted)]">
                    {overriddenOffHere
                      ? t("capabilities.badges.disabledInProject")
                      : item.disabledBy === "compat"
                        ? t("capabilities.mcp.disabledByCompat")
                        : t("capabilities.mcp.disabledBadge")}
                  </span>
                ) : null}

                <span aria-hidden="true">·</span>
                <span>
                  {item.transport === "http"
                    ? t("capabilities.mcp.transportHttpShort")
                    : t("capabilities.mcp.transportStdioShort")}
                </span>

                {authSummary && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span
                      className={cn(
                        hasAuth ? "text-[var(--success)]" : "text-[var(--fg-muted)]",
                      )}
                    >
                      {authSummary}
                    </span>
                  </>
                )}

                {extraConfigTokens.map((tok) => (
                  <span key={tok} className="inline-flex items-center gap-1.5 tabular-nums">
                    <span aria-hidden="true">·</span>
                    <span>{tok}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            className="shrink-0 pt-0.5"
          >
            <Switch
              checked={item.enabled}
              aria-label={t("capabilities.mcp.toggle", { name: item.name })}
              onCheckedChange={onToggle}
            />
          </div>
        </div>

        {/* 3. Endpoint URL / Command + Optional Server Summary */}
        <Tooltip content={targetSummary} side="top">
          <div className="mt-2.5 truncate font-mono text-[11.5px] text-[var(--fg-muted)]">
            {targetSummary || "—"}
          </div>
        </Tooltip>

        {summaryText && (
          <p className="mt-1 line-clamp-1 text-[12px] leading-[18px] text-[var(--fg-muted)]">
            {summaryText}
          </p>
        )}

        {/* 4. Discovered Tools Preview Pills / Alerts */}
        {previewTools.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {previewTools.map((toolName) => (
              <span
                key={toolName}
                className="inline-flex h-5 max-w-[190px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] text-[var(--fg-muted)]"
              >
                <span className="truncate">{toolName}</span>
              </span>
            ))}
            {remainingToolCount > 0 && (
              <span className="inline-flex h-5 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)] tabular-nums">
                +{remainingToolCount}
              </span>
            )}
          </div>
        )}

        {untrusted && (
          <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--warning)]">
            <ShieldAlert className="size-3 shrink-0" strokeWidth={1.5} />
            <span className="truncate">
              {t("capabilities.trust.cardHint")}
            </span>
          </div>
        )}

        {diagnosticError && !needsAuth && (
          <Tooltip content={diagnosticError} side="top">
            <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--danger)]">
              <AlertCircle className="size-3 shrink-0" strokeWidth={1.5} />
              <span className="truncate">{diagnosticError}</span>
            </div>
          </Tooltip>
        )}
      </div>

      {/* 5. Footer: Mention Handle + Source Path + Contextual Action + Detail Chevron */}
      <div className="mt-3 flex h-7 items-center justify-between gap-2 border-t border-[var(--border)] pt-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
          <span className="shrink-0 font-mono">@{item.name}</span>
          {shortSource && (
            <>
              <span aria-hidden="true">·</span>
              <Tooltip content={formatHomePath(item.sourcePath)} side="top">
                <span className="truncate font-mono">{shortSource}</span>
              </Tooltip>
            </>
          )}
        </div>

        <div
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          className="flex shrink-0 items-center gap-1"
        >
          {showNeedsSignInPrimary && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={authBusy || isProbing}
              onClick={(e) => void handleLogin(e)}
              className="h-6 px-2 text-[11px]"
            >
              {authBusy ? (
                <Loader2 className="size-3 animate-spin" strokeWidth={1.5} />
              ) : (
                <KeyRound className="size-3" strokeWidth={1.5} />
              )}
              <span>
                {authBusy
                  ? t("capabilities.mcp.signingIn")
                  : t("capabilities.mcp.signIn")}
              </span>
            </Button>
          )}

          {!untrusted && !probeResult && !isProbing && !showNeedsSignInPrimary && (
            <button
              type="button"
              onClick={(e) => void handleQuickProbe(e)}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
            >
              <RefreshCw className="size-3" strokeWidth={1.5} />
              <span>{t("capabilities.mcp.probeShort")}</span>
            </button>
          )}

          {onSelect && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSelect();
              }}
              className="inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-[6px] px-1.5 text-[11px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)] group-hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
            >
              <span>{t("capabilities.mcp.detailShort")}</span>
              <ChevronRight
                className="size-3 opacity-65 transition-transform duration-[140ms] group-hover:translate-x-0.5 group-hover:opacity-100"
                strokeWidth={1.5}
              />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
