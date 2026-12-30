import { formatUserError } from "../../lib/humanize-error.ts";
import { AlertTriangle, ChevronRight, RotateCcw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { Input, Textarea } from "../ui/input.tsx";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  type ConfigLayer,
  layerBadgeClass,
  type WritableScope,
} from "./config-layer-utils.ts";

export type { ConfigLayer, WritableScope };
export type LayeredTabKind = "team" | "notifications" | "unattended" | "tools" | "heavyTasks";

interface LayerContribution {
  readonly layer: ConfigLayer;
  readonly defined: boolean;
  readonly value?: unknown;
}

interface ConfigDiagnosticItem {
  readonly key: string;
  readonly layer: ConfigLayer;
  readonly reason: string;
  readonly severity: "warning" | "error";
}

interface ConfigExplainEntry {
  readonly key: string;
  readonly value: unknown;
  readonly source: ConfigLayer;
  readonly defaultValue: unknown;
  readonly allowedScopes: readonly WritableScope[];
  readonly roleOverridable: boolean;
  readonly layers: readonly LayerContribution[];
  readonly diagnostics: readonly ConfigDiagnosticItem[];
}

interface SectionOverviewResponse {
  readonly namespace: string;
  readonly entries: readonly ConfigExplainEntry[];
  readonly diagnostics: readonly ConfigDiagnosticItem[];
}

type FieldControlKind =
  | { readonly type: "boolean" }
  | {
      readonly type: "number";
      readonly min: number;
      readonly max?: number;
      readonly step?: number;
      readonly suffix?: string;
      /** Empty input stands for the string value `unlimited`. */
      readonly unlimited?: boolean;
    }
  | { readonly type: "lines" }
  | {
      readonly type: "enum";
      readonly options: readonly { readonly value: string; readonly labelKey: string }[];
      readonly presentation?: "segmented" | "select";
    };

interface FieldSpec {
  readonly key: string;
  readonly labelKey: string;
  readonly hintKey: string;
  readonly control: FieldControlKind;
}

interface FieldGroupSpec {
  readonly titleKey?: string;
  readonly advanced?: boolean;
  readonly fields: readonly FieldSpec[];
}

