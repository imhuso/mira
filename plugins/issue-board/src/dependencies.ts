import type {
  IssueBlockerRef,
  IssueDependenciesResult,
  IssueDependency,
  IssueDetail,
  IssueProvider,
  IssueScope,
} from "@mira/issue-api";
import type { UiLanguage } from "@mira/ui-api";
import { ISSUE_DEPENDENCY_REASON_LOCALES } from "./locales.ts";
import type { IssueProviderSource } from "./registry.ts";

const MAX_CYCLE_NODES = 100;
const MAX_CYCLE_DEPTH = 20;

export interface IssueDependencyWaitingItem {
  readonly id: string;
  readonly title?: string;
  readonly state?: string;
}

export interface IssueDependencyEvaluation {
  readonly status: "met" | "waiting" | "unmet" | "blocked";
  readonly reason: string;
  /** True when the rule cannot succeed later (e.g. target already done or started). */
  readonly final?: boolean;
  readonly waitingFor?: readonly IssueDependencyWaitingItem[];
  readonly blockers?: readonly IssueBlockerRef[];
}

export interface EvaluateIssueDependenciesOptions {
  readonly refresh?: boolean;
  readonly signal?: AbortSignal;
  /** Skip checking whether the target itself is already done/started. */
  readonly skipTargetDoneCheck?: boolean;
  /** Interface language for user-facing reasons. */
  readonly language?: UiLanguage;
}

function shortIssueLabel(id: string): string {
  const hashIdx = id.lastIndexOf("#");
  if (hashIdx >= 0 && hashIdx < id.length - 1) {
    return `#${id.slice(hashIdx + 1)}`;
  }
  const colonIdx = id.indexOf(":");
  if (colonIdx >= 0 && colonIdx < id.length - 1) {
    return `#${id.slice(colonIdx + 1)}`;
  }
  return id.startsWith("#") ? id : `#${id}`;
}

function formatDepLabel(dep: { readonly id: string; readonly title?: string }): string {
  const short = shortIssueLabel(dep.id);
  return dep.title ? `${short} ${dep.title}` : short;
}

function stateFromDetail(detail: IssueDetail): IssueDependency["state"] {
  if (detail.status === "done") {
    return detail.closeReason === "not_planned" ? "not_planned" : "completed";
  }
  return "open";
}

