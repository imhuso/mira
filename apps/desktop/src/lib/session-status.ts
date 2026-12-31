import type { SessionOutcome } from "@mira/ui-api";
import type { StatusTone } from "../components/ui/status-dot.tsx";
import type { SessionDelivery } from "./delivery.ts";

/**
 * One header status for a session, merging its outcome (what the model
 * reported) with delivery facts (what git says about the files it wrote).
 *
 * - `delivery`: the session wrote files; the label is the furthest delivery step.
 * - `outcome`: pure conversation; the label is the reported outcome.
 * - `running`: a turn or a subagent is in flight.
 */
export interface SessionStatusBadge {
  readonly kind: "running" | "delivery" | "outcome";
  readonly tone: StatusTone;
  /** i18n key of the short capsule label. */
  readonly labelKey: string;
  /** The session still owes delivery work (enables the single primary action). */
  readonly needsWrapUp: boolean;
}

/** A turn or a subagent is in flight. */
export function isSessionWorking(session: {
  readonly status: string;
  readonly activity?: { readonly state: string };
}): boolean {
  return session.status === "running" || session.activity?.state === "waiting_agents";
}

export function sessionStatusBadge(session: {
  readonly status: string;
  readonly activity?: { readonly state: string };
  readonly outcome?: SessionOutcome;
  readonly delivery?: SessionDelivery;
}): SessionStatusBadge | null {
  const d = session.delivery;
  const wroteFiles = d !== undefined && d.state !== "none";
  if (isSessionWorking(session)) {
    return {
      kind: "running",
      tone: "running",
      labelKey: "sessionStatus.running",
      needsWrapUp: false,
    };
  }
  if (wroteFiles) {
    return {
      kind: "delivery",
      tone: d.archivable ? "done" : d.state === "unknown" ? "idle" : "waiting",
      labelKey: `delivery.state.${d.state}`,
      needsWrapUp: !d.archivable,
    };
  }
  const o = session.outcome?.state;
  if (!o) return null;
  const doneWithUserTodo =
    o === "done" && (session.outcome?.userTodo?.length ?? 0) > 0;
  const tone: StatusTone =
    o === "needs_user" || o === "blocked" || doneWithUserTodo
      ? "waiting"
      : o === "background"
        ? "running"
        : "done";
  return {
    kind: "outcome",
    tone,
    labelKey: doneWithUserTodo
      ? "outcome.state.done_with_todo"
      : `outcome.state.${o}`,
    needsWrapUp: false,
  };
}
