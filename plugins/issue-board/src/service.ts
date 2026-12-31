import {
  ISSUE_BOARD_SERVICE_ID,
  type IssueClaimSnapshot,
  type IssueDetail,
  type IssueProvider,
  type IssueScope,
} from "@mira/issue-api";
import type { ClaimEngine, ClaimRecord, ClaimResult, ClaimTarget } from "./claims.ts";
import {
  acquireClaimWithBridge,
  claimTargetForIssue,
  getActiveClaimWithBridge,
  listClaimsWithBridge,
  releaseClaimWithBridge,
  type BridgedClaimResult,
} from "./claim-bridge.ts";
import { checkIssuePathOverlap } from "./paths.ts";
import { fallbackIssueBoardT, type IssueBoardTranslate } from "./i18n.ts";
import type { IssueProviderSource } from "./registry.ts";
import type {
  IssueStartInput,
  IssueStartResult,
  IssueTriageInput,
} from "./start.ts";

export const ISSUE_BOARD_SERVICE = ISSUE_BOARD_SERVICE_ID;

export interface IssueBoardMirrorClaimInput {
  readonly issueId: string;
  readonly providerId: string;
  readonly key: string;
  readonly refKey?: string;
  readonly refName?: string;
  readonly cwd?: string;
  readonly claim?: IssueClaimSnapshot;
  readonly remove?: boolean;
}

export interface IssueBoardService {
  start(input: IssueStartInput): Promise<IssueStartResult>;
  triage(input: IssueTriageInput): Promise<IssueStartResult>;
  claim(input: IssueBoardClaimInput): Promise<IssueBoardClaimResult>;
  release(input: IssueBoardReleaseInput): Promise<BridgedClaimResult>;
  getClaim(input: IssueBoardClaimLookupInput): Promise<ClaimRecord | undefined>;
  listClaims(input: IssueBoardClaimListInput): Promise<ClaimRecord[]>;
  mirrorProviderClaim(input: IssueBoardMirrorClaimInput): Promise<void>;
}

export interface IssueBoardClaimLookupInput {
  readonly cwd: string;
  readonly id: string;
  readonly provider?: string;
}

export interface IssueBoardClaimListInput {
  readonly cwd: string;
  readonly provider?: string;
}

export interface IssueBoardClaimInput {
  readonly cwd: string;
  readonly id: string;
  readonly provider?: string;
  readonly sessionId: string;
  readonly paths?: readonly string[];
  readonly worktree?: string;
  readonly branch?: string;
  readonly takeover?: boolean;
  readonly force?: boolean;
  readonly handover?: boolean;
  readonly fromToken?: string;
  readonly ignoreBlocked?: boolean | string;
  readonly ignoreParent?: boolean | string;
  readonly allowOverlap?: string;
  readonly kind?: "work" | "triage";
}

export interface IssueBoardClaimResult {
  readonly ok: boolean;
  readonly message: string;
  readonly claim?: ClaimRecord;
  readonly previousClaim?: ClaimRecord;
  readonly conflictHolder?: ClaimRecord;
  readonly takenOverFrom?: ClaimRecord;
  readonly extra?: Readonly<Record<string, unknown>>;
  readonly mode?: ClaimResult["mode"];
  readonly code?: string;
  readonly detail?: IssueDetail;
}

export interface IssueBoardReleaseInput {
  readonly cwd: string;
  readonly id: string;
  readonly provider?: string;
  readonly sessionId?: string;
  readonly token?: string;
  readonly force?: boolean;
}

export interface IssueBoardServiceDeps {
  readonly source: IssueProviderSource;
  readonly claims: ClaimEngine;
  readonly holderName: () => string;
  readonly resolveSessionId?: (sessionId: string) => string;
  readonly reportWorktree?: (sessionId: string, worktreePath: string) => Promise<void>;
  readonly start: (input: IssueStartInput) => Promise<IssueStartResult>;
  readonly triage: (input: IssueTriageInput) => Promise<IssueStartResult>;
  readonly t?: IssueBoardTranslate;
}

async function resolveDetail(
  deps: IssueBoardServiceDeps,
  cwd: string,
  id: string,
  providerId?: string,
): Promise<{
  readonly provider: IssueProvider;
  readonly scope: IssueScope;
  readonly detail: IssueDetail;
}> {
  return deps.source.getIssue({ cwd }, providerId, id);
}

