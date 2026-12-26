import { FlaskConical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type {
  AutomationRunView,
  AutomationSourceView,
  AutomationTriggerView,
} from "../../store/automations-store.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import { AutomationSourceFields } from "./AutomationSourceFields.tsx";
import { describeTrigger, resolveSourceDisplayTitle } from "./automation-helpers.ts";
import type { AutomationFormState } from "./automation-form-state.ts";

const WEEKDAY_KEYS = [
  { day: 1, key: "mon" },
  { day: 2, key: "tue" },
  { day: 3, key: "wed" },
  { day: 4, key: "thu" },
  { day: 5, key: "fri" },
  { day: 6, key: "sat" },
  { day: 0, key: "sun" },
] as const;

const INTERVAL_PRESETS = [
  { value: 5, unit: "minutes" as const, label: "5m" },
  { value: 10, unit: "minutes" as const, label: "10m" },
  { value: 30, unit: "minutes" as const, label: "30m" },
  { value: 1, unit: "hours" as const, label: "1h" },
  { value: 6, unit: "hours" as const, label: "6h" },
] as const;

export interface AutomationTriggerSectionProps {
  readonly form: AutomationFormState;
  readonly patchForm: (patch: Partial<AutomationFormState>) => void;
  readonly builtTrigger: AutomationTriggerView;
  readonly nextRunsPreview: {
    readonly valid: boolean;
    readonly nextRuns: readonly number[];
    readonly error?: string;
  } | null;
  readonly sources: readonly AutomationSourceView[];
  readonly selectedSourceObj: AutomationSourceView | null;
  readonly onSelectSource: (sourceId: string) => void;
  readonly canDryRun: boolean;
  readonly dryRunning: boolean;
  readonly dryRunResult: AutomationRunView | null;
  readonly onDryRun: () => void;
}

export function AutomationTriggerSection({
  form,
  patchForm,
  builtTrigger,
  nextRunsPreview,
  sources,
  selectedSourceObj,
  onSelectSource,
  canDryRun,
  dryRunning,
  dryRunResult,
  onDryRun,
}: AutomationTriggerSectionProps) {
  const { t, i18n } = useTranslation();

  const handleToggleWeekday = (day: number) => {
    const prev = form.weekdays;
    const next = prev.includes(day)
      ? prev.length > 1
        ? prev.filter((d) => d !== day)
        : prev
      : [...prev, day];
    patchForm({ weekdays: next });
  };

  return (
    <section className="divide-y divide-[var(--border)] rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
      {/* Trigger Sub-section */}
      <div className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12.5px] font-medium text-[var(--fg)]">
            {t("automations.editor.triggerSection")}
          </span>
          <span className="text-[11.5px] text-[var(--fg-muted)]">
            {describeTrigger(builtTrigger, t)}
          </span>
        </div>

        <SegmentedControl
          size="sm"
          fullWidth
          value={form.triggerMode}
          onValueChange={(triggerMode) => patchForm({ triggerMode })}
          options={[
            { value: "interval", label: t("automations.trigger.interval") },
            { value: "daily", label: t("automations.trigger.daily") },
            { value: "weekly", label: t("automations.trigger.weekly") },
            { value: "cron", label: t("automations.trigger.cron") },
            { value: "once", label: t("automations.trigger.once") },
            { value: "manual", label: t("automations.trigger.manual") },
          ]}
        />

        {form.triggerMode === "interval" && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[12px] text-[var(--fg-muted)]">
                {t("automations.editor.everyMinutesLabel")}
              </span>
              <Input
                type="number"
                min={1}
                tabular
                size="sm"
                value={form.intervalValue}
                onChange={(e) => patchForm({ intervalValue: e.target.value })}
                className="w-20"
              />
              <SegmentedControl
                size="sm"
                value={form.intervalUnit}
                onValueChange={(intervalUnit) => patchForm({ intervalUnit })}
                options={[
                  { value: "minutes", label: t("automations.editor.minutesUnit") },
                  { value: "hours", label: t("automations.editor.hoursUnit") },
                ]}
              />
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {INTERVAL_PRESETS.map((preset) => {
                const active =
                  form.intervalUnit === preset.unit &&
                  Number(form.intervalValue) === preset.value;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() =>
                      patchForm({
                        intervalUnit: preset.unit,
                        intervalValue: String(preset.value),
                      })
                    }
                    className={cn(
                      "h-6 cursor-pointer rounded-[6px] px-2 text-[11px] tabular-nums transition-colors duration-[120ms]",
                      active
                        ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                    )}
                  >
                    {preset.unit === "hours"
                      ? t("automations.editor.intervalPresetHours", { count: preset.value })
                      : t("automations.editor.intervalPresetMinutes", { count: preset.value })}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {(form.triggerMode === "daily" || form.triggerMode === "weekly") && (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-[12px] text-[var(--fg-muted)]">
                {t("automations.editor.timeLabel")}
              </span>
              <Input
                type="time"
                size="sm"
                tabular
                value={form.timeHm}
                onChange={(e) => patchForm({ timeHm: e.target.value })}
                className="w-32"
              />
            </div>
            {form.triggerMode === "weekly" && (
              <div className="flex flex-wrap items-center gap-1">
                {WEEKDAY_KEYS.map(({ day, key }) => {
                  const active = form.weekdays.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      onClick={() => handleToggleWeekday(day)}
                      className={cn(
                        "h-7 cursor-pointer rounded-[6px] border px-2 text-[11.5px] font-medium transition-colors duration-[120ms]",
                        active
                          ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_10%,transparent)] text-[var(--fg)]"
                          : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)] hover:text-[var(--fg)]",
                      )}
                    >
                      {t(`automations.weekdays.${key}`)}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => patchForm({ weekdays: [1, 2, 3, 4, 5] })}
                  className="ml-1 h-6 cursor-pointer rounded-[6px] px-2 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                >
                  {t("automations.editor.weekdaysPreset")}
                </button>
              </div>
            )}
          </div>
        )}

        {form.triggerMode === "cron" && (
          <label className="block space-y-1">
            <span className="text-[12px] text-[var(--fg-muted)]">
              {t("automations.editor.cronExprLabel")}
            </span>
            <Input
              mono
              size="sm"
              value={form.cronExpr}
              onChange={(e) => patchForm({ cronExpr: e.target.value })}
              placeholder="0 9 * * 1-5"
              className="w-full"
            />
          </label>
        )}

        {form.triggerMode === "once" && (
          <label className="block space-y-1">
            <span className="text-[12px] text-[var(--fg-muted)]">
              {t("automations.editor.onceAtLabel")}
            </span>
            <Input
              type="datetime-local"
              size="sm"
              value={form.onceLocal}
              onChange={(e) => patchForm({ onceLocal: e.target.value })}
              className="w-full sm:w-64"
            />
          </label>
        )}

        {/* Fixed-height quiet preview line to prevent layout shift */}
        {form.triggerMode !== "manual" && (
          <div className="flex min-h-[18px] flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
            {nextRunsPreview ? (
              nextRunsPreview.valid ? (
                <>
                  <span className="text-[var(--fg-subtle)]">
                    {t("automations.editor.next3Runs")}
                  </span>
                  <span className="font-mono tabular-nums text-[var(--fg-muted)]">
                    {nextRunsPreview.nextRuns
                      .map((ts) => new Date(ts).toLocaleString(i18n.language))
                      .join(" · ")}
                  </span>
                </>
              ) : (
                <span className="text-[var(--danger)]">
                  {nextRunsPreview.error ?? t("automations.editor.invalidTrigger")}
                </span>
              )
            ) : null}
          </div>
        )}
      </div>

      {/* Optional Source Sub-section */}
      <div className="space-y-2.5 p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <span className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("automations.editor.sourceSection")}
            </span>
            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
              {t("automations.editor.sourceSectionHint")}
            </p>
          </div>
          {canDryRun && form.sourceId && (
            <Button
              variant="secondary"
              size="sm"
              disabled={dryRunning}
              onClick={onDryRun}
            >
              <FlaskConical className="size-3.5" strokeWidth={1.5} />
              <span>{t("automations.editor.dryRun")}</span>
            </Button>
          )}
        </div>

        <Select
          value={form.sourceId || "__none__"}
          onValueChange={(v) => onSelectSource(v === "__none__" ? "" : v)}
          options={[
            { value: "__none__", label: t("automations.editor.noSource") },
            ...sources.map((s) => ({
              value: s.id,
              label: resolveSourceDisplayTitle(s.id, sources, t),
              ...(s.unavailableReason ? { description: t("automations.editor.sourceUnavailable") } : {}),
            })),
            ...(form.sourceId && !sources.some((s) => s.id === form.sourceId)
              ? [{ value: form.sourceId, label: resolveSourceDisplayTitle(form.sourceId, sources, t) }]
              : []),
          ]}
        />

        {selectedSourceObj?.unavailableReason && (
          <p role="alert" className="text-[11.5px] text-[var(--danger)]">
            {t(`automations.sources.${selectedSourceObj.id}.unavailable`, {
              defaultValue: selectedSourceObj.unavailableReason,
            })}
          </p>
        )}

        {form.sourceId && selectedSourceObj && (
          <AutomationSourceFields
            source={selectedSourceObj}
            configJson={form.sourceConfigJson}
            onChangeConfigJson={(sourceConfigJson) => patchForm({ sourceConfigJson })}
          />
        )}

        {form.sourceId && !selectedSourceObj && (
          <label className="block space-y-1">
            <span className="text-[11.5px] text-[var(--fg-muted)]">
              {t("automations.editor.sourceConfigLabel")}
            </span>
            <textarea
              rows={3}
              value={form.sourceConfigJson}
              onChange={(e) => patchForm({ sourceConfigJson: e.target.value })}
              className="ui-input w-full rounded-[8px] p-2.5 font-mono text-[12px] text-[var(--fg)]"
            />
          </label>
        )}

        <div className="ui-disclosure" data-open={dryRunResult ? "true" : "false"}>
          <div className="ui-disclosure-inner">
            {dryRunResult && (
              <div className="mt-2.5 max-h-[120px] overflow-y-auto border-t border-[var(--border)] pt-2.5 text-[12px]">
                <div className="mb-1 flex items-center justify-between text-[11.5px] text-[var(--fg-muted)]">
                  <span>{t("automations.editor.dryRunResultTitle")}</span>
                  <span className="tabular-nums">
                    {t("automations.editor.dryRunCount", {
                      count: dryRunResult.items.length,
                    })}
                  </span>
                </div>
                {dryRunResult.items.length === 0 ? (
                  <p className="text-[var(--fg-subtle)]">
                    {t("automations.editor.dryRunEmpty")}
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {dryRunResult.items.map((it) => (
                      <li
                        key={it.key}
                        className="flex items-center justify-between gap-2 truncate"
                      >
                        <span className="truncate text-[var(--fg)]">{it.title}</span>
                        <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]">
                          {it.key}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
