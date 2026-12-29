// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import { ArchivedThreadsModal } from "../src/components/ArchivedThreadsModal.tsx";
import { AutomationRunHistoryView } from "../src/components/automations/AutomationRunHistoryView.tsx";
import { TodoBar } from "../src/components/composer/TodoBar.tsx";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { ConfirmDialog } from "../src/components/ui/confirm-dialog.tsx";
import { Dialog } from "../src/components/ui/dialog.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import { RpcError } from "../src/lib/core-client.ts";
import { type TeamRunView, useAgentHubStore } from "../src/store/agent-hub-store.ts";
import type { AutomationRunView, AutomationView } from "../src/store/automations-store.ts";
import { type AutopilotStatusView, useAutopilotStore } from "../src/store/autopilot-store.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import {
  getCoreClient,
  resetSessionStore,
  type SessionSummary,
  useSessionStore,
} from "../src/store/session-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 56,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: 0, size: 56 })),
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));

const t = i18n.t.bind(i18n);
const notFound = () => new RpcError("gone", -32001, { code: "SESSION_NOT_FOUND" });

function session(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return { id, runtimeId: "pi", cwd: "/w/alpha", status: "idle", createdAt: 100, title: id, ...patch };
}

type Handler = (payload: { sessionId: string }) => unknown;

/** Answers Core commands by name and returns the dispatched `[name, payload]` pairs. */
function mockCore(handlers: Record<string, Handler>) {
  const calls: [string, unknown][] = [];
  vi.spyOn(getCoreClient(), "query").mockResolvedValue([] as never);
  vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (cmd: {
    name: string;
    payload: { sessionId: string };
  }) => {
    calls.push([cmd.name, cmd.payload]);
    return handlers[cmd.name]?.(cmd.payload);
  }) as never);
  return calls;
}

const toasts = () => useToastStore.getState().items;
const sessionIds = () => useSessionStore.getState().sessions.map((s) => s.id);
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};
const button = (name: string, root: HTMLElement = document.body) =>
  within(root).getByRole("button", { name });

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  resetSessionStore();
  useToastStore.setState({ items: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useProjectsStore.setState({ projects: [], activeProjectId: null });
  useAutopilotStore.setState({ byCwd: {}, busyCwd: [] });
  useAgentHubStore.setState({ hubOpen: false, teamRuns: [] });
  resetSessionStore();
});

describe("disposeSession", () => {
  it("removes the local copy when Core no longer has the session", async () => {
    mockCore({
      "session.dispose": () => {
        throw notFound();
      },
    });
    useSessionStore.setState({ sessions: [session("a"), session("b")] });
    await useSessionStore.getState().disposeSession("a");
    expect(sessionIds()).toEqual(["b"]);
  });

  it("rejects and keeps the session on any other error, whatever its text says", async () => {
    const error = new RpcError("Session not found", -32000, { code: "SOMETHING_ELSE" });
    mockCore({
      "session.dispose": () => {
        throw error;
      },
    });
    useSessionStore.setState({ sessions: [session("a")] });
    await expect(useSessionStore.getState().disposeSession("a")).rejects.toBe(error);
    expect(sessionIds()).toEqual(["a"]);
  });
});

