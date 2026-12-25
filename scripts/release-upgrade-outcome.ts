export interface DaemonStatusSnapshot {
  readonly version?: string;
  readonly currentVersionId?: string;
  readonly pendingRestart?: boolean;
  /** Version ids present under `~/.mira/core/versions/`. */
  readonly stagedVersionIds?: readonly string[];
}

/** Version ids are `<version>-<commit>`; `0.0.5` must not match `0.0.5-beta.1-<commit>`. */
function isBuildOf(id: string, version: string): boolean {
  return id.startsWith(`${version}-`) && !id.startsWith(`${version}-beta.`);
}

/**
 * Interprets `daemon status` after a non-zero `daemon upgrade` exit in
 * `release:local`: `switched` when Core already points at the target
 * version, `pending` when the target is staged and the cutover waits for idle
 * sessions, otherwise `failed`.
 */
export function classifyUpgradeOutcome(
  status: DaemonStatusSnapshot | undefined,
  targetVersion: string,
): "switched" | "pending" | "failed" {
  if (!status) return "failed";
  // `version` is the queried binary's own version, not what the resident service
  // runs: only the installed `currentVersionId` proves the switch.
  if (status.currentVersionId && isBuildOf(status.currentVersionId, targetVersion)) {
    return "switched";
  }
  // `pendingRestart` alone may belong to an earlier staged version; require the
  // target to be staged too.
  const staged =
    status.stagedVersionIds?.some((id) => isBuildOf(id, targetVersion)) === true;
  return status.pendingRestart === true && staged ? "pending" : "failed";
}
