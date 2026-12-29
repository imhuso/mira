import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { PermissionPicker } from "../PermissionPicker.tsx";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";
import { CommandActionFields } from "./CommandActionFields.tsx";
import { insertTokenAtSelection } from "./automation-helpers.ts";
import type { AutomationFormState } from "./automation-form-state.ts";

export interface AutomationActionSectionProps {
  readonly form: AutomationFormState;
  readonly patchForm: (patch: Partial<AutomationFormState>) => void;
  readonly variableTokens: readonly string[];
}

export function AutomationActionSection({
  form,
  patchForm,
  variableTokens,
}: AutomationActionSectionProps) {
  const { t } = useTranslation();
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const notifyTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const handleInsertVariable = (target: "prompt" | "notify", token: string) => {
    const el = target === "prompt" ? promptTextareaRef.current : notifyTextareaRef.current;
    const current = target === "prompt" ? form.promptText : form.notifyMessage;
    const { nextText, nextCursor } = insertTokenAtSelection(
      current,
      token,
      el?.selectionStart,
      el?.selectionEnd,
    );
    if (target === "prompt") {
      patchForm({ promptText: nextText });
    } else {
      patchForm({ notifyMessage: nextText });
    }
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  return (
    <section className="divide-y divide-[var(--border)] rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
      <div className="space-y-3 p-4">
        <span className="block text-[12.5px] font-medium text-[var(--fg)]">
          {t("automations.editor.actionSection")}
        </span>

        <SegmentedControl
          size="sm"
          fullWidth
          value={form.actionKind}
          onValueChange={(actionKind) => patchForm({ actionKind })}
          options={[
            { value: "prompt", label: t("automations.action.prompt") },
            { value: "command", label: t("automations.action.command") },
            { value: "notify", label: t("automations.action.notify") },
          ]}
        />

        {form.actionKind === "prompt" && (
          <div className="space-y-1.5">
            <span className="block text-[12px] text-[var(--fg-muted)]">
              {t("automations.editor.promptLabel")}
            </span>
            <textarea
              ref={promptTextareaRef}
              rows={4}
              value={form.promptText}
              onChange={(e) => patchForm({ promptText: e.target.value })}
              placeholder={t("automations.editor.promptPlaceholder")}
              className="ui-input w-full rounded-[8px] p-2.5 text-[12.5px] leading-relaxed text-[var(--fg)]"
            />
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              <span className="text-[11px] text-[var(--fg-subtle)]">
                {t("automations.editor.templateVarsHint")}
              </span>
              {variableTokens.map((token) => (
                <button
                  key={token}
                  type="button"
                  onClick={() => handleInsertVariable("prompt", token)}
                  className="cursor-pointer rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] hover:text-[var(--fg)]"
                >
                  {token}
                </button>
              ))}
            </div>
          </div>
        )}

        {form.actionKind === "command" && (
          <CommandActionFields form={form} patchForm={patchForm} />
        )}

        {form.actionKind === "notify" && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-[var(--fg-muted)]">
                {t("automations.editor.notifyMessageLabel")}
              </span>
              <span className="text-[11px] text-[var(--fg-subtle)]">
                {t("automations.editor.unifiedNotifyHint")}
              </span>
            </div>
            <textarea
              ref={notifyTextareaRef}
              rows={3}
              value={form.notifyMessage}
              onChange={(e) => patchForm({ notifyMessage: e.target.value })}
              placeholder={t("automations.editor.notifyMessagePlaceholder")}
              className="ui-input w-full rounded-[8px] p-2.5 text-[12.5px] leading-relaxed text-[var(--fg)]"
            />
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              <span className="text-[11px] text-[var(--fg-subtle)]">
                {t("automations.editor.templateVarsHint")}
              </span>
              {variableTokens.map((token) => (
                <button
                  key={token}
                  type="button"
                  onClick={() => handleInsertVariable("notify", token)}
                  className="cursor-pointer rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] hover:text-[var(--fg)]"
                >
                  {token}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Prompt Execution Settings Rows */}
      {form.actionKind === "prompt" && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-[12.5px] text-[var(--fg)]">
              {t("automations.editor.modelLabel")}
            </span>
            <UnifiedModelEffortControl
              value={form.modelRef}
              effortValue={form.effortValue}
              onModelChange={(ref, effort) => {
                patchForm({
                  modelRef: ref,
                  ...(effort !== undefined ? { effortValue: effort } : {}),
                });
              }}
              onEffortChange={(effortValue) => patchForm({ effortValue })}
              size="sm"
            />
          </div>

          <div className="space-y-1.5 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[12.5px] text-[var(--fg)]">
                {t("automations.editor.permissionLabel")}
              </span>
              <PermissionPicker
                triggerVariant="select"
                side="bottom"
                align="end"
                value={form.permissionMode}
                onChange={(permissionMode) => patchForm({ permissionMode })}
              />
            </div>
            <p className="text-[11.5px] text-[var(--fg-muted)]">
              {t(
                `automations.permissionHint.${form.permissionMode === "review" ? "default" : form.permissionMode}`,
              )}
            </p>
          </div>

          <label className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3">
            <span className="text-[12.5px] text-[var(--fg)]">
              {t("automations.editor.worktreeToggle")}
            </span>
            <Switch
              checked={form.worktree}
              onCheckedChange={(worktree) => patchForm({ worktree })}
            />
          </label>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-[12.5px] text-[var(--fg)]">
              {t("automations.editor.teamModeLabel")}
            </span>
            <SegmentedControl
              size="sm"
              ariaLabel={t("automations.editor.teamModeLabel")}
              value={
                form.launch.teamMode === undefined ? "default" : form.launch.teamMode ? "on" : "off"
              }
              onValueChange={(next) => {
                const { teamMode: _previous, ...rest } = form.launch;
                patchForm({
                  launch: next === "default" ? rest : { ...rest, teamMode: next === "on" },
                });
              }}
              options={[
                { value: "default", label: t("automations.editor.teamModeDefault") },
                { value: "on", label: t("automations.editor.teamModeOn") },
                { value: "off", label: t("automations.editor.teamModeOff") },
              ]}
            />
          </div>
        </>
      )}
    </section>
  );
}
