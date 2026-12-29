import type { TFunction } from "i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { toast } from "../../store/toast-store.ts";

export interface BatchOutcome {
  readonly done: readonly string[];
  readonly failed: readonly string[];
  /** Why the first failed item failed. */
  readonly firstError?: unknown;
}

/** Runs `action` for every id; one failure never hides the result of the others. */
export async function settleBatch(
  ids: readonly string[],
  action: (id: string) => Promise<unknown>,
): Promise<BatchOutcome> {
  const results = await Promise.allSettled(ids.map((id) => action(id)));
  const done: string[] = [];
  const failed: string[] = [];
  let firstError: unknown;
  results.forEach((result, index) => {
    const id = ids[index]!;
    if (result.status === "fulfilled") {
      done.push(id);
      return;
    }
    if (failed.length === 0) firstError = result.reason;
    failed.push(id);
  });
  return { done, failed, ...(failed.length > 0 ? { firstError } : {}) };
}

const BATCH_KEYS = {
  restore: {
    done: "settings.archivedModal.batchRestoredToast",
    partial: "settings.archivedModal.batchRestorePartial",
    failed: "settings.archivedModal.batchRestoreFailed",
  },
  delete: {
    done: "settings.archivedModal.batchDeletedToast",
    partial: "settings.archivedModal.batchDeletePartial",
    failed: "settings.archivedModal.batchDeleteFailed",
  },
  rearchive: {
    done: "settings.archivedModal.batchRearchived",
    partial: "settings.archivedModal.batchRearchivePartial",
    failed: "settings.archivedModal.batchRearchiveFailed",
  },
} as const;

const UNDO_TOAST_MS = 6000;

/** Reports what really happened: all done, partly done (with both counts), or nothing done. */
export function announceBatch(
  t: TFunction,
  kind: keyof typeof BATCH_KEYS,
  outcome: BatchOutcome,
  undo?: () => void,
): void {
  const keys = BATCH_KEYS[kind];
  const done = outcome.done.length;
  const failed = outcome.failed.length;
  if (done === 0 && failed === 0) return;
  if (done === 0) {
    toast.error(formatUserError(outcome.firstError, t), { title: t(keys.failed, { count: failed }) });
    return;
  }
  const undoOptions = undo
    ? { durationMs: UNDO_TOAST_MS, action: { label: t("common.undo"), onClick: undo } }
    : {};
  if (failed > 0) {
    toast.warning(formatUserError(outcome.firstError, t), {
      title: t(keys.partial, { done, failed }),
      durationMs: UNDO_TOAST_MS,
      ...undoOptions,
    });
    return;
  }
  toast.success(t(keys.done, { count: done }), undoOptions);
}
