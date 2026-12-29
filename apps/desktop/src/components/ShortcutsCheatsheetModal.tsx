import {
  Archive,
  ArrowDown,
  Check,
  ChevronsUpDown,
  Command,
  CornerDownLeft,
  FolderOpen,
  GitBranch,
  History,
  Keyboard,
  Layers,
  ListFilter,
  LocateFixed,
  PanelLeft,
  PanelRight,
  Pin,
  Plus,
  Power,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  TextQuote,
  Users,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { QUOTE_SELECTION_CHORD } from "./stream/QuoteSelection.tsx";
import { cn } from "../lib/cn.ts";
import {
  formatKeybindingDisplay,
  isMacPlatform,
} from "../lib/keybindings.ts";
import {
  openProjectFolder,
  startNewSession,
} from "../lib/project-actions.ts";
import { requestRevealSessionInSidebar } from "../lib/sidebar-reveal.ts";
import { useAgentHubStore } from "../store/agent-hub-store.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { useCommandAllowed } from "../lib/use-command-allowed.ts";
import { isDraftSessionId, useSessionStore } from "../store/session-store.ts";
import { toggleSessionDetailed } from "../store/stream-detail-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogHeader } from "./ui/dialog.tsx";
import { Kbd } from "./ui/tooltip.tsx";

export interface ShortcutsCheatsheetModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onOpenCommandPalette: () => void;
  readonly onOpenSessionSwitcher: () => void;
  readonly onOpenPromptHistory: () => void;
  readonly onToggleInspector: () => void;
  readonly onOpenGithubIssues?: () => void;
  readonly onArchiveActiveSession?: () => void;
}

interface CheatsheetItem {
  readonly id: string;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly keys: readonly string[];
  readonly onRun?: () => void;
}

interface CheatsheetSection {
  readonly id: string;
  readonly title: string;
  readonly items: readonly CheatsheetItem[];
}

