import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import type { SessionLaunchOptions } from "@mira/store-api";
import type { TFunction } from "i18next";
import type {
  AutomationActionView,
  AutomationPermissionModeView,
  AutomationPolicyView,
  AutomationTriggerView,
  AutomationView,
} from "../../store/automations-store.ts";
import { parseRefString } from "../models/presets.ts";
import { splitModelAndEffort } from "../settings/config-layer-utils.ts";
import type { AutomationTemplate } from "./automation-helpers.ts";

const DEFAULT_COMMAND_ARGS: Readonly<Record<string, unknown>> = {
  number: "{{item.data.number}}",
};

export type TriggerUiMode =
  | "interval"
  | "daily"
  | "weekly"
  | "cron"
  | "once"
  | "manual";

export interface AutomationFormState {
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly triggerMode: TriggerUiMode;
  readonly intervalValue: string;
  readonly intervalUnit: "minutes" | "hours";
  readonly timeHm: string;
  readonly weekdays: readonly number[];
  readonly cronExpr: string;
  readonly onceLocal: string;
  readonly sourceId: string;
  readonly sourceConfigJson: string;
  readonly actionKind: "prompt" | "command" | "notify";
  readonly promptText: string;
  readonly modelRef: ModelRef | null;
  readonly effortValue: ThinkingLevel | null;
  readonly permissionMode: AutomationPermissionModeView;
  readonly worktree: boolean;
  /** Team options for the new session; unset fields keep the project default. */
  readonly launch: SessionLaunchOptions;
  readonly commandName: string;
  /** Command args edited by the schema-driven form; source of truth unless `commandRawMode`. */
  readonly commandArgs: Readonly<Record<string, unknown>>;
  /** Raw JSON editing; `commandArgsJson` is then the source of truth. */
  readonly commandRawMode: boolean;
  readonly commandArgsJson: string;
  readonly notifyMessage: string;
  readonly overlap: "skip" | "queue" | "parallel";
  readonly catchUp: "once" | "skip";
  readonly runTimeoutMinutes: string;
  readonly maxConsecutiveFailures: string;
  readonly maxItemsPerRun: string;
  readonly maxActiveSessions: string;
  readonly maxRunsPerDay: string;
  readonly maxTokensPerRun: string;
  readonly maxTokensPerDay: string;
  readonly activeFrom: string;
  readonly activeTo: string;
  readonly policyNotifyOn: readonly ("started" | "finished" | "failed")[];
  readonly baseline: "skip-existing" | "process-existing";
}

export function formatModelRefToString(
  ref: ModelRef | null,
  effort?: ThinkingLevel | null,
): string | undefined {
  if (!ref) return undefined;
  const base = ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
  return effort && effort !== "off" ? `${base}:${effort}` : base;
}

