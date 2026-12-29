import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { pickLocalizedText } from "../../i18n/index.ts";
import type { MemoryProviderOptionView } from "../../lib/memory-client.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";

function isHttpUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** One provider-declared memory setting: draft, validate, save. */
export function MemoryOptionRow({
  option,
  disabled,
  badge,
  resetSlot,
  onSave,
}: {
  readonly option: MemoryProviderOptionView;
  readonly disabled: boolean;
  readonly badge: ReactNode;
  readonly resetSlot: ReactNode;
  /** Resolves to false when the value was not saved, keeping the draft. */
  readonly onSave: (value: string) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const label = pickLocalizedText(option.label, i18n.language);
  // null = untouched, follow the stored value.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? option.value;
  const next = shown.trim();
  const invalid = option.type === "url" && !isHttpUrl(next);
  const canSave = !disabled && !invalid && next !== option.value;

  const save = async () => {
    if (await onSave(next)) setDraft(null);
  };

  return (
    <div data-setting-id={`memory.option.${option.key}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
        <div className="min-w-0 flex-1 basis-[200px]">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
              {label}
            </span>
            {badge}
          </div>
          {option.description && (
            <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {pickLocalizedText(option.description, i18n.language)}
            </p>
          )}
        </div>
        <div className="ml-auto flex max-w-full items-center gap-2">
          {resetSlot}
          <div className="flex w-[268px] min-w-0 items-center gap-1.5">
            <Input
              size="sm"
              mono
              aria-label={label}
              value={shown}
              placeholder={option.default}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && canSave) {
                  e.preventDefault();
                  void save();
                }
              }}
              className="flex-1"
              disabled={disabled}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!canSave}
              onClick={() => void save()}
            >
              {t("settings.plugins.save")}
            </Button>
          </div>
        </div>
      </div>
      {invalid && next.length > 0 && (
        <div className="px-4 pb-2.5 text-[11.5px] text-[var(--danger)]">
          {t("settings.memory.invalidUrl")}
        </div>
      )}
    </div>
  );
}
