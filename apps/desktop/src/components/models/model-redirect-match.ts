import type {
  DesktopModelEntry,
  DesktopModelHealthEntry,
  DesktopModelRedirectRule,
  DesktopProviderView,
} from "../../store/session/types.ts";
import { findModelEntryByRef, getModelDisplayName } from "./model-display.ts";
import { findModelHealthEntry } from "./model-health-format.ts";
import type { ProviderIconLookup } from "./ProviderIcon.tsx";

const MAX_REDIRECT_HOPS = 4;

export type RedirectModelState =
  | "available"
  | "cooling"
  | "disabled"
  | "unavailable"
  | "missing";

export interface RedirectChainModel {
  readonly ref: string;
  readonly name: string;
  readonly providerLabel?: string;
  /** Provider identity for its icon. */
  readonly channel: ProviderIconLookup;
  /** Channel text to show inline, present when the name alone is ambiguous in this chain. */
  readonly qualifier?: string;
  readonly entry?: DesktopModelEntry;
  readonly state: RedirectModelState;
  /** Health entry behind the `cooling` state. */
  readonly health?: DesktopModelHealthEntry;
  readonly inUse: boolean;
}

export interface DirectRedirectMatch {
  /** Final targets in the order they are tried. */
  readonly targets: readonly RedirectChainModel[];
  /** The redirected model; tried last unless the rule sets `fallbackOnUnavailable: false`. */
  readonly source: RedirectChainModel;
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

type ChainModelBase = Omit<RedirectChainModel, "inUse" | "qualifier">;

function describeModel(
  ref: string,
  entries: readonly DesktopModelEntry[],
  providers: readonly DesktopProviderView[],
  healthEntries: readonly DesktopModelHealthEntry[],
): ChainModelBase {
  const entry = findModelEntryByRef(ref, entries);
  const providerId = entry?.provider ?? extractPatternProviderId(ref);
  const provider = providers.find((p) => p.id === providerId);
  const providerLabel = provider?.label ?? entry?.providerLabel ?? providerId;
  const health = entry
    ? findModelHealthEntry(healthEntries, entry.provider, entry.id)
    : undefined;
  const cooling = health && (health.state !== "half-open" || health.probing);

  let state: RedirectModelState = "available";
  if (entry?.disabled || (!entry?.available && provider?.enabled === false)) state = "disabled";
  else if (!entry) state = "missing";
  else if (!entry.available) state = "unavailable";
  else if (cooling) state = "cooling";

  return {
    ref,
    name: entry ? getModelDisplayName(entry) : ref.slice(ref.lastIndexOf("/") + 1),
    ...(providerLabel ? { providerLabel } : {}),
    channel: {
      id: providerId,
      label: providerLabel,
      api: provider?.api ?? entry?.api,
      baseUrl: provider?.baseUrl,
    },
    ...(entry ? { entry } : {}),
    state,
    ...(state === "cooling" && health ? { health } : {}),
  };
}

/** Channel text that tells `model` apart from same-named `peers`; none when its name is unique. */
function resolveQualifier(
  model: ChainModelBase,
  peers: readonly ChainModelBase[],
): string | undefined {
  const shortId = (m: ChainModelBase) => m.ref.slice(m.ref.lastIndexOf("/") + 1);
  // A missing model has no display name, so its id is compared instead.
  const sameName = peers.filter(
    (p) =>
      p !== model &&
      (p.name === model.name ||
        ((!p.entry || !model.entry) && shortId(p) === shortId(model))),
  );
  if (sameName.length === 0) return undefined;
  if (!sameName.some((p) => p.providerLabel === model.providerLabel)) return model.providerLabel;
  // Same name on the same provider: only the ref is guaranteed to differ.
  return model.ref;
}

/**
 * Synchronous client-side direct redirect matcher (mirrors Core's exact > longest
 * prefix wildcard > declaration order semantics, first usable target and cycle guard) for displaying
 * the route chain in virtualized model lists and pickers at 60fps.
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
  if (!resolved || resolved.targets.length === 0) return null;

  const describe = (ref: string) => describeModel(ref, entries, providers, healthEntries);
  const source = describe(input);
  const targets = resolved.targets.map(describe);
  const peers = [source, ...targets];
  const current = targets.find((target) => target.state === "available");

  return {
    targets: targets.map((target) => {
      const qualifier = resolveQualifier(target, peers);
      return { ...target, ...(qualifier ? { qualifier } : {}), inUse: target === current };
    }),
    source: {
      ...source,
      inUse:
        !current &&
        resolved.rule.fallbackOnUnavailable !== false &&
        source.state === "available",
    },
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
