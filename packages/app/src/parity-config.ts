import * as os from "node:os";
import type { ThinkingLevel } from "@mira/runtime-api";
import { resolveTeamMaxConcurrent } from "./agent-scheduler.ts";
import {
  getRegisteredLayeredConfigService,
  isPlainObject,
  LayeredConfigService,
  resolveForRole,
  type ConfigLayer,
  type EffectiveConfigSnapshot,
  type LeadCandidateEntry,
  type WritableConfigScope,
} from "./config/index.ts";
import {
  resolveDefaultMiraConfigPath,
  type MiraConfigStore,
} from "./mira-config.ts";

export interface InboxParityConfig {
  readonly userPromptFirst: boolean;
  readonly steerWhileRunning: boolean;
  readonly mergeWindowMs: number;
  readonly maxItemChars: number;
  readonly pauseAfterUserAbort: boolean;
}

export const DEFAULT_INBOX_PARITY_CONFIG: InboxParityConfig = {
  userPromptFirst: true,
  steerWhileRunning: true,
  mergeWindowMs: 1500,
  maxItemChars: 6000,
  pauseAfterUserAbort: true,
};

export interface ModelRoleEntry {
  readonly model: string;
  readonly label?: string;
}

export interface TeamParityConfig {
  readonly enabled: boolean;
  readonly maxEffort: ThinkingLevel;
  readonly perCallModelEnabled: boolean;
  readonly perCallModelAllow: readonly string[];
  readonly showResolvedModel: boolean;
  readonly maxConcurrent: number | null;
  readonly maxDepth: number;
  readonly agentIdleTtlMs: number;
  readonly waitTimeoutSec: number;
  readonly yieldReminderMax: number;
  readonly yieldSchemaMode: "permissive" | "strict";
  readonly yieldSchemaRetries: number;
  readonly restoreOnRestart: boolean;
  readonly subagentAsk: "lead" | "user";
  readonly approvalRouting: "user" | "lead";
  readonly directFixEnabled: boolean;
  readonly isolationApply: "patch" | "retain" | "auto";
  readonly isolationRoot?: string;
  readonly agentSoftRequestBudget?: number;
  readonly agentCompactionThreshold?: number;
  readonly replyMaxChars?: number;
}

export const DEFAULT_TEAM_PARITY_CONFIG: TeamParityConfig = {
  enabled: true,
  maxEffort: "high",
  perCallModelEnabled: false,
  perCallModelAllow: [],
  showResolvedModel: true,
  maxConcurrent: null,
  maxDepth: 2,
  agentIdleTtlMs: 1_500_000,
  waitTimeoutSec: 600,
  yieldReminderMax: 3,
  yieldSchemaMode: "permissive",
  yieldSchemaRetries: 2,
  restoreOnRestart: true,
  subagentAsk: "lead",
  approvalRouting: "user",
  directFixEnabled: true,
  isolationApply: "patch",
};

export interface AgentsParityConfig {
  readonly paths: readonly string[];
  readonly disabled: readonly string[];
  /** Display order of team roles (`agents.order`); empty when unset. */
  readonly order: readonly string[];
  readonly defaultRole: string;
  readonly ompCompatEnabled: boolean;
}

export const DEFAULT_AGENTS_PARITY_CONFIG: AgentsParityConfig = {
  paths: [],
  disabled: [],
  order: [],
  defaultRole: "task",
  ompCompatEnabled: true,
};

export interface LeadModelOverrideParityConfig {
  readonly enabled: boolean;
  readonly allow: readonly string[];
}

export const DEFAULT_LEAD_MODEL_OVERRIDE_PARITY_CONFIG: LeadModelOverrideParityConfig = {
  enabled: false,
  allow: [],
};

/**
 * Resolves the shared `LayeredConfigService` for the given `MiraConfigStore`
 * (or default global config path), creating and registering one on demand.
 */
export function resolveLayeredConfigService(
  configStore?: MiraConfigStore,
): LayeredConfigService {
  const globalConfigPath = configStore?.filePath ?? resolveDefaultMiraConfigPath();
  const existing = getRegisteredLayeredConfigService(globalConfigPath);
  if (existing) {
    return existing;
  }
  return new LayeredConfigService({
    globalConfigPath,
    homeDir: os.homedir(),
  });
}

