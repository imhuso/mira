import { AlertTriangle, Code2, Plus, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type { AutomationSourceView } from "../../store/automations-store.ts";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import {
  parseSourceSchemaFields,
  resolveSourceDisplayDescription,
} from "./automation-helpers.ts";

const GITHUB_AUTHOR_ROLES = ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"] as const;

export interface AutomationSourceFieldsProps {
  readonly source: AutomationSourceView;
  readonly configJson: string;
  readonly onChangeConfigJson: (nextJson: string) => void;
}

function StringTagArrayInput({
  values,
  placeholder,
  onChange,
}: {
  readonly values: readonly string[];
  readonly placeholder?: string;
  readonly onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");

  const commitDraft = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (!values.includes(trimmed)) {
      onChange([...values, trimmed]);
    }
    setDraft("");
  };

  return (
    <div className="flex min-h-[30px] flex-wrap items-center gap-1.5 rounded-[8px] border border-[var(--border)] bg-[var(--control-bg)] px-2 py-1 shadow-[var(--shadow-field)] transition-colors duration-[120ms] focus-within:border-[var(--border-strong)]">
      {values.map((tag) => (
        <span
          key={tag}
          className="inline-flex h-[20px] items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface-raised)] pr-1 pl-1.5 font-mono text-[11px] text-[var(--fg)]"
        >
          <span>{tag}</span>
          <button
            type="button"
            onClick={() => onChange(values.filter((v) => v !== tag))}
            className="inline-flex size-3.5 cursor-pointer items-center justify-center rounded-[3px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <X className="size-2.5" strokeWidth={1.75} />
          </button>
        </span>
      ))}
      <div className="inline-flex min-w-[120px] flex-1 items-center gap-1">
        <input
          type="text"
          value={draft}
          placeholder={values.length === 0 ? placeholder : ""}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              commitDraft(draft);
            } else if (e.key === "Backspace" && draft.length === 0 && values.length > 0) {
              onChange(values.slice(0, -1));
            }
          }}
          onBlur={() => {
            if (draft.trim()) commitDraft(draft);
          }}
          className="h-5 min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)]"
        />
        {draft.trim().length > 0 && (
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              commitDraft(draft);
            }}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[4px] text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <Plus className="size-3" strokeWidth={1.75} />
          </button>
        )}
      </div>
    </div>
  );
}

