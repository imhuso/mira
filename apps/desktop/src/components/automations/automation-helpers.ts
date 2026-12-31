import { type LocalizedPlugin, resolvePluginDisplayName } from "../plugins/plugin-types.ts";
import type { TFunction } from "i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import type {
  AutomationActionView,
  AutomationPolicyView,
  AutomationRunView,
  AutomationSourceView,
  AutomationTriggerView,
  AutomationView,
} from "../../store/automations-store.ts";

export type TemplateIconKind = "github" | "briefing" | "tests" | "deps";

export interface AutomationTemplate {
  readonly id: string;
  readonly iconKind: TemplateIconKind;
  readonly toneVar: string;
  readonly titleKey: string;
  readonly descKey: string;
  readonly defaultNameKey: string;
  readonly promptKey?: string;
  readonly trigger: AutomationTriggerView;
  readonly source?: {
    readonly id: string;
    readonly config: Readonly<Record<string, unknown>>;
  };
  readonly action: AutomationActionView;
  readonly policy?: Partial<AutomationPolicyView>;
}

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: "github-auto-start",
    iconKind: "github",
    toneVar: "var(--tone-agent)",
    titleKey: "automations.templates.githubAutoStart.title",
    descKey: "automations.templates.githubAutoStart.desc",
    defaultNameKey: "automations.templates.githubAutoStart.defaultName",
    trigger: { kind: "interval", everySeconds: 600 },
    source: {
      id: "github.issues.new",
      config: {
        labels: [],
      },
    },
    action: {
      kind: "command",
      command: "github.start",
      args: {
        number: "{{item.data.number}}",
        deliveryTarget: "pr",
      },
    },
    policy: {
      maxItemsPerRun: 1,
      maxActiveSessions: 2,
      runTimeoutMinutes: 180,
      baseline: "skip-existing",
    },
  },
  {
    id: "daily-briefing",
    iconKind: "briefing",
    toneVar: "var(--tone-edit)",
    titleKey: "automations.templates.dailyBriefing.title",
    descKey: "automations.templates.dailyBriefing.desc",
    defaultNameKey: "automations.templates.dailyBriefing.defaultName",
    promptKey: "automations.templates.dailyBriefing.prompt",
    trigger: { kind: "cron", expr: "0 9 * * 1-5" },
    action: {
      kind: "prompt",
      prompt: "",
      session: "new",
      permissionMode: "turbo",
    },
  },
  {
    id: "nightly-tests",
    iconKind: "tests",
    toneVar: "var(--tone-bash)",
    titleKey: "automations.templates.nightlyTests.title",
    descKey: "automations.templates.nightlyTests.desc",
    defaultNameKey: "automations.templates.nightlyTests.defaultName",
    promptKey: "automations.templates.nightlyTests.prompt",
    trigger: { kind: "cron", expr: "0 2 * * *" },
    action: {
      kind: "prompt",
      prompt: "",
      session: "new",
      permissionMode: "turbo",
    },
  },
  {
    id: "weekly-deps",
    iconKind: "deps",
    toneVar: "var(--tone-mcp)",
    titleKey: "automations.templates.weeklyDeps.title",
    descKey: "automations.templates.weeklyDeps.desc",
    defaultNameKey: "automations.templates.weeklyDeps.defaultName",
    promptKey: "automations.templates.weeklyDeps.prompt",
    trigger: { kind: "cron", expr: "0 10 * * 1" },
    action: {
      kind: "prompt",
      prompt: "",
      session: "new",
      permissionMode: "turbo",
    },
  },
];

