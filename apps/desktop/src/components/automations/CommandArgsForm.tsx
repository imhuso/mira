import { RotateCcw } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PERMISSION_MODES, PermissionPicker, type PermissionMode } from "../PermissionPicker.tsx";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { parseRefString } from "../models/presets.ts";
import { splitModelAndEffort } from "../settings/config-layer-utils.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { Select } from "../ui/select.tsx";
import { formatModelRefToString } from "./automation-form-state.ts";
import {
  resolveCommandArgDescription,
  resolveCommandArgLabel,
  resolveCommandArgOptionLabel,
} from "./automation-helpers.ts";
import { type CommandArgField, coerceNumberArg, otherArgKeys } from "./command-args.ts";

const INHERIT = "__inherit__";

export interface CommandArgsFormProps {
  readonly commandId?: string;
  readonly fields: readonly CommandArgField[];
  readonly args: Readonly<Record<string, unknown>>;
  readonly onChange: (next: Record<string, unknown>) => void;
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.some((m) => m.id === value);
}

/** Schema-driven editor for a command action's args (one control per `inputSchema` property). */
export function CommandArgsForm({ commandId, fields, args, onChange }: CommandArgsFormProps) {
  const { t } = useTranslation();
  const others = otherArgKeys(args, fields);

  const setArg = (key: string, value: unknown) => {
    const next = { ...args };
    if (value === undefined || value === "") delete next[key];
    else next[key] = value;
    onChange(next);
  };

  return (
    <div className="space-y-3">
      {fields.map((field) => (
        <ArgRow key={field.key} commandId={commandId} field={field}>
          <ArgControl commandId={commandId} field={field} value={args[field.key]} setArg={setArg} />
        </ArgRow>
      ))}
      {others.length > 0 && (
        <div className="space-y-1">
          <span className="block text-[12px] text-[var(--fg-muted)]">
            {t("automations.editor.commandArgsOther")}
          </span>
          <dl className="space-y-0.5 font-mono text-[11.5px]">
            {others.map((key) => (
              <div key={key} className="flex min-w-0 gap-2">
                <dt className="shrink-0 text-[var(--fg-muted)]">{key}</dt>
                <dd className="min-w-0 break-all text-[var(--fg)]">{JSON.stringify(args[key])}</dd>
              </div>
            ))}
          </dl>
          <p className="text-[11px] text-[var(--fg-subtle)]">
            {t("automations.editor.commandArgsOtherHint")}
          </p>
        </div>
      )}
    </div>
  );
}

function ArgRow({
  commandId,
  field,
  children,
}: {
  readonly commandId?: string;
  readonly field: CommandArgField;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation();
  const inline = field.kind !== "string" && field.kind !== "multiline" && field.kind !== "number";
  const label = resolveCommandArgLabel(commandId, field.key, t);
  const description = resolveCommandArgDescription(commandId, field.key, field.description, t);
  return (
    <div className={inline ? "flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5" : "space-y-1"}>
      <div className="min-w-0">
        <span className="flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--fg)]">
          <span className={label === field.key ? "font-mono" : "font-medium"}>{label}</span>
          {label !== field.key && (
            <span className="font-mono text-[10.5px] text-[var(--fg-subtle)]">{field.key}</span>
          )}
          {field.required && (
            <span className="font-sans text-[11px] text-[var(--fg-subtle)]">
              {t("automations.editor.commandArgRequired")}
            </span>
          )}
        </span>
        {description && (
          <p className="text-[11px] leading-4 text-[var(--fg-subtle)]">{description}</p>
        )}
      </div>
      {children}
    </div>
  );
}

function ArgControl({
  commandId,
  field,
  value,
  setArg,
}: {
  readonly commandId?: string;
  readonly field: CommandArgField;
  readonly value: unknown;
  readonly setArg: (key: string, value: unknown) => void;
}) {
  const { t } = useTranslation();
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  const ariaLabel = resolveCommandArgLabel(commandId, field.key, t);

  switch (field.kind) {
    case "boolean":
      return (
        <Select
          size="sm"
          aria-label={ariaLabel}
          value={value === true ? "true" : value === false ? "false" : INHERIT}
          onValueChange={(v) => setArg(field.key, v === INHERIT ? undefined : v === "true")}
          options={[
            { value: INHERIT, label: t("automations.editor.commandArgInherit") },
            { value: "true", label: t("automations.editor.commandArgOn") },
            { value: "false", label: t("automations.editor.commandArgOff") },
          ]}
        />
      );
    case "enum":
      return (
        <Select
          size="sm"
          aria-label={ariaLabel}
          value={typeof value === "string" && field.options?.includes(value) ? value : INHERIT}
          onValueChange={(v) => setArg(field.key, v === INHERIT ? undefined : v)}
          options={[
            { value: INHERIT, label: t("automations.editor.commandArgInherit") },
            ...(field.options ?? []).map((opt) => ({
              value: opt,
              label: resolveCommandArgOptionLabel(field.key, opt, t),
            })),
          ]}
        />
      );
    case "model": {
      const { modelRef, effort } = splitModelAndEffort(typeof value === "string" ? value : "");
      const ref = modelRef ? parseRefString(modelRef) : null;
      return (
        <UnifiedModelEffortControl
          size="sm"
          value={ref}
          effortValue={effort ?? null}
          onModelChange={(nextRef, nextEffort) =>
            setArg(field.key, formatModelRefToString(nextRef, nextEffort ?? effort))
          }
          onEffortChange={(level) => setArg(field.key, formatModelRefToString(ref, level))}
        />
      );
    }
    case "permission":
      return (
        <div className="flex items-center gap-1">
          {isPermissionMode(value) && (
            <IconButton
              small
              label={t("automations.editor.commandArgReset")}
              onClick={() => setArg(field.key, undefined)}
            >
              <RotateCcw className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
          <PermissionPicker
            triggerVariant="select"
            side="bottom"
            align="end"
            {...(isPermissionMode(value) ? { value } : {})}
            onChange={(mode) => setArg(field.key, mode)}
          />
        </div>
      );
    case "multiline":
      return (
        <textarea
          rows={3}
          aria-label={ariaLabel}
          value={text}
          onChange={(e) => setArg(field.key, e.target.value)}
          className="ui-input w-full rounded-[8px] p-2.5 text-[12.5px] leading-relaxed text-[var(--fg)]"
        />
      );
    case "number":
      return (
        <Input
          size="sm"
          mono
          tabular
          aria-label={ariaLabel}
          value={text}
          onChange={(e) => setArg(field.key, coerceNumberArg(e.target.value))}
          className="w-full"
        />
      );
    case "string":
      return (
        <Input
          size="sm"
          aria-label={ariaLabel}
          value={text}
          onChange={(e) => setArg(field.key, e.target.value)}
          className="w-full"
        />
      );
  }
}
