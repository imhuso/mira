import * as os from "node:os";
import type { IssueClaimSnapshot } from "@mira/issue-api";

/** Minimum elapsed time after lease expiry before a local orphan placeholder claim may be reclaimed. */
export const PLACEHOLDER_RECLAIM_GRACE_MS = 30 * 60 * 1000;

export function isPlaceholderClaimSessionId(sessionId: string | undefined): boolean {
  const trimmed = sessionId?.trim() ?? "";
  return trimmed.startsWith("starting-") || trimmed.startsWith("triage-");
}

/**
 * Matches a claim's recorded host against this machine's hostname.
 *
 * Accepts either the full hostname (used by `ClaimEngine`) or the short label before the first dot
 * (used by `github-issues`). Missing or blank hosts never match.
 */
export function isLocalClaimHost(
  claimHost: string | undefined,
  localHostname: string = os.hostname(),
): boolean {
  const claimed = claimHost?.trim() ?? "";
  const localFull = localHostname.trim();
  if (!claimed || !localFull) return false;
  if (claimed === localFull) return true;
  const localShort = localFull.split(".")[0]?.trim() ?? "";
  return Boolean(localShort && claimed === localShort);
}

/**
 * Verifies the lock was produced by Mira.
 * Any non-`mira` tool is rejected; remote `git-ref` locks must explicitly record `tool=mira`.
 */
export function isMiraToolClaim(
  claim: Pick<IssueClaimSnapshot, "tool" | "mode">,
): boolean {
  const tool = claim.tool?.trim();
  if (tool) {
    return tool.toLowerCase() === "mira";
  }
  return claim.mode === "local";
}

export function isExpiredClaimTimestamp(
  expiresAt: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  const raw = expiresAt?.trim();
  if (!raw) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms <= nowMs;
}

/**
 * Strict eligibility check for automatic reclamation of orphaned placeholder claims:
 * 1. `sessionId` starts with `starting-` or `triage-`;
 * 2. `host` explicitly matches this machine (never inferred from `adopt()`);
 * 3. `tool` is Mira (non-Mira or remote locks missing `tool` are rejected);
 * 4. `expiresAt` is a valid timestamp expired by at least 30 minutes;
 * 5. No in-flight start/triage on this machine owns this issue or placeholder session.
 */
export function isEligibleForAutoReclaim(
  claim: Pick<IssueClaimSnapshot, "sessionId" | "host" | "expiresAt" | "tool" | "mode">,
  options: {
    readonly nowMs?: number;
    readonly localHostname?: string;
    readonly isInFlight?: boolean;
  } = {},
): boolean {
  if (options.isInFlight === true) return false;
  if (!isPlaceholderClaimSessionId(claim.sessionId)) return false;
  if (!isLocalClaimHost(claim.host, options.localHostname)) return false;
  if (!isMiraToolClaim(claim)) return false;
  const rawExpires = claim.expiresAt?.trim();
  if (!rawExpires) return false;
  const expiresMs = Date.parse(rawExpires);
  if (!Number.isFinite(expiresMs)) return false;
  const nowMs = options.nowMs ?? Date.now();
  return nowMs - expiresMs >= PLACEHOLDER_RECLAIM_GRACE_MS;
}

/** Tracks in-flight issue start/triage operations in this process so live placeholders are never reclaimed. */
export class InFlightStartTracker {
  private readonly byIssue = new Map<string, Set<string>>();
  private readonly bySession = new Set<string>();

  enter(issueId: string, placeholderSessionId: string): () => void {
    const id = issueId.trim();
    const sid = placeholderSessionId.trim();
    let set = this.byIssue.get(id);
    if (!set) {
      set = new Set<string>();
      this.byIssue.set(id, set);
    }
    set.add(sid);
    this.bySession.add(sid);
    let exited = false;
    return () => {
      if (exited) return;
      exited = true;
      this.bySession.delete(sid);
      const current = this.byIssue.get(id);
      if (current) {
        current.delete(sid);
        if (current.size === 0) {
          this.byIssue.delete(id);
        }
      }
    };
  }

  isInFlight(
    issueId: string,
    claimSessionId: string,
    excludePlaceholderSessionId?: string,
  ): boolean {
    const claimSid = claimSessionId.trim();
    const excluded = excludePlaceholderSessionId?.trim();
    if (claimSid && claimSid !== excluded && this.bySession.has(claimSid)) {
      return true;
    }
    const set = this.byIssue.get(issueId.trim());
    if (!set || set.size === 0) return false;
    if (!excluded) return true;
    for (const sid of set) {
      if (sid !== excluded) return true;
    }
    return false;
  }
}
