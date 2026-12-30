import { formatTokenCount } from "@mira/ui-api";
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  FlaskConical,
  GitPullRequest,
  PackageCheck,
  Play,
  Square,
  Sun,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { useSubViewEscape } from "../../lib/use-subview-escape.ts";
import {
  type AutomationRunView,
  type AutomationSourceView,
  type AutomationTriggerView,
  type AutomationView,
  useAutomationsStore,
} from "../../store/automations-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";
import { AutomationActionSection } from "./AutomationActionSection.tsx";
import { AutomationPolicySection } from "./AutomationPolicySection.tsx";
import { AutomationRunHistoryView } from "./AutomationRunHistoryView.tsx";
import { AutomationTriggerSection } from "./AutomationTriggerSection.tsx";
import {
  type AutomationFormState,
  buildAutomationSavePayload,
  buildTriggerFromForm,
  createBlankFormState,
  createFormStateFromRecord,
  createFormStateFromTemplate,
  serializeFormForDirtyCheck,
} from "./automation-form-state.ts";
import {
  AUTOMATION_TEMPLATES,
  type AutomationTemplate,
  describeActionBadge,
  describePluginOwner,
  extractDefaultSourceConfig,
  extractRawAutomationRunError,
  formatAutomationRunError,
  resolveSourceDisplayTitle,
  type TemplateIconKind,
} from "./automation-helpers.ts";
import { formatUserError } from "../../lib/humanize-error.ts";

export type AutomationDetailTab = "config" | "history";

export interface AutomationDetailViewProps {
  readonly editing: AutomationView | null;
  readonly initialTemplate: AutomationTemplate | null;
  readonly duplicateFrom: AutomationView | null;
  readonly initialTab?: AutomationDetailTab;
  readonly lockedScope:
    | { readonly kind: "global" }
    | { readonly kind: "project"; readonly cwd: string };
  readonly sources: readonly AutomationSourceView[];
  readonly runs: readonly AutomationRunView[];
  readonly isRunningNow: boolean;
  readonly onBack: () => void;
  readonly onSaved: () => void;
  readonly onRunNow: (auto: AutomationView) => void;
  readonly onCancelRun: (runId: string) => void;
  readonly onRefreshRuns: (automationId: string) => void;
  readonly onResetSeen: (automationId: string, key?: string) => Promise<number>;
  readonly onRequestDelete: (auto: AutomationView) => void;
  readonly onJumpToSession: (sessionId: string) => void;
}

export function TemplateGlyph({
  kind,
  className,
}: {
  readonly kind: TemplateIconKind;
  readonly className?: string;
}) {
  if (kind === "github") {
    return <GitPullRequest className={className} strokeWidth={1.5} />;
  }
  if (kind === "briefing") {
    return <Sun className={className} strokeWidth={1.5} />;
  }
  if (kind === "tests") {
    return <FlaskConical className={className} strokeWidth={1.5} />;
  }
  return <PackageCheck className={className} strokeWidth={1.5} />;
}

