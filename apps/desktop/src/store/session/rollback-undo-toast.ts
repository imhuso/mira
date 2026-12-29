import { requestComposerDraft } from "../../lib/composer-focus.ts";
import { RpcError } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { readComposerDraft } from "../../lib/composer-drafts.ts";
import { i18n } from "../../i18n/index.ts";
import { toast } from "../toast-store.ts";
import type { RollbackUndoResult } from "./types.ts";

/** How long the undo action stays offered after a rollback / edit. */
export const ROLLBACK_UNDO_TOAST_MS = 8000;

/** Composer text of a session, captured before a rollback so undo can put it back. */
export function readSessionComposerDraft(sessionId: string): string {
  return readComposerDraft(`session:${sessionId}`);
}

function isUndoExpired(err: unknown): boolean {
  if (!(err instanceof RpcError)) return false;
  const data = err.data as { readonly code?: unknown } | null | undefined;
  return data?.code === "ROLLBACK_UNDO_EXPIRED";
}

/**
 * Shows the post-rollback toast. With an undo callback it carries an "Undo" action; on success
 * the composer gets back what it held before the rollback when the rollback had overwritten it.
 */
export function showRollbackUndoToast(input: {
  readonly message: string;
  readonly undo?: () => Promise<RollbackUndoResult>;
  /** Composer text captured before the rollback. */
  readonly prevDraft: string;
  /** True when the rollback refilled the composer with the removed prompt. */
  readonly composerRefilled: boolean;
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
          () => {
            if (input.composerRefilled || input.prevDraft) {
              requestComposerDraft(input.prevDraft);
            }
          },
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
