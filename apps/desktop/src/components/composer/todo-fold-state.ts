import type { ToolProgressTodoItem } from "@mira/runtime-api";

export type TodoUserOverride = "pinned-open" | "pinned-closed" | null;
export type TodoAutoReason = "plan-preview" | "turn-ended" | null;

/** Delay before a freshly generated/replanned preview folds itself away. */
export const AUTO_PREVIEW_COLLAPSE_MS = 3500;
/** Delay after hover/edit ends before a paused preview folds itself away. */
export const AUTO_PREVIEW_RESUME_MS = 1500;
/** Delay before a freshly completed plan folds itself away. */
export const AUTO_DONE_COLLAPSE_MS = 1600;
/** Adding at least this many new tasks in one update counts as a major replan. */
export const MAJOR_REPLAN_ADDED_THRESHOLD = 2;

export function isAllTodoDone(items: readonly ToolProgressTodoItem[]): boolean {
  return (
    items.some((i) => i.status === "done") &&
    items.every((i) => i.status === "done" || i.status === "dropped")
  );
}

export interface TodoFoldState {
  readonly open: boolean;
  readonly userOverride: TodoUserOverride;
  readonly autoReason: TodoAutoReason;
  readonly initialized: boolean;
  readonly prevCount: number;
  readonly prevIds: readonly string[];
  readonly prevActiveId: string | undefined;
  readonly prevAllDone: boolean;
  readonly prevRunning: boolean;
}

export type TodoFoldEvent =
  | {
      readonly type: "sync";
      readonly items: readonly ToolProgressTodoItem[];
      readonly isRunning: boolean;
      readonly isLiveUpdate: boolean;
    }
  | { readonly type: "preview-timeout" }
  | { readonly type: "all-done-timeout" }
  | { readonly type: "prompt-submitted" }
  | { readonly type: "user-toggle" }
  | { readonly type: "user-open" };

export function createInitialTodoFoldState(
  items: readonly ToolProgressTodoItem[],
  options: {
    readonly defaultOpen?: boolean;
    readonly isRunning?: boolean;
  } = {},
): TodoFoldState {
  const defaultOpen = options.defaultOpen ?? false;
  const allDone = items.length > 0 && isAllTodoDone(items);
  const activeId = items.find((i) => i.status === "active")?.id;
  return {
    open: defaultOpen && !allDone,
    userOverride: null,
    autoReason: null,
    initialized: items.length > 0,
    prevCount: items.length,
    prevIds: items.map((i) => i.id),
    prevActiveId: activeId,
    prevAllDone: allDone,
    prevRunning: options.isRunning ?? false,
  };
}

export function reduceTodoFoldState(
  state: TodoFoldState,
  event: TodoFoldEvent,
): TodoFoldState {
  switch (event.type) {
    case "user-toggle": {
      const nextOpen = !state.open;
      return {
        ...state,
        open: nextOpen,
        userOverride: nextOpen ? "pinned-open" : "pinned-closed",
        autoReason: null,
      };
    }

    case "user-open": {
      return {
        ...state,
        open: true,
        userOverride: "pinned-open",
        autoReason: null,
      };
    }

    case "preview-timeout": {
      if (
        !state.open ||
        state.userOverride !== null ||
        state.autoReason !== "plan-preview"
      ) {
        return state;
      }
      return {
        ...state,
        open: false,
        autoReason: null,
      };
    }

    case "all-done-timeout": {
      if (!state.prevAllDone) return state;
      return {
        ...state,
        open: false,
        autoReason: null,
        userOverride: null,
      };
    }

    case "prompt-submitted": {
      if (!state.open || state.userOverride !== null) return state;
      return {
        ...state,
        open: false,
        autoReason: null,
      };
    }

    case "sync": {
      const { items, isRunning, isLiveUpdate } = event;
      const count = items.length;
      const ids = items.map((i) => i.id);
      const activeId = items.find((i) => i.status === "active")?.id;
      const allDone = count > 0 && isAllTodoDone(items);

      // Initial non-live hydration (e.g. switching to a historical session):
      // record baseline without triggering auto-expand.
      if (!state.initialized && !isLiveUpdate) {
        if (count === 0) {
          return {
            ...state,
            prevRunning: isRunning,
          };
        }
        return {
          ...state,
          open: allDone ? false : state.open,
          autoReason: null,
          initialized: true,
          prevCount: count,
          prevIds: ids,
          prevActiveId: activeId,
          prevAllDone: allDone,
          prevRunning: isRunning,
        };
      }

      const base: TodoFoldState = {
        ...state,
        initialized: true,
        prevCount: count,
        prevIds: ids,
        prevActiveId: activeId,
        prevAllDone: allDone,
        prevRunning: isRunning,
      };

      // Cleared list resets override so the next fresh plan can auto-preview.
      if (count === 0) {
        return {
          ...base,
          open: false,
          userOverride: null,
          autoReason: null,
        };
      }

      const prevIdSet = new Set(state.prevIds);
      let addedCount = 0;
      for (const id of ids) {
        if (!prevIdSet.has(id)) addedCount += 1;
      }

      const createdFromEmpty = isLiveUpdate && state.prevCount === 0 && count > 0;
      const majorReplan =
        isLiveUpdate &&
        !createdFromEmpty &&
        addedCount >= MAJOR_REPLAN_ADDED_THRESHOLD;
      const activeAdvanced =
        isLiveUpdate &&
        state.prevActiveId !== undefined &&
        activeId !== undefined &&
        activeId !== state.prevActiveId;

      // Freshly completed: keep current open state for celebration sweep,
      // then all-done-timeout will fold it away. Clear preview reason so it
      // does not race with the celebration delay.
      if (allDone && !state.prevAllDone) {
        return {
          ...base,
          autoReason: null,
        };
      }

      // 1. Fresh plan created or major replan while incomplete -> auto-preview.
      if ((createdFromEmpty || majorReplan) && !allDone) {
        const effectiveOverride = createdFromEmpty ? null : state.userOverride;
        if (effectiveOverride === "pinned-closed") {
          return {
            ...base,
            userOverride: effectiveOverride,
          };
        }
        if (effectiveOverride === "pinned-open") {
          return {
            ...base,
            open: true,
            userOverride: effectiveOverride,
            autoReason: null,
          };
        }
        return {
          ...base,
          open: true,
          userOverride: null,
          autoReason: "plan-preview",
        };
      }

      // 2. Execution moved to the next task during auto-preview -> fold back to
      // single-line progress bar to yield vertical space to the stream.
      if (
        activeAdvanced &&
        state.open &&
        state.userOverride === null &&
        state.autoReason === "plan-preview"
      ) {
        return {
          ...base,
          open: false,
          autoReason: null,
        };
      }

      // 3. Turn ended while tasks remain unfinished -> auto-expand so user can
      // inspect remaining steps, edit, or focus the next task.
      if (state.prevRunning && !isRunning && !allDone) {
        if (state.userOverride === null) {
          return {
            ...base,
            open: true,
            autoReason: "turn-ended",
          };
        }
        return base;
      }

      // 4. New turn started while auto-expanded from previous turn end -> fold
      // away so the user focuses on the new streaming output.
      if (
        !state.prevRunning &&
        isRunning &&
        state.open &&
        state.userOverride === null &&
        state.autoReason === "turn-ended"
      ) {
        return {
          ...base,
          open: false,
          autoReason: null,
        };
      }

      return base;
    }
  }
}
