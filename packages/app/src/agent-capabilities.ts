import type { AgentFailureReason } from "@mira/store-api";
import { createScopedTranslator } from "./i18n/index.ts";
import agentEnCatalog from "./locales/en/agent.json";
import agentZhCnCatalog from "./locales/zh-CN/agent.json";
import type { RoleDescriptor } from "./role-registry.ts";

const AGENT_LOCALE_CATALOGS = {
  en: agentEnCatalog,
  "zh-CN": agentZhCnCatalog,
} as const;
import {
  isToolExcludedForSubagentRole,
  READ_ONLY_TOOL_NAMES,
} from "./session/session-helpers.ts";

export const AGENT_CAPABILITY_NAMES = [
  "write",
  "exec",
  "network",
  "browser",
] as const;

export type AgentCapability = (typeof AGENT_CAPABILITY_NAMES)[number];

/** Tool names satisfying each declared capability (any one match suffices). */
export const CAPABILITY_TOOL_MAP: Readonly<
  Record<AgentCapability, readonly string[]>
> = {
  write: ["write", "edit", "ast_edit"],
  exec: ["bash"],
  network: ["web_search"],
  browser: ["browser"],
};

export const NON_TRANSIENT_FAILURE_REASONS: ReadonlySet<AgentFailureReason> =
  new Set<AgentFailureReason>(["capability", "permission", "task_failed"]);

export const TRANSIENT_FAILURE_REASONS: ReadonlySet<AgentFailureReason> =
  new Set<AgentFailureReason>(["quota_model", "timeout"]);

export function isAgentCapability(value: unknown): value is AgentCapability {
  return (
    typeof value === "string" &&
    (AGENT_CAPABILITY_NAMES as readonly string[]).includes(value)
  );
}

/**
 * Parses and validates an optional `capabilities` input array.
 * Returns `undefined` when absent/empty; throws on invalid tokens listing valid values.
 */
