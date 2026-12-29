import { ChevronUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import type { SendOption, SendOptionId } from "../../lib/send-options.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";

/** Every way to send what is in the composer, with its shortcut or why it cannot be used. */
export function SendOptionsMenu({
  options,
  shortcutsTaken,
  onSelect,
}: {
  readonly options: readonly SendOption[];
  /** Ways whose shortcut currently does something else. */
  readonly shortcutsTaken: readonly SendOptionId[];
  readonly onSelect: (id: SendOptionId) => void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          label={t("composer.sendOptions.label")}
          className="touch-target !h-8 !w-6 rounded-full"
        >
          <ChevronUp className="!size-3.5" strokeWidth={1.8} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="w-64">
        {options.map(({ id, keys, blocker }) => (
          <DropdownMenuItem
            key={id}
            disabled={Boolean(blocker)}
            onSelect={() => onSelect(id)}
            className="h-auto min-h-7 py-1"
          >
            <span className="min-w-0 flex-1">
              <span className="block">{t(`composer.sendOptions.${id}`)}</span>
              {blocker && (
                <span className="block text-[11px] text-[var(--fg-muted)]">
                  {t(`composer.sendOptions.blocked.${blocker}`)}
                </span>
              )}
            </span>
            {Boolean(keys) && !shortcutsTaken.includes(id) && (
              <span className="text-[11px] text-[var(--fg-muted)]">
                {formatKeybindingDisplay(keys)}
              </span>
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