export function describeTrigger(trigger: AutomationTriggerView, t: TFunction): string {
  if (trigger.kind === "manual") {
    return t("automations.triggerDesc.manual");
  }
  if (trigger.kind === "event") {
    return t("automations.triggerDesc.event", { topic: trigger.topic });
  }
  if (trigger.kind === "once") {
    const dt = new Date(trigger.at);
    return t("automations.triggerDesc.once", {
      time: Number.isNaN(dt.getTime()) ? String(trigger.at) : dt.toLocaleString(),
    });
  }
  if (trigger.kind === "interval") {
    const secs = Math.max(60, trigger.everySeconds);
    if (secs % 86400 === 0) {
      return t("automations.triggerDesc.everyDays", { count: secs / 86400 });
    }
    if (secs % 3600 === 0) {
      return t("automations.triggerDesc.everyHours", { count: secs / 3600 });
    }
    return t("automations.triggerDesc.everyMinutes", {
      count: Math.round(secs / 60),
    });
  }
  if (trigger.kind === "cron") {
    const parts = trigger.expr.trim().split(/\s+/);
    if (parts.length === 5) {
      const [min, hour, dom, mon, dow] = parts;
      if (/^\d+$/.test(min ?? "") && /^\d+$/.test(hour ?? "") && dom === "*" && mon === "*") {
        const hh = String(hour).padStart(2, "0");
        const mm = String(min).padStart(2, "0");
        const timeStr = `${hh}:${mm}`;
        if (dow === "*") {
          return t("automations.triggerDesc.dailyAt", { time: timeStr });
        }
        if (dow === "1-5") {
          return t("automations.triggerDesc.weekdaysAt", { time: timeStr });
        }
        const dayKeyMap: Record<string, string> = {
          "0": "sun",
          "1": "mon",
          "2": "tue",
          "3": "wed",
          "4": "thu",
          "5": "fri",
          "6": "sat",
          "7": "sun",
        };
        const formattedDays =
          dow && /^[0-7](,[0-7])*$/.test(dow)
            ? dow
                .split(",")
                .map((d) => (dayKeyMap[d] ? t(`automations.weekdays.${dayKeyMap[d]}`) : d))
                .join(" / ")
            : dow;
        return t("automations.triggerDesc.weeklyAt", {
          days: formattedDays,
          time: timeStr,
        });
      }
    }
    return t("automations.triggerDesc.cron", { expr: trigger.expr });
  }
  return "";
}

export function normalizeAutomationCatalogKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function resolveSourceDisplayTitle(
  sourceId: string,
  sources: readonly AutomationSourceView[],
  t: TFunction,
): string {
  const catalogKey = `automations.sources.${normalizeAutomationCatalogKey(sourceId)}.title`;
  const localized = t(catalogKey, { defaultValue: "" });
  if (localized) {
    return localized;
  }
  const matched = sources.find((s) => s.id === sourceId);
  if (matched?.title) {
    return matched.title;
  }
  if (sourceId === "github.issues.new") {
    return t("automations.knownSources.githubNewIssues");
  }
  if (sourceId === "command") {
    return t("automations.knownSources.command");
  }
  return sourceId;
}

export function resolveSourceDisplayDescription(
  source: Pick<AutomationSourceView, "id" | "description">,
  t: TFunction,
): string | undefined {
  const catalogKey = `automations.sources.${normalizeAutomationCatalogKey(source.id)}.description`;
  const localized = t(catalogKey, { defaultValue: "" });
  if (localized) {
    return localized;
  }
  return source.description;
}

export function resolveCommandDisplayLabel(commandId: string, t: TFunction): string {
  const key = `automations.commands.${normalizeAutomationCatalogKey(commandId)}.label`;
  const localized = t(key, { defaultValue: "" });
  return localized || commandId;
}

export function resolveCommandDisplayDescription(
  commandId: string,
  fallbackDescription: string | undefined,
  t: TFunction,
): string | undefined {
  const key = `automations.commands.${normalizeAutomationCatalogKey(commandId)}.description`;
  const localized = t(key, { defaultValue: "" });
  return localized || fallbackDescription;
}

export function resolveCommandArgLabel(
  commandId: string | undefined,
  argKey: string,
  t: TFunction,
): string {
  if (commandId) {
    const specific = t(
      `automations.commands.${normalizeAutomationCatalogKey(commandId)}.args.${argKey}.label`,
      { defaultValue: "" },
    );
    if (specific) return specific;
  }
  const shared = t(`automations.commandArgs.${argKey}.label`, { defaultValue: "" });
  return shared || argKey;
}

export function resolveCommandArgDescription(
  commandId: string | undefined,
  argKey: string,
  fallbackDescription: string | undefined,
  t: TFunction,
): string | undefined {
  if (commandId) {
    const specific = t(
      `automations.commands.${normalizeAutomationCatalogKey(commandId)}.args.${argKey}.description`,
      { defaultValue: "" },
    );
    if (specific) return specific;
  }
  const shared = t(`automations.commandArgs.${argKey}.description`, { defaultValue: "" });
  return shared || fallbackDescription;
}

