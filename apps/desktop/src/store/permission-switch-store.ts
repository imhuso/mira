import type { PermissionMode } from "@mira/runtime-api";
import { create } from "zustand";
import {
  type PermissionState,
  type PermissionSwitchResult,
  type PermissionTarget,
  switchSessionPermission,
} from "../lib/permission-switch.ts";
import type { PlanState } from "./session/types.ts";
import { getCoreClient, useSessionStore } from "./session-store.ts";
import { toast } from "./toast-store.ts";

const UNDO_TOAST_MS = 6000;

interface SwitchInFlight {
  readonly sessionId: string;
  readonly target: PermissionTarget;
}

/** Lives outside the picker, which unmounts with its popover while a switch is still running. */
export const usePermissionSwitchStore = create<{
  /** Oldest first. The requests of one session run one after another. */
  readonly inFlight: readonly SwitchInFlight[];
  /** Goes up when a switch settles; what Core answered to an earlier question is then outdated. */
  readonly settled: number;
}>(() => ({ inFlight: [], settled: 0 }));

export function isSwitchingPermission(sessionId: string): boolean {
  return usePermissionSwitchStore.getState().inFlight.some((r) => r.sessionId === sessionId);
}

export function isPlanning(planState: PlanState | undefined): boolean {
  return planState === "planning" || planState === "awaiting_approval";
}

interface CorePermission {
  readonly plan: boolean;
  readonly mode: PermissionMode;
}

const isSame = (a: CorePermission, b: CorePermission) => a.plan === b.plan && a.mode === b.mode;

/** Reports each permission change of a session that Core announces, whoever made it. */
function watchCorePermission(
  sessionId: string,
  onChange: (permission: CorePermission) => void,
): () => void {
  return useSessionStore.subscribe((next, prev) => {
    const now = next.sessionsById[sessionId];
    const before = prev.sessionsById[sessionId];
    if (now === before || !now?.permissionMode) return;
    const permission = { plan: isPlanning(now.planState), mode: now.permissionMode };
    if (
      before?.permissionMode &&
      isSame(permission, { plan: isPlanning(before.planState), mode: before.permissionMode })
    ) {
      return;
    }
    onChange(permission);
  });
}

export interface PermissionSwitchOutcome extends PermissionSwitchResult {
  /** Something else changed the permission while this switch was running. */
  readonly changedElsewhere: boolean;
}

export interface PermissionSwitchRequest {
  readonly sessionId: string;
  /** Never rejects. */
  readonly done: Promise<PermissionSwitchOutcome>;
}

export function requestPermissionSwitch(
  sessionId: string,
  from: PermissionState,
  target: PermissionTarget,
): PermissionSwitchRequest {
  const entry: SwitchInFlight = { sessionId, target };
  usePermissionSwitchStore.setState((s) => ({ inFlight: [...s.inFlight, entry] }));
  // Core announces a change before it answers the request that made it, so the last announcement
  // is either this switch or something newer.
  let announced = null as CorePermission | null;
  const stopWatching = watchCorePermission(sessionId, (permission) => {
    announced = permission;
  });
  const done = switchSessionPermission(
    (name, payload) => getCoreClient().dispatch({ name, payload }),
    sessionId,
    from,
    target,
  ).then((result): PermissionSwitchOutcome => {
    stopWatching();
    usePermissionSwitchStore.setState((s) => ({
      inFlight: s.inFlight.filter((r) => r !== entry),
      settled: s.settled + 1,
    }));
    if (announced === null || isSame(announced, result.state)) {
      return { ...result, changedElsewhere: false };
    }
    return { ...result, state: { ...result.state, ...announced }, changedElsewhere: true };
  });
  return { sessionId, done };
}

/** Only the newest switch can be undone, so there is one offer at a time. */
let currentOffer: { readonly toastId: string; readonly stopWatching: () => void } | null = null;

export function withdrawPermissionUndo(): void {
  if (!currentOffer) return;
  currentOffer.stopWatching();
  toast.dismiss(currentOffer.toastId);
  currentOffer = null;
}

/**
 * Offers to undo a switch. The offer goes away when the switch fails or when the permission is
 * changed somewhere else, because Undo would then revert that newer choice.
 */
export function offerPermissionUndo(input: {
  readonly message: string;
  readonly undoLabel: string;
  readonly onUndo: () => void;
  /** Leave out for a choice that is held in this window until there is a session to tell. */
  readonly request?: PermissionSwitchRequest;
}): void {
  withdrawPermissionUndo();
  const { request } = input;
  let expected = null as CorePermission | null;
  const stopWatching = request
    ? watchCorePermission(request.sessionId, (permission) => {
        // Announcements during a switch are judged when it settles.
        if (!expected || isSwitchingPermission(request.sessionId)) return;
        if (!isSame(permission, expected)) withdrawPermissionUndo();
      })
    : useSessionStore.subscribe((next, prev) => {
        if (next.pendingPermissionMode !== prev.pendingPermissionMode) withdrawPermissionUndo();
      });
  // Each toast gets its own id: reusing one would let the exit of the old toast remove the new one.
  const offer = {
    toastId: toast.message(input.message, {
      durationMs: UNDO_TOAST_MS,
      action: {
        label: input.undoLabel,
        onClick: () => {
          if (currentOffer !== offer) return;
          withdrawPermissionUndo();
          input.onUndo();
        },
      },
    }),
    stopWatching,
  };
  currentOffer = offer;
  void request?.done.then(({ state, error, changedElsewhere }) => {
    if (currentOffer !== offer) return;
    if (error !== undefined || changedElsewhere) withdrawPermissionUndo();
    else expected = state;
  });
}
