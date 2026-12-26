import { create } from "zustand";
import { i18n } from "../i18n/index.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { clearComposerDraft } from "../lib/session-drafts.ts";
import { useSessionStore } from "./session-store.ts";
import { toast } from "./toast-store.ts";

/** Scope of the tidy-up dialog: one project, or every project at once. */
export type CleanSessionsScope =
  | { readonly kind: "project"; readonly projectCwd: string; readonly projectName: string }
  | { readonly kind: "global" };

export interface CleanSessionsArchivingState {
  readonly count: number;
  readonly background: boolean;
  readonly toastId: string;
}

const ARCHIVE_TOAST_ID = "clean-sessions-archive";

async function undoArchivedSessions(ids: readonly string[]): Promise<void> {
  try {
    const res = await useSessionStore.getState().unarchiveSessions(ids);
    if (res.failedCount > 0) {
      toast.warning(i18n.t("cleanSessions.undoPartial", { count: res.failedCount }));
    } else {
      toast.success(i18n.t("cleanSessions.undoDone"), { durationMs: 2400 });
    }
  } catch (err: unknown) {
    toast.error(formatUserError(err));
  }
}

interface CleanSessionsDialogState {
  /** Pure view state: which scope the tidy-up dialog is open for, if any. */
  readonly scope: CleanSessionsScope | null;
  /** Pure view progress state for the active batch archive request. */
  readonly archiving: CleanSessionsArchivingState | null;
  openCleanSessions: (scope: CleanSessionsScope) => void;
  closeCleanSessions: () => void;
  startBatchArchive: (input: {
    readonly projectCwd?: string;
    readonly sessionIds: readonly string[];
  }) => Promise<void>;
}

export const useCleanSessionsStore = create<CleanSessionsDialogState>((set, get) => ({
  scope: null,
  archiving: null,
  openCleanSessions(scope) {
    set({ scope });
  },
  closeCleanSessions() {
    const current = get().archiving;
    if (current && !current.background) {
      toast.message(
        i18n.t("cleanSessions.archivingInBackground", { count: current.count }),
        { id: current.toastId, durationMs: 0 },
      );
      set({
        scope: null,
        archiving: { ...current, background: true },
      });
      return;
    }
    set({ scope: null });
  },
  async startBatchArchive(input) {
    const { projectCwd, sessionIds } = input;
    if (get().archiving || sessionIds.length === 0) return;
    const toastId = ARCHIVE_TOAST_ID;
    set({
      archiving: {
        count: sessionIds.length,
        background: false,
        toastId,
      },
    });
    try {
      // Explicit allow-list: Core archives only these roots (pinned / busy ones are still kept),
      // so threads created after the preview are never swept up.
      const res = await useSessionStore.getState().cleanSessions({
        ...(projectCwd ? { projectCwd } : {}),
        mode: "archive",
        keepRecent: 0,
        sessionIds,
        includeUndelivered: true,
      });
      const done = new Set(res.sessionIds);
      for (const id of done) clearComposerDraft(id);
      const stillOpen = get().scope !== null;
      set({
        archiving: null,
        ...(stillOpen ? { scope: null } : {}),
      });
      if (done.size > 0) {
        const undoIds = Array.from(new Set(res.archivedSessionIds));
        toast.success(i18n.t("cleanSessions.doneArchived", { count: done.size }), {
          id: toastId,
          durationMs: 6000,
          ...(undoIds.length > 0
            ? {
                action: {
                  label: i18n.t("common.undo"),
                  onClick: () => void undoArchivedSessions(undoIds),
                },
              }
            : {}),
        });
      } else {
        toast.dismiss(toastId);
      }
      if (done.size < sessionIds.length) {
        toast.message(
          i18n.t("cleanSessions.keptSome", { count: sessionIds.length - done.size }),
          { durationMs: 3200 },
        );
      }
    } catch (err: unknown) {
      set({ archiving: null });
      toast.error(formatUserError(err), { id: toastId });
    }
  },
}));