export function AutomationSourceFields({
  source,
  configJson,
  onChangeConfigJson,
}: AutomationSourceFieldsProps) {
  const { t } = useTranslation();
  const schemaFields = parseSourceSchemaFields(source.configSchema);
  const [rawMode, setRawMode] = useState(false);

  let parsedObj: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(configJson || "{}");
    if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
      parsedObj = candidate as Record<string, unknown>;
    }
  } catch {
    parsedObj = null;
  }

  const securityWarning =
    source.id === "github.issues.new" &&
    parsedObj !== null &&
    (!Array.isArray(parsedObj.labels) || parsedObj.labels.length === 0) &&
    (!Array.isArray(parsedObj.authors) || parsedObj.authors.length === 0);

  const labelList = Array.isArray(parsedObj?.labels)
    ? (parsedObj.labels as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  const authorList = Array.isArray(parsedObj?.authors)
    ? (parsedObj.authors as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  // The backend description is static; describe the filters actually configured instead.
  const dynamicDescription =
    source.id === "github.issues.new" && parsedObj !== null
      ? labelList.length > 0 && authorList.length > 0
        ? t("automations.sourceHint.labelsAndAuthors", {
            labels: labelList.join(", "),
            authors: authorList.join(", "),
          })
        : labelList.length > 0
          ? t("automations.sourceHint.labelsOnly", { labels: labelList.join(", ") })
          : authorList.length > 0
            ? t("automations.sourceHint.authorsOnly", { authors: authorList.join(", ") })
            : t("automations.sourceHint.none")
      : null;

  const updateField = (key: string, val: unknown) => {
    const next = { ...(parsedObj ?? {}) };
    if (val === undefined || (typeof val === "string" && val.trim() === "")) {
      delete next[key];
    } else {
      next[key] = val;
    }
    onChangeConfigJson(JSON.stringify(next, null, 2));
  };

  const canRenderStructured = Boolean(schemaFields && parsedObj !== null && !rawMode);

  const resolvedDescription = dynamicDescription ?? resolveSourceDisplayDescription(source, t);

  return (
    <div className="space-y-2.5 pt-1">
      {resolvedDescription && (
        <div className="flex items-start justify-between gap-3">
          <p className="text-[11.5px] leading-relaxed text-[var(--fg-muted)]">
            {resolvedDescription}
          </p>
          {schemaFields && (
            <button
              type="button"
              onClick={() => setRawMode((v) => !v)}
              className={cn(
                "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11px] transition-colors duration-[120ms]",
                rawMode
                  ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                  : "text-[var(--fg-subtle)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
              )}
            >
              <Code2 className="size-3" strokeWidth={1.5} />
              <span>JSON</span>
            </button>
          )}
        </div>
      )}

      {securityWarning && (
        <div className="flex items-start gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} />
          <span>{t("automations.editor.githubFilterWarning")}</span>
        </div>
      )}

      {canRenderStructured && schemaFields && parsedObj ? (
        <div className="space-y-2.5">
          {schemaFields.map((field) => {
            const rawVal =
              parsedObj[field.key] !== undefined ? parsedObj[field.key] : field.defaultValue;
            const labelText = t(`automations.sourceFields.${field.key}`, {
              defaultValue: field.description ?? field.key,
            });

            if (
              source.id === "github.issues.new" &&
              field.key === "authors" &&
              field.kind === "string-array"
            ) {
              const selectedRoles = Array.isArray(rawVal)
                ? rawVal.filter((x): x is string => typeof x === "string")
                : [];
              return (
                <div key={field.key} className="space-y-1">
                  <span className="block text-[12px] text-[var(--fg-muted)]">{labelText}</span>
                  <div className="flex flex-wrap gap-1.5">
                    {GITHUB_AUTHOR_ROLES.map((role) => {
                      const active = selectedRoles.includes(role);
                      return (
                        <button
                          key={role}
                          type="button"
                          onClick={() => {
                            const next = active
                              ? selectedRoles.filter((r) => r !== role)
                              : [...selectedRoles, role];
                            updateField(field.key, next);
                          }}
                          className={cn(
                            "h-7 cursor-pointer rounded-[6px] border px-2.5 text-[11.5px] font-medium transition-colors duration-[120ms]",
                            active
                              ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_10%,transparent)] text-[var(--fg)]"
                              : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)] hover:text-[var(--fg)]",
                          )}
                        >
                          {t(`automations.authorRoles.${role}`, {
                            defaultValue: role,
                          })}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            }

            if (source.id === "command" && field.key === "script") {
              return (
                <label key={field.key} className="block space-y-1">
                  <span className="block text-[12px] text-[var(--fg-muted)]">{labelText}</span>
                  <Input
                    mono
                    size="sm"
                    type="text"
                    value={typeof rawVal === "string" ? rawVal : ""}
                    placeholder={t("automations.editor.commandScriptPlaceholder")}
                    onChange={(e) => updateField(field.key, e.target.value)}
                    className="w-full"
                  />
                  <p className="text-[11px] leading-relaxed text-[var(--fg-subtle)]">
                    {t("automations.editor.commandScriptHint")}
                  </p>
                </label>
              );
            }

            if (source.id === "command" && field.key === "sha256") {
              return (
                <label key={field.key} className="block space-y-1">
                  <span className="block text-[12px] text-[var(--fg-muted)]">{labelText}</span>
                  <Input
                    mono
                    size="sm"
                    type="text"
                    value={typeof rawVal === "string" ? rawVal : ""}
                    placeholder={t("automations.editor.commandSha256Placeholder")}
                    onChange={(e) => updateField(field.key, e.target.value)}
                    className="w-full"
                  />
                  <p className="text-[11px] leading-relaxed text-[var(--fg-subtle)]">
                    {t("automations.editor.commandSha256Hint")}
                  </p>
                </label>
              );
            }

            if (source.id === "command" && field.key === "timeoutSec") {
              return (
                <label key={field.key} className="block space-y-1">
                  <span className="block text-[12px] text-[var(--fg-muted)]">{labelText}</span>
                  <div className="flex items-center gap-2">
                    <Input
                      size="sm"
                      type="number"
                      min={1}
                      max={600}
                      tabular
                      value={rawVal !== undefined && rawVal !== null ? String(rawVal) : ""}
                      placeholder="60"
                      onChange={(e) =>
                        updateField(
                          field.key,
                          e.target.value === "" ? undefined : Number(e.target.value),
                        )
                      }
                      className="w-28"
                    />
                    <span className="text-[11.5px] text-[var(--fg-subtle)]">
                      {t("automations.editor.timeoutSecHint")}
                    </span>
                  </div>
                </label>
              );
            }

            if (field.kind === "string-array") {
              const arr = Array.isArray(rawVal)
                ? rawVal.filter((x): x is string => typeof x === "string")
                : [];
              return (
                <div key={field.key} className="space-y-1">
                  <span className="block text-[12px] text-[var(--fg-muted)]">{labelText}</span>
                  <StringTagArrayInput
                    values={arr}
                    placeholder={
                      source.id === "command" && field.key === "args"
                        ? t("automations.editor.commandArgsPlaceholder")
                        : t("automations.editor.tagInputPlaceholder")
                    }
                    onChange={(next) => updateField(field.key, next)}
                  />
                </div>
              );
            }

            if (field.kind === "string-enum" && field.options) {
              const currentStr =
                typeof rawVal === "string" && field.options.includes(rawVal)
                  ? rawVal
                  : (field.options[0] ?? "");
              const enumOptions = field.options.map((opt) => ({
                value: opt,
                label: t(`automations.sourceFieldOptions.${field.key}.${opt}`, {
                  defaultValue: opt,
                }),
              }));
              return (
                <div key={field.key} className="space-y-1">
                  <span className="block text-[12px] text-[var(--fg-muted)]">{labelText}</span>
                  {enumOptions.length <= 4 ? (
                    <SegmentedControl
                      size="sm"
                      value={currentStr}
                      onValueChange={(val) => updateField(field.key, val)}
                      options={enumOptions}
                    />
                  ) : (
                    <Select
                      value={currentStr}
                      onValueChange={(val) => updateField(field.key, val)}
                      options={enumOptions}
                    />
                  )}
                </div>
              );
            }

            if (field.kind === "boolean") {
              return (
                <div key={field.key} className="flex items-center justify-between py-0.5">
                  <span className="text-[12px] text-[var(--fg)]">{labelText}</span>
                  <Switch
                    checked={Boolean(rawVal)}
                    onCheckedChange={(checked) => updateField(field.key, checked)}
                  />
                </div>
              );
            }

            return (
              <label key={field.key} className="block space-y-1">
                <span className="block text-[12px] text-[var(--fg-muted)]">{labelText}</span>
                <Input
                  size="sm"
                  type={field.kind === "number" ? "number" : "text"}
                  value={rawVal !== undefined && rawVal !== null ? String(rawVal) : ""}
                  placeholder={t("automations.editor.optionalPlaceholder")}
                  onChange={(e) =>
                    updateField(
                      field.key,
                      field.kind === "number"
                        ? e.target.value === ""
                          ? undefined
                          : Number(e.target.value)
                        : e.target.value,
                    )
                  }
                  className="w-full"
                />
              </label>
            );
          })}
        </div>
      ) : (
        <label className="block space-y-1">
          <span className="text-[11.5px] text-[var(--fg-muted)]">
            {t("automations.editor.sourceConfigLabel")}
          </span>
          <textarea
            rows={4}
            value={configJson}
            onChange={(e) => onChangeConfigJson(e.target.value)}
            className="ui-input w-full rounded-[8px] p-2.5 font-mono text-[12px] text-[var(--fg)]"
          />
        </label>
      )}
    </div>
  );
}