function getSnapshotFor(
  configStore?: MiraConfigStore,
  cwd?: string,
): EffectiveConfigSnapshot {
  return resolveLayeredConfigService(configStore).getSnapshot(cwd);
}

/**
 * Returns the merged configuration view (including non-unified top-level keys
 * such as `git`/`projects` alongside validated unified namespaces) directly from
 * `LayeredConfigService`'s in-memory snapshot without performing duplicate disk reads.
 */
export function loadLayeredRawConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): Record<string, unknown> {
  const snap = getSnapshotFor(configStore, cwd);
  return {
    ...snap.rawMerged,
    ...(snap.config as unknown as Record<string, unknown>),
  };
}

/**
 * Resolves a value that may either be a primitive or a per-role map
 * `{ default: <val>, <role>: <val> }`.
 */
export function resolvePerRoleValue<T>(
  raw: unknown,
  role: string | undefined,
  validate: (v: unknown) => v is T,
): T | undefined {
  if (validate(raw)) return raw;
  if (isPlainObject(raw)) {
    if (role && validate(raw[role])) {
      return raw[role] as T;
    }
    if (validate(raw.default)) {
      return raw.default as T;
    }
  }
  return undefined;
}

export function readInboxParityConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): InboxParityConfig {
  const inbox = getSnapshotFor(configStore, cwd).config.inbox;
  return {
    userPromptFirst: inbox.userPromptFirst,
    steerWhileRunning: inbox.steerWhileRunning,
    mergeWindowMs: inbox.mergeWindowMs,
    maxItemChars: inbox.maxItemChars,
    pauseAfterUserAbort: inbox.pauseAfterUserAbort,
  };
}

export function readAgentsParityConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): AgentsParityConfig {
  const snap = getSnapshotFor(configStore, cwd);
  const { agents, compat } = snap.config;
  const hasExplicitPaths =
    (isPlainObject(snap.layerMaps.global.agents) &&
      Array.isArray(snap.layerMaps.global.agents.paths)) ||
    (isPlainObject(snap.layerMaps.project.agents) &&
      Array.isArray(snap.layerMaps.project.agents.paths)) ||
    (isPlainObject(snap.layerMaps.local.agents) &&
      Array.isArray(snap.layerMaps.local.agents.paths)) ||
    Boolean(compat.omp.paths.globalAgents || compat.omp.paths.projectAgents);

  const legacyDisabled =
    isPlainObject(snap.rawMerged.team) &&
    Array.isArray(snap.rawMerged.team.disabledAgents)
      ? snap.rawMerged.team.disabledAgents.filter(
          (x): x is string => typeof x === "string" && x.trim().length > 0,
        )
      : [];
  const disabled =
    agents.disabled.length > 0
      ? agents.disabled
      : legacyDisabled.length > 0
        ? legacyDisabled
        : DEFAULT_AGENTS_PARITY_CONFIG.disabled;

  return {
    paths: hasExplicitPaths ? agents.paths : DEFAULT_AGENTS_PARITY_CONFIG.paths,
    disabled,
    order: agents.order ?? [],
    defaultRole: agents.default,
    ompCompatEnabled: compat.omp.enabled,
  };
}

