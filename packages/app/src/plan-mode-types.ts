export type PlanState = "off" | "planning" | "awaiting_approval" | "executing";

export const VALID_PLAN_STATES: readonly PlanState[] = [
  "off",
  "planning",
  "awaiting_approval",
  "executing",
];

export const SESSION_PLAN_UPDATED_TOPIC = "session.plan.updated";
export const PLAN_GUARD_HOOK_ID = "core.plan-guard";

/**
 * Tools stripped from the main session tool surface during `planning` / `awaiting_approval`.
 * `bash` stays available and mutating shell commands are guarded by `core.plan-guard`.
 */
export const PLAN_MODE_STRIPPED_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "ast_edit",
  "multi_edit",
  "apply_patch",
  "eval",
]);

export const PLAN_MODE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "enter_plan_mode",
  "exit_plan_mode",
  "plan_write",
]);

export interface PlanSuggestion {
  readonly reason: string;
  readonly suggestedAt: number;
}
