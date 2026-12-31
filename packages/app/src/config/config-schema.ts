import { PRIVACY_MODEL_IDS } from "@mira/privacy-api";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelRef, PermissionMode, ThinkingLevel } from "@mira/runtime-api";
import { z } from "zod";

export function defaultCommandsDirs(): string[] {
  const miraHome = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  return [".mira/commands", path.join(miraHome, "commands")];
}

export type ConfigLayer = "default" | "compat" | "global" | "project" | "local";
export type WritableConfigScope = "global" | "project" | "local";

export type ConfigDiagnosticCategory =
  | "deprecated"
  | "unknown"
  | "invalid"
  | "scope";

export type DeprecatedConfigKind = "removed" | "moved";

export interface ConfigDiagnostic {
  readonly key: string;
  readonly layer: ConfigLayer;
  readonly filePath?: string;
  readonly rawValue?: unknown;
  readonly fallbackValue?: unknown;
  readonly reason: string;
  readonly severity: "warning" | "error";
  readonly category: ConfigDiagnosticCategory;
  readonly fix?: string;
  readonly deprecationKind?: DeprecatedConfigKind;
  readonly replacementKey?: string;
  readonly fixable?: boolean;
}

export interface ConfigDoctorMigrationMutation {
  readonly action: "set" | "delete";
  readonly key: string;
  readonly value?: unknown;
  /** Optional dotted key path where `commentLines` should be attached as a YAML comment. */
  readonly commentTargetKey?: string;
  /** Comment lines (without leading `#`) to preserve on `commentTargetKey` if feasible. */
  readonly commentLines?: readonly string[];
}

export interface DeprecatedKeyMigrationContext {
  readonly key: string;
  readonly rawValue: unknown;
  readonly layer: WritableConfigScope;
  readonly currentDoc: Readonly<Record<string, unknown>>;
}

export interface DeprecatedKeyMigrationPlan {
  readonly summary: string;
  readonly mutations: readonly ConfigDoctorMigrationMutation[];
  readonly preservedComments?: readonly string[];
}

export interface DeprecatedConfigEntry {
  readonly key: string;
  readonly kind: DeprecatedConfigKind;
  /** Model- and user-neutral English reason without internal ADR numbers. */
  readonly reason: string;
  /** Replacement configuration key when `kind === "moved"`. */
  readonly replacementKey?: string;
  /** Manual remediation hint when automatic migration is unavailable. */
  readonly manualFixHint?: string;
  /** Restrict automatic migration to specific writable scopes (defaults to all writable scopes). */
  readonly migrateScopes?: readonly WritableConfigScope[];
  /**
   * Optional deterministic migration planner. Returns `null` when `rawValue`
   * cannot be migrated deterministically so the value stays untouched.
   */
  readonly migrate?: (
    ctx: DeprecatedKeyMigrationContext,
  ) => DeprecatedKeyMigrationPlan | null;
}

export type RoleOverridable<T> =
  | T
  | Readonly<{ default?: T } & Record<string, T | undefined>>;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Schema helper for keys that support either a direct value `T` or per-role
 * overrides `{ default?: T, <roleName>: T }`.
 */
export function roleOverridableSchema<T extends z.ZodType>(itemSchema: T) {
  return z.union([itemSchema, z.record(z.string().min(1), itemSchema)]);
}

/**
 * Resolves a role-overridable config value for a given role name.
 * Precedence: exact role entry -> role family prefix (e.g. `coder-pro` -> `coder`) -> `default` entry -> fallback.
 */
