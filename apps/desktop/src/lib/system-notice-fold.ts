import type { ChatMessage, SystemNoticeKind } from "../store/session/types.ts";

/** Folded run of Core system continuations, anchored on its first notice. */
export interface SystemNoticeRun {
  /** Message id of the first notice; stable key for expand state. */
  readonly id: string;
  readonly count: number;
  /** Shared kind when every notice in the run has the same kind; `undefined` when mixed or generic. */
  readonly kind?: SystemNoticeKind;
  readonly mixed: boolean;
}

export interface FoldedStream {
  /** Messages to render, with folded follow-up notices removed. */
  readonly messages: readonly ChatMessage[];
  /** Run metadata keyed by the anchor notice id (only on run anchors). */
  readonly runs: ReadonlyMap<string, SystemNoticeRun>;
}

/**
 * Folds consecutive system continuations (auto-continue, yield reminder, context
 * handoff, restart resume) into one counted row. Notices belong to the same run
 * while only assistant replies sit between them; any user or inbox prompt ends
 * the run. Assistant replies stay visible; only the repeated notice rows fold.
 * Returns the input array unchanged when nothing folds.
 */
export function foldSystemNotices(
  messages: readonly ChatMessage[],
  expandedRunIds: ReadonlySet<string>,
): FoldedStream {
  const runs = new Map<string, SystemNoticeRun>();
  let hidden: Set<string> | undefined;
  let runId: string | undefined;
  let runCount = 0;
  let runKind: SystemNoticeKind | undefined;
  let runMixed = false;
  let runMembers: string[] = [];

  const closeRun = () => {
    if (runId === undefined) return;
    runs.set(runId, { id: runId, count: runCount, kind: runMixed ? undefined : runKind, mixed: runMixed });
    if (runCount > 1 && !expandedRunIds.has(runId)) {
      hidden ??= new Set();
      for (const id of runMembers) hidden.add(id);
    }
    runId = undefined;
    runMembers = [];
  };

  for (const m of messages) {
    if (m.role === "assistant") continue;
    if (m.source !== "system") {
      closeRun();
      continue;
    }
    if (runId === undefined) {
      runId = m.id;
      runCount = 1;
      runKind = m.noticeKind;
      runMixed = false;
      continue;
    }
    runCount++;
    if (m.noticeKind !== runKind) runMixed = true;
    runMembers.push(m.id);
  }
  closeRun();

  if (!hidden) return { messages, runs };
  const hiddenIds = hidden;
  return { messages: messages.filter((m) => !hiddenIds.has(m.id)), runs };
}