describe("removing a project", () => {
  it("lists the project again and rejects when Core could not remove it", async () => {
    mockCore({
      "workspace.remove": () => {
        throw new Error("disk busy");
      },
    });
    useSessionStore.setState({ connectionState: "connected" });
    const project = (id: string) => ({ id, name: id, path: `/w/${id}`, collapsed: false, addedAt: 1, openedAt: 1 });
    useProjectsStore.setState({
      projects: [project("a"), project("b"), project("c")],
      activeProjectId: "b",
      syncedPaths: ["/w/a", "/w/b", "/w/c"],
      dismissedPaths: [],
    });
    await expect(useProjectsStore.getState().removeProject("b")).rejects.toThrow("disk busy");
    const state = useProjectsStore.getState();
    expect(state.projects.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(state.activeProjectId).toBe("b");
    expect(state.dismissedPaths).toEqual([]);
  });
});

describe("archived threads batch actions", () => {
  const archived = (id: string) => session(id, { archived: true, archivedAt: 200 });

  function openBatch(ids: string[]) {
    const sessions = ids.map(archived);
    useSessionStore.setState({
      sessions,
      hasMessagesBySession: Object.fromEntries(ids.map((id) => [id, true])),
    });
    render(
      <TooltipProvider>
        <ArchivedThreadsModal open />
      </TooltipProvider>,
    );
    fireEvent.click(button(t("settings.archivedModal.batchManage")));
    fireEvent.click(button(t("settings.archivedModal.selectAll")));
  }

  const failFor =
    (failing: string[], result: (id: string) => unknown): Handler =>
    ({ sessionId }) => {
      if (failing.includes(sessionId)) throw new Error("boom");
      return result(sessionId);
    };

  async function deleteSelected() {
    await click(button(t("settings.archivedModal.deleteSelected")));
    await click(button(t("sidebar.deleteThread"), screen.getByRole("alertdialog")));
  }

  it("counts deleted and failed threads and keeps the failed ones", async () => {
    mockCore({ "session.dispose": failFor(["b"], () => ({ ok: true })) });
    openBatch(["a", "b", "c"]);
    await deleteSelected();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      tone: "warning",
      title: t("settings.archivedModal.batchDeletePartial", { done: 2, failed: 1 }),
    });
    expect(sessionIds()).toEqual(["b"]);
    expect(screen.getByText(t("settings.archivedModal.selectedCount", { count: 1 }))).toBeTruthy();
  });

  it("never claims success when every delete failed", async () => {
    mockCore({ "session.dispose": failFor(["a", "b"], () => ({ ok: true })) });
    openBatch(["a", "b"]);
    await deleteSelected();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      tone: "error",
      title: t("settings.archivedModal.batchDeleteFailed", { count: 2 }),
    });
    expect(sessionIds().sort()).toEqual(["a", "b"]);
  });

  it("undoes a partial restore for the restored threads only and reports undo failures", async () => {
    const calls = mockCore({
      "session.unarchive": failFor(["b"], (id) => session(id, { archived: false })),
      "session.archive": failFor(["c"], archived),
    });
    openBatch(["a", "b", "c"]);
    await click(button(t("settings.archivedModal.restoreSelected")));
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      tone: "warning",
      title: t("settings.archivedModal.batchRestorePartial", { done: 2, failed: 1 }),
    });

    const undo = toasts()[0]!.action!;
    expect(undo.label).toBe(t("common.undo"));
    useToastStore.setState({ items: [] });
    await act(async () => undo.onClick());
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(
      calls.filter(([name]) => name === "session.archive").map(([, p]) => (p as { sessionId: string }).sessionId).sort(),
    ).toEqual(["a", "c"]);
    expect(toasts()[0]).toMatchObject({
      tone: "warning",
      title: t("settings.archivedModal.batchRearchivePartial", { done: 1, failed: 1 }),
    });
  });

  it("offers undo after a complete restore", async () => {
    mockCore({ "session.unarchive": ({ sessionId }) => session(sessionId, { archived: false }) });
    openBatch(["a", "b"]);
    await click(button(t("settings.archivedModal.restoreSelected")));
    expect(toasts()[0]).toMatchObject({
      tone: "success",
      message: t("settings.archivedModal.batchRestoredToast", { count: 2 }),
      action: { label: t("common.undo") },
    });
  });
});

const confirmProps = {
  open: true,
  title: "Sure?",
  description: "desc",
  confirmLabel: "Do it",
  cancelLabel: "No",
  onCancel: () => {},
};

function StackedConfirm({ removeOpener }: { readonly removeOpener: boolean }) {
  const [open, setOpen] = useState(false);
  const [removed, setRemoved] = useState(false);
  return (
    <Dialog open onClose={() => {}} ariaLabel="Parent">
      {!removed && (
        <button type="button" onClick={() => setOpen(true)}>
          Open
        </button>
      )}
      <ConfirmDialog
        {...confirmProps}
        open={open}
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          setRemoved(removeOpener);
          setOpen(false);
        }}
      />
    </Dialog>
  );
}

