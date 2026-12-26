import { Check, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import {
  DESKTOP_CODE_FONT_PRESETS,
  DESKTOP_UI_FONT_PRESETS,
  resolveCodeFontStack,
  resolveUiFontStack,
  sanitizeFontPreference,
} from "../../lib/fonts.ts";

export interface FontListProps {
  readonly kind: "ui" | "code";
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly ariaLabel: string;
  /** Leading "same as the other font" entry; disabled while the other side follows. */
  readonly follow?: {
    readonly value: string;
    readonly label: string;
    readonly disabled: boolean;
  };
}

// Installed fonts rarely change during a session; share one Core query.
let systemFontsRequest: Promise<readonly string[]> | undefined;

function loadSystemFonts(): Promise<readonly string[]> {
  if (!systemFontsRequest) {
    systemFontsRequest = getCoreClient()
      .query<Record<string, never>, readonly string[]>({
        name: "font.system",
        params: {},
      })
      .catch((err: unknown) => {
        systemFontsRequest = undefined;
        throw err;
      });
  }
  return systemFontsRequest;
}

/**
 * Searchable font list (follow entry, presets, installed fonts, custom name).
 * Rendered inside the single font popover in FontSettings; `onChange` picks.
 */
export function FontList({
  kind,
  value,
  onChange,
  ariaLabel,
  follow,
}: FontListProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [systemFonts, setSystemFonts] = useState<readonly string[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const allPresets =
    kind === "ui" ? DESKTOP_UI_FONT_PRESETS : DESKTOP_CODE_FONT_PRESETS;
  // The follow preset is rendered as its own leading entry, not in the list.
  const presets = allPresets.filter((p) => p.id !== follow?.value);

  useEffect(() => {
    let cancelled = false;
    loadSystemFonts()
      .then((fonts) => {
        if (!cancelled) {
          setSystemFonts(fonts);
          setLoadFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const needle = query.trim().toLowerCase();
  const filteredPresets = useMemo(
    () =>
      needle
        ? presets.filter((p) => t(p.labelKey).toLowerCase().includes(needle))
        : presets,
    [needle, presets, t],
  );
  const filteredFonts = useMemo(
    () =>
      needle
        ? systemFonts.filter((f) => f.toLowerCase().includes(needle))
        : systemFonts,
    [needle, systemFonts],
  );
  const customName = sanitizeFontPreference(query);
  const showCustom =
    customName !== undefined &&
    !systemFonts.some((f) => f.toLowerCase() === needle);

  const pick = onChange;

  return (
    <>
        <div className="border-b border-[var(--border)] px-2.5 pt-1.5 pb-2">
          <div className="ui-search-box flex h-[30px] items-center gap-1.5 rounded-[7.5px] pr-1 pl-2.5">
            <Search
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <input
              ref={inputRef}
              autoFocus
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && customName) {
                  e.preventDefault();
                  pick(filteredFonts[0] ?? customName);
                }
              }}
              placeholder={t("settings.general.fontSearchPlaceholder")}
              aria-label={t("settings.general.fontSearchPlaceholder")}
              className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
            />
            {query && (
              <IconButton
                small
                label={t("models.clearSearch")}
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <X className="size-3" strokeWidth={1.5} />
              </IconButton>
            )}
          </div>
        </div>
        <div
          role="listbox"
          aria-label={ariaLabel}
          className="min-h-0 flex-1 overflow-y-auto p-1.5"
        >
          {follow && !needle && (
            <FontOption
              label={follow.label}
              active={value === follow.value}
              disabled={follow.disabled}
              onSelect={() => pick(follow.value)}
            />
          )}
          {showCustom && (
            <FontOption
              label={t("settings.general.fontUseCustom", { name: customName })}
              stack={kind === "ui" ? resolveUiFontStack(customName) : resolveCodeFontStack(customName)}
              active={false}
              onSelect={() => pick(customName)}
            />
          )}
          {filteredPresets.length > 0 && (
            <GroupLabel>{t("settings.general.fontPresets")}</GroupLabel>
          )}
          {filteredPresets.map((preset) => (
            <FontOption
              key={preset.id}
              label={t(preset.labelKey)}
              stack={preset.stack}
              active={preset.id === value}
              onSelect={() => pick(preset.id)}
            />
          ))}
          <GroupLabel>{t("settings.general.fontSystem")}</GroupLabel>
          {loadFailed ? (
            <div className="px-2 py-1.5 text-[12px] text-[var(--fg-subtle)]">
              {t("settings.general.fontSystemUnavailable")}
            </div>
          ) : (
            filteredFonts.map((font) => (
              <FontOption
                key={font}
                label={font}
                stack={`"${font.replace(/"/g, '\\"')}"`}
                active={font === value}
                onSelect={() => pick(font)}
              />
            ))
          )}
        </div>
    </>
  );
}

function GroupLabel({ children }: { readonly children: string }) {
  return (
    <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-[var(--fg-subtle)]">
      {children}
    </div>
  );
}

function FontOption({
  label,
  stack,
  active,
  disabled = false,
  onSelect,
}: {
  readonly label: string;
  /** Renders the name in the font itself; omitted for non-font entries. */
  readonly stack?: string;
  readonly active: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "flex h-7 w-full cursor-pointer items-center justify-between gap-2.5 rounded-[7px] px-2 text-left text-[12.5px] text-[var(--fg)] transition-colors duration-[120ms] disabled:cursor-not-allowed disabled:opacity-45",
        active ? "bg-[var(--selected)]" : "enabled:hover:bg-[var(--hover)]",
      )}
    >
      <span style={stack ? { fontFamily: stack } : undefined} className="truncate">
        {label}
      </span>
      <Check
        className={cn(
          "size-3.5 shrink-0 text-[var(--brand)]",
          !active && "invisible",
        )}
        strokeWidth={2}
      />
    </button>
  );
}
