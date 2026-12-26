import type { ModelRef } from "@mira/runtime-api";

export const MAX_MODEL_REDIRECT_HOPS = 4;

/**
 * Declarative cross-provider model route redirect rule.
 *
 * - `from`: exact `provider/model` or trailing prefix wildcard `provider/prefix*` / `provider/*`
 * - `to`: exact `targetProvider/model` or trailing prefix wildcard `targetProvider/*`
 * - `enabled`: defaults to `true`
 * - `fallbackOnUnavailable`: defaults to `true`; when `true`, if the redirected target is
 *   unavailable or in health cooldown, Core falls back to the next candidate or original model.
 */
export interface StoredModelRedirectRule {
  readonly from: string;
  readonly to: string;
  readonly enabled?: boolean;
  readonly fallbackOnUnavailable?: boolean;
}

export interface ModelRedirectValidationResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface ModelRedirectChainResult {
  /** Input model reference (`provider/id`). */
  readonly input: string;
  /** Final resolved target reference (`provider/id`). */
  readonly target: string;
  /** Whether at least one rule matched and changed the target. */
  readonly matched: boolean;
  /** Rules matched in hop order. */
  readonly matchedRules: readonly StoredModelRedirectRule[];
  /** True if multi-hop resolution hit a cycle or exceeded MAX_MODEL_REDIRECT_HOPS. */
  readonly cycleDetected: boolean;
  /** Effective `fallbackOnUnavailable` across matched rules (false if any matched rule disables fallback). */
  readonly fallbackOnUnavailable: boolean;
}

export interface ModelExecutionPlan {
  /** Logical model requested by the user, role, or session. */
  readonly configured: ModelRef;
  /** Concrete model to dispatch to the runtime. */
  readonly target: ModelRef;
  /** Authoritative runtime ID owning `target`. */
  readonly runtimeId?: string;
  /** Whether a redirect rule changed the execution target or selected candidate. */
  readonly redirected: boolean;
  /** Matched redirect rule(s) along the chosen path. */
  readonly matchedRules: readonly StoredModelRedirectRule[];
  /**
   * Ordered usable fallback targets derived from provider candidate expansion (when a
   * redirect matched inside an `order` group) or from the original unredirected model
   * (when `fallbackOnUnavailable !== false`).
   */
  readonly expandedFallbacks: readonly ModelRef[];
  /** Strategy used while resolving this model. */
  readonly strategy: "direct" | "order" | "pace";
  /** Human-readable resolution trace entries (used by `model.redirect.test` & UI preview). */
  readonly trace: readonly string[];
}

export function normalizeModelRedirectRule(
  rule: StoredModelRedirectRule,
): StoredModelRedirectRule {
  return {
    from: rule.from.trim(),
    to: rule.to.trim(),
    ...(rule.enabled === false ? { enabled: false } : {}),
    ...(rule.fallbackOnUnavailable === false ? { fallbackOnUnavailable: false } : {}),
  };
}

function validatePatternEndpoint(
  value: string,
  field: "from" | "to",
): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return `Redirect "${field}" cannot be empty`;
  }
  if (/\s/.test(trimmed)) {
    return `Redirect "${field}" ("${trimmed}") cannot contain whitespace`;
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    return `Redirect "${field}" ("${trimmed}") must be formatted as "provider/model" or "provider/*"`;
  }
  const starIdx = trimmed.indexOf("*");
  if (starIdx !== -1) {
    if (starIdx !== trimmed.length - 1) {
      return `Redirect "${field}" ("${trimmed}") only supports a single trailing "*" wildcard`;
    }
    if (trimmed.indexOf("*", starIdx + 1) !== -1) {
      return `Redirect "${field}" ("${trimmed}") cannot contain multiple "*" wildcards`;
    }
  }
  return undefined;
}

export function validateModelRedirectRule(
  rule: StoredModelRedirectRule,
): ModelRedirectValidationResult {
  const from = rule.from.trim();
  const to = rule.to.trim();
  const fromErr = validatePatternEndpoint(from, "from");
  if (fromErr) return { ok: false, error: fromErr };
  const toErr = validatePatternEndpoint(to, "to");
  if (toErr) return { ok: false, error: toErr };

  if (from === to) {
    return {
      ok: false,
      error: `Redirect rule "${from}" → "${to}" cannot point to itself`,
    };
  }
  if (to.endsWith("*") && !from.endsWith("*")) {
    return {
      ok: false,
      error: `Redirect target "${to}" uses a "*" wildcard, so source "${from}" must also end with "*"`,
    };
  }
  return { ok: true };
}