async function resolveDirectDependencies(
  source: IssueProviderSource,
  scope: IssueScope,
  provider: IssueProvider,
  detail: IssueDetail,
  options: { readonly fresh?: boolean; readonly signal?: AbortSignal },
): Promise<IssueDependenciesResult> {
  if (provider.dependencies) {
    try {
      return await provider.dependencies(scope, detail.ref.key, {
        ...(options.fresh !== undefined ? { fresh: options.fresh } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        unknown: true,
        dependencies: detail.blockedBy.map((depId) => ({
          id: depId,
          key: depId,
          state: "unknown" as const,
        })),
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let unknown = false;
  const dependencies: IssueDependency[] = [];
  for (const depId of detail.blockedBy) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        unknown: true,
        dependencies,
        message: "Dependency check aborted",
      };
    }
    try {
      if (options.fresh) {
        const depTarget = await source.resolveProvider(scope, provider.id, depId);
        if (depTarget.key && depTarget.provider.sync) {
          const synced = await depTarget.provider.sync(depTarget.scope, depTarget.key);
          if (!synced.ok) {
            unknown = true;
            dependencies.push({ id: depId, key: depId, state: "unknown" });
            continue;
          }
        }
      }
      const resolved = await source.getIssue(scope, provider.id, depId);
      const depDetail = resolved.detail;
      const state = stateFromDetail(depDetail);
      dependencies.push({
        id: depDetail.id,
        key: depDetail.ref.key,
        ...(depDetail.title ? { title: depDetail.title } : {}),
        state,
        ...(depDetail.linkedPr ? { linkedPrState: depDetail.linkedPr.state } : {}),
      });
    } catch {
      unknown = true;
      dependencies.push({
        id: depId,
        key: depId,
        state: "unknown",
      });
    }
  }
  return {
    ok: !unknown,
    ...(unknown ? { unknown: true } : {}),
    dependencies,
  };
}

async function loadIssueBestEffort(
  source: IssueProviderSource,
  scope: IssueScope,
  providerHint: string | undefined,
  rawId: string,
  refresh: boolean,
): Promise<{ readonly provider: IssueProvider; readonly scope: IssueScope; readonly detail: IssueDetail } | undefined> {
  try {
    if (refresh) {
      const target = await source.resolveProvider(scope, providerHint, rawId);
      if (target.key && target.provider.sync) {
        const synced = await target.provider.sync(target.scope, target.key);
        if (!synced.ok) {
          return undefined;
        }
      }
    }
    return await source.getIssue(scope, providerHint, rawId);
  } catch {
    return undefined;
  }
}

/**
 * Shared provider-neutral dependency evaluator used by `issue.dependenciesDone`,
 * `issue.start`, and the automation source so every path returns the same answer.
 */
export async function evaluateIssueDependencies(
  source: IssueProviderSource,
  scope: IssueScope,
  providerId: string | undefined,
  targetId: string,
  options: EvaluateIssueDependenciesOptions = {},
): Promise<IssueDependencyEvaluation> {
  const refresh = options.refresh === true;
  const copy = ISSUE_DEPENDENCY_REASON_LOCALES[options.language ?? "en"];
  if (options.signal?.aborted) {
    return {
      status: "waiting",
      reason: copy.cancelled,
      waitingFor: [{ id: targetId, state: "unknown" }],
    };
  }

  const target = await loadIssueBestEffort(source, scope, providerId, targetId, refresh);
  if (!target) {
    return {
      status: "waiting",
      reason: copy.targetLoadFailed,
      waitingFor: [{ id: targetId, state: "unknown" }],
      blockers: [{ id: targetId }],
    };
  }

  if (!options.skipTargetDoneCheck) {
    if (target.detail.status === "done") {
      return {
        status: "unmet",
        final: true,
        reason: copy.targetAlreadyDone,
      };
    }
    if (target.detail.status === "in_progress" || target.detail.status === "review") {
      return {
        status: "unmet",
        final: true,
        reason: copy.targetAlreadyStarted,
      };
    }
  }

  const direct = await resolveDirectDependencies(
    source,
    target.scope,
    target.provider,
    target.detail,
    {
      fresh: refresh,
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );

  if (direct.unknown && direct.dependencies.length === 0) {
    return {
      status: "waiting",
      reason: copy.verifyFailed,
      waitingFor: [{ id: target.detail.id, state: "unknown" }],
      blockers: [{ id: target.detail.id }],
    };
  }

  const blockedReasons: Array<{ readonly label: string; readonly reason: string }> = [];
  const waitingFor: IssueDependencyWaitingItem[] = [];
  const blockers: IssueBlockerRef[] = [];

  for (const dep of direct.dependencies) {
    if (dep.state === "not_planned") {
      const label = formatDepLabel(dep);
      blockedReasons.push({ label, reason: copy.notPlanned(label) });
      waitingFor.push({
        id: dep.id,
        ...(dep.title ? { title: dep.title } : {}),
        state: "not_planned",
      });
      blockers.push({
        id: dep.key,
        ...(dep.title ? { title: dep.title } : {}),
      });
      continue;
    }
    if (dep.state !== "completed" && dep.linkedPrState === "closed") {
      const label = formatDepLabel(dep);
      blockedReasons.push({ label, reason: copy.prClosedUnmerged(label) });
      waitingFor.push({
        id: dep.id,
        ...(dep.title ? { title: dep.title } : {}),
        state: "pr_closed",
      });
      blockers.push({
        id: dep.key,
        ...(dep.title ? { title: dep.title } : {}),
      });
      continue;
    }
    if (dep.state === "open" || dep.state === "unknown") {
      waitingFor.push({
        id: dep.id,
        ...(dep.title ? { title: dep.title } : {}),
        state: dep.state,
      });
      blockers.push({
        id: dep.key,
        ...(dep.title ? { title: dep.title } : {}),
      });
    }
  }

  if (blockedReasons.length > 0) {
    const first = blockedReasons[0]!;
    return {
      status: "blocked",
      reason:
        blockedReasons.length === 1
          ? first.reason
          : copy.multipleBlocked(blockedReasons.length, first.label),
      waitingFor,
      blockers,
    };
  }

  if (waitingFor.length > 0) {
    // Only walk for cycles when we would otherwise wait, only through uncompleted deps, and without fresh lookups.
    const depsCache = new Map<string, IssueDependenciesResult>();
    depsCache.set(target.detail.id, direct);
    const getCachedDeps = async (
      provider: IssueProvider,
      resolvedScope: IssueScope,
      detail: IssueDetail,
    ): Promise<IssueDependenciesResult> => {
      const cached = depsCache.get(detail.id);
      if (cached) return cached;
      const result = await resolveDirectDependencies(source, resolvedScope, provider, detail, {
        fresh: false,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      depsCache.set(detail.id, result);
      return result;
    };

    const visited = new Set<string>();
    const stack: string[] = [target.detail.id];
    const onStack = new Set<string>([target.detail.id]);
    let foundCycle: readonly string[] | undefined;

    const walk = async (
      currentDeps: readonly IssueDependency[],
      depth: number,
    ): Promise<void> => {
      if (foundCycle || depth >= MAX_CYCLE_DEPTH || visited.size >= MAX_CYCLE_NODES) {
        return;
      }
      for (const dep of currentDeps) {
        if (options.signal?.aborted || foundCycle) return;
        if (dep.state === "completed") continue;
        if (onStack.has(dep.id)) {
          const cycleStart = stack.indexOf(dep.id);
          foundCycle = [...stack.slice(cycleStart), dep.id];
          return;
        }
        if (visited.has(dep.id) || visited.size >= MAX_CYCLE_NODES) {
          continue;
        }
        visited.add(dep.id);
        const next = await loadIssueBestEffort(source, scope, target.provider.id, dep.id, false);
        if (!next) continue;
        const nextDeps = await getCachedDeps(next.provider, next.scope, next.detail);
        const uncompleted = nextDeps.dependencies.filter((d) => d.state !== "completed");
        if (uncompleted.length === 0) continue;
        stack.push(dep.id);
        onStack.add(dep.id);
        await walk(uncompleted, depth + 1);
        stack.pop();
        onStack.delete(dep.id);
      }
    };

    await walk(direct.dependencies, 0);

    if (foundCycle) {
      const cycleText = foundCycle.map(shortIssueLabel).join(" → ");
      return {
        status: "blocked",
        reason: copy.cycleDetected(cycleText),
        waitingFor: foundCycle.slice(0, -1).map((id) => ({ id, state: "cycle" })),
        blockers: foundCycle.slice(0, -1).map((id) => ({ id })),
      };
    }

    return {
      status: "waiting",
      reason: copy.waitingFor(waitingFor.length),
      waitingFor,
      blockers,
    };
  }

  if (direct.unknown) {
    return {
      status: "waiting",
      reason: copy.verifyFailed,
      waitingFor: [{ id: target.detail.id, state: "unknown" }],
      blockers: [{ id: target.detail.id }],
    };
  }
  return {
    status: "met",
    reason: copy.allDone(direct.dependencies.length),
  };
}

/**
 * Helper for `issue.start` and automation polling: returns open/unknown blockers using the
 * provider's authoritative `dependencies()` resolver when available.
 * Closed dependencies (including `not_planned` / `duplicate`) never block manual start or claims.
 */
export async function findUnfinishedBlockers(
  source: IssueProviderSource,
  scope: IssueScope,
  provider: IssueProvider,
  detail: IssueDetail,
): Promise<IssueBlockerRef[]> {
  if (detail.blockedBy.length === 0 && !provider.dependencies) {
    return [];
  }
  const direct = await resolveDirectDependencies(source, scope, provider, detail, {
    fresh: true,
  });
  let fallbackByKey: Map<string, IssueDependency> | undefined;
  if (direct.dependencies.some((dep) => dep.state === "unknown")) {
    const cached = await resolveDirectDependencies(source, scope, provider, detail, {
      fresh: false,
    });
    fallbackByKey = new Map(cached.dependencies.map((dep) => [dep.key, dep]));
  }
  const unfinished: IssueBlockerRef[] = [];
  for (const dep of direct.dependencies) {
    const effectiveState =
      dep.state === "unknown"
        ? (fallbackByKey?.get(dep.key)?.state ?? "unknown")
        : dep.state;
    if (effectiveState === "open" || effectiveState === "unknown") {
      unfinished.push({
        id: dep.key,
        ...(dep.title ? { title: dep.title } : {}),
      });
    }
  }
  return unfinished;
}
