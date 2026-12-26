import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useSecretaryStore } from "../../store/secretary-store.ts";
import type { ToolCallItem } from "../../store/session/types.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";

interface SavedRequirement {
  readonly id: string;
  readonly projectName?: string;
}

/** The requirement a finished `note_save` call stored; undefined for tasks and failures. */
export function readSavedRequirement(tool: ToolCallItem): SavedRequirement | undefined {
  if (tool.name !== "note_save" || tool.status !== "done") return undefined;
  const output = tool.output as
    | string
    | { readonly content?: readonly { readonly text?: unknown }[] }
    | undefined;
  const text = typeof output === "string" ? output : output?.content?.[0]?.text;
  if (typeof text !== "string") return undefined;
  try {
    const saved = JSON.parse(text) as {
      readonly id?: unknown;
      readonly kind?: unknown;
      readonly project?: unknown;
    };
    if (typeof saved.id !== "string" || saved.kind !== "requirement") return undefined;
    return {
      id: saved.id,
      ...(typeof saved.project === "string" ? { projectName: saved.project } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Confirms that a requirement was recorded and lets the user take it back. */
export function SecretaryNoteReceipt({ saved }: { readonly saved: SavedRequirement }) {
  const { t } = useTranslation();
  const stored = useSecretaryStore((s) => s.board?.notes?.some((n) => n.id === saved.id) === true);
  const fetchBoard = useSecretaryStore((s) => s.fetchBoard);
  const removeNote = useSecretaryStore((s) => s.removeNote);

  // The board can lag behind a note saved a moment ago; only a fresh one proves it is gone.
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (stored) {
      setChecked(true);
      return;
    }
    if (!checked) void fetchBoard().then((board) => board && setChecked(true));
  }, [stored, checked, fetchBoard]);

  return (
    <div
      data-testid="secretary-note-receipt"
      className="flex items-center gap-1 text-[12px] text-[var(--fg-muted)]"
    >
      <span className={!stored && checked ? "line-through" : undefined}>
        {saved.projectName
          ? t("secretary.notes.saved", { project: saved.projectName })
          : t("secretary.notes.savedAll")}
      </span>
      {!stored && checked && <span>{t("secretary.notes.undone")}</span>}
      {stored && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            void removeNote(saved.id)
              .then(() => toast.success(t("secretary.notes.undone")))
              .catch((err: unknown) => toast.error(formatUserError(err, t)))
          }
        >
          {t("secretary.notes.undo")}
        </Button>
      )}
    </div>
  );
}
