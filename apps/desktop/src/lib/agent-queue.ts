import type { TFunction } from "i18next";
import type { AgentQueueInfo } from "@mira/store-api";
import type { StatusItem } from "@mira/ui-api";

export type { AgentQueueHolder, AgentQueueInfo } from "@mira/store-api";

/**
 * Single source for how a teammate is shown and counted. A teammate whose
 * approval is resolved but still waits for room keeps status `waiting_approval`
 * with `queue` set, so surfaces must not branch on `status` alone.
 */
type PhaseSubject = {
  readonly status?: string | undefined;
  readonly queue?: AgentQueueInfo | undefined;
};

export function displayAgentStatus<S extends string>(agent: {
  readonly status: S;
  readonly queue?: AgentQueueInfo | undefined;
}): S | "queued" {
  return agent.status === "waiting_approval" && agent.queue ? "queued" : agent.status;
}

/** True only while the user still has to approve or reject. */
export function agentNeedsApproval(agent: PhaseSubject): boolean {
  return agent.status === "waiting_approval" && !agent.queue;
}

export interface AgentPhaseCounts {
  readonly running: number;
  readonly waitingApproval: number;
  readonly queued: number;
}

export function countAgentPhases(agents: readonly PhaseSubject[]): AgentPhaseCounts {
  let running = 0;
  let waitingApproval = 0;
  let queued = 0;
  for (const a of agents) {
    if (a.status === "running") running += 1;
    else if (a.status === "queued" || (a.status === "waiting_approval" && a.queue)) queued += 1;
    else if (a.status === "waiting_approval") waitingApproval += 1;
  }
  return { running, waitingApproval, queued };
}

/** "1 running, 1 awaiting approval, 2 queued"; zero parts are omitted. */
export function formatAgentCounts(t: TFunction, counts: AgentPhaseCounts): string {
  const parts: string[] = [];
  if (counts.running > 0) {
    parts.push(t("agentQueue.counts.running", { count: counts.running }));
  }
  if (counts.waitingApproval > 0) {
    parts.push(t("agentQueue.counts.waitingApproval", { count: counts.waitingApproval }));
  }
  if (counts.queued > 0) {
    parts.push(t("agentQueue.counts.queued", { count: counts.queued }));
  }
  return parts.join(t("agentQueue.counts.separator"));
}

export function isCapacityReason(reason: AgentQueueInfo["reason"]): boolean {
  return reason === "global_capacity" || reason === "project_capacity";
}

export function formatQueueReason(t: TFunction, queue: AgentQueueInfo): string {
  if (queue.resuming) return t("agentQueue.reason.resuming");
  if (queue.reason === "waiting_review_target") {
    const names = queue.waitingFor?.map((w) => w.name).join(t("agentQueue.counts.separator"));
    return names
      ? t("agentQueue.reason.reviewTarget", { names })
      : t("agentQueue.reason.reviewTargetUnknown");
  }
  return queue.reason === "project_capacity"
    ? t("agentQueue.reason.projectFull")
    : t("agentQueue.reason.full");
}

export function statusItemAgentCounts(item: StatusItem) {
  return item.agentCounts;
}
