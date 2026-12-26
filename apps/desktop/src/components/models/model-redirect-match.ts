import type {
  DesktopModelEntry,
  DesktopModelHealthEntry,
  DesktopModelRedirectRule,
  DesktopProviderView,
} from "../../store/session/types.ts";
import { findModelEntryByRef, getModelDisplayName } from "./model-display.ts";
import { findModelHealthEntry } from "./model-health-format.ts";

const MAX_REDIRECT_HOPS = 4;

export interface DirectRedirectMatch {
  readonly target: string;
  readonly targetProviderId?: string;
  readonly targetProviderLabel?: string;
  readonly targetEntry?: DesktopModelEntry;
  readonly targetDisplayLabel: string;
  readonly rule: DesktopModelRedirectRule;
}

/** Target patterns of a rule in the order they are tried. */
export function redirectRuleTargets(rule: DesktopModelRedirectRule): readonly string[] {
  return typeof rule.to === "string" ? [rule.to] : rule.to;
}

function findSingleMatch(
  input: string,
  rules: readonly DesktopModelRedirectRule[],
): { readonly rule: DesktopModelRedirectRule; readonly targets: readonly string[] } | undefined {
  let best:
    | { readonly rule: DesktopModelRedirectRule; readonly prefixLen: number }
    | undefined;

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    const { from } = rule;
    if (!from.endsWith("*")) {
      if (from === input) {
        best = { rule, prefixLen: from.length };
        break;
      }
      continue;
    }

    const prefixLen = from.length - 1;
    if (!input.startsWith(from.slice(0, -1))) continue;
    if (from.endsWith("/*") && input.length === prefixLen) continue;
    if (!best || prefixLen > best.prefixLen) best = { rule, prefixLen };
  }

  if (!best) return undefined;
  const captured = input.slice(best.prefixLen);
  return {
    rule: best.rule,
    targets: redirectRuleTargets(best.rule).map((to) =>
      to.endsWith("*") ? `${to.slice(0, -1)}${captured}` : to,
    ),
  };
}

/** Final targets of `input` in the order they are tried; `null` on a cycle or hop overflow. */
function resolveTargets(
  input: string,
  rules: readonly DesktopModelRedirectRule[],
): { readonly rule: DesktopModelRedirectRule; readonly targets: readonly string[] } | null {
  const first = findSingleMatch(input, rules);
  if (!first) return null;
  const targets = new Set<string>();
  const walk = (current: string, visited: readonly string[]): boolean => {
    const hit = visited.length === 1 ? first : findSingleMatch(current, rules);
    if (!hit) {
      targets.add(current);
      return true;
    }
    if (visited.length > MAX_REDIRECT_HOPS) return false;
    return hit.targets.every(
      (target) => !visited.includes(target) && walk(target, [...visited, target]),
    );
  };
  return walk(input, [input]) ? { rule: first.rule, targets: [...targets] } : null;
}

/**
 * Synchronous client-side direct redirect matcher (mirrors Core's exact > longest
 * prefix wildcard > declaration order semantics, first usable target and cycle guard) for displaying
 * subtle route badges in virtualized model lists and pickers at 60fps.
 */
export function matchDirectModelRedirect(
  modelRef: string,
  rules: readonly DesktopModelRedirectRule[],
  entries: readonly DesktopModelEntry[],
  providers: readonly DesktopProviderView[],
  healthEntries: readonly DesktopModelHealthEntry[] = [],
): DirectRedirectMatch | null {
  const input = modelRef.trim();
  if (!input || rules.length === 0) return null;

  const resolved = resolveTargets(input, rules);
  if (!resolved) return null;

  const isUsable = (target: string): boolean => {
    const entry = findModelEntryByRef(target, entries);
    if (!entry?.available || entry.disabled) return false;
    const health = findModelHealthEntry(healthEntries, entry.provider, entry.id);
    return !health || (health.state === "half-open" && !health.probing);
  };
  // With no usable target, show the preferred one.
  const current = resolved.targets.find(isUsable) ?? resolved.targets[0];
  if (!current) return null;

  const slashIdx = current.indexOf("/");
  const targetProviderId = slashIdx > 0 ? current.slice(0, slashIdx) : undefined;
  const targetProvider = targetProviderId
    ? providers.find((p) => p.id === targetProviderId)
    : undefined;
  const targetEntry = findModelEntryByRef(current, entries);
  const targetProviderLabel =
    targetProvider?.label ?? targetEntry?.providerLabel ?? targetProviderId;
  const targetDisplayLabel = targetEntry
    ? getModelDisplayName(targetEntry)
    : targetProviderLabel ?? current;

  return {
    target: current,
    ...(targetProviderId ? { targetProviderId } : {}),
    ...(targetProviderLabel ? { targetProviderLabel } : {}),
    ...(targetEntry ? { targetEntry } : {}),
    targetDisplayLabel,
    rule: resolved.rule,
  };
}

/** Extracts the provider segment before the first `/` of a model ref or pattern. */
export function extractPatternProviderId(pattern: string): string | undefined {
  const trimmed = pattern.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0) return undefined;
  return trimmed.slice(0, slashIdx);
}

/**
 * Derives prefix wildcard suggestions (`provider/channel/*`, `provider/*`) from
 * currently connected providers and models for quick entry in ModelRedirectsSection.
 */
export function buildRedirectPrefixSuggestions(
  providers: readonly DesktopProviderView[],
  entries: readonly DesktopModelEntry[],
): {
  readonly fromSuggestions: readonly string[];
  readonly toSuggestions: readonly string[];
} {
  const fromSet = new Set<string>();
  const toSet = new Set<string>();

  for (const p of providers) {
    if (!p.id) continue;
    toSet.add(`${p.id}/*`);
    fromSet.add(`${p.id}/*`);
  }

  for (const m of entries) {
    if (!m.provider || !m.id) continue;
    const slashIdx = m.id.indexOf("/");
    if (slashIdx > 0) {
      const subPrefix = m.id.slice(0, slashIdx);
      if (subPrefix && subPrefix !== "group" && subPrefix !== "auto") {
        fromSet.add(`${m.provider}/${subPrefix}/*`);
      }
    }
  }

  return {
    fromSuggestions: Array.from(fromSet).sort(),
    toSuggestions: Array.from(toSet).sort(),
  };
}