export function readTeamParityConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
  role?: string,
): TeamParityConfig {
  const team = getSnapshotFor(configStore, cwd).config.team;

  const agentIdleTtlMs =
    resolveForRole<number>(
      team.agentIdleTtlMs,
      role,
      DEFAULT_TEAM_PARITY_CONFIG.agentIdleTtlMs,
    ) ?? DEFAULT_TEAM_PARITY_CONFIG.agentIdleTtlMs;
  const yieldReminderMax =
    resolveForRole<number>(
      team.yield.reminderMax,
      role,
      DEFAULT_TEAM_PARITY_CONFIG.yieldReminderMax,
    ) ?? DEFAULT_TEAM_PARITY_CONFIG.yieldReminderMax;
  const yieldSchemaMode =
    resolveForRole<"permissive" | "strict">(
      team.yield.schemaMode,
      role,
      DEFAULT_TEAM_PARITY_CONFIG.yieldSchemaMode,
    ) ?? DEFAULT_TEAM_PARITY_CONFIG.yieldSchemaMode;
  const yieldSchemaRetries =
    resolveForRole<number>(
      team.yield.schemaRetries,
      role,
      DEFAULT_TEAM_PARITY_CONFIG.yieldSchemaRetries,
    ) ?? DEFAULT_TEAM_PARITY_CONFIG.yieldSchemaRetries;
  const subagentAsk =
    resolveForRole<"lead" | "user">(
      team.subagentAsk,
      role,
      DEFAULT_TEAM_PARITY_CONFIG.subagentAsk,
    ) ?? DEFAULT_TEAM_PARITY_CONFIG.subagentAsk;
  const agentSoftRequestBudget = resolveForRole<number>(
    team.agentSoftRequestBudget,
    role,
  );
  const agentCompactionThreshold = resolveForRole<number>(
    team.agentCompactionThreshold,
    role,
  );
  const replyMaxChars = resolveForRole<number>(team.watch.replyMaxChars, role);

  return {
    enabled: team.enabled,
    maxEffort: team.maxEffort,
    perCallModelEnabled: team.perCallModel.enabled,
    perCallModelAllow: team.perCallModel.allow,
    showResolvedModel: team.showResolvedModel,
    maxConcurrent: resolveTeamMaxConcurrent(team.maxConcurrent),
    maxDepth: team.maxDepth,
    agentIdleTtlMs: Math.floor(agentIdleTtlMs),
    waitTimeoutSec: team.wait.timeoutSec,
    yieldReminderMax: Math.floor(yieldReminderMax),
    yieldSchemaMode,
    yieldSchemaRetries: Math.floor(yieldSchemaRetries),
    restoreOnRestart: team.restoreOnRestart,
    subagentAsk,
    approvalRouting: team.approvalRouting,
    directFixEnabled: team.directFix.enabled,
    isolationApply: team.isolation.apply,
    ...(team.isolation.root ? { isolationRoot: team.isolation.root } : {}),
    ...(agentSoftRequestBudget !== undefined
      ? { agentSoftRequestBudget: Math.floor(agentSoftRequestBudget) }
      : {}),
    ...(agentCompactionThreshold !== undefined
      ? { agentCompactionThreshold }
      : {}),
    ...(replyMaxChars !== undefined
      ? { replyMaxChars: Math.floor(replyMaxChars) }
      : {}),
  };
}

export interface ModelRoleLayeredEntry {
  readonly model: string;
  readonly label?: string;
  readonly source: ConfigLayer;
  readonly definedScopes: readonly WritableConfigScope[];
  readonly hasCompatFallback: boolean;
  readonly layerValues: Partial<Record<ConfigLayer, ModelRoleEntry>>;
}

export interface RoleEffectiveGuardrails {
  readonly softRequestBudget?: number;
  readonly compactionThreshold?: number;
  readonly hardCap?: number;
  readonly handoffNoticeAt?: number;
  readonly replyMaxChars?: number;
}

