import type { TFunction } from "i18next";

/** Mirrors Core `AgentTerminationRecord`: who ended a teammate and why. */
export interface AgentTerminationView {
  readonly by: "user" | "lead" | "watch" | "system";
  readonly trigger?: string;
  readonly value?: string | number;
  readonly at?: number;
  /** Text written by whoever ended the teammate; omitted when left blank. */
  readonly reason?: string;
}

/** Mirrors Core `AgentRecord.modelSwitch`: automatic model replacement at dispatch time. */
export interface AgentModelSwitchView {
  readonly from?: string;
  readonly fromResolved?: string;
  readonly to: string;
  readonly toResolved?: string;
  readonly toVendor?: string;
  readonly reason: "cross_vendor";
  readonly conflicts: readonly {
    readonly vendor: string;
    readonly authors: readonly string[];
  }[];
  readonly at?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads `modelSwitch` out of untyped tool output; undefined when absent or malformed. */
export function parseAgentModelSwitch(value: unknown): AgentModelSwitchView | undefined {
  const rec = asRecord(value);
  if (!rec || typeof rec.to !== "string" || !Array.isArray(rec.conflicts)) return undefined;
  return rec as unknown as AgentModelSwitchView;
}

/** Reads `termination` out of untyped tool output; undefined when absent or malformed. */
export function parseAgentTermination(value: unknown): AgentTerminationView | undefined {
  const rec = asRecord(value);
  if (!rec || typeof rec.by !== "string") return undefined;
  return rec as unknown as AgentTerminationView;
}

/**
 * "Terminated by the lead: <reason>" for a stopped or killed teammate. Returns undefined
 * when the record has no termination, or when it belongs to an earlier round (the
 * teammate has since resumed, or was interrupted by a restart).
 */
export function formatAgentTermination(
  t: TFunction,
  input: {
    readonly status?: string;
    readonly reasonCode?: string;
    readonly termination?: AgentTerminationView;
  },
): string | undefined {
  const { status, reasonCode, termination } = input;
  if (!termination || (status !== "killed" && status !== "aborted")) return undefined;
  if (status === "aborted" && reasonCode === "aborted_restart") return undefined;
  const by =
    termination.by === "user" || termination.by === "lead" ? termination.by : "system";
  const actor = t(`agentHub.termination.actor.${by}`);
  const reason = termination.reason?.trim();
  return reason
    ? t(`agentHub.termination.${status}`, { actor, reason })
    : t(`agentHub.termination.${status}NoReason`, { actor });
}
