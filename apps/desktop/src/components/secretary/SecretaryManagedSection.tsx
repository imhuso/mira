import type { SecretaryNoteView } from "@mira/ui-api";
import { Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import {
  type AutopilotStatusView,
  autopilotKey,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { defaultProjectName, useProjectsStore } from "../../store/projects-store.ts";
import { useSecretaryStore } from "../../store/secretary-store.ts";
import { toast } from "../../store/toast-store.ts";
import { appendAwaitingUser, formatAutopilotProgress } from "../autopilot/autopilot-helpers.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SecretaryTakeoverDialog } from "./SecretaryTakeoverDialog.tsx";

const NO_NOTES: readonly SecretaryNoteView[] = [];

/** Projects the secretary drives right now, by project path. */
export function useSecretaryManagedProjects(): readonly AutopilotStatusView[] {
  const byCwd = useAutopilotStore((s) => s.byCwd);
  return useMemo(
    () =>
      Object.values(byCwd)
        .filter((status) => status.enabled && status.driver?.id === "secretary")
        .sort((a, b) => a.cwd.localeCompare(b.cwd)),
    [byCwd],
  );
}

/** Managed projects with their requirements, then everything else the secretary remembers. */
export function SecretaryManagedSection() {
  const { t } = useTranslation();
  const managed = useSecretaryManagedProjects();
  const notes = useSecretaryStore((s) => s.board?.notes) ?? NO_NOTES;
  const removeNote = useSecretaryStore((s) => s.removeNote);
  const projects = useProjectsStore((s) => s.projects);
  const canTakeOver = useCommandAllowed("autopilot.start");
  const canRemove = useCommandAllowed("secretary.note.remove");
  const [takeoverOpen, setTakeoverOpen] = useState(false);

  const requirementsOf = (cwd: string) =>
    notes.filter(
      (note) =>
        note.kind === "requirement" && note.cwd && autopilotKey(note.cwd) === autopilotKey(cwd),
    );
  const managedKeys = managed.map((status) => autopilotKey(status.cwd));
  const others = notes.filter(
    (note) =>
      note.kind === "task" || !note.cwd || !managedKeys.includes(autopilotKey(note.cwd)),
  );

  const renderNote = (note: SecretaryNoteView, showProject: boolean) => (
    <li key={note.id} className="flex items-start gap-1.5 text-[11.5px] leading-[17px]">
      <span className="min-w-0 flex-1 break-words text-[var(--fg-muted)]">
        {showProject && (
          <span className="text-[var(--fg)]">
            {note.projectName ?? t("secretary.notes.allProjects")}
            {" · "}
          </span>
        )}
        {note.text}
      </span>
      {canRemove && (
        <IconButton
          small
          label={t("secretary.notes.remove")}
          onClick={() =>
            void removeNote(note.id).catch((err: unknown) => toast.error(formatUserError(err, t)))
          }
        >
          <X strokeWidth={1.5} />
        </IconButton>
      )}
    </li>
  );

  return (
    <>
      <section className="space-y-1.5" data-testid="secretary-managed">
        <div className="flex items-center justify-between px-0.5 text-[11px] font-medium text-[var(--fg-subtle)]">
          <span>{t("secretary.managedHeading")}</span>
          <span className="tabular-nums">{managed.length}</span>
        </div>
        {managed.length === 0 && (
          <p className="px-1 py-1 text-[12px] text-[var(--fg-subtle)]">
            {t("secretary.managedEmpty")}
          </p>
        )}
        {managed.map((status) => {
          const key = autopilotKey(status.cwd);
          const requirements = requirementsOf(status.cwd);
          return (
            <div key={key} className="space-y-0.5 px-2 py-1">
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--fg)]">
                  {projects.find((p) => autopilotKey(p.path) === key)?.name ??
                    defaultProjectName(key)}
                </span>
                {status.progress && (
                  <span className="shrink-0 text-[11px] tabular-nums text-[var(--fg-subtle)]">
                    {appendAwaitingUser(
                      formatAutopilotProgress(status.progress, t),
                      status.progress.awaitingUser ?? 0,
                      t,
                    )}
                  </span>
                )}
              </div>
              {requirements.length > 0 && (
                <ul className="space-y-0.5">{requirements.map((n) => renderNote(n, false))}</ul>
              )}
            </div>
          );
        })}
        {canTakeOver && (
          <Button variant="ghost" size="sm" onClick={() => setTakeoverOpen(true)}>
            <Plus strokeWidth={1.5} />
            <span>{t("secretary.takeover.open")}</span>
          </Button>
        )}
        <SecretaryTakeoverDialog open={takeoverOpen} onClose={() => setTakeoverOpen(false)} />
      </section>
      {others.length > 0 && (
        <section className="space-y-1.5" data-testid="secretary-notes">
          <div className="px-0.5 text-[11px] font-medium text-[var(--fg-subtle)]">
            {t("secretary.notes.heading")}
          </div>
          <ul className="space-y-0.5 px-2">{others.map((n) => renderNote(n, true))}</ul>
        </section>
      )}
    </>
  );
}
