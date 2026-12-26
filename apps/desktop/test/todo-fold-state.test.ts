import type { ToolProgressTodoItem } from "@mira/runtime-api";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TodoBar } from "../src/components/composer/TodoBar.tsx";
import {
  createInitialTodoFoldState,
  reduceTodoFoldState,
} from "../src/components/composer/todo-fold-state.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";

const PLAN_A: readonly ToolProgressTodoItem[] = [
  { id: "1", text: "Inspect codebase", status: "active" },
  { id: "2", text: "Implement state machine", status: "pending" },
  { id: "3", text: "Verify tests", status: "pending" },
];

const PLAN_A_STEP2: readonly ToolProgressTodoItem[] = [
  { id: "1", text: "Inspect codebase", status: "done" },
  { id: "2", text: "Implement state machine", status: "active" },
  { id: "3", text: "Verify tests", status: "pending" },
];

const PLAN_A_ALL_DONE: readonly ToolProgressTodoItem[] = [
  { id: "1", text: "Inspect codebase", status: "done" },
  { id: "2", text: "Implement state machine", status: "done" },
  { id: "3", text: "Verify tests", status: "done" },
];

describe("TodoBar contextual fold state machine", () => {
  it("defaults to collapsed on initial render and on historical session hydration", () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(TodoBar, { items: PLAN_A }),
      ),
    );
    expect(html).toContain('data-open="false"');
    expect(html).toContain('aria-expanded="false"');

    // Empty mount followed by non-live hydration (switching to a historical session)
    let state = createInitialTodoFoldState([], { isRunning: false });
    expect(state.open).toBe(false);

    state = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A,
      isRunning: false,
      isLiveUpdate: false,
    });
    expect(state.open).toBe(false);
    expect(state.autoReason).toBeNull();
  });

  it("auto-expands for preview on fresh plan creation and collapses on timeout or task advance", () => {
    let state = createInitialTodoFoldState([], { isRunning: true });

    // Live creation 0 -> 3 tasks triggers plan-preview
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A,
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(state.open).toBe(true);
    expect(state.autoReason).toBe("plan-preview");
    expect(state.userOverride).toBeNull();

    // Preview timeout folds it back
    const afterTimeout = reduceTodoFoldState(state, { type: "preview-timeout" });
    expect(afterTimeout.open).toBe(false);
    expect(afterTimeout.autoReason).toBeNull();

    // Or advancing active task during preview folds it back immediately
    const afterAdvance = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A_STEP2,
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(afterAdvance.open).toBe(false);
    expect(afterAdvance.autoReason).toBeNull();
  });

  it("auto-expands on major replan (>= 2 added tasks) but stays collapsed on minor edits", () => {
    let state = createInitialTodoFoldState(PLAN_A, { isRunning: true });
    expect(state.open).toBe(false);

    // Adding 1 task does not disturb collapsed state
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: [...PLAN_A, { id: "4", text: "Minor polish", status: "pending" }],
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(state.open).toBe(false);

    // Adding 2+ new tasks counts as major replan -> auto-preview
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: [
        ...PLAN_A,
        { id: "4", text: "Minor polish", status: "pending" },
        { id: "5", text: "Add integration check", status: "pending" },
        { id: "6", text: "Update docs", status: "pending" },
      ],
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(state.open).toBe(true);
    expect(state.autoReason).toBe("plan-preview");
  });

  it("auto-expands when turn ends with unfinished tasks, and folds on next prompt or turn start", () => {
    let state = createInitialTodoFoldState(PLAN_A_STEP2, { isRunning: true });
    expect(state.open).toBe(false);

    // Turn ends (running: true -> false) with incomplete tasks
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A_STEP2,
      isRunning: false,
      isLiveUpdate: false,
    });
    expect(state.open).toBe(true);
    expect(state.autoReason).toBe("turn-ended");

    // preview-timeout does not close turn-ended expansion
    expect(
      reduceTodoFoldState(state, { type: "preview-timeout" }).open,
    ).toBe(true);

    // Submitting a new prompt folds the auto-expanded plan
    const afterPrompt = reduceTodoFoldState(state, { type: "prompt-submitted" });
    expect(afterPrompt.open).toBe(false);
    expect(afterPrompt.autoReason).toBeNull();

    // Starting a new turn (running: false -> true) also folds turn-ended expansion
    const afterRestart = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A_STEP2,
      isRunning: true,
      isLiveUpdate: false,
    });
    expect(afterRestart.open).toBe(false);
    expect(afterRestart.autoReason).toBeNull();
  });

  it("respects user manual pin-open and pin-closed overrides until cleared or completed", () => {
    let state = createInitialTodoFoldState(PLAN_A, { isRunning: true });

    // User manually opens -> pinned-open
    state = reduceTodoFoldState(state, { type: "user-toggle" });
    expect(state.open).toBe(true);
    expect(state.userOverride).toBe("pinned-open");

    // Neither prompt submission, preview timeout, nor task advance auto-collapses pinned-open
    state = reduceTodoFoldState(state, { type: "prompt-submitted" });
    state = reduceTodoFoldState(state, { type: "preview-timeout" });
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A_STEP2,
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(state.open).toBe(true);
    expect(state.userOverride).toBe("pinned-open");

    // All done -> all-done-timeout folds and releases override
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A_ALL_DONE,
      isRunning: false,
      isLiveUpdate: true,
    });
    state = reduceTodoFoldState(state, { type: "all-done-timeout" });
    expect(state.open).toBe(false);
    expect(state.userOverride).toBeNull();

    // User manually closes an open plan -> pinned-closed
    state = createInitialTodoFoldState(PLAN_A, {
      defaultOpen: true,
      isRunning: true,
    });
    state = reduceTodoFoldState(state, { type: "user-toggle" });
    expect(state.open).toBe(false);
    expect(state.userOverride).toBe("pinned-closed");

    // Major replan and turn end do NOT auto-open while pinned-closed
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: [
        ...PLAN_A,
        { id: "4", text: "Extra 1", status: "pending" },
        { id: "5", text: "Extra 2", status: "pending" },
      ],
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(state.open).toBe(false);

    state = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A_STEP2,
      isRunning: false,
      isLiveUpdate: false,
    });
    expect(state.open).toBe(false);

    // Clearing the list resets pinned-closed so a brand new plan can auto-preview
    state = reduceTodoFoldState(state, {
      type: "sync",
      items: [],
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(state.userOverride).toBeNull();

    state = reduceTodoFoldState(state, {
      type: "sync",
      items: PLAN_A,
      isRunning: true,
      isLiveUpdate: true,
    });
    expect(state.open).toBe(true);
    expect(state.autoReason).toBe("plan-preview");
  });
});