export function readModelRolesLayeredConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): Record<string, ModelRoleLayeredEntry> {
  const snap = getSnapshotFor(configStore, cwd);
  const byName = new Map<
    string,
    {
      model: string;
      label?: string;
      source: ConfigLayer;
      definedScopes: WritableConfigScope[];
      hasCompatFallback: boolean;
      layerValues: Partial<Record<ConfigLayer, ModelRoleEntry>>;
    }
  >();
  const layers: readonly ConfigLayer[] = ["compat", "global", "project", "local"];

  for (const layer of layers) {
    const rawRoles = snap.layerMaps[layer]?.modelRoles;
    if (!isPlainObject(rawRoles)) continue;
    for (const [name, value] of Object.entries(rawRoles)) {
      const trimmedName = name.trim();
      if (!trimmedName) continue;
      let parsedEntry: ModelRoleEntry | undefined;
      if (typeof value === "string" && value.trim().length > 0) {
        parsedEntry = { model: value.trim() };
      } else if (
        isPlainObject(value) &&
        typeof value.model === "string" &&
        value.model.trim().length > 0
      ) {
        const rawLabel =
          typeof value.label === "string" && value.label.trim().length > 0
            ? value.label.trim()
            : undefined;
        parsedEntry = {
          model: value.model.trim(),
          ...(rawLabel ? { label: rawLabel } : {}),
        };
      }
      if (!parsedEntry) continue;

      const prev = byName.get(trimmedName);
      const mergedLabel = parsedEntry.label ?? prev?.label;
      const definedScopes: WritableConfigScope[] = prev
        ? [...prev.definedScopes]
        : [];
      if (layer === "global" || layer === "project" || layer === "local") {
        if (!definedScopes.includes(layer)) {
          definedScopes.push(layer);
        }
      }
      byName.set(trimmedName, {
        model: parsedEntry.model,
        ...(mergedLabel ? { label: mergedLabel } : {}),
        source: layer,
        definedScopes,
        hasCompatFallback:
          layer === "compat" || Boolean(prev?.hasCompatFallback),
        layerValues: {
          ...(prev?.layerValues ?? {}),
          [layer]: parsedEntry,
        },
      });
    }
  }

  const out: Record<string, ModelRoleLayeredEntry> = {};
  for (const [name, entry] of byName.entries()) {
    out[name] = entry;
  }
  return out;
}

export function readModelRolesConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): Record<string, ModelRoleEntry> {
  const layered = readModelRolesLayeredConfig(configStore, cwd);
  const out: Record<string, ModelRoleEntry> = {};
  for (const [name, entry] of Object.entries(layered)) {
    out[name] = {
      model: entry.model,
      ...(entry.label ? { label: entry.label } : {}),
    };
  }
  return out;
}

export type RetryFallbackOn = "any" | "usage-limit" | "except-usage-limit";
export type RetryFallbackRevertPolicy = "cooldown-expiry" | "never";

export const DEFAULT_RETRY_MAX_DELAY_MS = 300_000;

export interface ModelFallbackConfig {
  /** `retry.modelFallback`; unset means enabled. */
  readonly enabled: boolean;
  /** Effective `retry.fallbackChains` keyed by role, `provider/model`, or `provider/*`. */
  readonly chains: Readonly<Record<string, readonly string[]>>;
  /** Which error classes may trigger switching to a fallback model. */
  readonly fallbackOn: RetryFallbackOn;
  /** Maximum retry wait in ms (`0` disables the fail-fast ceiling). */
  readonly maxDelayMs: number;
  /** When to revert back to the original primary model after a fallback. */
  readonly fallbackRevertPolicy: RetryFallbackRevertPolicy;
  /** Whether authoritative provider reset times may wait past `maxDelayMs` when no fallback succeeds. */
  readonly waitForUsageReset: boolean;
}

export function readModelFallbackConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): ModelFallbackConfig {
  const retry = getSnapshotFor(configStore, cwd).config.retry;
  const rawMaxDelay = retry?.maxDelayMs;
  const maxDelayMs =
    typeof rawMaxDelay === "number" && Number.isFinite(rawMaxDelay) && rawMaxDelay >= 0
      ? rawMaxDelay
      : DEFAULT_RETRY_MAX_DELAY_MS;
  return {
    enabled: retry?.modelFallback !== false,
    chains: retry?.fallbackChains ?? {},
    fallbackOn: retry?.fallbackOn ?? "any",
    maxDelayMs,
    fallbackRevertPolicy: retry?.fallbackRevertPolicy ?? "cooldown-expiry",
    waitForUsageReset: retry?.waitForUsageReset === true,
  };
}

/** Effective `modelRoleOrder` (highest layer wins); empty when unset. */
export function readModelRoleOrder(
  configStore?: MiraConfigStore,
  cwd?: string,
): readonly string[] {
  return getSnapshotFor(configStore, cwd).config.modelRoleOrder ?? [];
}

