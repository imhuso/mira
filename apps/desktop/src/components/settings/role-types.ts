import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import {
  BookOpen,
  Code2,
  Compass,
  FlaskConical,
  Layout,
  ListChecks,
  Search,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  UserRound,
  Users,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";

export type RoleDiscoverySource =
  | "local-mira"
  | "project-mira"
  | "project-omp"
  | "user-mira"
  | "user-omp"
  | "config-path"
  | "plugin"
  | "builtin";

export interface TeamRoleGuardrailsView {
  readonly softRequestBudget?: number;
  readonly compactionThreshold?: number;
  readonly hardCap?: number;
  readonly handoffNoticeAt?: number;
  readonly replyMaxChars?: number;
}

export interface TeamRoleItemView {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly description: string;
  readonly source: RoleDiscoverySource;
  readonly filePath?: string;
  readonly body?: string;
  readonly modelSpec?: string | readonly string[];
  readonly resolvedModel?: ModelRef;
  readonly resolvedModelRef?: string;
  readonly resolvedModelLabel?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly spawns?: readonly string[] | "*";
  readonly tools?: readonly string[];
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly autoloadSkills?: readonly string[];
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly forbiddenByGuard?: boolean;
  readonly hasLowerFallback?: boolean;
  readonly lowerSource?: RoleDiscoverySource;
  readonly guardrails?: TeamRoleGuardrailsView;
  readonly warnings: readonly string[];
  readonly error?: string;
}

export const BUILTIN_ROLE_KEYS = new Set([
  "task",
  "scout",
  "reviewer",
  "security-reviewer",
  "sonic",
]);

export function isProjectOwnedRoleSource(source: RoleDiscoverySource): boolean {
  return (
    source === "local-mira" ||
    source === "project-mira" ||
    source === "project-omp"
  );
}

export function isBuiltinBackedRole(role: TeamRoleItemView): boolean {
  return role.source === "builtin" || role.lowerSource === "builtin";
}

export function extractPrimaryModelSpec(
  spec: string | readonly string[] | undefined,
): string {
  if (!spec) return "";
  if (typeof spec === "string") return spec.trim();
  return spec[0]?.trim() ?? "";
}

export interface RoleVisualMeta {
  readonly icon: LucideIcon;
  /** CSS color token reference (e.g. `var(--tone-search)`) */
  readonly toneVar: string;
}

/**
 * Resolves a restrained semantic icon + low-saturation `--tone-*` token for a role.
 */
export function resolveRoleVisualMeta(roleName: string): RoleVisualMeta {
  const lower = roleName.trim().toLowerCase();
  if (
    lower.includes("research") ||
    lower.includes("analyst") ||
    lower.includes("doc") ||
    lower.includes("writer")
  ) {
    return { icon: BookOpen, toneVar: "var(--tone-search)" };
  }
  if (lower === "scout" || lower.includes("search") || lower.includes("explore")) {
    return { icon: Search, toneVar: "var(--tone-search)" };
  }
  if (lower.includes("security")) {
    return { icon: ShieldAlert, toneVar: "var(--warning)" };
  }
  if (lower.startsWith("reviewer") || lower.includes("review") || lower.includes("audit")) {
    return { icon: ShieldCheck, toneVar: "var(--tone-agent)" };
  }
  if (lower.includes("-ui") || lower.includes("frontend") || lower.includes("design")) {
    return { icon: Layout, toneVar: "var(--tone-web)" };
  }
  if (
    lower.startsWith("coder") ||
    lower.includes("code") ||
    lower.includes("dev") ||
    lower.includes("engineer") ||
    lower.includes("impl")
  ) {
    return { icon: Code2, toneVar: "var(--brand)" };
  }
  if (lower === "qa" || lower.includes("test") || lower.includes("verify")) {
    return { icon: FlaskConical, toneVar: "var(--tone-bash)" };
  }
  if (lower === "ops" || lower.includes("infra") || lower.includes("deploy") || lower.includes("sre")) {
    return { icon: Terminal, toneVar: "var(--tone-edit)" };
  }
  if (lower === "chore" || lower === "sonic" || lower.includes("fast") || lower.includes("quick")) {
    return { icon: Zap, toneVar: "var(--tone-read)" };
  }
  if (lower.includes("plan") || lower.includes("architect") || lower.includes("lead")) {
    return { icon: Compass, toneVar: "var(--tone-mcp)" };
  }
  if (lower.includes("debug") || lower.includes("fix") || lower.includes("bug") || lower.includes("triage")) {
    return { icon: Wrench, toneVar: "var(--tone-rust)" };
  }
  if (lower === "task") {
    return { icon: ListChecks, toneVar: "var(--tone-agent)" };
  }
  return { icon: UserRound, toneVar: "var(--fg-muted)" };
}

/**
 * Resolves the header icon + tone for a batch of teammate tasks or reports:
 * - Single distinct role → that role's semantic icon & tone.
 * - Multiple distinct roles → restrained multi-teammate `Users` icon.
 * - Unknown / empty → `UserRound` fallback.
 */
export function resolveBatchRoleVisualMeta(
  roles: readonly (string | undefined)[],
): RoleVisualMeta {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const r of roles) {
    const trimmed = r?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(trimmed);
    }
  }
  if (unique.length === 1 && unique[0]) {
    return resolveRoleVisualMeta(unique[0]);
  }
  if (unique.length > 1) {
    return { icon: Users, toneVar: "var(--tone-agent)" };
  }
  return { icon: UserRound, toneVar: "var(--fg-muted)" };
}

