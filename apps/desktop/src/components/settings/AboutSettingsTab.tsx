import { copyText } from "../../lib/clipboard.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { MIRA_REPOSITORY, type PerfSnapshot } from "@mira/ui-api";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  RefreshCw,
  Wrench,
} from "lucide-react";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { getShellKind } from "../../lib/shell/index.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useDelayedLoading } from "../../lib/use-ui-motion.ts";
import { DESKTOP_UI_VERSION as DESKTOP_VERSION } from "../../store/daemon-store.ts";
import { usePerfStore } from "../../store/perf-store.ts";
import { useDebugLogStore } from "../../store/debug-log-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { OpenInControl } from "../OpenInControl.tsx";
import { PERF_TOGGLE_SHORTCUT } from "../perf/PerfDetailPopover.tsx";
import { buildPerfDiagnosticReport } from "../perf/perf-format.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { MiraLogo } from "../ui/mira-logo.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { LicensesDialog } from "./LicensesDialog.tsx";
import { SettingsRow } from "./settings-layout.tsx";

type ConfigLayer = "default" | "compat" | "global" | "project" | "local";
type ConfigDiagnosticCategory = "deprecated" | "unknown" | "invalid" | "scope";

const REPOSITORY_URL = `https://github.com/${MIRA_REPOSITORY}`;

interface CheckedConfigFile {
  readonly layer: ConfigLayer;
  readonly path: string;
  readonly exists: boolean;
  readonly mtimeMs?: number;
}

interface ConfigDiagnostic {
  readonly key: string;
  readonly layer: ConfigLayer;
  readonly filePath?: string;
  readonly reason: string;
  readonly severity: "warning" | "error";
  readonly category?: ConfigDiagnosticCategory;
  readonly fix?: string;
  readonly deprecationKind?: "removed" | "moved";
  readonly replacementKey?: string;
  readonly fixable?: boolean;
}

interface ConfigDoctorFileGroup {
  readonly filePath: string;
  readonly layer: ConfigLayer;
  readonly workspacePath?: string;
  readonly issues: readonly ConfigDiagnostic[];
}

interface ConfigDoctorResult {
  readonly ok: boolean;
  readonly checkedFiles: readonly CheckedConfigFile[];
  readonly issues: readonly ConfigDiagnostic[];
  readonly groups?: readonly ConfigDoctorFileGroup[];
}

interface ConfigDoctorFixAction {
  readonly key: string;
  readonly kind: "removed" | "moved";
  readonly replacementKey?: string;
  readonly summary: string;
  readonly preservedComments?: readonly string[];
}

interface ConfigDoctorFixFilePlan {
  readonly filePath: string;
  readonly layer: "global" | "project" | "local";
  readonly workspacePath?: string;
  readonly backupPath?: string;
  readonly actions: readonly ConfigDoctorFixAction[];
}

interface ConfigDoctorFixResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly actionCount: number;
  readonly files: readonly ConfigDoctorFixFilePlan[];
  readonly changedFiles: readonly string[];
  readonly backups: readonly string[];
  readonly remainingIssues: readonly ConfigDiagnostic[];
}