export function resolveCommandArgOptionLabel(
  argKey: string,
  optionValue: string,
  t: TFunction,
): string {
  const localized = t(`automations.commandArgOptions.${argKey}.${optionValue}`, {
    defaultValue: "",
  });
  return localized || optionValue;
}

function formatAutomationBlockerIds(
  blockers: readonly { readonly id: string; readonly title?: string }[],
): string {
  return blockers
    .map((blocker) => {
      const trimmed = blocker.id.trim();
      const colonIdx = trimmed.indexOf(":");
      const local = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
      const hashIdx = local.lastIndexOf("#");
      const key = hashIdx >= 0 && hashIdx < local.length - 1 ? local.slice(hashIdx + 1) : local;
      return key.startsWith("#") ? key : `#${key}`;
    })
    .join(", ");
}

/** Localized skip reason; unknown codes fall back to a generic label (never the raw code). */
export function describeSkipReason(
  reason: string,
  t: TFunction,
  blockers?: readonly { readonly id: string; readonly title?: string }[],
): string {
  if (reason === "blocked_by_dependencies" && blockers && blockers.length > 0) {
    return t("automations.skipReason.blocked_by_dependencies_with_ids", {
      blockers: formatAutomationBlockerIds(blockers),
    });
  }
  return t(`automations.skipReason.${reason}`, {
    defaultValue: t("automations.skipReason.unknown"),
  });
}

/** Plugin owner label: `core` is shown as built-in, a plugin by its own localized name. */
export function describePluginOwner(
  pluginId: string | undefined,
  plugins: readonly LocalizedPlugin[],
  t: TFunction,
): string | null {
  if (!pluginId) {
    return null;
  }
  if (pluginId === "core") {
    return t("automations.owner.builtin");
  }
  return resolvePluginDisplayName(plugins.find((p) => p.id === pluginId) ?? { id: pluginId });
}

export function describeActionBadge(action: AutomationActionView, t: TFunction): string {
  if (action.kind === "command") {
    if (action.command === "github.start") {
      return t("automations.action.githubStart");
    }
    if (action.command === "github.triage") {
      return t("automations.action.githubTriage");
    }
    if (action.command === "issue.start") {
      return t("automations.action.issueStart");
    }
    if (action.command === "issue.triage") {
      return t("automations.action.issueTriage");
    }
  }
  return t(`automations.action.${action.kind}`);
}

export function formatRelativeFuture(targetMs: number | undefined, t: TFunction): string {
  if (!targetMs) return "—";
  const diffSec = Math.round((targetMs - Date.now()) / 1000);
  if (diffSec <= 0) return t("automations.time.dueNow");
  if (diffSec < 60) return t("automations.time.inSeconds", { count: diffSec });
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return t("automations.time.inMinutes", { count: diffMin });
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return t("automations.time.inHours", { count: diffHr });
  const diffDay = Math.round(diffHr / 24);
  return t("automations.time.inDays", { count: diffDay });
}