export function readRoleEffectiveGuardrails(
  configStore: MiraConfigStore | undefined,
  cwd: string | undefined,
  roleName: string,
): RoleEffectiveGuardrails {
  const team = getSnapshotFor(configStore, cwd).config.team;
  const softRequestBudget = resolveForRole<number>(
    team.agentSoftRequestBudget,
    roleName,
  );
  const compactionThreshold = resolveForRole<number>(
    team.agentCompactionThreshold,
    roleName,
  );
  const hardCap = resolveForRole<number>(team.watch.hardCap, roleName);
  const handoffNoticeAt = resolveForRole<number>(
    team.watch.handoffNoticeAt,
    roleName,
  );
  const replyMaxChars = resolveForRole<number>(
    team.watch.replyMaxChars,
    roleName,
  );

  return {
    ...(softRequestBudget !== undefined
      ? { softRequestBudget: Math.floor(softRequestBudget) }
      : {}),
    ...(compactionThreshold !== undefined ? { compactionThreshold } : {}),
    ...(hardCap !== undefined ? { hardCap: Math.floor(hardCap) } : {}),
    ...(handoffNoticeAt !== undefined ? { handoffNoticeAt } : {}),
    ...(replyMaxChars !== undefined
      ? { replyMaxChars: Math.floor(replyMaxChars) }
      : {}),
  };
}

export interface LeadCandidatesLayeredState {
  readonly candidates: readonly LeadCandidateEntry[];
  readonly source: ConfigLayer;
  readonly definedScopes: readonly WritableConfigScope[];
  readonly layerValues: Partial<Record<WritableConfigScope, readonly LeadCandidateEntry[]>>;
  readonly routerRole: string;
  readonly routerConfiguredModel?: string;
  readonly routerTimeoutMs: number;
}

