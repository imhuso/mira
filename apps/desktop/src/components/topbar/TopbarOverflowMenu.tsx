import {
  CalendarClock,
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Coffee,
  ListTodo,
  Moon,
  MoreHorizontal,
  SlidersHorizontal,
  StickyNote,
  Users,
} from "lucide-react";
import { Fragment, type ReactNode, useRef } from "react";
import { useTranslation } from "react-i18next";
import { extractMenuSelectModifierEvent } from "../../lib/session-links.ts";
import { useConfigKeyWritable } from "../../lib/use-config-key-writable.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { useAutomationQuickStore } from "../../store/automation-quick-store.ts";
import { usePowerStore } from "../../store/power-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toggleSessionDetailed, useSessionDetailed } from "../../store/stream-detail-store.ts";
import {
  type TopbarBuiltinId,
  topbarPageControlId,
  useTopbarStore,
} from "../../store/topbar-store.ts";
import { useUnattendedStore } from "../../store/unattended-store.ts";
import { openHostingFlow, useAllowedHostingModes } from "../hosting/entry/hosting-entry-store.ts";
import { OpenInControl } from "../OpenInControl.tsx";
import { PluginAppIcon } from "../plugin-page/plugin-page-primitives.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import type { TopbarControlsProps } from "./topbar-types.ts";

export interface TopbarOverflowMenuProps extends TopbarControlsProps {
  /** Controls the user keeps out of the bar, in order. */
  readonly controlIds: readonly string[];
}