export function parseInitialTriggerState(trigger: AutomationTriggerView): {
  mode: TriggerUiMode;
  intervalValue: string;
  intervalUnit: "minutes" | "hours";
  timeHm: string;
  weekdays: number[];
  cronExpr: string;
  onceLocal: string;
} {
  let mode: TriggerUiMode = "interval";
  let intervalValue = "10";
  let intervalUnit: "minutes" | "hours" = "minutes";
  let timeHm = "09:00";
  let weekdays = [1, 2, 3, 4, 5];
  let cronExpr = "0 9 * * 1-5";
  let onceLocal = "";

  if (trigger.kind === "interval") {
    mode = "interval";
    const mins = Math.max(1, Math.round(trigger.everySeconds / 60));
    if (mins >= 60 && mins % 60 === 0) {
      intervalUnit = "hours";
      intervalValue = String(mins / 60);
    } else {
      intervalUnit = "minutes";
      intervalValue = String(mins);
    }
  } else if (trigger.kind === "manual") {
    mode = "manual";
  } else if (trigger.kind === "once") {
    mode = "once";
    const d = new Date(trigger.at);
    if (!Number.isNaN(d.getTime())) {
      const pad = (n: number) => String(n).padStart(2, "0");
      onceLocal = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  } else if (trigger.kind === "cron") {
    cronExpr = trigger.expr;
    const parts = trigger.expr.trim().split(/\s+/);
    if (
      parts.length === 5 &&
      /^\d+$/.test(parts[0] ?? "") &&
      /^\d+$/.test(parts[1] ?? "") &&
      parts[2] === "*" &&
      parts[3] === "*"
    ) {
      timeHm = `${String(parts[1]).padStart(2, "0")}:${String(parts[0]).padStart(2, "0")}`;
      if (parts[4] === "*") {
        mode = "daily";
      } else if (parts[4] === "1-5") {
        mode = "weekly";
        weekdays = [1, 2, 3, 4, 5];
      } else if (/^[0-6](,[0-6])*$/.test(parts[4] ?? "")) {
        mode = "weekly";
        weekdays = (parts[4] ?? "")
          .split(",")
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
      } else {
        mode = "cron";
      }
    } else {
      mode = "cron";
    }
  }

  return { mode, intervalValue, intervalUnit, timeHm, weekdays, cronExpr, onceLocal };
}

export function createBlankFormState(): AutomationFormState {
  return {
    name: "",
    description: "",
    enabled: true,
    triggerMode: "daily",
    intervalValue: "10",
    intervalUnit: "minutes",
    timeHm: "09:00",
    weekdays: [1, 2, 3, 4, 5],
    cronExpr: "0 9 * * 1-5",
    onceLocal: "",
    sourceId: "",
    sourceConfigJson: "{}",
    actionKind: "prompt",
    promptText: "",
    modelRef: null,
    effortValue: null,
    permissionMode: "turbo",
    worktree: false,
    launch: {},
    commandName: "github.start",
    commandArgs: DEFAULT_COMMAND_ARGS,
    commandRawMode: false,
    commandArgsJson: JSON.stringify(DEFAULT_COMMAND_ARGS, null, 2),
    notifyMessage: "",
    overlap: "skip",
    catchUp: "once",
    runTimeoutMinutes: "120",
    maxConsecutiveFailures: "3",
    maxItemsPerRun: "1",
    maxActiveSessions: "1",
    maxRunsPerDay: "",
    maxTokensPerRun: "",
    maxTokensPerDay: "",
    activeFrom: "",
    activeTo: "",
    policyNotifyOn: ["failed"],
    baseline: "skip-existing",
  };
}

export function createFormStateFromRecord(
  seedRecord: AutomationView,
  duplicateFrom: AutomationView | null,
  t: TFunction,
): AutomationFormState {
  const base = createBlankFormState();
  const parsed = parseInitialTriggerState(seedRecord.trigger);

  let promptText = base.promptText;
  let modelRef: ModelRef | null = null;
  let effortValue: ThinkingLevel | null = null;
  let launch: SessionLaunchOptions = {};
  let permissionMode: AutomationPermissionModeView = "turbo";
  let worktree = false;
  let commandName = base.commandName;
  let commandArgs = base.commandArgs;
  let commandArgsJson = base.commandArgsJson;
  let notifyMessage = base.notifyMessage;

  if (seedRecord.action.kind === "prompt") {
    promptText = seedRecord.action.prompt;
    if (seedRecord.action.model) {
      const { modelRef: refStr, effort } = splitModelAndEffort(seedRecord.action.model);
      modelRef = refStr ? parseRefString(refStr) : null;
      effortValue = effort ?? null;
    }
    permissionMode =
      seedRecord.action.permissionMode && seedRecord.action.permissionMode !== "review"
        ? seedRecord.action.permissionMode
        : "turbo";
    worktree = Boolean(seedRecord.action.worktree);
    launch = seedRecord.action.launch ?? {};
  } else if (seedRecord.action.kind === "command") {
    commandName = seedRecord.action.command;
    commandArgs = { ...seedRecord.action.args };
    commandArgsJson = JSON.stringify(commandArgs, null, 2);
  } else {
    notifyMessage = seedRecord.action.message;
  }

  return {
    ...base,
    name: duplicateFrom
      ? t("automations.duplicateName", { name: seedRecord.name })
      : seedRecord.name,
    description: seedRecord.description ?? "",
    enabled: duplicateFrom ? true : seedRecord.enabled,
    triggerMode: parsed.mode,
    intervalValue: parsed.intervalValue,
    intervalUnit: parsed.intervalUnit,
    timeHm: parsed.timeHm,
    weekdays: parsed.weekdays,
    cronExpr: parsed.cronExpr,
    onceLocal: parsed.onceLocal,
    sourceId: seedRecord.source?.id ?? "",
    sourceConfigJson: seedRecord.source
      ? JSON.stringify(seedRecord.source.config, null, 2)
      : "{}",
    actionKind: seedRecord.action.kind,
    promptText,
    modelRef,
    effortValue,
    permissionMode,
    worktree,
    launch,
    commandName,
    commandArgs,
    commandArgsJson,
    notifyMessage,
    overlap: seedRecord.policy.overlap,
    catchUp: seedRecord.policy.catchUp,
    runTimeoutMinutes: String(seedRecord.policy.runTimeoutMinutes),
    maxConsecutiveFailures: String(seedRecord.policy.maxConsecutiveFailures),
    maxItemsPerRun: String(seedRecord.policy.maxItemsPerRun),
    maxActiveSessions: String(seedRecord.policy.maxActiveSessions),
    maxRunsPerDay:
      typeof seedRecord.policy.maxRunsPerDay === "number"
        ? String(seedRecord.policy.maxRunsPerDay)
        : "",
    maxTokensPerRun:
      typeof seedRecord.policy.maxTokensPerRun === "number"
        ? String(seedRecord.policy.maxTokensPerRun)
        : "",
    maxTokensPerDay:
      typeof seedRecord.policy.maxTokensPerDay === "number"
        ? String(seedRecord.policy.maxTokensPerDay)
        : "",
    activeFrom: seedRecord.policy.activeWindow?.from ?? "",
    activeTo: seedRecord.policy.activeWindow?.to ?? "",
    policyNotifyOn: [...seedRecord.policy.notify.on],
    baseline: seedRecord.policy.baseline ?? "skip-existing",
  };
}

export function createFormStateFromTemplate(
  tpl: AutomationTemplate,
  t: TFunction,
): AutomationFormState {
  const base = createBlankFormState();
  const parsed = parseInitialTriggerState(tpl.trigger);
  let promptText = base.promptText;
  let permissionMode: AutomationPermissionModeView = "turbo";
  let worktree = false;
  let commandName = base.commandName;
  let commandArgs = base.commandArgs;
  let commandArgsJson = base.commandArgsJson;
  let notifyMessage = base.notifyMessage;

  if (tpl.action.kind === "prompt") {
    promptText = tpl.promptKey ? t(tpl.promptKey) : tpl.action.prompt;
    permissionMode =
      tpl.action.permissionMode && tpl.action.permissionMode !== "review"
        ? tpl.action.permissionMode
        : "turbo";
    worktree = Boolean(tpl.action.worktree);
  } else if (tpl.action.kind === "command") {
    commandName = tpl.action.command;
    commandArgs = { ...tpl.action.args };
    commandArgsJson = JSON.stringify(commandArgs, null, 2);
  } else {
    notifyMessage = tpl.action.message;
  }

  return {
    ...base,
    name: t(tpl.defaultNameKey),
    description: t(tpl.descKey),
    enabled: true,
    triggerMode: parsed.mode,
    intervalValue: parsed.intervalValue,
    intervalUnit: parsed.intervalUnit,
    timeHm: parsed.timeHm,
    weekdays: parsed.weekdays,
    cronExpr: parsed.cronExpr,
    onceLocal: parsed.onceLocal,
    sourceId: tpl.source?.id ?? "",
    sourceConfigJson: tpl.source ? JSON.stringify(tpl.source.config, null, 2) : "{}",
    actionKind: tpl.action.kind,
    promptText,
    permissionMode,
    worktree,
    commandName,
    commandArgs,
    commandArgsJson,
    notifyMessage,
    overlap: tpl.policy?.overlap ?? "skip",
    catchUp: tpl.policy?.catchUp ?? "once",
    runTimeoutMinutes: String(tpl.policy?.runTimeoutMinutes ?? 120),
    maxConsecutiveFailures: String(tpl.policy?.maxConsecutiveFailures ?? 3),
    maxItemsPerRun: String(tpl.policy?.maxItemsPerRun ?? 1),
    maxActiveSessions: String(tpl.policy?.maxActiveSessions ?? 1),
    maxTokensPerRun:
      typeof tpl.policy?.maxTokensPerRun === "number"
        ? String(tpl.policy.maxTokensPerRun)
        : "",
    maxTokensPerDay:
      typeof tpl.policy?.maxTokensPerDay === "number"
        ? String(tpl.policy.maxTokensPerDay)
        : "",
    baseline: tpl.policy?.baseline ?? "skip-existing",
  };
}

export function buildTriggerFromForm(form: AutomationFormState): AutomationTriggerView {
  if (form.triggerMode === "manual") return { kind: "manual" };
  if (form.triggerMode === "interval") {
    const rawNum = Math.max(1, Math.floor(Number(form.intervalValue) || 1));
    const mult = form.intervalUnit === "hours" ? 3600 : 60;
    return { kind: "interval", everySeconds: rawNum * mult };
  }
  if (form.triggerMode === "daily") {
    const [hh = "09", mm = "00"] = form.timeHm.split(":");
    return { kind: "cron", expr: `${Number(mm) || 0} ${Number(hh) || 0} * * *` };
  }
  if (form.triggerMode === "weekly") {
    const [hh = "09", mm = "00"] = form.timeHm.split(":");
    const sorted = [...form.weekdays].sort((a, b) => a - b);
    const dow = sorted.length > 0 ? sorted.join(",") : "1-5";
    return { kind: "cron", expr: `${Number(mm) || 0} ${Number(hh) || 0} * * ${dow}` };
  }
  if (form.triggerMode === "once") {
    const parsed = Date.parse(form.onceLocal);
    return { kind: "once", at: Number.isFinite(parsed) ? parsed : Date.now() + 3_600_000 };
  }
  return { kind: "cron", expr: form.cronExpr.trim() || "0 9 * * 1-5" };
}

/** Parses the raw command-args JSON editor; the value must be a JSON object. */
export function parseCommandArgsJson(
  json: string,
  t: TFunction,
):
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json.trim() || "{}");
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : t("automations.editor.errorInvalidJson"),
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: t("automations.editor.errorCommandArgsObject") };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

