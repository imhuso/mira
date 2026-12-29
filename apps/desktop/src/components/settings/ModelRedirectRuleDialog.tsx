import type { ModelRef } from "@mira/runtime-api";
import { ArrowDown, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { ModelPicker } from "../ModelPicker.tsx";
import { buildRedirectPrefixSuggestions } from "../models/model-redirect-match.ts";
import { parseRefString } from "../models/presets.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";

export interface ModelRedirectRuleDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

function formatRef(ref: ModelRef): string {
  return ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
}

interface PatternFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly suggestions: readonly string[];
  readonly listId: string;
  readonly onSubmit: () => void;
  readonly onRemove?: () => void;
}

/** Exact model via the picker, or a typed `provider/*` wildcard (suggestions via datalist). */
function PatternField({
  label,
  value,
  onChange,
  suggestions,
  listId,
  onSubmit,
  onRemove,
}: PatternFieldProps) {
  const { t } = useTranslation();
  const picked = value.includes("*") ? null : parseRefString(value);
  return (
    <div className="space-y-1.5">
      <div className="flex min-h-6 items-center justify-between gap-2 text-[12px] font-medium text-[var(--fg-muted)]">
        {label}
        {onRemove && (
          <IconButton small label={t("models.redirectsRemoveTarget")} onClick={onRemove}>
            <Trash2 className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        )}
      </div>
      <ModelPicker
        triggerVariant="select"
        size="sm"
        fullWidth
        allowTiers={false}
        showRecent={false}
        showAutoOption={false}
        hideTriggerEffort
        align="start"
        side="bottom"
        popoverWidth={560}
        placeholder={t("models.redirectsPickPlaceholder")}
        value={picked}
        onChange={(ref) => onChange(ref ? formatRef(ref) : "")}
      />
      <Input
        size="sm"
        list={listId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSubmit();
          }
        }}
        placeholder={t("models.redirectsPatternPlaceholder")}
        aria-label={label}
        className="font-mono text-[12px]"
      />
      <datalist id={listId}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
    </div>
  );
}

/** Dialog to create a route redirect rule (`model.redirect.set`). */
export function ModelRedirectRuleDialog({
  open,
  onClose,
}: ModelRedirectRuleDialogProps) {
  const { t } = useTranslation();
  const providers = useSessionStore((s) => s.providers);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const refreshModels = useSessionStore((s) => s.refreshModels);

  const fromListId = useId();
  const toListId = useId();

  const [fromDraft, setFromDraft] = useState("");
  const [toDrafts, setToDrafts] = useState<readonly string[]>([""]);
  const [fallbackOnUnavailable, setFallbackOnUnavailable] = useState(true);
  const [busy, setBusy] = useState(false);

  const { fromSuggestions, toSuggestions } = useMemo(
    () => buildRedirectPrefixSuggestions(providers, modelEntries),
    [providers, modelEntries],
  );

  useEffect(() => {
    if (!open) {
      setFromDraft("");
      setToDrafts([""]);
      setFallbackOnUnavailable(true);
      setBusy(false);
    }
  }, [open]);

  const from = fromDraft.trim();
  const to = toDrafts.map((d) => d.trim()).filter(Boolean);
  const canSubmit = Boolean(from) && to.length > 0 && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    try {
      await getCoreClient().dispatch({
        name: "model.redirect.set",
        payload: { from, to, enabled: true, fallbackOnUnavailable },
      });
      await refreshModels();
      onClose();
    } catch (err) {
      toast.error(formatUserError(err, t));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      busy={busy}
      ariaLabel={t("models.redirectsAddTitle")}
    >
      <DialogHeader
        onClose={onClose}
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("models.redirectsAddTitle")}
          </span>
        }
      />
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
        <PatternField
          label={t("models.redirectsFromLabel")}
          value={fromDraft}
          onChange={setFromDraft}
          suggestions={fromSuggestions}
          listId={fromListId}
          onSubmit={() => void submit()}
        />
        <div className="flex justify-center text-[var(--fg-subtle)]">
          <ArrowDown className="size-3.5" strokeWidth={1.5} />
        </div>
        {toDrafts.map((draft, index) => (
          <PatternField
            key={index}
            label={
              index === 0
                ? t("models.redirectsToLabel")
                : t("models.redirectsFallbackTargetLabel", { index })
            }
            value={draft}
            onChange={(next) =>
              setToDrafts((prev) => prev.map((d, i) => (i === index ? next : d)))
            }
            suggestions={toSuggestions}
            listId={`${toListId}-${index}`}
            onSubmit={() => void submit()}
            {...(toDrafts.length > 1
              ? {
                  onRemove: () =>
                    setToDrafts((prev) => prev.filter((_, i) => i !== index)),
                }
              : {})}
          />
        ))}
        <Button
          variant="ghost"
          size="sm"
          className="gap-1"
          onClick={() => setToDrafts((prev) => [...prev, ""])}
        >
          <Plus className="size-3.5" strokeWidth={1.5} />
          <span>{t("models.redirectsAddTarget")}</span>
        </Button>
        <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] pt-3">
          <span className="text-[12px] leading-4 text-[var(--fg-muted)]">
            {t("models.redirectsFallbackOnUnavailableLabel")}
          </span>
          <Switch
            size="sm"
            checked={fallbackOnUnavailable}
            aria-label={t("models.redirectsFallbackOnUnavailableLabel")}
            onCheckedChange={setFallbackOnUnavailable}
          />
        </div>
      </div>
      <DialogFooter className="justify-end">
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!canSubmit}
          onClick={() => void submit()}
        >
          {t("models.redirectsAddButton")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