export function ShortcutsCheatsheetModal({
  open,
  onClose,
  onOpenCommandPalette,
  onOpenSessionSwitcher,
  onOpenPromptHistory,
  onToggleInspector,
  onOpenGithubIssues,
  onArchiveActiveSession,
}: ShortcutsCheatsheetModalProps) {
  const { t } = useTranslation();
  const mac = isMacPlatform();

  const keybindings = useKeybindingsStore((s) => s.bindings);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const togglePinSession = useSessionStore((s) => s.togglePinSession);
  const sidebarCollapsed = useSettingsStore((s) => s.sidebarCollapsed);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const toggleHub = useAgentHubStore((s) => s.toggleHub);
  const hasGithubIssuesPage = useCommandAllowed("issue.list");

  const runAndClose = (fn: () => void) => {
    onClose();
    fn();
  };

  const fmt = (chord: string) => formatKeybindingDisplay(chord, mac);

  const leftSections: readonly CheatsheetSection[] = [
    {
      id: "navigation",
      title: t("shortcutsModal.groups.navigation"),
      items: [
        {
          id: "commandPalette",
          icon: Search,
          label: t("settings.shortcuts.actions.commandPalette.label"),
          keys: [fmt(keybindings.commandPalette)],
          onRun: () => runAndClose(onOpenCommandPalette),
        },
        {
          id: "findInThread",
          icon: Search,
          label: t("shortcutsModal.items.findInThread"),
          keys: [fmt("Mod+F")],
        },
        {
          id: "quoteSelection",
          icon: TextQuote,
          label: t("shortcutsModal.items.quoteSelection"),
          keys: [fmt(QUOTE_SELECTION_CHORD)],
        },
        {
          id: "sessionSwitcher",
          icon: ListFilter,
          label: t("settings.shortcuts.actions.sessionSwitcher.label"),
          keys: [fmt(keybindings.sessionSwitcher)],
          onRun: () => runAndClose(onOpenSessionSwitcher),
        },
        {
          id: "recentSession",
          icon: History,
          label: t("settings.shortcuts.actions.recentSession.label"),
          keys: [fmt(keybindings.recentSession)],
        },
        {
          id: "historySearch",
          icon: History,
          label: t("settings.shortcuts.actions.historySearch.label"),
          keys: [fmt(keybindings.historySearch)],
          onRun: () => runAndClose(onOpenPromptHistory),
        },
        {
          id: "toggleSidebar",
          icon: PanelLeft,
          label: t("settings.shortcuts.actions.toggleSidebar.label"),
          keys: [fmt(keybindings.toggleSidebar)],
          onRun: () =>
            runAndClose(() =>
              updateSettings({ sidebarCollapsed: !sidebarCollapsed }),
            ),
        },
        {
          id: "locateActiveSession",
          icon: LocateFixed,
          label: t("settings.shortcuts.actions.locateActiveSession.label"),
          keys: [fmt(keybindings.locateActiveSession)],
          onRun: activeSessionId
            ? () =>
                runAndClose(() =>
                  requestRevealSessionInSidebar(activeSessionId),
                )
            : undefined,
        },
        {
          id: "toggleInspector",
          icon: PanelRight,
          label: t("settings.shortcuts.actions.toggleInspector.label"),
          keys: [fmt(keybindings.toggleInspector)],
          onRun: () => runAndClose(onToggleInspector),
        },
        {
          id: "agentHub",
          icon: Users,
          label: t("settings.shortcuts.actions.agentHub.label"),
          keys: [fmt(keybindings.agentHub)],
          onRun: () => runAndClose(toggleHub),
        },
        ...(hasGithubIssuesPage
          ? [
              {
                id: "openGithubIssues",
                icon: GitBranch,
                label: t("settings.shortcuts.actions.openGithubIssues.label"),
                keys: [fmt(keybindings.openGithubIssues)],
                onRun: onOpenGithubIssues
                  ? () => runAndClose(onOpenGithubIssues)
                  : undefined,
              },
            ]
          : []),
        {
          id: "openSettings",
          icon: Settings,
          label: t("settings.shortcuts.actions.openSettings.label"),
          keys: [fmt(keybindings.openSettings)],
          onRun: () => runAndClose(() => openSettings("general")),
        },
        {
          id: "shortcutsHelp",
          icon: Keyboard,
          label: t("settings.shortcuts.actions.shortcutsHelp.label"),
          keys: [fmt(keybindings.shortcutsHelp)],
        },
      ],
    },
    {
      id: "workspace",
      title: t("shortcutsModal.groups.workspace"),
      items: [
        {
          id: "newSession",
          icon: Plus,
          label: t("settings.shortcuts.actions.newSession.label"),
          keys: [fmt(keybindings.newSession)],
          onRun: () =>
            runAndClose(() => {
              void startNewSession();
            }),
        },
        {
          id: "openFolder",
          icon: FolderOpen,
          label: t("settings.shortcuts.actions.openFolder.label"),
          keys: [fmt(keybindings.openFolder)],
          onRun: () => runAndClose(() => void openProjectFolder()),
        },
        {
          id: "modelPicker",
          icon: Layers,
          label: t("settings.shortcuts.actions.modelPicker.label"),
          keys: [fmt(keybindings.modelPicker)],
          onRun: () =>
            runAndClose(() => {
              window.dispatchEvent(new CustomEvent("mira:open-model-picker"));
            }),
        },
        {
          id: "pinThread",
          icon: Pin,
          label: t("shortcutsModal.items.pinThread"),
          keys: [fmt("Mod+Alt+P")],
          onRun: activeSessionId
            ? () => runAndClose(() => void togglePinSession(activeSessionId))
            : undefined,
        },
        {
          id: "toggleStreamDetail",
          icon: ChevronsUpDown,
          label: t("settings.shortcuts.actions.toggleStreamDetail.label"),
          keys: [fmt(keybindings.toggleStreamDetail)],
          onRun:
            activeSessionId && !isDraftSessionId(activeSessionId)
              ? () => runAndClose(() => toggleSessionDetailed(activeSessionId))
              : undefined,
        },
        {
          id: "archiveThread",
          icon: Archive,
          label: t("shortcutsModal.items.archiveThread"),
          keys: [fmt("Mod+Alt+A")],
          onRun:
            activeSessionId && onArchiveActiveSession
              ? () => runAndClose(onArchiveActiveSession)
              : undefined,
        },
      ],
    },
  ];

  const rightSections: readonly CheatsheetSection[] = [
    {
      id: "composer",
      title: t("shortcutsModal.groups.composer"),
      items: [
        {
          id: "cycleEffort",
          icon: Sparkles,
          label: t("settings.shortcuts.actions.cycleEffort.label"),
          keys: [fmt(keybindings.cycleEffort)],
        },
        {
          id: "cyclePermission",
          icon: Shield,
          label: t("settings.shortcuts.actions.cyclePermission.label"),
          keys: [fmt(keybindings.cyclePermission)],
        },
        {
          id: "sendOrNewline",
          icon: CornerDownLeft,
          label: t("shortcutsModal.items.sendOrNewline"),
          keys: [mac ? "↩" : "Enter", mac ? "⇧↩" : "Shift+Enter"],
        },
        {
          id: "steerRunning",
          icon: Command,
          label: t("shortcutsModal.items.steerRunning"),
          keys: [fmt("Mod+Enter")],
        },
        {
          id: "sendToNewThread",
          icon: CornerDownLeft,
          label: t("shortcutsModal.items.sendToNewThread"),
          keys: [fmt("Mod+Shift+Enter")],
        },
        {
          id: "scrollToBottom",
          icon: ArrowDown,
          label: t("shortcutsModal.items.scrollToBottom"),
          keys: [fmt("Mod+Enter")],
        },
        {
          id: "abortRunning",
          icon: Square,
          label: t("shortcutsModal.items.abortRunning"),
          keys: ["Esc"],
        },
        {
          id: "recallHistory",
          icon: History,
          label: t("shortcutsModal.items.recallHistory"),
          keys: ["↑", "↓"],
        },
        {
          id: "restoreQueued",
          icon: CornerDownLeft,
          label: t("shortcutsModal.items.restoreQueued"),
          keys: [formatKeybindingDisplay("Alt+↑", mac)],
        },
        {
          id: "acceptSuggestion",
          icon: Sparkles,
          label: t("shortcutsModal.items.acceptSuggestion"),
          keys: ["Tab", "→"],
        },
        {
          id: "quickStartWork",
          icon: Command,
          label: t("settings.shortcuts.actions.quickStartWork.label"),
          keys: [fmt(keybindings.quickStartWork)],
        },
      ],
    },
    {
      id: "approvals",
      title: t("shortcutsModal.groups.approvals"),
      items: [
        {
          id: "approveOnce",
          icon: Check,
          label: t("shortcutsModal.items.approveOnce"),
          keys: [mac ? "↩" : "Enter", fmt("Mod+Enter")],
        },
        {
          id: "approveSession",
          icon: ShieldCheck,
          label: t("shortcutsModal.items.approveSession"),
          keys: [mac ? "⇧↩" : "Shift+Enter", fmt("Mod+Shift+Enter")],
        },
        {
          id: "denyApproval",
          icon: XCircle,
          label: t("shortcutsModal.items.denyApproval"),
          keys: ["Esc", mac ? "⌘⌫" : "Ctrl+Backspace"],
        },
        {
          id: "holdToQuit",
          icon: Power,
          label: t("shortcutsModal.items.holdToQuit"),
          keys: [t("shortcutsModal.holdKey", { key: fmt("Mod+Q") })],
        },
      ],
    },
  ];

  const renderSection = (section: CheatsheetSection) => (
    <section key={section.id} className="space-y-1.5">
      <h3 className="px-2 text-[11px] font-medium tracking-[0.01em] text-[var(--fg-subtle)]">
        {section.title}
      </h3>
      <div className="space-y-0.5">
        {section.items.map((item) => {
          const Icon = item.icon;
          const content = (
            <>
              <span className="flex min-w-0 items-center gap-2">
                <Icon
                  className={cn(
                    "size-3.5 shrink-0",
                    item.onRun
                      ? "text-[var(--fg-muted)]"
                      : "text-[var(--fg-subtle)]",
                  )}
                  strokeWidth={1.5}
                />
                <span
                  className={cn(
                    "truncate text-[12.5px] leading-5",
                    item.onRun ? "text-[var(--fg)]" : "text-[var(--fg-muted)]",
                  )}
                >
                  {item.label}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {item.keys.map((keyLabel) => (
                  <Kbd key={keyLabel} variant="cap">
                    {keyLabel}
                  </Kbd>
                ))}
              </span>
            </>
          );

          if (item.onRun) {
            return (
              <button
                key={item.id}
                type="button"
                onClick={item.onRun}
                className="flex h-7.5 w-full cursor-pointer items-center justify-between gap-3 rounded-[7px] px-2 text-left transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
              >
                {content}
              </button>
            );
          }

          return (
            <div
              key={item.id}
              className="flex h-7.5 items-center justify-between gap-3 rounded-[7px] px-2"
            >
              {content}
            </div>
          );
        })}
      </div>
    </section>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={t("shortcutsModal.title")}
      testId="shortcuts-cheatsheet-modal"
      className="max-h-[min(84vh,680px)] w-[min(760px,calc(100vw-32px))]"
    >
      <DialogHeader
        leading={
          <div className="flex min-w-0 items-center gap-2">
            <Keyboard
              className="size-4 shrink-0 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <span className="truncate text-[13.5px] font-medium tracking-[-0.005em] text-[var(--fg)]">
              {t("shortcutsModal.title")}
            </span>
            <Kbd variant="cap">{fmt(keybindings.shortcutsHelp)}</Kbd>
          </div>
        }
        actions={
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => runAndClose(onOpenCommandPalette)}
              className="h-7 gap-1.5 px-2 text-[12px] text-[var(--fg-muted)]"
            >
              <Search className="size-3.5" strokeWidth={1.5} />
              <span>{t("palette.title")}</span>
              <Kbd>{fmt(keybindings.commandPalette)}</Kbd>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => runAndClose(() => openSettings("shortcuts"))}
              className="h-7 gap-1.5 px-2.5 text-[12px]"
            >
              <SlidersHorizontal className="size-3.5" strokeWidth={1.5} />
              <span>{t("shortcutsModal.customize")}</span>
            </Button>
          </div>
        }
        onClose={onClose}
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="grid grid-cols-1 gap-x-6 gap-y-5 sm:grid-cols-2">
          <div className="space-y-5">{leftSections.map(renderSection)}</div>
          <div className="space-y-5">{rightSections.map(renderSection)}</div>
        </div>
      </div>

      <footer className="flex h-8 shrink-0 items-center justify-between border-t border-[var(--border)] px-4 text-[11px] text-[var(--fg-subtle)] select-none">
        <span>{t("shortcutsModal.clickHint")}</span>
        <span className="inline-flex items-center gap-1.5">
          <Kbd variant="cap">Esc</Kbd>
          <span>{t("palette.footerClose")}</span>
        </span>
      </footer>
    </Dialog>
  );
}
