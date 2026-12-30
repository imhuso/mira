import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../../lib/humanize-error.ts";
import { useCommandAvailable } from "../../../lib/use-command-allowed.ts";
import {
  AUTOPILOT_BATCH_SIZE_WARN_ABOVE,
  AUTOPILOT_DEFAULT_BATCH_SIZE,
  AUTOPILOT_DEFAULT_MODE,
  AUTOPILOT_DEFAULT_TARGET,
  AUTOPILOT_MAX_TARGET,
  type AutopilotMode,
  autopilotKey,
  useAutopilotStore,
} from "../../../store/autopilot-store.ts";
import { type Project, useProjectsStore } from "../../../store/projects-store.ts";
import { useSecretaryStore } from "../../../store/secretary-store.ts";
import { useSessionStore } from "../../../store/session-store.ts";
import { toast } from "../../../store/toast-store.ts";
import { useUnattendedStore } from "../../../store/unattended-store.ts";
import {
  AutopilotBatchSizeInput,
  AutopilotBatchSizeWarning,
  parseBatchSize,
} from "../../autopilot/AutopilotBatchSize.tsx";
import {
  AutopilotDriverField,
  useSelectableAutopilotDrivers,
} from "../../autopilot/AutopilotDriverField.tsx";
import { Button } from "../../ui/button.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../../ui/dialog.tsx";
import { Input } from "../../ui/input.tsx";
import { SegmentedControl } from "../../ui/segmented-control.tsx";
import { Switch } from "../../ui/switch.tsx";
import {
  type HostingMode,
  useAllowedHostingModes,
  useHostingEntryStore,
} from "./hosting-entry-store.ts";

interface StartOutcome {
  readonly started: readonly string[];
  readonly alreadyRunning: readonly string[];
  readonly failed: readonly { readonly name: string; readonly message: string }[];
}