const TAB_GROUPS: Readonly<Record<LayeredTabKind, readonly FieldGroupSpec[]>> = {
  team: [
    {
      fields: [
        {
          key: "team.enabled",
          labelKey: "settings.layered.team.fields.enabled.label",
          hintKey: "settings.layered.team.fields.enabled.hint",
          control: { type: "boolean" },
        },
        {
          key: "team.flow.team",
          labelKey: "settings.layered.team.fields.flowTeam.label",
          hintKey: "settings.layered.team.fields.flowTeam.hint",
          control: {
            type: "enum",
            presentation: "segmented",
            options: [
              { value: "off", labelKey: "settings.layered.options.off" },
              { value: "auto", labelKey: "settings.layered.options.auto" },
              { value: "on", labelKey: "settings.layered.options.on" },
            ],
          },
        },
        {
          key: "team.rigor.default",
          labelKey: "settings.layered.team.fields.rigorDefault.label",
          hintKey: "settings.layered.team.fields.rigorDefault.hint",
          control: {
            type: "enum",
            presentation: "segmented",
            options: [
              { value: "self", labelKey: "settings.layered.options.self" },
              { value: "standard", labelKey: "settings.layered.options.standard" },
              { value: "strict", labelKey: "settings.layered.options.strict" },
            ],
          },
        },
      ],
    },
    {
      advanced: true,
      fields: [
        {
          key: "team.guard.enabled",
          labelKey: "settings.layered.team.fields.guardEnabled.label",
          hintKey: "settings.layered.team.fields.guardEnabled.hint",
          control: { type: "boolean" },
        },
        {
          key: "team.watch.enabled",
          labelKey: "settings.layered.team.fields.watchEnabled.label",
          hintKey: "settings.layered.team.fields.watchEnabled.hint",
          control: { type: "boolean" },
        },
        {
          key: "team.isolation.apply",
          labelKey: "settings.layered.team.fields.isolationApply.label",
          hintKey: "settings.layered.team.fields.isolationApply.hint",
          control: {
            type: "enum",
            presentation: "segmented",
            options: [
              { value: "patch", labelKey: "settings.layered.options.patch" },
              { value: "retain", labelKey: "settings.layered.options.retain" },
              { value: "auto", labelKey: "settings.layered.options.auto" },
            ],
          },
        },
        {
          key: "team.maxConcurrent",
          labelKey: "settings.layered.team.fields.maxConcurrent.label",
          hintKey: "settings.layered.team.fields.maxConcurrent.hint",
          control: { type: "number", min: 1, unlimited: true },
        },
        {
          key: "team.maxEffort",
          labelKey: "settings.layered.team.fields.maxEffort.label",
          hintKey: "settings.layered.team.fields.maxEffort.hint",
          control: {
            type: "enum",
            presentation: "select",
            options: [
              { value: "low", labelKey: "settings.layered.options.effortLow" },
              { value: "medium", labelKey: "settings.layered.options.effortMedium" },
              { value: "high", labelKey: "settings.layered.options.effortHigh" },
              { value: "xhigh", labelKey: "settings.layered.options.effortXHigh" },
              { value: "max", labelKey: "settings.layered.options.effortMax" },
            ],
          },
        },
        {
          key: "team.subagentAsk",
          labelKey: "settings.layered.team.fields.subagentAsk.label",
          hintKey: "settings.layered.team.fields.subagentAsk.hint",
          control: {
            type: "enum",
            presentation: "segmented",
            options: [
              { value: "lead", labelKey: "settings.layered.options.lead" },
              { value: "user", labelKey: "settings.layered.options.user" },
            ],
          },
        },
        {
          key: "team.approvalRouting",
          labelKey: "settings.layered.team.fields.approvalRouting.label",
          hintKey: "settings.layered.team.fields.approvalRouting.hint",
          control: {
            type: "enum",
            presentation: "segmented",
            options: [
              { value: "user", labelKey: "settings.layered.options.user" },
              { value: "lead", labelKey: "settings.layered.options.lead" },
            ],
          },
        },
        {
          key: "team.watch.enforce",
          labelKey: "settings.layered.team.fields.watchEnforce.label",
          hintKey: "settings.layered.team.fields.watchEnforce.hint",
          control: { type: "boolean" },
        },
        {
          key: "team.watch.scriptGuard",
          labelKey: "settings.layered.team.fields.watchScriptGuard.label",
          hintKey: "settings.layered.team.fields.watchScriptGuard.hint",
          control: { type: "boolean" },
        },
        {
          key: "team.watch.repeatLimit",
          labelKey: "settings.layered.team.fields.watchRepeatLimit.label",
          hintKey: "settings.layered.team.fields.watchRepeatLimit.hint",
          control: { type: "number", min: 1, max: 100 },
        },
        {
          key: "team.watch.stallMinutes",
          labelKey: "settings.layered.team.fields.watchStallMinutes.label",
          hintKey: "settings.layered.team.fields.watchStallMinutes.hint",
          control: { type: "number", min: 1, max: 1440, suffix: "min" },
        },
        {
          key: "team.maxDepth",
          labelKey: "settings.layered.team.fields.maxDepth.label",
          hintKey: "settings.layered.team.fields.maxDepth.hint",
          control: { type: "number", min: 1, max: 10 },
        },
        {
          key: "team.perCallModel.enabled",
          labelKey: "settings.layered.team.fields.perCallModel.label",
          hintKey: "settings.layered.team.fields.perCallModel.hint",
          control: { type: "boolean" },
        },
        {
          key: "team.showResolvedModel",
          labelKey: "settings.layered.team.fields.showResolvedModel.label",
          hintKey: "settings.layered.team.fields.showResolvedModel.hint",
          control: { type: "boolean" },
        },
        {
          key: "team.restoreOnRestart",
          labelKey: "settings.layered.team.fields.restoreOnRestart.label",
          hintKey: "settings.layered.team.fields.restoreOnRestart.hint",
          control: { type: "boolean" },
        },
      ],
    },
  ],
  notifications: [
    {
      titleKey: "settings.layered.notifications.groups.general",
      fields: [
        {
          key: "notifications.enabled",
          labelKey: "settings.layered.notifications.fields.enabled.label",
          hintKey: "settings.layered.notifications.fields.enabled.hint",
          control: { type: "boolean" },
        },
        {
          key: "notifications.sound",
          labelKey: "settings.layered.notifications.fields.sound.label",
          hintKey: "settings.layered.notifications.fields.sound.hint",
          control: { type: "boolean" },
        },
      ],
    },
    {
      titleKey: "settings.layered.notifications.groups.events",
      fields: [
        {
          key: "notifications.events.needsInput",
          labelKey: "settings.layered.notifications.fields.needsInput.label",
          hintKey: "settings.layered.notifications.fields.needsInput.hint",
          control: { type: "boolean" },
        },
        {
          key: "notifications.events.done",
          labelKey: "settings.layered.notifications.fields.done.label",
          hintKey: "settings.layered.notifications.fields.done.hint",
          control: { type: "boolean" },
        },
        {
          key: "notifications.events.error",
          labelKey: "settings.layered.notifications.fields.error.label",
          hintKey: "settings.layered.notifications.fields.error.hint",
          control: { type: "boolean" },
        },
        {
          key: "notifications.events.stalled",
          labelKey: "settings.layered.notifications.fields.stalled.label",
          hintKey: "settings.layered.notifications.fields.stalled.hint",
          control: { type: "boolean" },
        },
        {
          key: "notifications.events.teamAlert",
          labelKey: "settings.layered.notifications.fields.teamAlert.label",
          hintKey: "settings.layered.notifications.fields.teamAlert.hint",
          control: { type: "boolean" },
        },
      ],
    },
    {
      advanced: true,
      fields: [
        {
          key: "notifications.suppressWhenFocused",
          labelKey: "settings.layered.notifications.fields.suppressWhenFocused.label",
          hintKey: "settings.layered.notifications.fields.suppressWhenFocused.hint",
          control: { type: "boolean" },
        },
        {
          key: "notifications.mergeWindowSec",
          labelKey: "settings.layered.notifications.fields.mergeWindowSec.label",
          hintKey: "settings.layered.notifications.fields.mergeWindowSec.hint",
          control: { type: "number", min: 0, max: 3600, suffix: "s" },
        },
      ],
    },
  ],
  unattended: [
    {
      titleKey: "settings.layered.unattended.groups.general",
      fields: [
        {
          key: "presence.awayAfterMinutes",
          labelKey: "settings.layered.unattended.fields.awayAfterMinutes.label",
          hintKey: "settings.layered.unattended.fields.awayAfterMinutes.hint",
          control: { type: "number", min: 1, max: 1440, suffix: "min" },
        },
        {
          key: "unattended.preventSleep",
          labelKey: "settings.layered.unattended.fields.preventSleep.label",
          hintKey: "settings.layered.unattended.fields.preventSleep.hint",
          control: { type: "boolean" },
        },
      ],
    },
    {
      advanced: true,
      fields: [
        {
          key: "unattended.autoContinueMax",
          labelKey: "settings.layered.unattended.fields.autoContinueMax.label",
          hintKey: "settings.layered.unattended.fields.autoContinueMax.hint",
          control: { type: "number", min: 1, max: 1000 },
        },
        {
          key: "unattended.stallNoToolTurns",
          labelKey: "settings.layered.unattended.fields.stallNoToolTurns.label",
          hintKey: "settings.layered.unattended.fields.stallNoToolTurns.hint",
          control: { type: "number", min: 1, max: 50 },
        },
      ],
    },
  ],
  heavyTasks: [
    {
      titleKey: "settings.layered.heavyTasks.title",
      fields: [
        {
          key: "heavyTasks.enabled",
          labelKey: "settings.layered.heavyTasks.fields.enabled.label",
          hintKey: "settings.layered.heavyTasks.fields.enabled.hint",
          control: { type: "boolean" },
        },
        {
          key: "heavyTasks.slots",
          labelKey: "settings.layered.heavyTasks.fields.slots.label",
          hintKey: "settings.layered.heavyTasks.fields.slots.hint",
          control: { type: "number", min: 1, max: 64 },
        },
        {
          key: "heavyTasks.patterns",
          labelKey: "settings.layered.heavyTasks.fields.patterns.label",
          hintKey: "settings.layered.heavyTasks.fields.patterns.hint",
          control: { type: "lines" },
        },
        {
          key: "heavyTasks.exclude",
          labelKey: "settings.layered.heavyTasks.fields.exclude.label",
          hintKey: "settings.layered.heavyTasks.fields.exclude.hint",
          control: { type: "lines" },
        },
      ],
    },
  ],
  tools: [
    {
      fields: [
        {
          key: "tools.lsp.enabled",
          labelKey: "settings.layered.tools.fields.lspEnabled.label",
          hintKey: "settings.layered.tools.fields.lspEnabled.hint",
          control: { type: "boolean" },
        },
        {
          key: "tools.edit.diagnosticsOnEdit",
          labelKey: "settings.layered.tools.fields.diagnosticsOnEdit.label",
          hintKey: "settings.layered.tools.fields.diagnosticsOnEdit.hint",
          control: { type: "boolean" },
        },
        {
          key: "tools.bash.rtk",
          labelKey: "settings.layered.tools.fields.bashRtk.label",
          hintKey: "settings.layered.tools.fields.bashRtk.hint",
          control: { type: "boolean" },
        },
      ],
    },
    {
      titleKey: "settings.layered.tools.groups.webSearch",
      advanced: true,
      fields: [
        {
          key: "tools.webSearch.provider",
          labelKey: "settings.layered.tools.fields.webSearchProvider.label",
          hintKey: "settings.layered.tools.fields.webSearchProvider.hint",
          control: {
            type: "enum",
            presentation: "select",
            options: [
              {
                value: "auto",
                labelKey: "settings.layered.tools.options.searchAuto",
              },
              {
                value: "parallel",
                labelKey: "settings.layered.tools.options.searchParallel",
              },
              {
                value: "exa",
                labelKey: "settings.layered.tools.options.searchExa",
              },
              {
                value: "tavily",
                labelKey: "settings.layered.tools.options.searchTavily",
              },
              {
                value: "perplexity",
                labelKey: "settings.layered.tools.options.searchPerplexity",
              },
              {
                value: "brave",
                labelKey: "settings.layered.tools.options.searchBrave",
              },
              {
                value: "searxng",
                labelKey: "settings.layered.tools.options.searchSearxng",
              },
              {
                value: "duckduckgo",
                labelKey: "settings.layered.tools.options.searchDuckduckgo",
              },
            ],
          },
        },
        {
          key: "tools.webSearch.keyless",
          labelKey: "settings.layered.tools.fields.webSearchKeyless.label",
          hintKey: "settings.layered.tools.fields.webSearchKeyless.hint",
          control: { type: "boolean" },
        },
      ],
    },
    {
      advanced: true,
      fields: [
        {
          key: "tools.edit.mode",
          labelKey: "settings.layered.tools.fields.editMode.label",
          hintKey: "settings.layered.tools.fields.editMode.hint",
          control: {
            type: "enum",
            presentation: "select",
            options: [
              { value: "auto", labelKey: "settings.layered.tools.options.modeAuto" },
              {
                value: "hashline",
                labelKey: "settings.layered.tools.options.modeHashline",
              },
              {
                value: "replace",
                labelKey: "settings.layered.tools.options.modeReplace",
              },
              {
                value: "patch",
                labelKey: "settings.layered.tools.options.modePatch",
              },
            ],
          },
        },
        {
          key: "tools.edit.fuzzyMatch",
          labelKey: "settings.layered.tools.fields.fuzzyMatch.label",
          hintKey: "settings.layered.tools.fields.fuzzyMatch.hint",
          control: { type: "boolean" },
        },
        {
          key: "tools.edit.enforceSeenLines",
          labelKey: "settings.layered.tools.fields.enforceSeenLines.label",
          hintKey: "settings.layered.tools.fields.enforceSeenLines.hint",
          control: {
            type: "enum",
            presentation: "segmented",
            options: [
              { value: "off", labelKey: "settings.layered.options.off" },
              {
                value: "warn",
                labelKey: "settings.layered.tools.options.seenWarn",
              },
              {
                value: "strict",
                labelKey: "settings.layered.tools.options.seenStrict",
              },
            ],
          },
        },
        {
          key: "tools.lsp.idleTimeoutSec",
          labelKey: "settings.layered.tools.fields.lspIdleTimeoutSec.label",
          hintKey: "settings.layered.tools.fields.lspIdleTimeoutSec.hint",
          control: { type: "number", min: 10, max: 7200, suffix: "s" },
        },
        {
          key: "tools.webSearch.timeoutSec",
          labelKey: "settings.layered.tools.fields.webSearchTimeoutSec.label",
          hintKey: "settings.layered.tools.fields.webSearchTimeoutSec.hint",
          control: { type: "number", min: 5, max: 300, suffix: "s" },
        },
      ],
    },
  ],
};

