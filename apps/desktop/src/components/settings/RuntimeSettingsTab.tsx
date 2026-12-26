import { formatUserError } from "../../lib/humanize-error.ts";
import type {
  RuntimeCapabilities,
  RuntimeInstallProgress,
} from "@mira/runtime-api";
import {
  Check,
  ChevronRight,
  Download,
  FolderCog,
  Loader2,
  Minus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  useSessionStore,
  type DesktopRuntimeEntry,
} from "../../store/session-store.ts";
import {
  isDesktopRuntimeUsable,
  isModelRoutedOnlyRuntime,
} from "../../store/session/types.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";

const CAPABILITY_ITEMS: readonly {
  readonly key: keyof Pick<
    RuntimeCapabilities,
    | "sessionResume"
    | "thinkingStream"
    | "approvalCallback"
    | "mcp"
    | "rewind"
    | "steer"
    | "modelSwitchInTurn"
    | "costTracking"
  >;
  readonly labelKey: string;
}[] = [
  { key: "sessionResume", labelKey: "settings.runtime.cap.sessionResume" },
  { key: "thinkingStream", labelKey: "settings.runtime.cap.thinkingStream" },
  { key: "approvalCallback", labelKey: "settings.runtime.cap.approvalCallback" },
  { key: "mcp", labelKey: "settings.runtime.cap.mcp" },
  { key: "rewind", labelKey: "settings.runtime.cap.rewind" },
  { key: "steer", labelKey: "settings.runtime.cap.steer" },
  {
    key: "modelSwitchInTurn",
    labelKey: "settings.runtime.cap.modelSwitchInTurn",
  },
  { key: "costTracking", labelKey: "settings.runtime.cap.costTracking" },
];

function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "";
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function runtimeStatusTone(
  rt: DesktopRuntimeEntry,
  isSelected: boolean,
): StatusTone {
  switch (rt.state) {
    case "installing":
      return "running";
    case "outdated":
      return "waiting";
    case "ready":
      return isSelected ? "ok" : "idle";
    case "not-installed":
      return "idle";
    case "incompatible":
    case "error":
      return "error";
  }
}

function InstallProgressBar({
  progress,
}: {
  readonly progress?: RuntimeInstallProgress;
}) {
  const { t } = useTranslation();
  const phase = progress?.phase ?? "downloading";
  const percent =
    typeof progress?.percent === "number" ? progress.percent : undefined;
  const label =
    phase === "downloading" && percent !== undefined
      ? t("settings.runtime.progress.downloadingPercent", { percent })
      : t(`settings.runtime.progress.${phase}`, {
          defaultValue: t("settings.runtime.state.installing"),
        });

  const downloadedText = formatBytes(progress?.bytesDownloaded);
  const totalText = formatBytes(progress?.totalBytes);
  const sizeText =
    downloadedText && totalText
      ? `${downloadedText} / ${totalText}`
      : downloadedText;

  return (
    <div className="mt-2.5 pl-3.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--fg-muted)]">
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <Loader2
            className="size-3 shrink-0 status-arc-spin text-[var(--brand)]"
            strokeWidth={2}
          />
          <span>{label}</span>
        </span>
        {sizeText && (
          <span className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
            {sizeText}
          </span>
        )}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border)]">
        <div
          className={cn(
            "h-full rounded-full bg-[var(--brand)] transition-[width] duration-[160ms] ease-[var(--ease)]",
            percent === undefined && "w-1/3 animate-pulse",
          )}
          style={
            percent !== undefined
              ? { width: `${Math.max(4, Math.min(100, percent))}%` }
              : undefined
          }
        />
      </div>
    </div>
  );
}