export function resolveForRole<T>(
  value: RoleOverridable<T> | undefined,
  role?: string,
  fallback?: T,
): T | undefined {
  if (value === undefined) {
    return fallback;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const map = value as Record<string, T | undefined>;
  if (role && Object.hasOwn(map, role) && map[role] !== undefined) {
    return map[role];
  }
  if (role?.includes("-")) {
    const family = role.slice(0, role.indexOf("-"));
    if (
      family &&
      Object.hasOwn(map, family) &&
      map[family] !== undefined
    ) {
      return map[family];
    }
  }
  if (Object.hasOwn(map, "default") && map.default !== undefined) {
    return map.default;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Effort & permission ordering + cap clamping
// ---------------------------------------------------------------------------

export const THINKING_LEVEL_ORDER: readonly ThinkingLevel[] = [
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const PERMISSION_MODE_ORDER: readonly PermissionMode[] = [
  "review",
  "default",
  "auto",
  "turbo",
];

export const thinkingLevelSchema = z.enum([
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const permissionModeSchema = z.enum([
  "review",
  "default",
  "auto",
  "turbo",
]);

export type ShortEffort = "lo" | "med" | "hi";

export function normalizeEffortLevel(
  input: ThinkingLevel | ShortEffort | string | undefined,
): ThinkingLevel | undefined {
  if (!input) return undefined;
  const lower = input.trim().toLowerCase();
  if (lower === "lo") return "low";
  if (lower === "med") return "medium";
  if (lower === "hi") return "high";
  if ((THINKING_LEVEL_ORDER as readonly string[]).includes(lower)) {
    return lower as ThinkingLevel;
  }
  return undefined;
}

/**
 * Clamps a desired thinking level so it never exceeds `maxEffort`.
 */
export function clampEffort(
  desired: ThinkingLevel | ShortEffort | undefined,
  maxEffort: ThinkingLevel,
): ThinkingLevel {
  const normalizedDesired = normalizeEffortLevel(desired);
  if (!normalizedDesired) {
    return maxEffort;
  }
  const desiredIdx = THINKING_LEVEL_ORDER.indexOf(normalizedDesired);
  const maxIdx = THINKING_LEVEL_ORDER.indexOf(maxEffort);
  if (desiredIdx === -1 || maxIdx === -1) {
    return maxEffort;
  }
  return desiredIdx <= maxIdx ? normalizedDesired : maxEffort;
}

/**
 * Clamps a desired permission mode so it is never more permissive than `cap`.
 */
export function clampPermissionMode(
  desired: PermissionMode | undefined,
  cap: PermissionMode,
): PermissionMode {
  if (!desired) {
    return cap;
  }
  const desiredIdx = PERMISSION_MODE_ORDER.indexOf(desired);
  const capIdx = PERMISSION_MODE_ORDER.indexOf(cap);
  if (desiredIdx === -1 || capIdx === -1) {
    return cap;
  }
  return desiredIdx <= capIdx ? desired : cap;
}

export interface ApprovedModelEntry {
  /** Raw spec string such as `provider/model[:effort]`, bare `model`, or `@role`. */
  readonly spec: string;
  /** Optional already-resolved ModelRef (e.g. from ModelService). */
  readonly resolvedModel?: ModelRef;
  /** Optional default thinking effort configured on this entry. */
  readonly thinkingLevel?: ThinkingLevel;
  /** Optional caller-defined source label (e.g. "candidate", "allow", "role"). */
  readonly source?: string;
}

export interface ApprovedModelOverrideCheckInput {
  /** Requested model spec (`provider/id[:effort]`, bare `id`, `@role`) or `ModelRef`. */
  readonly requested: string | ModelRef;
  /** Optional explicit thinking level passed alongside `requested`. */
  readonly requestedThinkingLevel?: ThinkingLevel;
  /** Whether the per-call / lead override toggle is enabled. */
  readonly enabled: boolean;
  /** User-initiated operation bypasses `enabled`, while still enforcing the approved set. */
  readonly operatorInitiated?: boolean;
  /** Primary approved entries (e.g. enabled lead candidates, model roles, parent/role model). */
  readonly approvedEntries: readonly (string | ApprovedModelEntry)[];
  /** Explicit allowlist entries (e.g. `team.perCallModel.allow` or `session.leadModelOverride.allow`). */
  readonly allow?: readonly string[];
  /**
   * When true, a bare model `id` also matches even if both request and entry specify
   * different providers (preserves legacy sub-agent `role-registry` behavior).
   */
  readonly matchBareIdAcrossProviders?: boolean;
}

export interface ApprovedModelOverrideCheckResult {
  readonly allowed: boolean;
  readonly reasonCode?: "empty" | "disabled" | "not_in_approved_set";
  readonly reason?: string;
  /** Normalized requested string (`provider/id` or raw spec). */
  readonly requestedSpec?: string;
  /** Parsed ModelRef of the request (when not a `@role` alias). */
  readonly requestedModel?: ModelRef;
  /** The approved entry that matched. */
  readonly matchedEntry?: ApprovedModelEntry;
  /** Whether the match came from `approvedEntries` or `allow`. */
  readonly matchedFrom?: "approved" | "allow";
  /** Effective thinking level: explicit requested > spec suffix > matched entry default. */
  readonly effectiveThinkingLevel?: ThinkingLevel;
}

interface ParsedApprovedSpec {
  readonly raw: string;
  readonly roleName?: string;
  readonly modelRef?: ModelRef;
  readonly thinkingLevel?: ThinkingLevel;
}

function parseApprovedModelRef(raw: string): ModelRef {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slash),
      id: trimmed.slice(slash + 1),
    };
  }
  return { id: trimmed };
}

function parseApprovedModelSpec(raw: string): ParsedApprovedSpec {
  const trimmed = raw.trim();
  if (trimmed.startsWith("@") && trimmed.length > 1) {
    return { raw: trimmed, roleName: trimmed.slice(1).trim() };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = trimmed.slice(lastColon + 1).trim();
    if ((THINKING_LEVEL_ORDER as readonly string[]).includes(suffix)) {
      const base = trimmed.slice(0, lastColon).trim();
      if (base.length > 0) {
        return {
          raw: trimmed,
          modelRef: parseApprovedModelRef(base),
          thinkingLevel: suffix as ThinkingLevel,
        };
      }
    }
  }
  return {
    raw: trimmed,
    modelRef: parseApprovedModelRef(trimmed),
  };
}

function normalizeApprovedEntry(
  item: string | ApprovedModelEntry,
): {
  readonly entry: ApprovedModelEntry;
  readonly parsed: ParsedApprovedSpec;
  readonly refs: readonly ModelRef[];
  readonly thinkingLevel?: ThinkingLevel;
} | undefined {
  const entry: ApprovedModelEntry =
    typeof item === "string" ? { spec: item } : item;
  const spec = entry.spec.trim();
  if (!spec && !entry.resolvedModel?.id?.trim()) return undefined;
  const parsed = spec
    ? parseApprovedModelSpec(spec)
    : {
        raw: entry.resolvedModel!.provider
          ? `${entry.resolvedModel!.provider}/${entry.resolvedModel!.id}`
          : entry.resolvedModel!.id,
        modelRef: entry.resolvedModel,
      };
  const refs: ModelRef[] = [];
  const pushRef = (ref?: ModelRef) => {
    if (!ref?.id?.trim()) return;
    const norm: ModelRef = {
      id: ref.id.trim(),
      ...(ref.provider?.trim() ? { provider: ref.provider.trim() } : {}),
    };
    if (
      !refs.some(
        (existing) =>
          (existing.provider ?? "") === (norm.provider ?? "") &&
          existing.id === norm.id,
      )
    ) {
      refs.push(norm);
    }
  };
  pushRef(entry.resolvedModel);
  pushRef(parsed.modelRef);
  const thinkingLevel = entry.thinkingLevel ?? parsed.thinkingLevel;
  return {
    entry: {
      ...entry,
      spec: parsed.raw,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    },
    parsed,
    refs,
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function matchNormalizedEntry(
  reqRaw: string,
  reqBase: string,
  reqRef: ModelRef | undefined,
  candidate: NonNullable<ReturnType<typeof normalizeApprovedEntry>>,
  mode: "exact" | "bare",
  matchBareIdAcrossProviders: boolean,
): boolean {
  if (mode === "exact") {
    if (reqRaw === candidate.parsed.raw) return true;
    if (!reqRef) return false;
    for (const ref of candidate.refs) {
      if (
        reqRef.provider &&
        ref.provider &&
        reqRef.provider === ref.provider &&
        reqRef.id === ref.id
      ) {
        return true;
      }
      if (!reqRef.provider && !ref.provider && reqRef.id === ref.id) {
        return true;
      }
    }
    return false;
  }
  if (!reqRef) return false;
  for (const ref of candidate.refs) {
    // Allow omitting provider even for nested model IDs containing `/`
    // (e.g. `group/claude-opus-4-6` matching `magpie/group/claude-opus-4-6:high`).
    if (reqBase === ref.id) {
      return true;
    }
    if (reqRef.id !== ref.id) continue;
    if (matchBareIdAcrossProviders || !reqRef.provider || !ref.provider) {
      return true;
    }
  }
  return false;
}

/**
 * Shared model override governance check used by both sub-agent dispatch
 * (`team.perCallModel`) and governed lead sessions
 * (`session.leadModelOverride`).
 *
 * Matches by exact raw spec (`@role` or `provider/id[:effort]`), `provider/id`
 * ignoring optional `:effort`, or bare model `id` when provider is omitted, and
 * inherits the matched entry's configured thinking effort when omitted.
 */
export function checkApprovedModelOverride(
  input: ApprovedModelOverrideCheckInput,
): ApprovedModelOverrideCheckResult {
  let reqRaw: string;
  let reqRef: ModelRef | undefined;
  let reqSpecThinking: ThinkingLevel | undefined;

  if (typeof input.requested === "string") {
    const trimmed = input.requested.trim();
    if (!trimmed) {
      return {
        allowed: false,
        reasonCode: "empty",
        reason: "Model reference cannot be empty",
      };
    }
    const parsed = parseApprovedModelSpec(trimmed);
    reqRaw = parsed.raw;
    reqRef = parsed.modelRef;
    reqSpecThinking = parsed.thinkingLevel;
  } else {
    const trimmedId = input.requested.id.trim();
    const trimmedProvider = input.requested.provider?.trim();
    if (!trimmedId) {
      return {
        allowed: false,
        reasonCode: "empty",
        reason: "Model reference cannot be empty",
      };
    }
    if (trimmedProvider) {
      reqRef = { provider: trimmedProvider, id: trimmedId };
      reqRaw = `${trimmedProvider}/${trimmedId}`;
    } else {
      const parsed = parseApprovedModelSpec(trimmedId);
      reqRaw = parsed.raw;
      reqRef = parsed.modelRef;
      reqSpecThinking = parsed.thinkingLevel;
    }
  }

  if (!input.enabled && !input.operatorInitiated) {
    return {
      allowed: false,
      reasonCode: "disabled",
      reason: "Model override is disabled",
      requestedSpec: reqRaw,
      ...(reqRef ? { requestedModel: reqRef } : {}),
    };
  }

  const normalizedApproved = input.approvedEntries
    .map(normalizeApprovedEntry)
    .filter((x): x is NonNullable<typeof x> => x !== undefined);
  const normalizedAllow = (input.allow ?? [])
    .map((spec) => normalizeApprovedEntry({ spec, source: "allow" }))
    .filter((x): x is NonNullable<typeof x> => x !== undefined);
  const acrossProviders = input.matchBareIdAcrossProviders === true;

  const reqBase = reqRef
    ? reqRef.provider
      ? `${reqRef.provider}/${reqRef.id}`
      : reqRef.id
    : reqRaw;

  const findMatch = (
    list: readonly NonNullable<ReturnType<typeof normalizeApprovedEntry>>[],
  ) =>
    list.find((item) =>
      matchNormalizedEntry(reqRaw, reqBase, reqRef, item, "exact", acrossProviders),
    ) ??
    list.find((item) =>
      matchNormalizedEntry(reqRaw, reqBase, reqRef, item, "bare", acrossProviders),
    );

  const matchedApproved = findMatch(normalizedApproved);
  const matched = matchedApproved ?? findMatch(normalizedAllow);
  const matchedFrom: "approved" | "allow" | undefined = matchedApproved
    ? "approved"
    : matched
      ? "allow"
      : undefined;

  if (!matched || !matchedFrom) {
    return {
      allowed: false,
      reasonCode: "not_in_approved_set",
      reason: `Model "${reqRaw}" is not in the approved model list`,
      requestedSpec: reqRaw,
      ...(reqRef ? { requestedModel: reqRef } : {}),
    };
  }

  const effectiveThinkingLevel =
    input.requestedThinkingLevel ?? reqSpecThinking ?? matched.thinkingLevel;

  return {
    allowed: true,
    requestedSpec: reqRaw,
    ...(reqRef ? { requestedModel: reqRef } : {}),
    matchedEntry: matched.entry,
    matchedFrom,
    ...(effectiveThinkingLevel ? { effectiveThinkingLevel } : {}),
  };
}

export interface PerCallModelCheckInput {
  readonly enabled: boolean;
  readonly allow: readonly string[];
  readonly modelRoleModels?: readonly string[];
  readonly parentModel?: string;
  readonly roleModel?: string;
  readonly operatorInitiated?: boolean;
}

export interface PerCallModelCheckResult {
  readonly allowed: boolean;
  readonly model?: string;
  readonly reason?: string;
}

/**
 * Validates whether a per-call `task.model` override is permitted under
 * `team.perCallModel.enabled` and the approved model set.
 */
export function checkPerCallModelAllowed(
  requestedModel: string,
  opts: PerCallModelCheckInput,
): PerCallModelCheckResult {
  const approvedEntries: string[] = [];
  for (const m of opts.modelRoleModels ?? []) {
    if (m.trim()) approvedEntries.push(m.trim());
  }
  if (opts.parentModel?.trim()) {
    approvedEntries.push(opts.parentModel.trim());
  }
  if (opts.roleModel?.trim()) {
    approvedEntries.push(opts.roleModel.trim());
  }
  const res = checkApprovedModelOverride({
    requested: requestedModel,
    enabled: opts.enabled,
    operatorInitiated: opts.operatorInitiated,
    approvedEntries,
    allow: opts.allow,
  });
  if (res.allowed) {
    return { allowed: true, model: res.requestedSpec ?? requestedModel.trim() };
  }
  if (res.reasonCode === "disabled") {
    return {
      allowed: false,
      reason: "Per-call model override is disabled by team.perCallModel.enabled",
    };
  }
  if (res.reasonCode === "empty") {
    return { allowed: false, reason: "Model reference cannot be empty" };
  }
  return {
    allowed: false,
    reason: `Model "${res.requestedSpec ?? requestedModel.trim()}" is not in the approved per-call model list`,
  };
}

// ---------------------------------------------------------------------------
// Namespace Zod Schemas
// ---------------------------------------------------------------------------

export const inboxConfigSchema = z.object({
  userPromptFirst: z.boolean().default(true),
  steerWhileRunning: z.boolean().default(true),
  mergeWindowMs: z.number().int().min(0).max(60_000).default(1500),
  maxItemChars: z.number().int().min(200).max(200_000).default(6000),
  pauseAfterUserAbort: z.boolean().default(true),
});

export const agentsConfigSchema = z.object({
  paths: z.array(z.string().min(1)).default([]),
  disabled: z.array(z.string().min(1)).default([]),
  /** Display order of team agent roles; listed names first, the rest keep discovery order. */
  order: z.array(z.string().min(1)).optional(),
  default: z.string().min(1).default("task"),
});

export const modelRoleEntrySchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim().length > 0 ? { model: v.trim() } : v),
  z.object({
    model: z.string().min(1),
    label: z.string().min(1).optional(),
  }),
);

export const leadCandidateEntrySchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim().length > 0 ? { model: v.trim() } : v),
  z.object({
    model: z.string().min(1),
    when: z.string().min(1).optional(),
    // Legacy data without the toggle field defaults to enabled (backward compatible).
    enabled: z.boolean().optional(),
    // Fallback models tried in order when this candidate fails or exhausts quota (provider/model[:effort]).
    fallbacks: z.array(z.string().min(1)).optional(),
  }),
);

export const leadCandidatesSchema = z
  .array(leadCandidateEntrySchema)
  .default(() => []);

export const leadRouterConfigSchema = z
  .object({
    modelRole: z.string().min(1).default("fast"),
    model: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(200).max(30_000).default(8000),
  })
  .default(() => ({ modelRole: "fast", timeoutMs: 8000 }));

/**
 * Keeps only valid non-empty trimmed model specs (no internal whitespace),
 * dropping invalid entries individually without discarding valid siblings.
 */
function sanitizeLeadModelOverrideAllow(v: unknown): unknown {
  if (typeof v === "string") v = v.split(",");
  if (!Array.isArray(v)) return v;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || /\s/.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export const leadModelOverrideConfigSchema = z.object({
  enabled: z.boolean().default(false),
  allow: z
    .preprocess(sanitizeLeadModelOverrideAllow, z.array(z.string().min(1)))
    .default(() => []),
});

export const DEFAULT_MODEL_ROLES: Readonly<
  Record<string, { readonly model: string; readonly label?: string }>
> = {
  fast: { model: "fast", label: "Fast" },
  default: { model: "default", label: "Default" },
  strong: { model: "strong", label: "Strong" },
};

export const modelRolesConfigSchema = z
  .record(z.string().min(1), modelRoleEntrySchema)
  .default(() => ({ ...DEFAULT_MODEL_ROLES }));

/** Keeps only non-empty trimmed strings so one bad element does not drop the whole list. */
function toTrimmedStringList(v: unknown): unknown {
  if (typeof v === "string") v = v.split(",");
  if (!Array.isArray(v)) return v;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** Ordered fallback models for one role: `provider/model[:thinkingLevel]`. */
export const modelFallbackChainSchema = z.preprocess(
  toTrimmedStringList,
  z.array(z.string().min(1)),
);

export const retryFallbackOnSchema = z.enum(["any", "usage-limit", "except-usage-limit"]);
export type RetryFallbackOn = z.infer<typeof retryFallbackOnSchema>;

export const retryFallbackRevertPolicySchema = z.enum(["cooldown-expiry", "never"]);
export type RetryFallbackRevertPolicy = z.infer<typeof retryFallbackRevertPolicySchema>;

/**
 * `retry` namespace. No defaults in schema: effective defaults
 * are resolved at read time (`modelFallback=true`, `fallbackOn="any"`,
 * `maxDelayMs=300000`, `fallbackRevertPolicy="cooldown-expiry"`, `waitForUsageReset=false`).
 */
export const retryConfigSchema = z.object({
  modelFallback: z.boolean().optional(),
  fallbackChains: z.record(z.string().min(1), modelFallbackChainSchema).optional(),
  fallbackOn: retryFallbackOnSchema.optional(),
  maxDelayMs: z.number().int().min(0).max(86_400_000).optional(),
  fallbackRevertPolicy: retryFallbackRevertPolicySchema.optional(),
  waitForUsageReset: z.boolean().optional(),
});

/** Display order of model roles; unknown names are ignored at the point of use. */
export const modelRoleOrderSchema = z.preprocess(
  toTrimmedStringList,
  z.array(z.string().min(1)),
);

export const DEFAULT_GUARD_ALLOW: readonly string[] = [
  "agent://",
  "history://",
  "proc://",
  "temp/",
  "git status",
  "git diff",
  "git log",
  "gh issue view",
  "gh pr view",
];

export const teamRigorLevelSchema = z.enum(["self", "standard", "strict"]);

export const teamRigorStrictSchema = z.object({
  paths: z.array(z.string().min(1)).optional(),
  migrations: z
    .union([z.boolean(), z.string().min(1), z.array(z.string().min(1))])
    .optional(),
  labels: z.array(z.string().min(1)).optional(),
  crossModules: z.number().int().min(2).max(100).optional(),
});

export const DEFAULT_RIGOR_SELF_PATHS: readonly string[] = ["**/*.md", "docs/**"];

/** Brief-based `task` dispatch gate (`team.guard.planGate` / `dynamicGate` / `surfaceGate`). */
export const dispatchGateSchema = z.object({
  enabled: z.boolean().optional(),
  roles: z.union([z.string().min(1), z.array(z.string().min(1))]),
  marker: z.string().min(1),
  hint: z.string().optional(),
  patterns: z.array(z.string().min(1)).optional(),
});

export const memberWritePathRuleSchema = z.object({
  pattern: z.string().min(1),
  reason: z.string().min(1).optional(),
});

export const memberWritePathsEntrySchema = z.union([
  z.string(),
  z.array(z.union([z.string().min(1), memberWritePathRuleSchema])),
]);

/**
 * Compaction / handoff / context-gate threshold schema.
 * Values in `[10, 100]` are interpreted as percentages of the model's context window;
 * values `> 100` (up to 10,000,000) are interpreted as absolute token counts.
 */
export const compactionThresholdSchema = z
  .number()
  .int()
  .refine((v) => (v >= 10 && v <= 100) || (v > 100 && v <= 10_000_000), {
    message:
      "Threshold must be a percentage (10-100) or an absolute token count (>100)",
  });

export const teamMaxConcurrentSchema = z.union([
  z.literal("unlimited"),
  z.number().int().min(1),
]);
export type TeamMaxConcurrentConfig = z.infer<typeof teamMaxConcurrentSchema>;

export const heavyTasksConfigSchema = z.object({
  enabled: z.boolean().default(true),
  slots: z.number().int().min(1).max(64).default(3),
  patterns: z.array(z.string().min(1)).default(() => []),
  exclude: z.array(z.string().min(1)).default(() => []),
});

export const teamConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxEffort: thinkingLevelSchema.default("high"),
  perCallModel: z
    .object({
      enabled: z.boolean().default(false),
      allow: z.array(z.string().min(1)).default([]),
    })
    .default(() => ({ enabled: false, allow: [] })),
  showResolvedModel: z.boolean().default(true),
  maxConcurrent: teamMaxConcurrentSchema.default("unlimited"),
  maxDepth: z.number().int().min(1).max(10).default(2),
  agentIdleTtlMs: roleOverridableSchema(
    z.number().int().min(1000).max(86_400_000),
  ).default(1_500_000),
  agentSoftRequestBudget: roleOverridableSchema(
    z.number().int().min(1).max(10_000),
  ).optional(),
  agentCompactionThreshold: roleOverridableSchema(
    compactionThresholdSchema,
  ).optional(),
  wait: z
    .object({
      timeoutSec: z.number().int().min(1).max(86_400).default(600),
    })
    .default(() => ({ timeoutSec: 600 })),
  yield: z
    .object({
      reminderMax: roleOverridableSchema(z.number().int().min(0).max(20)).default(3),
      schemaMode: roleOverridableSchema(z.enum(["permissive", "strict"])).default(
        "permissive",
      ),
      schemaRetries: roleOverridableSchema(z.number().int().min(0).max(10)).default(2),
    })
    .default(() => ({
      reminderMax: 3,
      schemaMode: "permissive" as const,
      schemaRetries: 2,
    })),
  restoreOnRestart: z.boolean().default(true),
  subagentAsk: roleOverridableSchema(z.enum(["lead", "user"])).default("lead"),
  approvalRouting: z.enum(["user", "lead"]).default("user"),
  directFix: z
    .object({
      enabled: z.boolean().default(true),
    })
    .default(() => ({ enabled: true })),
  isolation: z
    .object({
      apply: z.enum(["patch", "retain", "auto"]).default("patch"),
      root: z.string().min(1).optional(),
    })
    .default(() => ({ apply: "patch" as const })),
  flow: z
    .object({
      team: z.enum(["on", "off", "auto"]).default("off"),
      allow: z.array(z.string().min(1)).optional(),
    })
    .default(() => ({ team: "off" as const })),
  rigor: z
    .object({
      default: teamRigorLevelSchema.default("self"),
      selfPaths: z.array(z.string().min(1)).default(() => [...DEFAULT_RIGOR_SELF_PATHS]),
      strict: teamRigorStrictSchema.optional(),
    })
    .default(() => ({
      default: "self" as const,
      selfPaths: [...DEFAULT_RIGOR_SELF_PATHS],
    })),
  verifier: z
    .object({
      models: z.array(z.string().min(1)).default([]),
    })
    .default(() => ({ models: [] })),
  guard: z
    .object({
      enabled: z.boolean().default(true),
      writePaths: z.record(z.string().min(1), z.string().nullable()).optional(),
      readPaths: z.record(z.string().min(1), z.string().nullable()).optional(),
      readSkills: z.record(z.string().min(1), z.string().nullable()).optional(),
      tools: z.record(z.string().min(1), z.string().nullable()).optional(),
      commands: z.record(z.string().min(1), z.string().nullable()).optional(),
      localHttp: z.string().nullable().optional(),
      forbidRoles: z.array(z.string().min(1)).default([]),
      leadPathsAlways: z.array(z.string().min(1)).default([]),
      roles: z.array(z.string().min(1)).optional(),
      allow: z.array(z.string().min(1)).default(() => [...DEFAULT_GUARD_ALLOW]),
      continuationLimit: z.number().int().min(1).max(1000).optional(),
      contextGate: compactionThresholdSchema.optional(),
      gates: z.record(z.string().min(1), z.unknown()).optional(),
      planGate: dispatchGateSchema.optional(),
      dynamicGate: dispatchGateSchema.optional(),
      surfaceGate: dispatchGateSchema.optional(),
    })
    .default(() => ({
      enabled: true,
      forbidRoles: [],
      leadPathsAlways: [],
      allow: [...DEFAULT_GUARD_ALLOW],
    })),
  profile: z.string().min(1).default(".mira/team/profile.md"),
  watch: z
    .object({
      enabled: z.boolean().default(true),
      enforce: z.boolean().default(true),
      hardCap: roleOverridableSchema(z.number().int().min(1).max(10_000)).optional(),
      handoffNoticeAt: roleOverridableSchema(
        compactionThresholdSchema,
      ).optional(),
      replyMaxChars: roleOverridableSchema(
        z.number().int().min(200).max(500_000),
      ).optional(),
      repeatLimit: z.number().int().min(1).max(100).default(3),
      sleepPollMinSeconds: z.number().int().min(1).max(3600).default(3),
      stallMinutes: roleOverridableSchema(z.number().int().min(1).max(1440)).default(
        15,
      ),
      externalWaitMinutes: roleOverridableSchema(
        z.number().int().min(1).max(1440),
      ).default(15),
      memberCommands: z.record(z.string().min(1), z.unknown()).optional(),
      memberDelivery: z.record(z.string().min(1), z.unknown()).optional(),
      memberWritePaths: z
        .record(z.string().min(1), memberWritePathsEntrySchema)
        .optional(),
      scriptGuard: roleOverridableSchema(z.boolean()).default(true),
      judgeModel: z.string().min(1).default("smol"),
    })
    .default(() => ({
      enabled: true,
      enforce: true,
      repeatLimit: 3,
      sleepPollMinSeconds: 3,
      stallMinutes: 15,
      externalWaitMinutes: 15,
      scriptGuard: true,
      judgeModel: "smol",
    })),
});

export const sessionExperienceConfigSchema = z.object({
  outcome: z
    .object({
      enabled: z.boolean().default(true),
    })
    .default(() => ({ enabled: true })),
  /**
   * Whether an open (unmerged) PR is enough to archive a session.
   * `autoArchiveOnMerged` archives a session automatically once its PR is merged, its
   * outcome is `can_close`, and nothing in it is running, queued or waiting for the user.
   */
  delivery: z
    .object({
      archiveOnPrOpen: z.boolean().default(false),
      autoArchiveOnMerged: z.boolean().default(false),
    })
    .default(() => ({ archiveOnPrOpen: false, autoArchiveOnMerged: false })),
  stallMinutes: z.number().int().min(1).max(1440).default(10),
  autoResume: z.boolean().default(true),
  continueShortcut: z.string().min(1).default("."),
  recap: z
    .object({
      enabled: z.boolean().default(true),
      idleMinutes: z.number().int().min(1).max(1440).default(20),
      modelRole: z.string().min(1).default("smol"),
    })
    .default(() => ({ enabled: true, idleMinutes: 20, modelRole: "smol" })),
  promptSuggestion: z
    .object({
      enabled: z.boolean().default(true),
      modelRole: z.string().min(1).default("smol"),
    })
    .default(() => ({ enabled: true, modelRole: "smol" })),
  titlePrompt: z.string().min(1).default(".mira/TITLE_SYSTEM.md"),
  btw: z
    .object({
      prefix: z.string().min(1).default("?"),
    })
    .default(() => ({ prefix: "?" })),
  leadCandidates: leadCandidatesSchema.default(() => []),
  leadRouter: leadRouterConfigSchema.default(() => ({
    modelRole: "fast",
    timeoutMs: 2500,
  })),
  leadModelOverride: leadModelOverrideConfigSchema.default(() => ({
    enabled: false,
    allow: [],
  })),
});

export const compactionMethodSchema = z.enum([
  "remote",
  "handoff",
  "shake",
  "soft",
]);

export const smartShakeModeSchema = z.enum(["off", "record", "enabled"]);

export const compactionNamespaceSchema = z.object({
  enabled: z.boolean().default(true),
  thresholdPercent: z.number().int().min(50).max(95).default(60),
  keepRecentTokens: z.number().int().min(4000).max(100_000).default(20_000),
  methodOrder: z
    .array(compactionMethodSchema)
    .min(1)
    .default(
      () =>
        ["shake", "remote", "handoff", "soft"] as Array<
          "remote" | "handoff" | "shake" | "soft"
        >,
    ),
  shake: z
    .object({
      minResultChars: z.number().int().min(100).max(500_000).default(4000),
      keepRecentTurns: z.number().int().min(0).max(50).default(2),
    })
    .default(() => ({ minResultChars: 4000, keepRecentTurns: 2 })),
  smartShake: z
    .object({
      mode: smartShakeModeSchema.default("record"),
    })
    .default(() => ({ mode: "record" as const })),
});

export const promptCacheRetentionSchema = z.preprocess(
  (raw) => {
    if (typeof raw === "string") {
      const trimmed = raw.trim().toLowerCase();
      if (trimmed === "5m") return "short";
      if (trimmed === "1h") return "long";
      return trimmed;
    }
    return raw;
  },
  z.enum(["short", "long"]),
);

export const promptCacheNamespaceSchema = z.object({
  retention: promptCacheRetentionSchema.default("short"),
  warming: z.boolean().default(true),
  idleMaxMinutes: z.number().int().min(0).max(60).default(10),
});

export const DEFAULT_HISTORY_EXCLUDE_PATTERNS: readonly string[] = [
  "(?i)(api[_-]?key|secret|token|password|passwd)\\s*[:=]\\s*\\S+",
  "sk-[A-Za-z0-9_-]{20,}",
  "ghp_[A-Za-z0-9]{20,}",
  "AKIA[0-9A-Z]{16}",
];

export const historyConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxEntries: z.number().int().min(100).max(500_000).default(20_000),
  exclude: z
    .array(z.string().min(1))
    .default(() => [...DEFAULT_HISTORY_EXCLUDE_PATTERNS]),
});

export const composerConfigSchema = z.object({
  shellPrefix: z.boolean().default(true),
  pythonPrefix: z.boolean().default(true),
});

export const notificationsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  desktop: z.boolean().default(true),
  events: z
    .object({
      needsInput: z.boolean().default(true),
      done: z.boolean().default(true),
      error: z.boolean().default(true),
      stalled: z.boolean().default(true),
      teamAlert: z.boolean().default(true),
    })
    .default(() => ({
      needsInput: true,
      done: true,
      error: true,
      stalled: true,
      teamAlert: true,
    })),
  suppressWhenFocused: z.boolean().default(true),
  mergeWindowSec: z.number().int().min(0).max(3600).default(30),
  sound: z.boolean().default(false),
  channels: z.array(z.string().min(1)).default(() => []),
  levels: z
    .array(z.enum(["needs-user", "error", "stalled", "budget", "info"]))
    .default(
      (): Array<"needs-user" | "error" | "stalled" | "budget" | "info"> => [
        "needs-user",
        "error",
        "stalled",
        "budget",
      ],
    ),
});

export const commandsConfigSchema = z.object({
  dirs: z
    .array(z.string().min(1))
    .default(() => defaultCommandsDirs()),
  sortByUsage: z.boolean().default(true),
  startPrompt: z.string().min(1).optional(),
  startSkill: z.string().min(1).optional(),
});

export const presenceConfigSchema = z.object({
  awayAfterMinutes: z.number().int().min(1).max(1440).default(10),
});

export const updatesConfigSchema = z.object({
  channel: z.enum(["stable", "beta"]).default("stable"),
  autoCheck: z.boolean().default(false),
});

export const unattendedConfigSchema = z.object({
  autoContinueMax: z.number().int().min(1).max(1000).default(50),
  stallNoToolTurns: z.number().int().min(1).max(50).default(3),
  preventSleep: z.boolean().default(true),
});