function parseRawLeadCandidateList(raw: unknown): LeadCandidateEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: LeadCandidateEntry[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push({ model: item.trim() });
    } else if (
      isPlainObject(item) &&
      typeof item.model === "string" &&
      item.model.trim().length > 0
    ) {
      const when =
        typeof item.when === "string" && item.when.trim().length > 0
          ? item.when.trim()
          : undefined;
      // Backward compatible: existing config without an enabled field defaults to enabled.
      const enabled = item.enabled !== false;
      const fallbacks = Array.isArray(item.fallbacks)
        ? item.fallbacks.flatMap((f) =>
            typeof f === "string" && f.trim().length > 0 ? [f.trim()] : [],
          )
        : [];
      out.push({
        model: item.model.trim(),
        ...(when ? { when } : {}),
        ...(enabled ? {} : { enabled }),
        ...(fallbacks.length > 0 ? { fallbacks } : {}),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

export function readLeadModelOverrideParityConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): LeadModelOverrideParityConfig {
  const override = getSnapshotFor(configStore, cwd).config.session.leadModelOverride;
  return {
    enabled: override.enabled,
    allow: override.allow,
  };
}

export function readLeadCandidatesLayeredConfig(
  configStore?: MiraConfigStore,
  cwd?: string,
): LeadCandidatesLayeredState {
  const snap = getSnapshotFor(configStore, cwd);
  const scopes: readonly WritableConfigScope[] = ["global", "project", "local"];
  const layerValues: Partial<Record<WritableConfigScope, readonly LeadCandidateEntry[]>> = {};
  const definedScopes = new Set<WritableConfigScope>();
  let effectiveCandidates: readonly LeadCandidateEntry[] = [];
  let effectiveSource: ConfigLayer = "default";
  let effectiveRouterModel: string | undefined;

  for (const scope of scopes) {
    const layerSession = snap.layerMaps[scope]?.session;
    const rawList = isPlainObject(layerSession)
      ? layerSession.leadCandidates
      : undefined;
    const parsed = parseRawLeadCandidateList(rawList);
    if (parsed) {
      layerValues[scope] = parsed;
      definedScopes.add(scope);
      effectiveCandidates = parsed;
      effectiveSource = scope;
    }
    const rawRouter = isPlainObject(layerSession)
      ? layerSession.leadRouter
      : undefined;
    if (
      isPlainObject(rawRouter) &&
      typeof rawRouter.model === "string" &&
      rawRouter.model.trim().length > 0
    ) {
      definedScopes.add(scope);
      effectiveRouterModel = rawRouter.model.trim();
      if (effectiveSource === "default") {
        effectiveSource = scope;
      }
    }
  }

  return {
    candidates: effectiveCandidates,
    source: effectiveSource,
    definedScopes: [...definedScopes],
    layerValues,
    routerRole: snap.config.session.leadRouter.modelRole,
    ...(effectiveRouterModel
      ? { routerConfiguredModel: effectiveRouterModel }
      : {}),
    routerTimeoutMs: snap.config.session.leadRouter.timeoutMs,
  };
}

export interface FallbackChainWarning {
  readonly scope: "role" | "model" | "provider" | "leadCandidate";
  readonly key: string;
  readonly provider: string;
  readonly message: string;
}

function extractSpecProvider(rawSpec: string | undefined): string | undefined {
  if (typeof rawSpec !== "string") return undefined;
  const trimmed = rawSpec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slash).trim();
  const rest = trimmed.slice(slash + 1).trim();
  if (!provider || !rest) return undefined;
  return provider;
}

export function detectSingleProviderFallbackWarnings(input: {
  readonly chains: Readonly<Record<string, readonly string[]>>;
  readonly rolePrimaryModels?: Readonly<Record<string, string | undefined>>;
  readonly leadCandidates?: readonly {
    readonly model: string;
    readonly fallbacks?: readonly string[];
  }[];
}): readonly FallbackChainWarning[] {
  const warnings: FallbackChainWarning[] = [];

  for (const [key, list] of Object.entries(input.chains)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const entryProviders = list
      .map((item) => extractSpecProvider(item))
      .filter((p): p is string => Boolean(p));
    if (entryProviders.length === 0) continue;

    let scope: "role" | "model" | "provider" = "role";
    let primaryProvider: string | undefined;
    const slash = key.indexOf("/");
    if (slash > 0 && slash < key.length - 1) {
      const keyProvider = key.slice(0, slash).trim();
      const keyRest = key.slice(slash + 1).trim();
      if (keyProvider && keyRest) {
        primaryProvider = keyProvider;
        scope = keyRest === "*" ? "provider" : "model";
      }
    } else {
      primaryProvider = extractSpecProvider(input.rolePrimaryModels?.[key]);
      if (!primaryProvider && entryProviders.length >= 2) {
        const first = entryProviders[0]!;
        if (entryProviders.every((p) => p === first)) {
          primaryProvider = first;
        }
      }
    }

    if (primaryProvider && entryProviders.every((p) => p === primaryProvider)) {
      warnings.push({
        scope,
        key,
        provider: primaryProvider,
        message: `备用模型链 "${key}" 的所有候选均来自同一渠道 "${primaryProvider}"；当该渠道发生账号级配额耗尽或登录失效时将无法切换到其他可用渠道，建议补充跨渠道备用模型。`,
      });
    }
  }

  const leadCandidates = input.leadCandidates;
  if (leadCandidates) {
    for (const candidate of leadCandidates) {
      const fallbacks = candidate.fallbacks;
      if (!fallbacks || fallbacks.length === 0) continue;
      const primaryProvider = extractSpecProvider(candidate.model);
      if (!primaryProvider) continue;
      const fbProviders = fallbacks
        .map((item: string) => extractSpecProvider(item))
        .filter((p): p is string => Boolean(p));
      if (fbProviders.length > 0 && fbProviders.every((p: string) => p === primaryProvider)) {
        warnings.push({
          scope: "leadCandidate",
          key: candidate.model,
          provider: primaryProvider,
          message: `主控候选 "${candidate.model}" 的所有备用模型均来自同一渠道 "${primaryProvider}"；当该渠道发生账号级配额耗尽或登录失效时将无法切换到其他可用渠道，建议补充跨渠道备用模型。`,
        });
      }
    }
  }

  return warnings;
}