/** Everything kept out of the top bar, plus the entry to rearrange it. */
export function TopbarOverflowMenu({
  controlIds,
  isSecretarySession,
  sessionId,
  streamSessionId,
  noteEditing,
  onNoteEditingChange,
  openInTarget,
  issuesAvailable,
  issuesActive,
  onIssuesAction,
  pluginPages,
  activePluginPageId,
  inspectorOpen,
  onPluginPageAction,
}: TopbarOverflowMenuProps) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const hasNote = useSessionStore((s) =>
    Boolean(sessionId && s.sessionsById[sessionId]?.note),
  );
  const detailed = useSessionDetailed(streamSessionId ?? "");
  const setAutomationsOpen = useAutomationQuickStore((s) => s.setOpen);
  const toggleHub = useAgentHubStore((s) => s.toggleHub);
  const setCustomizeOpen = useTopbarStore((s) => s.setCustomizeOpen);
  const canCustomize = useConfigKeyWritable("topbar");
  const unattendedOn = useUnattendedStore((s) => Boolean(s.status?.globalOn));
  const hosting = useAllowedHostingModes();
  const preventSleep = usePowerStore((s) => s.snapshot.config.preventSleep);
  const powerSupported = usePowerStore((s) => s.snapshot.supported);
  const updatePower = usePowerStore((s) => s.updatePower);

  const triggerRef = useRef<HTMLButtonElement>(null);
  // Runs once the menu is gone: its focus return would dismiss whatever opens earlier.
  const afterClose = useRef<(() => void) | null>(null);

  const builtin: Record<TopbarBuiltinId, () => ReactNode> = {
    hosting: () =>
      (hosting.standard || hosting.full) && (
        <DropdownMenuItem disabled={!connected} onSelect={openHostingFlow}>
          <Moon className="size-3.5" strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">{t("hosting.entry.menuStart")}</span>
          {unattendedOn && <Check className="size-3.5 shrink-0 text-[var(--brand)]" strokeWidth={1.75} />}
        </DropdownMenuItem>
      ),
    automations: () => (
      <DropdownMenuItem
        onSelect={() => {
          afterClose.current = () => setAutomationsOpen(true, triggerRef.current);
        }}
      >
        <CalendarClock className="size-3.5" strokeWidth={1.5} />
        <span className="min-w-0 flex-1 truncate">{t("automations.title")}</span>
      </DropdownMenuItem>
    ),
    power: () =>
      powerSupported && (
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
      ),
    team: () => (
      <DropdownMenuItem onSelect={toggleHub}>
        <Users className="size-3.5" strokeWidth={1.5} />
        <span className="min-w-0 flex-1 truncate">{t("agentHub.title")}</span>
      </DropdownMenuItem>
    ),
    note: () =>
      sessionId && (
        <DropdownMenuItem onSelect={() => onNoteEditingChange(!noteEditing)}>
          <StickyNote className="size-3.5" strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">
            {hasNote ? t("sessionNote.editLabel") : t("sessionNote.addLabel")}
          </span>
        </DropdownMenuItem>
      ),
    streamDetail: () => {
      const Icon = detailed ? ChevronsDownUp : ChevronsUpDown;
      return (
        streamSessionId && (
          <DropdownMenuItem onSelect={() => toggleSessionDetailed(streamSessionId)}>
            <Icon className="size-3.5" strokeWidth={1.5} />
            <span className="min-w-0 flex-1 truncate">
              {t(detailed ? "stream.collapseAllSteps" : "stream.expandAllSteps")}
            </span>
          </DropdownMenuItem>
        )
      );
    },
    openIn: () =>
      openInTarget && (
        <OpenInControl
          targetPath={openInTarget.path}
          isWorktree={openInTarget.isWorktree}
          worktreeBranch={openInTarget.branch}
          variant="dropdown-sub"
        />
      ),
    issues: () =>
      issuesAvailable && (
        <DropdownMenuItem onSelect={(e) => onIssuesAction(extractMenuSelectModifierEvent(e))}>
          <ListTodo className="size-3.5" strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">{t("issues.title")}</span>
          {inspectorOpen && issuesActive && <Check className="size-3.5 shrink-0" strokeWidth={1.5} />}
        </DropdownMenuItem>
      ),
  };

  const renderItem = (id: string): ReactNode => {
    if (Object.hasOwn(builtin, id)) return builtin[id as TopbarBuiltinId]();
    const page = pluginPages.find((p) => topbarPageControlId(p.id) === id);
    if (isSecretarySession || !page) return null;
    return (
      <DropdownMenuItem
        onSelect={(e) => onPluginPageAction(page.id, extractMenuSelectModifierEvent(e))}
      >
        <PluginAppIcon name={page.icon} className="size-3.5" />
        <span className="min-w-0 flex-1 truncate">{page.title}</span>
        {inspectorOpen && activePluginPageId === page.id && (
          <Check className="size-3.5 shrink-0" strokeWidth={1.5} />
        )}
      </DropdownMenuItem>
    );
  };

  const items = controlIds.flatMap((id) => {
    const node = renderItem(id);
    return node ? [<Fragment key={id}>{node}</Fragment>] : [];
  });
  const activeInside =
    inspectorOpen &&
    ((issuesAvailable && issuesActive && controlIds.includes("issues")) ||
      (activePluginPageId !== null &&
        controlIds.includes(topbarPageControlId(activePluginPageId))));

  if (items.length === 0 && !canCustomize) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          ref={triggerRef}
          label={t("common.moreActions")}
          data-testid="topbar-overflow-menu"
          active={activeInside}
        >
          <MoreHorizontal strokeWidth={1.5} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-56"
        onCloseAutoFocus={(event) => {
          const run = afterClose.current;
          if (!run) return;
          afterClose.current = null;
          event.preventDefault();
          run();
        }}
      >
        {items}
        {canCustomize && (
          <>
            {items.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              onSelect={() => {
                afterClose.current = () => {
                  // The dialog hands focus back to whatever had it when it opened.
                  triggerRef.current?.focus();
                  setCustomizeOpen(true);
                };
              }}
            >
              <SlidersHorizontal className="size-3.5" strokeWidth={1.5} />
              <span className="min-w-0 flex-1 truncate">{t("topbarLayout.open")}</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
