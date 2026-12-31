import { RpcError } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { i18n } from "../../i18n/index.ts";
import { toast } from "../toast-store.ts";
import type { RollbackUndoResult } from "./types.ts";

/** How long the undo action stays offered after a rollback / edit. */
export const ROLLBACK_UNDO_TOAST_MS = 8000;

function isUndoExpired(err: unknown): boolean {
  if (!(err instanceof RpcError)) return false;
  const data = err.data as { readonly code?: unknown } | null | undefined;
  return data?.code === "ROLLBACK_UNDO_EXPIRED";
}

/**
 * Shows the post-rollback toast. With an undo callback it carries an "Undo" action; on success
 * `restoreComposer` takes the rewound prompt out of the composer again.
 */
export function showRollbackUndoToast(input: {
  readonly message: string;
  readonly undo?: () => Promise<RollbackUndoResult>;
  readonly restoreComposer: () => void;
}): void {
  const { undo } = input;
  if (!undo) {
    toast.message(input.message);
    return;
  }
  toast.message(input.message, {
    durationMs: ROLLBACK_UNDO_TOAST_MS,
    action: {
      label: i18n.t("stream.undo.action"),
      onClick: () => {
        void undo().then(
          () => input.restoreComposer(),
          (err: unknown) => {
            if (isUndoExpired(err)) {
              toast.error(i18n.t("stream.undo.expired"));
              return;
            }
            toast.error(formatUserError(err), {
              title: i18n.t("stream.undo.failed"),
            });
          },
        );
      },
    },
  });
}