/** Deterministic fingerprint of form fields (excluding header `enabled` toggle which saves immediately). */
export function serializeFormForDirtyCheck(form: AutomationFormState): string {
  const { enabled: _ignored, ...rest } = form;
  return JSON.stringify(rest);
}

export function buildAutomationSavePayload(
  form: AutomationFormState,
  builtTrigger: AutomationTriggerView,
  lockedScope: { readonly kind: "global" } | { readonly kind: "project"; readonly cwd: string },
  editing: AutomationView | null,
  t: TFunction,
): { readonly ok: true; readonly payload: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  if (!form.name.trim()) {
    return { ok: false, error: t("automations.editor.errorNameRequired") };
  }

  let parsedSource: { readonly id: string; readonly config: Record<string, unknown> } | null = null;
  if (form.sourceId) {
    try {
      const cfg = JSON.parse(form.sourceConfigJson || "{}");
      if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
        return { ok: false, error: t("automations.editor.errorSourceConfigObject") };
      }
      parsedSource = { id: form.sourceId, config: cfg as Record<string, unknown> };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : t("automations.editor.errorInvalidJson"),
      };
    }
  }

  let action: AutomationActionView;
  if (form.actionKind === "prompt") {
    if (!form.promptText.trim()) {
      return { ok: false, error: t("automations.editor.errorPromptRequired") };
    }
    const modelStr = formatModelRefToString(form.modelRef, form.effortValue);
    action = {
      kind: "prompt",
      prompt: form.promptText.trim(),
      session: editing?.action.kind === "prompt" ? editing.action.session : "new",
      ...(modelStr ? { model: modelStr } : {}),
      permissionMode: form.permissionMode,
      worktree: form.worktree,
      ...(Object.keys(form.launch).length > 0 ? { launch: form.launch } : {}),
    };
  } else if (form.actionKind === "command") {
    if (!form.commandName.trim()) {
      return { ok: false, error: t("automations.editor.errorCommandRequired") };
    }
    let args: Record<string, unknown>;
    if (form.commandRawMode) {
      const parsedArgs = parseCommandArgsJson(form.commandArgsJson, t);
      if (!parsedArgs.ok) return parsedArgs;
      args = parsedArgs.args;
    } else {
      args = {};
      for (const [key, value] of Object.entries(form.commandArgs)) {
        if (value !== undefined && value !== "") args[key] = value;
      }
    }
    action = { kind: "command", command: form.commandName.trim(), args };
  } else {
    if (!form.notifyMessage.trim()) {
      return { ok: false, error: t("automations.editor.errorNotifyRequired") };
    }
    const preservedChannel =
      editing?.action.kind === "notify" ? editing.action.channel : undefined;
    action = {
      kind: "notify",
      message: form.notifyMessage.trim(),
      ...(preservedChannel ? { channel: preservedChannel } : {}),
    };
  }

  const parsedMaxPerDay =
    form.maxRunsPerDay.trim() && Number(form.maxRunsPerDay) >= 1
      ? Math.floor(Number(form.maxRunsPerDay))
      : undefined;
  const parsedMaxTokensPerRun =
    form.maxTokensPerRun.trim() && Number(form.maxTokensPerRun) >= 1
      ? Math.floor(Number(form.maxTokensPerRun))
      : undefined;
  const parsedMaxTokensPerDay =
    form.maxTokensPerDay.trim() && Number(form.maxTokensPerDay) >= 1
      ? Math.floor(Number(form.maxTokensPerDay))
      : undefined;
  const activeWindow =
    form.activeFrom.trim() && form.activeTo.trim()
      ? { from: form.activeFrom.trim(), to: form.activeTo.trim() }
      : undefined;
  const preservedPolicyChannel = editing?.policy.notify.channel;

  const policy: Partial<AutomationPolicyView> = {
    overlap: form.overlap,
    catchUp: form.catchUp,
    runTimeoutMinutes: Math.max(1, Number(form.runTimeoutMinutes) || 120),
    maxConsecutiveFailures: Math.max(1, Number(form.maxConsecutiveFailures) || 3),
    maxItemsPerRun: Math.max(1, Number(form.maxItemsPerRun) || 1),
    maxActiveSessions: Math.max(1, Number(form.maxActiveSessions) || 1),
    ...(parsedMaxPerDay !== undefined
      ? { maxRunsPerDay: parsedMaxPerDay }
      : editing
        ? { maxRunsPerDay: null }
        : {}),
    ...(parsedMaxTokensPerRun !== undefined
      ? { maxTokensPerRun: parsedMaxTokensPerRun }
      : editing
        ? { maxTokensPerRun: null }
        : {}),
    ...(parsedMaxTokensPerDay !== undefined
      ? { maxTokensPerDay: parsedMaxTokensPerDay }
      : editing
        ? { maxTokensPerDay: null }
        : {}),
    ...(activeWindow ? { activeWindow } : {}),
    notify: {
      ...(preservedPolicyChannel ? { channel: preservedPolicyChannel } : {}),
      on: [...form.policyNotifyOn],
    },
    baseline: form.baseline,
  };

  return {
    ok: true,
    payload: {
      name: form.name.trim(),
      description: form.description.trim() || null,
      scope: lockedScope,
      enabled: form.enabled,
      trigger: builtTrigger,
      source: parsedSource,
      action,
      policy,
    },
  };
}
