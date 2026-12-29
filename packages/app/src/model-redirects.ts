import type { ModelRef } from "@mira/runtime-api";

export const MAX_MODEL_REDIRECT_HOPS = 4;

/**
 * Declarative cross-provider model route redirect rule.
 *
 * - `from`: exact `provider/model` or trailing prefix wildcard `provider/prefix*` / `provider/*`
 * - `to`: exact `targetProvider/model` or trailing prefix wildcard `targetProvider/*`, or a
 *   non-empty list of them tried in order
 * - `enabled`: defaults to `true`
 * - `fallbackOnUnavailable`: defaults to `true`; when `true`, Core falls back to the original
 *   model if every target is unavailable or in health cooldown. The listed targets are tried
 *   in order either way.
 */
export interface StoredModelRedirectRule {
  readonly from: string;
  readonly to: string | readonly string[];
  readonly enabled?: boolean;
  readonly fallbackOnUnavailable?: boolean;
}

export interface ModelRedirectValidationResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface ModelRedirectTarget {
  /** Resolved target reference (`provider/id`). */
  readonly target: string;
  /** Rules matched in hop order on the way to this target. */
  readonly matchedRules: readonly StoredModelRedirectRule[];
}

export interface ModelRedirectChainResult {
  /** Input model reference (`provider/id`). */
  readonly input: string;
  /** Preferred resolved target (`targets[0]`), or the input when nothing matched. */
  readonly target: string;
  /** All resolved targets in the order they are tried, without duplicates. */
  readonly targets: readonly ModelRedirectTarget[];
  /** Whether at least one rule matched and changed the target. */
  readonly matched: boolean;
  /** Rules matched in hop order for `target`, or along the cyclic branch. */
  readonly matchedRules: readonly StoredModelRedirectRule[];
  /** True if any branch hit a cycle or exceeded MAX_MODEL_REDIRECT_HOPS. */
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
   * Ordered usable fallback targets: remaining targets of the same redirect rule, then later
   * candidates of an expanded `order` group, then the original unredirected model (when
   * `fallbackOnUnavailable !== false`).
   */
  readonly expandedFallbacks: readonly ModelRef[];
  /** Strategy used while resolving this model. */
  readonly strategy: "direct" | "order" | "pace";
  /** Human-readable resolution trace entries (used by `model.redirect.test` & UI preview). */
  readonly trace: readonly string[];
}

/** Reads a raw `to` value; `undefined` unless it is a string or a list of strings. */
export function parseModelRedirectTo(
  value: unknown,
): StoredModelRedirectRule["to"] | undefined {
  if (typeof value === "string") return value;
  return Array.isArray(value) && value.every((v): v is string => typeof v === "string")
    ? value
    : undefined;
}

/** Non-blank target patterns of a rule in the order they are tried. */
export function modelRedirectTargets(rule: StoredModelRedirectRule): readonly string[] {
  return (typeof rule.to === "string" ? [rule.to] : rule.to)
    .map((to) => to.trim())
    .filter((to) => to.length > 0);
}

export function normalizeModelRedirectRule(
  rule: StoredModelRedirectRule,
): StoredModelRedirectRule {
  const to = typeof rule.to === "string" ? rule.to.trim() : rule.to.map((t) => t.trim());
  return {
    from: rule.from.trim(),
    // A single-item list is stored in the plain string form.
    to: typeof to !== "string" && to.length === 1 ? to[0]! : to,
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
  const fromErr = validatePatternEndpoint(from, "from");
  if (fromErr) return { ok: false, error: fromErr };
  const targets = typeof rule.to === "string" ? [rule.to] : rule.to;
  if (targets.length === 0) {
    return { ok: false, error: `Redirect rule "${from}" needs at least one target` };
  }
  const seen = new Set<string>();
  for (const rawTo of targets) {
    const to = rawTo.trim();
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
    if (seen.has(to)) {
      return { ok: false, error: `Redirect rule "${from}" lists target "${to}" twice` };
    }
    seen.add(to);
  }
  return { ok: true };
}

/**
 * Finds the best single matching enabled rule for `modelRefStr` and expands its targets.
 * Precedence: exact match > longest prefix wildcard > declaration order.
 */
export function findBestModelRedirectMatch(
  modelRefStr: string,
  rules: readonly StoredModelRedirectRule[],
):
  | {
      readonly rule: StoredModelRedirectRule;
      /** First (preferred) target. */
      readonly target: string;
      /** All targets in the order they are tried. */
      readonly targets: readonly string[];
    }
  | undefined {
  const normalizedInput = modelRefStr.trim();
  if (!normalizedInput) return undefined;

  let best:
    | { readonly rule: StoredModelRedirectRule; readonly prefixLen: number }
    | undefined;

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    const from = rule.from.trim();
    if (!from || modelRedirectTargets(rule).length === 0) continue;

    if (!from.endsWith("*")) {
      if (from === normalizedInput) {
        best = { rule, prefixLen: from.length };
        break;
      }
      continue;
    }

    const prefixLen = from.length - 1;
    if (!normalizedInput.startsWith(from.slice(0, -1))) continue;
    // Require wildcard capture to be non-empty when pattern ends with "/*"
    if (from.endsWith("/*") && normalizedInput.length === prefixLen) continue;
    if (!best || prefixLen > best.prefixLen) best = { rule, prefixLen };
  }

  if (!best) return undefined;
  const captured = normalizedInput.slice(best.prefixLen);
  const targets = modelRedirectTargets(best.rule).map((to) =>
    to.endsWith("*") ? `${to.slice(0, -1)}${captured}` : to,
  );
  return { rule: best.rule, target: targets[0]!, targets };
}

/**
 * Resolves multi-hop redirects for a concrete `provider/id` reference. Every target of a
 * matched rule is followed depth-first, so the result keeps the declared order. Each branch
 * is limited to `MAX_MODEL_REDIRECT_HOPS` hops and may not revisit a reference.
 */
export function resolveRedirectChain(
  modelRefStr: string,
  rules: readonly StoredModelRedirectRule[],
  maxHops = MAX_MODEL_REDIRECT_HOPS,
): ModelRedirectChainResult {
  const input = modelRefStr.trim();
  const targets = new Map<string, ModelRedirectTarget>();
  let cyclePath: readonly StoredModelRedirectRule[] | undefined;
  let fallbackOnUnavailable = true;

  const walk = (
    current: string,
    visited: readonly string[],
    path: readonly StoredModelRedirectRule[],
  ): void => {
    const hit = findBestModelRedirectMatch(current, rules);
    if (!hit) {
      if (path.length > 0 && !targets.has(current)) {
        targets.set(current, { target: current, matchedRules: path });
      }
      return;
    }
    // Another rule still matches at the hop limit: treat as cycle / overflow.
    if (path.length >= maxHops) {
      cyclePath ??= path;
      return;
    }
    if (hit.rule.fallbackOnUnavailable === false) fallbackOnUnavailable = false;
    const nextPath = [...path, hit.rule];
    for (const target of hit.targets) {
      if (visited.includes(target)) {
        cyclePath ??= nextPath;
      } else {
        walk(target, [...visited, target], nextPath);
      }
    }
  };
  walk(input, [input], []);

  const resolved = cyclePath ? [] : [...targets.values()];
  return {
    input,
    target: resolved[0]?.target ?? input,
    targets: resolved,
    matched: resolved.length > 0,
    matchedRules: cyclePath ?? resolved[0]?.matchedRules ?? [],
    cycleDetected: cyclePath !== undefined,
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
        .map((r) => `${r.from} → ${modelRedirectTargets(r).join(" | ")}`)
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