export function createIssueBoardService(
  deps: IssueBoardServiceDeps,
): IssueBoardService {
  const t = deps.t ?? fallbackIssueBoardT;
  return {
    start: deps.start,
    triage: deps.triage,
    async claim(input): Promise<IssueBoardClaimResult> {
      const resolved = await resolveDetail(deps, input.cwd, input.id, input.provider);
      const { provider, scope, detail } = resolved;
      const target = await claimTargetForIssue(provider, scope, detail);
      const sessionId = deps.resolveSessionId
        ? deps.resolveSessionId(input.sessionId)
        : input.sessionId;
      if (
        !input.handover &&
        !input.force &&
        !input.allowOverlap &&
        input.kind !== "triage"
      ) {
        const overlap = await checkIssuePathOverlap({
          key: detail.ref.key,
          body: detail.body,
          cwd: scope.cwd,
          ...(input.paths ? { explicitPaths: input.paths } : {}),
          ...(input.worktree ? { excludeWorktree: input.worktree } : {}),
          t,
        });
        if (!overlap.ok) {
          return {
            ok: false,
            message: overlap.message,
            code: overlap.code,
            detail,
          };
        }
      }
      if (!input.handover && !provider.writeClaim && provider.checkStart) {
        const checked = await provider
          .checkStart(scope, detail.ref.key, {
            action: "claim",
            cwd: scope.cwd,
            sessionId,
            ...(input.ignoreBlocked ? { ignoreBlocked: true } : {}),
            ...(input.ignoreParent ? { ignoreParent: true } : {}),
            ...(input.force ? { forceClaim: true } : {}),
            ...(input.takeover ? { takeover: true } : {}),
            ...(input.paths ? { paths: input.paths } : {}),
            ...(input.allowOverlap ? { allowOverlap: input.allowOverlap } : {}),
          })
          .catch(() => undefined);
        if (checked && !checked.ok) {
          return {
            ok: false,
            message: checked.message ?? t("error.claimCheckFailed", { key: detail.ref.key }),
            ...(checked.code ? { code: checked.code } : {}),
            detail,
          };
        }
      }
      const result = await acquireClaimWithBridge(
        deps.claims,
        provider,
        scope,
        detail.ref.key,
        target,
        {
          sessionId,
          holder: deps.holderName(),
          ...(input.handover === true ? { handover: true } : {}),
          ...(input.fromToken ? { fromToken: input.fromToken } : {}),
          ...(input.takeover === true ? { takeover: true } : {}),
          ...(input.force === true ? { force: true } : {}),
          ...(input.worktree ? { worktree: input.worktree } : {}),
          ...(input.branch ? { branch: input.branch } : {}),
          ...(input.paths ? { paths: input.paths } : {}),
          ...(input.ignoreBlocked
            ? {
                ignoreBlocked:
                  typeof input.ignoreBlocked === "string"
                    ? input.ignoreBlocked
                    : "skip",
              }
            : {}),
          ...(input.ignoreParent
            ? {
                ignoreParent:
                  typeof input.ignoreParent === "string"
                    ? input.ignoreParent
                    : "skip",
              }
            : {}),
          ...(input.allowOverlap ? { allowOverlap: input.allowOverlap } : {}),
          leaseMinutes: provider.claimLeaseMinutes?.(input.kind ?? "work"),
          kind: input.kind ?? "work",
        },
      );
      if (
        result.ok &&
        result.claim &&
        !input.handover &&
        !provider.writeClaim &&
        provider.capabilities.edit
      ) {
        await provider
          .update?.(scope, detail.ref.key, { assignee: deps.holderName() })
          .catch(() => undefined);
      }
      if (result.ok && input.worktree && input.kind !== "triage") {
        await deps.reportWorktree?.(sessionId, input.worktree).catch(() => undefined);
      }
      return {
        ...result,
        detail,
      };
    },
    async release(input): Promise<BridgedClaimResult> {
      const resolved = await resolveDetail(deps, input.cwd, input.id, input.provider);
      const target = await claimTargetForIssue(
        resolved.provider,
        resolved.scope,
        resolved.detail,
      );
      const sessionId = input.sessionId
        ? deps.resolveSessionId
          ? deps.resolveSessionId(input.sessionId)
          : input.sessionId
        : undefined;
      return releaseClaimWithBridge(
        deps.claims,
        resolved.provider,
        resolved.scope,
        resolved.detail.ref.key,
        target,
        {
          ...(sessionId ? { sessionId } : {}),
          ...(input.token ? { ownerToken: input.token } : {}),
          ...(input.force === true ? { force: true } : {}),
        },
      );
    },
    async getClaim(input): Promise<ClaimRecord | undefined> {
      const resolved = await resolveDetail(deps, input.cwd, input.id, input.provider);
      const target = await claimTargetForIssue(
        resolved.provider,
        resolved.scope,
        resolved.detail,
      );
      return getActiveClaimWithBridge(
        deps.claims,
        resolved.provider,
        resolved.scope,
        resolved.detail.ref.key,
        target,
      );
    },
    async listClaims(input): Promise<ClaimRecord[]> {
      const active = await listClaimsWithBridge(deps.source, deps.claims, {
        cwd: input.cwd,
      });
      return input.provider
        ? active.filter((claim) => claim.providerId === input.provider)
        : active;
    },
    async mirrorProviderClaim(input): Promise<void> {
      if (input.remove) {
        await deps.claims.remove(input.issueId);
        return;
      }
      if (!input.claim) {
        return;
      }
      const mechanism =
        input.claim.mode === "git-ref"
          ? "git-ref"
          : "local";
      const target: ClaimTarget = {
        issueId: input.issueId,
        providerId: input.providerId,
        key: input.key,
        cwd: input.cwd ?? "",
        mechanism,
        ...(input.refKey ? { refKey: input.refKey } : {}),
        ...(input.refName ? { refName: input.refName } : {}),
      };
      await deps.claims.adopt(target, input.claim);
    },
  };
}
