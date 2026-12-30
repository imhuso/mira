import {
  issueId,
  type IssueClaimMirrorInput,
  type IssueClaimSnapshot,
  type IssueClaimWriteResult,
  type IssueProviderClaim,
  type IssueDetail,
  type IssueProvider,
  type IssueScope,
} from "@mira/issue-api";
import type {
  AcquireClaimOptions,
  ClaimEngine,
  ClaimErrorCode,
  ClaimMechanism,
  ClaimRecord,
  ClaimResult,
  ClaimTarget,
  ReleaseClaimOptions,
} from "./claims.ts";
import type { IssueProviderSource } from "./registry.ts";
import { isEligibleForAutoReclaim } from "./claim-reclaim.ts";

export interface BridgedClaimResult extends ClaimResult {
  readonly previousClaim?: ClaimRecord;
  readonly conflictHolder?: ClaimRecord;
  readonly takenOverFrom?: ClaimRecord;
  /** Extra legacy result fields (blockers, subIssues, overlap, ...). */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export async function claimTargetForIssue(
  provider: IssueProvider,
  scope: IssueScope,
  detail: IssueDetail,
): Promise<ClaimTarget> {
  const claimRef = provider.claimRef?.(detail.ref.key);
  let mechanism = provider.capabilities.claim;
  if (provider.claimMechanism) {
    try {
      mechanism =
        (await provider.claimMechanism(scope, detail.ref.key)) ?? mechanism;
    } catch {
      // Fall back to the declared static capability.
    }
  }
  return {
    issueId: detail.id,
    providerId: detail.ref.providerId,
    key: detail.ref.key,
    cwd: scope.cwd,
    mechanism,
    ...(claimRef ? { refKey: claimRef.refKey, refName: claimRef.refName } : {}),
  };
}

export function snapshotOfClaim(claim: ClaimRecord): IssueClaimSnapshot {
  return {
    ownerToken: claim.ownerToken,
    sessionId: claim.sessionId,
    holder: claim.holder,
    ...(claim.host ? { host: claim.host } : {}),
    mode: claim.mode,
    acquiredAt: claim.acquiredAt,
    ...(claim.since ? { since: claim.since } : {}),
    expiresAt: claim.expiresAt,
    ...(claim.worktree ? { worktree: claim.worktree } : {}),
    ...(claim.branch ? { branch: claim.branch } : {}),
    ...(claim.paths && claim.paths.length > 0 ? { paths: [...claim.paths] } : {}),
    ...(claim.takeoverFrom ? { takeoverFrom: claim.takeoverFrom } : {}),
    ...(claim.kind ? { kind: claim.kind } : {}),
    ...(claim.commitSha ? { commitSha: claim.commitSha } : {}),
    ...(claim.objectType ? { objectType: claim.objectType } : {}),
    ...(claim.tool ? { tool: claim.tool } : {}),
  };
}

function claimErrorCodeOf(code: string | undefined): ClaimErrorCode | undefined {
  if (!code) {
    return undefined;
  }
  if (code === "REMOTE_ERROR" || code === "remote_error") {
    return "claim_error";
  }
  return code.toLowerCase() as ClaimErrorCode;
}

function recordFromSnapshot(
  target: ClaimTarget,
  snapshot: IssueClaimSnapshot,
): ClaimRecord {
  const refKey = target.refKey ?? claimRefKeyFor(target);
  const refName = target.refName ?? `refs/claims/${refKey}`;
  return {
    issueId: target.issueId,
    providerId: target.providerId,
    key: target.key,
    refKey,
    refName,
    mode:
      snapshot.mode === "git-ref" && target.mechanism === "git-ref"
        ? "git-ref"
        : "local",
    ownerToken: snapshot.ownerToken,
    sessionId: snapshot.sessionId,
    holder: snapshot.holder,
    host: snapshot.host ?? "",
    acquiredAt: snapshot.acquiredAt,
    ...(snapshot.since ? { since: snapshot.since } : {}),
    expiresAt: snapshot.expiresAt ?? "9999-12-31T23:59:59.999Z",
    ...(snapshot.worktree ? { worktree: snapshot.worktree } : {}),
    ...(snapshot.branch ? { branch: snapshot.branch } : {}),
    ...(snapshot.paths && snapshot.paths.length > 0 ? { paths: [...snapshot.paths] } : {}),
    ...(snapshot.takeoverFrom ? { takeoverFrom: snapshot.takeoverFrom } : {}),
    ...(snapshot.kind ? { kind: snapshot.kind } : {}),
    ...(snapshot.commitSha ? { commitSha: snapshot.commitSha } : {}),
    ...(snapshot.objectType ? { objectType: snapshot.objectType } : {}),
    ...(snapshot.tool ? { tool: snapshot.tool } : {}),
  };
}

function claimRefKeyFor(target: ClaimTarget): string {
  const key = target.key.includes("#")
    ? target.key.slice(target.key.indexOf("#") + 1)
    : target.key;
  return `${target.providerId}-${key}`;
}

function fallbackMode(target: ClaimTarget, existing?: ClaimRecord): ClaimMechanism {
  if (existing) {
    return existing.mode;
  }
  if (target.mechanism === "git-ref") {
    return "git-ref";
  }
  return target.mechanism === "none" ? "none" : "local";
}

export async function adoptProviderClaim(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
): Promise<ClaimRecord | undefined> {
  if (!provider.loadClaim || provider.capabilities.claim === "none") {
    return undefined;
  }
  let snapshot: IssueClaimSnapshot | null | undefined;
  try {
    snapshot = await provider.loadClaim(scope, key);
  } catch {
    return undefined;
  }
  if (snapshot === null) {
    await claims.remove(target.issueId).catch(() => undefined);
    return undefined;
  }
  if (snapshot === undefined) {
    return undefined;
  }
  return claims.adopt(target, snapshot).catch(() => undefined);
}

async function mirrorProviderClaim(
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  input: IssueClaimMirrorInput,
): Promise<void> {
  if (!provider.mirrorClaim) {
    return;
  }
  try {
    await provider.mirrorClaim(scope, key, input);
  } catch {
    // The shared claim store remains authoritative; mirroring is best-effort.
  }
}

export async function getActiveClaimWithBridge(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
): Promise<ClaimRecord | undefined> {
  await adoptProviderClaim(claims, provider, scope, key, target);
  return claims.getActiveClaim(target);
}

export interface BridgedAcquireOptions extends AcquireClaimOptions {
  readonly fromToken?: string;
  readonly ignoreBlocked?: string;
  readonly ignoreParent?: string;
  readonly allowOverlap?: string;
}

export async function acquireClaimWithBridge(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
  options: BridgedAcquireOptions = {},
): Promise<BridgedClaimResult> {
  await adoptProviderClaim(claims, provider, scope, key, target);
  const records = await claims.loadAll();
  const existing = records[target.issueId];
  if (provider.writeClaim) {
    let written: IssueClaimWriteResult;
    try {
      written = await provider.writeClaim(scope, key, {
        action: options.handover === true ? "handover" : "acquire",
        cwd: scope.cwd,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.holder ? { holder: options.holder } : {}),
        ...(options.worktree ? { worktree: options.worktree } : {}),
        ...(options.branch ? { branch: options.branch } : {}),
        ...(options.paths && options.paths.length > 0 ? { paths: options.paths } : {}),
        ...(options.takeover === true ? { takeover: true } : {}),
        ...(options.force === true ? { force: true } : {}),
        ...(options.fromToken ? { fromToken: options.fromToken } : {}),
        ...(options.ignoreBlocked ? { ignoreBlocked: options.ignoreBlocked } : {}),
        ...(options.ignoreParent ? { ignoreParent: options.ignoreParent } : {}),
        ...(options.allowOverlap ? { allowOverlap: options.allowOverlap } : {}),
        ...(options.kind ? { kind: options.kind } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        mode: fallbackMode(target, existing),
        code: "claim_error",
        message: err instanceof Error ? err.message : String(err),
        ...(existing ? { previousClaim: existing } : {}),
      };
    }
    const claim = written.claim
      ? recordFromSnapshot(target, written.claim)
      : undefined;
    if (written.ok && written.claim) {
      await claims.adopt(target, written.claim).catch(() => undefined);
    }
    return {
      ok: written.ok,
      mode: claim?.mode ?? existing?.mode ?? fallbackMode(target),
      message: written.message,
      ...(written.code ? { code: claimErrorCodeOf(written.code) } : {}),
      ...(claim ? { claim } : {}),
      ...(written.previousClaim
        ? { previousClaim: recordFromSnapshot(target, written.previousClaim) }
        : existing
          ? { previousClaim: existing }
          : {}),
      ...(written.conflictHolder
        ? { conflictHolder: recordFromSnapshot(target, written.conflictHolder) }
        : {}),
      ...(written.takenOverFrom
        ? { takenOverFrom: recordFromSnapshot(target, written.takenOverFrom) }
        : {}),
      ...(written.extra ? { extra: written.extra } : {}),
    };
  }
  if (options.handover === true) {
    if (!existing) {
      return {
        ok: false,
        mode: fallbackMode(target),
        code: "not_claimed",
        message: "Issue is not currently claimed.",
      };
    }
    if (
      options.fromToken &&
      existing.ownerToken !== options.fromToken &&
      options.force !== true
    ) {
      return {
        ok: false,
        mode: existing.mode,
        code: "not_owner",
        message: "Claim token mismatch; cannot hand over this claim.",
        claim: existing,
      };
    }
  } else if (
    existing &&
    !claims.isActive(existing) &&
    options.takeover !== true &&
    options.force !== true
  ) {
    const holderLabel = existing.holder?.trim() || existing.sessionId?.trim() || "unknown holder";
    const expiresHint = existing.expiresAt ? `, expired at: ${existing.expiresAt}` : "";
    return {
      ok: false,
      mode: existing.mode,
      code: "lease_expired",
      message: `Claim has expired and requires manual takeover (holder: ${holderLabel}${expiresHint}).`,
      claim: existing,
    };
  }
  const result = await claims.acquire(target, {
    ...options,
    ...(options.handover === true ? { handover: true } : {}),
  });
  if (result.ok && result.claim && target.mechanism !== "none") {
    const previous = existing ? snapshotOfClaim(existing) : undefined;
    await mirrorProviderClaim(provider, scope, key, {
      action: options.handover === true ? "handover" : "acquire",
      claim: snapshotOfClaim(result.claim),
      ...(previous ? { previous } : {}),
    });
  }
  return {
    ...result,
    ...(existing ? { previousClaim: existing } : {}),
  };
}

export async function releaseClaimWithBridge(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
  options: ReleaseClaimOptions = {},
): Promise<BridgedClaimResult> {
  await adoptProviderClaim(claims, provider, scope, key, target);
  const records = await claims.loadAll();
  const existing = records[target.issueId];
  if (provider.writeClaim) {
    let written: IssueClaimWriteResult;
    try {
      written = await provider.writeClaim(scope, key, {
        action: "release",
        cwd: scope.cwd,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.ownerToken ? { ownerToken: options.ownerToken } : {}),
        ...(options.force === true ? { force: true } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        mode: existing?.mode ?? fallbackMode(target),
        code: "claim_error",
        message: err instanceof Error ? err.message : String(err),
        ...(existing ? { previousClaim: existing } : {}),
      };
    }
    if (written.ok) {
      await claims.remove(target.issueId).catch(() => undefined);
    }
    const conflict = written.conflictHolder ?? written.claim;
    return {
      ok: written.ok,
      mode: existing?.mode ?? conflict?.mode ??
        (conflict
          ? conflict.mode === "git-ref"
            ? "git-ref"
            : "local"
          : fallbackMode(target)),
      message: written.message,
      ...(written.code ? { code: claimErrorCodeOf(written.code) } : {}),
      ...(!written.ok && conflict
        ? { conflictHolder: recordFromSnapshot(target, conflict) }
        : {}),
      ...(existing ? { previousClaim: existing } : {}),
      ...(written.extra ? { extra: written.extra } : {}),
    };
  }
  const result = await claims.release(target, options);
  if (result.ok && existing && target.mechanism !== "none") {
    await mirrorProviderClaim(provider, scope, key, {
      action: "release",
      previous: snapshotOfClaim(existing),
    });
  }
  return {
    ...result,
    ...(existing ? { previousClaim: existing } : {}),
  };
}

export interface ReclaimAttemptResult {
  readonly reclaimed: boolean;
  readonly attempted: boolean;
  readonly current?: IssueClaimSnapshot;
}

export type RawClaimInspectionResult =
  | { readonly ok: true; readonly claim: IssueClaimSnapshot | null }
  | { readonly ok: false; readonly message: string };

/**
 * Reads the raw claim snapshot without `adopt()` defaulting fields and distinguishes
 * "confirmed absent" (`ok: true, claim: null`) from "failed to read" (`ok: false`).
 */
export async function inspectRawClaimSnapshot(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
): Promise<RawClaimInspectionResult> {
  if (target.mechanism === "none") {
    return { ok: true, claim: null };
  }
  if (provider.loadClaim) {
    try {
      const snap = await provider.loadClaim(scope, key);
      if (snap === null) {
        return { ok: true, claim: null };
      }
      if (snap !== undefined) {
        return { ok: true, claim: snap };
      }
      if (provider.writeClaim) {
        return { ok: false, message: "Unable to read current remote claim lock state." };
      }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
  try {
    const records = await claims.loadAll();
    const local = records[target.issueId];
    return { ok: true, claim: local ? snapshotOfClaim(local) : null };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Loads the raw claim snapshot directly without `adopt()` filling in defaults (such as host),
 * so orphan reclaim eligibility checks observe the real recorded fields.
 */
export async function loadRawClaimSnapshot(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
): Promise<IssueClaimSnapshot | undefined> {
  const inspected = await inspectRawClaimSnapshot(claims, provider, scope, key, target);
  if (!inspected.ok || !inspected.claim) {
    return undefined;
  }
  return inspected.claim;
}

/**
 * Attempts compare-and-delete reclamation of an orphaned local placeholder claim.
 * Never mutates locks that are active, under 30m past expiry, owned by another host/tool/real
 * session, or owned by an in-flight start on this machine.
 */
export async function reclaimExpiredPlaceholderClaimWithBridge(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
  rawSnapshot: IssueClaimSnapshot,
  options: {
    readonly isInFlight?: boolean;
    readonly nowMs?: number;
    readonly localHostname?: string;
  } = {},
): Promise<ReclaimAttemptResult> {
  if (target.mechanism === "none") {
    return { reclaimed: false, attempted: false, current: rawSnapshot };
  }
  const eligible = isEligibleForAutoReclaim(rawSnapshot, {
    nowMs: options.nowMs ?? claims.getNow().getTime(),
    localHostname: options.localHostname ?? claims.getHostname(),
    isInFlight: options.isInFlight,
  });
  if (!eligible) {
    return { reclaimed: false, attempted: false, current: rawSnapshot };
  }

  if (provider.writeClaim) {
    let written: IssueClaimWriteResult;
    try {
      written = await provider.writeClaim(scope, key, {
        action: "release",
        cwd: scope.cwd,
        compareAndDelete: true,
        expectedOwnerToken: rawSnapshot.ownerToken,
        expectedSessionId: rawSnapshot.sessionId,
        ...(rawSnapshot.commitSha ? { expectedCommitSha: rawSnapshot.commitSha } : {}),
        ...(rawSnapshot.expiresAt ? { expectedExpiresAt: rawSnapshot.expiresAt } : {}),
      });
    } catch {
      return { reclaimed: false, attempted: true, current: rawSnapshot };
    }
    if (written.ok) {
      await claims.remove(target.issueId).catch(() => undefined);
      return { reclaimed: true, attempted: true };
    }
    const latest = written.conflictHolder ?? written.claim ?? rawSnapshot;
    if (written.conflictHolder) {
      await claims.adopt(target, written.conflictHolder).catch(() => undefined);
    }
    return { reclaimed: false, attempted: true, current: latest };
  }

  const res = await claims.compareAndDelete(target, {
    ownerToken: rawSnapshot.ownerToken,
    sessionId: rawSnapshot.sessionId,
    ...(rawSnapshot.commitSha ? { commitSha: rawSnapshot.commitSha } : {}),
    ...(rawSnapshot.expiresAt ? { expiresAt: rawSnapshot.expiresAt } : {}),
  });
  if (res.ok) {
    await mirrorProviderClaim(provider, scope, key, {
      action: "release",
      previous: rawSnapshot,
    });
    return { reclaimed: true, attempted: true };
  }
  return {
    reclaimed: false,
    attempted: true,
    current: res.claim ? snapshotOfClaim(res.claim) : rawSnapshot,
  };
}

export async function bindSessionWithBridge(
  claims: ClaimEngine,
  provider: IssueProvider,
  scope: IssueScope,
  key: string,
  target: ClaimTarget,
  sessionId: string,
  expectedClaim?: Pick<
    ClaimRecord,
    "ownerToken" | "sessionId" | "commitSha" | "worktree" | "branch" | "paths" | "kind"
  >,
): Promise<BridgedClaimResult> {
  if (target.mechanism === "none") {
    return { ok: true, mode: "none", message: "This issue source does not require claims." };
  }
  const records = await claims.loadAll();
  const localExisting = records[target.issueId];
  const expected = expectedClaim ?? localExisting;
  if (!expected) {
    return {
      ok: false,
      mode: fallbackMode(target),
      code: "not_claimed",
      message: "Placeholder claim lock no longer exists; cannot bind session.",
    };
  }

  if (provider.writeClaim) {
    let written: IssueClaimWriteResult | undefined;
    let writeErr: unknown;
    try {
      written = await provider.writeClaim(scope, key, {
        action: "bind",
        cwd: scope.cwd,
        sessionId: expected.sessionId,
        targetSessionId: sessionId,
        ownerToken: expected.ownerToken,
        fromToken: expected.ownerToken,
        expectedOwnerToken: expected.ownerToken,
        expectedSessionId: expected.sessionId,
        ...(expected.commitSha ? { expectedCommitSha: expected.commitSha } : {}),
        ...(expected.worktree ? { worktree: expected.worktree } : {}),
        ...(expected.branch ? { branch: expected.branch } : {}),
        ...(expected.paths && expected.paths.length > 0
          ? { paths: expected.paths }
          : {}),
        ...(expected.kind ? { kind: expected.kind } : {}),
      });
    } catch (err) {
      writeErr = err;
    }

    if (written?.ok) {
      const boundClaim = written.claim
        ? recordFromSnapshot(target, written.claim)
        : undefined;
      if (written.claim) {
        await claims.adopt(target, written.claim).catch(() => undefined);
      }
      return {
        ok: true,
        mode: boundClaim?.mode ?? fallbackMode(target, localExisting),
        message: written.message,
        ...(boundClaim ? { claim: boundClaim } : {}),
      };
    }

    // Confirm whether the remote write actually succeeded despite a lost response.
    if (provider.loadClaim) {
      try {
        const reloaded = await provider.loadClaim(scope, key);
        if (reloaded && reloaded.sessionId === sessionId) {
          await claims.adopt(target, reloaded).catch(() => undefined);
          const synced = recordFromSnapshot(target, reloaded);
          return {
            ok: true,
            mode: synced.mode,
            message: "Confirmed claim lock bound to target session.",
            claim: synced,
          };
        }
        if (reloaded) {
          return {
            ok: false,
            mode: fallbackMode(target, localExisting),
            code:
              claimErrorCodeOf(written?.code) ??
              (reloaded.ownerToken !== expected.ownerToken ||
              reloaded.sessionId !== expected.sessionId
                ? "not_owner"
                : "claim_error"),
            message:
              written?.message ??
              (writeErr instanceof Error ? writeErr.message : "Failed to bind claim lock."),
            conflictHolder: recordFromSnapshot(target, reloaded),
          };
        }
      } catch {
        // Ignore reload error and fall through to reporting the original failure.
      }
    }

    return {
      ok: false,
      mode: fallbackMode(target, localExisting),
      code: claimErrorCodeOf(written?.code) ?? "claim_error",
      message:
        written?.message ??
        (writeErr instanceof Error ? writeErr.message : String(writeErr ?? "Failed to bind claim lock.")),
      ...(written?.conflictHolder
        ? { conflictHolder: recordFromSnapshot(target, written.conflictHolder) }
        : {}),
    };
  }

  const bound = await claims.bindSession(target, target.issueId, sessionId, {
    ownerToken: expected.ownerToken,
    sessionId: expected.sessionId,
    ...(expected.commitSha ? { commitSha: expected.commitSha } : {}),
  });
  if (!bound.ok) {
    return {
      ...bound,
      ...(bound.claim ? { conflictHolder: bound.claim } : {}),
    };
  }
  if (bound.claim && provider.mirrorClaim) {
    await mirrorProviderClaim(provider, scope, key, {
      action: "bind",
      claim: snapshotOfClaim(bound.claim),
    });
  }
  return bound;
}

/** Pulls every provider-held claim into the shared store and returns active claims. */
export async function listClaimsWithBridge(
  source: IssueProviderSource,
  claims: ClaimEngine,
  scope: IssueScope,
): Promise<ClaimRecord[]> {
  for (const provider of source.all()) {
    if (!provider.listClaims || provider.capabilities.claim === "none") {
      continue;
    }
    let items: readonly IssueProviderClaim[] | undefined;
    try {
      items = await provider.listClaims(scope);
    } catch {
      continue;
    }
    for (const item of items ?? []) {
      const claimRef = provider.claimRef?.(item.key);
      const mode: ClaimMechanism =
        item.claim.mode === "git-ref" && provider.capabilities.claim === "git-ref"
          ? "git-ref"
          : "local";
      const target: ClaimTarget = {
        issueId: issueId({ providerId: provider.id, key: item.key }),
        providerId: provider.id,
        key: item.key,
        cwd: scope.cwd,
        mechanism: mode,
        ...(claimRef ? { refKey: claimRef.refKey, refName: claimRef.refName } : {}),
      };
      await claims.adopt(target, item.claim).catch(() => undefined);
    }
  }
  return claims.listActive();
}