describe("ConfirmDialog layering", () => {
  it("stacks on a modal Dialog so it stays reachable", () => {
    const onConfirm = vi.fn();
    render(
      <Dialog open onClose={() => {}} ariaLabel="Parent">
        <ConfirmDialog {...confirmProps} onConfirm={onConfirm} />
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Sure?" });
    expect(dialog.dataset.uiDialog).toBe("nested");
    // Radix turns pointer events off for everything but its top modal layer.
    expect(dialog.style.pointerEvents).toBe("auto");
    fireEvent.click(button("Do it", dialog));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("describes a stacked dialog with its description text", () => {
    render(
      <Dialog open onClose={() => {}} ariaLabel="Parent">
        <ConfirmDialog {...confirmProps} onConfirm={() => {}} />
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Sure?" });
    const ids = dialog.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(ids).toHaveLength(1);
    const matches = document.querySelectorAll(`[id="${ids[0]}"]`);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.textContent).toBe(confirmProps.description);
  });

  it("leaves a dialog without a description undescribed", () => {
    render(
      <Dialog open onClose={() => {}} ariaLabel="Plain">
        <p>Body</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Plain" });
    expect(dialog.hasAttribute("aria-describedby")).toBe(false);
  });

  it("keeps the plain alert dialog elsewhere", () => {
    render(<ConfirmDialog {...confirmProps} onConfirm={() => {}} />);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  describe("focus after a stacked dialog closes", () => {
    async function openFromButton(removeOpener: boolean) {
      render(<StackedConfirm removeOpener={removeOpener} />);
      const opener = button("Open");
      opener.focus();
      await click(opener);
      expect(document.activeElement).toBe(button("No"));
      return opener;
    }

    it("returns to the button that opened it", async () => {
      const opener = await openFromButton(false);
      await click(button("No"));
      await waitFor(() => expect(document.activeElement).toBe(opener));
    });

    it("stays in the parent dialog when that button is gone", async () => {
      await openFromButton(true);
      await click(button("Do it"));
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Parent" })),
      );
    });
  });
});

describe("clearing the task list", () => {
  it("asks first, blocks a second submit, and stays open with an error when it fails", async () => {
    let reject!: (err: Error) => void;
    const onClear = vi.fn(() => new Promise<void>((_, r) => { reject = r; }));
    render(
      <TooltipProvider>
        <TodoBar items={[{ id: "1", text: "One", status: "active" }]} onClear={onClear} />
      </TooltipProvider>,
    );
    await click(button(t("todo.clearAll")));
    expect(onClear).not.toHaveBeenCalled();
    const confirm = button(t("todo.clearConfirmAction"), screen.getByRole("alertdialog"));
    await click(confirm);
    await click(confirm);
    expect(onClear).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("boom")));
    expect(toasts()[0]?.tone).toBe("error");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });
});

describe("resetting the deduplication ledger", () => {
  const automation = {
    id: "auto",
    name: "Triage",
    source: { id: "github.issues", config: {} },
    policy: { maxItemsPerRun: 3 },
    state: { consecutiveFailures: 0, baselineDone: true },
  } as unknown as AutomationView;
  const runs = [
    { id: "r1", items: [{ key: "i1", title: "One" }, { key: "prompt", title: "Prompt" }] },
    { id: "r2", items: [{ key: "i1", title: "One" }, { key: "i2", title: "Two" }] },
  ].map((r) => ({ ...r, automationId: "auto", trigger: "manual", status: "ok", startedAt: 1, sessionIds: [] })) as AutomationRunView[];

  function view(onResetSeen: (key?: string) => Promise<number>) {
    render(
      <TooltipProvider>
        <AutomationRunHistoryView
          automation={automation}
          runs={runs}
          isRunningNow={false}
          onRefresh={() => {}}
          onRunNow={() => {}}
          onCancelRun={() => {}}
          onResetSeen={onResetSeen}
          onJumpToSession={() => {}}
        />
      </TooltipProvider>,
    );
  }

  it("states the scope, then reports how many entries were cleared", async () => {
    const onResetSeen = vi.fn(async () => 7);
    view(onResetSeen);
    await click(button(t("automations.history.resetAllSeen")));
    expect(onResetSeen).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain(
      t("automations.history.resetAllConfirmDescItems", { name: "Triage", items: 2, max: 3 }),
    );
    await click(button(t("automations.history.resetAllSeen"), dialog));
    expect(onResetSeen).toHaveBeenCalledWith(undefined);
    expect(toasts()[0]?.message).toBe(t("automations.history.resetAllDone", { count: 7 }));
  });

  it("reports a failed single reset instead of success", async () => {
    view(async () => {
      throw new Error("boom");
    });
    await click(screen.getAllByRole("button", { name: t("automations.history.reprocessItem") })[0]!);
    expect(toasts().map((x) => x.tone)).toEqual(["error"]);
  });
});

describe("aborting a team flow", () => {
  it("confirms, then reports a failure and keeps the dialog open", async () => {
    mockCore({});
    const abortTeamRun = vi.fn(async () => {
      throw new Error("boom");
    });
    const run: TeamRunView = {
      id: "run-1",
      flowId: "f",
      cwd: "/w/alpha",
      goal: "Ship it",
      status: "running",
      currentStepIndex: 0,
      steps: [],
      createdAt: 1,
      updatedAt: 1,
    };
    useAgentHubStore.setState({
      hubOpen: true,
      teamRuns: [run],
      abortTeamRun,
      refreshAll: async () => {},
    });
    render(
      <TooltipProvider>
        <AgentHubDrawer />
      </TooltipProvider>,
    );
    await click(button(t("agentHub.abortFlow")));
    expect(abortTeamRun).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Ship it");
    await click(button(t("agentHub.abortFlow"), dialog));
    expect(abortTeamRun).toHaveBeenCalledWith("run-1");
    expect(toasts()[0]?.tone).toBe("error");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });
});

describe("sidebar", () => {
  function openSidebar() {
    useProjectsStore.setState({
      projects: [{ id: "alpha", name: "alpha", path: "/w/alpha", collapsed: false, addedAt: 1, openedAt: 1 }],
      activeProjectId: "alpha",
    });
    useSessionStore.setState({ connectionState: "connected", sessions: [session("a")] });
    render(
      <TooltipProvider>
        <Sidebar width={260} />
      </TooltipProvider>,
    );
  }

  it("stops full hosting only after confirming and reports the result", async () => {
    const calls = mockCore({ "autopilot.stop": () => ({ cwd: "/w/alpha", enabled: false, items: [] }) });
    useAutopilotStore.setState({
      byCwd: { "/w/alpha": { cwd: "/w/alpha", enabled: true, items: [] } as unknown as AutopilotStatusView },
    });
    openSidebar();
    fireEvent.contextMenu(screen.getByText("alpha"));
    await click(await screen.findByRole("menuitem", { name: t("hosting.entry.menuStopNow") }));
    const stops = () => calls.filter(([name]) => name === "autopilot.stop");
    expect(stops()).toHaveLength(0);
    await click(button(t("hosting.entry.stopConfirmAction"), await screen.findByRole("alertdialog")));
    expect(stops()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      tone: "success",
      message: t("hosting.entry.stoppedToast", { name: "alpha" }),
    });
  });

  it("shows why a delete failed and keeps the thread", async () => {
    mockCore({
      "session.dispose": () => {
        throw new Error("boom");
      },
    });
    openSidebar();
    fireEvent.contextMenu(document.querySelector('[data-sidebar-session-id="a"]')!);
    await click(await screen.findByRole("menuitem", { name: t("sidebar.deleteThread") }));
    await click(button(t("sidebar.deleteThread"), await screen.findByRole("alertdialog")));
    expect(toasts().map((x) => x.tone)).toEqual(["error"]);
    expect(sessionIds()).toEqual(["a"]);
  });
});
