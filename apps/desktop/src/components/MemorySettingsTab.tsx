import { formatUserError } from "../lib/humanize-error.ts";
import {
  AlertTriangle,
  Brain,
  Database,
  FileText,
  FolderGit2,
  Globe,
  RotateCcw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import {
  fetchMemoryStatus,
  MEMORY_CHANGED_EVENT,
  setMemoryConfigRpc,
  type MemoryConfigSourceView,
  type MemoryOverrideLayerView,
  type MemoryStatusView,
} from "../lib/memory-client.ts";
import { useSessionStore } from "../store/session-store.ts";
import { MemoryBrowserModal } from "./MemoryBrowserModal.tsx";
import { layerBadgeClass } from "./settings/config-layer-utils.ts";
import { MemoryOptionRow } from "./settings/MemoryOptionRow.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import {
  SegmentedControl,
  type SegmentedOption,
} from "./ui/segmented-control.tsx";
import { Select } from "./ui/select.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Switch } from "./ui/switch.tsx";

export interface MemorySettingsTabProps {
  /** "global" in SettingsModal (default), "project" inside ProjectSettingsModal. */
  readonly mode?: "global" | "project";
  /** Required when mode === "project". */
  readonly projectPath?: string;
}

type FixedPolicyKey = "provider" | "scoping" | "inject" | "retainEveryNTurns";
/** Provider options use `<providerId>.<key>`. */
type MemoryPolicyKey = FixedPolicyKey | `${string}.${string}`;

const RETAIN_PRESETS = [0, 3, 5, 10] as const;

function hasAnyKeys(obj: Record<string, unknown> | undefined): boolean {
  return Boolean(obj && Object.keys(obj).length > 0);
}

function hasFieldInLayer(
  layer: MemoryOverrideLayerView | undefined,
  key: MemoryPolicyKey,
): boolean {
  if (!layer) return false;
  const dot = key.indexOf(".");
  if (dot < 0) return layer[key as FixedPolicyKey] !== undefined;
  const values = layer[key.slice(0, dot)] as Record<string, unknown> | undefined;
  return values?.[key.slice(dot + 1)] !== undefined;
}

function resolveFieldSource(
  status: MemoryStatusView | null,
  key: MemoryPolicyKey,
): MemoryConfigSourceView {
  const dot = key.indexOf(".");
  if (dot >= 0) {
    const option = status?.providerOptions.find((o) => o.key === key.slice(dot + 1));
    if (option) return option.source;
  } else if (status?.sources) {
    return status.sources[key as FixedPolicyKey];
  }
  if (hasFieldInLayer(status?.overrides?.local, key)) return "local";
  if (hasFieldInLayer(status?.overrides?.project, key)) return "project";
  return "global";
}