export function parseAgentCapabilities(
  raw: unknown,
): readonly AgentCapability[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid "capabilities": expected an array of [${AGENT_CAPABILITY_NAMES.join(", ")}].`,
    );
  }
  if (raw.length === 0) return undefined;
  const out: AgentCapability[] = [];
  const seen = new Set<AgentCapability>();
  const invalid: string[] = [];
  for (const item of raw) {
    const normalized = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!isAgentCapability(normalized)) {
      invalid.push(String(item));
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `Invalid capabilities: ${invalid.map((v) => JSON.stringify(v)).join(", ")}. Supported values: ${AGENT_CAPABILITY_NAMES.join(", ")}.`,
    );
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Computes the effective capabilities of a role from its descriptor and optional
 * resolved `allowedTools` list (from `RoleRegistry.resolveForDispatch`).
 * Read-only roles are bounded by `READ_ONLY_TOOL_NAMES` and never satisfy `write`/`exec`/`browser`.
 */
export function computeRoleCapabilities(
  role: Pick<RoleDescriptor, "name" | "readOnly" | "tools" | "spawns">,
  allowedTools?: readonly string[],
): readonly AgentCapability[] {
  return AGENT_CAPABILITY_NAMES.filter((cap) =>
    roleSatisfiesCapability(role, cap, allowedTools),
  );
}

export function roleSatisfiesCapability(
  role: Pick<RoleDescriptor, "name" | "readOnly" | "tools" | "spawns">,
  capability: AgentCapability,
  allowedTools?: readonly string[],
): boolean {
  const requiredTools = CAPABILITY_TOOL_MAP[capability];
  if (role.readOnly) {
    if (
      capability === "write" ||
      capability === "exec" ||
      capability === "browser"
    ) {
      return false;
    }
    const baseReadOnly = allowedTools ?? role.tools;
    const effectiveReadOnlyTools = baseReadOnly
      ? baseReadOnly.filter((t) => READ_ONLY_TOOL_NAMES.includes(t))
      : READ_ONLY_TOOL_NAMES;
    return requiredTools.some((t) => effectiveReadOnlyTools.includes(t));
  }

  const explicitTools = allowedTools ?? role.tools;
  if (explicitTools && explicitTools.length > 0) {
    const explicitSet = new Set(explicitTools.map((t) => t.trim()));
    return requiredTools.some((t) => explicitSet.has(t));
  }

  const canSpawn = Boolean(
    role.spawns && (role.spawns === "*" || role.spawns.length > 0),
  );
  return requiredTools.some(
    (t) =>
      !isToolExcludedForSubagentRole(t, {
        roleName: role.name,
        canSpawn,
      }),
  );
}

export function roleMissingCapabilities(
  role: Pick<RoleDescriptor, "name" | "readOnly" | "tools" | "spawns">,
  required: readonly AgentCapability[],
  allowedTools?: readonly string[],
): readonly AgentCapability[] {
  return required.filter(
    (cap) => !roleSatisfiesCapability(role, cap, allowedTools),
  );
}

export interface CapableRoleCandidate {
  readonly role: RoleDescriptor;
  readonly capabilities: readonly AgentCapability[];
}

export function findCapableRoles(
  roles: readonly RoleDescriptor[],
  required: readonly AgentCapability[],
  allowedSpawns?: readonly string[] | "*",
): readonly CapableRoleCandidate[] {
  const spawnSet =
    Array.isArray(allowedSpawns) && allowedSpawns.length > 0
      ? new Set(allowedSpawns)
      : undefined;
  const out: CapableRoleCandidate[] = [];
  for (const r of roles) {
    if (r.disabled || r.error || r.forbiddenByGuard) continue;
    if (spawnSet && !spawnSet.has(r.name)) continue;
    if (roleMissingCapabilities(r, required).length === 0) {
      out.push({
        role: r,
        capabilities: computeRoleCapabilities(r),
      });
    }
  }
  return out;
}

export function formatCapableRoleCandidates(
  candidates: readonly CapableRoleCandidate[],
): string {
  if (candidates.length === 0) {
    return "(none)";
  }
  return candidates
    .map((c) => `${c.role.name} [${c.capabilities.join(", ")}]`)
    .join(", ");
}

/** Canonical whitespace-normalized task brief used for duplicate dispatch and retry guards. */
export function normalizeTaskAssignment(task: string): string {
  return task.replace(/\r\n/g, "\n").trim().replace(/\s+/g, " ");
}

export function formatLocalHHMM(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatFailureReasonLabel(
  reason: AgentFailureReason,
  language?: unknown,
): string {
  const t = createScopedTranslator(AGENT_LOCALE_CATALOGS, language);
  switch (reason) {
    case "capability":
      return t("failureReason.capability");
    case "permission":
      return t("failureReason.permission");
    case "quota_model":
      return t("failureReason.quota_model");
    case "timeout":
      return t("failureReason.timeout");
    case "task_failed":
      return t("failureReason.task_failed");
  }
}

const VIRTUAL_URI_RE = /\b(?:agent|team|contract|proc|memory):\/\/[^\s`'")\]>]+/gi;

const IMPERATIVE_WRITE_EN_RE =
  /\b(?:write|save|output|generate|create|export|dump)\b[^\n.?!;]{0,60}(?:(?:temp|tmp)\/[\w./-]+|[\w.-]+\/[\w./-]+\.(?:md|txt|json|patch|diff|log|csv|ya?ml)|\b(?:facts|report)\.md\b|[\w.-]+\.patch\b)/i;

const IMPERATIVE_WRITE_ZH_RE =
  /(?:写入|写出|输出到|保存到|生成|产出|落盘)[^\n。！？；]{0,40}(?:(?:temp|tmp)\/[\w./-]+|[\w.-]+\/[\w./-]+\.(?:md|txt|json|patch|diff|log|csv|ya?ml)|(?:facts|report)\.md|[\w.-]+\.(?:md|patch|diff|json|txt))/i;

const IMPERATIVE_EXEC_EN_RE =
  /\b(?:run|execute|invoke)\s+`?(?:git\s+(?:diff|show|status|log|apply|checkout|commit|push|diff-tree)|gh\s+(?:issue|pr|api)|bash|sh|bun|npm|mvn|pytest|python3?|curl)\b/i;

const IMPERATIVE_EXEC_ZH_RE =
  /(?:运行|执行|调用)\s*`?(?:git\s+(?:diff|show|status|log|apply|checkout|commit|push|diff-tree)|gh\s+(?:issue|pr|api)|bash|sh|bun|npm|mvn|pytest|python3?|curl)\b/i;

/**
 * Detects imperative workspace-write or shell-execution demands in a task brief
 * assigned to a read-only role. Ignores virtual resource URIs (`agent://`,
 * `team://`, etc.) and passive inspection wording (e.g. "check facts.md writing
 * logic") so legitimate read-only reviews do not trigger false warnings.
 */
export function detectReadOnlyBriefDemands(
  brief: string,
): readonly ("write" | "exec")[] {
  if (!brief || !brief.trim()) return [];
  const cleaned = brief.replace(VIRTUAL_URI_RE, " ");
  const demanded: ("write" | "exec")[] = [];
  if (IMPERATIVE_WRITE_EN_RE.test(cleaned) || IMPERATIVE_WRITE_ZH_RE.test(cleaned)) {
    demanded.push("write");
  }
  if (IMPERATIVE_EXEC_EN_RE.test(cleaned) || IMPERATIVE_EXEC_ZH_RE.test(cleaned)) {
    demanded.push("exec");
  }
  return demanded;
}
