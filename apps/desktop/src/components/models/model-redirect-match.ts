import type {
  DesktopModelEntry,
  DesktopModelRedirectRule,
  DesktopProviderView,
} from "../../store/session/types.ts";
import { findModelEntryByRef, getModelDisplayName } from "./model-display.ts";

const MAX_REDIRECT_HOPS = 4;

export interface DirectRedirectMatch {
  readonly target: string;
  readonly targetProviderId?: string;
  readonly targetProviderLabel?: string;
  readonly targetEntry?: DesktopModelEntry;
  readonly targetDisplayLabel: string;
  readonly rule: DesktopModelRedirectRule;
}

function findSingleMatch(
  modelRef: string,
  rules: readonly DesktopModelRedirectRule[],
): { readonly rule: DesktopModelRedirectRule; readonly target: string } | undefined {
  const input = modelRef.trim();
  if (!input) return undefined;

  let bestWildcard:
    | {
        readonly rule: DesktopModelRedirectRule;
        readonly prefixLen: number;
        readonly target: string;
      }
    | undefined;

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    const from = rule.from.trim();
    const to = rule.to.trim();
    if (!from || !to) continue;

    if (!from.endsWith("*")) {
      if (from === input) return { rule, target: to };
      continue;
    }

    const prefix = from.slice(0, -1);
    if (!input.startsWith(prefix)) continue;
    const captured = input.slice(prefix.length);
    if (prefix.endsWith("/") && captured.length === 0) continue;

    const target = to.endsWith("*") ? `${to.slice(0, -1)}${captured}` : to;
    if (!bestWildcard || prefix.length > bestWildcard.prefixLen) {
      bestWildcard = { rule, prefixLen: prefix.length, target };
    }
  }

  return bestWildcard
    ? { rule: bestWildcard.rule, target: bestWildcard.target }
    : undefined;
}

/**
 * Synchronous client-side direct redirect matcher (mirrors Core's exact > longest
 * prefix wildcard > declaration order semantics with cycle guard) for displaying
 * subtle route badges in virtualized model lists and pickers at 60fps.
 */
export function matchDirectModelRedirect(
  modelRef: string,
  rules: readonly DesktopModelRedirectRule[],
  entries: readonly DesktopModelEntry[],
  providers: readonly DesktopProviderView[],
): DirectRedirectMatch | null {
  const input = modelRef.trim();
  if (!input || rules.length === 0) return null;

  let current = input;
  const visited = new Set<string>([current]);
  let firstRule: DesktopModelRedirectRule | undefined;

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    const hit = findSingleMatch(current, rules);
    if (!hit) break;
    if (hit.target === current || visited.has(hit.target)) return null;
    firstRule ??= hit.rule;
    visited.add(hit.target);
    current = hit.target;
  }

  if (!firstRule || current === input) return null;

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
    rule: firstRule,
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