/** Config namespaces a tab reads: its own plus those of fields it borrows from others. */
function tabNamespaces(tab: LayeredTabKind): readonly string[] {
  const namespaces = new Set<string>([tab]);
  for (const group of TAB_GROUPS[tab]) {
    for (const field of group.fields) {
      namespaces.add(field.key.slice(0, field.key.indexOf(".")));
    }
  }
  return [...namespaces];
}

function resolveDisplayScalar(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "default" in (value as Record<string, unknown>)
  ) {
    return (value as Record<string, unknown>).default;
  }
  return value;
}

function toLines(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function formatRoleOverridesSummary(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([k, v]) => k !== "default" && v !== undefined,
  );
  if (entries.length === 0) return null;
  return entries.map(([k, v]) => `${k}: ${String(v)}`).join(" · ");
}

export interface LayeredConfigTabProps {
  readonly namespace: LayeredTabKind;
  readonly cwdOverride?: string;
  readonly projectOnly?: boolean;
  readonly externalWriteScope?: WritableScope;
  readonly onExternalWriteScopeChange?: (scope: WritableScope) => void;
  readonly hideScopeBar?: boolean;
  /** Incrementing nonce to auto-expand the advanced section (e.g. from settings search). */
  readonly expandAdvancedNonce?: number;
  /** Optional footer strip embedded at the bottom of the first primary card. */
  readonly primaryFooterSlot?: ReactNode;
  /** Optional footer strips embedded by primary card index (0-based). */
  readonly groupFooterSlots?: Readonly<Record<number, ReactNode>>;
  /** Optional content rendered between the primary card(s) and the advanced disclosure. */
  readonly afterPrimarySlot?: ReactNode;
}

