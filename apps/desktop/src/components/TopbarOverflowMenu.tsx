import {
  CalendarClock,
  Check,
  Coffee,
  ListTodo,
  Moon,
  MoreHorizontal,
  StickyNote,
} from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  extractMenuSelectModifierEvent,
  type ModifierKeyEventLike,
} from "../lib/session-links.ts";
import { useAutomationQuickStore } from "../store/automation-quick-store.ts";
import { usePowerStore } from "../store/power-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { useUnattendedStore } from "../store/unattended-store.ts";
import { openHostingFlow, useAllowedHostingModes } from "./hosting/entry/hosting-entry-store.ts";
import { PluginAppIcon } from "./plugin-page/plugin-page-primitives.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { IconButton } from "./ui/icon-button.tsx";

export interface TopbarPluginPageItem {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
}

export interface TopbarOverflowMenuProps {
  readonly isSecretarySession: boolean;
  readonly sessionId?: string | null;
  readonly hasNote?: boolean;
  readonly onToggleNote?: () => void;
  readonly showIssuesEntry: boolean;
  readonly issuesActive: boolean;
  readonly onIssuesAction: (event: ModifierKeyEventLike | null) => void;
  readonly pluginPages: readonly TopbarPluginPageItem[];
  readonly activePluginPageId: string | null;
  readonly inspectorOpen: boolean;
  readonly onPluginPageAction: (pageId: string, event: ModifierKeyEventLike | null) => void;
}

/**
 * Compact top-bar overflow menu consolidating idle background controls
 * (global unattended, automations, keep-awake), low-frequency session actions
 * (note toggle), and secondary project plugin pages so the top bar stays clean.
 */
export function TopbarOverflowMenu({
  isSecretarySession,
  sessionId,
  hasNote = false,
  onToggleNote,
  showIssuesEntry,
  issuesActive,
  onIssuesAction,
  pluginPages,
  activePluginPageId,
  inspectorOpen,
  onPluginPageAction,
}: TopbarOverflowMenuProps) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const setAutomationsOpen = useAutomationQuickStore((s) => s.setOpen);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openAutomationsOnClose = useRef(false);

  const unattendedOn = useUnattendedStore((s) => Boolean(s.status?.globalOn));
  const hosting = useAllowedHostingModes();

  const powerSnapshot = usePowerStore((s) => s.snapshot);
  const updatePower = usePowerStore((s) => s.updatePower);
  const preventSleep = powerSnapshot.config.preventSleep;
  const powerSupported = powerSnapshot.supported;

  const hasPagesSection =
    !isSecretarySession && (showIssuesEntry || pluginPages.length > 0);
  const hasSessionSection = !isSecretarySession && Boolean(sessionId && onToggleNote);
  const anyPageActive =
    inspectorOpen &&
    ((showIssuesEntry && issuesActive) ||
      pluginPages.some((p) => p.id === activePluginPageId));

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          ref={triggerRef}
          label={t("common.moreActions")}
          data-testid="topbar-overflow-menu"
          active={anyPageActive}
        >
          <MoreHorizontal strokeWidth={1.5} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-56"
        onCloseAutoFocus={(event) => {
          // Open only once the menu is gone: its focus return would dismiss the popover.
          if (!openAutomationsOnClose.current) return;
          openAutomationsOnClose.current = false;
          event.preventDefault();
          setAutomationsOpen(true, triggerRef.current);
        }}
      >
        <DropdownMenuLabel>{t("app.topbarControlsLabel")}</DropdownMenuLabel>
        {(hosting.standard || hosting.full) && (
          <DropdownMenuItem disabled={!connected} onSelect={openHostingFlow}>
            <Moon className="size-3.5" strokeWidth={1.5} />
            <span className="min-w-0 flex-1 truncate">{t("hosting.entry.menuStart")}</span>
            {unattendedOn && <Check className="size-3.5 shrink-0 text-[var(--brand)]" strokeWidth={1.75} />}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          onSelect={() => {
            openAutomationsOnClose.current = true;
          }}
        >
          <CalendarClock className="size-3.5" strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">{t("automations.title")}</span>
        </DropdownMenuItem>
        {powerSupported && (
          <DropdownMenuItem
            disabled={!connected}
            onSelect={() => {
              void updatePower({ preventSleep: !preventSleep });
            }}
          >
            <Coffee className="size-3.5" strokeWidth={1.5} />
            <span className="min-w-0 flex-1 truncate">{t("settings.general.powerPreventSleep")}</span>
            {preventSleep && <Check className="size-3.5 shrink-0 text-[var(--brand)]" strokeWidth={1.75} />}
          </DropdownMenuItem>
        )}

        {hasSessionSection && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onToggleNote?.()}>
              <StickyNote className="size-3.5" strokeWidth={1.5} />
              <span className="min-w-0 flex-1 truncate">
                {hasNote ? t("sessionNote.editLabel") : t("sessionNote.addLabel")}
              </span>
            </DropdownMenuItem>
          </>
        )}

        {hasPagesSection && (
          <>
            <DropdownMenuSeparator />
            {showIssuesEntry && (
              <DropdownMenuItem
                onSelect={(e) => onIssuesAction(extractMenuSelectModifierEvent(e))}
              >
                <ListTodo className="size-3.5" strokeWidth={1.5} />
                <span className="min-w-0 flex-1 truncate">{t("issues.title")}</span>
                {inspectorOpen && issuesActive && (
                  <Check className="size-3.5 shrink-0" strokeWidth={1.5} />
                )}
              </DropdownMenuItem>
            )}
            {pluginPages.map((page) => (
              <DropdownMenuItem
                key={page.id}
                onSelect={(e) =>
                  onPluginPageAction(page.id, extractMenuSelectModifierEvent(e))
                }
              >
                <PluginAppIcon name={page.icon} className="size-3.5" />
                <span className="min-w-0 flex-1 truncate">{page.title}</span>
                {inspectorOpen && activePluginPageId === page.id && (
                  <Check className="size-3.5 shrink-0" strokeWidth={1.5} />
                )}
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
