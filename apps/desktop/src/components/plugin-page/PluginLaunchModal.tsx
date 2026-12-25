import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import type { PluginAction, PluginLaunchPromptMode } from "@mira/ui-api";
import { RotateCcw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  formatKeybindingDisplay,
  matchesKeybindingEvent,
} from "../../lib/keybindings.ts";
import { Dialog } from "../ui/dialog.tsx";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { getModelDisplayName, getModelVendorLabel } from "../models/model-display.ts";
import { parseRefString } from "../models/presets.ts";
import { PermissionPicker, type PermissionMode } from "../PermissionPicker.tsx";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { Kbd } from "../ui/tooltip.tsx";

function isPermissionMode(val: unknown): val is PermissionMode {
  return (
    val === "review" ||
    val === "default" ||
    val === "auto" ||
    val === "turbo"
  );
}

export interface PluginLaunchModalProps {
  readonly action: PluginAction | null;
  readonly onClose: () => void;
  readonly onSwitchAction: (next: PluginAction) => void;
  readonly onSubmit: (
    actionId: string,
    payload: Record<string, unknown>,
  ) => void;
}

export function PluginLaunchModal({
  action,
  onClose,
  onSwitchAction,
  onSubmit,
}: PluginLaunchModalProps) {
  const { t } = useTranslation();
  const pendingPermissionMode = useSessionStore((s) => s.pendingPermissionMode);
  const tiers = useSessionStore((s) => s.tiers);
  const leadCandidatesState = useSessionStore((s) => s.leadCandidates);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const quickStartShortcut = useKeybindingsStore(
    (s) => s.bindings.quickStartWork,
  );

  const availableLeadCandidates = useMemo(
    () =>
      (leadCandidatesState?.candidates ?? []).filter(
        (c) => c.available && c.enabled !== false,
      ),
    [leadCandidatesState],
  );

  const leadCandidateNames = useMemo(
    () =>
      availableLeadCandidates.map(
        (c) =>
          c.resolvedModelDisplayName ||
          c.resolvedModel?.id ||
          c.model,
      ),
    [availableLeadCandidates],
  );

  const defaultChatModelName = useMemo(() => {
    const defaultTier = tiers.find((item) => item.tier === "default");
    if (!defaultTier?.available || !defaultTier.model) return null;
    const matched = modelEntries.find(
      (m) =>
        m.id === defaultTier.model?.id &&
        (!defaultTier.model?.provider ||
          m.provider === defaultTier.model.provider),
    );
    if (!matched) return defaultTier.model.id;
    const vendor = getModelVendorLabel(matched, {
      providerLabel: matched.providerLabel,
    });
    return vendor ? `${getModelDisplayName(matched)} · ${vendor}` : getModelDisplayName(matched);
  }, [tiers, modelEntries]);

  const [launchModel, setLaunchModel] = useState<ModelRef | null>(null);
  const [launchThinkingLevel, setLaunchThinkingLevel] =
    useState<ThinkingLevel | null>(null);
  const [launchTeamMode, setLaunchTeamMode] = useState(true);
  const [launchWorktree, setLaunchWorktree] = useState(true);
  const [launchBranch, setLaunchBranch] = useState("");
  const [launchPermission, setLaunchPermission] =
    useState<PermissionMode>("default");
  const [launchPromptMode, setLaunchPromptMode] =
    useState<PluginLaunchPromptMode>("minimal");
  const [launchExtraPrompt, setLaunchExtraPrompt] = useState("");
  const [extraFieldValues, setExtraFieldValues] = useState<
    Record<string, string>
  >({});

  const lastActionRef = useRef<PluginAction | null>(action);
  if (action?.launchOptions) {
    lastActionRef.current = action;
  }
  const effectiveAction = action?.launchOptions
    ? action
    : lastActionRef.current;

  useEffect(() => {
    const opts = action?.launchOptions;
    if (!opts) return;

    // Default to `null` (inherits the configured global/project default lead model)
    // unless a plugin defaultModel or per-issue model was already bound.
    setLaunchModel(
      opts.currentModel?.trim() ? parseRefString(opts.currentModel) : null,
    );
    setLaunchThinkingLevel(
      (opts.currentThinkingLevel as ThinkingLevel | undefined) ?? null,
    );
    setLaunchTeamMode(opts.defaultTeamMode ?? true);
    setLaunchWorktree(opts.defaultWorktree ?? true);
    setLaunchBranch(opts.defaultBranch ?? "");
    const candidatePerm =
      opts.defaultPermissionMode ?? pendingPermissionMode ?? "default";
    setLaunchPermission(
      isPermissionMode(candidatePerm) ? candidatePerm : "default",
    );
    setLaunchPromptMode(opts.defaultPromptMode ?? "minimal");
    setLaunchExtraPrompt("");
    const initExtra: Record<string, string> = {};
    for (const field of opts.extraFields ?? []) {
      const defVal =
        field.defaultValue ?? field.options[0]?.value ?? "";
      if (defVal) initExtra[field.key] = defVal;
    }
    setExtraFieldValues(initExtra);
  }, [action, pendingPermissionMode]);

  const submitLaunch = useCallback(() => {
    if (!action?.launchOptions) return;
    const opts = action.launchOptions;
    onClose();

    const visibleFields = (opts.extraFields ?? []).filter(
      (f) => opts.mode !== "configure" || f.showInConfigure,
    );
    const extraPayload: Record<string, unknown> = {};
    for (const field of visibleFields) {
      const val =
        extraFieldValues[field.key] ??
        field.defaultValue ??
        field.options[0]?.value;
      if (val !== undefined && val !== "") {
        extraPayload[field.key] = val;
      }
    }

    if (opts.mode === "configure") {
      onSubmit(action.id, {
        ...(action.payload ?? {}),
        model: launchModel
          ? {
              provider: launchModel.provider ?? "",
              id: launchModel.id,
            }
          : null,
        ...(launchThinkingLevel ? { thinkingLevel: launchThinkingLevel } : {}),
        ...(opts.defaultTeamMode !== undefined
          ? { teamMode: launchTeamMode }
          : {}),
        ...(!opts.worktreeLocked ? { worktree: launchWorktree } : {}),
        permissionMode: launchPermission,
        operatorInitiated: true,
        ...extraPayload,
      });
      return;
    }

    onSubmit(action.id, {
      ...(action.payload ?? {}),
      ...(launchModel?.provider && launchModel.id
        ? {
            model: {
              provider: launchModel.provider,
              id: launchModel.id,
            },
          }
        : opts.currentModel?.trim()
          ? { model: null }
          : {}),
      ...(launchThinkingLevel ? { thinkingLevel: launchThinkingLevel } : {}),
      ...(opts.defaultTeamMode !== undefined
        ? { teamMode: launchTeamMode }
        : {}),
      worktree: launchWorktree,
      ...(launchWorktree && !opts.hideBranchInput && launchBranch.trim()
        ? { worktreeBranch: launchBranch.trim() }
        : {}),
      permissionMode: launchPermission,
      operatorInitiated: true,
      ...extraPayload,
      ...(opts.defaultPromptMode ? { promptMode: launchPromptMode } : {}),
      ...(launchExtraPrompt.trim()
        ? { extraPrompt: launchExtraPrompt.trim() }
        : {}),
    });
  }, [
    action,
    extraFieldValues,
    launchBranch,
    launchExtraPrompt,
    launchModel,
    launchPermission,
    launchPromptMode,
    launchTeamMode,
    launchThinkingLevel,
    launchWorktree,
    onClose,
    onSubmit,
  ]);

  useEffect(() => {
    if (!action?.launchOptions) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (matchesKeybindingEvent(e, quickStartShortcut)) {
        e.preventDefault();
        e.stopPropagation();
        submitLaunch();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [action, quickStartShortcut, submitLaunch]);

  if (!effectiveAction?.launchOptions) return null;

  const opts = effectiveAction.launchOptions;
  const isConfigureMode = opts.mode === "configure";

  return (
    <Dialog
      open={Boolean(action?.launchOptions)}
      onClose={onClose}
      ariaLabel={
        isConfigureMode
          ? t("pluginApps.configureTitle")
          : t("pluginApps.launchTitle")
      }
      align="top"
      size="auto"
      className="w-[min(452px,calc(100vw-32px))]"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitLaunch();
        }}
        className="flex flex-col"
      >
        <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-4">
          <h2 className="truncate text-[14px] font-medium leading-5 tracking-[-0.01em] text-[var(--fg)]">
            {isConfigureMode
              ? t("pluginApps.configureTitle")
              : t("pluginApps.launchTitle")}
          </h2>
          <IconButton
            small
            label={t("common.close")}
            shortcut="Esc"
            onClick={onClose}
          >
            <X className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </header>

        <div className="space-y-3 px-4 py-3.5">
          {opts.title && (
            <p className="truncate text-[12.5px] font-medium text-[var(--fg-muted)]">
              {opts.title}
            </p>
          )}

          {opts.defaultTeamMode !== undefined && (
            <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface)]/55 px-3 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[var(--fg)]">
                    {t("pluginApps.launchTeamMode")}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
                    {t("pluginApps.launchTeamModeHint")}
                  </div>
                </div>
                <Switch
                  checked={launchTeamMode}
                  onCheckedChange={setLaunchTeamMode}
                />
              </div>
            </div>
          )}

          {/* Lead Session ModelPicker + ThinkingEffortPicker */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-[var(--fg-muted)]">
                {t("pluginApps.launchLeadModel")}
              </span>
              {launchTeamMode && (
                <span className="text-[11px] text-[var(--fg-subtle)]">
                  {t("pluginApps.subagentRoutedByLeadHint")}
                </span>
              )}
            </div>
            <UnifiedModelEffortControl
              fullWidth
              align="start"
              placeholder={
                availableLeadCandidates.length >= 2
                  ? t("pluginApps.launchModelAutoCandidates", {
                      count: availableLeadCandidates.length,
                    })
                  : leadCandidateNames.length === 1
                    ? t("pluginApps.launchModelFollowDefaultNamed", {
                        model: leadCandidateNames[0],
                      })
                    : defaultChatModelName
                      ? t("pluginApps.launchModelFollowDefaultNamed", {
                          model: defaultChatModelName,
                        })
                      : t("pluginApps.launchModelFollowDefault")
              }
              autoSubtitle={
                availableLeadCandidates.length >= 2
                  ? t("pluginApps.launchModelAutoCandidatesSub", {
                      models: leadCandidateNames.slice(0, 3).join(" / "),
                    })
                  : undefined
              }
              leadCandidates={availableLeadCandidates}
              restrictToCandidates={availableLeadCandidates.length > 0}
              value={launchModel}
              effortValue={launchThinkingLevel}
              onModelChange={(ref, lvl) => {
                setLaunchModel(ref);
                setLaunchThinkingLevel(lvl ?? null);
              }}
              onEffortChange={setLaunchThinkingLevel}
            />
          </div>

          {/* Isolated Worktree Switch + Branch Input */}
          <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface)]/55 px-3 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
                  <span>{t("pluginApps.launchWorktree")}</span>
                  {opts.activeWorktreeBranch && (
                    <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface-raised)] px-1.5 font-mono text-[10.5px] font-normal text-[var(--fg-muted)]">
                      ⑂ {opts.activeWorktreeBranch}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-[11px] leading-4 text-[var(--fg-subtle)]">
                  {isConfigureMode && opts.worktreeLocked
                    ? t("pluginApps.configureWorktreeLockedHint")
                    : t("pluginApps.launchWorktreeHint")}
                </div>
              </div>
              <Switch
                checked={launchWorktree}
                disabled={Boolean(isConfigureMode && opts.worktreeLocked)}
                onCheckedChange={setLaunchWorktree}
              />
            </div>
            {!isConfigureMode && !opts.hideBranchInput && (
              <div className="ui-disclosure" data-open={launchWorktree}>
                <div className="ui-disclosure-inner">
                  <div className="pt-2">
                    <input
                      type="text"
                      tabIndex={launchWorktree ? 0 : -1}
                      value={launchBranch}
                      onChange={(e) => setLaunchBranch(e.target.value)}
                      placeholder={t("pluginApps.launchBranchPlaceholder")}
                      className="ui-input h-7 w-full font-mono text-[12px]"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Unified Global PermissionPicker */}
          <div className="space-y-1">
            <span className="block text-[12px] font-medium text-[var(--fg-muted)]">
              {t("pluginApps.launchPermission")}
            </span>
            <PermissionPicker
              triggerVariant="select"
              fullWidth
              side="bottom"
              align="start"
              value={launchPermission}
              onChange={setLaunchPermission}
            />
          </div>

          {/* Plugin-declared declarative select fields (e.g. delivery target) */}
          {(opts.extraFields ?? [])
            .filter((field) => !isConfigureMode || field.showInConfigure)
            .map((field) => {
              const currentVal =
                extraFieldValues[field.key] ??
                field.defaultValue ??
                field.options[0]?.value ??
                "";
              return (
                <div key={field.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-[var(--fg-muted)]">
                      {field.label}
                    </span>
                    {field.hint && (
                      <span className="truncate text-[11px] text-[var(--fg-subtle)]">
                        {field.hint}
                      </span>
                    )}
                  </div>
                  <Select
                    value={currentVal}
                    onValueChange={(val) =>
                      setExtraFieldValues((prev) => ({
                        ...prev,
                        [field.key]: val,
                      }))
                    }
                    options={field.options.map((opt) => ({
                      value: opt.value,
                      label: opt.label,
                    }))}
                  />
                </div>
              );
            })}

          {!isConfigureMode && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="block text-[12px] font-medium text-[var(--fg-muted)]">
                  {opts.defaultPromptMode
                    ? t("pluginApps.launchPrompt")
                    : t("pluginApps.launchExtraPrompt")}
                </label>
                {opts.defaultPromptMode && (
                  <SegmentedControl<PluginLaunchPromptMode>
                    size="sm"
                    ariaLabel={t("pluginApps.launchPrompt")}
                    value={launchPromptMode}
                    onValueChange={setLaunchPromptMode}
                    options={[
                      {
                        value: "minimal",
                        label: opts.minimalPromptLabel
                          ? t("pluginApps.promptModeMinimalCode", {
                              code: opts.minimalPromptLabel,
                            })
                          : t("pluginApps.promptModeMinimal"),
                      },
                      {
                        value: "full",
                        label: t("pluginApps.promptModeFull"),
                      },
                    ]}
                  />
                )}
              </div>
              <textarea
                rows={2}
                value={launchExtraPrompt}
                onChange={(e) => setLaunchExtraPrompt(e.target.value)}
                placeholder={
                  opts.defaultPromptMode &&
                  launchPromptMode === "minimal" &&
                  opts.minimalPromptLabel
                    ? t("pluginApps.launchMinimalExtraPlaceholder", {
                        code: opts.minimalPromptLabel,
                      })
                    : t("pluginApps.launchExtraPromptPlaceholder")
                }
                className="ui-input w-full resize-none px-2.5 py-1.5 text-[12.5px]"
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] px-4 py-2.5">
          <div>
            {isConfigureMode && opts.allowRestart && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onSwitchAction({
                    ...effectiveAction,
                    id: opts.restartActionId ?? "start-work",
                    launchOptions: {
                      ...opts,
                      mode: "launch",
                      worktreeLocked: false,
                      confirmLabel: t("pluginApps.restartConfirm"),
                    },
                  });
                }}
                className="gap-1.5 text-[var(--fg-muted)]"
              >
                <RotateCcw className="size-3.5" strokeWidth={1.5} />
                <span>{t("pluginApps.restartNewSession")}</span>
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClose}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" size="sm" className="gap-1.5">
              <span>
                {opts.confirmLabel ??
                  (isConfigureMode
                    ? t("pluginApps.configureSave")
                    : t("pluginApps.launchConfirm"))}
              </span>
              <Kbd className="text-current opacity-75">
                {formatKeybindingDisplay(quickStartShortcut)}
              </Kbd>
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
