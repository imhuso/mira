import { AppError } from "./errors.ts";

/**
 * True when a pending ask or approval is reserved for the user: asks carry the
 * flag on the view, approvals on their `detail` payload (hard gate).
 */
export function isUserOnlyRequest(record: {
  userOnly?: unknown;
  detail?: unknown;
}): boolean {
  if (record.userOnly === true) return true;
  const detail = record.detail;
  return (
    typeof detail === "object" &&
    detail !== null &&
    "userOnly" in detail &&
    detail.userOnly === true
  );
}

/**
 * For actors that are never the user (secretary tools, child sessions): refuses
 * any decision on a user-only request.
 */
export function assertNotUserOnly(
  kind: "ask" | "approval",
  record: { userOnly?: unknown; detail?: unknown },
): void {
  if (!isUserOnlyRequest(record)) return;
  if (kind === "ask") {
    throw new AppError(
      "ASK_USER_ONLY",
      -32010,
      "This question is reserved for the user; agents cannot answer it.",
    );
  }
  throw new AppError(
    "APPROVAL_USER_ONLY",
    -32010,
    "This approval is reserved for the user; agents cannot decide it.",
  );
}
