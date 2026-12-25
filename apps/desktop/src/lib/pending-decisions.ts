import type { AskFormRequest } from "../components/stream/AskFormCard.tsx";
import { resolveRootSessionId } from "../store/agent-hub-scope.ts";
import type { ApprovalItem } from "../store/session-store.ts";

export interface PendingAsk extends AskFormRequest {
  readonly createdAt: number;
}

export type PendingDecision = ApprovalItem | PendingAsk;

export function isPendingAsk(decision: PendingDecision): decision is PendingAsk {
  return "askId" in decision;
}

export function pendingDecisionId(decision: PendingDecision): string {
  return isPendingAsk(decision) ? decision.askId : decision.id;
}

function hasSourceAgent(item: ApprovalItem): boolean {
  const detail = item.detail;
  return Boolean(detail && typeof detail === "object" && "sourceAgentName" in detail);
}

/** Approvals first, then asks; oldest first within each. */
export function selectPendingDecisions(params: {
  readonly range: "task" | "others";
  readonly sessionId: string | null;
  readonly approvalsBySession: Readonly<Record<string, readonly ApprovalItem[]>>;
  readonly asks: readonly PendingAsk[];
  readonly sessionsById: Readonly<Record<string, { readonly archived?: boolean } | undefined>>;
  readonly parentOf: (sessionId: string) => string | undefined;
}): PendingDecision[] {
  const { range, approvalsBySession, asks, sessionsById, parentOf } = params;
  const currentRoot = resolveRootSessionId(params.sessionId, parentOf);
  const inRange = (sessionId: string): boolean => {
    const root = resolveRootSessionId(sessionId, parentOf);
    if (sessionsById[sessionId]?.archived || (root && sessionsById[root]?.archived)) return false;
    return (root === currentRoot) === (range === "task");
  };

  // A teammate's approval is held by its own session and forwarded to the parent under the
  // same id: keep one copy, preferring the forwarded one that names the teammate.
  const approvals = new Map<string, ApprovalItem>();
  for (const [sessionId, list] of Object.entries(approvalsBySession)) {
    for (const item of list) {
      if (item.status !== "pending") continue;
      const kept = approvals.get(item.id);
      if (kept && (hasSourceAgent(kept) || !hasSourceAgent(item))) continue;
      if (inRange(sessionId)) approvals.set(item.id, item);
    }
  }
  return [
    ...[...approvals.values()].sort((a, b) => a.timestamp - b.timestamp),
    ...asks.filter((a) => inRange(a.sessionId)).sort((a, b) => a.createdAt - b.createdAt),
  ];
}
