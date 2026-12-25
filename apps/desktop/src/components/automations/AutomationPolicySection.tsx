import { ChevronRight } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { FieldHint } from "../ui/field-hint.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import type { AutomationFormState } from "./automation-form-state.ts";

export interface AutomationPolicySectionProps {
  readonly form: AutomationFormState;
  readonly patchForm: (patch: Partial<AutomationFormState>) => void;
}

export function AutomationPolicySection({ form, patchForm }: AutomationPolicySectionProps) {
  const { t } = useTranslation();
  const uid = useId();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const policySummaryText = useMemo(() => {
    const overlapLabel =
      form.overlap === "skip"
        ? t("automations.policy.overlapSkip")
        : form.overlap === "queue"
          ? t("automations.policy.overlapQueue")
          : t("automations.policy.overlapParallel");
    const catchUpLabel =
      form.catchUp === "once"
        ? t("automations.policy.catchUpOnce")
        : t("automations.policy.catchUpSkip");
    return `${overlapLabel} · ${catchUpLabel} · ${t("automations.editor.intervalPresetMinutes", { count: Math.max(1, Number(form.runTimeoutMinutes) || 120) })}`;
  }, [form.overlap, form.catchUp, form.runTimeoutMinutes, t]);

  return (
    <section className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
      <button
        type="button"
        onClick={() => setAdvancedOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)]"
      >
        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
          <ChevronRight
            className={cn(
              "size-3.5 text-[var(--fg-muted)] transition-transform duration-[160ms] ease-[var(--ease)]",
              advancedOpen && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <span>{t("automations.editor.advancedSection")}</span>
        </div>
        <span className="truncate text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
          {policySummaryText}
        </span>
      </button>

      <div
        className="ui-disclosure"
        data-open={advancedOpen ? "true" : "false"}
        inert={!advancedOpen || undefined}
      >
        <div className="ui-disclosure-inner">
          <div className="space-y-3.5 border-t border-[var(--border)] p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <span className="flex items-center gap-1 text-[12px] text-[var(--fg-muted)]">
                  {t("automations.policy.overlap")}
                  <FieldHint
                    label={t("automations.policy.overlap")}
                    content={t("automations.policy.hints.overlap")}
                  />
                </span>
                <SegmentedControl
                  size="sm"
                  fullWidth
                  value={form.overlap}
                  onValueChange={(overlap) => patchForm({ overlap })}
                  options={[
                    { value: "skip", label: t("automations.policy.overlapSkip") },
                    { value: "queue", label: t("automations.policy.overlapQueue") },
                    { value: "parallel", label: t("automations.policy.overlapParallel") },
                  ]}
                />
              </div>

              <div className="space-y-1">
                <span className="flex items-center gap-1 text-[12px] text-[var(--fg-muted)]">
                  {t("automations.policy.catchUp")}
                  <FieldHint
                    label={t("automations.policy.catchUp")}
                    content={t("automations.policy.hints.catchUp")}
                  />
                </span>
                <SegmentedControl
                  size="sm"
                  fullWidth
                  value={form.catchUp}
                  onValueChange={(catchUp) => patchForm({ catchUp })}
                  options={[
                    { value: "once", label: t("automations.policy.catchUpOnce") },
                    { value: "skip", label: t("automations.policy.catchUpSkip") },
                  ]}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <label
                    htmlFor={`${uid}-timeoutMinutes`}
                    className="text-[11.5px] text-[var(--fg-muted)]"
                  >
                    {t("automations.policy.timeoutMinutes")}
                  </label>
                  <FieldHint
                    label={t("automations.policy.timeoutMinutes")}
                    content={t("automations.policy.hints.timeoutMinutes")}
                  />
                </div>
                <Input
                  id={`${uid}-timeoutMinutes`}
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  value={form.runTimeoutMinutes}
                  onChange={(e) => patchForm({ runTimeoutMinutes: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <label
                    htmlFor={`${uid}-maxFailures`}
                    className="text-[11.5px] text-[var(--fg-muted)]"
                  >
                    {t("automations.policy.maxFailures")}
                  </label>
                  <FieldHint
                    label={t("automations.policy.maxFailures")}
                    content={t("automations.policy.hints.maxFailures")}
                  />
                </div>
                <Input
                  id={`${uid}-maxFailures`}
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  value={form.maxConsecutiveFailures}
                  onChange={(e) => patchForm({ maxConsecutiveFailures: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <label
                    htmlFor={`${uid}-maxItemsPerRun`}
                    className="text-[11.5px] text-[var(--fg-muted)]"
                  >
                    {t("automations.policy.maxItemsPerRun")}
                  </label>
                  <FieldHint
                    label={t("automations.policy.maxItemsPerRun")}
                    content={t("automations.policy.hints.maxItemsPerRun")}
                  />
                </div>
                <Input
                  id={`${uid}-maxItemsPerRun`}
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  value={form.maxItemsPerRun}
                  onChange={(e) => patchForm({ maxItemsPerRun: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <label
                    htmlFor={`${uid}-maxActiveSessions`}
                    className="text-[11.5px] text-[var(--fg-muted)]"
                  >
                    {t("automations.policy.maxActiveSessions")}
                  </label>
                  <FieldHint
                    label={t("automations.policy.maxActiveSessions")}
                    content={t("automations.policy.hints.maxActiveSessions")}
                  />
                </div>
                <Input
                  id={`${uid}-maxActiveSessions`}
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  value={form.maxActiveSessions}
                  onChange={(e) => patchForm({ maxActiveSessions: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <label
                    htmlFor={`${uid}-maxRunsPerDay`}
                    className="text-[11.5px] text-[var(--fg-muted)]"
                  >
                    {t("automations.policy.maxRunsPerDay")}
                  </label>
                  <FieldHint
                    label={t("automations.policy.maxRunsPerDay")}
                    content={t("automations.policy.hints.maxRunsPerDay")}
                  />
                </div>
                <Input
                  id={`${uid}-maxRunsPerDay`}
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  placeholder="∞"
                  value={form.maxRunsPerDay}
                  onChange={(e) => patchForm({ maxRunsPerDay: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <label
                    htmlFor={`${uid}-maxTokensPerRun`}
                    className="text-[11.5px] text-[var(--fg-muted)]"
                  >
                    {t("automations.policy.maxTokensPerRun")}
                  </label>
                  <FieldHint
                    label={t("automations.policy.maxTokensPerRun")}
                    content={t("automations.policy.hints.maxTokensPerRun")}
                  />
                </div>
                <Input
                  id={`${uid}-maxTokensPerRun`}
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  placeholder="∞"
                  value={form.maxTokensPerRun}
                  onChange={(e) => patchForm({ maxTokensPerRun: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <label
                    htmlFor={`${uid}-maxTokensPerDay`}
                    className="text-[11.5px] text-[var(--fg-muted)]"
                  >
                    {t("automations.policy.maxTokensPerDay")}
                  </label>
                  <FieldHint
                    label={t("automations.policy.maxTokensPerDay")}
                    content={t("automations.policy.hints.maxTokensPerDay")}
                  />
                </div>
                <Input
                  id={`${uid}-maxTokensPerDay`}
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  placeholder="∞"
                  value={form.maxTokensPerDay}
                  onChange={(e) => patchForm({ maxTokensPerDay: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1">
                <span className="flex items-center gap-1 text-[11.5px] text-[var(--fg-muted)]">
                  {t("automations.policy.activeWindow")}
                  <FieldHint
                    label={t("automations.policy.activeWindow")}
                    content={t("automations.policy.hints.activeWindow")}
                  />
                </span>
                <div className="flex items-center gap-1.5">
                  <Input
                    type="time"
                    size="sm"
                    tabular
                    value={form.activeFrom}
                    onChange={(e) => patchForm({ activeFrom: e.target.value })}
                    className="w-full"
                  />
                  <span className="text-[11px] text-[var(--fg-subtle)]">–</span>
                  <Input
                    type="time"
                    size="sm"
                    tabular
                    value={form.activeTo}
                    onChange={(e) => patchForm({ activeTo: e.target.value })}
                    className="w-full"
                  />
                </div>
              </div>
            </div>

            {form.sourceId && (
              <div className="space-y-1">
                <span className="flex items-center gap-1 text-[12px] text-[var(--fg-muted)]">
                  {t("automations.policy.baseline")}
                  <FieldHint
                    label={t("automations.policy.baseline")}
                    content={t("automations.policy.hints.baseline")}
                  />
                </span>
                <SegmentedControl
                  size="sm"
                  fullWidth
                  value={form.baseline}
                  onValueChange={(baseline) => patchForm({ baseline })}
                  options={[
                    { value: "skip-existing", label: t("automations.policy.baselineSkip") },
                    { value: "process-existing", label: t("automations.policy.baselineProcess") },
                  ]}
                />
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] text-[var(--fg-muted)]">
                  {t("automations.policy.notifyEventsLabel")}
                </span>
                <span className="text-[11px] text-[var(--fg-subtle)]">
                  {t("automations.editor.unifiedNotifyHint")}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(["started", "finished", "failed"] as const).map((ev) => {
                  const active = form.policyNotifyOn.includes(ev);
                  return (
                    <button
                      key={ev}
                      type="button"
                      onClick={() =>
                        patchForm({
                          policyNotifyOn: active
                            ? form.policyNotifyOn.filter((x) => x !== ev)
                            : [...form.policyNotifyOn, ev],
                        })
                      }
                      className={cn(
                        "h-7 cursor-pointer rounded-[6px] border px-2.5 text-[11.5px] font-medium transition-colors duration-[120ms]",
                        active
                          ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_10%,transparent)] text-[var(--fg)]"
                          : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)] hover:text-[var(--fg)]",
                      )}
                    >
                      {t(`automations.policy.notifyOn.${ev}`)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
