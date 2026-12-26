import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAvailable } from "../../lib/use-command-allowed.ts";
import {
  AUTOPILOT_DEFAULT_BATCH_SIZE,
  AUTOPILOT_DEFAULT_MODE,
  autopilotKey,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { useProjectsStore } from "../../store/projects-store.ts";
import { toast } from "../../store/toast-store.ts";
import { formatAutopilotDriverLabel } from "../autopilot/autopilot-helpers.ts";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";

/** Hands one or more projects to the secretary; projects already on Autopilot keep their work. */
export function SecretaryTakeoverDialog({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const projects = useProjectsStore((s) => s.projects);
  const byCwd = useAutopilotStore((s) => s.byCwd);
  const start = useAutopilotStore((s) => s.start);
  const switchDriver = useAutopilotStore((s) => s.switchDriver);
  const canStartIssue = useCommandAvailable("issue.start");
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [failures, setFailures] = useState<
    readonly { readonly name: string; readonly message: string }[]
  >([]);

  useEffect(() => {
    if (!open) return;
    setSelected([]);
    setFailures([]);
  }, [open]);

  const rows = projects.map((project) => {
    const status = byCwd[autopilotKey(project.path)];
    const driver = status?.enabled ? status.driver : undefined;
    const running = status?.enabled === true;
    const managed = running && driver?.id === "secretary";
    return { project, driver, running, managed, selectable: !managed && (running || canStartIssue) };
  });
  const targets = rows.filter((row) => row.selectable && selected.includes(row.project.path));

  const submit = async () => {
    setSubmitting(true);
    setFailures([]);
    const failed: { name: string; message: string }[] = [];
    const done: string[] = [];
    const running = targets.filter((row) => row.running);
    if (running.length > 0) {
      try {
        const { results } = await switchDriver({
          driver: "secretary",
          cwds: running.map((row) => row.project.path),
        });
        for (const { project } of running) {
          const result = results.find((r) => autopilotKey(r.cwd) === autopilotKey(project.path));
          if (result && !result.ok) {
            failed.push({ name: project.name, message: formatUserError(result.error, t) });
          } else done.push(project.path);
        }
      } catch (err) {
        const message = formatUserError(err, t);
        failed.push(...running.map(({ project }) => ({ name: project.name, message })));
      }
    }
    for (const { project } of targets.filter((row) => !row.running)) {
      try {
        const status = await start(project.path, {
          batchSize: AUTOPILOT_DEFAULT_BATCH_SIZE,
          mode: AUTOPILOT_DEFAULT_MODE,
          driver: "secretary",
          async: true,
        });
        if (status.driverSwitched === false) {
          failed.push({ name: project.name, message: t("autopilot.start.alreadyRunning") });
        } else done.push(project.path);
      } catch (err) {
        failed.push({ name: project.name, message: formatUserError(err, t) });
      }
    }
    setSubmitting(false);
    if (failed.length === 0) {
      toast.success(t("secretary.takeover.done", { total: done.length }));
      onClose();
      return;
    }
    // Keep only what failed selected, so confirming again retries just that.
    setSelected((paths) => paths.filter((path) => !done.includes(path)));
    setFailures(failed);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={t("secretary.takeover.title")}
      size="sm"
      busy={submitting}
      testId="secretary-takeover-dialog"
    >
      <DialogHeader
        onClose={onClose}
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("secretary.takeover.title")}
          </span>
        }
      />
      <div className="max-h-[65vh] space-y-3 overflow-y-auto px-4 py-3 text-[12px] leading-[18px]">
        <p className="text-[var(--fg-muted)]">
          {t("secretary.takeover.hint", { size: AUTOPILOT_DEFAULT_BATCH_SIZE })}
        </p>
        {!canStartIssue && (
          <p className="text-[var(--fg-muted)]">{t("autopilot.start.unavailable")}</p>
        )}
        {rows.length === 0 ? (
          <p className="text-[var(--fg-subtle)]">{t("sidebar.noProjects")}</p>
        ) : (
          <div>
            {rows.map(({ project, driver, managed, selectable }) => (
              <div key={project.id} className="flex items-center gap-3">
                <Checkbox
                  className="min-w-0 flex-1"
                  checked={managed || selected.includes(project.path)}
                  disabled={submitting || !selectable}
                  label={project.name}
                  onCheckedChange={(checked) =>
                    setSelected((paths) =>
                      checked ? [...paths, project.path] : paths.filter((p) => p !== project.path),
                    )
                  }
                />
                {driver && (
                  <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                    {managed
                      ? t("secretary.takeover.managed")
                      : t("secretary.takeover.currentDriver", {
                          driver: formatAutopilotDriverLabel(driver, t),
                        })}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
        {failures.length > 0 && (
          <div role="alert" className="space-y-1">
            <p className="font-medium text-[var(--danger)]">{t("secretary.takeover.failed")}</p>
            <ul className="space-y-1">
              {failures.map((failure) => (
                <li key={failure.name} className="break-words text-[var(--fg)]">
                  <span className="font-medium">{failure.name}</span>: {failure.message}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <DialogFooter className="justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={submitting}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          onClick={() => void submit()}
          disabled={submitting || targets.length === 0}
        >
          {t("secretary.takeover.confirm")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
