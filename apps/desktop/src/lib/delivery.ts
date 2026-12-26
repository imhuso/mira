import type {
  SessionDeliveryRequirement,
  SessionDeliveryState,
  SessionDeliveryStatus,
  SessionPendingWork,
} from "@mira/ui-api";
import type { TFunction } from "i18next";
import { RpcError } from "./core-client.ts";

export type SessionDelivery = SessionDeliveryStatus;
export type DeliveryState = SessionDeliveryState;
export type DeliveryRequirement = SessionDeliveryRequirement;

export interface SkippedUndelivered {
  readonly sessionId: string;
  readonly title: string;
  readonly state: DeliveryState;
  readonly reasons: readonly string[];
}

export interface CleanSessionGroups {
  readonly archivable: readonly string[];
  readonly needsWrapUp: readonly string[];
  readonly undetermined: readonly string[];
  /** Root sessions taken over by a newer session on the same issue (optional for older Cores). */
  readonly superseded?: readonly string[];
  /** Root sessions whose open PR has no active session following up (optional for older Cores). */
  readonly orphanedPrs?: readonly string[];
  /** Root sessions with open todos or a pending reminder (optional for older Cores). */
  readonly pendingWork?: readonly string[];
}

export interface CleanDryRunResult {
  readonly cleanedCount: number;
  readonly sessionIds: readonly string[];
  readonly skippedUndelivered: readonly SkippedUndelivered[];
  readonly groups: CleanSessionGroups;
}

export interface UnarchiveManyResult {
  readonly ok: boolean;
  readonly restoredCount: number;
  readonly failedCount: number;
  readonly restored: readonly string[];
  readonly failed: readonly { readonly sessionId: string; readonly error: string }[];
}

/**
 * Outcome claims the work is finished while delivery facts say work was left
 * behind (uncommitted, unpushed, or missing a PR). An open PR (`pr_open`) is a
 * valid handoff point awaiting human review/merge, not a mismatch.
 */
export function isOutcomeDeliveryMismatch(session: {
  readonly status: string;
  readonly outcome?: { readonly state: string };
  readonly delivery?: SessionDelivery;
}): boolean {
  const o = session.outcome?.state;
  return (
    session.status !== "running" &&
    (o === "done" || o === "can_close" || o === "background") &&
    session.delivery !== undefined &&
    !session.delivery.archivable &&
    session.delivery.state !== "pr_open"
  );
}

export function isUndelivered(session: {
  readonly delivery?: SessionDelivery;
}): boolean {
  const d = session.delivery;
  return d !== undefined && !d.archivable;
}

export type DeliveryFactStatus = "met" | "unmet" | "unknown";

export interface DeliveryFact {
  readonly id: "commit" | "push" | "pr" | "check";
  readonly status: DeliveryFactStatus;
  readonly label: string;
}

/** Localized, fact-by-fact breakdown of a delivery check (commit → push → PR). */
export function deliveryFacts(t: TFunction, d: SessionDelivery): DeliveryFact[] {
  if (d.state === "unknown") {
    return [{ id: "check", status: "unknown", label: t("delivery.fact.unknown") }];
  }
  const facts: DeliveryFact[] = [];
  const committed = d.state !== "uncommitted";
  facts.push({
    id: "commit",
    status: committed ? "met" : "unmet",
    label: committed
      ? t("delivery.fact.committed")
      : t("delivery.fact.uncommitted"),
  });
  if (!committed) return facts;
  const pushed = d.state !== "unpushed";
  facts.push({
    id: "push",
    status: pushed ? "met" : "unmet",
    label: pushed
      ? t("delivery.fact.pushed", { branch: d.branch ?? "" })
      : d.remoteExists === false
        ? t("delivery.fact.notOnRemote", { branch: d.branch ?? "" })
        : t("delivery.fact.unpushed", { count: d.unpushedCommits ?? 0 }),
  });
  if (!pushed || d.state === "none") return facts;
  if (d.state === "delivered") {
    facts.push({
      id: "pr",
      status: "met",
      label: d.pr
        ? t("delivery.fact.prMerged", { number: d.pr.number })
        : t("delivery.fact.merged"),
    });
  } else if (d.state === "pr_open" && d.pr) {
    facts.push({
      id: "pr",
      status: d.archivable ? "met" : "unmet",
      label: t("delivery.fact.prOpen", { number: d.pr.number }),
    });
  } else if (d.pr?.state === "closed") {
    facts.push({
      id: "pr",
      status: "unmet",
      label: t("delivery.fact.prClosed", { number: d.pr.number }),
    });
  } else {
    facts.push({
      id: "pr",
      status: d.archivable ? "met" : "unmet",
      label: t("delivery.fact.noPr"),
    });
  }
  return facts;
}

/** Unmet facts only, for compact tooltips and confirm dialogs. */
export function deliveryReasons(t: TFunction, d: SessionDelivery): string[] {
  return deliveryFacts(t, d)
    .filter((f) => f.status !== "met")
    .map((f) => f.label);
}

/** Localized follow-up work a session still owes (open todos, pending reminder). */
export function pendingWorkReasons(t: TFunction, p: SessionPendingWork): string[] {
  return [
    ...(p.openTodos > 0 ? [t("sidebar.pendingTodos", { count: p.openTodos })] : []),
    ...(p.reminder ? [t("sidebar.pendingReminder")] : []),
  ];
}

/** Extract the delivery payload from a SESSION_UNDELIVERED RPC error, if it is one. */
export function undeliveredFromError(err: unknown): SessionDelivery | null {
  if (!(err instanceof RpcError)) return null;
  const data = err.data as { delivery?: SessionDelivery } | undefined;
  if (data && typeof data === "object" && data.delivery) return data.delivery;
  return null;
}
