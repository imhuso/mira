import {
  FLOW_SERVICE,
  type FlowConditionContribution,
  type FlowOccurrence,
  type FlowRuleView,
  type FlowService,
  type FlowTriggerContribution,
} from "@mira/flow-api";
import {
  parseIssueId,
  type IssueProvider,
  type IssueScope,
  type IssueSummary,
} from "@mira/issue-api";
import type { CommandDefinition, JsonSchema, UiLanguage } from "@mira/ui-api";
import { evaluateIssueDependencies } from "./dependencies.ts";
import { ISSUE_DEPENDENCY_REASON_LOCALES } from "./locales.ts";
import type { IssueProviderSource } from "./registry.ts";

export const ISSUE_COMPLETED_TRIGGER_ID = "issue.completed";
export const ISSUE_DEPENDENCIES_DONE_CONDITION_ID = "issue.dependenciesDone";
export const ISSUE_START_WHEN_READY_COMMAND_ID = "issue.startWhenReady";
export const ISSUE_WAITING_COMMAND_ID = "issue.waiting";

const START_WHEN_READY_OPTION_KEYS = [
  "model",
  "thinkingLevel",
  "deliveryTarget",
  "prompt",
  "teamMode",
  "worktree",
  "permissionMode",
  "promptMode",
  "paths",
  "branch",
] as const;

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalStringList(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    const items = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function parseIsoMs(iso: string | undefined, fallback = 0): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function issueTagForId(fullIssueId: string): string {
  return `issue:${fullIssueId}`;
}

export function isIssueCompleted(summary: IssueSummary): boolean {
  return summary.status === "done" && summary.closeReason !== "not_planned";
}

/**
 * Stable completion occurrence key shared identically by live detection and scan.
 * Changes whenever an issue is reopened and completed again.
 */
export function issueCompletionOccurrenceKey(summary: IssueSummary): string | undefined {
  if (!isIssueCompleted(summary)) {
    return undefined;
  }
  const token = summary.completionKey ?? summary.completedAt ?? summary.updatedAt;
  return `${summary.id}@${token}`;
}

export function buildIssueCompletedOccurrence(
  summary: IssueSummary,
  cwd?: string,
): FlowOccurrence | undefined {
  const key = issueCompletionOccurrenceKey(summary);
  if (!key) {
    return undefined;
  }
  const atIso = summary.completedAt ?? summary.updatedAt;
  const refs = [summary.id, ...(summary.sessionId ? [summary.sessionId] : [])];
  return {
    key,
    at: parseIsoMs(atIso, Date.now()),
    summary: `#${summary.ref.key} ${summary.title}`,
    data: {
      id: summary.id,
      providerId: summary.ref.providerId,
      key: summary.ref.key,
      title: summary.title,
      ...(summary.completedAt ? { completedAt: summary.completedAt } : {}),
      ...(summary.closeReason ? { closeReason: summary.closeReason } : {}),
      ...(summary.sessionId ? { sessionId: summary.sessionId } : {}),
      ...(summary.url ? { url: summary.url } : {}),
      ...(cwd ? { cwd } : {}),
    },
    refs,
  };
}

function matchesCompletedParams(
  summary: IssueSummary,
  params: Record<string, unknown>,
): boolean {
  const providerFilter = optionalString(params.provider);
  if (providerFilter && summary.ref.providerId !== providerFilter) {
    return false;
  }
  const issueFilter = optionalString(params.issue);
  if (!issueFilter) {
    return true;
  }
  if (summary.id === issueFilter || summary.ref.key === issueFilter) {
    return true;
  }
  const parsed = parseIssueId(issueFilter);
  if (parsed) {
    return (
      summary.ref.providerId === parsed.providerId &&
      summary.ref.key === parsed.key
    );
  }
  return false;
}

interface CompletedSubscriber {
  readonly scope: IssueScope;
  readonly params: Record<string, unknown>;
  readonly emit: (occurrence: FlowOccurrence) => void;
  readonly emittedKeys: Set<string>;
}

export interface IssueCompletedHub {
  readonly trigger: FlowTriggerContribution;
  /** Prompt live check after an issue update known to issue-board. No-op when unsubscribed. */
  notifyIssueCompleted(summary: IssueSummary, cwd?: string): void;
  /** Re-sync provider.watch handles after `issue.provider` contributions change. */
  refreshWatches(): void;
  /** Dispose all active provider watches. */
  dispose(): void;
}

const MAX_EMITTED_KEYS = 500;

export function createIssueCompletedHub(source: IssueProviderSource): IssueCompletedHub {
  const subscribers = new Set<CompletedSubscriber>();
  // Active provider watches grouped by normalized cwd (only populated while subscribed).
  const watchesByCwd = new Map<
    string,
    {
      readonly scope: IssueScope;
      readonly unsubs: (() => void)[];
      inFlight: boolean;
      pending: boolean;
    }
  >();

  const emitToSubscriber = (
    sub: CompletedSubscriber,
    summary: IssueSummary,
    cwd: string | undefined,
  ): void => {
    if (sub.scope.cwd && cwd && sub.scope.cwd !== cwd) {
      return;
    }
    if (!matchesCompletedParams(summary, sub.params)) {
      return;
    }
    const occurrence = buildIssueCompletedOccurrence(summary, cwd ?? sub.scope.cwd);
    if (!occurrence || sub.emittedKeys.has(occurrence.key)) {
      return;
    }
    if (sub.emittedKeys.size >= MAX_EMITTED_KEYS) {
      const oldest = sub.emittedKeys.values().next().value;
      if (oldest !== undefined) {
        sub.emittedKeys.delete(oldest);
      }
    }
    sub.emittedKeys.add(occurrence.key);
    sub.emit(occurrence);
  };

  const scanScopeForWatch = async (cwd: string): Promise<void> => {
    const entry = watchesByCwd.get(cwd);
    if (!entry || subscribers.size === 0) return;
    if (entry.inFlight) {
      entry.pending = true;
      return;
    }
    entry.inFlight = true;
    try {
      do {
        entry.pending = false;
        const doneIssues = await source
          .listIssues(entry.scope, undefined, { status: "done" })
          .catch(() => [] as IssueSummary[]);
        if (subscribers.size === 0) return;
        for (const summary of doneIssues) {
          if (!isIssueCompleted(summary)) continue;
          for (const sub of subscribers) {
            if (sub.scope.cwd && sub.scope.cwd !== cwd) continue;
            emitToSubscriber(sub, summary, cwd);
          }
        }
      } while (entry.pending && subscribers.size > 0);
    } finally {
      entry.inFlight = false;
    }
  };

  const detachAllWatches = (): void => {
    for (const entry of watchesByCwd.values()) {
      for (const unsub of entry.unsubs) {
        try {
          unsub();
        } catch {
          // Ignore provider watch cleanup errors.
        }
      }
    }
    watchesByCwd.clear();
  };

  const attachWatchesForScope = (scope: IssueScope): void => {
    const cwd = scope.cwd?.trim();
    if (!cwd || watchesByCwd.has(cwd)) return;
    const entry = {
      scope: { cwd },
      unsubs: [] as (() => void)[],
      inFlight: false,
      pending: false,
    };
    watchesByCwd.set(cwd, entry);
    for (const provider of source.all()) {
      if (!provider.watch) continue;
      try {
        const unsub = provider.watch(entry.scope, () => {
          void scanScopeForWatch(cwd);
        });
        entry.unsubs.push(unsub);
      } catch {
        // Ignore watch setup failures from individual providers.
      }
    }
  };

  const refreshWatches = (): void => {
    if (subscribers.size === 0) {
      detachAllWatches();
      return;
    }
    const neededCwds = new Set<string>();
    for (const sub of subscribers) {
      if (sub.scope.cwd?.trim()) neededCwds.add(sub.scope.cwd.trim());
    }
    for (const [cwd, entry] of [...watchesByCwd.entries()]) {
      if (!neededCwds.has(cwd)) {
        for (const unsub of entry.unsubs) {
          try {
            unsub();
          } catch {
            // Ignore cleanup errors.
          }
        }
        watchesByCwd.delete(cwd);
      }
    }
    for (const cwd of neededCwds) {
      const existing = watchesByCwd.get(cwd);
      if (existing) {
        for (const unsub of existing.unsubs) {
          try {
            unsub();
          } catch {
            // Ignore cleanup errors.
          }
        }
        watchesByCwd.delete(cwd);
      }
      attachWatchesForScope({ cwd });
    }
  };

  const trigger: FlowTriggerContribution = {
    id: ISSUE_COMPLETED_TRIGGER_ID,
    title: "Issue completed",
    description: "Fires when an issue is completed (issues closed as not planned are ignored).",
    paramsSchema: {
      type: "object",
      properties: {
        issue: {
          type: "string",
          description: "Optional issue id or key to match",
        },
        provider: {
          type: "string",
          description: "Optional issue provider id to match",
        },
      },
    },
    subscribe({ scope, params, emit }) {
      const cwd = scope.cwd?.trim() ?? "";
      const sub: CompletedSubscriber = {
        scope: { cwd },
        params,
        emit,
        emittedKeys: new Set<string>(),
      };
      subscribers.add(sub);
      if (cwd) {
        attachWatchesForScope({ cwd });
      }
      return () => {
        subscribers.delete(sub);
        if (subscribers.size === 0) {
          detachAllWatches();
        } else if (cwd) {
          const stillUsed = [...subscribers].some((s) => s.scope.cwd === cwd);
          if (!stillUsed) {
            const entry = watchesByCwd.get(cwd);
            if (entry) {
              for (const unsub of entry.unsubs) {
                try {
                  unsub();
                } catch {
                  // Ignore cleanup errors.
                }
              }
              watchesByCwd.delete(cwd);
            }
          }
        }
      };
    },
    async scan({ scope, params, since, signal }) {
      if (signal.aborted) {
        throw new Error("Issue completion scan aborted");
      }
      const cwd = scope.cwd?.trim();
      if (!cwd) return [];
      const issueScope: IssueScope = { cwd };
      const providerFilter = optionalString(params.provider);
      const issueFilter = optionalString(params.issue);

      if (issueFilter) {
        const target = await source.resolveProvider(issueScope, providerFilter, issueFilter);
        if (target.key && target.provider.sync) {
          const synced = await target.provider.sync(target.scope, target.key);
          if (!synced.ok) {
            throw new Error(
              synced.message || `Failed to refresh issue ${target.provider.id}:${target.key}`,
            );
          }
        }
        if (signal.aborted) {
          throw new Error("Issue completion scan aborted");
        }
        const resolved = await source.getIssue(issueScope, providerFilter, issueFilter);
        if (!matchesCompletedParams(resolved.detail, params)) {
          return [];
        }
        const occ = buildIssueCompletedOccurrence(resolved.detail, cwd);
        if (!occ) return [];
        if (since > 0 && occ.at < since) return [];
        return [occ];
      }

      const providers: readonly IssueProvider[] = providerFilter
        ? [(await source.resolveProvider(issueScope, providerFilter)).provider]
        : await source.detected(issueScope);
      await Promise.all(
        providers.map(async (provider) => {
          if (!provider.sync) return;
          const synced = await provider.sync(issueScope);
          if (!synced.ok) {
            throw new Error(
              synced.message || `Failed to refresh issue provider "${provider.id}"`,
            );
          }
        }),
      );
      if (signal.aborted) {
        throw new Error("Issue completion scan aborted");
      }
      const doneIssues = await source.listIssues(issueScope, providerFilter, { status: "done" });
      const out: FlowOccurrence[] = [];
      for (const summary of doneIssues) {
        if (!matchesCompletedParams(summary, params)) continue;
        const occ = buildIssueCompletedOccurrence(summary, cwd);
        if (!occ) continue;
        if (since > 0 && occ.at < since) continue;
        out.push(occ);
      }
      return out;
    },
  };

  return {
    trigger,
    notifyIssueCompleted(summary, cwd) {
      if (subscribers.size === 0 || !isIssueCompleted(summary)) {
        return;
      }
      for (const sub of subscribers) {
        emitToSubscriber(sub, summary, cwd);
      }
    },
    refreshWatches,
    dispose: detachAllWatches,
  };
}

export function createIssueDependenciesDoneCondition(
  source: IssueProviderSource,
  getLanguage?: () => UiLanguage,
): FlowConditionContribution {
  return {
    id: ISSUE_DEPENDENCIES_DONE_CONDITION_ID,
    title: "Issue dependencies completed",
    description:
      "Met when every dependency of the target issue is completed. Waits on open or unknown dependencies, blocks on not planned, unmerged closed PRs, or dependency cycles, and drops if the target is already done.",
    paramsSchema: {
      type: "object",
      required: ["issue"],
      properties: {
        issue: {
          type: "string",
          description: "Target issue id or key whose dependencies must complete",
        },
        provider: {
          type: "string",
          description: "Optional issue provider id",
        },
      },
    },
    async evaluate({ scope, params, signal }) {
      const language: UiLanguage = getLanguage?.() ?? "en";
      const copy = ISSUE_DEPENDENCY_REASON_LOCALES[language];
      const cwd = scope.cwd?.trim();
      const targetIssue = optionalString(params.issue);
      const providerId = optionalString(params.provider);
      if (!cwd) {
        return {
          status: "waiting",
          reason: copy.missingWorkspace,
        };
      }
      if (!targetIssue) {
        return {
          status: "unmet",
          reason: copy.missingTargetIssue,
        };
      }
      const result = await evaluateIssueDependencies(
        source,
        { cwd },
        providerId,
        targetIssue,
        { refresh: true, signal, language },
      );
      return {
        status: result.status,
        reason: result.reason,
        ...(result.final ? { final: true } : {}),
        ...(result.waitingFor && result.waitingFor.length > 0
          ? { waitingFor: result.waitingFor }
          : {}),
      };
    },
  };
}

export interface IssueFlowCommandDeps {
  readonly source: IssueProviderSource;
  readonly getFlow: () => FlowService | undefined;
  readonly getLanguage?: () => UiLanguage;
}

const cwdSchema: JsonSchema = {
  type: "string",
  format: "local-path",
  description: "Workspace directory",
};

const idSchema: JsonSchema = {
  type: "string",
  description: "Issue id (e.g. local:2 or github:owner/repo#2)",
};

const providerSchema: JsonSchema = {
  type: "string",
  description: "Optional issue provider id",
};

function requireCwd(input: Record<string, unknown>, message = "Missing workspace directory (cwd)"): string {
  const cwd = optionalString(input.cwd);
  if (!cwd) {
    throw new Error(message);
  }
  return cwd;
}

function isActiveRule(rule: FlowRuleView): boolean {
  return rule.status === "waiting" || rule.status === "blocked" || rule.status === "running";
}

function isVisibleWaitingRule(rule: FlowRuleView): boolean {
  return (
    rule.status === "waiting" ||
    rule.status === "blocked" ||
    rule.status === "running" ||
    rule.status === "failed"
  );
}

function compareNewestRule(a: FlowRuleView, b: FlowRuleView): number {
  if (a.createdAt !== b.createdAt) {
    return b.createdAt - a.createdAt;
  }
  if (a.updatedAt !== b.updatedAt) {
    return b.updatedAt - a.updatedAt;
  }
  return 0;
}

function newestRuleForKey(rules: readonly FlowRuleView[]): FlowRuleView | undefined {
  if (rules.length === 0) return undefined;
  return [...rules].sort(compareNewestRule)[0];
}

function selectVisibleWaitingRules(
  rules: readonly FlowRuleView[],
  singleIssueTag: string | undefined,
): readonly FlowRuleView[] {
  if (singleIssueTag) {
    const newest = newestRuleForKey(rules);
    return newest && isVisibleWaitingRule(newest) ? [newest] : [];
  }
  // Group per issue tag so a newer rule of any status supersedes an older failed rule.
  const groups = new Map<string, FlowRuleView[]>();
  for (const rule of rules) {
    const issueTag = rule.tags?.find((t) => t.startsWith("issue:")) ?? `rule:${rule.id}`;
    const list = groups.get(issueTag);
    if (list) {
      list.push(rule);
    } else {
      groups.set(issueTag, [rule]);
    }
  }
  const visible: FlowRuleView[] = [];
  for (const group of groups.values()) {
    const newest = newestRuleForKey(group);
    if (newest && isVisibleWaitingRule(newest)) {
      visible.push(newest);
    }
  }
  visible.sort(compareNewestRule);
  return visible;
}

export function createIssueFlowCommands(
  deps: IssueFlowCommandDeps,
): readonly CommandDefinition[] {
  const startWhenReadyLocks = new Map<string, Promise<unknown>>();
  const withIssueLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = startWhenReadyLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.finally(() => {
      if (startWhenReadyLocks.get(key) === cleanup) {
        startWhenReadyLocks.delete(key);
      }
    });
    startWhenReadyLocks.set(key, cleanup);
    return run;
  };

  const startWhenReadyCommand: CommandDefinition = {
    id: ISSUE_START_WHEN_READY_COMMAND_ID,
    domain: "issue",
    action: "startWhenReady",
    description:
      "Queue an issue to start automatically once all its dependencies are completed (does not claim, create a worktree, or start a session while waiting).",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        cwd: cwdSchema,
        id: idSchema,
        provider: providerSchema,
        model: {
          type: "string",
          format: "model-ref",
          description: "Model reference to pass to issue.start",
        },
        thinkingLevel: {
          type: "string",
          description: "Thinking level to pass to issue.start",
        },
        deliveryTarget: {
          type: "string",
          description: "Delivery target to pass to issue.start",
        },
        prompt: {
          type: "string",
          format: "multiline",
          description: "Extra instructions to pass to issue.start",
        },
        teamMode: {
          type: "boolean",
          description: "Whether to enable team mode",
        },
        worktree: {
          type: "boolean",
          description: "Whether to use an isolated git worktree",
        },
        permissionMode: {
          type: "string",
          format: "permission-mode",
          description: "Permission mode to pass to issue.start",
        },
        promptMode: {
          type: "string",
          enum: ["minimal", "full"],
          description: "Prompt verbosity mode",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Expected file/directory prefixes",
        },
        branch: {
          type: "string",
          description: "Preferred git worktree branch name",
        },
      },
    },
    async handler(rawInput) {
      const copy = ISSUE_DEPENDENCY_REASON_LOCALES[deps.getLanguage?.() ?? "en"];
      const flow = deps.getFlow();
      if (!flow) {
        throw new Error(copy.serviceUnavailable(FLOW_SERVICE));
      }
      const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<
        string,
        unknown
      >;
      const cwd = requireCwd(input, copy.missingWorkspaceCwd);
      const rawId = optionalString(input.id);
      if (!rawId) {
        throw new Error(copy.missingIssueId);
      }
      const providerHint = optionalString(input.provider);
      const resolved = await deps.source.getIssue({ cwd }, providerHint, rawId);
      const detail = resolved.detail;
      if (detail.status === "done") {
        return {
          ok: false,
          tone: "info" as const,
          message: copy.targetAlreadyDone,
        };
      }
      const tag = issueTagForId(detail.id);
      const lockKey = `${cwd}\0${detail.id}`;

      return withIssueLock(lockKey, async () => {
        const existing = await flow.list({ tag, cwd, includeFinished: true });
        const activeRule = existing.find(isActiveRule);
        if (activeRule) {
          return {
            ok: true,
            existing: true,
            rule: activeRule,
            message: copy.alreadyHasWaitingRule(detail.ref.key),
          };
        }
        const failedRules = existing.filter((r) => r.status === "failed");

        const startArgs: Record<string, unknown> = {
          cwd,
          ids: [detail.id],
          mode: "single",
          provider: detail.ref.providerId,
        };
        for (const key of START_WHEN_READY_OPTION_KEYS) {
          if (input[key] === undefined) continue;
          if (key === "paths") {
            const paths = optionalStringList(input.paths);
            if (paths) startArgs.paths = paths;
          } else {
            startArgs[key] = input[key];
          }
        }

        const rule = await flow.create({
          name: copy.startWhenReadyRuleName(detail.ref.key, detail.title),
          on: ISSUE_COMPLETED_TRIGGER_ID,
          when: [
            {
              type: ISSUE_DEPENDENCIES_DONE_CONDITION_ID,
              issue: detail.id,
              provider: detail.ref.providerId,
            },
          ],
          do: [
            {
              command: "issue.start",
              args: startArgs,
            },
          ],
          once: true,
          checkNow: true,
          scope: { cwd },
          tags: [tag],
        });

        for (const failed of failedRules) {
          await flow.cancel(failed.id);
        }

        return {
          ok: true,
          existing: false,
          rule,
          message: copy.scheduledStartWhenReady(detail.ref.key),
        };
      });
    },
  };

  const waitingCommand: CommandDefinition = {
    id: ISSUE_WAITING_COMMAND_ID,
    domain: "issue",
    action: "waiting",
    kind: "query",
    description: "List active flow rules waiting to start issues.",
    cwdFromShell: true,
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        id: idSchema,
      },
    },
    async handler(rawInput) {
      const flow = deps.getFlow();
      if (!flow) {
        return { enabled: false, rules: [] };
      }
      const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<
        string,
        unknown
      >;
      const cwd = optionalString(input.cwd);
      const rawId = optionalString(input.id);
      let tag: string | undefined;
      if (rawId) {
        if (parseIssueId(rawId)) {
          tag = issueTagForId(rawId);
        } else if (cwd) {
          try {
            const resolved = await deps.source.getIssue({ cwd }, undefined, rawId);
            tag = issueTagForId(resolved.detail.id);
          } catch {
            tag = issueTagForId(rawId);
          }
        } else {
          tag = issueTagForId(rawId);
        }
      }
      const allRules = await flow.list({
        ...(cwd ? { cwd } : {}),
        ...(tag ? { tag } : {}),
        includeFinished: true,
      });
      const rules = selectVisibleWaitingRules(allRules, tag);
      return { enabled: true, rules };
    },
  };

  return [startWhenReadyCommand, waitingCommand];
}