/** The single hosting start flow; mounted once and opened through `useHostingEntryStore`. */
export function HostingStartDialog() {
  const { t } = useTranslation();
  const request = useHostingEntryStore((s) => s.request);
  const close = useHostingEntryStore((s) => s.close);
  const allowed = useAllowedHostingModes();
  const canStartIssue = useCommandAvailable("issue.start");
  const projects = useProjectsStore((s) => s.projects);

  const [mode, setMode] = useState<HostingMode>("standard");
  const [scope, setScope] = useState<"selected" | "every">("selected");
  const [selected, setSelected] = useState<readonly string[]>([]);
  /** Projects awaiting confirmation; a snapshot, so later additions are not included. */
  const [confirming, setConfirming] = useState<readonly Project[] | null>(null);
  const [outcome, setOutcome] = useState<StartOutcome | null>(null);
  const [starting, setStarting] = useState(false);

  const [batchSizeText, setBatchSizeText] = useState(String(AUTOPILOT_DEFAULT_BATCH_SIZE));
  const [warningSize, setWarningSize] = useState<number | null>(null);
  const batchSize = parseBatchSize(batchSizeText);
  const [pace, setPace] = useState<AutopilotMode>(AUTOPILOT_DEFAULT_MODE);
  const [confirmBatches, setConfirmBatches] = useState(false);
  const [selectedDriver, setSelectedDriver] = useState<string | undefined>(undefined);
  const [targetScope, setTargetScope] = useState<"all" | "count">("all");
  const [targetText, setTargetText] = useState(String(AUTOPILOT_DEFAULT_TARGET));
  const [availableCount, setAvailableCount] = useState<number | undefined>(undefined);

  const start = useAutopilotStore((s) => s.start);
  const fetchAvailable = useAutopilotStore((s) => s.fetchAvailable);
  const fetchDrivers = useAutopilotStore((s) => s.fetchDrivers);
  const drivers = useSelectableAutopilotDrivers();
  const secretaryEnabled = useSecretaryStore((s) => s.enabled);
  const standardOn = useUnattendedStore((s) => s.status.globalOn);
  const standardBusy = useUnattendedStore((s) => s.busy);
  const connected = useSessionStore((s) => s.connectionState === "connected");

  useEffect(() => {
    if (!request) return;
    const { activeProjectId, projects: current } = useProjectsStore.getState();
    const initial = request.projectPath ?? current.find((p) => p.id === activeProjectId)?.path;
    setMode(
      request.mode === "standard"
        ? allowed.standard
          ? "standard"
          : "full"
        : allowed.full
          ? "full"
          : "standard",
    );
    setScope("selected");
    setSelected(initial ? [initial] : []);
    setConfirming(null);
    setOutcome(null);
    setBatchSizeText(String(request.initial?.batchSize ?? AUTOPILOT_DEFAULT_BATCH_SIZE));
    setWarningSize(null);
    setPace(request.initial?.mode ?? AUTOPILOT_DEFAULT_MODE);
    setConfirmBatches(request.initial?.confirmBatches ?? false);
    setSelectedDriver(request.initial?.driver);
    setTargetScope("all");
    setTargetText(String(AUTOPILOT_DEFAULT_TARGET));
    void fetchDrivers().catch(() => {});
    void useSecretaryStore.getState().fetchStatus();
  }, [request, allowed.standard, allowed.full, fetchDrivers]);

  const open = request !== null;
  const targets = scope === "every" ? projects : projects.filter((p) => selected.includes(p.path));
  const single = targets.length === 1 ? targets[0] : undefined;
  const hintPath = open && mode === "full" && canStartIssue ? single?.path : undefined;

  useEffect(() => {
    setAvailableCount(undefined);
    if (!hintPath) return;
    let cancelled = false;
    // The count is only a hint; starting works without it.
    fetchAvailable(hintPath)
      .then((count) => {
        if (!cancelled) setAvailableCount(count);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hintPath, fetchAvailable]);

  const target = Number(targetText);
  const targetValid = Number.isInteger(target) && target >= 1 && target <= AUTOPILOT_MAX_TARGET;
  const targetHint =
    batchSize === undefined
      ? t("autopilot.start.batchSizeInvalid")
      : targetScope === "all"
      ? t("autopilot.start.previewAll", { size: batchSize })
      : !targetValid
        ? t("autopilot.start.targetInvalid", { max: AUTOPILOT_MAX_TARGET })
        : availableCount !== undefined && availableCount < target
          ? t("autopilot.start.previewShort", { available: availableCount })
          : t("autopilot.start.previewTarget", { target, size: batchSize });

  const driverId =
    selectedDriver ??
    (
      drivers.find((d) => d.id === "secretary") ??
      drivers.find((d) => d.id === "unattended") ??
      drivers[0]
    )?.id;

  const canConfirm =
    connected &&
    !starting &&
    (mode === "standard"
      ? !standardOn && !standardBusy
      : canStartIssue &&
        targets.length > 0 &&
        batchSize !== undefined &&
        (targetScope === "all" || targetValid));

  const startStandard = async () => {
    const { activeSessionId, sessionsById, sessions } = useSessionStore.getState();
    const session = activeSessionId
      ? (sessionsById[activeSessionId] ?? sessions.find((s) => s.id === activeSessionId))
      : undefined;
    try {
      await useUnattendedStore.getState().setGlobal(true, { cwd: session?.cwd });
      toast.success(t("hosting.entry.standardStarted"));
      close();
    } catch (err) {
      toast.error(`${t("hosting.entry.startFailed")}: ${formatUserError(err, t)}`);
    }
  };

  const startFull = async (list: readonly Project[]) => {
    if (batchSize === undefined) return;
    setStarting(true);
    const started: string[] = [];
    const alreadyRunning: string[] = [];
    let driverKept = false;
    const failed: { name: string; message: string }[] = [];
    for (const project of list) {
      const running =
        useAutopilotStore.getState().byCwd[autopilotKey(project.path)]?.enabled === true;
      // A running project keeps its driver unless the user picked one here.
      const driver = selectedDriver ?? (running ? undefined : driverId);
      try {
        const status = await start(project.path, {
          batchSize,
          mode: pace,
          async: true,
          ...(targetScope === "count" ? { target } : {}),
          ...(driver ? { driver } : {}),
          ...(pace === "batch" && confirmBatches ? { confirmBatches: true } : {}),
        });
        if (status.alreadyRunning) {
          if (status.driverSwitched === false) driverKept = true;
          alreadyRunning.push(project.name);
        } else {
          started.push(project.name);
        }
      } catch (err) {
        failed.push({ name: project.name, message: formatUserError(err, t) });
      }
    }
    setStarting(false);
    setConfirming(null);
    if (list.length === 1) {
      if (failed[0]) {
        toast.error(`${t("hosting.entry.startFailed")}: ${failed[0].message}`);
        return;
      }
      if (alreadyRunning.length > 0) {
        toast.warning(
          t(driverKept ? "autopilot.start.alreadyRunning" : "autopilot.start.optionsIgnored"),
          { durationMs: 6000 },
        );
      } else {
        toast.success(t("autopilot.start.started"));
      }
      close();
    } else if (failed.length === 0 && alreadyRunning.length === 0) {
      toast.success(t("hosting.entry.startedMany", { count: started.length }));
      close();
    } else {
      setOutcome({ started, alreadyRunning, failed });
    }
  };

  const proceedFull = () => {
    setWarningSize(null);
    if (scope === "every") setConfirming(projects);
    else void startFull(targets);
  };

  const submit = () => {
    if (!canConfirm) return;
    if (mode === "standard") void startStandard();
    else if (batchSize !== undefined && batchSize > AUTOPILOT_BATCH_SIZE_WARN_ABOVE) {
      setWarningSize(batchSize);
    } else proceedFull();
  };

  const modeOptions = [
    ...(allowed.standard
      ? [{ value: "standard" as const, label: t("hosting.entry.standard") }]
      : []),
    ...(allowed.full ? [{ value: "full" as const, label: t("hosting.entry.full") }] : []),
  ];

  return (
    <Dialog
      open={open}
      onClose={close}
      ariaLabel={t("hosting.entry.title")}
      size="sm"
      busy={starting}
      testId="hosting-start-dialog"
    >
      <DialogHeader
        onClose={close}
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("hosting.entry.title")}
          </span>
        }
      />
      <div className="max-h-[65vh] space-y-4 overflow-y-auto px-4 pb-3 pt-1">
        {outcome ? (
          <div data-testid="hosting-start-outcome" className="space-y-2 text-[12px] leading-[18px]">
            {outcome.started.length > 0 && (
              <p className="text-[var(--fg-muted)]">
                {t("hosting.entry.startedList", { names: outcome.started.join(", ") })}
              </p>
            )}
            {outcome.alreadyRunning.length > 0 && (
              <p className="text-[var(--fg-muted)]">
                {t("hosting.entry.alreadyRunningList", {
                  names: outcome.alreadyRunning.join(", "),
                })}
              </p>
            )}
            {outcome.failed.length > 0 && (
              <>
                <p className="font-medium text-[var(--danger)]">{t("hosting.entry.failedList")}</p>
                <ul className="space-y-1">
                  {outcome.failed.map((f) => (
                    <li key={f.name} className="break-words text-[var(--fg)]">
                      <span className="font-medium">{f.name}</span>: {f.message}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ) : confirming ? (
          <div data-testid="hosting-start-confirm" className="space-y-2 text-[12px] leading-[18px]">
            <p className="text-[var(--fg)]">
              {t("hosting.entry.confirmEvery", { count: confirming.length })}
            </p>
            <ul className="space-y-0.5 text-[var(--fg-muted)]">
              {confirming.map((p) => (
                <li key={p.id} className="truncate">
                  {p.name}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <>
            {modeOptions.length > 1 && (
              <SegmentedControl<HostingMode>
                size="sm"
                fullWidth
                ariaLabel={t("hosting.entry.title")}
                value={mode}
                disabled={starting}
                onValueChange={setMode}
                options={modeOptions}
              />
            )}
            <p className="text-[12px] leading-[18px] text-[var(--fg-muted)]">
              {mode === "standard" ? t("hosting.entry.standardHint") : t("hosting.entry.fullHint")}
            </p>
            {mode === "standard" ? (
              standardOn && (
                <p className="text-[12px] text-[var(--fg-muted)]">
                  {t("hosting.entry.standardAlreadyOn")}
                </p>
              )
            ) : (
              <>
                {!canStartIssue && (
                  <p
                    data-testid="hosting-start-unavailable"
                    className="rounded-[6px] bg-[var(--surface)] px-2.5 py-2 text-[11.5px] leading-[17px] text-[var(--fg-muted)]"
                  >
                    {t("autopilot.start.unavailable")}
                  </p>
                )}

                <div className="space-y-1.5" data-testid="hosting-project-field">
                  <div className="text-[12.5px] font-medium text-[var(--fg)]">
                    {t("hosting.entry.projects")}
                  </div>
                  {projects.length > 1 && (
                    <SegmentedControl<"selected" | "every">
                      size="sm"
                      fullWidth
                      ariaLabel={t("hosting.entry.projects")}
                      value={scope}
                      disabled={starting}
                      onValueChange={setScope}
                      options={[
                        { value: "selected", label: t("hosting.entry.projectsSelected") },
                        { value: "every", label: t("hosting.entry.projectsEvery") },
                      ]}
                    />
                  )}
                  {scope === "selected" && (
                    <div className="max-h-[132px] overflow-y-auto">
                      {projects.map((p) => (
                        <Checkbox
                          key={p.id}
                          className="w-full"
                          checked={selected.includes(p.path)}
                          disabled={starting}
                          label={p.name}
                          onCheckedChange={(checked) =>
                            setSelected((paths) =>
                              checked ? [...paths, p.path] : paths.filter((x) => x !== p.path),
                            )
                          }
                        />
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-1.5" data-testid="autopilot-target-field">
                  <div className="flex items-baseline justify-between gap-3">
                    <div className="text-[12.5px] font-medium text-[var(--fg)]">
                      {t("autopilot.start.target")}
                    </div>
                    <div className="min-h-[16px] text-[11px] leading-[16px] tabular-nums text-[var(--fg-muted)]">
                      {availableCount !== undefined
                        ? t("autopilot.start.available", { available: availableCount })
                        : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <SegmentedControl<"all" | "count">
                        size="sm"
                        fullWidth
                        ariaLabel={t("autopilot.start.target")}
                        value={targetScope}
                        disabled={starting}
                        onValueChange={setTargetScope}
                        options={[
                          { value: "all", label: t("autopilot.start.targetAll") },
                          { value: "count", label: t("autopilot.start.targetCount") },
                        ]}
                      />
                    </div>
                    <Input
                      type="number"
                      size="sm"
                      tabular
                      inputMode="numeric"
                      min={1}
                      max={AUTOPILOT_MAX_TARGET}
                      aria-label={t("autopilot.start.targetInput")}
                      aria-invalid={targetScope === "count" && !targetValid}
                      value={targetText}
                      disabled={starting || targetScope === "all"}
                      onChange={(e) => setTargetText(e.target.value)}
                      className="w-16 shrink-0 text-center"
                    />
                  </div>
                  <div
                    data-testid="autopilot-target-hint"
                    className="min-h-[32px] text-[11px] leading-[16px] text-[var(--fg-muted)]"
                  >
                    {targetHint}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[var(--fg)]">
                      {t("autopilot.start.batchSize")}
                    </div>
                    <div className="text-[11px] text-[var(--fg-muted)]">
                      {t("autopilot.start.batchSizeHint")}
                    </div>
                  </div>
                  <AutopilotBatchSizeInput
                    text={batchSizeText}
                    disabled={starting}
                    onTextChange={setBatchSizeText}
                    onStep={(next) => setBatchSizeText(String(next))}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="text-[12.5px] font-medium text-[var(--fg)]">
                    {t("autopilot.start.mode")}
                  </div>
                  <SegmentedControl<AutopilotMode>
                    size="sm"
                    fullWidth
                    ariaLabel={t("autopilot.start.mode")}
                    value={pace}
                    disabled={starting}
                    onValueChange={setPace}
                    options={[
                      { value: "rolling", label: t("autopilot.start.modeRolling") },
                      { value: "batch", label: t("autopilot.start.modeBatch") },
                    ]}
                  />
                  <div className="min-h-[32px] text-[11px] leading-[16px] text-[var(--fg-muted)]">
                    {pace === "batch"
                      ? t("autopilot.start.modeBatchHint")
                      : t("autopilot.start.modeRollingHint")}
                  </div>
                </div>

                <div
                  data-testid="autopilot-confirm-batches-field"
                  className="flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[var(--fg)]">
                      {t("autopilot.start.confirmBatches")}
                    </div>
                    <div className="text-[11px] leading-[16px] text-[var(--fg-muted)]">
                      {t("autopilot.start.confirmBatchesHint")}
                    </div>
                  </div>
                  <Switch
                    size="sm"
                    aria-label={t("autopilot.start.confirmBatches")}
                    checked={pace === "batch" && confirmBatches}
                    disabled={starting || pace !== "batch"}
                    onCheckedChange={setConfirmBatches}
                  />
                </div>

                {drivers.length > 0 && driverId && (
                  <AutopilotDriverField
                    drivers={drivers}
                    value={driverId}
                    disabled={starting}
                    onChange={setSelectedDriver}
                  />
                )}
                {secretaryEnabled === false && (
                  <p
                    data-testid="hosting-secretary-note"
                    className="text-[11px] leading-[16px] text-[var(--fg-muted)]"
                  >
                    {t("hosting.entry.secretaryNeedsPlugin")}
                  </p>
                )}
              </>
            )}
          </>
        )}
      </div>
      <DialogFooter className="justify-end gap-2">
        {outcome ? (
          <Button variant="primary" onClick={close}>
            {t("common.close")}
          </Button>
        ) : confirming ? (
          <>
            <Button variant="ghost" onClick={() => setConfirming(null)} disabled={starting}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={() => void startFull(confirming)}
              disabled={starting}
            >
              {t("hosting.entry.confirmEveryAction")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={close} disabled={starting}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onClick={submit} disabled={!canConfirm}>
              {mode === "standard"
                ? t("hosting.entry.startStandard")
                : t("autopilot.start.confirm")}
            </Button>
          </>
        )}
      </DialogFooter>
      <AutopilotBatchSizeWarning
        size={warningSize}
        onConfirm={proceedFull}
        onCancel={() => setWarningSize(null)}
      />
    </Dialog>
  );
}
