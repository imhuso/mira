/**
 * Decides whether an unresponsive external autopilot driver must be replaced.
 * Pure: the clock and every fact are passed in.
 */

export const DEFAULT_DRIVER_TAKEOVER_TIMEOUT_MINUTES = 10;

/** Something the current driver (or, when `userOnly`, only the user) has to decide. */
export interface DriverDuty {
  readonly id: string;
  readonly createdAt: number;
  readonly userOnly?: boolean;
}

export interface DriverWatchInput {
  readonly driverId: string;
  readonly enabled: boolean;
  readonly timeoutMs: number;
  readonly now: number;
  /** Start of the current watch: run start, driver switch or Core restart. */
  readonly baselineAt: number;
  readonly lastActivityAt?: number;
  readonly duties: readonly DriverDuty[];
  readonly secretaryAvailable: boolean;
  /** The user was already told about this pending episode. */
  readonly unavailableNotified: boolean;
}

export type DriverWatchDecision =
  | { readonly action: "none" }
  /** The pending episode ended, so a later one may notify again. */
  | { readonly action: "clear_notice" }
  | { readonly action: "takeover"; readonly idleMs: number; readonly dutyCount: number }
  | { readonly action: "notify_unavailable"; readonly idleMs: number; readonly dutyCount: number };

export function decideDriverWatch(input: DriverWatchInput): DriverWatchDecision {
  if (!input.enabled || input.driverId !== "external") return { action: "none" };
  const floor = Math.max(input.baselineAt, input.lastActivityAt ?? 0);
  let dutyCount = 0;
  let idleMs = 0;
  for (const duty of input.duties) {
    if (duty.userOnly) continue;
    dutyCount += 1;
    idleMs = Math.max(idleMs, input.now - Math.max(duty.createdAt, floor));
  }
  if (dutyCount === 0) {
    return { action: input.unavailableNotified ? "clear_notice" : "none" };
  }
  if (idleMs < input.timeoutMs) return { action: "none" };
  if (input.secretaryAvailable) return { action: "takeover", idleMs, dutyCount };
  if (input.unavailableNotified) return { action: "none" };
  return { action: "notify_unavailable", idleMs, dutyCount };
}
