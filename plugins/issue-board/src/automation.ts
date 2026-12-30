import {
  compareIssueStartOrder,
  issuePriorityOf,
  type IssueClaimSnapshot,
  type IssueProvider,
  type IssueScope,
  type IssueSummary,
} from "@mira/issue-api";
import type {
  AutomationSourceContribution,
  AutomationSourceExcludedItem,
  AutomationSourceItem,
} from "@mira/ui-api";
import { z } from "zod";
import {
  claimTargetForIssue,
  reclaimExpiredPlaceholderClaimWithBridge,
  snapshotOfClaim,
} from "./claim-bridge.ts";
import {
  isExpiredClaimTimestamp,
  type InFlightStartTracker,
} from "./claim-reclaim.ts";
import type { ClaimEngine, ClaimRecord, ClaimTarget } from "./claims.ts";
import { ISSUE_BOARD_SOURCE_ID } from "./config.ts";
import { fallbackIssueBoardT, type IssueBoardTranslate } from "./i18n.ts";
import { checkIssuePathOverlap, collectWorktreeChanges, type WorktreeChange } from "./paths.ts";
import type { IssueProviderSource } from "./registry.ts";

export const issueAutomationSourceConfigSchema = z.object({
  provider: z.string().trim().optional().describe("Issue provider id; leave empty to auto-select for this project"),
  labels: z.array(z.string().trim().min(1)).optional().describe("Only process issues carrying these labels"),
});

/** Each check costs several remote requests; run a few at a time. */
const CHECK_CONCURRENCY = 5;

const PASSTHROUGH_START_CHECK_CODES = new Set([
  "parent_issue",
  "blocked_dependency",
  "path_overlap",
  "active_session",
  "branch_or_pr_exists",
]);

function normalizeStartCheckReason(code: string | undefined): string {
  const normalized = code?.trim();
  if (!normalized) return "other";
  if (
    normalized === "pending_review" ||
    normalized === "unauthorized" ||
    normalized === "external_review"
  ) {
    return "external_author";
  }
  if (PASSTHROUGH_START_CHECK_CODES.has(normalized)) {
    return normalized;
  }
  return normalized;
}

type ClaimLike = Pick<
  IssueClaimSnapshot,
  "holder" | "sessionId" | "host" | "tool" | "branch" | "worktree" | "expiresAt"
>;

type CheckOutcome =
  | { readonly kind: "eligible"; readonly item: AutomationSourceItem }
  | { readonly kind: "excluded"; readonly item: AutomationSourceExcludedItem }
  | undefined;

export interface IssueAutomationSourceDeps {
  readonly source: IssueProviderSource;
  readonly claims: ClaimEngine;
  readonly inFlightStarts?: InFlightStartTracker;
  readonly t?: IssueBoardTranslate;
}

