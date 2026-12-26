import type { SessionActivity, SessionActivityState } from "@mira/ui-api";

export const SESSION_ASK_REQUEST_TOPIC = "session.ask.request";
export const SESSION_ASK_RESOLVED_TOPIC = "session.ask.resolved";

export type SessionInterruptReason = "user" | "restart" | "system";

export interface SessionActivityDerivationInput {
  readonly status: "idle" | "running" | "error" | "disposed";
  readonly interrupted?: boolean;
  readonly interruptReason?: SessionInterruptReason;
  readonly pendingApprovalsCount: number;
  readonly pendingAsksCount: number;
  readonly activeAgentsCount: number;
  /** Approvals raised by teammates of this session and still waiting for the user. */
  readonly teammateApprovalsCount?: number;
  readonly teammateApprovalDetail?: string;
  readonly runningToolName?: string;
  readonly isStalled?: boolean;
  readonly stallDetail?: string;
  readonly approvalDetail?: string;
  readonly askDetail?: string;
}

export interface DerivedActivityResult {
  readonly state: SessionActivityState;
  readonly detail?: string;
}

/**
 * Pure activity derivation shared by main sessions and child/agent sessions (A1).
 * T3 AgentService reuses this derivation so activity semantics remain identical.
 */
export function deriveSessionActivityState(
  input: SessionActivityDerivationInput,
): DerivedActivityResult {
  if (input.status === "disposed") {
    return { state: "idle" };
  }
  if (input.pendingApprovalsCount > 0) {
    return {
      state: "waiting_approval",
      ...(input.approvalDetail ? { detail: input.approvalDetail } : {}),
    };
  }
  if (input.pendingAsksCount > 0) {
    return {
      state: "waiting_input",
      ...(input.askDetail ? { detail: input.askDetail } : {}),
    };
  }
  if (input.status === "running") {
    if (input.isStalled) {
      return {
        state: "stalled",
        ...(input.stallDetail ? { detail: input.stallDetail } : {}),
      };
    }
    if (input.runningToolName) {
      return {
        state: "tool",
        detail: input.runningToolName,
      };
    }
    return { state: "thinking" };
  }
  if (input.interrupted) {
    return {
      state: "interrupted",
      ...(input.interruptReason === "restart"
        ? { detail: "restart" }
        : input.interruptReason === "user"
          ? { detail: "user" }
          : input.interruptReason === "system"
            ? { detail: "system" }
            : {}),
    };
  }
  // Nothing moves until the user answers, so this is not an ordinary `waiting_agents`.
  if ((input.teammateApprovalsCount ?? 0) > 0) {
    return {
      state: "waiting_approval",
      ...(input.teammateApprovalDetail ? { detail: input.teammateApprovalDetail } : {}),
    };
  }
  if (input.activeAgentsCount > 0) {
    return {
      state: "waiting_agents",
      detail: `${input.activeAgentsCount}`,
    };
  }
  return { state: "idle" };
}

export function transitionSessionActivity(
  prev: SessionActivity | undefined,
  next: DerivedActivityResult,
  now: number,
  touchEventTime = true,
): { readonly activity: SessionActivity; readonly changed: boolean } {
  const sameState = prev !== undefined && prev.state === next.state;
  const sameDetail = prev !== undefined && prev.detail === next.detail;
  const since = sameState ? prev.since : now;
  const lastEventAt = touchEventTime ? now : (prev?.lastEventAt ?? now);
  const activity: SessionActivity = {
    state: next.state,
    since,
    lastEventAt,
    ...(next.detail !== undefined ? { detail: next.detail } : {}),
  };
  return {
    activity,
    changed: !sameState || !sameDetail,
  };
}
