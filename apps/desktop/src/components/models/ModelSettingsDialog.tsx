import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useSessionStore } from "../../store/session-store.ts";
import type { DesktopModelEntry } from "../../store/session/types.ts";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { getLocalizedReasoningLabel, getModelDisplayName } from "./model-display.ts";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface ModelSettingsDialogProps {
  readonly model: DesktopModelEntry;
  readonly onClose: () => void;
}

/**
 * User-set metadata of one manually added model. An empty field means automatic;
 * saving sends only what changed (`0` / `[]` restore the automatic value).
 */
export function ModelSettingsDialog({ model, onClose }: ModelSettingsDialogProps) {
  const { t } = useTranslation();
  const updateModel = useSessionStore((s) => s.updateModel);
  const [initial] = useState(() => {
    const own = new Set(model.reasoningLevels?.map((l) => l.toLowerCase()));
    return {
      contextWindow: model.contextWindow ? String(model.contextWindow) : "",
      levels: THINKING_LEVELS.filter((l) => own.has(l)),
    };
  });
  const [contextWindow, setContextWindow] = useState(initial.contextWindow);
  const [levels, setLevels] = useState<readonly string[]>(initial.levels);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const value = contextWindow.trim();
  const invalid =
    value !== "" && !(/^\d+$/.test(value) && Number(value) > 0 && Number.isSafeInteger(Number(value)));
  const title = t("models.modelSettings.title", { name: getModelDisplayName(model) });

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (invalid || saving) return;
    const contextChanged = value !== initial.contextWindow;
    const levelsChanged = levels.join() !== initial.levels.join();
    if (!contextChanged && !levelsChanged) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateModel({
        ref: model.ref,
        ...(contextChanged ? { contextWindow: Number(value) } : {}),
        ...(levelsChanged ? { reasoningLevels: levels } : {}),
      });
      onClose();
    } catch (err) {
      setError(formatUserError(err, t));
      setSaving(false);
    }
  };

  const toggleLevel = (level: string, checked: boolean) => {
    setLevels(THINKING_LEVELS.filter((l) => (l === level ? checked : levels.includes(l))));
  };

  return (
    <Dialog open onClose={onClose} ariaLabel={title} size="sm" busy={saving}>
      <DialogHeader
        leading={<span className="truncate text-[13px] font-medium">{title}</span>}
        onClose={onClose}
      />
      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-col">
        <div className="min-h-0 space-y-4 overflow-y-auto px-4 py-3 text-[12px]">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="model-context-window" className="font-medium">
                {t("models.contextWindow")}
              </label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving || value === ""}
                aria-label={t("models.modelSettings.restoreContextWindow")}
                onClick={() => setContextWindow("")}
              >
                {t("models.modelSettings.restoreAuto")}
              </Button>
            </div>
            <Input
              id="model-context-window"
              inputMode="numeric"
              autoComplete="off"
              tabular
              className="w-full"
              disabled={saving}
              value={contextWindow}
              placeholder={t("models.modelSettings.automatic")}
              aria-invalid={invalid}
              onChange={(e) => setContextWindow(e.target.value)}
            />
            <p
              role={invalid ? "alert" : undefined}
              className={invalid ? "text-[var(--danger)]" : "text-[var(--fg-subtle)]"}
            >
              {invalid
                ? t("models.modelSettings.invalidContextWindow")
                : t("models.modelSettings.contextWindowHint")}
            </p>
          </div>

          <div role="group" aria-labelledby="model-thinking-levels" className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span id="model-thinking-levels" className="font-medium">
                {t("models.modelSettings.levels")}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving || levels.length === 0}
                aria-label={t("models.modelSettings.restoreLevels")}
                onClick={() => setLevels([])}
              >
                {t("models.modelSettings.restoreAuto")}
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-x-3 sm:grid-cols-3">
              {THINKING_LEVELS.map((level) => (
                <Checkbox
                  key={level}
                  checked={levels.includes(level)}
                  disabled={saving}
                  label={getLocalizedReasoningLabel(level, t)}
                  onCheckedChange={(checked) => toggleLevel(level, checked)}
                />
              ))}
            </div>
            <p className="text-[var(--fg-subtle)]">{t("models.modelSettings.levelsHint")}</p>
          </div>

          {/* Height is reserved so a failed save does not shift the form. */}
          <p role="alert" className="min-h-9 text-[var(--danger)]">
            {error}
          </p>
        </div>
        <DialogFooter className="justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>
            {t("models.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={saving || invalid}>
            {t("models.modelSettings.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
