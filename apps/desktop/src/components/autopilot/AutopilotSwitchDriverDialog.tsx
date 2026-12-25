import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  type AutopilotSwitchDriverFailure,
  autopilotKey,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { defaultProjectName, useProjectsStore } from "../../store/projects-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import {
  AutopilotDriverField,
  AutopilotDriverUnavailableNotice,
  useAutopilotDriverUnavailable,
  useSelectableAutopilotDrivers,
} from "./AutopilotDriverField.tsx";

type Scope = "one" | "all";

interface Outcome {
  readonly succeeded: number;
  readonly failures: readonly AutopilotSwitchDriverFailure[];
}

export function AutopilotSwitchDriverDialog({
  open,
  cwd,
  onClose,
}: {
  readonly open: boolean;
  readonly cwd: string;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [scope, setScope] = useState<Scope>("one");
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | undefined>(undefined);
  const byCwd = useAutopilotStore((s) => s.byCwd);
  const drivers = useSelectableAutopilotDrivers();
  const fetchDrivers = useAutopilotStore((s) => s.fetchDrivers);
  const switchDriver = useAutopilotStore((s) => s.switchDriver);
  const projects = useProjectsStore((s) => s.projects);

  useEffect(() => {
    if (!open) return;
    setSelected(undefined);
    setScope("one");
    setOutcome(undefined);
    void fetchDrivers().catch(() => {});
  }, [open, fetchDrivers]);

  const current = byCwd[autopilotKey(cwd)];
  const unavailable = useAutopilotDriverUnavailable(current?.driver?.id);
  const enabled = Object.values(byCwd).filter((status) => status.enabled);
  const multiple = enabled.length > 1;
  const effectiveScope: Scope = multiple ? scope : "one";
  const driverId = selected ?? current?.driver?.id ?? drivers[0]?.id;
  const targets = effectiveScope === "all" ? enabled : current ? [current] : [];
  const changes =
    drivers.some((d) => d.id === driverId) && targets.some((s) => s.driver?.id !== driverId);
  // Keep the current driver readable even when it is no longer offered.
  const options =
    current?.driver && !drivers.some((d) => d.id === current.driver?.id)
      ? [{ ...current.driver, description: "", builtin: false }, ...drivers]
      : drivers;
  // After a partial success there is nothing left to confirm: closing is the only action.
  const partial = outcome !== undefined && outcome.succeeded > 0;

  const projectName = (path: string) => {
    const key = autopilotKey(path);
    return (
      projects.find((p) => autopilotKey(p.path) === key)?.name ?? defaultProjectName(key)
    );
  };

  const submit = async () => {
    if (submitting || !changes || !driverId) return;
    setSubmitting(true);
    setOutcome(undefined);
    try {
      const result = await switchDriver(
        effectiveScope === "all" ? { driver: driverId, all: true } : { driver: driverId, cwd },
      );
      const failures = result.results.filter((r) => !r.ok);
      if (result.ok && failures.length === 0) {
        toast.success(
          effectiveScope === "all"
            ? t("autopilot.switchDriver.doneAll", { total: result.succeeded })
            : t("autopilot.switchDriver.done"),
        );
        onClose();
      } else {
        setOutcome({ succeeded: result.succeeded, failures });
      }
    } catch (err) {
      toast.error(`${t("autopilot.switchDriver.failed")}: ${formatUserError(err, t)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={t("autopilot.switchDriver.title")}
      size="sm"
      align="top"
      busy={submitting}
      testId="autopilot-switch-driver-dialog"
    >
      <DialogHeader
        onClose={onClose}
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("autopilot.switchDriver.title")} · {projectName(cwd)}
          </span>
        }
      />
      <div className="space-y-3 px-4 pb-3 pt-3">
        <p className="text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {t("autopilot.switchDriver.description")}
        </p>
        {unavailable && <AutopilotDriverUnavailableNotice />}
        {driverId && (
          <AutopilotDriverField
            drivers={options}
            value={driverId}
            disabled={submitting || partial}
            onChange={setSelected}
          />
        )}
        {multiple && (
          <SegmentedControl<Scope>
            size="sm"
            fullWidth
            ariaLabel={t("autopilot.switchDriver.scope")}
            value={scope}
            disabled={submitting || partial}
            className="[@media(pointer:coarse)]:[&_button]:h-10"
            onValueChange={setScope}
            options={[
              { value: "one", label: t("autopilot.switchDriver.scopeOne") },
              {
                value: "all",
                label: t("autopilot.switchDriver.scopeAll", { total: enabled.length }),
              },
            ]}
          />
        )}
        {outcome && (
          <div
            role="alert"
            data-testid="autopilot-switch-driver-failures"
            className="ui-fade-up max-h-[180px] space-y-1.5 overflow-y-auto rounded-[8px] border border-[color-mix(in_srgb,var(--warning)_24%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_6%,transparent)] px-2.5 py-2 text-[11px] leading-4"
          >
            <div className="text-[12px] font-medium text-[var(--fg)]">
              {partial
                ? t("autopilot.switchDriver.partial", {
                    done: outcome.succeeded,
                    failed: outcome.failures.length,
                  })
                : t("autopilot.switchDriver.failed")}
            </div>
            <ul className="space-y-1">
              {outcome.failures.map((failure) => (
                <li key={failure.cwd} className="break-words text-[var(--fg-muted)]">
                  <span className="font-medium text-[var(--fg)]">{projectName(failure.cwd)}</span>
                  {" · "}
                  {formatUserError(failure.error, t)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <DialogFooter className="justify-end gap-2">
        {partial ? (
          <Button variant="primary" className="touch-target" onClick={onClose}>
            {t("common.close")}
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              className="touch-target"
              onClick={onClose}
              disabled={submitting}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              className="touch-target"
              onClick={() => void submit()}
              disabled={submitting || !changes}
            >
              {t("autopilot.switchDriver.confirm")}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
