// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStatusControl } from "../src/components/SessionStatusControl.tsx";
import { useBackgroundJobsStore } from "../src/components/status-line/background-jobs.ts";
import { StatusJobsPopover } from "../src/components/status-line/StatusJobsPopover.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import { useAgentHubStore } from "../src/store/agent-hub-store.ts";
import type * as SessionStoreModule from "../src/store/session-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useStatusStore } from "../src/store/status-store.ts";

const core = vi.hoisted(() => ({ query: vi.fn(), dispatch: vi.fn() }));

vi.mock("../src/store/session-store.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionStoreModule>()),
  getCoreClient: () => ({ ...core, onEvent: () => () => undefined }),
}));

const fetchSnapshot = vi.fn(async () => {});
const selectSession = vi.fn(async () => {});
let jobs: Record<string, unknown>[] = [];

function job(status = "running") {
  return {
    id: "a",
    sessionId: "s1",
    kind: "job",
    command: "bun run build",
    cwd: "/tmp/repo",
    status,
    startedAt: Date.now() - 1000,
    outputTail: "compiling",
    ...(status === "running" ? {} : { endedAt: Date.now() }),
  };
}

function setSession(extra: Record<string, unknown>) {
  useSessionStore.setState({
    sessions: [],
    sessionsById: {
      s1: { id: "s1", runtimeId: "pi", cwd: "/tmp/repo", status: "idle", createdAt: 1, ...extra },
    },
    selectSession,
  } as never);
}

const background = {
  outcome: { state: "background", summary: "Waiting on a build", source: "reported", updatedAt: 1 },
};
const uncommitted = {
  delivery: {
    sessionId: "s1",
    target: "worktree",
    shared: false,
    state: "uncommitted",
    archivable: false,
    checkedAt: 1,
  },
};

const flush = () => act(async () => {});

async function openCapsule() {
  fireEvent.click(screen.getByTestId("session-status-capsule"));
  await flush();
}

beforeAll(async () => {
  await ensureLanguageLoaded("en");
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  window.innerWidth = 1200;
  jobs = [job()];
  core.query.mockReset().mockImplementation(async () => ({ jobs }));
  core.dispatch.mockReset().mockImplementation(async () => {
    jobs = [job("killed")];
  });
  fetchSnapshot.mockClear();
  selectSession.mockClear();
  useStatusStore.setState({ fetchSnapshot, snapshotsBySession: {} });
  useBackgroundJobsStore.setState({ bySession: {}, loadingBySession: {} });
  useAgentHubStore.setState({ agents: [], activityByAgentId: {} });
  setSession(background);
});

afterEach(cleanup);

describe("SessionStatusControl running section", () => {
  it("shows running jobs with expandable command and output", async () => {
    render(<SessionStatusControl sessionId="s1" />);
    await openCapsule();
    expect(screen.getByText("Running now")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { expanded: false, name: /bun run build/ }));
    expect(screen.getByTestId("job-command").textContent).toBe("bun run build");
    expect(screen.getByTestId("job-output").textContent).toBe("compiling");
    expect(screen.getByTestId("session-status-popover").className).toContain("460px");
  });

  it("lists running teammates from the hub store and opens their session", async () => {
    jobs = [];
    const agent = {
      id: "g1",
      name: "auth-helper",
      parentSessionId: "s1",
      childSessionId: "c1",
      role: "scout",
      status: "waiting_approval",
      lastActivity: "reading files",
    };
    useAgentHubStore.setState({
      agents: [agent, { ...agent, id: "g2", name: "finished-one", status: "idle" }],
    } as never);
    render(<SessionStatusControl sessionId="s1" />);
    await openCapsule();
    expect(screen.getByText("reading files")).toBeTruthy();
    expect(screen.queryByText("finished-one")).toBeNull();
    expect(core.query).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /auth-helper/ }));
    expect(selectSession).toHaveBeenCalledWith("c1");
    expect(screen.queryByTestId("session-status-popover")).toBeNull();
  });

  it("shows the job regardless of the capsule label", async () => {
    setSession(uncommitted);
    render(<SessionStatusControl sessionId="s1" />);
    await openCapsule();
    expect(screen.getByTestId("session-status-running").textContent).toContain("bun run build");
    expect(screen.getByRole("button", { name: i18n.t("delivery.refresh") })).toBeTruthy();
  });

  it("hides the section and stays compact without running content", async () => {
    jobs = [job("done")];
    render(<SessionStatusControl sessionId="s1" />);
    await openCapsule();
    expect(screen.queryByTestId("session-status-running")).toBeNull();
    expect(screen.queryByText("Recently finished")).toBeNull();
    expect(screen.getByTestId("session-status-popover").className).toContain("w-[320px]");
  });

  it("stopping here also updates the status-line panel", async () => {
    render(
      <>
        <SessionStatusControl sessionId="s1" />
        <StatusJobsPopover
          item={{ id: "bash.jobs", group: "left", priority: 60, text: "1 job" }}
          sessionId="s1"
          open
          hideTrigger
        />
      </>,
    );
    await flush();
    // The controlled panel stays open while the capsule panel opens on top of it.
    await openCapsule();
    const inHeader = screen.getByTestId("session-status-running");
    await act(async () => {
      fireEvent.click(inHeader.querySelector('button[aria-label="Stop process"]')!);
    });
    await flush();
    expect(screen.queryByTestId("session-status-running")).toBeNull();
    expect(screen.getByTestId("status-jobs-popover").textContent).toContain("Stopped");
    expect(screen.queryByRole("button", { name: "Stop process" })).toBeNull();
    expect(fetchSnapshot).toHaveBeenCalledWith("s1");
  });

  it("supports expanding and stopping in the compact bottom sheet", async () => {
    window.innerWidth = 390;
    render(<SessionStatusControl sessionId="s1" />);
    await openCapsule();
    fireEvent.click(screen.getByRole("button", { expanded: false, name: /bun run build/ }));
    expect(screen.getByTestId("job-output")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop process" }));
    });
    expect(core.dispatch).toHaveBeenCalledWith({
      name: "session.job.kill",
      payload: { sessionId: "s1", jobId: "a" },
    });
  });
});
