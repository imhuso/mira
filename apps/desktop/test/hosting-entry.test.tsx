// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPalette } from "../src/components/CommandPalette.tsx";
import { HostingStartDialog } from "../src/components/hosting/entry/HostingStartDialog.tsx";
import {
  openHostingFlow,
  useHostingEntryStore,
} from "../src/components/hosting/entry/hosting-entry-store.ts";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { TopbarOverflowMenu } from "../src/components/topbar/TopbarOverflowMenu.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import { useAutopilotStore } from "../src/store/autopilot-store.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { useSecretaryStore } from "../src/store/secretary-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const PROJECTS = ["mira", "other"].map((name, index) => ({
  id: `p${index}`,
  name,
  path: `/w/${name}`,
  collapsed: false,
  addedAt: 1,
  openedAt: 1,
}));

const DRIVERS = [
  { id: "external", label: "external", description: "", builtin: true },
  { id: "unattended", label: "unattended", description: "", builtin: true },
  { id: "secretary", label: "secretary", description: "", builtin: false },
];

function mockCore(secretaryEnabled: boolean) {
  vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) => {
    if (q.name === "autopilot.drivers") {
      return secretaryEnabled ? DRIVERS : DRIVERS.filter((d) => d.id !== "secretary");
    }
    if (q.name === "secretary.status") return { enabled: secretaryEnabled };
    return [];
  }) as never);
  return vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (command: {
    name: string;
    payload: { cwd?: string };
  }) => {
    if (command.name === "autopilot.start" && command.payload.cwd === "/w/other") {
      throw new Error("boom");
    }
    return { cwd: command.payload.cwd, enabled: true, items: [], pausedAutomationIds: [] };
  }) as never);
}

function startDialog() {
  act(() => useHostingEntryStore.getState().open({ mode: "full", projectPath: "/w/mira" }));
  render(<HostingStartDialog />);
}

describe("hosting entry", () => {
  beforeAll(async () => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    Element.prototype.scrollIntoView ??= () => {};
    await i18n.changeLanguage("zh-CN");
  });
  beforeEach(() => {
    useSessionStore.setState({
      connectionState: "connected",
      activeSessionId: null,
      registeredCommands: { "issue.start": true },
      deniedCommands: {},
    } as never);
    useProjectsStore.setState({ projects: PROJECTS, activeProjectId: "p0" } as never);
    useAutopilotStore.setState({ byCwd: {}, busyCwd: [], drivers: [] });
    useSecretaryStore.setState({ enabled: undefined } as never);
    useHostingEntryStore.setState({ request: null });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("preselects standard hosting from a session and full hosting elsewhere", () => {
    openHostingFlow();
    expect(useHostingEntryStore.getState().request?.mode).toBe("full");
    useSessionStore.setState({ activeSessionId: "sess-1" } as never);
    openHostingFlow();
    expect(useHostingEntryStore.getState().request?.mode).toBe("standard");
  });

  it("opens full hosting for the chosen project from its menu, even with a session active", async () => {
    mockCore(true);
    useSessionStore.setState({ activeSessionId: "sess-1" } as never);
    render(
      <TooltipProvider>
        <Sidebar width={260} />
      </TooltipProvider>,
    );
    const menus = screen.getAllByRole("button", { name: i18n.t("sidebar.projectActions") });
    expect(menus).toHaveLength(PROJECTS.length);
    fireEvent.keyDown(menus[1]!, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "开启全托管…" }));
    expect(useHostingEntryStore.getState().request).toMatchObject({
      mode: "full",
      projectPath: "/w/other",
    });
  });

  it.each([
    [null, "full"],
    ["sess-1", "standard"],
  ])("opens hosting from the command palette (session %s) as %s", async (activeSessionId, mode) => {
    mockCore(true);
    useSessionStore.setState({ activeSessionId } as never);
    const onOpenChange = vi.fn();
    render(<CommandPalette open onOpenChange={onOpenChange} onToggleInspector={() => {}} />);
    fireEvent.click(await screen.findByText("托管…"));
    await waitFor(() => expect(useHostingEntryStore.getState().request?.mode).toBe(mode));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("starts standard hosting without starting full hosting", async () => {
    const dispatch = mockCore(true);
    act(() => useHostingEntryStore.getState().open({ mode: "standard" }));
    render(<HostingStartDialog />);
    fireEvent.click(screen.getByRole("button", { name: "开启普通托管" }));
    await waitFor(() => expect(useHostingEntryStore.getState().request).toBeNull());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ name: "unattended.set" }));
  });

  it.each([
    [true, "secretary"],
    [false, "unattended"],
  ])("defaults the driver (secretary plugin %s) to %s", async (enabled, driver) => {
    const dispatch = mockCore(enabled);
    startDialog();
    await screen.findByTestId("autopilot-driver-field");
    await waitFor(() => expect(useSecretaryStore.getState().enabled).toBe(enabled));
    expect(screen.queryByTestId("hosting-secretary-note") === null).toBe(enabled);
    fireEvent.click(screen.getByRole("button", { name: "开启全托管" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({
        name: "autopilot.start",
        payload: expect.objectContaining({ cwd: "/w/mira", driver }),
      }),
    );
  });

  it("confirms all projects, excludes later ones and reports failures per project", async () => {
    const dispatch = mockCore(true);
    startDialog();
    fireEvent.click(screen.getByText("全部项目"));
    fireEvent.click(screen.getByRole("button", { name: "开启全托管" }));
    const confirm = screen.getByTestId("hosting-start-confirm");
    expect(
      within(confirm)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["mira", "other"]);
    expect(dispatch).not.toHaveBeenCalled();
    act(() =>
      useProjectsStore.setState({
        projects: [...PROJECTS, { ...PROJECTS[0]!, id: "p9", name: "late", path: "/w/late" }],
      } as never),
    );
    fireEvent.click(screen.getByRole("button", { name: "确认开启" }));
    const outcome = await screen.findByTestId("hosting-start-outcome");
    expect(outcome.textContent).toContain("已开启：mira");
    expect(within(outcome).getByRole("listitem").textContent).toContain("other");
    expect(dispatch).toHaveBeenCalledTimes(2);
    for (const [index, cwd] of ["/w/mira", "/w/other"].entries()) {
      expect(dispatch).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({ payload: expect.objectContaining({ cwd }) }),
      );
    }
  });

  it("shows no hosting entry on a device that may not start either kind", async () => {
    const menu = () =>
      render(
        <TopbarOverflowMenu
          isSecretarySession={false}
          sessionId={null}
          streamSessionId={null}
          noteEditing={false}
          onNoteEditingChange={() => {}}
          openInTarget={null}
          issuesAvailable={false}
          controlIds={["hosting"]}
          issuesActive={false}
          onIssuesAction={() => {}}
          pluginPages={[]}
          activePluginPageId={null}
          inspectorOpen={false}
          onPluginPageAction={() => {}}
        />,
      );
    menu();
    fireEvent.keyDown(screen.getByTestId("topbar-overflow-menu"), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: "托管…" })).toBeTruthy();
    cleanup();

    useSessionStore.setState({
      deniedCommands: { "unattended.set": true, "autopilot.start": true },
    } as never);
    menu();
    fireEvent.keyDown(screen.getByTestId("topbar-overflow-menu"), { key: "Enter" });
    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: "托管…" })).toBeNull();
  });
});
