import { ListTodo } from "lucide-react";
import { Fragment, lazy, type ReactNode, Suspense, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { formatKeybindingDisplay, modKeyLabel } from "../../lib/keybindings.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { useIssueBoardStore } from "../../store/issue-board-store.ts";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import {
  resolveTopbarLayout,
  type TopbarBuiltinId,
  topbarPageControlId,
  useTopbarStore,
} from "../../store/topbar-store.ts";
import { HostingControl } from "../hosting/entry/HostingControl.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { PluginAppIcon } from "../plugin-page/plugin-page-primitives.tsx";
import { PowerQuickControl } from "../PowerQuickControl.tsx";
import { SessionNoteButton } from "../SessionNoteButton.tsx";
import { SessionReminderBadge } from "../SessionReminderBadge.tsx";
import { SessionStatusControl } from "../SessionStatusControl.tsx";
import { StreamDetailToggle } from "../stream/StreamDetailToggle.tsx";
import { TeamTopbarStatusButton } from "../TeamTopbarControl.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import type { TopbarControlsProps } from "./topbar-types.ts";
import { TopbarOverflowMenu } from "./TopbarOverflowMenu.tsx";

const AutomationQuickControl = lazy(() =>
  import("../AutomationQuickControl.tsx").then((m) => ({ default: m.AutomationQuickControl })),
);

/**
 * The top bar's controls in the user's arrangement. Session status and reminders are
 * always here, and a control kept behind "⋯" still shows up while it runs or needs the user.
 */
export function TopbarControls(props: TopbarControlsProps) {
  const {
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
  } = props;
  const { t } = useTranslation();
  const wide = useLayoutMode() === "wide";
  const stored = useTopbarStore((s) => s.stored);
  const issuesOpenExternally = useIssueBoardStore((s) => s.providers.some((p) => p.externalUrl));
  const issuesShortcut = useKeybindingsStore((s) => s.bindings.openGithubIssues);

  const layout = useMemo(
    () => resolveTopbarLayout(stored, pluginPages.map((p) => p.id), wide),
    [stored, pluginPages, wide],
  );

  /** `collapsed`: the control lives behind "⋯" and may only show a state worth seeing. */
  const builtin: Record<TopbarBuiltinId, (collapsed: boolean) => ReactNode> = {
    note: (collapsed) =>
      sessionId && (
        <SessionNoteButton
          sessionId={sessionId}
          editing={noteEditing}
          onEditingChange={onNoteEditingChange}
          hideWhenEmpty={collapsed}
        />
      ),
    streamDetail: (collapsed) =>
      !collapsed && streamSessionId && <StreamDetailToggle sessionId={streamSessionId} />,
    openIn: (collapsed) =>
      !collapsed &&
      openInTarget && (
        <OpenInControl
          targetPath={openInTarget.path}
          isWorktree={openInTarget.isWorktree}
          worktreeBranch={openInTarget.branch}
          variant="topbar"
          testId="topbar-open-in"
        />
      ),
    issues: (collapsed) =>
      !collapsed &&
      issuesAvailable && (
        <IconButton
          label={
            issuesOpenExternally
              ? `${t("issues.title")} · ${t("app.openExternalModifierHint", { shortcut: modKeyLabel() })}`
              : t("issues.title")
          }
          shortcut={formatKeybindingDisplay(issuesShortcut)}
          aria-pressed={inspectorOpen && issuesActive}
          active={inspectorOpen && issuesActive}
          onClick={(e) => onIssuesAction(e, { toggleIfActive: true })}
        >
          <ListTodo className="size-4" strokeWidth={1.5} />
        </IconButton>
      ),
    automations: (collapsed) => (
      <Suspense fallback={null}>
        <AutomationQuickControl hideWhenIdle={collapsed} />
      </Suspense>
    ),
    hosting: (collapsed) => <HostingControl showWhenIdle={!collapsed} />,
    power: (collapsed) => <PowerQuickControl hideWhenIdle={collapsed} />,
    team: (collapsed) => <TeamTopbarStatusButton hideWhenIdle={collapsed} />,
  };

  const renderControl = (id: string, collapsed: boolean): ReactNode => {
    if (Object.hasOwn(builtin, id)) return builtin[id as TopbarBuiltinId](collapsed);
    const page = pluginPages.find((p) => topbarPageControlId(p.id) === id);
    if (collapsed || isSecretarySession || !page) return null;
    const active = inspectorOpen && activePluginPageId === page.id;
    return (
      <IconButton
        label={page.title}
        aria-pressed={active}
        active={active}
        onClick={(e) => onPluginPageAction(page.id, e, { toggleIfActive: true })}
      >
        <PluginAppIcon name={page.icon} className="size-4" />
      </IconButton>
    );
  };

  // One keyed list, so rearranging never remounts a control (an open popover stays open).
  const controls = [
    ...layout.menu.map((id) => ({ id, collapsed: true })),
    ...layout.bar.map((id) => ({ id, collapsed: false })),
  ];

  return (
    <>
      {sessionId && <SessionStatusControl sessionId={sessionId} />}
      <SessionReminderBadge />
      {controls.map(({ id, collapsed }) => (
        <Fragment key={id}>{renderControl(id, collapsed)}</Fragment>
      ))}
      <TopbarOverflowMenu {...props} controlIds={layout.menu} />
    </>
  );
}