function compactHomePath(rawPath: string): string {
  return rawPath.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function detectPlatformLabel(): string {
  if (typeof navigator === "undefined") {
    return "Desktop";
  }
  const nav = navigator as Navigator & {
    readonly userAgentData?: { readonly platform?: string };
  };
  const raw = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  if (/mac/i.test(raw)) return "macOS";
  if (/win/i.test(raw)) return "Windows";
  if (/linux/i.test(raw)) return "Linux";
  return raw.trim() || "Desktop";
}

function translateConfigLayer(t: TFunction, layer: ConfigLayer): string {
  switch (layer) {
    case "global":
      return t("settings.layered.layers.global");
    case "project":
      return t("settings.layered.layers.project");
    case "local":
      return t("settings.layered.layers.local");
    case "compat":
      return t("settings.layered.layers.compat");
    default:
      return t("settings.layered.layers.default");
  }
}

function translateDiagnosticCategory(
  t: TFunction,
  category: ConfigDiagnosticCategory,
): {
  readonly label: string;
  readonly variant: "warning" | "danger" | "default";
} {
  switch (category) {
    case "deprecated":
      return {
        label: t("settings.about.categories.deprecated"),
        variant: "warning",
      };
    case "invalid":
      return {
        label: t("settings.about.categories.invalid"),
        variant: "danger",
      };
    case "scope":
      return {
        label: t("settings.about.categories.scope"),
        variant: "warning",
      };
    default:
      return {
        label: t("settings.about.categories.unknown"),
        variant: "default",
      };
  }
}

function translateDiagnosticCopy(
  t: TFunction,
  issue: ConfigDiagnostic,
): { readonly reason: string; readonly fix: string } {
  const category = issue.category ?? "invalid";
  if (category === "deprecated") {
    let reason = issue.reason;
    if (issue.key === "team.flow.escalate") {
      reason = t("settings.about.deprecatedReasons.teamFlowEscalate");
    } else if (issue.key === "team.flow.tier") {
      reason = t("settings.about.deprecatedReasons.teamFlowTier");
    } else if (issue.key === "changeGate.mode") {
      reason = t("settings.about.deprecatedReasons.changeGateMode");
    } else if (issue.key === "changeGate.graduateAfter") {
      reason = t("settings.about.deprecatedReasons.changeGateGraduateAfter");
    } else if (issue.key === "changeGate.maxFiles") {
      reason = t("settings.about.deprecatedReasons.changeGateMaxFiles");
    } else if (issue.key === "changeGate.maxLines") {
      reason = t("settings.about.deprecatedReasons.changeGateMaxLines");
    } else if (issue.key === "changeGate.sizeExcludePaths") {
      reason = t("settings.about.deprecatedReasons.changeGateSizeExcludePaths");
    } else if (issue.key === "changeGate.reviewPaths") {
      reason = t("settings.about.deprecatedReasons.changeGateReviewPaths");
    } else if (issue.key === "changeGate.requireChecksGreen") {
      reason = t("settings.about.deprecatedReasons.changeGateRequireChecksGreen");
    } else if (issue.key === "changeGate.requireNonZeroTests") {
      reason = t("settings.about.deprecatedReasons.changeGateRequireNonZeroTests");
    } else if (
      issue.key === "changeGate.judge" ||
      issue.key.startsWith("changeGate.judge.")
    ) {
      reason = t("settings.about.deprecatedReasons.changeGateJudge");
    } else if (issue.key === "unattended.interceptAsk") {
      reason = t("settings.about.deprecatedReasons.unattendedInterceptAsk");
    } else if (issue.key === "unattended.autoApprovePlans") {
      reason = t("settings.about.deprecatedReasons.unattendedAutoApprovePlans");
    } else if (issue.key === "unattended.broadcast") {
      reason = t("settings.about.deprecatedReasons.unattendedBroadcast");
    } else if (issue.key === "secretary.autonomy") {
      reason = t("settings.about.deprecatedReasons.secretaryAutonomy");
    } else if (issue.key === "secretary.model") {
      reason = t("settings.about.deprecatedReasons.secretaryModel");
    }

    let fix: string;
    if (issue.fixable) {
      fix =
        issue.deprecationKind === "moved" && issue.replacementKey
          ? t("settings.about.issueFixes.autoMigrateTo", {
              target: issue.replacementKey,
            })
          : t("settings.about.issueFixes.autoRemove");
    } else if (issue.replacementKey) {
      fix = t("settings.about.issueFixes.manualMoveTo", {
        target: issue.replacementKey,
      });
    } else {
      fix = t("settings.about.issueFixes.manualRemove");
    }
    return { reason, fix };
  }

  if (category === "unknown") {
    return {
      reason: t("settings.about.issueReasons.unknown"),
      fix: t("settings.about.issueFixes.manualRemove"),
    };
  }

  if (category === "scope") {
    return {
      reason: t("settings.about.issueReasons.scope", {
        layer: translateConfigLayer(t, issue.layer),
      }),
      fix: t("settings.about.issueFixes.moveScope"),
    };
  }

  if (issue.severity === "error" && issue.key === "team.rigor.strict") {
    return {
      reason: t("settings.about.issueReasons.rigorStrictNoReviewer"),
      fix: t("settings.about.issueFixes.rigorAllowReviewer"),
    };
  }
  if (issue.severity === "error" && issue.key === "team.rigor.default") {
    return {
      reason: t("settings.about.issueReasons.rigorDefaultNoQa"),
      fix: t("settings.about.issueFixes.rigorAllowQa"),
    };
  }

  return {
    reason: issue.reason,
    fix: t("settings.about.issueFixes.fixValue"),
  };
}

export function AboutSettingsTab() {
  const { t } = useTranslation();

  const connectionState = useSessionStore((s) => s.connectionState);
  const apiVersion = useSessionStore((s) => s.apiVersion);
  const runtimeId = useSessionStore((s) => s.runtimeId);
  const runtimes = useSessionStore((s) => s.runtimes);
  const activeCwd = useSessionStore((s) => s.cwd);

  const theme = useSettingsStore((s) => s.theme);
  const colorTheme = useSettingsStore((s) => s.colorTheme);
  const fontFamily = useSettingsStore((s) => s.fontFamily);
  const codeFontFamily = useSettingsStore((s) => s.codeFontFamily);
  const perfEnabled = usePerfStore((s) => s.config.enabled);
  const updatePerfConfig = usePerfStore((s) => s.updateConfig);
  const [copyingSnapshot, setCopyingSnapshot] = useState(false);
  const debugLogEnabled = useDebugLogStore((s) => s.enabled);
  const debugLogCount = useDebugLogStore((s) => s.count);

  const handleCopyPerfSnapshot = useCallback(async () => {
    if (connectionState !== "connected" || copyingSnapshot) return;
    setCopyingSnapshot(true);
    try {
      const started = performance.now();
      const snap = await getCoreClient().query<Record<string, never>, PerfSnapshot>({
        name: "perf.snapshot",
        params: {},
      });
      const rtt = Math.max(0.1, Math.round((performance.now() - started) * 10) / 10);
      const state = usePerfStore.getState();
      const report = buildPerfDiagnosticReport({
        ui: {
          ...state.uiMetrics,
          domNodes: document.getElementsByTagName("*").length,
        },
        ipcRttMs: state.ipcRttMs > 0 ? state.ipcRttMs : rtt,
        ipcP95Ms: state.ipcP95Ms > 0 ? state.ipcP95Ms : rtt,
        snapshot: snap,
        stream: null,
      });
      await copyText(report);
      toast.success(t("perf.copiedSnapshot"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setCopyingSnapshot(false);
    }
  }, [connectionState, copyingSnapshot, t]);

  const projectCwd = activeCwd && activeCwd !== "." ? activeCwd : undefined;
  const shellKind = getShellKind();
  const shellLabel = shellKind === "electron" ? "Electron" : "Web";

  const [doctorResult, setDoctorResult] = useState<ConfigDoctorResult | null>(
    null,
  );
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [doctorRefreshing, setDoctorRefreshing] = useState(false);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [fixPreviewLoading, setFixPreviewLoading] = useState(false);
  const [fixApplying, setFixApplying] = useState(false);
  const [fixPreview, setFixPreview] = useState<ConfigDoctorFixResult | null>(
    null,
  );

  const showDelayedLoading = useDelayedLoading(doctorLoading);

  const runDoctor = useCallback(
    async (manual = false) => {
      if (connectionState !== "connected") return;
      if (manual) {
        setDoctorRefreshing(true);
      } else {
        setDoctorLoading(true);
      }
      try {
        const res = await getCoreClient().query<
          { cwd?: string; all?: boolean },
          ConfigDoctorResult
        >({
          name: "config.doctor",
          params: {
            all: true,
            ...(projectCwd ? { cwd: projectCwd } : {}),
          },
        });
        setDoctorResult(res);
        setDoctorError(null);
      } catch (err) {
        setDoctorError(formatUserError(err, t));
      } finally {
        setDoctorLoading(false);
        setDoctorRefreshing(false);
      }
    },
    [connectionState, projectCwd, t],
  );

  const handleOpenFixPreview = useCallback(async () => {
    if (connectionState !== "connected" || fixPreviewLoading || fixApplying) {
      return;
    }
    setFixPreviewLoading(true);
    try {
      const preview = await getCoreClient().dispatch<
        { cwd?: string; all?: boolean; dryRun?: boolean },
        ConfigDoctorFixResult
      >({
        name: "config.doctor.fix",
        payload: {
          all: true,
          dryRun: true,
          ...(projectCwd ? { cwd: projectCwd } : {}),
        },
      });
      if (preview.actionCount === 0 || preview.files.length === 0) {
        toast.message(t("settings.about.fixDialog.noFixableToast"));
        return;
      }
      setFixPreview(preview);
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setFixPreviewLoading(false);
    }
  }, [connectionState, fixApplying, fixPreviewLoading, projectCwd, t]);

  const handleConfirmFix = useCallback(async () => {
    if (connectionState !== "connected" || fixApplying) return;
    setFixApplying(true);
    try {
      const applied = await getCoreClient().dispatch<
        { cwd?: string; all?: boolean; dryRun?: boolean },
        ConfigDoctorFixResult
      >({
        name: "config.doctor.fix",
        payload: {
          all: true,
          dryRun: false,
          ...(projectCwd ? { cwd: projectCwd } : {}),
        },
      });
      setFixPreview(null);
      toast.success(
        t("settings.about.fixDialog.appliedToast", {
          count: applied.actionCount,
        }),
      );
      await runDoctor(false);
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setFixApplying(false);
    }
  }, [connectionState, fixApplying, projectCwd, runDoctor, t]);

  useEffect(() => {
    if (connectionState !== "connected") {
      setDoctorLoading(false);
      setDoctorRefreshing(false);
      return;
    }
    void runDoctor(false);
  }, [connectionState, runDoctor]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated") {
        void runDoctor(false);
      }
    });
    return () => unsub();
  }, [connectionState, runDoctor]);

  const activeRuntime = useMemo(
    () => runtimes.find((r) => r.active || r.id === runtimeId),
    [runtimes, runtimeId],
  );

  const visibleCheckedFiles = useMemo(
    () =>
      (doctorResult?.checkedFiles ?? []).filter(
        (f) =>
          f.layer !== "compat" &&
          (f.layer === "global" ||
            f.exists ||
            (Boolean(projectCwd) && f.path.startsWith(projectCwd!))),
      ),
    [doctorResult, projectCwd],
  );

  const visibleGroups = useMemo((): ConfigDoctorFileGroup[] => {
    if (!doctorResult) return [];
    const filterVisibleIssues = (list: readonly ConfigDiagnostic[]) =>
      list.filter(
        (item) => item.layer !== "compat" && !item.key.startsWith("compat."),
      );

    if (doctorResult.groups && doctorResult.groups.length > 0) {
      return doctorResult.groups
        .filter((g) => g.layer !== "compat")
        .map((g) => ({
          ...g,
          issues: filterVisibleIssues(g.issues),
        }))
        .filter((g) => g.issues.length > 0);
    }

    const byPath = new Map<
      string,
      { filePath: string; layer: ConfigLayer; issues: ConfigDiagnostic[] }
    >();
    for (const issue of filterVisibleIssues(doctorResult.issues)) {
      const groupPath = issue.filePath ?? issue.layer;
      const existing = byPath.get(groupPath);
      if (existing) {
        existing.issues.push(issue);
      } else {
        byPath.set(groupPath, {
          filePath: groupPath,
          layer: issue.layer,
          issues: [issue],
        });
      }
    }
    return [...byPath.values()];
  }, [doctorResult]);

  const visibleIssues = useMemo(
    () => visibleGroups.flatMap((g) => g.issues),
    [visibleGroups],
  );

  const fixableIssueCount = useMemo(
    () => visibleIssues.filter((item) => item.fixable === true).length,
    [visibleIssues],
  );

  const hasErrorIssue = useMemo(
    () => visibleIssues.some((item) => item.severity === "error"),
    [visibleIssues],
  );

  const previewRemainingCount = useMemo(
    () =>
      (fixPreview?.remainingIssues ?? []).filter(
        (item) => item.layer !== "compat" && !item.key.startsWith("compat."),
      ).length,
    [fixPreview],
  );

  const directoryRows = useMemo(() => {
    const globalFile = doctorResult?.checkedFiles.find(
      (f) => f.layer === "global",
    );
    const globalConfigPath = globalFile?.path ?? "~/.mira/config.yml";
    const sep = globalConfigPath.includes("\\") ? "\\" : "/";
    const homeDir = globalFile?.path
      ? globalFile.path.replace(/[\\/][^\\/]+$/, "")
      : "~/.mira";
    const sessionStorePath =
      homeDir === "~/.mira"
        ? "~/.mira/state.sqlite"
        : `${homeDir}${sep}state.sqlite`;

    return [
      {
        id: "home",
        label: t("settings.about.userHomeDir"),
        path: homeDir,
        revealTarget: homeDir,
      },
      {
        id: "config",
        label: t("settings.about.globalConfigFile"),
        path: globalConfigPath,
        revealTarget:
          globalFile && !globalFile.exists ? homeDir : globalConfigPath,
      },
      {
        id: "store",
        label: t("settings.about.sessionStoreFile"),
        path: sessionStorePath,
        revealTarget: sessionStorePath,
      },
    ];
  }, [doctorResult, t]);

  const copyTextWithToast = useCallback(
    (value: string) => {
      void copyText(value)
        .then(() => {
          toast.success(
            t("common.copied"),
            { id: "clipboard-copy", durationMs: 2000 },
          );
        })
        .catch(() => {});
    },
    [t],
  );

  const buildDiagnostics = useCallback(() => {
    const runtimeLabel =
      activeRuntime?.label ?? runtimeId ?? "unavailable";
    const runtimeVer = activeRuntime?.version
      ? ` v${activeRuntime.version}`
      : "";
    const healthText =
      connectionState !== "connected"
        ? "disconnected"
        : doctorError
          ? `error (${doctorError})`
          : !doctorResult
            ? "checking"
            : doctorResult.ok
              ? "ok"
              : `${doctorResult.issues.length} issue(s)`;

    return [
      `Mira Desktop: v${DESKTOP_VERSION} (${shellLabel})`,
      `Platform: ${detectPlatformLabel()}`,
      `Core: ${connectionState}${apiVersion ? ` (API ${apiVersion})` : ""}`,
      `Runtime: ${runtimeLabel}${runtimeVer}`,
      `Appearance: ${colorTheme} (${theme})`,
      `Fonts: UI=${fontFamily}, Code=${codeFontFamily}`,
      `Config Health: ${healthText}`,
    ].join("\n");
  }, [
    activeRuntime,
    runtimeId,
    connectionState,
    doctorError,
    doctorResult,
    shellLabel,
    apiVersion,
    colorTheme,
    theme,
    fontFamily,
    codeFontFamily,
  ]);

  const handleCopyDebugLog = async () => {
    try {
      const { text } = await getCoreClient().query<Record<string, never>, { text: string }>({
        name: "debugLog.show",
        params: {},
      });
      copyTextWithToast(`${buildDiagnostics()}\n\n${text}`);
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    }
  };

  const [licensesOpen, setLicensesOpen] = useState(false);

  return (
    <div className="space-y-5">
      <LicensesDialog open={licensesOpen} onClose={() => setLicensesOpen(false)} />
      {/* Card 1: Identity & Connection */}
      <section data-setting-id="about.identity">
        <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.about.identitySection")}
        </div>
        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {/* App Identity Row */}
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="flex min-w-0 items-center gap-3">
              <MiraLogo className="size-8 shrink-0" />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-medium tracking-[-0.012em] text-[var(--fg)]">
                    Mira
                  </span>
                  <span className="inline-flex h-[18px] items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] font-medium tabular-nums text-[var(--fg-muted)]">
                    v{DESKTOP_VERSION}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-[11.5px] text-[var(--fg-subtle)]">
                  {t("settings.about.tagline")}
                </div>
              </div>
            </div>

            <Button
              variant="secondary"
              size="sm"
              onClick={() => copyTextWithToast(buildDiagnostics())}
              className="shrink-0"
            >
              <Copy className="size-3.5" strokeWidth={1.5} />
              <span>
                {t("settings.about.copyDiagnostics")}
              </span>
            </Button>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("settings.about.sourceCode")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.about.sourceCodeHint")}
              </div>
            </div>
            <Button
              asChild
              variant="secondary"
              size="sm"
              className="shrink-0"
            >
              <a
                href={REPOSITORY_URL}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  void openExternalUrl(REPOSITORY_URL);
                }}
              >
                <span>github.com/{MIRA_REPOSITORY}</span>
                <ExternalLink className="size-3.5" strokeWidth={1.5} />
              </a>
            </Button>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("settings.about.licenses")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.about.licensesHint")}
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0"
              onClick={() => setLicensesOpen(true)}
            >
              {t("settings.about.viewLicenses")}
            </Button>
          </div>

          {/* Live Core Connection Row */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("settings.about.coreConnection")}
              </div>
              <div className="mt-0.5 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                {connectionState === "connected"
                  ? t("settings.runtime.coreApi", {
                      version: apiVersion ?? "—",
                    })
                  : t("settings.about.disconnectedHint")}
              </div>
            </div>

            <span className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] font-medium text-[var(--fg)]">
              <StatusDot
                tone={
                  connectionState === "connected"
                    ? "ok"
                    : connectionState === "connecting"
                      ? "running"
                      : "error"
                }
              />
              <span>
                {connectionState === "connected"
                  ? t("settings.about.connected")
                  : connectionState === "connecting"
                    ? t("status.connecting")
                    : t("status.disconnected")}
              </span>
            </span>
          </div>

          {/* Active Coding Runtime Row */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("settings.runtime.activeRuntime")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.about.activeRuntimeHint")}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <span className="text-[12.5px] font-medium text-[var(--fg)]">
                {activeRuntime?.label ??
                  runtimeId ??
                  t("settings.runtime.unavailable")}
              </span>
              {activeRuntime?.version && (
                <span className="inline-flex h-[18px] items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] font-medium tabular-nums text-[var(--fg-muted)]">
                  v{activeRuntime.version}
                </span>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Card 2: Configuration & Health Check (mira config doctor parity) */}
      <section data-setting-id="about.health">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {t("settings.about.healthSection")}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {fixableIssueCount > 0 && connectionState === "connected" && (
              <Button
                variant="primary"
                size="sm"
                disabled={
                  fixPreviewLoading ||
                  fixApplying ||
                  doctorLoading ||
                  doctorRefreshing
                }
                onClick={() => void handleOpenFixPreview()}
                className="shrink-0"
              >
                <Wrench className="size-3.5" strokeWidth={1.5} />
                <span>
                  {fixPreviewLoading
                    ? t("settings.about.fixPreviewing")
                    : t("settings.about.fixAuto")}
                </span>
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              disabled={
                doctorLoading ||
                doctorRefreshing ||
                fixPreviewLoading ||
                fixApplying ||
                connectionState !== "connected"
              }
              onClick={() => void runDoctor(true)}
              className="shrink-0"
            >
              <RefreshCw
                className={cn("size-3.5", doctorRefreshing && "status-arc-spin")}
                strokeWidth={1.5}
              />
              <span>
                {t("settings.about.recheck")}
              </span>
            </Button>
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {connectionState !== "connected" ? (
            <div className="flex items-center gap-2.5 px-4 py-3.5 text-[12.5px] text-[var(--fg-subtle)]">
              <StatusDot tone="idle" />
              <span>
                {t("settings.about.doctorDisconnected")}
              </span>
            </div>
          ) : (
            <>
              {/* Overall Health Row */}
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <StatusDot
                    tone={
                      doctorError
                        ? "error"
                        : !doctorResult
                          ? "running"
                          : visibleIssues.length === 0
                            ? "ok"
                            : hasErrorIssue
                              ? "error"
                              : "waiting"
                    }
                  />
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--fg)]">
                      {doctorError
                        ? t("settings.about.healthQueryFailed")
                        : !doctorResult
                          ? showDelayedLoading
                            ? t("settings.about.healthChecking")
                            : t("settings.about.healthOk")
                          : visibleIssues.length === 0
                            ? t("settings.about.healthOk")
                            : t("settings.about.healthIssues", {
                                count: visibleIssues.length,
                              })}
                    </div>
                    <div className="mt-0.5 break-words text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                      {doctorError
                        ? doctorError
                        : fixableIssueCount > 0
                          ? t("settings.about.healthAutoFixHint", {
                              files: visibleCheckedFiles.length,
                              count: fixableIssueCount,
                            })
                          : t("settings.about.healthHint", {
                              count: visibleCheckedFiles.length,
                            })}
                    </div>
                  </div>
                </div>

                {doctorResult && (
                  <Badge
                    variant={
                      visibleIssues.length === 0
                        ? "success"
                        : hasErrorIssue
                          ? "danger"
                          : "warning"
                    }
                    className="tabular-nums"
                  >
                    {visibleIssues.length === 0
                      ? t("status.ok")
                      : visibleIssues.length}
                  </Badge>
                )}
              </div>

              {/* Layer File Rows */}
              {visibleCheckedFiles.map((file) => (
                <div
                  key={`${file.layer}-${file.path}`}
                  className="flex items-center justify-between gap-3 px-4 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Badge
                      variant="default"
                      className="border border-[var(--border)]"
                    >
                      {translateConfigLayer(t, file.layer)}
                    </Badge>
                    <Tooltip content={file.path}>
                      <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--fg-subtle)]">
                        {compactHomePath(file.path)}
                      </span>
                    </Tooltip>
                  </div>

                  <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] tabular-nums">
                    {file.exists ? (
                      <>
                        <Check
                          className="size-3.5 text-[var(--success)]"
                          strokeWidth={1.85}
                        />
                        <span className="text-[var(--fg-muted)]">
                          {t("settings.about.fileLoaded")}
                        </span>
                      </>
                    ) : (
                      <span className="text-[var(--fg-subtle)]">
                        {t("settings.about.fileDefault")}
                      </span>
                    )}
                  </span>
                </div>
              ))}

              {/* Grouped Diagnostics by File */}
              {visibleGroups.map((group) => (
                <div
                  key={`${group.layer}-${group.filePath}`}
                  className="border-t border-[var(--border)] py-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge
                        variant="default"
                        className="border border-[var(--border)]"
                      >
                        {translateConfigLayer(t, group.layer)}
                      </Badge>
                      <Tooltip content={group.filePath}>
                        <span className="min-w-0 break-all font-mono text-[11.5px] font-medium text-[var(--fg-muted)]">
                          {compactHomePath(group.filePath)}
                        </span>
                      </Tooltip>
                    </div>
                    <Badge variant="muted" className="tabular-nums">
                      {t("settings.about.groupIssueCount", {
                        count: group.issues.length,
                      })}
                    </Badge>
                  </div>

                  {group.issues.map((issue, idx) => {
                    const categoryMeta = translateDiagnosticCategory(
                      t,
                      issue.category ?? "invalid",
                    );
                    const copy = translateDiagnosticCopy(t, issue);
                    return (
                      <div
                        key={`${group.filePath}-${issue.key}-${idx}`}
                        className="flex items-start gap-2.5 px-4 py-2"
                      >
                        <AlertTriangle
                          className={cn(
                            "mt-0.5 size-3.5 shrink-0",
                            issue.severity === "error"
                              ? "text-[var(--danger)]"
                              : "text-[var(--warning)]",
                          )}
                          strokeWidth={1.5}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="break-all font-mono text-[11.5px] font-medium text-[var(--fg)]">
                              {issue.key}
                            </span>
                            <Badge variant={categoryMeta.variant}>
                              {categoryMeta.label}
                            </Badge>
                          </div>
                          <div className="mt-1 break-words text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
                            {copy.reason}
                          </div>
                          <div className="mt-0.5 break-words text-[11px] leading-[16px] text-[var(--fg-subtle)]">
                            {copy.fix}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </>
          )}
        </div>
      </section>

      {/* Card 3: Local Data & Config Directories */}
      <section data-setting-id="about.paths">
        <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.about.pathsSection")}
        </div>
        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {directoryRows.map((row) => (
            <div
              key={row.id}
              className="flex items-center justify-between gap-4 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--fg)]">
                  {row.label}
                </div>
                <Tooltip content={row.path}>
                  <div className="mt-0.5 truncate font-mono text-[11.5px] text-[var(--fg-subtle)]">
                    {compactHomePath(row.path)}
                  </div>
                </Tooltip>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <IconButton
                  small
                  label={t("sidebar.copyPath")}
                  onClick={() => copyTextWithToast(row.path)}
                >
                  <Copy className="size-3.5" strokeWidth={1.5} />
                </IconButton>
                <OpenInControl
                  targetPath={row.revealTarget}
                  targetKind={/\.[a-z0-9]+$/i.test(row.revealTarget) ? "file" : "project"}
                  variant="icon"
                  showCopyPath={false}
                />
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Card 4: Low-Key Runtime Diagnostics & Performance HUD */}
      <section data-setting-id="about.diagnostics">
        <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.about.diagnosticsSection")}
        </div>
        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("settings.about.perfHudLabel")}
              </div>
              <div className="mt-0.5 text-[12px] leading-[18px] text-[var(--fg-muted)]">
                {t("settings.about.perfHudHint", {
                  shortcut: formatKeybindingDisplay(PERF_TOGGLE_SHORTCUT),
                })}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={connectionState !== "connected" || copyingSnapshot}
                onClick={() => void handleCopyPerfSnapshot()}
              >
                {t("perf.copySnapshot")}
              </Button>
              <Switch
                checked={perfEnabled}
                onCheckedChange={(checked) =>
                  void updatePerfConfig({ enabled: checked })
                }
                aria-label={t("settings.about.perfHudLabel")}
              />
            </div>
          </div>
          <SettingsRow
            title={t("settings.about.debugLogLabel")}
            hint={
              debugLogEnabled
                ? t("settings.about.debugLogOnHint")
                : t("settings.about.debugLogHint")
            }
          >
            {(debugLogEnabled || debugLogCount > 0) && (
              <Button
                variant="secondary"
                size="sm"
                disabled={connectionState !== "connected"}
                onClick={() => void handleCopyDebugLog()}
              >
                {t("settings.about.debugLogCopy")}
              </Button>
            )}
            <Switch
              checked={debugLogEnabled}
              disabled={connectionState !== "connected"}
              onCheckedChange={(checked) => {
                void useDebugLogStore
                  .getState()
                  .setEnabled(checked)
                  .catch((err: unknown) => toast.error(formatUserError(err, t)));
              }}
              aria-label={t("settings.about.debugLogLabel")}
            />
          </SettingsRow>
        </div>
      </section>

      <ConfirmDialog
        open={fixPreview !== null}
        title={t("settings.about.fixDialog.title")}
        description={t("settings.about.fixDialog.description", {
          count: fixPreview?.actionCount ?? 0,
        })}
        confirmLabel={t("settings.about.fixDialog.confirm")}
        cancelLabel={t("common.cancel")}
        confirmVariant="primary"
        busy={fixApplying}
        onConfirm={() => void handleConfirmFix()}
        onCancel={() => {
          if (!fixApplying) {
            setFixPreview(null);
          }
        }}
      >
        {fixPreview && (
          <div className="mt-3 max-h-[42vh] space-y-2 overflow-y-auto pr-0.5">
            {fixPreview.files.map((filePlan) => (
              <div
                key={filePlan.filePath}
                className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] p-2.5"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant="default"
                    className="border border-[var(--border)]"
                  >
                    {translateConfigLayer(t, filePlan.layer)}
                  </Badge>
                  <span className="min-w-0 break-all font-mono text-[11px] font-medium text-[var(--fg)]">
                    {compactHomePath(filePlan.filePath)}
                  </span>
                </div>

                <div className="mt-1.5 space-y-1.5">
                  {filePlan.actions.map((act) => (
                    <div
                      key={`${filePlan.filePath}-${act.key}`}
                      className="text-[11.5px] leading-[16px]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="break-all font-mono text-[11px] font-medium text-[var(--fg)]">
                          {act.key}
                        </span>
                        <span className="text-[var(--fg-muted)]">
                          —{" "}
                          {act.kind === "moved" && act.replacementKey
                            ? t("settings.about.fixDialog.actionMove", {
                                target: act.replacementKey,
                              })
                            : t("settings.about.fixDialog.actionRemove")}
                        </span>
                      </div>
                      {act.preservedComments &&
                        act.preservedComments.length > 0 && (
                          <div className="mt-0.5 break-words text-[10.5px] text-[var(--fg-subtle)]">
                            {t("settings.about.fixDialog.preservedComment", {
                              comment: act.preservedComments.join("; "),
                            })}
                          </div>
                        )}
                    </div>
                  ))}
                </div>

                <div className="mt-2 break-all font-mono text-[10.5px] text-[var(--fg-subtle)]">
                  {t("settings.about.fixDialog.backupHint", {
                    path: compactHomePath(filePlan.filePath),
                  })}
                </div>
              </div>
            ))}

            {previewRemainingCount > 0 && (
              <div className="text-[11px] leading-[16px] text-[var(--fg-subtle)]">
                {t("settings.about.fixDialog.remainingHint", {
                  count: previewRemainingCount,
                })}
              </div>
            )}
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