export interface OutputFieldSummary {
  readonly name: string;
  readonly optional: boolean;
  readonly description?: string;
}

/**
 * Extracts structured `output` schema field names & descriptions (supports both
 * JTD `properties` / `optionalProperties` and JSON Schema `properties` / `required`).
 */
export function extractOutputSchemaFields(
  schema: Readonly<Record<string, unknown>> | undefined,
): readonly OutputFieldSummary[] {
  if (!schema || typeof schema !== "object") return [];
  const out: OutputFieldSummary[] = [];
  const seen = new Set<string>();

  const readDescription = (spec: unknown): string | undefined => {
    if (!spec || typeof spec !== "object") return undefined;
    const rec = spec as Record<string, unknown>;
    if (typeof rec.description === "string" && rec.description.trim()) {
      return rec.description.trim();
    }
    if (rec.metadata && typeof rec.metadata === "object") {
      const metaDesc = (rec.metadata as Record<string, unknown>).description;
      if (typeof metaDesc === "string" && metaDesc.trim()) {
        return metaDesc.trim();
      }
    }
    return undefined;
  };

  const requiredSet = Array.isArray(schema.required)
    ? new Set(schema.required.filter((x): x is string => typeof x === "string"))
    : null;

  if (schema.properties && typeof schema.properties === "object") {
    for (const [k, v] of Object.entries(
      schema.properties as Record<string, unknown>,
    )) {
      if (seen.has(k)) continue;
      seen.add(k);
      const desc = readDescription(v);
      out.push({
        name: k,
        optional: requiredSet ? !requiredSet.has(k) : false,
        ...(desc ? { description: desc } : {}),
      });
    }
  }

  if (
    schema.optionalProperties &&
    typeof schema.optionalProperties === "object"
  ) {
    for (const [k, v] of Object.entries(
      schema.optionalProperties as Record<string, unknown>,
    )) {
      if (seen.has(k)) continue;
      seen.add(k);
      const desc = readDescription(v);
      out.push({
        name: k,
        optional: true,
        ...(desc ? { description: desc } : {}),
      });
    }
  }

  return out;
}

export function formatThresholdShort(value: number): string {
  if (value <= 100) return `${value}%`;
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}
