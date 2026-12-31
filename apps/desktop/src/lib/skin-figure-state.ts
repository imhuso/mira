import type { SkinFigure, SkinFigureState } from "@mira/ui-api";
import type { ChatMessage } from "../store/session-store.ts";
import { classifyTool, type ToolKind } from "./tool-display.ts";

/** What the running turn is doing; `running` when it cannot be told. */
export type FigureActivity = Extract<
  SkinFigureState,
  "running" | "thinking" | "reading" | "editing" | "command"
>;

/** A working figure keeps an animation at least this long before showing other work. */
export const DWELL_MS = 1200;

const TOOL_ACTIVITY: Partial<Record<ToolKind, FigureActivity>> = {
  read: "reading",
  search: "reading",
  glob: "reading",
  web: "reading",
  edit: "editing",
  write: "editing",
  delete: "editing",
  bash: "command",
};

const ACTIVITIES: ReadonlySet<SkinFigureState> = new Set<FigureActivity>([
  "running",
  "thinking",
  "reading",
  "editing",
  "command",
]);

export function activityOf(messages: readonly ChatMessage[] | undefined): FigureActivity {
  const reply = messages?.findLast((m) => m.role === "assistant" && m.status === "streaming");
  if (reply?.role !== "assistant") return "running";
  const tool = reply.toolCalls.findLast((call) => call.status === "running");
  if (tool) return TOOL_ACTIVITY[classifyTool(tool.name).kind] ?? "running";
  const segment = reply.segments?.at(-1);
  if (segment) return segment.kind === "tools" ? "running" : "thinking";
  return reply.thinking || reply.text ? "thinking" : "running";
}

export interface FigureInputs {
  readonly waiting?: boolean;
  readonly failed?: boolean;
  readonly done?: boolean;
  readonly activity?: FigureActivity | undefined;
  readonly poked?: boolean;
  readonly greeting?: boolean;
  readonly hovered?: boolean;
  readonly typing?: boolean;
  readonly sleeping?: boolean;
}

export function figureState(inputs: FigureInputs): SkinFigureState {
  if (inputs.waiting) return "waiting";
  if (inputs.failed) return "error";
  if (inputs.done) return "done";
  if (inputs.activity) return inputs.activity;
  if (inputs.poked) return "poke";
  if (inputs.greeting) return "greet";
  if (inputs.hovered) return "hover";
  if (inputs.typing) return "typing";
  return inputs.sleeping ? "sleeping" : "idle";
}

/** The strip a skin shows for a state: its own, else `running` for work, else `idle`. */
export function figureAnimation(states: SkinFigure["states"], state: SkinFigureState) {
  return states[state] ?? (ACTIVITIES.has(state) ? states.running : undefined) ?? states.idle;
}

/** How long to keep showing `shown` before `next` may replace it. */
export function dwellDelay(
  shown: SkinFigureState,
  next: SkinFigureState,
  elapsed: number,
): number {
  if (shown === next || !ACTIVITIES.has(shown) || !ACTIVITIES.has(next)) return 0;
  return Math.max(0, DWELL_MS - elapsed);
}