export function LayeredConfigTab({
  namespace,
  cwdOverride,
  projectOnly = false,
  externalWriteScope,
  onExternalWriteScopeChange,
  hideScopeBar = false,
  expandAdvancedNonce,
  primaryFooterSlot,
  groupFooterSlots,
  afterPrimarySlot,
}: LayeredConfigTabProps) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const projectCwd = projectOnly ? cwdOverride?.trim() || undefined : undefined;

  const [internalWriteScope, setInternalWriteScope] = useState<WritableScope>(
    projectOnly ? "local" : "global",
  );
  const writeScope = externalWriteScope ?? internalWriteScope;
  const setWriteScope = onExternalWriteScopeChange ?? setInternalWriteScope;

  const [entriesByKey, setEntriesByKey] = useState<Record<string, ConfigExplainEntry>>({});
  const [diagnostics, setDiagnostics] = useState<readonly ConfigDiagnosticItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    if (expandAdvancedNonce) {
      setAdvancedOpen(true);
    }
  }, [expandAdvancedNonce]);

  // Reset to global if project becomes unavailable (outside projectOnly mode)
  useEffect(() => {
    if (!projectOnly && !projectCwd && writeScope !== "global") {
      setWriteScope("global");
    }
  }, [projectOnly, projectCwd, writeScope, setWriteScope]);

  const loadSection = useCallback(async () => {
    if (connectionState !== "connected") return;
    try {
      const sections = await Promise.all(
        tabNamespaces(namespace).map((ns) =>
          getCoreClient().query<{ namespace: string; cwd?: string }, SectionOverviewResponse>({
            name: "config.section",
            params: {
              namespace: ns,
              ...(projectCwd ? { cwd: projectCwd } : {}),
            },
          }),
        ),
      );
      const map: Record<string, ConfigExplainEntry> = {};
      for (const section of sections) {
        for (const entry of section.entries ?? []) {
          map[entry.key] = entry;
        }
      }
      setEntriesByKey(map);
      setDiagnostics(sections.flatMap((section) => section.diagnostics ?? []));
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(formatUserError(err, t));
    } finally {
      setLoading(false);
    }
  }, [connectionState, namespace, projectCwd]);

  useEffect(() => {
    setLoading(true);
    void loadSection();
  }, [loadSection]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated") {
        void loadSection();
      }
    });
    return () => unsub();
  }, [connectionState, loadSection]);

  const updateKey = useCallback(
    async (key: string, value: unknown, allowedScopes: readonly WritableScope[]) => {
      if (connectionState !== "connected") return;
      if (!allowedScopes.includes(writeScope)) {
        // Never silently rewrite to global when the selected scope is unsupported.
        return;
      }
      const targetScope: WritableScope = writeScope;
      try {
        await getCoreClient().dispatch({
          name: "config.set",
          payload: {
            key,
            value,
            scope: targetScope,
            ...(targetScope !== "global" && projectCwd ? { cwd: projectCwd } : {}),
          },
        });
        setErrorMsg(null);
        await loadSection();
      } catch (err) {
        setErrorMsg(formatUserError(err, t));
      }
    },
    [connectionState, writeScope, projectCwd, loadSection],
  );

  const unsetKey = useCallback(
    async (key: string, scope: WritableScope) => {
      if (connectionState !== "connected") return;
      try {
        await getCoreClient().dispatch({
          name: "config.unset",
          payload: {
            key,
            scope,
            ...(scope !== "global" && projectCwd ? { cwd: projectCwd } : {}),
          },
        });
        setErrorMsg(null);
        await loadSection();
      } catch (err) {
        setErrorMsg(formatUserError(err, t));
      }
    },
    [connectionState, projectCwd, loadSection],
  );

  const scopeOptions: SegmentedOption<WritableScope>[] = useMemo(() => {
    const items: SegmentedOption<WritableScope>[] = [];
    if (!projectOnly) {
      items.push({ value: "global", label: t("settings.layered.layers.global") });
    }
    items.push(
      {
        value: "project",
        label: t("settings.layered.layers.project"),
        disabled: !projectCwd || namespace === "notifications",
      },
      {
        value: "local",
        label: t("settings.layered.layers.local"),
        disabled: !projectCwd || namespace === "notifications",
      },
    );
    return items;
  }, [t, projectOnly, projectCwd, namespace]);

  const groups = TAB_GROUPS[namespace];
  const primaryGroups = groups.filter((g) => !g.advanced);
  const advancedGroups = groups.filter((g) => g.advanced);

  useEffect(() => {
    const hasCustomAdvanced = advancedGroups.some((g) =>
      g.fields.some((f) => {
        const entry = entriesByKey[f.key];
        return Boolean(
          entry?.layers.some((l) => l.layer === writeScope && l.defined),
        );
      }),
    );
    if (hasCustomAdvanced) {
      setAdvancedOpen(true);
    }
  }, [advancedGroups, entriesByKey, writeScope]);

  const renderGroupCard = (
    group: FieldGroupSpec,
    idx: number,
    cardFooter?: ReactNode,
  ) => {
    const visibleFields = group.fields.filter((field) => {
      if (!projectOnly) return true;
      const entry = entriesByKey[field.key];
      if (!entry) return true;
      return entry.allowedScopes.some((s) => s !== "global");
    });
    if (visibleFields.length === 0) return null;

    return (
      <section key={group.titleKey ?? `group-${idx}`}>
        {group.titleKey && (
          <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {t(group.titleKey)}
          </div>
        )}
        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {visibleFields.map((field) => {
            const entry = entriesByKey[field.key];
            const allowedScopes = entry?.allowedScopes ?? ["global"];
            const scopeAllowed = allowedScopes.includes(writeScope);
            const source: ConfigLayer = entry?.source ?? "default";
            const isProjectOverridden =
              source === "local" || source === "project";
            const showSourceBadge =
              (projectOnly && isProjectOverridden) || source === "compat";
            const rawVal = resolveDisplayScalar(
              entry?.value ?? entry?.defaultValue,
            );
            const roleOverridesSummary = formatRoleOverridesSummary(
              entry?.value,
            );
            const definedInWriteScope = Boolean(
              entry?.layers.some((l) => l.layer === writeScope && l.defined),
            );
            const canReset = definedInWriteScope && scopeAllowed;
            const allowedScopeLabels = allowedScopes
              .map((s) => t(`settings.layered.layers.${s}`))
              .join(" / ");
            const unsupportedScopeReason = !scopeAllowed
              ? t("settings.layered.unsupportedScopeHint", {
                  scope: t(`settings.layered.layers.${writeScope}`),
                  allowed: allowedScopeLabels,
                })
              : undefined;

            return (
              <div
                key={field.key}
                className={cn(
                  "flex items-center justify-between gap-4 px-4 py-3 transition-opacity duration-[120ms]",
                  field.control.type === "lines" && "flex-wrap gap-y-2",
                  !scopeAllowed && "opacity-60",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--fg)]">
                      {t(field.labelKey)}
                    </span>
                    {showSourceBadge && (
                      <span
                        className={cn(
                          "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                          layerBadgeClass(
                            projectOnly
                              ? isProjectOverridden
                                ? "local"
                                : "global"
                              : source,
                          ),
                        )}
                      >
                        {projectOnly
                          ? isProjectOverridden
                            ? t("projectSettings.overrideBadge")
                            : t("projectSettings.inheritedBadge")
                          : t(`settings.layered.layers.${source}`)}
                      </span>
                    )}
                    {roleOverridesSummary && (
                      <Tooltip content={roleOverridesSummary}>
                        <span className="inline-flex h-[18px] shrink-0 cursor-default items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                          {t("settings.layered.perRoleBadge")}
                        </span>
                      </Tooltip>
                    )}
                  </div>
                  <div className="mt-0.5 text-[12px] leading-4 text-[var(--fg-subtle)]">
                    {unsupportedScopeReason ?? t(field.hintKey)}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {/* Fixed-width reset slot to guarantee zero layout shift */}
                  <div className="flex w-6 justify-center">
                    <IconButton
                      label={t("settings.layered.resetKey", {
                        layer: t(`settings.layered.layers.${writeScope}`),
                      })}
                      onClick={() => void unsetKey(field.key, writeScope)}
                      disabled={!canReset || loading}
                      className={cn(
                        "size-6 transition-opacity duration-[120ms]",
                        canReset
                          ? "opacity-100"
                          : "pointer-events-none opacity-0",
                      )}
                    >
                      <RotateCcw className="size-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>

                  {field.control.type === "boolean" && (
                    <Switch
                      aria-label={t(field.labelKey)}
                      checked={Boolean(rawVal)}
                      disabled={!scopeAllowed || loading}
                      onCheckedChange={(checked) =>
                        void updateKey(field.key, checked, allowedScopes)
                      }
                    />
                  )}

                  {field.control.type === "enum" &&
                    field.control.presentation === "segmented" && (
                      <SegmentedControl<string>
                        ariaLabel={t(field.labelKey)}
                        value={String(
                          rawVal ?? field.control.options[0]?.value ?? "",
                        )}
                        onValueChange={(next) => {
                          if (!scopeAllowed) return;
                          void updateKey(field.key, next, allowedScopes);
                        }}
                        options={field.control.options.map((opt) => ({
                          value: opt.value,
                          label: t(opt.labelKey),
                          disabled: !scopeAllowed || loading,
                        }))}
                      />
                    )}

                  {field.control.type === "enum" &&
                    field.control.presentation !== "segmented" && (
                      <Select
                        aria-label={t(field.labelKey)}
                        value={String(
                          rawVal ?? field.control.options[0]?.value ?? "",
                        )}
                        disabled={!scopeAllowed || loading}
                        onValueChange={(next) =>
                          void updateKey(field.key, next, allowedScopes)
                        }
                        options={field.control.options.map((opt) => ({
                          value: opt.value,
                          label: t(opt.labelKey),
                        }))}
                        className="w-[132px]"
                      />
                    )}

                  {field.control.type === "number" &&
                    (() => {
                      const numCtrl = field.control;
                      return (
                        <div className="flex items-center gap-1.5">
                          <Input
                            size="sm"
                            tabular
                            type="number"
                            aria-label={t(field.labelKey)}
                            min={numCtrl.min}
                            max={numCtrl.max}
                            step={numCtrl.step ?? 1}
                            disabled={!scopeAllowed || loading}
                            {...(numCtrl.unlimited
                              ? { placeholder: t("settings.layered.options.unlimited") }
                              : {})}
                            value={
                              drafts[field.key] ??
                              (typeof rawVal === "number"
                                ? String(rawVal)
                                : "")
                            }
                            onChange={(e) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [field.key]: e.target.value,
                              }))
                            }
                            onBlur={() => {
                              const draft = drafts[field.key];
                              setDrafts((prev) => {
                                const next = { ...prev };
                                delete next[field.key];
                                return next;
                              });
                              if (draft === undefined) return;
                              if (draft.trim() === "") {
                                // Clearing an "unlimited" field removes the cap.
                                if (numCtrl.unlimited && rawVal !== "unlimited") {
                                  void updateKey(field.key, "unlimited", allowedScopes);
                                }
                                return;
                              }
                              const num = Number(draft);
                              if (
                                Number.isInteger(num) &&
                                num >= numCtrl.min &&
                                (numCtrl.max === undefined || num <= numCtrl.max) &&
                                num !== rawVal
                              ) {
                                void updateKey(field.key, num, allowedScopes);
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                (e.currentTarget as HTMLInputElement).blur();
                              }
                            }}
                            className={cn("text-right", numCtrl.unlimited ? "w-[92px]" : "w-[76px]")}
                          />
                          {numCtrl.suffix && (
                            <span className="w-6 text-[11.5px] text-[var(--fg-subtle)]">
                              {numCtrl.suffix}
                            </span>
                          )}
                        </div>
                      );
                    })()}
                </div>
                {field.control.type === "lines" && (
                  <Textarea
                    aria-label={t(field.labelKey)}
                    disabled={!scopeAllowed || loading}
                    spellCheck={false}
                    value={drafts[field.key] ?? toLines(rawVal).join("\n")}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))
                    }
                    onBlur={() => {
                      const draft = drafts[field.key];
                      if (draft === undefined) return;
                      setDrafts((prev) => {
                        const next = { ...prev };
                        delete next[field.key];
                        return next;
                      });
                      const lines = draft.split("\n").map((l) => l.trim()).filter(Boolean);
                      if (lines.join("\n") !== toLines(rawVal).join("\n")) {
                        void updateKey(field.key, lines, allowedScopes);
                      }
                    }}
                  />
                )}
              </div>
            );
          })}
          {cardFooter}
        </div>
      </section>
    );
  };

  return (
    <div className="space-y-4">
      {!hideScopeBar && projectOnly && (
        <div className="flex items-center justify-end">
          <SegmentedControl<WritableScope>
            size="sm"
            ariaLabel={t("settings.layered.writeTargetLabel")}
            value={writeScope}
            onValueChange={setWriteScope}
            options={scopeOptions}
          />
        </div>
      )}

      {/* Validation diagnostics banner */}
      {diagnostics.length > 0 && (
        <div className="rounded-[12px] border border-[color-mix(in_srgb,var(--warning)_28%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_8%,var(--surface-raised))] px-4 py-3">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--warning)]">
            <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span>
              {t("settings.layered.diagnosticsTitle", {
                count: diagnostics.length,
              })}
            </span>
          </div>
          <ul className="mt-1.5 space-y-1 text-[11.5px] text-[var(--fg-muted)]">
            {diagnostics.map((d, idx) => (
              <li key={`${d.key}-${d.layer}-${idx}`} className="font-mono text-[11px]">
                {d.key} ({t(`settings.layered.layers.${d.layer}`)}): {d.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {errorMsg && (
        <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_30%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,var(--surface-raised))] px-3.5 py-2 text-[12px] text-[var(--danger)]">
          {errorMsg}
        </div>
      )}

      <div className="space-y-5">
        {primaryGroups.map((group, idx) =>
          renderGroupCard(
            group,
            idx,
            groupFooterSlots?.[idx] ??
              (idx === 0 ? primaryFooterSlot : undefined),
          ),
        )}
      </div>

      {afterPrimarySlot}

      {advancedGroups.length > 0 && (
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
            <span>
              {namespace === "tools"
                ? t("settings.layered.tools.advancedToggle")
                : t("settings.layered.advancedToggle")}
            </span>
          </button>
          <div className="ui-disclosure" data-open={advancedOpen}>
            <div className="ui-disclosure-inner">
              <div className="space-y-5 pt-2">
                {advancedGroups.map((group, idx) =>
                  renderGroupCard(
                    group,
                    primaryGroups.length + idx,
                    groupFooterSlots?.[primaryGroups.length + idx],
                  ),
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
