import { Code2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useAutomationsStore } from "../../store/automations-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { Select } from "../ui/select.tsx";
import { CommandArgsForm } from "./CommandArgsForm.tsx";
import { type AutomationFormState, parseCommandArgsJson } from "./automation-form-state.ts";
import {
  resolveCommandDisplayDescription,
  resolveCommandDisplayLabel,
} from "./automation-helpers.ts";
import { parseCommandArgFields, pickDeclaredArgs } from "./command-args.ts";

const CUSTOM = "__custom__";

export interface CommandActionFieldsProps {
  readonly form: AutomationFormState;
  readonly patchForm: (patch: Partial<AutomationFormState>) => void;
}

/**
 * Command action editor: pick a registered automation command, then edit its args
 * through a form generated from the command's `inputSchema`. Commands without a
 * schema (or typed by hand) are edited as raw JSON.
 */
export function CommandActionFields({ form, patchForm }: CommandActionFieldsProps) {
  const { t } = useTranslation();
  const actions = useAutomationsStore((s) => s.actions);
  const [jsonError, setJsonError] = useState<string | null>(null);

  const commands = actions.filter((a) => a.kind === "command");
  const selected = commands.find((a) => a.id === form.commandName.trim());
  const fields = parseCommandArgFields(selected?.inputSchema);
  const structured = Boolean(fields) && !form.commandRawMode;

  const toJson = (args: Readonly<Record<string, unknown>>) => JSON.stringify(args, null, 2);

  const selectCommand = (value: string) => {
    setJsonError(null);
    if (value === CUSTOM) {
      patchForm({
        commandName: selected ? "" : form.commandName,
        commandRawMode: true,
        commandArgsJson: form.commandRawMode ? form.commandArgsJson : toJson(form.commandArgs),
      });
      return;
    }
    const next = commands.find((a) => a.id === value);
    const nextFields = parseCommandArgFields(next?.inputSchema);
    // Args the previous command used but the new one does not declare would be rejected.
    const base = form.commandRawMode ? parseCommandArgsJson(form.commandArgsJson, t) : null;
    const args = pickDeclaredArgs(base?.ok ? base.args : form.commandArgs, nextFields);
    patchForm({
      commandName: value,
      commandArgs: args,
      commandRawMode: !nextFields,
      commandArgsJson: toJson(args),
    });
  };

  const toggleJson = () => {
    if (!form.commandRawMode) {
      setJsonError(null);
      patchForm({ commandRawMode: true, commandArgsJson: toJson(form.commandArgs) });
      return;
    }
    const parsed = parseCommandArgsJson(form.commandArgsJson, t);
    if (!parsed.ok) {
      setJsonError(parsed.error);
      return;
    }
    setJsonError(null);
    patchForm({ commandArgs: parsed.args, commandRawMode: false });
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <span className="block text-[12px] text-[var(--fg-muted)]">
          {t("automations.editor.commandPresetLabel")}
        </span>
        <Select
          aria-label={t("automations.editor.commandPresetLabel")}
          value={selected ? selected.id : CUSTOM}
          onValueChange={selectCommand}
          options={[
            ...commands.map((a) => {
              const description = resolveCommandDisplayDescription(a.id, a.description, t);
              return {
                value: a.id,
                label: resolveCommandDisplayLabel(a.id, t),
                ...(description ? { description } : {}),
              };
            }),
            { value: CUSTOM, label: t("automations.editor.commandPresetCustom") },
          ]}
        />
      </div>

      {!selected && (
        <label className="block space-y-1">
          <span className="text-[12px] text-[var(--fg-muted)]">
            {t("automations.editor.commandLabel")}
          </span>
          <Input
            mono
            size="sm"
            value={form.commandName}
            onChange={(e) => patchForm({ commandName: e.target.value })}
            placeholder="github.start"
            className="w-full"
          />
        </label>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] text-[var(--fg-muted)]">
            {t("automations.editor.commandArgsLabel")}
          </span>
          {fields && (
            <IconButton
              small
              label={t(
                form.commandRawMode
                  ? "automations.editor.commandArgsFormToggle"
                  : "automations.editor.commandArgsJsonToggle",
              )}
              active={form.commandRawMode}
              onClick={toggleJson}
            >
              <Code2 className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
        {structured && fields ? (
          <CommandArgsForm
            commandId={selected?.id}
            fields={fields}
            args={form.commandArgs}
            onChange={(commandArgs) => patchForm({ commandArgs })}
          />
        ) : (
          <>
            <textarea
              rows={4}
              aria-label={t("automations.editor.commandArgsLabel")}
              value={form.commandArgsJson}
              onChange={(e) =>
                patchForm({ commandArgsJson: e.target.value, commandRawMode: true })
              }
              className="ui-input w-full rounded-[8px] p-2.5 font-mono text-[12px] text-[var(--fg)]"
            />
            {jsonError ? (
              <p className="text-[11.5px] text-[var(--danger)]">{jsonError}</p>
            ) : (
              !fields && (
                <p className="text-[11px] leading-relaxed text-[var(--fg-subtle)]">
                  {t("automations.editor.commandArgsRawOnlyHint")}
                </p>
              )
            )}
          </>
        )}
      </div>
    </div>
  );
}
