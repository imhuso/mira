import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { parseRefString } from "../models/presets.ts";
import { type PermissionMode, PermissionPicker } from "../PermissionPicker.tsx";
import { joinModelAndEffort, splitModelAndEffort } from "../settings/config-layer-utils.ts";
import { SettingsCard, SettingsRow } from "../settings/settings-layout.tsx";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import {
  type LocalizedPlugin,
  type PluginSchemaProperty,
  type PluginSettingsSnapshot,
  resolvePluginEnumLabel,
  resolvePluginFieldText,
} from "./plugin-types.ts";

const PERMISSION_MODES: readonly PermissionMode[] = ["review", "default", "auto", "turbo"];

type SaveField = (key: string, value: unknown) => Promise<boolean>;

interface FieldProps {
  readonly plugin: LocalizedPlugin;
  readonly field: string;
  readonly meta: PluginSchemaProperty;
  readonly value: unknown;
  readonly busy: boolean;
  readonly onSave: SaveField;
}

export function PluginSettingsForm({
  plugin,
  snapshot,
  busyId,
  onSaveField,
}: {
  readonly plugin: LocalizedPlugin;
  readonly snapshot: PluginSettingsSnapshot;
  readonly busyId: string | null;
  readonly onSaveField: SaveField;
}) {
  return (
    <SettingsCard>
      {Object.entries(snapshot.schema.properties ?? {}).map(([field, meta]) => (
        <PluginField
          key={`${plugin.id}.${field}`}
          plugin={plugin}
          field={field}
          meta={meta}
          value={snapshot.values[field]}
          busy={busyId === `${plugin.id}.${field}`}
          onSave={onSaveField}
        />
      ))}
    </SettingsCard>
  );
}

function PluginField(props: FieldProps) {
  const { t } = useTranslation();
  const { plugin, field, meta, value, busy, onSave } = props;
  const { label: translated, description } = resolvePluginFieldText(plugin, field, meta);
  const label = translated ?? field;
  const row = (control: ReactNode) => (
    <SettingsRow
      title={translated ?? <span className="font-mono">{field}</span>}
      hint={description}
    >
      {control}
    </SettingsRow>
  );

  if (meta.type === "boolean") {
    return row(
      <Switch
        checked={Boolean(value)}
        disabled={busy}
        onCheckedChange={(checked) => void onSave(field, checked)}
        aria-label={label}
      />,
    );
  }

  if (meta.enum && meta.enum.length > 0) {
    const options = meta.enum.map(String);
    const current = String(value ?? meta.default ?? options[0]);
    const permission = PERMISSION_MODES.find((mode) => mode === current);
    if (
      permission &&
      options.length === PERMISSION_MODES.length &&
      PERMISSION_MODES.every((mode) => options.includes(mode))
    ) {
      return row(
        <PermissionPicker
          triggerVariant="select"
          side="bottom"
          align="end"
          value={permission}
          onChange={(next) => void onSave(field, next)}
        />,
      );
    }
    return row(
      <Select
        size="sm"
        disabled={busy}
        aria-label={label}
        value={current}
        options={options.map((option) => ({
          value: option,
          label: resolvePluginEnumLabel(plugin, field, option) ?? option,
        }))}
        onValueChange={(next) => void onSave(field, next)}
        className="min-w-[160px]"
      />,
    );
  }

  if (meta.type === "string" && (field === "defaultModel" || field === "model")) {
    const parsed = splitModelAndEffort(String(value ?? meta.default ?? ""));
    return row(
      <UnifiedModelEffortControl
        size="sm"
        side="bottom"
        align="end"
        disabled={busy}
        placeholder={t("pluginApps.launchModelFollowDefault")}
        value={parsed.modelRef ? parseRefString(parsed.modelRef) : null}
        effortValue={parsed.effort ?? null}
        onModelChange={(ref, effort) => {
          const model = ref ? (ref.provider ? `${ref.provider}/${ref.id}` : ref.id) : "";
          void onSave(field, model && joinModelAndEffort(model, effort));
        }}
        onEffortChange={(effort) => {
          if (parsed.modelRef) void onSave(field, joinModelAndEffort(parsed.modelRef, effort));
        }}
      />,
    );
  }

  return <PluginTextField {...props} label={label} row={row} />;
}

/** Keeps its own draft, so saving one field leaves unsaved text in the others alone. */
function PluginTextField({
  field,
  meta,
  value,
  busy,
  onSave,
  label,
  row,
}: FieldProps & { readonly label: string; readonly row: (control: ReactNode) => ReactNode }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  // Core never returns a stored secret, only whether one is set.
  const secret =
    typeof value === "object" && value !== null && "configured" in value
      ? (value as { readonly configured: boolean })
      : undefined;
  const numeric = meta.type === "number" || meta.type === "integer";
  const editable = secret !== undefined || meta.type === "string" || numeric;
  const saved =
    secret || value === undefined || value === null
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  const text = draft ?? saved;
  const dirty = draft !== null && draft !== saved && !(numeric && draft.trim() === "");

  if (!editable) {
    return row(
      <span className="max-w-[260px] truncate font-mono text-[11.5px] text-[var(--fg-muted)]">
        {saved || "—"}
      </span>,
    );
  }

  const save = async () => {
    if (!dirty || busy) return;
    if (await onSave(field, text)) setDraft(null);
  };

  return row(
    <>
      {secret?.configured && draft === null && (
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void onSave(field, "")}>
          {t("settings.plugins.clearSecret")}
        </Button>
      )}
      <Input
        mono
        size="sm"
        tabular={numeric}
        type={secret ? "password" : "text"}
        autoComplete="off"
        inputMode={numeric ? "decimal" : undefined}
        value={text}
        disabled={busy}
        aria-label={label}
        placeholder={
          secret?.configured
            ? t("settings.plugins.secretConfigured")
            : meta.default !== undefined
              ? String(meta.default)
              : ""
        }
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") {
            e.preventDefault();
            void save();
          } else if (e.key === "Escape" && draft !== null) {
            e.preventDefault();
            e.stopPropagation();
            setDraft(null);
          }
        }}
        className={numeric ? "w-[110px]" : "w-[240px] max-w-full"}
      />
      {dirty && (
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void save()}>
          {t("settings.plugins.save")}
        </Button>
      )}
    </>,
  );
}