export const autopilotConfigSchema = z.object({
  stallThresholdMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).default(2 * 60 * 1000),
  stallCheckIntervalMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).default(30 * 1000),
  deliveryReconcileIntervalMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).default(60 * 1000),
  refillCheckIntervalMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).default(60 * 1000),
  issueWatchIntervalMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).default(60 * 1000),
  queueHoldAt: z.number().int().min(0).max(1000).default(4),
  queueResumeAt: z.number().int().min(0).max(1000).default(1),
  userWaitReminderMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).default(30 * 60 * 1000),
  maxTotalRunning: z.number().int().min(0).max(1000).default(0),
  driverTakeover: z
    .object({
      enabled: z.boolean().default(true),
      timeoutMinutes: z.number().int().positive().default(10),
    })
    .default(() => ({ enabled: true, timeoutMinutes: 10 })),
});

const legacyEscalateRuleSchema = z
  .object({
    paths: z.array(z.string().min(1)).optional(),
    migrations: z
      .union([z.boolean(), z.string().min(1), z.array(z.string().min(1))])
      .optional(),
    reason: z.string().optional(),
  })
  .strict();

const legacyEscalateSchema = z.union([
  legacyEscalateRuleSchema,
  z.array(legacyEscalateRuleSchema),
]);

function migrateTeamFlowEscalate(
  ctx: DeprecatedKeyMigrationContext,
): DeprecatedKeyMigrationPlan | null {
  const parsed = legacyEscalateSchema.safeParse(ctx.rawValue);
  if (!parsed.success) {
    return null;
  }

  if (ctx.currentDoc.team !== undefined && !isPlainObject(ctx.currentDoc.team)) {
    return null;
  }
  const teamObj = isPlainObject(ctx.currentDoc.team) ? ctx.currentDoc.team : {};
  if (teamObj.rigor !== undefined && !isPlainObject(teamObj.rigor)) {
    return null;
  }
  const rigorObj = isPlainObject(teamObj.rigor) ? teamObj.rigor : {};

  let existingStrict: z.infer<typeof teamRigorStrictSchema> | undefined;
  if (rigorObj.strict !== undefined) {
    const strictParsed = teamRigorStrictSchema.safeParse(rigorObj.strict);
    if (!strictParsed.success) {
      return null;
    }
    existingStrict = strictParsed.data;
  }

  const rules = Array.isArray(parsed.data) ? parsed.data : [parsed.data];

  const pathSet = new Set<string>();
  for (const p of existingStrict?.paths ?? []) {
    const trimmed = p.trim();
    if (trimmed) pathSet.add(trimmed);
  }
  for (const rule of rules) {
    for (const p of rule.paths ?? []) {
      const trimmed = p.trim();
      if (trimmed) pathSet.add(trimmed);
    }
  }

  const migrationPatterns = new Set<string>();
  let existingMigrationsTrue = false;
  let existingMigrationsFalse = false;
  if (existingStrict?.migrations === true) {
    existingMigrationsTrue = true;
  } else if (existingStrict?.migrations === false) {
    existingMigrationsFalse = true;
  } else if (typeof existingStrict?.migrations === "string") {
    const trimmed = existingStrict.migrations.trim();
    if (trimmed) migrationPatterns.add(trimmed);
  } else if (Array.isArray(existingStrict?.migrations)) {
    for (const m of existingStrict.migrations) {
      const trimmed = m.trim();
      if (trimmed) migrationPatterns.add(trimmed);
    }
  }

  let incomingMigrationsTrue = false;
  for (const rule of rules) {
    if (rule.migrations === true) {
      incomingMigrationsTrue = true;
    } else if (typeof rule.migrations === "string") {
      const trimmed = rule.migrations.trim();
      if (trimmed) migrationPatterns.add(trimmed);
    } else if (Array.isArray(rule.migrations)) {
      for (const m of rule.migrations) {
        const trimmed = m.trim();
        if (trimmed) migrationPatterns.add(trimmed);
      }
    }
  }

  let mergedMigrations: boolean | string[] | undefined;
  if (migrationPatterns.size > 0) {
    mergedMigrations = Array.from(migrationPatterns);
  } else if (existingMigrationsTrue || incomingMigrationsTrue) {
    mergedMigrations = true;
  } else if (existingMigrationsFalse) {
    mergedMigrations = false;
  }

  const reasonSet = new Set<string>();
  for (const rule of rules) {
    if (typeof rule.reason === "string") {
      for (const line of rule.reason.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) reasonSet.add(trimmed);
      }
    }
  }
  const preservedComments = Array.from(reasonSet);

  const mergedPaths = Array.from(pathSet);
  const mutations: ConfigDoctorMigrationMutation[] = [];
  let attachedComment = false;

  if (mergedPaths.length > 0) {
    mutations.push({
      action: "set",
      key: "team.rigor.strict.paths",
      value: mergedPaths,
      ...(preservedComments.length > 0
        ? {
            commentTargetKey: "team.rigor.strict",
            commentLines: preservedComments,
          }
        : {}),
    });
    attachedComment = preservedComments.length > 0;
  }

  if (mergedMigrations !== undefined) {
    mutations.push({
      action: "set",
      key: "team.rigor.strict.migrations",
      value: mergedMigrations,
      ...(!attachedComment && preservedComments.length > 0
        ? {
            commentTargetKey: "team.rigor.strict",
            commentLines: preservedComments,
          }
        : {}),
    });
  }

  mutations.push({
    action: "delete",
    key: "team.flow.escalate",
  });

  const summaryParts: string[] = [];
  if (mergedPaths.length > 0) {
    summaryParts.push(`paths (${mergedPaths.length})`);
  }
  if (mergedMigrations !== undefined) {
    summaryParts.push(`migrations (${JSON.stringify(mergedMigrations)})`);
  }

  const summary =
    summaryParts.length > 0
      ? `Merged into "team.rigor.strict" [${summaryParts.join(", ")}] and removed "team.flow.escalate"`
      : 'Removed empty "team.flow.escalate"';

  return {
    summary,
    mutations,
    ...(preservedComments.length > 0 ? { preservedComments } : {}),
  };
}

function migrateSecretaryModel(
  ctx: DeprecatedKeyMigrationContext,
): DeprecatedKeyMigrationPlan | null {
  if (typeof ctx.rawValue !== "string" || ctx.rawValue.trim().length === 0) {
    return null;
  }
  const trimmed = ctx.rawValue.trim();
  if (
    ctx.currentDoc.modelRoles !== undefined &&
    !isPlainObject(ctx.currentDoc.modelRoles)
  ) {
    return null;
  }
  const rolesObj = isPlainObject(ctx.currentDoc.modelRoles)
    ? ctx.currentDoc.modelRoles
    : {};
  const existing = rolesObj.secretary;
  if (existing !== undefined) {
    if (typeof existing === "string" && existing.trim() === trimmed) {
      return {
        summary:
          'Removed redundant "secretary.model" (already configured in "modelRoles.secretary")',
        mutations: [{ action: "delete", key: "secretary.model" }],
      };
    }
    return null;
  }
  return {
    summary: `Moved "secretary.model" (${trimmed}) to "modelRoles.secretary"`,
    mutations: [
      { action: "set", key: "modelRoles.secretary", value: trimmed },
      { action: "delete", key: "secretary.model" },
    ],
  };
}

const CHANGE_GATE_JUDGE_REMOVED_REASON =
  'Model-based diff judging in the merge gate was removed; high-risk merge checks now use deterministic rules ("changeGate.blockedPaths", "changeGate.sqlScan", "changeGate.blockedLabels").';

export const DEPRECATED_CONFIG_REGISTRY: Readonly<
  Record<string, DeprecatedConfigEntry>
> = Object.freeze({
  "team.flow.escalate": {
    key: "team.flow.escalate",
    kind: "moved",
    replacementKey: "team.rigor.strict",
    reason:
      'High-risk review escalation rules moved to "team.rigor.strict" ("paths" and "migrations").',
    manualFixHint:
      'Move path and migration rules under "team.rigor.strict" ("paths" and "migrations") and remove "team.flow.escalate".',
    migrate: migrateTeamFlowEscalate,
  },
  "team.flow.tier": {
    key: "team.flow.tier",
    kind: "removed",
    reason:
      'Workflow collaboration tiers ("light", "full", "auto") were removed; configure the verification rigor floor via "team.rigor.default" ("self", "standard", or "strict") if needed.',
  },
  "changeGate.mode": {
    key: "changeGate.mode",
    kind: "removed",
    reason:
      'Merge-gate observation mode ("shadow" / "enforce") was removed; matching deterministic high-risk rules always prompt for in-session merge approval.',
  },
  "changeGate.graduateAfter": {
    key: "changeGate.graduateAfter",
    kind: "removed",
    reason:
      "Merge-gate shadow graduation threshold was removed along with observation mode.",
  },
  "changeGate.maxFiles": {
    key: "changeGate.maxFiles",
    kind: "removed",
    reason:
      "Diff file-count thresholds were removed from the merge gate so ordinary multi-file changes are not blocked.",
  },
  "changeGate.maxLines": {
    key: "changeGate.maxLines",
    kind: "removed",
    reason:
      "Diff line-count thresholds were removed from the merge gate so ordinary changes are not blocked by line volume.",
  },
  "changeGate.sizeExcludePaths": {
    key: "changeGate.sizeExcludePaths",
    kind: "removed",
    reason:
      "Diff size exclusion paths were removed along with merge-gate file and line limits.",
  },
  "changeGate.reviewPaths": {
    key: "changeGate.reviewPaths",
    kind: "removed",
    reason:
      'Merge-gate review path patterns were removed; use "team.rigor.strict.paths" for mandatory review or "changeGate.blockedPaths" for manual merge approval.',
  },
  "changeGate.requireChecksGreen": {
    key: "changeGate.requireChecksGreen",
    kind: "removed",
    reason:
      "Automatic CI status gating in the local merge gate was removed.",
  },
  "changeGate.requireNonZeroTests": {
    key: "changeGate.requireNonZeroTests",
    kind: "removed",
    reason:
      "Non-zero test-count gating in the merge gate was removed.",
  },
  "changeGate.judge": {
    key: "changeGate.judge",
    kind: "removed",
    reason: CHANGE_GATE_JUDGE_REMOVED_REASON,
  },
  "changeGate.judge.enabled": {
    key: "changeGate.judge.enabled",
    kind: "removed",
    reason: CHANGE_GATE_JUDGE_REMOVED_REASON,
  },
  "changeGate.judge.judgeId": {
    key: "changeGate.judge.judgeId",
    kind: "removed",
    reason: CHANGE_GATE_JUDGE_REMOVED_REASON,
  },
  "changeGate.judge.model": {
    key: "changeGate.judge.model",
    kind: "removed",
    reason: CHANGE_GATE_JUDGE_REMOVED_REASON,
  },
  "changeGate.judge.maxDiffChars": {
    key: "changeGate.judge.maxDiffChars",
    kind: "removed",
    reason: CHANGE_GATE_JUDGE_REMOVED_REASON,
  },
  "changeGate.judge.timeoutMs": {
    key: "changeGate.judge.timeoutMs",
    kind: "removed",
    reason: CHANGE_GATE_JUDGE_REMOVED_REASON,
  },
  "unattended.interceptAsk": {
    key: "unattended.interceptAsk",
    kind: "removed",
    reason:
      "Away mode always intercepts interactive prompts automatically; this toggle is no longer used.",
  },
  "unattended.autoApprovePlans": {
    key: "unattended.autoApprovePlans",
    kind: "removed",
    reason:
      "Away mode evaluates permissions automatically without a separate plan auto-approval toggle.",
  },
  "unattended.broadcast": {
    key: "unattended.broadcast",
    kind: "removed",
    reason:
      "Presence transitions no longer broadcast messages to active sessions; this toggle is no longer used.",
  },
  "secretary.autonomy": {
    key: "secretary.autonomy",
    kind: "removed",
    reason:
      "Secretary dispatch autonomy now follows user presence automatically (direct dispatch when away, confirmation for untrusted projects when present).",
  },
  "secretary.model": {
    key: "secretary.model",
    kind: "moved",
    replacementKey: "modelRoles.secretary",
    reason:
      'Secretary model configuration moved to "modelRoles.secretary" (global scope).',
    manualFixHint:
      'Set "modelRoles.secretary" in global config ("mira config set modelRoles.secretary <provider/model> --scope global") and remove "secretary.model".',
    migrateScopes: ["global"],
    migrate: migrateSecretaryModel,
  },
});

export function lookupDeprecatedConfigEntry(
  keyPath: string,
): DeprecatedConfigEntry | undefined {
  return DEPRECATED_CONFIG_REGISTRY[keyPath];
}

export function planDeprecatedConfigMigration(
  entry: DeprecatedConfigEntry,
  ctx: DeprecatedKeyMigrationContext,
): DeprecatedKeyMigrationPlan | null {
  if (entry.migrateScopes && !entry.migrateScopes.includes(ctx.layer)) {
    return null;
  }
  if (entry.migrate) {
    return entry.migrate(ctx);
  }
  if (entry.kind === "removed") {
    return {
      summary: `Removed obsolete key "${ctx.key}"`,
      mutations: [{ action: "delete", key: ctx.key }],
    };
  }
  return null;
}

export const DEPRECATED_CONFIG_KEYS: Readonly<Record<string, string>> =
  Object.freeze(
    Object.fromEntries(
      Object.values(DEPRECATED_CONFIG_REGISTRY).map((entry) => [
        entry.key,
        entry.reason,
      ]),
    ),
  );

export const dangerFloorRuleSchema = z.object({
  id: z.string().min(1),
  pattern: z.string().min(1),
  reason: z.string().optional(),
  severity: z.enum(["high", "critical"]).default("high"),
});

export type DangerFloorRule = z.infer<typeof dangerFloorRuleSchema>;

export const BUILTIN_DANGER_FLOOR_RULES: readonly DangerFloorRule[] = [
  {
    id: "rm-rf-root",
    pattern:
      "\\brm\\s+(?:-[a-zA-Z]*(?:r[a-zA-Z]*f|f[a-zA-Z]*r)[a-zA-Z]*|(?:-[rR]|--recursive)\\s+(?:-f|--force)|(?:-f|--force)\\s+(?:-[rR]|--recursive))\\s+(?:--\\s+)?[\"']?(?:/\\*?|~(?:/\\*?)?|\\$\\{?HOME\\}?(?:/\\*?)?)[\"']?(?=\\s|$|[;&|)])",
    reason: "Destructive recursive delete on root or home directory",
    severity: "critical",
  },
  {
    id: "git-push-force",
    pattern: "\\bgit\\s+push\\b[^\\n]*(--force|-f\\b|--force-with-lease)",
    reason: "Force push can overwrite remote history",
    severity: "high",
  },
  {
    id: "git-reset-hard",
    pattern: "\\bgit\\s+reset\\s+--hard\\b",
    reason: "Hard reset discards uncommitted working tree changes",
    severity: "high",
  },
  {
    id: "drop-database",
    pattern: "\\bDROP\\s+(DATABASE|SCHEMA|TABLE)\\b",
    reason: "Destructive SQL DDL operation",
    severity: "critical",
  },
];

export const hooksConfigSchema = z.object({
  dangerFloor: z
    .object({
      rules: z
        .array(dangerFloorRuleSchema)
        .default(() => [...BUILTIN_DANGER_FLOOR_RULES]),
      skip: z
        .record(z.string().min(1), z.array(z.string().min(1)))
        .default(() => ({})),
    })
    .default(() => ({
      rules: [...BUILTIN_DANGER_FLOOR_RULES],
      skip: {},
    })),
});

export const keybindingsConfigSchema = z.object({
  agentHub: z.string().min(1).default("Alt+A"),
  sessionSwitcher: z.string().min(1).default("Mod+P"),
  historySearch: z.string().min(1).default("Mod+Shift+H"),
  cycleEffort: z.string().min(1).default("Shift+Tab"),
  cyclePermission: z.string().min(1).default("Mod+Shift+P"),
});

export const compatOmpPathsSchema = z.object({
  globalAgents: z.string().min(1).optional(),
  projectAgents: z.string().min(1).optional(),
  globalGuard: z.string().min(1).optional(),
  guard: z.string().min(1).optional(),
  teamWatch: z.string().min(1).optional(),
  dangerFloor: z.string().min(1).optional(),
  titleSystem: z.string().min(1).optional(),
  globalConfig: z.string().min(1).optional(),
  projectConfig: z.string().min(1).optional(),
  profile: z.string().min(1).optional(),
});

export const compatConfigSchema = z.object({
  omp: z
    .object({
      enabled: z.boolean().default(false),
      paths: compatOmpPathsSchema.default(() => ({})),
    })
    .default(() => ({ enabled: false, paths: {} })),
});

export const contextConfigSchema = z.object({
  global: z
    .object({
      enabled: z.boolean().default(true),
    })
    .default(() => ({ enabled: true })),
  compat: z
    .object({
      claudeGlobal: z.boolean().default(true),
      claudeProject: z.boolean().default(true),
    })
    .default(() => ({ claudeGlobal: true, claudeProject: true })),
});