/**
 * Finds the best single matching enabled rule for `modelRefStr`.
 * Precedence: exact match > longest prefix wildcard > declaration order.
 */
export function findBestModelRedirectMatch(
  modelRefStr: string,
  rules: readonly StoredModelRedirectRule[],
): { readonly rule: StoredModelRedirectRule; readonly target: string } | undefined {
  const normalizedInput = modelRefStr.trim();
  if (!normalizedInput) return undefined;

  let bestWildcard:
    | {
        readonly rule: StoredModelRedirectRule;
        readonly prefixLen: number;
        readonly target: string;
      }
    | undefined;

  for (const rawRule of rules) {
    if (rawRule.enabled === false) continue;
    const from = rawRule.from.trim();
    const to = rawRule.to.trim();
    if (!from || !to) continue;

    if (!from.endsWith("*")) {
      if (from === normalizedInput) {
        return { rule: rawRule, target: to };
      }
      continue;
    }

    const prefix = from.slice(0, -1);
    if (!normalizedInput.startsWith(prefix)) continue;
    const captured = normalizedInput.slice(prefix.length);
    // Require wildcard capture to be non-empty when pattern ends with "/*"
    if (prefix.endsWith("/") && captured.length === 0) continue;

    const target = to.endsWith("*") ? `${to.slice(0, -1)}${captured}` : to;
    if (!bestWildcard || prefix.length > bestWildcard.prefixLen) {
      bestWildcard = { rule: rawRule, prefixLen: prefix.length, target };
    }
  }

  return bestWildcard
    ? { rule: bestWildcard.rule, target: bestWildcard.target }
    : undefined;
}

/**
 * Resolves multi-hop redirects for a concrete `provider/id` reference with cycle protection
 * (at most `MAX_MODEL_REDIRECT_HOPS` hops and a visited set).
 */
export function resolveRedirectChain(
  modelRefStr: string,
  rules: readonly StoredModelRedirectRule[],
  maxHops = MAX_MODEL_REDIRECT_HOPS,
): ModelRedirectChainResult {
  const input = modelRefStr.trim();
  if (!input || rules.length === 0) {
    return {
      input,
      target: input,
      matched: false,
      matchedRules: [],
      cycleDetected: false,
      fallbackOnUnavailable: true,
    };
  }

  let current = input;
  const visited = new Set<string>([current]);
  const matchedRules: StoredModelRedirectRule[] = [];
  let fallbackOnUnavailable = true;
  let cycleDetected = false;

  for (let hop = 0; hop < maxHops; hop++) {
    const hit = findBestModelRedirectMatch(current, rules);
    if (!hit) break;
    if (hit.target === current || visited.has(hit.target)) {
      cycleDetected = true;
      matchedRules.push(hit.rule);
      break;
    }
    matchedRules.push(hit.rule);
    if (hit.rule.fallbackOnUnavailable === false) {
      fallbackOnUnavailable = false;
    }
    visited.add(hit.target);
    current = hit.target;

    // If another rule still matches at the hop limit, treat as cycle / overflow.
    if (hop === maxHops - 1 && findBestModelRedirectMatch(current, rules)) {
      cycleDetected = true;
    }
  }

  return {
    input,
    target: cycleDetected ? input : current,
    matched: !cycleDetected && matchedRules.length > 0 && current !== input,
    matchedRules,
    cycleDetected,
    fallbackOnUnavailable,
  };
}

/**
 * Detects static redirect cycles or hop-overflow chains among enabled rules.
 * Returns a list of human-readable cycle descriptions (empty when acyclic).
 */
export function detectModelRedirectCycles(
  rules: readonly StoredModelRedirectRule[],
): readonly string[] {
  const enabledRules = rules.filter((r) => r.enabled !== false);
  if (enabledRules.length === 0) return [];
  const errors: string[] = [];
  const seen = new Set<string>();

  for (const rule of enabledRules) {
    const from = rule.from.trim();
    if (!from) continue;
    const probe = from.endsWith("*")
      ? `${from.slice(0, -1)}__probe__`
      : from;
    const res = resolveRedirectChain(probe, enabledRules);
    if (res.cycleDetected) {
      const chainDesc = res.matchedRules
        .map((r) => `${r.from} → ${r.to}`)
        .join(", ");
      const msg = `Redirect cycle or hop limit exceeded starting from "${from}" (${chainDesc})`;
      if (!seen.has(msg)) {
        seen.add(msg);
        errors.push(msg);
      }
    }
  }
  return errors;
}