export function AutomationDetailView({
  editing,
  initialTemplate,
  duplicateFrom,
  initialTab = "config",
  lockedScope,
  sources,
  runs,
  isRunningNow,
  onBack,
  onSaved,
  onRunNow,
  onCancelRun,
  onRefreshRuns,
  onResetSeen,
  onRequestDelete,
  onJumpToSession,
}: AutomationDetailViewProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const plugins = useSessionStore((s) => s.plugins);
  const saveAutomation = useAutomationsStore((s) => s.saveAutomation);
  const toggleEnabled = useAutomationsStore((s) => s.toggleEnabled);
  const runNow = useAutomationsStore((s) => s.runNow);
  const budget = useAutomationsStore((s) => s.budget);
  const canCreate = useCommandAllowed("automation.create");
  const canUpdate = useCommandAllowed("automation.update");
  const canRemove = useCommandAllowed("automation.remove");
  const canRun = useCommandAllowed("automation.run");
  const canCancel = useCommandAllowed("automation.cancel");
  const canEnable = useCommandAllowed("automation.enable");
  const canDisable = useCommandAllowed("automation.disable");
  const canToggle = canEnable && canDisable;
  const canSave = editing ? canUpdate : canCreate;

  const editingBudgetUsed = useMemo(() => {
    if (!editing) return 0;
    return budget?.automations.find((item) => item.id === editing.id)?.used ?? 0;
  }, [budget, editing]);
  const editingDailyLimit =
    typeof editing?.policy.maxTokensPerDay === "number"
      ? editing.policy.maxTokensPerDay
      : undefined;

  const [tab, setTab] = useState<AutomationDetailTab>(editing ? initialTab : "config");
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(
    initialTemplate?.id ?? null,
  );
  const [form, setForm] = useState<AutomationFormState>(() => createBlankFormState());
  const initialFingerprintRef = useRef<string>(serializeFormForDirtyCheck(createBlankFormState()));

  const [nextRunsPreview, setNextRunsPreview] = useState<{
    readonly valid: boolean;
    readonly nextRuns: readonly number[];
    readonly error?: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<AutomationRunView | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [pendingCommandApproval, setPendingCommandApproval] = useState<{
    readonly payload: Record<string, unknown>;
    readonly approvalRequestId: string;
    readonly cwd: string;
    readonly realPath: string;
    readonly args: readonly string[];
    readonly sha256: string;
    readonly allowNetwork: boolean;
    readonly preview: string;
    readonly previewTruncated: boolean;
  } | null>(null);
  const [confirmingCommandApproval, setConfirmingCommandApproval] = useState(false);

  const patchForm = useCallback((patch: Partial<AutomationFormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
  }, []);

  const isDirty = useMemo(
    () => serializeFormForDirtyCheck(form) !== initialFingerprintRef.current,
    [form],
  );

  const handleRequestBack = useCallback(() => {
    if (isDirty) {
      setDiscardConfirmOpen(true);
    } else {
      onBack();
    }
  }, [isDirty, onBack]);

  useSubViewEscape(handleRequestBack, !discardConfirmOpen && !pendingCommandApproval);

  useEffect(() => {
    setErrorText(null);
    setDryRunResult(null);
    setDiscardConfirmOpen(false);
    setTab(editing ? initialTab : "config");

    let initial: AutomationFormState;
    const seedRecord = editing ?? duplicateFrom;
    if (seedRecord) {
      setActiveTemplateId(null);
      initial = createFormStateFromRecord(seedRecord, duplicateFrom, t);
    } else if (initialTemplate) {
      setActiveTemplateId(initialTemplate.id);
      initial = createFormStateFromTemplate(initialTemplate, t);
    } else {
      setActiveTemplateId(null);
      initial = createBlankFormState();
    }
    setForm(initial);
    initialFingerprintRef.current = serializeFormForDirtyCheck(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.id, initialTemplate?.id, duplicateFrom?.id, initialTab]);

  useEffect(() => {
    if (editing) {
      setForm((prev) => (prev.enabled === editing.enabled ? prev : { ...prev, enabled: editing.enabled }));
    }
  }, [editing?.enabled, editing]);

  const builtTrigger = useMemo(() => buildTriggerFromForm(form), [form]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    if (builtTrigger.kind === "manual" || builtTrigger.kind === "event") {
      setNextRunsPreview(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void getCoreClient()
        .query<
          { trigger: AutomationTriggerView; count: number },
          { valid: boolean; nextRuns: number[]; error?: string }
        >({
          name: "automation.previewTrigger",
          params: { trigger: builtTrigger, count: 3 },
        })
        .then((res) => {
          if (!cancelled) setNextRunsPreview(res);
        })
        .catch(() => {
          if (!cancelled) setNextRunsPreview(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connectionState, builtTrigger]);

  const selectedSourceObj = useMemo(
    () => sources.find((s) => s.id === form.sourceId) ?? null,
    [sources, form.sourceId],
  );

  const handleSelectSource = (nextId: string) => {
    setDryRunResult(null);
    if (!nextId) {
      patchForm({ sourceId: "", sourceConfigJson: "{}" });
      return;
    }
    const found = sources.find((s) => s.id === nextId);
    const defaults = found ? extractDefaultSourceConfig(found.configSchema) : {};
    patchForm({ sourceId: nextId, sourceConfigJson: JSON.stringify(defaults, null, 2) });
  };

  const handleApplyTemplate = (tpl: AutomationTemplate) => {
    setActiveTemplateId(tpl.id);
    setErrorText(null);
    setForm(createFormStateFromTemplate(tpl, t));
  };

  const handleHeaderEnableChange = (checked: boolean) => {
    patchForm({ enabled: checked });
    if (editing) {
      void toggleEnabled(editing.id, checked);
    }
  };

  const handleDryRun = async () => {
    if (!editing) return;
    setDryRunning(true);
    setErrorText(null);
    try {
      const res = await runNow(editing.id, { dryRun: true });
      setDryRunResult(res);
    } catch (err) {
      setErrorText(formatUserError(err, t));
    } finally {
      setDryRunning(false);
    }
  };

  const commitSave = async (payload: Record<string, unknown>) => {
    setSaving(true);
    try {
      const saved = await saveAutomation(payload, editing?.id);
      initialFingerprintRef.current = serializeFormForDirtyCheck(form);
      toast.success(
        editing
          ? t("automations.toast.saved", { name: saved.name })
          : t("automations.toast.created", { name: saved.name }),
      );
      onSaved();
    } catch (err) {
      setErrorText(formatUserError(err, t));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    setErrorText(null);
    const built = buildAutomationSavePayload(form, builtTrigger, lockedScope, editing, t);
    if (!built.ok) {
      setErrorText(built.error);
      return;
    }
    const payload = built.payload;
    const nextSource = payload.source as
      | { id?: string; config?: Record<string, unknown> }
      | undefined;
    const nextScope = payload.scope as { kind?: string; cwd?: string } | undefined;
    const needsCommandApproval =
      nextSource?.id === "command" &&
      (!editing ||
        editing.source?.id !== "command" ||
        JSON.stringify(nextSource.config ?? {}) !== JSON.stringify(editing.source?.config ?? {}) ||
        (nextScope?.kind === "project" ? nextScope.cwd : undefined) !==
          (editing.scope.kind === "project" ? editing.scope.cwd : undefined));

    if (needsCommandApproval && nextSource) {
      setSaving(true);
      try {
        const approval = await getCoreClient().dispatch<
          {
            sourceConfig: Record<string, unknown>;
            cwd?: string;
            scope?: { kind?: string; cwd?: string };
          },
          {
            approvalRequestId: string;
            cwd: string;
            realPath: string;
            preview: string;
            previewTruncated: boolean;
            config: {
              args: string[];
              sha256: string;
              allowNetwork: boolean;
            };
          }
        >({
          name: "automation.requestCommandApproval",
          payload: {
            sourceConfig: nextSource.config ?? {},
            ...(nextScope?.kind === "project" && nextScope.cwd ? { cwd: nextScope.cwd } : {}),
            ...(nextScope ? { scope: nextScope } : {}),
          },
        });
        setPendingCommandApproval({
          payload,
          approvalRequestId: approval.approvalRequestId,
          cwd: approval.cwd,
          realPath: approval.realPath,
          args: approval.config.args,
          sha256: approval.config.sha256,
          allowNetwork: approval.config.allowNetwork,
          preview: approval.preview,
          previewTruncated: approval.previewTruncated,
        });
      } catch (err) {
        setErrorText(formatUserError(err, t));
      } finally {
        setSaving(false);
      }
      return;
    }

    await commitSave(payload);
  };

  const variableTokens = useMemo(
    () => [
      "{{today}}",
      "{{automation.name}}",
      "{{lastRun.finishedAt}}",
      ...(form.sourceId === "command"
        ? ["{{item.title}}", "{{item.key}}", "{{item.url}}", "{{item.data}}"]
        : form.sourceId
          ? ["{{item.title}}", "{{item.key}}", "{{item.url}}", "{{item.data.number}}"]
          : []),
    ],
    [form.sourceId],
  );

  const activeRunningRunId = editing?.lastRun?.status === "running" ? editing.lastRun.id : null;
  const lastRunErrorSummary =
    editing && !isRunningNow ? formatAutomationRunError(editing.lastRun, t) : null;
  const lastRunRawError = editing
    ? extractRawAutomationRunError(editing.lastRun, lastRunErrorSummary)
    : null;
  const [lastErrorDetailsOpen, setLastErrorDetailsOpen] = useState(false);

  useEffect(() => {
    setLastErrorDetailsOpen(false);
  }, [editing?.id, editing?.lastRun?.id]);

  return (
    <div className="ui-fade-in space-y-4">
      {/* Top Breadcrumb & Single Primary Action (stable slot avoids shift on tab switch) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={handleRequestBack}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[12.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <ArrowLeft className="size-3.5" strokeWidth={1.5} />
            <span>{t("automations.backToList")}</span>
          </button>
          <span className="text-[var(--border-strong)]">/</span>
          <h3 className="truncate text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
            {editing ? editing.name : t("automations.editor.createTitle")}
          </h3>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {editing &&
            (isRunningNow && activeRunningRunId ? (
              canCancel && (
                <Button variant="secondary" size="sm" onClick={() => onCancelRun(activeRunningRunId)}>
                  <Square className="size-3" strokeWidth={1.5} />
                  <span>{t("automations.quick.cancelRun")}</span>
                </Button>
              )
            ) : (
              canRun && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={isRunningNow}
                  onClick={() => onRunNow(editing)}
                >
                  <Play className="size-3.5" strokeWidth={1.5} />
                  <span>{t("automations.runNow")}</span>
                </Button>
              )
            ))}

          {canToggle && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-[12px] text-[var(--fg-muted)] select-none">
              <span>{t("automations.editor.enabled")}</span>
              <Switch checked={form.enabled} onCheckedChange={handleHeaderEnableChange} />
            </label>
          )}

          {canSave && (
            <Button
              variant="primary"
              size="sm"
              disabled={tab !== "config" || saving || connectionState !== "connected"}
              aria-hidden={tab !== "config" ? true : undefined}
              tabIndex={tab !== "config" ? -1 : undefined}
              onClick={() => void handleSave()}
              className={cn(
                "transition-opacity duration-[120ms]",
                tab !== "config" && "invisible pointer-events-none opacity-0",
              )}
            >
              <span>
                {saving
                  ? t("common.saving")
                  : editing
                    ? t("common.save")
                    : t("automations.editor.createConfirm")}
              </span>
            </Button>
          )}
        </div>
      </div>

      {editing && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[var(--fg-subtle)]">
          {editing.source && (
            <span>
              {t("automations.meta.source", {
                name: [
                  resolveSourceDisplayTitle(editing.source.id, sources, t),
                  describePluginOwner(editing.sourcePluginId, plugins, t),
                ]
                  .filter(Boolean)
                  .join(" · "),
              })}
            </span>
          )}
          <span>
            {t("automations.meta.action", {
              name: [
                describeActionBadge(editing.action, t),
                describePluginOwner(editing.actionPluginId, plugins, t),
              ]
                .filter(Boolean)
                .join(" · "),
            })}
          </span>
          <span className="tabular-nums">
            {t("automations.activeSessions", {
              active: editing.activeSessions,
              max: editing.maxActiveSessions,
            })}
          </span>
        </p>
      )}

      {editing && lastRunErrorSummary && (
        <div
          role="alert"
          className="ui-fade-in rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_6%,var(--surface-raised))] px-3.5 py-2.5 text-[12px]"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertCircle
                className="mt-0.5 size-3.5 shrink-0 text-[var(--danger)]"
                strokeWidth={1.5}
              />
              <p className="min-w-0 flex-1 break-words leading-[1.45] text-[var(--danger)]">
                {lastRunErrorSummary}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {lastRunRawError && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-[var(--fg-muted)]"
                  aria-expanded={lastErrorDetailsOpen}
                  onClick={() => setLastErrorDetailsOpen((v) => !v)}
                >
                  <ChevronRight
                    className={cn(
                      "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                      lastErrorDetailsOpen && "rotate-90",
                    )}
                    strokeWidth={1.5}
                  />
                  <span>
                    {lastErrorDetailsOpen ? t("humanError.hideDetails") : t("humanError.details")}
                  </span>
                </Button>
              )}
              {tab === "config" && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setTab("history");
                    onRefreshRuns(editing.id);
                  }}
                >
                  {t("automations.history.title")}
                </Button>
              )}
            </div>
          </div>

          {lastRunRawError && (
            <div
              aria-hidden={!lastErrorDetailsOpen}
              className={cn(
                "grid transition-[grid-template-rows,opacity] duration-[160ms] ease-[var(--ease)]",
                lastErrorDetailsOpen
                  ? "mt-2 grid-rows-[1fr] opacity-100"
                  : "pointer-events-none grid-rows-[0fr] opacity-0 invisible",
              )}
            >
              <div className="overflow-hidden">
                <pre className="max-h-40 overflow-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-2 font-mono text-[11px] leading-[1.5] whitespace-pre-wrap break-all text-[var(--fg-muted)]">
                  {lastRunRawError}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Underline Tabs when inspecting an existing automation */}
      {editing && (
        <div className="flex h-[34px] items-center justify-between gap-4 border-b border-[var(--border)]">
          <div className="flex h-full items-center gap-5">
            {canUpdate && (
              <button
                type="button"
                onClick={() => setTab("config")}
                className={cn(
                  "relative flex h-full cursor-pointer items-center text-[12.5px] transition-colors duration-[120ms]",
                  tab === "config"
                    ? "font-medium text-[var(--fg)]"
                    : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
                )}
              >
                <span>{t("automations.detailTabs.config")}</span>
                {tab === "config" && (
                  <span className="absolute inset-x-0 bottom-0 h-[1.5px] bg-[var(--fg)]" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setTab("history");
                onRefreshRuns(editing.id);
              }}
              className={cn(
                "relative flex h-full cursor-pointer items-center gap-1.5 text-[12.5px] transition-colors duration-[120ms]",
                tab === "history"
                  ? "font-medium text-[var(--fg)]"
                  : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
              )}
            >
              <span>{t("automations.history.title")}</span>
              {runs.length > 0 && (
                <span className="font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
                  {runs.length}
                </span>
              )}
              {tab === "history" && (
                <span className="absolute inset-x-0 bottom-0 h-[1.5px] bg-[var(--fg)]" />
              )}
            </button>
          </div>
          <span className="truncate text-[11.5px] tabular-nums text-[var(--fg-muted)]">
            {editingDailyLimit !== undefined
              ? t("automations.budgetTodayWithLimit", {
                  used: formatTokenCount(editingBudgetUsed),
                  limit: formatTokenCount(editingDailyLimit),
                })
              : t("automations.budgetTodayUnlimited", {
                  used: formatTokenCount(editingBudgetUsed),
                })}
          </span>
        </div>
      )}

      {editing?.enabled && editing.state.pausedReason === "budget" && (
        <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--warning)_25%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]">
          {t("automations.pausedBudgetHint")}
        </div>
      )}

      {editing && !editing.enabled && editing.state.pausedReason === "autopilot" && (
        <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--fg-muted)]">
          {t("automations.pausedAutopilotHint")}
        </div>
      )}

      {editing && tab === "history" ? (
        <AutomationRunHistoryView
          automation={editing}
          runs={runs}
          isRunningNow={isRunningNow}
          onRefresh={() => onRefreshRuns(editing.id)}
          onRunNow={() => onRunNow(editing)}
          onCancelRun={onCancelRun}
          onResetSeen={(key) => onResetSeen(editing.id, key)}
          onJumpToSession={onJumpToSession}
        />
      ) : (
        <div className="space-y-4">
          {errorText && (
            <div
              role="alert"
              className="ui-fade-in rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3.5 py-2 text-[12px] text-[var(--danger)]"
            >
              {errorText}
            </div>
          )}

          {!editing && !duplicateFrom && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("automations.editor.quickFillLabel")}
              </span>
              {AUTOMATION_TEMPLATES.map((tpl) => {
                const selected = activeTemplateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => handleApplyTemplate(tpl)}
                    className={cn(
                      "inline-flex h-[26px] cursor-pointer items-center gap-1.5 rounded-[7px] border px-2.5 text-[11.5px] transition-colors duration-[120ms]",
                      selected
                        ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_10%,transparent)] font-medium text-[var(--fg)]"
                        : "border-[var(--border)] bg-[var(--surface-raised)] text-[var(--fg-muted)] shadow-[var(--shadow-control)] hover:border-[var(--border-strong)] hover:text-[var(--fg)]",
                    )}
                  >
                    <span style={{ color: tpl.toneVar }} className="inline-flex">
                      <TemplateGlyph kind={tpl.iconKind} className="size-3.5" />
                    </span>
                    <span>{t(tpl.defaultNameKey)}</span>
                  </button>
                );
              })}
            </div>
          )}

          <section className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-4 shadow-[var(--shadow-card)]">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--fg-muted)]">
                  {t("automations.editor.name")}
                </span>
                <Input
                  value={form.name}
                  onChange={(e) => patchForm({ name: e.target.value })}
                  placeholder={t("automations.editor.namePlaceholder")}
                  className="w-full"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--fg-muted)]">
                  {t("automations.editor.description")}
                </span>
                <Input
                  value={form.description}
                  onChange={(e) => patchForm({ description: e.target.value })}
                  placeholder={t("automations.editor.descriptionPlaceholder")}
                  className="w-full"
                />
              </label>
            </div>
          </section>

          <AutomationTriggerSection
            form={form}
            patchForm={patchForm}
            builtTrigger={builtTrigger}
            nextRunsPreview={nextRunsPreview}
            sources={sources}
            selectedSourceObj={selectedSourceObj}
            onSelectSource={handleSelectSource}
            canDryRun={Boolean(editing)}
            dryRunning={dryRunning}
            dryRunResult={dryRunResult}
            onDryRun={() => void handleDryRun()}
          />

          <AutomationActionSection
            form={form}
            patchForm={patchForm}
            variableTokens={variableTokens}
          />

          <AutomationPolicySection form={form} patchForm={patchForm} />

          {/* Bottom Bar: Delete on left when editing, quiet Cancel on right */}
          <div className="flex items-center justify-between pt-1">
            <div>
              {editing && canRemove && (
                <Button variant="danger" size="sm" onClick={() => onRequestDelete(editing)}>
                  <Trash2 className="size-3.5" strokeWidth={1.5} />
                  <span>{t("common.delete")}</span>
                </Button>
              )}
            </div>
            <Button variant="ghost" size="sm" onClick={handleRequestBack}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={discardConfirmOpen}
        title={t("automations.editor.discardTitle")}
        description={t("automations.editor.discardDesc")}
        confirmLabel={t("automations.editor.discardConfirm")}
        cancelLabel={t("automations.editor.discardCancel")}
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          onBack();
        }}
        onCancel={() => setDiscardConfirmOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(pendingCommandApproval)}
        title={t("automations.editor.commandApprovalTitle")}
        description={
          pendingCommandApproval
            ? t("automations.editor.commandApprovalDesc", {
                network: pendingCommandApproval.allowNetwork
                  ? t("automations.editor.commandApprovalNetworkOn")
                  : t("automations.editor.commandApprovalNetworkOff"),
              })
            : ""
        }
        confirmLabel={t("automations.editor.commandApprovalConfirm")}
        cancelLabel={t("common.cancel")}
        busy={confirmingCommandApproval}
        onConfirm={() => {
          const pending = pendingCommandApproval;
          if (!pending) return;
          setConfirmingCommandApproval(true);
          void (async () => {
            try {
              await getCoreClient().dispatch<{ approvalRequestId: string }, { status: string }>({
                name: "automation.confirmCommandApproval",
                payload: { approvalRequestId: pending.approvalRequestId },
              });
              setPendingCommandApproval(null);
              await commitSave({
                ...pending.payload,
                approvalRequestId: pending.approvalRequestId,
              });
            } catch (err) {
              setPendingCommandApproval(null);
              setErrorText(formatUserError(err, t));
            } finally {
              setConfirmingCommandApproval(false);
            }
          })();
        }}
        onCancel={() => setPendingCommandApproval(null)}
      >
        {pendingCommandApproval ? (
          <div className="space-y-2 text-[12px] text-[var(--fg)]">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt className="text-[var(--fg-muted)]">{t("automations.editor.commandApprovalPath")}</dt>
              <dd className="break-all font-mono">{pendingCommandApproval.realPath}</dd>
              <dt className="text-[var(--fg-muted)]">{t("automations.editor.commandApprovalSha256")}</dt>
              <dd className="break-all font-mono">{pendingCommandApproval.sha256}</dd>
              <dt className="text-[var(--fg-muted)]">{t("automations.editor.commandApprovalArgs")}</dt>
              <dd className="break-all font-mono">{JSON.stringify(pendingCommandApproval.args)}</dd>
              <dt className="text-[var(--fg-muted)]">{t("automations.editor.commandApprovalCwd")}</dt>
              <dd className="break-all font-mono">{pendingCommandApproval.cwd}</dd>
            </dl>
            <div className="text-[var(--fg-muted)]">{t("automations.editor.commandApprovalPreview")}</div>
            <pre className="max-h-64 overflow-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-2 font-mono text-[12px] leading-[1.6] whitespace-pre-wrap break-all">
              {pendingCommandApproval.preview}
            </pre>
            {pendingCommandApproval.previewTruncated ? (
              <div className="text-[var(--fg-muted)]">
                {t("automations.editor.commandApprovalPreviewTruncated")}
              </div>
            ) : null}
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