export const lspServerConfigEntrySchema = z.object({
  label: z.string().min(1).optional(),
  languageId: z.string().min(1),
  extensions: z.array(z.string().min(1)).min(1),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  rootMarkers: z.array(z.string().min(1)).optional(),
  initializationOptions: z.record(z.string(), z.unknown()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export const toolsEditConfigSchema = z.object({
  mode: z.enum(["auto", "hashline", "replace", "patch"]).default("auto"),
  fuzzyMatch: z.boolean().default(true),
  enforceSeenLines: z.enum(["off", "warn", "strict"]).default("warn"),
  diagnosticsOnEdit: z.boolean().default(true),
  modelOverrides: z
    .record(z.string().min(1), z.enum(["hashline", "replace", "patch"]))
    .default(() => ({})),
});

export const toolsLspConfigSchema = z.object({
  enabled: z.boolean().default(true),
  idleTimeoutSec: z.number().int().min(10).max(7200).default(300),
  servers: z
    .record(z.string().min(1), lspServerConfigEntrySchema)
    .default(() => ({})),
});

export const toolsWebSearchConfigSchema = z.object({
  provider: z.string().min(1).default("auto"),
  keyless: z.boolean().default(true),
  timeoutSec: z.number().int().min(5).max(300).default(45),
  searxngUrl: z.string().min(1).optional(),
});

export const toolsBashConfigSchema = z.object({
  rtk: z.boolean().default(true),
});

export const toolsNamespaceSchema = z.object({
  disabled: z.array(z.string().min(1)).default(() => []),
  bash: toolsBashConfigSchema.default(() => toolsBashConfigSchema.parse({})),
  edit: toolsEditConfigSchema.default(() => toolsEditConfigSchema.parse({})),
  lsp: toolsLspConfigSchema.default(() => toolsLspConfigSchema.parse({})),
  webSearch: toolsWebSearchConfigSchema.default(() =>
    toolsWebSearchConfigSchema.parse({}),
  ),
});

/**
 * Deterministic high-risk paths (secrets, env, deploy, CI, auth).
 * Dependency manifests / lockfiles are intentionally not listed — they are
 * ordinary changes and must not stop the normal auto-merge flow.
 */
export const DEFAULT_CHANGE_GATE_BLOCKED_PATHS: readonly string[] = [
  "**/k8s/**",
  "**/kubernetes/**",
  "**/helm/**",
  "**/deploy/**",
  "**/deployment/**",
  "**/docker-compose*.yml",
  "**/docker-compose*.yaml",
  "**/Dockerfile*",
  ".github/workflows/**",
  ".gitlab-ci.yml",
  "**/nacos/**",
  "**/*nacos*",
  "**/.env*",
  "**/secrets/**",
  "**/*.pem",
  "**/*.key",
  "**/auth/**",
];

export const DEFAULT_CHANGE_GATE_BLOCKED_LABELS: readonly string[] = [
  "待人工验证",
];

/** The merge gate only flags deterministic high-risk changes. */
export const changeGateConfigSchema = z.object({
  blockedPaths: z
    .array(z.string().min(1))
    .default(() => [...DEFAULT_CHANGE_GATE_BLOCKED_PATHS]),
  sqlScan: z.boolean().default(true),
  blockedLabels: z
    .array(z.string().min(1))
    .default(() => [...DEFAULT_CHANGE_GATE_BLOCKED_LABELS]),
});

export const planDefaultSchema = z.enum(["off", "suggest", "always"]);

export const planConfigSchema = z.object({
  default: planDefaultSchema.default("suggest"),
});

export const browserActuationRuleEntrySchema = z.object({
  pattern: z.string().min(1),
  policy: z.enum(["allow", "ask", "deny"]),
});

export const browserNamespaceSchema = z.object({
  rules: z.array(browserActuationRuleEntrySchema).default(() => []),
  externalCdp: z
    .object({
      enabled: z.boolean().default(false),
      url: z.string().min(1).optional(),
    })
    .default(() => ({ enabled: false })),
});

/** Outbound privacy masking. The user's own words live outside config so `config get` never shows them. */
export const privacyConfigSchema = z.object({
  enabled: z.boolean().default(true),
  secrets: z.boolean().default(true),
  personal: z.boolean().default(false),
  model: z.boolean().default(false),
  modelId: z.enum(PRIVACY_MODEL_IDS).default("astrlink-guard"),
  kinds: z
    .record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.enum(["mask", "warn", "block", "off"]))
    .default(() => ({})),
  providers: z.record(z.string().min(1), z.enum(["auto", "on", "off"])).default(() => ({})),
});
export type PrivacyConfig = z.infer<typeof privacyConfigSchema>;

const storageRetentionRuleSchema = z.object({
  enabled: z.boolean(),
  days: z.number().int().min(1).max(3650),
});

export const storageRetentionConfigSchema = z.object({
  subagentSessions: storageRetentionRuleSchema.default(() => ({
    enabled: true,
    days: 14,
  })),
  subagentTranscripts: storageRetentionRuleSchema.default(() => ({
    enabled: true,
    days: 2,
  })),
  archivedTranscripts: storageRetentionRuleSchema.default(() => ({
    enabled: true,
    days: 14,
  })),
});

/** Global-only automatic storage cleanup retention policy. */
export const storageConfigSchema = z.object({
  retention: storageRetentionConfigSchema.default(() =>
    storageRetentionConfigSchema.parse({}),
  ),
});
export type StorageConfig = z.infer<typeof storageConfigSchema>;
export type StorageRetentionConfig = z.infer<typeof storageRetentionConfigSchema>;

/**
 * Completes the stored `storage` mapping, falling back to safe defaults field by field.
 */
export function resolveStorageConfig(stored: unknown): StorageConfig {
  const raw = isStoredMapping(stored) ? stored : {};
  const rawRetention = isStoredMapping(raw.retention) ? raw.retention : {};
  const defaults = storageRetentionConfigSchema.parse({});
  const resolveRule = (
    key: keyof StorageRetentionConfig,
  ): { readonly enabled: boolean; readonly days: number } => {
    const rawRule = isStoredMapping(rawRetention[key]) ? rawRetention[key] : {};
    const def = defaults[key];
    const enabled =
      typeof rawRule.enabled === "boolean" ? rawRule.enabled : def.enabled;
    const days =
      typeof rawRule.days === "number" &&
      Number.isInteger(rawRule.days) &&
      rawRule.days >= 1 &&
      rawRule.days <= 3650
        ? rawRule.days
        : def.days;
    return { enabled, days };
  };
  return {
    retention: {
      subagentSessions: resolveRule("subagentSessions"),
      subagentTranscripts: resolveRule("subagentTranscripts"),
      archivedTranscripts: resolveRule("archivedTranscripts"),
    },
  };
}

/**
 * True when moving from `current` to `next` would cause MORE session content to be deleted
 * automatically (enabling a rule or shortening its retention days).
 */
export function isStorageRetentionPolicyLoosened(
  current: StorageRetentionConfig,
  next: StorageRetentionConfig,
): boolean {
  for (const key of [
    "subagentSessions",
    "subagentTranscripts",
    "archivedTranscripts",
  ] as const) {
    const cur = current[key];
    const nxt = next[key];
    if (!cur.enabled && nxt.enabled) {
      return true;
    }
    if (nxt.days < cur.days) {
      return true;
    }
  }
  return false;
}

/**
 * Completes the stored `privacy` mapping, which only holds the keys the user changed.
 * Missing or malformed entries take their defaults one by one, so a partial or hand-edited
 * file can never switch masking off by accident.
 */
export function resolvePrivacyConfig(stored: unknown): PrivacyConfig {
  const raw = isStoredMapping(stored) ? stored : {};
  const resolved: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(privacyConfigSchema.shape)) {
    const value = raw[key];
    if (field.safeParse(value).success) {
      resolved[key] = value;
    } else if (isStoredMapping(value)) {
      resolved[key] = Object.fromEntries(
        Object.entries(value).filter(([k, v]) => field.safeParse({ [k]: v }).success),
      );
    }
  }
  return privacyConfigSchema.parse(resolved);
}

function isStoredMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const unifiedNamespacesSchema = z.object({
  privacy: privacyConfigSchema.default(() => privacyConfigSchema.parse({})),
  storage: storageConfigSchema.default(() => storageConfigSchema.parse({})),
  plan: planConfigSchema.default(() => planConfigSchema.parse({})),
  inbox: inboxConfigSchema.default(() => inboxConfigSchema.parse({})),
  agents: agentsConfigSchema.default(() => agentsConfigSchema.parse({})),
  modelRoles: modelRolesConfigSchema.default(() => ({ ...DEFAULT_MODEL_ROLES })),
  retry: retryConfigSchema.optional(),
  modelRoleOrder: modelRoleOrderSchema.optional(),
  team: teamConfigSchema.default(() => teamConfigSchema.parse({})),
  heavyTasks: heavyTasksConfigSchema.default(() =>
    heavyTasksConfigSchema.parse({}),
  ),
  session: sessionExperienceConfigSchema.default(() =>
    sessionExperienceConfigSchema.parse({}),
  ),
  compaction: compactionNamespaceSchema.default(() =>
    compactionNamespaceSchema.parse({}),
  ),
  promptCache: promptCacheNamespaceSchema.default(() =>
    promptCacheNamespaceSchema.parse({}),
  ),
  history: historyConfigSchema.default(() => historyConfigSchema.parse({})),
  composer: composerConfigSchema.default(() => composerConfigSchema.parse({})),
  notifications: notificationsConfigSchema.default(() =>
    notificationsConfigSchema.parse({}),
  ),
  commands: commandsConfigSchema.default(() => commandsConfigSchema.parse({})),
  presence: presenceConfigSchema.default(() => presenceConfigSchema.parse({})),
  updates: updatesConfigSchema.default(() => updatesConfigSchema.parse({})),
  unattended: unattendedConfigSchema.default(() =>
    unattendedConfigSchema.parse({}),
  ),
  autopilot: autopilotConfigSchema.default(() =>
    autopilotConfigSchema.parse({}),
  ),
  hooks: hooksConfigSchema.default(() => hooksConfigSchema.parse({})),
  keybindings: keybindingsConfigSchema.default(() =>
    keybindingsConfigSchema.parse({}),
  ),
  compat: compatConfigSchema.default(() => compatConfigSchema.parse({})),
  context: contextConfigSchema.default(() => contextConfigSchema.parse({})),
  tools: toolsNamespaceSchema.default(() => toolsNamespaceSchema.parse({})),
  changeGate: changeGateConfigSchema.default(() =>
    changeGateConfigSchema.parse({}),
  ),
  remote: z
    .object({
      enabled: z.boolean().default(false),
      bind: z.string().min(1).default("auto"),
      port: z.number().int().min(1).max(65535).default(43192),
      scopes: z.enum(["operate", "browser-control", "full"]).default("operate"),
    })
    .default(() => ({
      enabled: false,
      bind: "auto",
      port: 43192,
      scopes: "operate" as const,
    })),
  browser: browserNamespaceSchema.default(() => browserNamespaceSchema.parse({})),
  secretary: z
    .object({
      trustedProjects: z.array(z.string().min(1)).default(() => []),
      visibleProjects: z.array(z.string().min(1)).default(() => []),
      maxRunning: z.number().int().min(1).max(20).default(3),
      maxGoalContinues: z.number().int().min(0).max(50).default(10),
      driverModel: z.string().optional(),
    })
    .default(() => ({
      trustedProjects: [],
      visibleProjects: [],
      maxRunning: 3,
      maxGoalContinues: 10,
    })),
  remoteControl: z
    .object({
      approvalRemote: z.enum(["on", "off"]).default("on"),
      cardKinds: z
        .array(
          z.enum([
            "approval",
            "ask",
            "unattended-blocker",
            "failed",
            "stalled",
            "automation-error",
            "agent-attention",
            "secretary-report",
            "outcome",
            "alert",
          ]),
        )
        .default(() => [
          "approval" as const,
          "ask" as const,
          "unattended-blocker" as const,
          "secretary-report" as const,
          "outcome" as const,
          "failed" as const,
        ]),
    })
    .default(() => ({
      approvalRemote: "on" as const,
      cardKinds: [
        "approval" as const,
        "ask" as const,
        "unattended-blocker" as const,
        "secretary-report" as const,
        "outcome" as const,
        "failed" as const,
      ],
    })),
});

export type UnifiedNamespacesConfig = z.infer<typeof unifiedNamespacesSchema>;
export type PlanDefaultMode = z.infer<typeof planDefaultSchema>;
export type PlanConfig = z.infer<typeof planConfigSchema>;
export type InboxConfig = z.infer<typeof inboxConfigSchema>;
export type AgentsConfig = z.infer<typeof agentsConfigSchema>;
export type ModelRoleEntry = z.infer<typeof modelRoleEntrySchema>;
export type RetryConfig = z.infer<typeof retryConfigSchema>;
export type LeadCandidateEntry = z.infer<typeof leadCandidateEntrySchema>;
export type LeadModelOverrideConfig = z.infer<typeof leadModelOverrideConfigSchema>;
export type TeamConfig = z.infer<typeof teamConfigSchema>;
export type HeavyTasksConfig = z.infer<typeof heavyTasksConfigSchema>;
export type SessionExperienceConfig = z.infer<typeof sessionExperienceConfigSchema>;
export type SmartShakeMode = z.infer<typeof smartShakeModeSchema>;
export type CompactionNamespaceConfig = z.infer<typeof compactionNamespaceSchema>;
export type CompactionSmartShakeConfig = CompactionNamespaceConfig["smartShake"];
export type PromptCacheNamespaceConfig = z.infer<typeof promptCacheNamespaceSchema>;
export type HistoryConfig = z.infer<typeof historyConfigSchema>;
export type ComposerConfig = z.infer<typeof composerConfigSchema>;
export type NotificationsConfig = z.infer<typeof notificationsConfigSchema>;
export type CommandsConfig = z.infer<typeof commandsConfigSchema>;
export type PresenceConfig = z.infer<typeof presenceConfigSchema>;
export type UnattendedConfig = z.infer<typeof unattendedConfigSchema>;
export type AutopilotConfig = z.infer<typeof autopilotConfigSchema>;
export type HooksNamespaceConfig = z.infer<typeof hooksConfigSchema>;
export type KeybindingsConfig = z.infer<typeof keybindingsConfigSchema>;
export type CompatConfig = z.infer<typeof compatConfigSchema>;
export type ContextConfig = z.infer<typeof contextConfigSchema>;
export type ToolsWebSearchConfig = z.infer<typeof toolsWebSearchConfigSchema>;
export type ToolsNamespaceConfig = z.infer<typeof toolsNamespaceSchema>;
export type ChangeGateNamespaceConfig = z.infer<typeof changeGateConfigSchema>;

export const UNIFIED_NAMESPACE_ROOTS = [
  "inbox",
  "agents",
  "modelRoles",
  "retry",
  "modelRoleOrder",
  "team",
  "heavyTasks",
  "session",
  "compaction",
  "promptCache",
  "history",
  "composer",
  "notifications",
  "commands",
  "presence",
  "updates",
  "unattended",
  "autopilot",
  "hooks",
  "keybindings",
  "compat",
  "context",
  "tools",
  "changeGate",
  "remote",
  "browser",
  "secretary",
  "remoteControl",
  "plan",
  "privacy",
  "storage",
] as const;

export type UnifiedNamespaceRoot = (typeof UNIFIED_NAMESPACE_ROOTS)[number];

export function createDefaultUnifiedConfig(): UnifiedNamespacesConfig {
  return unifiedNamespacesSchema.parse({});
}

// ---------------------------------------------------------------------------
// Key metadata registry (scopes & role-overridability)
// ---------------------------------------------------------------------------

/** Bilingual human-readable text shown by `mira config keys` / `config explain`. */
export interface ConfigKeyText {
  readonly zh: string;
  readonly en: string;
}

/** One allowed value of an enum-like key and what choosing it does. */
export interface ConfigKeyValueDoc extends ConfigKeyText {
  readonly value: string;
}

export interface ConfigKeyMetadata {
  readonly key: string;
  readonly allowedScopes: readonly WritableConfigScope[];
  readonly roleOverridable?: boolean;
  readonly isCap?: boolean;
  readonly appendOnly?: boolean;
  /** What the key controls; required so every key is self-describing. */
  readonly description: ConfigKeyText;
  /** Allowed values with their effect (enum-like keys only). */
  readonly values?: readonly ConfigKeyValueDoc[];
  /** Example value as accepted by `mira config set <key> <value>`. */
  readonly example?: string;
}

const G: readonly WritableConfigScope[] = ["global"];
const GPL: readonly WritableConfigScope[] = ["global", "project", "local"];

type KeyDocExtras = Omit<ConfigKeyMetadata, "key" | "allowedScopes" | "description">;

function keyDoc(
  key: string,
  allowedScopes: readonly WritableConfigScope[],
  zh: string,
  en: string,
  extras?: KeyDocExtras,
): readonly [string, ConfigKeyMetadata] {
  return [key, { key, allowedScopes, description: { zh, en }, ...extras }];
}

function val(value: string, zh: string, en: string): ConfigKeyValueDoc {
  return { value, zh, en };
}

const ROLE_OVERRIDE_ZH = "可按角色覆盖：{ default: 值, <角色名>: 值 }。";
const ROLE_OVERRIDE_EN = "Per-role override: { default: value, <role>: value }.";
const BOOL_VALUES = [
  val("true", "开启", "Enabled"),
  val("false", "关闭", "Disabled"),
] as const;
const GUARD_RECORD_ZH =
  "键为匹配模式，值为拦截原因；值写 null 可关闭从上层继承来的同名规则。";
const GUARD_RECORD_EN =
  "Keys are patterns, values are the block reason; null silences a rule inherited from a lower layer.";
const COMPAT_PATH_ZH = "兼容外部代理配置时读取的文件路径覆盖：";
const COMPAT_PATH_EN = "Path override used when reading compatible external agent config: ";

export const CONFIG_KEY_METADATA: Readonly<Record<string, ConfigKeyMetadata>> =
  Object.fromEntries([
    // inbox
    keyDoc("inbox.userPromptFirst", GPL, "队列中用户消息优先于自动消息处理。", "User messages are handled before automatic messages in the inbox queue.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("inbox.steerWhileRunning", GPL, "会话运行中发送的消息作为插话注入当前回合，而不是排队等待。", "Messages sent while a session runs are injected into the current turn instead of queued.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("inbox.mergeWindowMs", G, "该毫秒窗口内连续到达的消息合并为一条（0-60000，默认 1500）。", "Messages arriving within this window (ms) are merged into one (0-60000, default 1500).", { example: "1500" }),
    keyDoc("inbox.maxItemChars", GPL, "单条排队消息的最大字符数，超出部分截断（默认 6000）。", "Maximum characters per queued message; longer text is truncated (default 6000).", { example: "6000" }),
    keyDoc("inbox.pauseAfterUserAbort", G, "用户中断后暂停处理队列，直到用户再次发送消息。", "Pause the inbox after the user aborts until the user sends again.", { values: BOOL_VALUES, example: "true" }),

    // agents
    keyDoc("agents.paths", GPL, "额外的角色定义目录列表。", "Extra directories to load agent role definitions from.", { example: '["~/agents"]' }),
    keyDoc("agents.disabled", GPL, "禁用的角色名列表，被禁用的角色不会出现在派发列表中。", "Role names hidden from the dispatch list.", { example: '["explore"]' }),
    keyDoc("agents.order", GPL, "角色显示顺序；列出的排在前面，其余保持发现顺序。", "Display order of roles; listed names first, the rest keep discovery order.", { example: '["coder","qa"]' }),
    keyDoc("agents.default", GPL, "未指定角色时派发使用的默认角色（默认 task）。", "Role used when a dispatch names no role (default task).", { example: "task" }),

    // models
    keyDoc("modelRoles", GPL, "模型角色到具体模型的映射（如 fast / default / strong）。", "Maps model roles (e.g. fast / default / strong) to concrete models.", { example: '{"fast":"provider/model"}' }),
    keyDoc("models.redirects", G, "通用模型路由映射规则：将匹配的模型引用或前缀无感转发到目标服务商/运行时（支持精确匹配与末尾 * 通配；to 可写多个目标，按顺序回退）。", "Model route redirect rules: transparently redirect matching model refs or prefixes to a target provider/runtime (exact match or trailing * wildcard; `to` may list several targets tried in order).", { example: '[{"from":"magpie/native-agy/*","to":"antigravity/*"}]' }),
    keyDoc("retry.modelFallback", GPL, "模型失败或额度耗尽时是否按备用链切换模型（未设置视为开启）。", "Switch along the fallback chain when a model fails or runs out of quota (unset = on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("retry.fallbackChains", GPL, "备用模型链，键支持角色名、具体模型（provider/model）或渠道通配（provider/*），元素格式 provider/model[:强度] 或 targetProvider/*。", "Fallback model chains keyed by role, model (provider/model), or provider wildcard (provider/*); entries are provider/model[:effort] or targetProvider/*.", { example: '{"default":["provider/model:high"],"google-ultra/*":["magpie/*"]}' }),
    keyDoc("retry.fallbackOn", GPL, "哪类错误允许切换到备用模型（默认 any）。", "Which provider errors may trigger switching to a fallback model (default any).", { values: [val("any", "所有渠道错误（默认）", "Any provider error (default)"), val("usage-limit", "仅额度或用量耗尽时", "Usage/quota limits only"), val("except-usage-limit", "除额度耗尽外的其他错误", "All errors except usage limits")], example: "any" }),
    keyDoc("retry.maxDelayMs", GPL, "单次重试最长等待毫秒数（默认 300000 即 5 分钟；0 表示不限）。超出后直接切备用或快速失败。", "Maximum wait per retry in ms (default 300000 = 5m; 0 disables the cap). Longer waits switch to a fallback or fail fast.", { example: "300000" }),
    keyDoc("retry.fallbackRevertPolicy", GPL, "因冷却切到备用模型后，何时切回原主力模型（默认 cooldown-expiry）。", "When to switch back to the primary model after a fallback (default cooldown-expiry).", { values: [val("cooldown-expiry", "冷却到期自动切回（默认）", "Revert when cooldown expires (default)"), val("never", "保持在备用模型", "Stay on the fallback model")], example: "cooldown-expiry" }),
    keyDoc("retry.waitForUsageReset", GPL, "无可用备用且上游给出明确重置时间时，是否允许超过重试等待上限按倒计时等待（默认关闭）。", "Wait past retry.maxDelayMs when no fallback is available and the provider reports an authoritative reset time (default off).", { values: BOOL_VALUES, example: "false" }),
    keyDoc("modelRoleOrder", GPL, "模型角色的显示顺序。", "Display order of model roles.", { example: '["fast","default","strong"]' }),

    // team
    keyDoc("team.enabled", GPL, "是否向会话提供多代理派发工具与团队入口。", "Whether sessions get multi-agent dispatch tools and team entry points.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("team.maxEffort", GPL, "所有角色与单次派发推理强度的上限（默认 high）。", "Upper bound on reasoning effort for all roles and dispatches (default high).", { isCap: true, example: "high" }),
    keyDoc("team.perCallModel.enabled", GPL, "是否允许单次派发临时指定模型。", "Allow a single dispatch to override its model.", { isCap: true, values: BOOL_VALUES, example: "false" }),
    keyDoc("team.perCallModel.allow", GPL, "单次派发可临时指定的模型白名单。", "Models a single dispatch may override to.", { isCap: true, example: '["provider/model"]' }),
    keyDoc("team.showResolvedModel", GPL, "在派发卡片上显示队员实际使用的模型。", "Show the resolved model on dispatch cards.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("team.maxConcurrent", GPL, "同时运行的队员上限（全局与项目覆盖共享同一组槽位，等待审批不占槽位，超出自动排队；可填 unlimited 或 >=1 的整数，默认 unlimited）。", "Maximum concurrently running members (global and project overrides share one slot pool; waiting for approval releases its slot; extras queue; 'unlimited' or integer >= 1, default 'unlimited').", { example: "unlimited" }),
    keyDoc("team.maxDepth", GPL, "子代理继续派发下级代理的最大层级（默认 2）。", "Maximum nesting depth of sub-agent dispatches (default 2).", { example: "2" }),
    keyDoc("team.agentIdleTtlMs", GPL, `空闲队员保留多久后回收（毫秒，默认 1500000）。${ROLE_OVERRIDE_ZH}`, `How long an idle member is kept before release (ms, default 1500000). ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "1500000" }),
    keyDoc("team.agentSoftRequestBudget", GPL, `队员请求次数软上限，达到后提醒收尾。${ROLE_OVERRIDE_ZH}`, `Soft request budget per member; reaching it asks the member to wrap up. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "80" }),
    keyDoc("team.agentCompactionThreshold", GPL, `队员上下文压缩阈值：10-100 为百分比，大于 100 为 token 数。${ROLE_OVERRIDE_ZH}`, `Member context compaction threshold: 10-100 is a percentage, above 100 is tokens. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "80" }),
    keyDoc("team.wait.timeoutSec", GPL, "等待队员结果的超时秒数（默认 600）。", "Timeout in seconds when waiting for member results (default 600).", { example: "600" }),
    keyDoc("team.yield.reminderMax", GPL, `队员未按格式交付时的最多提醒次数（默认 3）。${ROLE_OVERRIDE_ZH}`, `Maximum reminders when a member's delivery is malformed (default 3). ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "3" }),
    keyDoc("team.yield.schemaMode", GPL, `队员交付结构的校验方式。${ROLE_OVERRIDE_ZH}`, `How member deliveries are validated. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, values: [val("permissive", "宽松：不合格也接收并提示", "Permissive: accept and warn"), val("strict", "严格：不合格要求重交", "Strict: require a resubmission")], example: "permissive" }),
    keyDoc("team.yield.schemaRetries", GPL, `严格模式下交付不合格时的重试次数（默认 2）。${ROLE_OVERRIDE_ZH}`, `Retries for invalid deliveries in strict mode (default 2). ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "2" }),
    keyDoc("team.restoreOnRestart", G, "应用重启后恢复未完成的队员。", "Restore unfinished members after an app restart.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("team.subagentAsk", GPL, `队员提问由谁回答。${ROLE_OVERRIDE_ZH}`, `Who answers member questions. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, values: [val("lead", "主控回答", "The lead answers"), val("user", "直接问用户", "Ask the user directly")], example: "lead" }),
    keyDoc("team.approvalRouting", GPL, "队员的审批请求交给谁处理。", "Who handles member approval requests.", { values: [val("user", "弹给用户审批", "The user approves"), val("lead", "由主控代为审批", "The lead approves")], example: "user" }),
    keyDoc("team.directFix.enabled", GPL, "允许评审角色发现明确缺陷时直接唤醒同会话原作者返修并抄送主控（默认开启）。", "Allow peer-review roles to directly wake the sibling author for clear fixes while CC-ing the lead (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("team.isolation.apply", GPL, "隔离工作区中队员改动的回收方式。", "How changes from an isolated member workspace are brought back.", { values: [val("patch", "以补丁应用回主工作区", "Apply back as a patch"), val("retain", "保留隔离目录，不自动应用", "Keep the isolated copy, do not apply"), val("auto", "能干净应用就应用，否则保留", "Apply when clean, otherwise keep")], example: "patch" }),
    keyDoc("team.isolation.root", GPL, "隔离工作区的根目录。", "Root directory for isolated member workspaces.", { example: "~/.mira/isolation" }),
    keyDoc("team.flow.team", GPL, "新会话是否默认进入团队模式。", "Whether new sessions start in team mode.", { values: [val("on", "总是进入团队模式", "Always use team mode"), val("off", "默认不进入（默认值）", "Do not use team mode (default)"), val("auto", "同时有 2 个以上在途任务时自动进入", "Enter automatically with 2+ in-flight tasks")], example: "auto" }),
    keyDoc("team.flow.allow", GPL, "允许派发的角色白名单；未设置表示不限制。", "Whitelist of roles that may be dispatched; unset means no limit.", { example: '["coder","qa"]' }),
    keyDoc("team.rigor.default", GPL, "严谨度默认下限：决定合并前默认需要哪些核验结论。", "Default rigor floor: decides which verification verdicts are required before merge.", { values: [val("self", "自检：无强制核验结论（默认值）", "Self: no mandatory verdict (default)"), val("standard", "标准：需要 qa 质量门禁结论，没有 qa 角色时由评审角色给出；纯文档改动降为自检", "Standard: requires a qa gate verdict, or one from a review role when no qa role exists; docs-only changes drop to self"), val("strict", "严格：需要评审结论（优先异厂商模型），有 qa 角色时还需要 qa 门禁", "Strict: requires a reviewer verdict, preferably from another vendor, plus the qa gate when a qa role exists")], example: "standard" }),
    keyDoc("team.rigor.selfPaths", GPL, "仅命中这些路径模式的改动在标准严谨度下自动归为自检（默认 [\"**/*.md\",\"docs/**\"]）。", "Changes touching only these path patterns drop to self rigor under standard default (default [\"**/*.md\",\"docs/**\"]).", { example: '["**/*.md","docs/**"]' }),
    keyDoc("team.rigor.strict", GPL, "严格严谨度触发规则对象（paths、migrations、labels、crossModules）。", "Strict rigor trigger rules object (paths, migrations, labels, crossModules).", { example: '{"paths":["src/auth/**"],"migrations":true}' }),
    keyDoc("team.rigor.strict.paths", GPL, "命中任意路径模式即触发严格严谨度，合并前必须通过评审（优先异厂商模型）。", "Matching any path pattern triggers strict rigor, requiring a review verdict before merge, preferably from another vendor.", { example: '["src/auth/**","src/billing/**"]' }),
    keyDoc("team.rigor.strict.migrations", GPL, "命中数据库迁移或破坏性 SQL 规则时触发严格严谨度（布尔值、单路径模式或模式数组）。", "Triggers strict rigor on database migrations or destructive SQL (boolean, pattern, or pattern list).", { example: "true" }),
    keyDoc("team.rigor.strict.labels", GPL, "PR 或关联 Issue 带这些风险标签时触发严格严谨度（默认 [\"风险:高\",\"risk:high\"]）。", "PR or linked issue labels that trigger strict rigor (default [\"风险:高\",\"risk:high\"]).", { example: '["风险:高","risk:high"]' }),
    keyDoc("team.rigor.strict.crossModules", GPL, "改动跨至少 N 个顶层/包模块时触发严格严谨度（未设置表示不按跨模块触发）。", "Triggers strict rigor when changes span at least N modules (unset disables cross-module trigger).", { example: "2" }),
    keyDoc("team.verifier.models", GPL, "跨厂商核验员的有序候选模型列表；当默认评审模型与作者同厂商时按序挑选不同厂商的可用模型；都没有时沿用默认评审模型并记录。", "Ordered candidate models for cross-vendor verifiers when the default review model shares the author's vendor. If none qualifies, the default review model is used and noted.", { example: '["openai/gpt-5.4","google/gemini-4-neon"]' }),
    keyDoc("team.guard.enabled", GPL, "是否启用团队护栏（路径、命令、工具与角色限制）。", "Enable team guard rules (path, command, tool and role limits).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("team.guard.writePaths", GPL, `禁止队员写入的路径。${GUARD_RECORD_ZH}`, `Paths members may not write. ${GUARD_RECORD_EN}`, { example: '{"db/migrations/**":"迁移由人工编写"}' }),
    keyDoc("team.guard.readPaths", GPL, `禁止队员读取的路径。${GUARD_RECORD_ZH}`, `Paths members may not read. ${GUARD_RECORD_EN}`, { example: '{".env*":"不读密钥"}' }),
    keyDoc("team.guard.readSkills", GPL, `禁止队员加载的技能。${GUARD_RECORD_ZH}`, `Skills members may not load. ${GUARD_RECORD_EN}`, { example: '{"release":"仅主控使用"}' }),
    keyDoc("team.guard.tools", GPL, `禁止队员调用的工具。${GUARD_RECORD_ZH}`, `Tools members may not call. ${GUARD_RECORD_EN}`, { example: '{"browser":"浏览器验证归测试"}' }),
    keyDoc("team.guard.commands", GPL, `禁止队员执行的命令。${GUARD_RECORD_ZH}`, `Commands members may not run. ${GUARD_RECORD_EN}`, { example: '{"git push":"提交由主控负责"}' }),
    keyDoc("team.guard.localHttp", GPL, "禁止队员访问本机 HTTP 服务时给出的原因；null 表示不限制。", "Reason given when members are blocked from local HTTP services; null means allowed.", { example: '"本机服务只由测试访问"' }),
    keyDoc("team.guard.forbidRoles", GPL, "禁止派发的角色（含带后缀的变体，如 reviewer 同时禁止 reviewer-pro）；团队模式关闭时同样生效。", "Roles that may never be dispatched, including suffixed variants (reviewer also blocks reviewer-pro); applies even with team mode off.", { example: '["reviewer"]' }),
    keyDoc("team.guard.leadPathsAlways", GPL, "主控始终可以写入的路径，不受护栏限制。", "Paths the lead may always write regardless of guard rules.", { example: '["temp/**"]' }),
    keyDoc("team.guard.roles", GPL, "护栏规则适用的角色；未设置表示所有队员。", "Roles the guard rules apply to; unset means every member.", { example: '["coder"]' }),
    keyDoc("team.guard.allow", GPL, "始终放行的命令或地址前缀（默认含 agent://、history://、proc://、temp/、git status/diff/log、gh issue/pr view）。", "Command or URL prefixes that are always allowed (default includes agent://, history://, proc://, temp/, git status/diff/log, gh issue/pr view).", { example: '["git status"]' }),
    keyDoc("team.guard.continuationLimit", GPL, "同一队员续派次数上限（1-1000）。", "Maximum continuations of the same member (1-1000).", { example: "5" }),
    keyDoc("team.guard.contextGate", GPL, "队员上下文占用达到该阈值后要求交接：10-100 为百分比，大于 100 为 token 数。", "Members must hand off once context use reaches this threshold: 10-100 is a percentage, above 100 is tokens.", { example: "85" }),
    keyDoc("team.guard.gates", GPL, "额外的门禁定义，按名称配置。", "Additional named gate definitions.", { example: '{"check":{"command":"bun run check"}}' }),
    keyDoc("team.guard.planGate", GPL, "改法清单闸：派给 roles 的任务书必须写「marker<清单路径或逐文件改法>」，同一行要有文件路径。", "Plan gate: briefs for the listed roles must contain \"<marker><plan path or per-file changes>\" with a file path on the same line.", { example: '{"roles":"coder,coder-pro","marker":"改法清单："}' }),
    keyDoc("team.guard.dynamicGate", GPL, "动态验收闸：派给 roles 的任务命中 patterns（起服务、整链验收）时，必须写「marker<触发项> <改动文件>」。", "Dynamic acceptance gate: tasks for the listed roles that match patterns (start services, full-chain acceptance) must contain \"<marker><trigger> <changed file>\".", { example: '{"roles":"qa","marker":"动态验收命中：","patterns":["起服务"]}' }),
    keyDoc("team.guard.surfaceGate", GPL, "工作面闸：派给 roles 的任务命中界面路径 patterns 时被拦，除非写「marker<理由>」。", "Surface gate: tasks for the listed roles that match UI path patterns are blocked unless they contain \"<marker><reason>\".", { example: '{"roles":"coder","marker":"界面豁免：","patterns":["\\\\.vue\\\\b"]}' }),
    keyDoc("team.profile", GPL, "项目团队说明文件路径（默认 .mira/team/profile.md）。", "Path of the project team profile (default .mira/team/profile.md).", { example: ".mira/team/profile.md" }),
    keyDoc("team.watch.enabled", GPL, "是否监控队员运行（打转、停滞、超长回复）。", "Watch members for loops, stalls and oversized replies.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("team.watch.enforce", GPL, "监控命中时直接拦截，而不只是提醒。", "Block when a watch rule hits instead of only warning.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("team.watch.hardCap", GPL, `队员请求次数硬上限，达到后锁定并要求交接；最近的操作没有重复时最多放宽到 1.5 倍。${ROLE_OVERRIDE_ZH}`, `Hard request cap per member; reaching it locks the member and requires a handoff. A member whose latest tool calls are not repeating may use up to 1.5 times the cap. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "200" }),
    keyDoc("team.watch.handoffNoticeAt", GPL, `上下文占用达到该阈值时提醒准备交接：10-100 为百分比，大于 100 为 token 数。${ROLE_OVERRIDE_ZH}`, `Warn the member to prepare a handoff at this context threshold: 10-100 is a percentage, above 100 is tokens. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "70" }),
    keyDoc("team.watch.replyMaxChars", GPL, `队员最终回复的字符上限。${ROLE_OVERRIDE_ZH}`, `Character limit for a member's final reply. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "6000" }),
    keyDoc("team.watch.repeatLimit", GPL, "同一命令无进展重复执行的次数上限（默认 3）。", "How often the same command may repeat without progress (default 3).", { example: "3" }),
    keyDoc("team.watch.sleepPollMinSeconds", GPL, "允许的最短 sleep 轮询间隔秒数（默认 3）。", "Minimum allowed sleep-poll interval in seconds (default 3).", { example: "3" }),
    keyDoc("team.watch.stallMinutes", GPL, `队员无进展多少分钟视为停滞（默认 15）。${ROLE_OVERRIDE_ZH}`, `Minutes without progress before a member counts as stalled (default 15). ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "15" }),
    keyDoc("team.watch.externalWaitMinutes", GPL, `等待外部事件（CI、审批）的最长分钟数（默认 15）。${ROLE_OVERRIDE_ZH}`, `Maximum minutes to wait for external events such as CI or approval (default 15). ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, example: "15" }),
    keyDoc("team.watch.memberCommands", GPL, "禁止队员执行的命令：「正则 → 原因」对所有队员生效；「角色 → [{pattern, reason}]」只对该角色（含 角色-* 变体）生效。", "Commands members may not run: \"<regex>: <reason>\" applies to every member; \"<role>: [{pattern, reason}]\" applies to that role and its <role>-* variants.", { example: '{"qa":[{"pattern":"\\\\bnpm publish\\\\b","reason":"发布由主控负责"}]}' }),
    keyDoc("team.watch.memberDelivery", GPL, "按角色约定队员交付内容的要求。", "Per-role delivery requirements for members.", { example: '{"coder":{"requires":["自检"]}}' }),
    keyDoc("team.watch.memberWritePaths", GPL, "按角色限制队员可写入的路径。", "Per-role writable path restrictions for members.", { example: '{"qa":["test/**"]}' }),
    keyDoc("team.watch.scriptGuard", GPL, `禁止队员通过脚本改写源码文件。${ROLE_OVERRIDE_ZH}`, `Block members from rewriting source files through scripts. ${ROLE_OVERRIDE_EN}`, { roleOverridable: true, values: BOOL_VALUES, example: "true" }),
    keyDoc("team.watch.judgeModel", GPL, "判定队员是否打转时使用的模型角色（默认 smol）。", "Model role used to judge whether a member is looping (default smol).", { example: "smol" }),

    // session
    keyDoc("session.outcome.enabled", GPL, "会话结束时生成结果摘要卡片。", "Produce an outcome card when a session finishes.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("session.delivery.archiveOnPrOpen", GPL, "PR 创建（未合并）即可归档会话。", "Archive a session as soon as its PR is opened (not merged).", { values: BOOL_VALUES, example: "false" }),
    keyDoc("session.delivery.autoArchiveOnMerged", GPL, "会话的 PR 已合并、结果为「可关闭」，且没有运行中的代理或后台作业、排队消息、待回答的问题或待审批操作时，自动归档（默认关闭）。", "Archive a session automatically once its PR is merged, its outcome is can_close, and it has no running agents or background jobs, queued prompts, or pending questions or approvals (default off).", { values: BOOL_VALUES, example: "false" }),
    keyDoc("session.stallMinutes", GPL, "会话无进展多少分钟视为停滞（默认 10）。", "Minutes without progress before a session counts as stalled (default 10).", { example: "10" }),
    keyDoc("session.autoResume", G, "应用重启后自动恢复中断的会话。", "Resume interrupted sessions after an app restart.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("session.continueShortcut", G, "输入该字符即发送「继续」（默认 .）。", "Typing this alone sends 'continue' (default .).", { example: "." }),
    keyDoc("session.recap.enabled", G, "离开一段时间后回到会话时显示回顾。", "Show a recap when returning to a session after a while.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("session.recap.idleMinutes", G, "空闲多少分钟后生成回顾（默认 20）。", "Idle minutes before a recap is generated (default 20).", { example: "20" }),
    keyDoc("session.recap.modelRole", G, "生成回顾使用的模型角色（默认 smol）。", "Model role used for recaps (default smol).", { example: "smol" }),
    keyDoc("session.promptSuggestion.enabled", G, "回合结束后给出下一步输入建议。", "Suggest the next prompt after a turn ends.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("session.promptSuggestion.modelRole", G, "生成输入建议使用的模型角色（默认 smol）。", "Model role used for prompt suggestions (default smol).", { example: "smol" }),
    keyDoc("session.titlePrompt", GPL, "生成会话标题的提示词文件路径。", "Path of the prompt file used to title sessions.", { example: ".mira/TITLE_SYSTEM.md" }),
    keyDoc("session.btw.prefix", G, "以该前缀开头的消息作为旁路提问，不打断当前任务（默认 ?）。", "Messages starting with this prefix are side questions that do not interrupt the task (default ?).", { example: "?" }),
    keyDoc("session.leadCandidates", GPL, "新会话可选的主控模型候选列表。", "Candidate lead models for new sessions.", { example: '[{"model":"provider/model"}]' }),
    keyDoc("session.leadModelOverride.enabled", GPL, "是否允许派发任务时单次指定主控模型（默认关闭）。", "Allow a single task dispatch to specify the lead model (default false).", { isCap: true, values: BOOL_VALUES, example: "false" }),
    keyDoc("session.leadModelOverride.allow", GPL, "允许单次指定的主控模型额外白名单（与启用主控候选合并生效）。", "Extra allowlist of lead models permitted for per-dispatch overrides (combined with enabled lead candidates).", { isCap: true, example: '["provider/model"]' }),
    keyDoc("session.leadRouter.modelRole", GPL, "为新会话挑选主控模型时使用的模型角色（默认 fast）。", "Model role that picks the lead model for new sessions (default fast).", { example: "fast" }),
    keyDoc("session.leadRouter.model", GPL, "挑选主控模型时直接指定的模型，优先于 modelRole。", "Explicit model for picking the lead model; overrides modelRole.", { example: "provider/model" }),
    keyDoc("session.leadRouter.timeoutMs", GPL, "挑选主控模型的超时毫秒数（200-30000，默认 8000）。", "Timeout in ms for picking the lead model (200-30000, default 8000).", { example: "8000" }),

    // compaction
    keyDoc("compaction.enabled", GPL, "上下文接近上限时自动压缩。", "Compact context automatically near the limit.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("compaction.thresholdPercent", GPL, "上下文占用达到该百分比时开始压缩（50-95，默认 60）。", "Start compacting at this percentage of the context window (50-95, default 60).", { example: "60" }),
    keyDoc("compaction.keepRecentTokens", GPL, "压缩时保留的最近 token 数（默认 20000）。", "Recent tokens kept verbatim when compacting (default 20000).", { example: "20000" }),
    keyDoc("compaction.methodOrder", GPL, "依次尝试的压缩方式。", "Compaction methods tried in order.", { values: [val("shake", "裁剪旧的大工具结果", "Trim large old tool results"), val("remote", "由模型服务端压缩", "Provider-side compaction"), val("handoff", "生成交接摘要后续接", "Continue from a handoff summary"), val("soft", "本地摘要压缩", "Local summary compaction")], example: '["shake","remote","handoff","soft"]' }),
    keyDoc("compaction.shake.minResultChars", GPL, "超过该字符数的工具结果才会被裁剪（默认 4000）。", "Only tool results longer than this are trimmed (default 4000).", { example: "4000" }),
    keyDoc("compaction.shake.keepRecentTurns", GPL, "裁剪时保留的最近回合数（默认 2）。", "Recent turns left untouched when trimming (default 2).", { example: "2" }),
    keyDoc(
      "compaction.smartShake.mode",
      GPL,
      "按缓存状态与回本成本智能裁剪上下文的模式（off 关闭、record 仅记录且为首次上线默认、enabled 启用）。",
      "Cache-aware, cost-justified context shaking mode (off disables, record logs decisions without modifying requests [default], enabled trims automatically).",
      {
        values: [
          val("off", "关闭", "Off"),
          val("record", "仅记录（首次上线默认）", "Record only (default)"),
          val("enabled", "启用", "Enabled"),
        ],
        example: "record",
      },
    ),

    // promptCache
    keyDoc("promptCache.retention", GPL, "提示词缓存保留时长。", "Prompt cache retention.", { values: [val("short", "短（约 5 分钟，也可写 5m）", "Short (about 5 minutes, also 5m)"), val("long", "长（约 1 小时，也可写 1h）", "Long (about 1 hour, also 1h)")], example: "short" }),
    keyDoc("promptCache.idleMaxMinutes", GPL, "回合结束后最多持续预热多少分钟（0-60，默认 10；0 表示空闲不预热）。", "Maximum minutes to keep warming the cache after a turn settles (0-60, default 10; 0 disables idle warming).", { example: "10" }),
    keyDoc("promptCache.warming", GPL, "空闲时预热提示词缓存，避免缓存过期。", "Warm the prompt cache while idle so it does not expire.", { values: BOOL_VALUES, example: "true" }),

    // history
    keyDoc("history.enabled", G, "记录输入历史以便搜索复用。", "Record prompt history for search and reuse.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("history.maxEntries", G, "输入历史最多保留条数（默认 20000）。", "Maximum prompt history entries (default 20000).", { example: "20000" }),
    keyDoc("history.exclude", G, "不记入历史的输入匹配模式。", "Patterns for prompts that are not recorded.", { example: '["^/"]' }),

    // composer
    keyDoc("composer.shellPrefix", G, "输入框以 ! 开头时直接执行 shell 命令。", "A prompt starting with ! runs a shell command.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("composer.pythonPrefix", G, "输入框以 $ 开头时直接执行 Python 代码。", "A prompt starting with $ runs Python code.", { values: BOOL_VALUES, example: "true" }),

    // notifications
    keyDoc("notifications.enabled", G, "通知总开关；关闭后电脑弹窗和外部渠道（如 Telegram）都不再发送。只关电脑弹窗请改 notifications.desktop。", "Master switch; off stops both popups on the computer and external channels such as Telegram. To stop only the popups, use notifications.desktop.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.desktop", G, "电脑（Mac 等）上的系统通知弹窗；关闭后外部渠道和应用内消息照常。", "System notification popups on the computer (Mac and others); external channels and in-app messages keep working when off.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.events.needsInput", G, "需要确认、回答或审批时弹出电脑通知，不影响外部渠道。", "Desktop popup when input or approval is needed; external channels are unaffected.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.events.done", G, "回合完成时弹出电脑通知，不影响外部渠道。", "Desktop popup when a turn completes; external channels are unaffected.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.events.error", G, "运行出错时弹出电脑通知，不影响外部渠道。", "Desktop popup on errors; external channels are unaffected.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.events.stalled", G, "会话停滞时弹出电脑通知，不影响外部渠道。", "Desktop popup when a session stalls; external channels are unaffected.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.events.teamAlert", G, "队员告警时弹出电脑通知，不影响外部渠道。", "Desktop popup on team member alerts; external channels are unaffected.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.suppressWhenFocused", G, "正在查看该会话时不弹通知。", "Skip notifications for the session you are viewing.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("notifications.mergeWindowSec", G, "同一会话在该秒数内的通知合并（默认 30）。", "Merge notifications from one session within this many seconds (default 30).", { example: "30" }),
    keyDoc("notifications.sound", G, "通知时播放提示音。", "Play a sound with notifications.", { values: BOOL_VALUES, example: "false" }),
    keyDoc("notifications.channels", G, "接收通知的外部渠道，如 Telegram、微信；单独开关某一个用 mira notification channel set。", "External channels that receive notifications; switch a single one with mira notification channel set.", { example: '["im"]' }),
    keyDoc("notifications.levels", G, "推送到渠道的通知级别。", "Notification levels forwarded to channels.", { values: [val("needs-user", "需要用户处理", "Needs the user"), val("error", "出错", "Errors"), val("stalled", "停滞", "Stalls"), val("budget", "预算告警", "Budget alerts"), val("info", "一般信息", "Informational")], example: '["needs-user","error"]' }),

    // commands
    keyDoc("commands.dirs", GPL, "斜杠命令文件的搜索目录。", "Directories searched for slash command files.", { example: '[".mira/commands"]' }),
    keyDoc("commands.sortByUsage", G, "斜杠命令按使用频率排序。", "Sort slash commands by usage.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("commands.startPrompt", GPL, "新会话开始时自动发送的提示词。", "Prompt sent automatically when a session starts.", { example: '"先读 AGENTS.md"' }),
    keyDoc("commands.startSkill", GPL, "新会话开始时自动加载的技能。", "Skill loaded automatically when a session starts.", { example: "onboarding" }),

    // presence
    keyDoc("presence.awayAfterMinutes", G, "无键鼠操作多少分钟视为离开（默认 10）。", "Minutes without input before you count as away (default 10).", { example: "10" }),

    // updates
    keyDoc("updates.channel", G, "接收哪类版本更新（默认 stable）。", "Which releases to receive as updates (default stable).", { values: [val("stable", "仅正式版（默认）", "Stable releases only (default)"), val("beta", "测试版与正式版中较新的一个", "The newest of beta and stable releases")], example: "stable" }),

    keyDoc("updates.autoCheck", G, "自动检查新版本（正式版每天、测试版每小时），发现后只提醒、不自动安装（默认关闭）。", "Check for a new version automatically (daily on stable, hourly on beta); notifies and never installs (off by default).", { values: BOOL_VALUES, example: "false" }),

    // unattended
    keyDoc("unattended.autoContinueMax", GPL, "无人值守时单次最多自动续跑轮数（默认 50）。", "Maximum automatic continuations in unattended mode (default 50).", { example: "50" }),
    keyDoc("unattended.stallNoToolTurns", GPL, "连续多少轮无工具调用视为停滞（默认 3）。", "Turns without tool calls before unattended mode counts as stalled (default 3).", { example: "3" }),
    keyDoc("unattended.preventSleep", G, "无人值守运行期间阻止电脑休眠。", "Keep the computer awake while unattended work runs.", { values: BOOL_VALUES, example: "true" }),

    // autopilot
    keyDoc("autopilot.stallThresholdMs", GPL, "自动驾驶卡住检测阈值（毫秒，默认 120000 即 2 分钟；设为 0 关闭）。", "Idle duration in milliseconds before autopilot emits session_stalled (default 120000 = 2m; 0 disables).", { example: "120000" }),
    keyDoc("autopilot.stallCheckIntervalMs", GPL, "自动驾驶卡住检测扫描间隔（毫秒，默认 30000 即 30 秒；设为 0 关闭）。", "Polling interval in milliseconds for autopilot stall detection (default 30000 = 30s; 0 disables).", { example: "30000" }),
    keyDoc("autopilot.deliveryReconcileIntervalMs", GPL, "自动驾驶交付状态定时对账间隔（毫秒，默认 60000 即 60 秒；设为 0 关闭）。", "Polling interval in milliseconds for autopilot delivery reconciliation (default 60000 = 60s; 0 disables).", { example: "60000" }),
    keyDoc("autopilot.refillCheckIntervalMs", GPL, "自动驾驶有空位时重新检查可接手 Issue 的间隔（毫秒，默认 60000 即 60 秒；设为 0 关闭）。", "Polling interval in milliseconds for picking up new issues while autopilot has open slots (default 60000 = 60s; 0 disables).", { example: "60000" }),
    keyDoc("autopilot.issueWatchIntervalMs", GPL, "自动驾驶检查进行中需求是否有变化的间隔（毫秒，默认 60000 即 60 秒；设为 0 关闭）。", "Polling interval in milliseconds for changes to issues autopilot sessions are working on (default 60000 = 60s; 0 disables).", { example: "60000" }),
    keyDoc("autopilot.queueHoldAt", GPL, "全局队员排队人数达到该值时，自动驾驶暂缓开新 Issue（默认 4；设为 0 关闭）。", "Global queued teammate count at which autopilot holds off starting new issues (default 4; 0 disables).", { example: "4" }),
    keyDoc("autopilot.queueResumeAt", GPL, "因队员排队暂缓后，排队人数降到该值及以下时自动继续开工（默认 1，最高不超过 queueHoldAt - 1）。", "Queued teammate count at or below which a held autopilot resumes starting new issues (default 1; clamped to at most queueHoldAt - 1).", { example: "1" }),
    keyDoc("autopilot.userWaitReminderMs", GPL, "自动驾驶中等待用户本人处理（提问或审批）的首次再次提醒间隔（毫秒，默认 1800000 即 30 分钟，后续翻倍至最高 4 小时；设为 0 关闭）。", "Initial re-reminder interval in milliseconds while an autopilot item waits for you (default 1800000 = 30m, doubling up to 4h; 0 disables).", { example: "1800000" }),
    keyDoc("autopilot.maxTotalRunning", G, "自动驾驶（Autopilot）跨项目同时运行的托管任务总上限（0–1000，默认 0 表示不限制）。", "Global maximum number of running autopilot items across all enabled projects (0–1000, default 0 = unlimited).", { example: "0" }),
    keyDoc("autopilot.driverTakeover.enabled", GPL, "外部驾驶员长时间无响应且有事项待处理时，是否自动由秘书接手（默认开启）。", "Whether the secretary takes over when an external autopilot driver stops responding while items are pending (default true).", { example: "true" }),
    keyDoc("autopilot.driverTakeover.timeoutMinutes", GPL, "判定外部驾驶员无响应的时长（分钟，正整数，默认 10）。", "Minutes without a response before an external autopilot driver counts as unresponsive (positive integer, default 10).", { example: "10" }),

    // hooks
    keyDoc("hooks.dangerFloor.rules", GPL, "危险命令底线规则；只能追加，不能删除内置规则。", "Danger floor rules for risky commands; append-only, built-in rules cannot be removed.", { appendOnly: true, example: '[{"id":"no-prod","pattern":"kubectl .*prod"}]' }),
    keyDoc("hooks.dangerFloor.skip", G, "跳过的危险命令底线规则（按规则 id）。", "Danger floor rules to skip, by rule id.", { example: '{"rm-rf":true}' }),

    // keybindings
    keyDoc("keybindings.agentHub", G, "打开队员面板的快捷键（默认 Alt+A）。", "Shortcut for the agent hub (default Alt+A).", { example: "Alt+A" }),
    keyDoc("keybindings.sessionSwitcher", G, "打开会话切换器的快捷键（默认 Mod+P）。", "Shortcut for the session switcher (default Mod+P).", { example: "Mod+P" }),
    keyDoc("keybindings.historySearch", G, "打开历史搜索的快捷键（默认 Mod+Shift+H）。", "Shortcut for history search (default Mod+Shift+H).", { example: "Mod+Shift+H" }),
    keyDoc("keybindings.cycleEffort", G, "切换思考强度的快捷键（默认 Shift+Tab）。", "Shortcut that cycles reasoning effort (default Shift+Tab).", { example: "Shift+Tab" }),
    keyDoc("keybindings.cyclePermission", G, "切换权限模式的快捷键（默认 Mod+Shift+P）。", "Shortcut that cycles the permission mode (default Mod+Shift+P).", { example: "Mod+Shift+P" }),

    // compat
    keyDoc("compat.omp.enabled", G, "读取兼容的外部代理配置作为最低优先级的一层。", "Read compatible external agent config as the lowest-priority layer.", { values: BOOL_VALUES, example: "false" }),
    keyDoc("compat.omp.paths", G, "兼容外部代理配置的各文件路径覆盖。", "Path overrides for compatible external agent config files.", { example: '{"guard":".omp/team/guard.yml"}' }),
    keyDoc("compat.omp.paths.globalAgents", G, `${COMPAT_PATH_ZH}全局角色目录。`, `${COMPAT_PATH_EN}global agents directory.`),
    keyDoc("compat.omp.paths.projectAgents", G, `${COMPAT_PATH_ZH}项目角色目录。`, `${COMPAT_PATH_EN}project agents directory.`),
    keyDoc("compat.omp.paths.globalGuard", G, `${COMPAT_PATH_ZH}全局护栏文件。`, `${COMPAT_PATH_EN}global guard file.`),
    keyDoc("compat.omp.paths.guard", G, `${COMPAT_PATH_ZH}项目护栏文件。`, `${COMPAT_PATH_EN}project guard file.`),
    keyDoc("compat.omp.paths.teamWatch", G, `${COMPAT_PATH_ZH}队员监控配置。`, `${COMPAT_PATH_EN}team watch config.`),
    keyDoc("compat.omp.paths.dangerFloor", G, `${COMPAT_PATH_ZH}危险命令底线规则。`, `${COMPAT_PATH_EN}danger floor rules.`),
    keyDoc("compat.omp.paths.titleSystem", G, `${COMPAT_PATH_ZH}会话标题提示词。`, `${COMPAT_PATH_EN}session title prompt.`),
    keyDoc("compat.omp.paths.globalConfig", G, `${COMPAT_PATH_ZH}全局配置文件。`, `${COMPAT_PATH_EN}global config file.`),
    keyDoc("compat.omp.paths.projectConfig", G, `${COMPAT_PATH_ZH}项目配置文件。`, `${COMPAT_PATH_EN}project config file.`),
    keyDoc("compat.omp.paths.profile", G, `${COMPAT_PATH_ZH}团队说明文件。`, `${COMPAT_PATH_EN}team profile.`),

    // context
    keyDoc("context.global.enabled", GPL, "向会话注入全局上下文文件。", "Inject the global context file into sessions.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("context.compat.claudeGlobal", GPL, "同时注入用户目录下的 CLAUDE.md。", "Also inject the user-level CLAUDE.md.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("context.compat.claudeProject", GPL, "同时注入项目中的 CLAUDE.md。", "Also inject the project CLAUDE.md.", { values: BOOL_VALUES, example: "true" }),

    // tools
    keyDoc("tools.disabled", GPL, "对会话隐藏的工具名列表。", "Tool names hidden from sessions.", { example: '["browser"]' }),
    keyDoc("tools.edit.mode", GPL, "代码编辑使用的语法。", "Syntax used for code edits.", { values: [val("auto", "按模型能力自动选择（默认值）", "Pick by model capability (default)"), val("hashline", "带行哈希的锚点编辑", "Hash-anchored line edits"), val("replace", "字符串查找替换", "Find-and-replace"), val("patch", "统一 diff 补丁", "Unified diff patches")], example: "auto" }),
    keyDoc("tools.edit.fuzzyMatch", GPL, "编辑时容忍空白与缩进差异。", "Tolerate whitespace and indentation differences when editing.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("tools.edit.enforceSeenLines", GPL, "修改尚未读过的代码行时的处理。", "What happens when editing lines that were not read.", { values: [val("off", "不检查", "No check"), val("warn", "提醒（默认值）", "Warn (default)"), val("strict", "直接拦截", "Block")], example: "warn" }),
    keyDoc("tools.edit.diagnosticsOnEdit", GPL, "写入后立即返回语法与类型诊断。", "Return syntax and type diagnostics right after a write.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("tools.edit.modelOverrides", GPL, "按模型覆盖编辑语法。", "Per-model edit syntax overrides.", { example: '{"provider/model":"replace"}' }),
    keyDoc("tools.bash.rtk", GPL, "压缩常见命令的冗长输出以节省上下文。", "Condense verbose output of common commands to save context.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("tools.lsp.enabled", GPL, "启用语言服务（跳转、引用、诊断）。", "Enable language servers (definitions, references, diagnostics).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("tools.lsp.idleTimeoutSec", GPL, "语言服务空闲多少秒后关闭（默认 300）。", "Idle seconds before a language server stops (default 300).", { example: "300" }),
    keyDoc("tools.lsp.servers", GPL, "自定义语言服务定义，按名称配置。", "Custom language server definitions by name.", { example: '{"lua":{"languageId":"lua","extensions":[".lua"],"command":"lua-language-server"}}' }),
    keyDoc("tools.webSearch.provider", GPL, "网页搜索服务（默认 auto 自动选择）。", "Web search provider (default auto).", { example: "auto" }),
    keyDoc("tools.webSearch.keyless", GPL, "没有密钥时允许使用免密钥的搜索方式。", "Allow keyless search when no API key is configured.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("tools.webSearch.timeoutSec", GPL, "网页搜索超时秒数（默认 45）。", "Web search timeout in seconds (default 45).", { example: "45" }),
    keyDoc("tools.webSearch.searxngUrl", GPL, "自建 SearXNG 服务地址。", "URL of a self-hosted SearXNG instance.", { example: "http://localhost:8080" }),

    // changeGate (merge gate)
    keyDoc("changeGate.blockedPaths", GPL, "合并门禁的高风险路径：改动命中时合并会弹出审批卡片等用户批准，否则自动合并。默认含部署、CI、密钥、环境变量与认证相关路径。", "High-risk paths for the merge gate: a change touching them shows an approval card the user must approve; otherwise the merge is automatic. Defaults cover deploy, CI, secrets, env and auth paths.", { example: '["k8s/**",".env*"]' }),
    keyDoc("changeGate.sqlScan", GPL, "扫描 SQL 与迁移文件新增行中的破坏性语句（DROP、TRUNCATE、无条件 DELETE 等），命中时合并需审批。", "Scan added lines of SQL and migration files for destructive statements (DROP, TRUNCATE, unconditional DELETE...); a hit requires approval to merge.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("changeGate.blockedLabels", GPL, "PR 带有这些标签时合并需审批（默认 待人工验证）。", "PRs carrying these labels require approval to merge (default 待人工验证).", { example: '["待人工验证"]' }),

    // plan
    keyDoc("plan.default", GPL, "新任务是否先出计划。", "Whether new tasks start with a plan.", { values: [val("off", "不出计划", "No plan"), val("suggest", "复杂任务建议先出计划（默认值）", "Suggest a plan for complex tasks (default)"), val("always", "总是先出计划", "Always plan first")], example: "suggest" }),

    // privacy (global-only: untrusted repo config must not weaken masking)
    keyDoc("privacy.enabled", G, "隐私保护总开关：发给模型前，在本机把敏感内容换成占位符。", "Replace sensitive values with placeholders on this Mac before they reach a model.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("privacy.secrets", G, "保护密钥、令牌和密码。", "Protect keys, tokens and passwords.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("privacy.personal", G, "保护邮箱、手机号、身份证号和银行卡号。", "Protect emails, phone numbers, ID and bank card numbers.", { values: BOOL_VALUES, example: "false" }),
    keyDoc("privacy.model", G, "用本机模型识别姓名和地址（需同时保护个人信息）。", "Find names and addresses with an on-device model (needs personal protection on).", { values: BOOL_VALUES, example: "false" }),
    keyDoc("privacy.modelId", G, "识别姓名和地址用的本机模型。", "The on-device model that finds names and addresses.", { values: [val("astrlink-guard", "体积小，误判较少", "Small, fewer mistakes"), val("privacy-filter", "约 1.6 GB，用显卡运行", "About 1.6 GB, runs on the GPU")], example: "astrlink-guard" }),
    keyDoc("privacy.kinds", G, "按类型指定处理方式：mask 脱敏、warn 仅提醒、block 拦截、off 不处理。", "Handling per type: mask, warn, block or off.", { example: '{"EMAIL":"block"}' }),
    keyDoc("privacy.providers", G, "按模型服务商指定是否脱敏：auto 自动（跳过本机服务）、on 开、off 关。", "Masking per model provider: auto (skips local services), on or off.", { example: '{"magpie":"on"}' }),

    // storage (global-only: untrusted repo or child session config must not loosen retention)
    keyDoc("storage", G, "自动清理保留策略（只能全局配置）。", "Automatic storage cleanup retention policy (global only).", { example: '{"retention":{"subagentSessions":{"enabled":true,"days":14}}}' }),
    keyDoc("storage.retention", G, "自动清理会话内容的保留规则（只能全局配置）。", "Retention rules for automatic session content cleanup (global only).", { example: '{"subagentSessions":{"enabled":true,"days":14}}' }),
    keyDoc("storage.retention.subagentSessions", G, "已结束子代理会话的自动清理规则。", "Automatic cleanup rule for finished subagent sessions.", { example: '{"enabled":true,"days":14}' }),
    keyDoc("storage.retention.subagentSessions.enabled", G, "是否自动删除过期的已结束子代理会话。", "Automatically delete expired finished subagent sessions.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("storage.retention.subagentSessions.days", G, "已结束子代理会话保留天数（1-3650，默认 14）。", "Days to keep finished subagent sessions (1-3650, default 14).", { example: "14" }),
    keyDoc("storage.retention.subagentTranscripts", G, "已归档子代理对话记录的自动清理规则。", "Automatic cleanup rule for archived subagent transcripts.", { example: '{"enabled":true,"days":2}' }),
    keyDoc("storage.retention.subagentTranscripts.enabled", G, "是否自动清理过期的已归档子代理对话记录。", "Automatically trim expired archived subagent transcripts.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("storage.retention.subagentTranscripts.days", G, "已归档子代理对话记录保留天数（1-3650，默认 2）。", "Days to keep archived subagent transcripts (1-3650, default 2).", { example: "2" }),
    keyDoc("storage.retention.archivedTranscripts", G, "已归档主会话对话记录与工具输出的自动精简规则。", "Automatic trimming rule for archived root session transcripts and tool payloads.", { example: '{"enabled":true,"days":14}' }),
    keyDoc("storage.retention.archivedTranscripts.enabled", G, "是否自动精简过期的已归档主会话对话记录与工具输出。", "Automatically trim expired archived root session transcripts and tool payloads.", { values: BOOL_VALUES, example: "true" }),
    keyDoc("storage.retention.archivedTranscripts.days", G, "已归档主会话对话记录完整保留天数（1-3650，默认 14）。", "Days to keep full archived root session transcripts (1-3650, default 14).", { example: "14" }),

    // remote (global-only: untrusted repo config must not widen remote access)
    keyDoc("remote.enabled", G, "允许其他设备远程连接本机 Mira。", "Allow other devices to connect to this Mira remotely.", { values: BOOL_VALUES, example: "false" }),
    keyDoc("remote.bind", G, "远程服务监听地址（默认 auto）。", "Address the remote server binds to (default auto).", { example: "auto" }),
    keyDoc("remote.port", G, "远程服务端口（默认 43192）。", "Remote server port (default 43192).", { example: "43192" }),
    keyDoc("remote.scopes", G, "远程设备可获得的最大权限。", "Maximum permissions for remote devices.", { values: [val("operate", "操作会话（默认值）", "Operate sessions (default)"), val("browser-control", "另可控制浏览器", "Also control the browser"), val("full", "全部权限", "Full access")], example: "operate" }),

    // secretary (global-only)
    keyDoc("secretary.trustedProjects", G, "秘书可直接代为操作的项目路径。", "Project paths the secretary may act on directly.", { example: '["~/work/app"]' }),
    keyDoc("secretary.visibleProjects", G, "秘书可以查看的项目路径。", "Project paths the secretary may see.", { example: '["~/work/app"]' }),
    keyDoc("secretary.maxRunning", G, "秘书同时运行的任务上限（默认 3）。", "Maximum concurrent secretary tasks (default 3).", { example: "3" }),
    keyDoc("secretary.maxGoalContinues", G, "秘书为同一目标自动续跑的最多次数（默认 10）。", "Maximum automatic continuations per secretary goal (default 10).", { example: "10" }),
    keyDoc("secretary.driverModel", G, "秘书驾驶项目托管时使用的模型；未设置时使用秘书模型。", "Model for the secretary's Autopilot driving turns; unset uses the secretary model.", { example: "provider/model:high" }),
    keyDoc("modelRoles.secretary", G, "秘书使用的模型，只能全局配置。", "Model used by the secretary; global only.", { example: "provider/model" }),

    // remoteControl (global-only)
    keyDoc("remoteControl.approvalRemote", G, "是否允许在远程设备上处理审批。", "Allow approvals to be handled from remote devices.", { values: [val("on", "允许（默认值）", "Allowed (default)"), val("off", "只能在本机处理", "Only on this machine")], example: "on" }),
    keyDoc("remoteControl.cardKinds", G, "推送到远程设备的卡片类型。", "Card kinds pushed to remote devices.", { values: [val("approval", "审批", "Approvals"), val("ask", "提问", "Questions"), val("unattended-blocker", "无人值守阻塞", "Unattended blockers"), val("failed", "失败", "Failures"), val("stalled", "已停滞", "Stalled sessions"), val("automation-error", "自动化出错", "Automation errors"), val("agent-attention", "队员需要关注", "Agent attention"), val("secretary-report", "秘书报告", "Secretary reports"), val("outcome", "结果摘要", "Outcomes"), val("alert", "系统告警", "System alerts")], example: '["approval","ask"]' }),

    // browser
    keyDoc("browser.rules", GPL, "浏览器操作规则：按网址模式设为 allow / ask / deny。", "Browser actuation rules: per URL pattern allow / ask / deny.", { example: '[{"pattern":"*.bank.com","policy":"deny"}]' }),
    keyDoc("browser.externalCdp.enabled", G, "连接外部浏览器调试端口，只能全局配置。", "Connect to an external browser debugging endpoint; global only.", { values: BOOL_VALUES, example: "false" }),
    keyDoc("browser.externalCdp.url", G, "外部浏览器调试地址。", "External browser debugging endpoint URL.", { example: "http://127.0.0.1:9222" }),

    // heavyTasks
    keyDoc("heavyTasks.enabled", GPL, "是否启用重任务并发名额限制（对构建、测试、全量检查等重命令排队；默认开启）。", "Enable shared concurrency slots for heavy commands such as builds, tests, and full checks (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("heavyTasks.slots", G, "本机同时运行的重任务上限（全局生效，所有项目共享；1-64，默认 3）。", "Maximum heavy commands running concurrently on this machine (global scope, shared across all projects; 1-64, default 3).", { example: "3" }),
    keyDoc("heavyTasks.patterns", GPL, "额外视为重任务的命令正则列表（按拆解后的 shell 片段匹配，可按项目配置）。", "Additional regex patterns treated as heavy commands (matched against each normalized shell segment; project-configurable).", { example: '["\\\\bcargo\\\\s+bench\\\\b"]' }),
    keyDoc("heavyTasks.exclude", GPL, "不纳入重任务排队的命令正则列表（按拆解后的 shell 片段匹配，优先级高于 patterns 与内置规则）。", "Regex patterns excluded from heavy command queueing (matched against each normalized shell segment; overrides patterns and built-in rules).", { example: '["\\\\bnpm\\\\s+run\\\\s+lint:fast\\\\b"]' }),
  ]);

/** Dynamic sub-key prefixes whose metadata is inherited from the parent key. */
const INHERITING_PARENT_KEYS = [
  "modelRoles",
  "retry.fallbackChains",
  "tools.edit.modelOverrides",
  "tools.lsp.servers",
  "team.guard.writePaths",
  "team.guard.readPaths",
  "team.guard.readSkills",
  "team.guard.tools",
  "team.guard.commands",
  "hooks.dangerFloor.skip",
] as const;

export function getConfigKeyMetadata(key: string): ConfigKeyMetadata | undefined {
  if (CONFIG_KEY_METADATA[key]) {
    return CONFIG_KEY_METADATA[key];
  }
  for (const parentKey of INHERITING_PARENT_KEYS) {
    if (key.startsWith(`${parentKey}.`)) {
      const parent = CONFIG_KEY_METADATA[parentKey]!;
      return {
        key,
        allowedScopes: parent.allowedScopes,
        description: parent.description,
      };
    }
  }
  // Support role-overridable subkeys like team.watch.stallMinutes.coder
  const lastDot = key.lastIndexOf(".");
  if (lastDot > 0) {
    const parent = CONFIG_KEY_METADATA[key.slice(0, lastDot)];
    if (parent?.roleOverridable) {
      return {
        key,
        allowedScopes: parent.allowedScopes,
        roleOverridable: false,
        description: parent.description,
        ...(parent.values ? { values: parent.values } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Memory keys live in the memory service's own config section (not the
 * unified schema), so they are written with `mira memory config set`.
 */
export const MEMORY_CONFIG_KEY_METADATA: Readonly<Record<string, ConfigKeyMetadata>> =
  Object.fromEntries([
    keyDoc("memory.provider", GPL, "记忆后端；插件可以提供更多。", "Memory backend; plugins can add more.", { values: [val("file", "本地 Markdown 文件（默认值）", "Local Markdown files (default)")], example: "file" }),
    keyDoc("memory.inject", GPL, "会话开始时注入记忆（默认开启）。", "Inject memories when a session starts (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("memory.scoping", GPL, "记忆的隔离范围。", "Memory scope.", { values: [val("per-project", "每个项目独立一份（默认值）", "One memory per project (default)"), val("global", "所有项目共用一份", "One memory shared by all projects")], example: "per-project" }),
    keyDoc("memory.retainEveryNTurns", GPL, "每隔多少轮自动沉淀记忆；0 表示关闭（默认 0，记忆后端可声明自己的默认值）。", "Retain memories automatically every N turns; 0 disables (default 0 unless the memory backend declares one).", { example: "5" }),
    keyDoc("memory.recallTimeoutMs", GPL, "检索记忆的超时毫秒数（默认 60000）。", "Memory recall timeout in ms (default 60000).", { example: "60000" }),
    keyDoc("memory.injectMaxChars", GPL, "注入记忆的最大字符数（默认 12000）。", "Maximum characters of injected memories (default 12000).", { example: "12000" }),
  ]);

export function isMemoryConfigKey(key: string): boolean {
  return key.startsWith("memory.");
}

/**
 * Global keys stored outside the unified schema (appearance, defaults, worktrees, models).
 * `config.set` handles each one by name.
 */
export const GENERAL_CONFIG_KEY_METADATA: Readonly<Record<string, ConfigKeyMetadata>> =
  Object.fromEntries([
    keyDoc("theme", G, "界面明暗模式（默认 system）。", "Light or dark appearance (default system).", { values: [val("system", "跟随系统", "Follow the system"), val("light", "浅色", "Light"), val("dark", "深色", "Dark")], example: "dark" }),
    keyDoc("colorTheme", G, "配色主题（默认 graphite）；可选 graphite、mint、sage、paper、amber、nord、tokyo、catppuccin、sakura。", "Color theme (default graphite): graphite, mint, sage, paper, amber, nord, tokyo, catppuccin or sakura.", { example: "nord" }),
    keyDoc("language", G, "界面语言。", "Interface language.", { values: [val("system", "跟随系统", "Follow the system"), val("zh-CN", "简体中文", "Simplified Chinese"), val("en", "英文", "English")], example: "zh-CN" }),
    keyDoc("fontSize", G, "界面字号（默认 default）。", "Interface font size (default: default).", { values: [val("compact", "紧凑", "Compact"), val("default", "标准", "Default"), val("comfortable", "宽松", "Comfortable")], example: "comfortable" }),
    keyDoc("fontFamily", G, "界面字体；可填预设 system、pingfang、inter、rounded、serif、mono 或字体名称。", "Interface font: a preset (system, pingfang, inter, rounded, serif, mono) or a font name.", { example: "pingfang" }),
    keyDoc("codeFontFamily", G, "代码字体；可填预设 system、follow（跟随界面字体）、jetbrains-mono、fira-code、cascadia-code、menlo 或字体名称。", "Code font: a preset (system, follow, jetbrains-mono, fira-code, cascadia-code, menlo) or a font name.", { example: "jetbrains-mono" }),
    keyDoc("autoScroll", G, "对话有新内容时自动滚动到底部（默认开启）。", "Scroll to the bottom as a conversation grows (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("showTurnMetrics", G, "显示每个回合的用量信息（默认开启）。", "Show usage details for each turn (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("compactStream", G, "对话内容使用紧凑显示（默认开启）。", "Use the compact conversation view (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("projectSortOrder", G, "项目列表的排序方式（默认 manual）。", "Project list order (default manual).", { values: [val("manual", "手动排序", "Manual"), val("name", "按名称", "By name"), val("recent", "按最近使用", "Most recent first")], example: "recent" }),
    keyDoc("secretaryWidth", G, "秘书面板宽度，单位像素（380 到 920，默认 560）。", "Secretary panel width in pixels (380 to 920, default 560).", { example: "560" }),
    keyDoc("topbar", G, "顶栏按钮与菜单项的布局；null 恢复默认。", "Layout of top bar buttons and menu items; null restores the default.", { example: '{"bar":[],"menu":[]}' }),
    keyDoc("defaultCwd", G, "新会话默认使用的项目目录。", "Project directory new sessions use by default.", { example: "~/Projects/app" }),
    keyDoc("systemPrompt", G, "附加给会话的自定义系统提示词。", "Custom system prompt for sessions.", { example: "Reply in Chinese" }),
    keyDoc("permissionMode", G, "新会话的默认权限模式（默认 default）。", "Default permission mode for new sessions (default: default).", { values: [val("review", "审阅", "Review"), val("default", "标准", "Default"), val("auto", "自动", "Auto"), val("turbo", "全速，最少确认", "Turbo, fewest confirmations")], example: "default" }),
    keyDoc("thinkingLevel", G, "默认思考强度（默认 medium）；可选 none、off、minimal、low、medium、high、xhigh、max。", "Default thinking level (default medium): none, off, minimal, low, medium, high, xhigh or max.", { example: "high" }),
    keyDoc("runtime", G, "新会话使用的运行时。", "Runtime used by new sessions.", { example: "pi" }),
    keyDoc("models.defaultModel", G, "默认模型，格式为 provider/model。", "Default model as provider/model.", { example: "provider/model" }),
    keyDoc("models.stars", G, "收藏的模型。", "Starred models.", { example: '["provider/model"]' }),
    keyDoc("models.reasoningLevels", G, "按模型设置的思考强度。", "Thinking level for each model.", { example: '{"provider/model":"high"}' }),
    keyDoc("models.disabledProviders", G, "停用的模型服务。", "Disabled model providers.", { example: '["provider"]' }),
    keyDoc("models.disabledModels", G, "停用的模型。", "Disabled models.", { example: '["provider/model"]' }),
    keyDoc("openIn.defaultApp", G, "「打开方式」默认使用的应用。", "Default application for Open in.", { example: "vscode" }),
    keyDoc("defaultUseWorktree", G, "新会话默认在独立工作树中运行（默认开启）。", "Run new sessions in their own worktree by default (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("worktreeDir", G, "存放工作树的目录。", "Directory that holds worktrees.", { example: "~/.mira/worktrees" }),
    keyDoc("worktree.cleanup.onDispose", G, "删除会话时清理它的工作树（默认开启）。", "Clean up a session's worktree when the session is deleted (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("worktree.cleanup.onArchive", G, "归档会话时立即清理它的工作树（默认开启）。", "Clean up a session's worktree as soon as it is archived (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("worktree.cleanup.archivedDays", G, "每天定期清理归档满多少天、仍留着的工作树（0 到 3650，默认 7；0 表示不定期清理）。", "The daily cleanup removes worktrees still present this many days after archiving (0 to 3650, default 7; 0 turns it off).", { example: "7" }),
    keyDoc("worktree.cleanup.deleteBranch", G, "清理工作树时一并删除分支（默认开启）。", "Also delete the branch when a worktree is cleaned up (default on).", { values: BOOL_VALUES, example: "true" }),
    keyDoc("automations.maxTokensPerDay", G, "自动化每天的令牌上限；null 表示不限。", "Daily token limit for automations; null means no limit.", { example: "1000000" }),
    keyDoc("automations.budgetWeights.cacheRead", G, "计算自动化预算时缓存读取的权重（默认 0.1）。", "Weight of cache reads in the automation budget (default 0.1).", { example: "0.1" }),
    keyDoc("automations.budgetWeights.cacheWrite", G, "计算自动化预算时缓存写入的权重（默认 1.25）。", "Weight of cache writes in the automation budget (default 1.25).", { example: "1.25" }),
  ]);

/** Command a user runs to change `key` (placeholders in angle brackets). */
export function configKeySetCommand(meta: ConfigKeyMetadata): string {
  if (isMemoryConfigKey(meta.key)) {
    return `mira memory config set ${meta.key.slice("memory.".length)} <value> --scope local --cwd <repo>`;
  }
  if (!meta.allowedScopes.includes("local")) {
    return `mira config set ${meta.key} <value> --scope global`;
  }
  return `mira config set ${meta.key} <value> --cwd <repo>`;
}

/** Unified, general and memory key metadata, optionally filtered by key prefix, sorted by key. */
export function listConfigKeyMetadata(prefix?: string): ConfigKeyMetadata[] {
  const trimmed = prefix?.trim() ?? "";
  return [
    ...Object.values(CONFIG_KEY_METADATA),
    ...Object.values(GENERAL_CONFIG_KEY_METADATA),
    ...Object.values(MEMORY_CONFIG_KEY_METADATA),
  ]
    .filter((meta) => meta.key.startsWith(trimmed))
    .sort((a, b) => a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Per-field Zod validation & recovery with diagnostics
// ---------------------------------------------------------------------------

function unwrapObjectSchema(
  schema: z.ZodType,
): z.ZodObject<z.ZodRawShape> | null {
  let current: unknown = schema;
  for (let depth = 0; depth < 12; depth++) {
    if (current instanceof z.ZodObject) {
      return current;
    }
    if (
      current instanceof z.ZodDefault ||
      current instanceof z.ZodOptional ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodCatch
    ) {
      current = current.def.innerType;
      continue;
    }
    if (current instanceof z.ZodPipe) {
      current = current.def.in;
      continue;
    }
    break;
  }
  return null;
}

export function lookupFieldSchema(
  rootSchema: z.ZodType,
  dotPath: string,
): z.ZodType | undefined {
  const segments = dotPath.split(".").filter(Boolean);
  let current: z.ZodType = rootSchema;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const obj = unwrapObjectSchema(current);
    if (obj) {
      const shape = obj.shape as Record<string, z.ZodType>;
      const next = shape[seg];
      if (!next) {
        return undefined;
      }
      current = next;
      continue;
    }
    // Unwrap wrapper for record / union (role-overridable)
    let inner: unknown = current;
    for (let d = 0; d < 8; d++) {
      if (
        inner instanceof z.ZodDefault ||
        inner instanceof z.ZodOptional ||
        inner instanceof z.ZodNullable
      ) {
        inner = inner.def.innerType;
      } else {
        break;
      }
    }
    if (inner instanceof z.ZodRecord) {
      current = inner.def.valueType as z.ZodType;
      continue;
    }
    if (inner instanceof z.ZodUnion) {
      const opts = inner.def.options as readonly z.ZodType[];
      const rec = opts.find((o) => o instanceof z.ZodRecord);
      if (rec instanceof z.ZodRecord) {
        current = rec.def.valueType as z.ZodType;
        continue;
      }
    }
    return undefined;
  }
  return current;
}

function getFallbackForSchema(schema: z.ZodType): unknown {
  const und = schema.safeParse(undefined);
  if (und.success) return und.data;
  const emp = schema.safeParse({});
  if (emp.success) return emp.data;
  return undefined;
}

function isWritableScope(layer: ConfigLayer): layer is WritableConfigScope {
  return layer === "global" || layer === "project" || layer === "local";
}

function buildDeprecatedDiagnosticFixHint(
  entry: DeprecatedConfigEntry,
  layer: ConfigLayer,
  fixable: boolean,
): string {
  if (!isWritableScope(layer)) {
    return entry.replacementKey
      ? `Update "${entry.key}" to "${entry.replacementKey}" or remove it from the external compatibility config file.`
      : `Remove "${entry.key}" from the external compatibility config file.`;
  }
  if (fixable) {
    const cmd =
      layer === "project" || layer === "local"
        ? "mira config doctor fix --all"
        : "mira config doctor fix";
    if (entry.kind === "moved" && entry.replacementKey) {
      return `Run "${cmd}" to migrate "${entry.key}" into "${entry.replacementKey}" (creates a backup automatically).`;
    }
    return `Run "${cmd}" to delete obsolete key "${entry.key}" (creates a backup automatically).`;
  }
  if (entry.manualFixHint) {
    return entry.manualFixHint;
  }
  if (entry.replacementKey) {
    return `Move this setting to "${entry.replacementKey}" and delete "${entry.key}".`;
  }
  return `Remove "${entry.key}" from this configuration file.`;
}

function buildScopeDiagnosticFixHint(
  keyPath: string,
  allowedScopes: readonly WritableConfigScope[],
  filePath: string | undefined,
  layer: ConfigLayer,
): string {
  const targetScope = allowedScopes[0] ?? "global";
  const location = filePath ?? `${layer} config`;
  return `Move "${keyPath}" to ${targetScope} scope (e.g. "mira config set ${keyPath} <value> --scope ${targetScope}") and remove it from ${location}.`;
}

function buildInvalidDiagnosticFixHint(
  keyPath: string,
  layer: ConfigLayer,
  filePath: string | undefined,
): string {
  if (isWritableScope(layer) && getConfigKeyMetadata(keyPath)) {
    return `Inspect valid values with "mira config explain ${keyPath}", or reset with "mira config unset ${keyPath} --scope ${layer}".`;
  }
  return `Update "${keyPath}" to a valid value in ${filePath ?? `${layer} config`}.`;
}

function validateAndSanitizeLayerObject(
  objectSchema: z.ZodObject<z.ZodRawShape>,
  rawInput: Record<string, unknown>,
  rootRaw: Readonly<Record<string, unknown>>,
  prefix: string,
  layer: ConfigLayer,
  filePath: string | undefined,
  diagnostics: ConfigDiagnostic[],
): Record<string, unknown> {
  const shape = objectSchema.shape as Record<string, z.ZodType>;
  const sanitized: Record<string, unknown> = {};

  for (const [key, rawValue] of Object.entries(rawInput)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    const fieldSchema = shape[key];
    if (!fieldSchema) {
      const deprecatedEntry = lookupDeprecatedConfigEntry(keyPath);
      if (deprecatedEntry) {
        const fixable =
          isWritableScope(layer) &&
          planDeprecatedConfigMigration(deprecatedEntry, {
            key: keyPath,
            rawValue,
            layer,
            currentDoc: rootRaw,
          }) !== null;
        diagnostics.push({
          key: keyPath,
          layer,
          filePath,
          rawValue,
          reason: deprecatedEntry.reason,
          severity: "warning",
          category: "deprecated",
          deprecationKind: deprecatedEntry.kind,
          ...(deprecatedEntry.replacementKey
            ? { replacementKey: deprecatedEntry.replacementKey }
            : {}),
          fixable,
          fix: buildDeprecatedDiagnosticFixHint(deprecatedEntry, layer, fixable),
        });
        continue;
      }
      // Preserve unknown keys silently at top-level (existing MiraConfig keys like theme, models, mcp, etc.)
      // Only warn inside known unified namespaces.
      if (prefix) {
        diagnostics.push({
          key: keyPath,
          layer,
          filePath,
          rawValue,
          reason: `Unknown configuration key "${keyPath}"`,
          severity: "warning",
          category: "unknown",
          fixable: false,
          fix: isWritableScope(layer)
            ? `Remove unknown key "${keyPath}" from ${filePath ?? `${layer} config`} (see "mira config keys" for supported keys).`
            : `Remove unknown key "${keyPath}" from the external compatibility config file.`,
        });
      }
      continue;
    }

    // Scope enforcement for writable layers
    if (layer === "project" || layer === "local") {
      const meta = getConfigKeyMetadata(keyPath);
      if (meta && !meta.allowedScopes.includes(layer)) {
        diagnostics.push({
          key: keyPath,
          layer,
          filePath,
          rawValue,
          fallbackValue: getFallbackForSchema(fieldSchema),
          reason: `Key "${keyPath}" is not allowed in "${layer}" scope (allowed: ${meta.allowedScopes.join(", ")})`,
          severity: "warning",
          category: "scope",
          fixable: false,
          fix: buildScopeDiagnosticFixHint(
            keyPath,
            meta.allowedScopes,
            filePath,
            layer,
          ),
        });
        continue;
      }
    }

    if (rawValue === undefined) {
      continue;
    }

    // Recurse into nested objects first so sibling valid fields survive
    const nestedObj = unwrapObjectSchema(fieldSchema);
    if (nestedObj && isPlainObject(rawValue)) {
      const nestedSanitized = validateAndSanitizeLayerObject(
        nestedObj,
        rawValue,
        rootRaw,
        keyPath,
        layer,
        filePath,
        diagnostics,
      );
      if (Object.keys(nestedSanitized).length > 0) {
        sanitized[key] = nestedSanitized;
      }
      continue;
    }

    // Record entries can carry their own scope restriction
    // (e.g. `modelRoles.secretary` is global-only).
    let value: unknown = rawValue;
    if ((layer === "project" || layer === "local") && isPlainObject(rawValue)) {
      for (const subKey of Object.keys(rawValue)) {
        const subPath = `${keyPath}.${subKey}`;
        const subMeta = CONFIG_KEY_METADATA[subPath];
        if (subMeta && !subMeta.allowedScopes.includes(layer)) {
          diagnostics.push({
            key: subPath,
            layer,
            filePath,
            rawValue: rawValue[subKey],
            reason: `Key "${subPath}" is not allowed in "${layer}" scope (allowed: ${subMeta.allowedScopes.join(", ")})`,
            severity: "warning",
            category: "scope",
            fixable: false,
            fix: buildScopeDiagnosticFixHint(
              subPath,
              subMeta.allowedScopes,
              filePath,
              layer,
            ),
          });
          if (value === rawValue) value = { ...rawValue };
          delete (value as Record<string, unknown>)[subKey];
        }
      }
    }

    const parsed = fieldSchema.safeParse(value);
    if (parsed.success) {
      sanitized[key] = parsed.data;
    } else {
      const fallback = getFallbackForSchema(fieldSchema);
      const reason = parsed.error.issues
        .map((issue) =>
          issue.path.length > 0
            ? `${issue.path.join(".")}: ${issue.message}`
            : issue.message,
        )
        .join("; ");
      diagnostics.push({
        key: keyPath,
        layer,
        filePath,
        rawValue,
        fallbackValue: fallback,
        reason: reason || `Invalid value for "${keyPath}"`,
        severity: "error",
        category: "invalid",
        fixable: false,
        fix: buildInvalidDiagnosticFixHint(keyPath, layer, filePath),
      });
    }
  }

  return sanitized;
}

/**
 * Validates a raw partial layer object against the unified namespaces schema.
 * Invalid fields are dropped (falling back to lower layers / defaults) and
 * recorded in `diagnostics`, without blocking valid sibling fields.
 */
export function sanitizeUnifiedLayer(
  raw: Record<string, unknown>,
  layer: ConfigLayer,
  filePath?: string,
): {
  readonly data: Record<string, unknown>;
  readonly diagnostics: readonly ConfigDiagnostic[];
} {
  const diagnostics: ConfigDiagnostic[] = [];
  const data = validateAndSanitizeLayerObject(
    unifiedNamespacesSchema,
    raw,
    raw,
    "",
    layer,
    filePath,
    diagnostics,
  );
  return { data, diagnostics };
}

/**
 * Coerces a CLI string value according to the target field's Zod schema.
 */
export function coerceValueForSchema(
  fieldSchema: z.ZodType,
  raw: unknown,
): unknown {
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  // Try JSON object/array parsing first if it looks like JSON
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // fall through
    }
  }

  let current: unknown = fieldSchema;
  for (let depth = 0; depth < 12; depth++) {
    if (
      current instanceof z.ZodDefault ||
      current instanceof z.ZodOptional ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodCatch
    ) {
      current = current.def.innerType;
      continue;
    }
    if (current instanceof z.ZodPipe) {
      current = current.def.in;
      continue;
    }
    break;
  }

  if (current instanceof z.ZodUnion) {
    const opts = current.def.options as readonly z.ZodType[];
    for (const opt of opts) {
      const coerced = coerceValueForSchema(opt, raw);
      if (opt.safeParse(coerced).success) {
        return coerced;
      }
    }
    return raw;
  }

  if (current instanceof z.ZodBoolean) {
    const lower = trimmed.toLowerCase();
    if (lower === "true" || lower === "1" || lower === "on") return true;
    if (lower === "false" || lower === "0" || lower === "off") return false;
    return raw;
  }
  if (current instanceof z.ZodNumber) {
    if (trimmed !== "") {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    return raw;
  }
  if (current instanceof z.ZodArray) {
    if (trimmed === "") return [];
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return raw;
}