export function RuntimeSettingsTab() {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const apiVersion = useSessionStore((s) => s.apiVersion);
  const runtimeId = useSessionStore((s) => s.runtimeId);
  const capabilities = useSessionStore((s) => s.capabilities);
  const runtimes = useSessionStore((s) => s.runtimes);
  const progressById = useSessionStore((s) => s.runtimeInstallProgressById);
  const refreshRuntimes = useSessionStore((s) => s.refreshRuntimes);
  const setGlobalRuntime = useSessionStore((s) => s.setGlobalRuntime);
  const restartRuntime = useSessionStore((s) => s.restartRuntime);
  const installRuntime = useSessionStore((s) => s.installRuntime);
  const uninstallRuntime = useSessionStore((s) => s.uninstallRuntime);
  const setRuntimePath = useSessionStore((s) => s.setRuntimePath);

  const systemPrompt = useSettingsStore((s) => s.systemPrompt);
  const updateSettings = useSettingsStore((s) => s.updateSettings);

  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [editingPathId, setEditingPathId] = useState<string | null>(null);
  const [pathDrafts, setPathDrafts] = useState<Record<string, string>>({});
  const [installPromptTarget, setInstallPromptTarget] =
    useState<DesktopRuntimeEntry | null>(null);
  const [uninstallConfirmTarget, setUninstallConfirmTarget] =
    useState<DesktopRuntimeEntry | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    if (connectionState !== "connected") return;
    void refreshRuntimes().catch(() => {});
  }, [connectionState, refreshRuntimes]);

  const handleRefresh = () => {
    if (refreshing || connectionState !== "connected") return;
    setRefreshing(true);
    setErrorMsg(null);
    void refreshRuntimes()
      .catch((err: unknown) => {
        setErrorMsg(formatUserError(err, t));
      })
      .finally(() => {
        setRefreshing(false);
      });
  };

  const handleSelect = (rt: DesktopRuntimeEntry) => {
    const isActive = rt.active || rt.id === runtimeId;
    if (isActive || busyId !== null || rt.state === "installing") return;
    if (rt.state === "not-installed" && rt.supportsInstall) {
      setErrorMsg(null);
      setInstallPromptTarget(rt);
      return;
    }
    if (!isDesktopRuntimeUsable(rt)) return;
    setErrorMsg(null);
    setBusyId(rt.id);
    void setGlobalRuntime(rt.id)
      .catch((err: unknown) => {
        setErrorMsg(formatUserError(err, t));
      })
      .finally(() => {
        setBusyId(null);
      });
  };

  const handleInstall = (
    rt: DesktopRuntimeEntry,
    switchAfterInstall = false,
  ) => {
    if (!rt.supportsInstall || rt.state === "installing" || busyId !== null) {
      return;
    }
    setErrorMsg(null);
    setInstallPromptTarget(null);
    setBusyId(rt.id);
    void installRuntime(rt.id)
      .then(async () => {
        if (switchAfterInstall) {
          await setGlobalRuntime(rt.id);
        }
      })
      .catch((err: unknown) => {
        setErrorMsg(formatUserError(err, t));
      })
      .finally(() => {
        setBusyId(null);
      });
  };

  const handleUninstallRequest = (rt: DesktopRuntimeEntry) => {
    if (!rt.supportsInstall || rt.state === "installing" || busyId !== null) {
      return;
    }
    if ((rt.sessionCount ?? 0) > 0) {
      setUninstallConfirmTarget(rt);
      return;
    }
    handleUninstallConfirmed(rt, false);
  };

  const handleUninstallConfirmed = (
    rt: DesktopRuntimeEntry,
    force: boolean,
  ) => {
    setErrorMsg(null);
    setUninstallConfirmTarget(null);
    setBusyId(rt.id);
    void uninstallRuntime(rt.id, force)
      .catch((err: unknown) => {
        setErrorMsg(formatUserError(err, t));
      })
      .finally(() => {
        setBusyId(null);
      });
  };

  const handleRestart = (rt: DesktopRuntimeEntry) => {
    if (!isDesktopRuntimeUsable(rt) || !rt.supportsRestart || busyId !== null) {
      return;
    }
    setErrorMsg(null);
    setBusyId(rt.id);
    void restartRuntime(rt.id)
      .catch((err: unknown) => {
        setErrorMsg(formatUserError(err, t));
      })
      .finally(() => {
        setBusyId(null);
      });
  };

  const toggleCustomPathEditor = (rt: DesktopRuntimeEntry) => {
    if (editingPathId === rt.id) {
      setEditingPathId(null);
      return;
    }
    setPathDrafts((prev) => ({
      ...prev,
      [rt.id]: rt.customPath ?? "",
    }));
    setEditingPathId(rt.id);
  };

  const handleSaveCustomPath = (rt: DesktopRuntimeEntry, nextPath: string) => {
    if (busyId !== null) return;
    setErrorMsg(null);
    setBusyId(rt.id);
    void setRuntimePath(rt.id, nextPath.trim())
      .then(() => {
        setPathDrafts((prev) => ({ ...prev, [rt.id]: nextPath.trim() }));
        if (!nextPath.trim()) {
          setEditingPathId(null);
        }
      })
      .catch((err: unknown) => {
        setErrorMsg(formatUserError(err, t));
      })
      .finally(() => {
        setBusyId(null);
      });
  };

  const activeEntry = runtimes.find(
    (r) => !isModelRoutedOnlyRuntime(r) && (r.active || r.id === runtimeId),
  );
  const activeCaps = activeEntry?.capabilities ?? capabilities;
  // Runtimes reached only via model routing are never offered as the default runtime.
  const defaultRuntimes = runtimes.filter((r) => !isModelRoutedOnlyRuntime(r));
  const modelRoutedRuntimes = runtimes.filter(isModelRoutedOnlyRuntime);

  const renderRuntimeRow = (rt: DesktopRuntimeEntry) => {
    const routedOnly = isModelRoutedOnlyRuntime(rt);
    const isSelected = !routedOnly && (rt.active || rt.id === runtimeId);
    const usable = isDesktopRuntimeUsable(rt);
    const isInstalling = rt.state === "installing";
    const isBusy = busyId === rt.id || isInstalling;
    const liveProgress = progressById[rt.id] ?? rt.installProgress;
    const canInstall =
      rt.supportsInstall && rt.state === "not-installed";
    const canUpdate = rt.supportsInstall && rt.state === "outdated";
    const canUninstall =
      rt.supportsInstall &&
      rt.source === "managed" &&
      (rt.state === "ready" ||
        rt.state === "outdated" ||
        rt.state === "incompatible");
    const showPathEditor =
      rt.supportsCustomPath &&
      (editingPathId === rt.id || Boolean(rt.customPath));
    const canRowClick =
      !routedOnly &&
      !isSelected &&
      !isBusy &&
      (usable || (rt.state === "not-installed" && rt.supportsInstall));

    return (
      <div
        key={rt.id}
        onClick={() => {
          if (canRowClick) {
            handleSelect(rt);
          }
        }}
        className={cn(
          "px-4 py-3.5 transition-colors duration-[120ms]",
          isSelected && "bg-[var(--selected)]",
          canRowClick && "cursor-pointer hover:bg-[var(--hover)]",
        )}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <StatusDot
                tone={runtimeStatusTone(rt, isSelected || routedOnly)}
              />
              <span
                className={cn(
                  "text-[13px] font-medium",
                  usable
                    ? "text-[var(--fg)]"
                    : "text-[var(--fg-muted)]",
                )}
              >
                {rt.label}
              </span>
              <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] leading-none text-[var(--fg-subtle)]">
                {t(`settings.runtime.source.${rt.source}`)}
              </span>
              {rt.version && (
                <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] leading-none tabular-nums text-[var(--fg-muted)]">
                  v{rt.version}
                  {rt.state === "outdated" && rt.requiredVersion
                    ? ` → v${rt.requiredVersion}`
                    : ""}
                </span>
              )}
              {!rt.version &&
                rt.requiredVersion &&
                rt.state === "not-installed" && (
                  <span className="rounded-[5px] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] leading-none tabular-nums text-[var(--fg-subtle)]">
                    v{rt.requiredVersion}
                  </span>
                )}
              {isSelected && (
                <span className="rounded-full bg-[var(--brand-soft)] px-2 py-0.5 text-[10.5px] font-medium leading-none text-[var(--brand)]">
                  {t("settings.runtime.currentDefault")}
                </span>
              )}
              {!isSelected && rt.state !== "ready" && (
                <span
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-[10.5px] font-medium leading-none",
                    rt.state === "error" ||
                      rt.state === "incompatible"
                      ? "border-[var(--danger)]/30 bg-[var(--danger)]/10 text-[var(--danger)]"
                      : rt.state === "outdated"
                        ? "border-[var(--warning)]/35 bg-[var(--warning)]/12 text-[var(--warning)]"
                        : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-subtle)]",
                  )}
                >
                  {t(`settings.runtime.state.${rt.state}`)}
                </span>
              )}
            </div>

            <div className="mt-1 pl-3.5 text-[12px] leading-4.5 tabular-nums text-[var(--fg-subtle)]">
              {rt.state === "ready" || rt.state === "installing"
                ? routedOnly
                  ? t("settings.runtime.modelRoutedHint")
                  : t(`settings.runtime.sourceDesc.${rt.source}`)
                : rt.state === "not-installed"
                  ? t("settings.runtime.stateHint.not-installed")
                  : rt.state === "outdated" && rt.requiredVersion
                    ? t("settings.runtime.stateHint.outdated", {
                        version: rt.requiredVersion,
                      })
                    : (rt.unavailableReason ??
                      t(`settings.runtime.state.${rt.state}`))}
            </div>
          </div>

          <div
            className="flex shrink-0 items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
          >
            {rt.supportsCustomPath && (
              <IconButton
                small
                disabled={isBusy}
                label={t("settings.runtime.customPathLabel")}
                onClick={() => toggleCustomPathEditor(rt)}
              >
                <FolderCog className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            )}

            {canUninstall && (
              <IconButton
                small
                disabled={isBusy}
                label={t("settings.runtime.uninstall")}
                onClick={() => handleUninstallRequest(rt)}
              >
                <Trash2 className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            )}

            {rt.supportsRestart && usable && (
              <Button
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() => handleRestart(rt)}
              >
                <RefreshCw
                  className={cn("size-3.5", isBusy && "status-arc-spin")}
                  strokeWidth={1.5}
                />
                <span>{t("settings.runtime.restart")}</span>
              </Button>
            )}

            {canUpdate && (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => handleInstall(rt, false)}
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.runtime.update")}</span>
              </Button>
            )}

            {canInstall && (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => handleInstall(rt, false)}
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.runtime.install")}</span>
              </Button>
            )}

            {usable && !isSelected && !routedOnly && (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => handleSelect(rt)}
              >
                {t("settings.runtime.setDefault")}
              </Button>
            )}
          </div>
        </div>

        {isInstalling && (
          <div onClick={(e) => e.stopPropagation()}>
            <InstallProgressBar progress={liveProgress} />
          </div>
        )}

        {showPathEditor && (
          <div
            className="mt-2.5 pl-3.5 flex items-center gap-2"
            onClick={(e) => e.stopPropagation()}
          >
            <Input
              size="sm"
              mono
              value={pathDrafts[rt.id] ?? rt.customPath ?? ""}
              onChange={(e) =>
                setPathDrafts((prev) => ({
                  ...prev,
                  [rt.id]: e.target.value,
                }))
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  handleSaveCustomPath(
                    rt,
                    pathDrafts[rt.id] ?? rt.customPath ?? "",
                  );
                }
              }}
              placeholder={t(
                "settings.runtime.customPathPlaceholder",
              )}
              disabled={isBusy}
              className="flex-1"
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={isBusy}
              onClick={() =>
                handleSaveCustomPath(
                  rt,
                  pathDrafts[rt.id] ?? rt.customPath ?? "",
                )
              }
            >
              {t("settings.runtime.customPathSave")}
            </Button>
            {rt.customPath && (
              <Button
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() => handleSaveCustomPath(rt, "")}
              >
                {t("settings.runtime.customPathReset")}
              </Button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {/* Section 1: Selectable Runtime List */}
      <section data-setting-id="runtime.defaultRuntime">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
              {t("settings.runtime.defaultRuntime")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.runtime.newSessionsHint")}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={refreshing || connectionState !== "connected"}
            onClick={handleRefresh}
            className="shrink-0"
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "status-arc-spin")}
              strokeWidth={1.5}
            />
            <span>{t("settings.runtime.redetect")}</span>
          </Button>
        </div>

        <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {runtimes.length === 0 ? (
            <div className="px-4 py-3.5 text-[12.5px] text-[var(--fg-subtle)]">
              {t("settings.runtime.notConnected")}
            </div>
          ) : (
            defaultRuntimes.map(renderRuntimeRow)
          )}
        </div>

        {/* One-click install confirmation when switching to a not-installed runtime */}
        {installPromptTarget && (
          <div className="mt-3 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3 shadow-[var(--shadow-card)]">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.runtime.installPromptTitle", {
                label: installPromptTarget.label,
              })}
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--fg-subtle)]">
              {t("settings.runtime.installPromptBody", {
                label: installPromptTarget.label,
                version: installPromptTarget.requiredVersion ?? "",
              })}
            </p>
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setInstallPromptTarget(null)}
              >
                {t("settings.runtime.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => handleInstall(installPromptTarget, true)}
              >
                <Download className="size-3.5" strokeWidth={1.75} />
                <span>{t("settings.runtime.installPromptAction")}</span>
              </Button>
            </div>
          </div>
        )}

        {/* Uninstall confirmation when sessions belong to the runtime */}
        {uninstallConfirmTarget && (
          <div className="mt-3 rounded-[10px] border border-[var(--danger)]/35 bg-[var(--surface-raised)] px-4 py-3 shadow-[var(--shadow-card)]">
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("settings.runtime.uninstallConfirmTitle", {
                label: uninstallConfirmTarget.label,
              })}
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--fg-subtle)]">
              {t("settings.runtime.uninstallConfirmBody", {
                label: uninstallConfirmTarget.label,
                count: uninstallConfirmTarget.sessionCount ?? 0,
              })}
            </p>
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setUninstallConfirmTarget(null)}
              >
                {t("settings.runtime.cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() =>
                  handleUninstallConfirmed(uninstallConfirmTarget, true)
                }
              >
                {t("settings.runtime.uninstallConfirmAction")}
              </Button>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="mt-2 text-[12px] text-[var(--danger)]">
            {errorMsg}
          </div>
        )}
      </section>

      {modelRoutedRuntimes.length > 0 && (
        <section data-setting-id="runtime.modelRouted">
          <div className="mb-2 min-w-0">
            <div className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
              {t("settings.runtime.modelRoutedSection")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.runtime.modelRoutedSectionHint")}
            </div>
          </div>
          <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
            {modelRoutedRuntimes.map(renderRuntimeRow)}
          </div>
        </section>
      )}

      <div className="pt-0.5">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-1 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        >
          <ChevronRight
            className={cn(
              "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
              advancedOpen && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <span>{t("settings.runtime.advancedToggle")}</span>
        </button>
        <div className="ui-disclosure" data-open={advancedOpen}>
          <div className="ui-disclosure-inner">
            <div className="space-y-5 pt-2">
      {activeCaps && (
        <section data-setting-id="runtime.capabilities">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
              {t("settings.runtime.capabilitiesTitle")}
            </div>
            <div className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {t("settings.runtime.coreApi", { version: apiVersion ?? "—" })}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3.5 shadow-[var(--shadow-card)] sm:grid-cols-4">
            {CAPABILITY_ITEMS.map(({ key, labelKey }) => {
              const rawVal = activeCaps[key];
              const supported =
                typeof rawVal === "string"
                  ? rawVal !== "none"
                  : Boolean(rawVal);
              return (
                <div
                  key={key}
                  className={cn(
                    "flex items-center gap-1.5 text-[12px]",
                    supported
                      ? "text-[var(--fg)]"
                      : "text-[var(--fg-subtle)] opacity-60",
                  )}
                >
                  {supported ? (
                    <Check
                      className="size-3.5 shrink-0 text-[var(--success)]"
                      strokeWidth={2}
                    />
                  ) : (
                    <Minus
                      className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                      strokeWidth={1.75}
                    />
                  )}
                  <span className="truncate">{t(labelKey)}</span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 3: Custom System Prompt (no box-in-box) */}
      <section data-setting-id="runtime.customSystemPrompt">
        <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.runtime.customSystemPrompt")}
        </div>
        <textarea
          rows={4}
          value={systemPrompt}
          onChange={(e) => updateSettings({ systemPrompt: e.target.value })}
          placeholder={t("settings.runtime.customSystemPromptPlaceholder")}
          className="ui-input w-full resize-none rounded-[10px] px-3 py-2.5 leading-relaxed"
        />
      </section>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
