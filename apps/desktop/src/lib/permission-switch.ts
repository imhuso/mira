import type { PermissionMode } from "@mira/runtime-api";

export type PermissionCycleKey = "plan" | PermissionMode;

/** Turbo is left out on purpose: a keystroke must never remove every approval. */
const CYCLE_ORDER: readonly PermissionCycleKey[] = ["plan", "review", "default", "auto"];
/** Where the shortcut lands when it leaves turbo. */
const LEAVE_TURBO_ORDER: readonly PermissionMode[] = ["default", "review", "auto"];

/** Next stop of the permission shortcut, or `null` when there is nowhere else to go. */
export function nextPermissionCycleKey(
  current: PermissionCycleKey,
  options: {
    /** Modes the runtime supports; unknown means all of them. */
    readonly supportedModes?: readonly PermissionMode[] | undefined;
    readonly planAvailable?: boolean;
  } = {},
): PermissionCycleKey | null {
  const { supportedModes, planAvailable = true } = options;
  const usable = (key: PermissionCycleKey): boolean =>
    key === "plan" ? planAvailable : (supportedModes?.includes(key) ?? true);

  // Not plan: it would keep turbo underneath and return to it when the plan ends.
  if (current === "turbo") return LEAVE_TURBO_ORDER.find(usable) ?? null;

  const start = CYCLE_ORDER.indexOf(current);
  for (let step = 1; step < CYCLE_ORDER.length; step++) {
    const key = CYCLE_ORDER[(start + step) % CYCLE_ORDER.length]!;
    if (usable(key)) return key;
  }
  return null;
}

export interface PermissionState {
  readonly plan: boolean;
  readonly mode: PermissionMode;
  readonly source: "settings" | "session";
}

export interface PermissionTarget {
  readonly plan: boolean;
  /** Omit to leave the permission mode as it is. */
  readonly mode?: PermissionMode;
}

export interface PermissionSwitchResult {
  /** What Core held when the switch had its turn; an earlier one may have failed by then. */
  readonly before: PermissionState;
  /** What Core is known to hold afterwards, whether or not the switch worked. */
  readonly state: PermissionState;
  readonly error?: unknown;
}

type Dispatch = (name: string, payload: Record<string, unknown>) => Promise<unknown>;

interface Step {
  readonly run: () => Promise<unknown>;
  readonly after: (state: PermissionState) => PermissionState;
  readonly revert: () => Promise<unknown>;
  readonly reverted: (state: PermissionState) => PermissionState;
}

async function applyTarget(
  dispatch: Dispatch,
  sessionId: string,
  from: PermissionState,
  target: PermissionTarget,
): Promise<PermissionSwitchResult> {
  const setMode = (mode: PermissionMode) =>
    dispatch("session.setPermissionMode", { sessionId, mode });
  const setPlan = (on: boolean) =>
    dispatch(on ? "session.plan.on" : "session.plan.off", { sessionId });

  const steps: Step[] = [];
  const { mode, plan } = target;
  if (mode !== undefined) {
    steps.push({
      run: () => setMode(mode),
      after: (s) => ({ ...s, mode, source: "session" }),
      revert: () => setMode(from.mode),
      reverted: (s) => ({ ...s, mode: from.mode }),
    });
  }
  if (plan !== from.plan) {
    const planStep: Step = {
      run: () => setPlan(plan),
      after: (s) => ({ ...s, plan }),
      revert: () => setPlan(from.plan),
      reverted: (s) => ({ ...s, plan: from.plan }),
    };
    // Plan mode is read-only, so it goes on first and comes off last: the session is never
    // briefly out of planning under a mode the user did not pick.
    if (plan) steps.unshift(planStep);
    else steps.push(planStep);
  }

  let state = from;
  const done: Step[] = [];
  for (const step of steps) {
    try {
      await step.run();
      state = step.after(state);
      done.push(step);
    } catch (error) {
      for (const prior of done.reverse()) {
        try {
          await prior.revert();
          state = prior.reverted(state);
        } catch {
          // Could not be reverted: keep reporting what Core really holds.
        }
      }
      return { before: from, state, error };
    }
  }
  return { before: from, state };
}

const tails = new Map<string, Promise<PermissionState>>();

/**
 * Applies a permission change, reverting the first half if the second one fails. Changes to one
 * session run one after another, each starting from what the previous one really left behind;
 * `from` is only used when nothing is in flight. Never rejects.
 */
export function switchSessionPermission(
  dispatch: Dispatch,
  sessionId: string,
  from: PermissionState,
  target: PermissionTarget,
): Promise<PermissionSwitchResult> {
  const result = (tails.get(sessionId) ?? Promise.resolve(from)).then((state) =>
    applyTarget(dispatch, sessionId, state, target),
  );
  const tail = result.then((r) => r.state);
  tails.set(sessionId, tail);
  void tail.then(() => {
    if (tails.get(sessionId) === tail) tails.delete(sessionId);
  });
  return result;
}