export function createIssueAutomationSource(
  deps: IssueAutomationSourceDeps,
): AutomationSourceContribution {
  const t = deps.t ?? fallbackIssueBoardT;
  return {
    id: ISSUE_BOARD_SOURCE_ID,
    get title() {
      return t("automation.title");
    },
    get description() {
      return t("automation.description");
    },
    scope: "project",
    configSchema: issueAutomationSourceConfigSchema,
    async poll({ config, cwd, signal }) {
      if (signal.aborted) {
        throw new Error(t("automation.aborted"));
      }
      const parsedConfig = issueAutomationSourceConfigSchema.parse(config ?? {});
      if (!cwd || !cwd.trim()) {
        return { items: [] };
      }
      const scope: IssueScope = { cwd: cwd.trim() };
      const providerId = parsedConfig.provider?.trim() || undefined;
      const labelFilter = parsedConfig.labels ?? [];
      const configured = providerId ? deps.source.byId(providerId) : undefined;
      const syncTargets = configured ? [configured] : await deps.source.detected(scope);
      // Best effort: an offline provider still serves its cached list.
      await Promise.all(syncTargets.map((provider) => provider.sync?.(scope).catch(() => undefined)));
      const [ready, blocked] = await Promise.all([
        deps.source.listIssues(scope, providerId, { status: "ready" }),
        deps.source.listIssues(scope, providerId, { status: "blocked" }),
      ]);
      const issues = ready.sort(compareIssueStartOrder);

      // Cache provider-wide remote claims (including unreleased expired leases,
      // which block automatic `issue.start` without `--takeover`) so we only query once per provider.
      const providerClaimsCache = new Map<string, Promise<ReadonlyMap<string, IssueClaimSnapshot> | null>>();
      const fetchProviderClaims = async (
        provider: IssueProvider,
      ): Promise<ReadonlyMap<string, IssueClaimSnapshot> | null> => {
        if (!provider.listClaims || provider.capabilities.claim === "none") return null;
        try {
          const listed = await provider.listClaims(scope);
          return listed ? new Map(listed.map((entry) => [entry.key, entry.claim])) : null;
        } catch {
          return null;
        }
      };
      const loadProviderClaims = (
        provider: IssueProvider,
      ): Promise<ReadonlyMap<string, IssueClaimSnapshot> | null> => {
        let cached = providerClaimsCache.get(provider.id);
        if (!cached) {
          cached = fetchProviderClaims(provider);
          providerClaimsCache.set(provider.id, cached);
        }
        return cached;
      };
      let worktreeChanges: Promise<readonly WorktreeChange[]> | undefined;
      const loadChanges = (): Promise<readonly WorktreeChange[]> => {
        worktreeChanges ??= collectWorktreeChanges({ cwd: scope.cwd });
        return worktreeChanges;
      };
      const findOpenBlockers = async (
        issue: IssueSummary,
        provider: IssueProvider,
      ): Promise<Array<{ readonly id: string; readonly title?: string }>> => {
        const blockers: Array<{ readonly id: string; readonly title?: string }> = [];
        for (const blockerId of issue.blockedBy) {
          try {
            const blocker = await deps.source.getIssue(scope, provider.id, blockerId);
            if (blocker.detail.status !== "done") {
              blockers.push({ id: blocker.detail.ref.key, title: blocker.detail.title });
            }
          } catch {
            blockers.push({ id: blockerId });
          }
        }
        return blockers;
      };

      const buildExcluded = (
        issue: IssueSummary,
        resolvedProviderId: string,
        reason: string,
        message: string,
        detail?: Readonly<Record<string, unknown>>,
        action?: {
          readonly kind: "release_claim" | "prune_worktrees";
          readonly command: string;
          readonly params: Readonly<Record<string, unknown>>;
        },
      ): AutomationSourceExcludedItem => {
        const key = issue.ref.key;
        const priority = issuePriorityOf(issue.labels);
        return {
          key: `${resolvedProviderId}:${key}`,
          title: `#${key} ${issue.title}`,
          ...(issue.url ? { url: issue.url } : {}),
          reason,
          message,
          data: {
            issueId: issue.id,
            providerId: resolvedProviderId,
            key,
            title: issue.title,
            labels: [...issue.labels],
            ...(priority ? { priority } : {}),
            ...(detail ? { detail } : {}),
            ...(action ? { action } : {}),
          },
        };
      };

      const buildClaimExcluded = (
        issue: IssueSummary,
        resolvedProviderId: string,
        claim: ClaimLike,
      ): AutomationSourceExcludedItem => {
        const nowMs = deps.claims.getNow().getTime();
        const expired = isExpiredClaimTimestamp(claim.expiresAt, nowMs);
        const holderLabel =
          claim.holder?.trim() || claim.sessionId?.trim() || t("claim.unknownHolder");
        const detail: Record<string, unknown> = {
          expired,
          ...(claim.holder ? { holder: claim.holder } : {}),
          ...(claim.sessionId ? { sessionId: claim.sessionId } : {}),
          ...(claim.host ? { host: claim.host } : {}),
          ...(claim.tool ? { tool: claim.tool } : {}),
          ...(claim.branch ? { branch: claim.branch } : {}),
          ...(claim.worktree ? { worktree: claim.worktree } : {}),
          ...(claim.expiresAt ? { expiresAt: claim.expiresAt } : {}),
        };
        const expiresHint = claim.expiresAt
          ? t("claim.expiresAtSuffix", { expiresAt: claim.expiresAt })
          : "";
        const message = expired
          ? t("claim.expiredNeedsTakeover", { holder: holderLabel, expiresHint })
          : t("claim.activeClaimed", { holder: holderLabel, expiresHint });
        const action = expired
          ? ({
              kind: "release_claim",
              command: "issue.release",
              params: { cwd: scope.cwd, id: issue.id, force: true },
            } as const)
          : undefined;
        return buildExcluded(
          issue,
          resolvedProviderId,
          expired ? "claim_expired" : "unreleased_claim",
          message,
          detail,
          action,
        );
      };

      const targetForSummary = async (
        provider: IssueProvider,
        issue: IssueSummary,
        resolvedProviderId: string,
      ): Promise<ClaimTarget> => {
        const claimRef = provider.claimRef?.(issue.ref.key);
        let mechanism = provider.capabilities.claim;
        if (provider.claimMechanism) {
          try {
            mechanism = (await provider.claimMechanism(scope, issue.ref.key)) ?? mechanism;
          } catch {
            // Fall back to declared static capability.
          }
        }
        return {
          issueId: issue.id,
          providerId: resolvedProviderId,
          key: issue.ref.key,
          cwd: scope.cwd,
          mechanism,
          ...(claimRef ? { refKey: claimRef.refKey, refName: claimRef.refName } : {}),
        };
      };

      const tryReclaimOrExclude = async (
        issue: IssueSummary,
        provider: IssueProvider,
        resolvedProviderId: string,
        rawClaim: IssueClaimSnapshot,
        existingTarget?: ClaimTarget,
      ): Promise<CheckOutcome | undefined> => {
        const target =
          existingTarget ?? (await targetForSummary(provider, issue, resolvedProviderId));
        const isInFlight =
          deps.inFlightStarts?.isInFlight(issue.id, rawClaim.sessionId) === true;
        const reclaimed = await reclaimExpiredPlaceholderClaimWithBridge(
          deps.claims,
          provider,
          scope,
          issue.ref.key,
          target,
          rawClaim,
          { isInFlight },
        );
        if (reclaimed.reclaimed) {
          return undefined;
        }
        return {
          kind: "excluded",
          item: buildClaimExcluded(issue, resolvedProviderId, reclaimed.current ?? rawClaim),
        };
      };

      const localClaims: Record<string, ClaimRecord> = await deps.claims
        .loadAll()
        .catch(() => ({}) as Record<string, ClaimRecord>);

      const checkIssue = async (issue: IssueSummary): Promise<CheckOutcome> => {
        if (signal.aborted) {
          throw new Error(t("automation.aborted"));
        }
        if (issue.status !== "ready") {
          return undefined;
        }
        const resolvedProviderId = issue.providerId ?? issue.ref.providerId;
        if (
          labelFilter.length > 0 &&
          !labelFilter.every((label) => issue.labels.includes(label))
        ) {
          const missingLabels = labelFilter.filter((label) => !issue.labels.includes(label));
          return {
            kind: "excluded",
            item: buildExcluded(
              issue,
              resolvedProviderId,
              "label_mismatch",
              t("automation.missingLabels", {
                labels: missingLabels.join(t("common.listSeparator")),
              }),
              { missingLabels, requiredLabels: [...labelFilter] },
            ),
          };
        }
        const provider = deps.source.byId(resolvedProviderId);
        if (!provider) {
          return undefined;
        }

        // 1. Check remote/provider claims first (attempt safe orphan placeholder reclaim before excluding).
        const remoteClaims = await loadProviderClaims(provider);
        if (remoteClaims !== null) {
          const remoteClaim = remoteClaims.get(issue.ref.key);
          if (remoteClaim) {
            const excluded = await tryReclaimOrExclude(
              issue,
              provider,
              resolvedProviderId,
              remoteClaim,
            );
            if (excluded) {
              return excluded;
            }
          }
        } else if (provider.capabilities.claim !== "none") {
          const existingLocal = localClaims[issue.id];
          if (existingLocal) {
            const excluded = await tryReclaimOrExclude(
              issue,
              provider,
              resolvedProviderId,
              snapshotOfClaim(existingLocal),
            );
            if (excluded) {
              return excluded;
            }
            delete localClaims[issue.id];
          }
          const active = await deps.claims
            .getActiveClaim({
              issueId: issue.id,
              providerId: resolvedProviderId,
              key: issue.ref.key,
              cwd: scope.cwd,
              mechanism: provider.capabilities.claim,
            })
            .catch(() => undefined);
          if (active) {
            return {
              kind: "excluded",
              item: buildClaimExcluded(issue, resolvedProviderId, active),
            };
          }
        }
        const openBlockers = await findOpenBlockers(issue, provider);
        if (openBlockers.length > 0) {
          const labels = openBlockers.map((blocker) =>
            blocker.title ? `#${blocker.id} ${blocker.title}` : `#${blocker.id}`,
          );
          return {
            kind: "excluded",
            item: buildExcluded(
              issue,
              resolvedProviderId,
              "blocked_dependency",
              t("automation.openBlockers", {
                labels: labels.join(t("common.listSeparator")),
              }),
              { blockers: openBlockers },
            ),
          };
        }

        // 2. Align candidate selection with provider start prechecks (existing branch/PR,
        // active session, parent issue, external review gate, open blockers, blocking labels).
        let claimsDisabled = false;
        if (provider.checkStart) {
          const checked = await provider
            .checkStart(scope, issue.ref.key, { action: "start", cwd: scope.cwd })
            .catch(() => undefined);
          if (checked && !checked.ok) {
            const reason = normalizeStartCheckReason(checked.code);
            const rawCode = checked.code?.trim();
            const detail = rawCode && rawCode !== reason ? { rawCode } : undefined;
            const item = buildExcluded(
              issue,
              resolvedProviderId,
              reason,
              checked.message || t("automation.startFailed", { key: issue.ref.key }),
              detail,
            );
            return {
              kind: "excluded",
              item: checked.preparePrompt
                ? { ...item, data: { ...item.data, preparePrompt: checked.preparePrompt } }
                : item,
            };
          }
          claimsDisabled = checked?.claimsDisabled === true;
        }

        try {
          const resolved = await deps.source.getIssue(
            scope,
            resolvedProviderId,
            issue.id,
          );
          if (!claimsDisabled && remoteClaims === null && provider.loadClaim) {
            const target = await claimTargetForIssue(provider, scope, resolved.detail);
            const rawLoaded = await provider.loadClaim(scope, issue.ref.key).catch(() => undefined);
            if (rawLoaded) {
              const excluded = await tryReclaimOrExclude(
                issue,
                provider,
                resolvedProviderId,
                rawLoaded,
                target,
              );
              if (excluded) {
                return excluded;
              }
            } else if (rawLoaded === null) {
              await deps.claims.remove(target.issueId).catch(() => undefined);
            }
          }
          if (resolved.detail.body.trim()) {
            const overlap = await checkIssuePathOverlap({
              key: issue.ref.key,
              body: resolved.detail.body,
              cwd: scope.cwd,
              loadChanges,
              t,
            });
            if (!overlap.ok) {
              return {
                kind: "excluded",
                item: buildExcluded(
                  issue,
                  resolvedProviderId,
                  "path_overlap",
                  overlap.message,
                  overlap.conflicts && overlap.conflicts.length > 0
                    ? { conflicts: overlap.conflicts }
                    : undefined,
                ),
              };
            }
          }
        } catch {
          // Body availability is best-effort; the claim check still applies.
        }
        const key = issue.ref.key;
        const priority = issuePriorityOf(issue.labels);
        return {
          kind: "eligible",
          item: {
            key: `${resolvedProviderId}:${key}`,
            title: `#${key} ${issue.title}`,
            ...(issue.url ? { url: issue.url } : {}),
            data: {
              issueId: issue.id,
              providerId: resolvedProviderId,
              key,
              title: issue.title,
              labels: [...issue.labels],
              ...(priority ? { priority } : {}),
              ids: [issue.id],
            },
          },
        };
      };

      const checked = new Array<CheckOutcome>(issues.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < issues.length) {
          const index = next++;
          checked[index] = await checkIssue(issues[index]!);
        }
      };
      await Promise.all(Array.from({ length: CHECK_CONCURRENCY }, worker));
      const items: AutomationSourceItem[] = [];
      const excluded: AutomationSourceExcludedItem[] = [];
      for (const entry of checked) {
        if (!entry) continue;
        if (entry.kind === "eligible") {
          items.push(entry.item);
        } else {
          excluded.push(entry.item);
        }
      }
      // Held by a label: never startable, but the reason must be visible.
      for (const issue of blocked.sort(compareIssueStartOrder)) {
        const { blockingLabel } = issue;
        if (issue.status !== "blocked" || !blockingLabel) continue;
        excluded.push(
          buildExcluded(
            issue,
            issue.providerId ?? issue.ref.providerId,
            "blocking_label",
            t("automation.blockingLabel", { label: blockingLabel }),
            { label: blockingLabel },
          ),
        );
      }
      return {
        items,
        ...(excluded.length > 0 ? { excluded } : {}),
      };
    },
  };
}