export function MemorySettingsTab({
  mode = "global",
  projectPath,
}: MemorySettingsTabProps = {}) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const isProjectMode = mode === "project" && Boolean(projectPath);

  const [status, setStatus] = useState<MemoryStatusView | null>(null);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showErrorDetail, setShowErrorDetail] = useState(false);

  const queryScope = useMemo(
    () =>
      isProjectMode
        ? { cwd: projectPath, global: false }
        : { global: true },
    [isProjectMode, projectPath],
  );

  // Project overrides default to the out-of-repo local layer
  // (~/.mira/projects/<projectId>/config.yml) so Git working trees stay clean
  // and all worktrees of the same repository share the override.
  const writeScope: "global" | "local" = isProjectMode ? "local" : "global";

  const reload = useCallback(async () => {
    if (!connected) return;
    try {
      const nextStatus = await fetchMemoryStatus(queryScope);
      setStatus(nextStatus);
      setError(null);
      setShowErrorDetail(false);
    } catch (err) {
      setError(formatUserError(err, t));
    }
  }, [connected, queryScope]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const handler = () => void reload();
    window.addEventListener(MEMORY_CHANGED_EVENT, handler);
    return () => window.removeEventListener(MEMORY_CHANGED_EVENT, handler);
  }, [reload]);

  const updateConfig = async (key: string, value: unknown) => {
    setBusy(true);
    setError(null);
    try {
      await setMemoryConfigRpc(
        key,
        value,
        writeScope,
        isProjectMode ? projectPath : undefined,
      );
      await reload();
      return true;
    } catch (err) {
      setError(formatUserError(err, t));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const resetProjectOverride = async (key: MemoryPolicyKey | "all") => {
    if (!isProjectMode || !projectPath) return;
    setBusy(true);
    setError(null);
    try {
      const hasLocal =
        key === "all"
          ? hasAnyKeys(
              status?.overrides?.local as Record<string, unknown> | undefined,
            )
          : hasFieldInLayer(status?.overrides?.local, key);
      const hasProject =
        key === "all"
          ? hasAnyKeys(
              status?.overrides?.project as Record<string, unknown> | undefined,
            )
          : hasFieldInLayer(status?.overrides?.project, key);

      if (hasLocal) {
        await setMemoryConfigRpc(key, null, "local", projectPath);
      }
      if (hasProject) {
        await setMemoryConfigRpc(key, null, "project", projectPath);
      }
      await reload();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const activeProvider = status?.activeProvider ?? null;

  const hasAnyProjectOverride = isProjectMode
    ? hasAnyKeys(
        status?.overrides?.local as Record<string, unknown> | undefined,
      ) ||
      hasAnyKeys(
        status?.overrides?.project as Record<string, unknown> | undefined,
      )
    : false;

  const retainTurns = status?.config.retainEveryNTurns ?? 0;
  const retainOptions = useMemo<SegmentedOption<string>[]>(() => {
    const base: SegmentedOption<string>[] = RETAIN_PRESETS.map((n) => ({
      value: String(n),
      label:
        n === 0
          ? t("settings.memory.retainPresets.off")
          : t("settings.memory.retainPresets.everyN", { count: n }),
    }));
    if (!RETAIN_PRESETS.includes(retainTurns as (typeof RETAIN_PRESETS)[number])) {
      base.push({
        value: String(retainTurns),
        label: t("settings.memory.retainPresets.everyN", { count: retainTurns }),
      });
    }
    return base;
  }, [retainTurns, t]);

  const providerChoices = useMemo<SegmentedOption<string>[]>(() => {
    return (status?.providers ?? []).map((p) => ({
      value: p.id,
      label: p.label,
      icon:
        p.id === "file" ? (
          <FileText className="size-3.5" strokeWidth={1.5} />
        ) : (
          <Database className="size-3.5" strokeWidth={1.5} />
        ),
    }));
  }, [status?.providers]);

  const bankDisplay = status?.bankName
    ? status.bankName.replace(/^\/(?:Users|home)\/[^/]+/, "~")
    : null;

  const isEffectiveGlobalBank = status
    ? status.scope.kind === "global"
    : !isProjectMode;

  const renderFieldOverrideBadge = (key: MemoryPolicyKey) => {
    if (!isProjectMode) return null;
    const source = resolveFieldSource(status, key);
    if (source !== "local" && source !== "project") return null;
    return (
      <span
        className={cn(
          "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
          layerBadgeClass(source),
        )}
      >
        {t("projectSettings.overrideBadge")}
      </span>
    );
  };

  const renderFieldResetSlot = (key: MemoryPolicyKey) => {
    if (!isProjectMode) return null;
    const source = resolveFieldSource(status, key);
    const overridden = source === "local" || source === "project";
    return (
      <div className="flex w-6 shrink-0 justify-center">
        <IconButton
          label={t("projectSettings.resetToGlobal")}
          disabled={!overridden || busy || !connected}
          onClick={() => void resetProjectOverride(key)}
          className={cn(
            "size-6 transition-opacity duration-[120ms]",
            overridden ? "opacity-100" : "pointer-events-none opacity-0",
          )}
        >
          <RotateCcw className="size-3.5" strokeWidth={1.5} />
        </IconButton>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Unavailability / Error Alert */}
      {status && !status.available && status.lastError && (
        <div className="flex items-start gap-2 rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface))] px-3.5 py-2.5 text-[12px] text-[var(--danger)]">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} />
          <div className="min-w-0">
            <div className="font-medium">{t("settings.memory.unavailable")}</div>
            <div className="mt-0.5 break-all opacity-90">{formatUserError(status.lastError, t)}</div>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface))] px-3.5 py-2.5 text-[12px] text-[var(--danger)]">
          <div className="flex items-center justify-between gap-2">
            <span>{t("common.operationFailed")}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11.5px]"
                onClick={() => void reload()}
              >
                {t("common.retry")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11.5px]"
                onClick={() => setShowErrorDetail((v) => !v)}
              >
                {t("common.details")}
              </Button>
            </div>
          </div>
          <div
            className="ui-disclosure"
            data-open={showErrorDetail ? "true" : "false"}
            inert={!showErrorDetail || undefined}
          >
            <div className="ui-disclosure-inner">
              <div className="mt-1.5 break-all font-mono text-[11px] opacity-85 select-text">
                {error}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Project Mode Inheritance Banner */}
      {isProjectMode && (
        <div className="flex items-start justify-between gap-3">
          <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
            {t("settings.memory.projectSubtitle")}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!hasAnyProjectOverride || busy || !connected}
            onClick={() => void resetProjectOverride("all")}
            className={cn(
              "shrink-0 transition-opacity duration-[120ms]",
              hasAnyProjectOverride
                ? "opacity-100"
                : "pointer-events-none opacity-0",
            )}
          >
            <RotateCcw className="size-3" strokeWidth={1.5} />
            {t("settings.memory.resetToGlobal")}
          </Button>
        </div>
      )}

      {/* Policy Card */}
      <section>
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
              {isProjectMode
                ? t("settings.memory.sections.projectPolicy")
                : t("settings.memory.sections.globalPolicy")}
            </span>
            {isProjectMode && (
              <span
                className={cn(
                  "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                  layerBadgeClass(hasAnyProjectOverride ? "local" : "global"),
                )}
              >
                {hasAnyProjectOverride
                  ? t("projectSettings.overrideBadge")
                  : t("projectSettings.inheritedBadge")}
              </span>
            )}
          </div>
          {status && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--fg-muted)]">
              <StatusDot tone={status.available ? "ok" : "error"} />
              <span>
                {status.available
                  ? t("settings.memory.statusReady")
                  : t("settings.memory.unavailable")}
              </span>
            </span>
          )}
        </div>

        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {/* Provider */}
          <div
            data-setting-id="memory.provider"
            className="flex items-center justify-between gap-4 px-4 py-3"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                  {t("settings.memory.provider")}
                </span>
                {renderFieldOverrideBadge("provider")}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {activeProvider?.description ?? t("settings.memory.providerHint")}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {renderFieldResetSlot("provider")}
              {providerChoices.length <= 3 && providerChoices.length > 0 ? (
                <SegmentedControl
                  ariaLabel={t("settings.memory.provider")}
                  value={status?.activeProviderId ?? ""}
                  onValueChange={(val) => {
                    if (!busy && connected && val !== status?.activeProviderId) {
                      void updateConfig("provider", val);
                    }
                  }}
                  options={providerChoices}
                />
              ) : (
                <div className="w-[200px]">
                  <Select
                    value={status?.activeProviderId ?? ""}
                    onValueChange={(val) => void updateConfig("provider", val)}
                    disabled={busy || !connected || !status?.providers.length}
                    options={(status?.providers ?? []).map((p) => ({
                      value: p.id,
                      label: p.label,
                    }))}
                    placeholder={t("settings.memory.noProvider")}
                  />
                </div>
              )}
            </div>
          </div>

          {/* Settings declared by the active provider */}
          {status?.providerOptions.map((option) => {
            const key = `${status.activeProviderId}.${option.key}` as const;
            return (
              <MemoryOptionRow
                key={`${projectPath ?? ""}:${key}`}
                option={option}
                disabled={busy || !connected}
                badge={renderFieldOverrideBadge(key)}
                resetSlot={renderFieldResetSlot(key)}
                onSave={(value) => updateConfig(key, value)}
              />
            );
          })}

          {/* Scoping Mode (available in both global defaults and per-project override) */}
          <div
            data-setting-id="memory.scoping"
            className="flex items-center justify-between gap-4 px-4 py-3"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                  {t("settings.memory.scoping")}
                </span>
                {renderFieldOverrideBadge("scoping")}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.memory.scopingHint")}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {renderFieldResetSlot("scoping")}
              <SegmentedControl
                ariaLabel={t("settings.memory.scoping")}
                value={status?.config.scoping ?? "per-project"}
                onValueChange={(val) => {
                  if (!busy && connected && val !== status?.config.scoping) {
                    void updateConfig("scoping", val);
                  }
                }}
                options={[
                  {
                    value: "per-project",
                    label: t("settings.memory.scopingModes.perProject"),
                    icon: <FolderGit2 className="size-3.5" strokeWidth={1.5} />,
                  },
                  {
                    value: "global",
                    label: t("settings.memory.scopingModes.global"),
                    icon: <Globe className="size-3.5" strokeWidth={1.5} />,
                  },
                ]}
              />
            </div>
          </div>

          {/* Session opening injection */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                  {t("settings.memory.injectEnabled")}
                </span>
                {renderFieldOverrideBadge("inject")}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.memory.injectEnabledHint")}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {renderFieldResetSlot("inject")}
              <Switch
                checked={status?.config.inject ?? true}
                onCheckedChange={(checked) => void updateConfig("inject", checked)}
                disabled={busy || !connected}
                aria-label={t("settings.memory.injectEnabled")}
              />
            </div>
          </div>

          {/* Periodic Auto-retain */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                  {t("settings.memory.retainEveryNTurns")}
                </span>
                {renderFieldOverrideBadge("retainEveryNTurns")}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.memory.retainEveryNTurnsHint")}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {renderFieldResetSlot("retainEveryNTurns")}
              <SegmentedControl
                size="sm"
                ariaLabel={t("settings.memory.retainEveryNTurns")}
                value={String(retainTurns)}
                onValueChange={(val) => {
                  const n = Number.parseInt(val, 10);
                  if (
                    !busy &&
                    connected &&
                    Number.isInteger(n) &&
                    n !== retainTurns
                  ) {
                    void updateConfig("retainEveryNTurns", n);
                  }
                }}
                options={retainOptions}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Compact On-Demand Memory Browser Entry */}
      <section>
        <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.memory.sections.data")}
        </div>
        <div className="flex items-center justify-between gap-4 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3 shadow-[var(--shadow-card)]">
          <div className="flex min-w-0 items-center gap-3">
            <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] bg-[var(--surface)] text-[var(--fg-muted)]">
              <Brain className="size-4" strokeWidth={1.5} />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                  {isEffectiveGlobalBank
                    ? t("settings.memory.sections.globalBank")
                    : t("settings.memory.sections.projectBank")}
                </span>
                {bankDisplay && (
                  <span className="inline-flex h-[18px] max-w-[220px] items-center truncate rounded-[5px] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] text-[var(--fg-subtle)]">
                    {bankDisplay}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {status && status.mentalModels.length > 0
                  ? t("settings.memory.browserSummaryWithModels", {
                      models: status.mentalModels.length,
                    })
                  : t("settings.memory.browserSummary")}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!connected}
            onClick={() => setBrowserOpen(true)}
            className="shrink-0"
          >
            {t("settings.memory.openBrowser")}
          </Button>
        </div>
      </section>

      <MemoryBrowserModal
        open={browserOpen}
        onClose={() => setBrowserOpen(false)}
        mode={mode}
        projectPath={projectPath}
        status={status}
      />
    </div>
  );
}
