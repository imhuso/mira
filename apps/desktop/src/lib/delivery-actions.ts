import { getCoreClient } from "../store/session-store.ts";
import type {
  CleanDryRunResult,
  SessionDelivery,
  UnarchiveManyResult,
} from "./delivery.ts";

/** Live delivery check; Core re-inspects git and PR state every call. */
export function getSessionDelivery(sessionId: string): Promise<SessionDelivery> {
  return getCoreClient().dispatch<{ sessionId: string }, SessionDelivery>({
    name: "session.delivery",
    payload: { sessionId },
  });
}

export function continueSessionDelivery(sessionId: string): Promise<unknown> {
  return getCoreClient().dispatch({
    name: "session.delivery.continue",
    payload: { sessionId },
  });
}

/** Dry-run `session.clean`; omit `projectCwd` for the global (all projects) scope. */
export function cleanDryRun(options: {
  readonly projectCwd?: string;
  readonly excludeSessionIds: readonly string[];
  readonly keepRecent: number;
}): Promise<CleanDryRunResult> {
  return getCoreClient().dispatch({
    name: "session.clean",
    payload: {
      ...(options.projectCwd ? { projectCwd: options.projectCwd } : {}),
      mode: "archive",
      dryRun: true,
      keepRecent: options.keepRecent,
      excludeSessionIds: options.excludeSessionIds,
    },
  });
}

/** Batch restore archived sessions (undo of a bulk tidy-up). */
export function unarchiveMany(
  sessionIds: readonly string[],
): Promise<UnarchiveManyResult> {
  return getCoreClient().dispatch<
    { sessionIds: readonly string[] },
    UnarchiveManyResult
  >({
    name: "session.unarchiveMany",
    payload: { sessionIds },
  });
}