export function formatDurationMs(startedAt: number, finishedAt?: number): string {
  const end = finishedAt ?? Date.now();
  const ms = Math.max(0, end - startedAt);
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export interface SourceSchemaField {
  readonly key: string;
  readonly kind: "string-array" | "string-enum" | "string" | "number" | "boolean";
  readonly options?: readonly string[];
  readonly description?: string;
  readonly defaultValue?: unknown;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Parses a JSON Schema object returned by `automation.sources` into structured
 * field descriptors. Returns `null` if any property cannot be cleanly rendered
 * with standard controls (falling back to JSON editing).
 */
export function parseSourceSchemaFields(schema: unknown): readonly SourceSchemaField[] | null {
  if (!isPlainRecord(schema) || !isPlainRecord(schema.properties)) {
    return null;
  }
  const fields: SourceSchemaField[] = [];
  for (const [key, rawProp] of Object.entries(schema.properties)) {
    if (!isPlainRecord(rawProp)) return null;
    const rawType = rawProp.type;
    const typeStr = Array.isArray(rawType)
      ? rawType.find((x) => typeof x === "string" && x !== "null")
      : rawType;
    const description = typeof rawProp.description === "string" ? rawProp.description : undefined;
    const defaultValue = rawProp.default;

    if (typeStr === "array" && isPlainRecord(rawProp.items) && rawProp.items.type === "string") {
      fields.push({
        key,
        kind: "string-array",
        description,
        defaultValue,
      });
    } else if (
      typeStr === "string" &&
      Array.isArray(rawProp.enum) &&
      rawProp.enum.length > 0 &&
      rawProp.enum.every((x) => typeof x === "string")
    ) {
      fields.push({
        key,
        kind: "string-enum",
        options: rawProp.enum as string[],
        description,
        defaultValue,
      });
    } else if (typeStr === "string") {
      fields.push({ key, kind: "string", description, defaultValue });
    } else if (typeStr === "number" || typeStr === "integer") {
      fields.push({ key, kind: "number", description, defaultValue });
    } else if (typeStr === "boolean") {
      fields.push({ key, kind: "boolean", description, defaultValue });
    } else {
      return null;
    }
  }
  return fields.length > 0 ? fields : null;
}

export function extractDefaultSourceConfig(schema: unknown): Record<string, unknown> {
  const fields = parseSourceSchemaFields(schema);
  if (!fields) return {};
  const defaults: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.defaultValue !== undefined) {
      defaults[f.key] = Array.isArray(f.defaultValue) ? [...f.defaultValue] : f.defaultValue;
    }
  }
  return defaults;
}

/** One-shot task that already ran; kept as history until it is pruned. */
export function isCompletedOnceTask(auto: AutomationView): boolean {
  return (
    !auto.metadata?.ownerSessionId &&
    auto.trigger.kind === "once" &&
    !auto.enabled &&
    typeof auto.state.completedAt === "number"
  );
}

export function sortAutomationsEnabledFirst<
  T extends { readonly enabled: boolean; readonly createdAt: number },
>(items: readonly T[]): T[] {
  return items.slice().sort((a, b) => {
    if (a.enabled !== b.enabled) {
      return a.enabled ? -1 : 1;
    }
    if (a.createdAt !== b.createdAt) {
      return a.createdAt - b.createdAt;
    }
    return 0;
  });
}

export function insertTokenAtSelection(
  current: string,
  token: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { readonly nextText: string; readonly nextCursor: number } {
  const start =
    typeof selectionStart === "number" && selectionStart >= 0
      ? Math.min(selectionStart, current.length)
      : current.length;
  const end =
    typeof selectionEnd === "number" && selectionEnd >= start
      ? Math.min(selectionEnd, current.length)
      : start;

  const before = current.slice(0, start);
  const after = current.slice(end);
  const needsLeadSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailSpace = after.length > 0 && !/^\s/.test(after);
  const inserted = `${needsLeadSpace ? " " : ""}${token}${needsTrailSpace ? " " : ""}`;
  return {
    nextText: `${before}${inserted}${after}`,
    nextCursor: before.length + inserted.length,
  };
}

/**
 * Formats an automation run's failure/timeout error into a single localized, user-facing sentence.
 * Returns `null` for non-error runs or runs without an error message.
 */
export function formatAutomationRunError(
  run: Pick<AutomationRunView, "status" | "error"> | null | undefined,
  t: TFunction,
): string | null {
  if (!run || (run.status !== "error" && run.status !== "timeout")) return null;
  const raw = run.error?.trim();
  if (!raw) return null;
  if (raw === "budget_run_exceeded") {
    return t("automations.runError.budget_run_exceeded");
  }
  return formatUserError(raw, t);
}

/**
 * Returns the original raw error text for a default-collapsed "Details" disclosure when it
 * provides diagnostic context beyond the humanized headline.
 */
export function extractRawAutomationRunError(
  run: Pick<AutomationRunView, "status" | "error"> | null | undefined,
  humanized: string | null,
): string | null {
  if (!run || (run.status !== "error" && run.status !== "timeout")) return null;
  const raw = run.error?.trim();
  if (!raw || raw === "budget_run_exceeded") return null;
  if (humanized && raw === humanized.trim()) return null;
  return raw;
}
