// @vitest-environment jsdom
import type { SecretaryBoardSnapshot, SecretaryNoteView } from "@mira/ui-api";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SecretaryManagedSection } from "../src/components/secretary/SecretaryManagedSection.tsx";
import { readSavedRequirement } from "../src/components/secretary/SecretaryNoteReceipt.tsx";
import { SecretaryWorkbenchPanel } from "../src/components/SecretaryWorkbenchPanel.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import { type AutopilotStatusView, useAutopilotStore } from "../src/store/autopilot-store.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { setSecretaryCoreClientGetter, useSecretaryStore } from "../src/store/secretary-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const status = (name: string, driver: string): AutopilotStatusView => ({
  cwd: `/w/${name}`,
  enabled: true,
  mode: "rolling",
  batchSize: 4,
  batch: 1,
  driver: { id: driver, label: driver },
  items: [],
});

const note = (id: string, project: string | undefined, text: string): SecretaryNoteView => ({
  id,
  kind: "requirement",
  ...(project ? { cwd: `/w/${project}`, projectName: project } : {}),
  text,
  createdAt: 1,
  updatedAt: 1,
});

const board = (notes: readonly SecretaryNoteView[]): SecretaryBoardSnapshot => ({
  activeSecretarySessionId: "sec",
  config: {
    trustedProjects: [],
    visibleProjects: [],
    maxRunning: 3,
    maxGoalContinues: 10,
    model: "",
    driverModel: "",
  },
  runningCount: 0,
  dispatches: [],
  proposals: [],
  grants: [],
  schedules: [],
  notes,
});

function mockCore() {
  vi.spyOn(getCoreClient(), "query").mockResolvedValue(board([]) as never);
  return vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (command: {
    name: string;
    payload: { cwd?: string; cwds?: readonly string[] };
  }) => {
    if (command.name === "autopilot.switch-driver") {
      const results = command.payload.cwds!.map((cwd) => ({
        cwd,
        ok: false,
        error: { code: "X", message: "boom" },
      }));
      return { ok: false, succeeded: 0, failed: results.length, results };
    }
    return { ...status("a", "secretary"), cwd: command.payload.cwd };
  }) as never);
}

describe("secretary managed projects", () => {
  beforeAll(async () => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    await i18n.changeLanguage("zh-CN");
  });
  beforeEach(() => {
    setSecretaryCoreClientGetter(getCoreClient);
    useSessionStore.setState({
      registeredCommands: { "issue.start": true },
      deniedCommands: {},
    } as never);
    useProjectsStore.setState({
      projects: ["a", "b", "c"].map((name) => ({ id: name, name, path: `/w/${name}` })),
    } as never);
    useAutopilotStore.setState({
      byCwd: { "/w/b": status("b", "unattended"), "/w/c": status("c", "secretary") },
      busyCwd: [],
    });
    useSecretaryStore.setState({ board: board([]), loaded: true });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("starts idle projects, switches running ones and keeps failures for a retry", async () => {
    const dispatch = mockCore();
    render(<SecretaryManagedSection />);
    fireEvent.click(screen.getByRole("button", { name: "接管更多项目" }));
    const dialog = screen.getByTestId("secretary-takeover-dialog");
    const box = (name: string) => within(dialog).getByRole("checkbox", { name });
    expect(box("c").hasAttribute("disabled")).toBe(true);
    fireEvent.click(box("a"));
    fireEvent.click(box("b"));
    fireEvent.click(within(dialog).getByRole("button", { name: "接管" }));

    expect((await within(dialog).findByRole("alert")).textContent).toContain("b");
    expect(dispatch.mock.calls.map(([command]) => command)).toEqual([
      {
        name: "autopilot.switch-driver",
        payload: { driver: "secretary", cwds: ["/w/b"] },
      },
      {
        name: "autopilot.start",
        payload: expect.objectContaining({ cwd: "/w/a", driver: "secretary" }),
      },
    ]);
    expect(box("b").getAttribute("aria-checked")).toBe("true");
    expect(box("a").hasAttribute("disabled")).toBe(true);
  });

  it("shows a requirement under its project and removes it", async () => {
    const dispatch = mockCore();
    useSecretaryStore.setState({
      board: board([note("n1", "c", "先别合并"), note("n2", undefined, "用中文写说明")]),
    });
    render(
      <TooltipProvider>
        <SecretaryManagedSection />
      </TooltipProvider>,
    );
    const managed = screen.getByTestId("secretary-managed");
    expect(managed.textContent).toContain("先别合并");
    expect(managed.textContent).not.toContain("用中文写说明");
    expect(screen.getByTestId("secretary-notes").textContent).toContain("所有项目 · 用中文写说明");
    fireEvent.click(within(managed).getByRole("button", { name: "删除这条记录" }));
    expect(dispatch).toHaveBeenCalledWith({
      name: "secretary.note.remove",
      payload: { id: "n1" },
    });
    await waitFor(() => expect(screen.queryByText("先别合并")).toBeNull());
  });

  it("lists user-only waits of managed projects and opens their session", () => {
    mockCore();
    const waiting = (name: string, driver: string): AutopilotStatusView => ({
      ...status(name, driver),
      items: [
        {
          issueId: "1",
          title: `Issue ${name}`,
          state: "running",
          retries: 0,
          userWait: {
            reason: "ask",
            title: `Question ${name}`,
            since: 1,
            sessionId: `s-${name}`,
            requestId: `r-${name}`,
            count: 1,
          },
        },
      ],
    });
    useAutopilotStore.setState({
      byCwd: { "/w/b": waiting("b", "unattended"), "/w/c": waiting("c", "secretary") },
    });
    const opened: unknown[] = [];
    render(
      <TooltipProvider>
        <SecretaryWorkbenchPanel
          open
          embedded
          overlay={false}
          width={320}
          onSelectDispatchedSession={(...args) => opened.push(args)}
          onNewSecretarySession={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByText("Question b")).toBeNull();
    fireEvent.click(screen.getByText("Question c"));
    expect(opened).toEqual([["s-c", "/w/c"]]);
  });

  it("recognizes only stored requirements in tool results", () => {
    const tool = (kind: string, output: unknown) => ({
      id: "t",
      name: "note_save",
      input: {},
      status: "done" as const,
      output: output ?? { content: [{ type: "text", text: JSON.stringify({ id: "n", kind, project: "b" }) }] },
    });
    expect(readSavedRequirement(tool("requirement", undefined))).toEqual({ id: "n", projectName: "b" });
    expect(readSavedRequirement(tool("task", undefined))).toBeUndefined();
    expect(readSavedRequirement(tool("requirement", "not json"))).toBeUndefined();
  });
});
