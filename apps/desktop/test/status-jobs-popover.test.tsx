// @vitest-environment jsdom
import type { StatusItem } from "@mira/ui-api";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusJobsPopover } from "../src/components/status-line/StatusJobsPopover.tsx";
import { useBackgroundJobsStore } from "../src/components/status-line/background-jobs.ts";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import type * as SessionStoreModule from "../src/store/session-store.ts";
import { useStatusStore } from "../src/store/status-store.ts";

const core = vi.hoisted(() => ({ query: vi.fn(), dispatch: vi.fn() }));

vi.mock("../src/store/session-store.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionStoreModule>()),
  getCoreClient: () => ({ ...core, onEvent: () => () => undefined }),
}));

const NOW = new Date("2026-01-01T12:00:00Z").getTime();
const fetchSnapshot = vi.fn(async () => {});
const writeText = vi.fn(async () => {});

type Job = Record<string, unknown>;

function job(id: string, extra: Job = {}): Job {
  return {
    id,
    sessionId: "s1",
    kind: "job",
    command: `run ${id}`,
    cwd: "/tmp/repo",
    status: "running",
    startedAt: NOW - 10_000,
    outputTail: "",
    ...extra,
  };
}

function item(text = "1 job"): StatusItem {
  return { id: "bash.jobs", group: "left", priority: 60, text };
}

function reply(...jobs: Job[]) {
  core.query.mockResolvedValue({ jobs, maxBackgroundJobMs: 60 * 60_000 });
}

const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const trigger = () => screen.getByTestId("status-jobs-trigger");
const rowToggle = (id: string) =>
  screen.getByTestId(`job-row-${id}`).querySelector<HTMLButtonElement>("button[aria-expanded]")!;

async function openPanel(sessionId = "s1", statusItem = item()) {
  const view = render(<StatusJobsPopover item={statusItem} sessionId={sessionId} />);
  fireEvent.click(trigger());
  await flush();
  return view;
}

beforeAll(async () => {
  await ensureLanguageLoaded("en");
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  core.query.mockReset();
  core.dispatch.mockReset().mockResolvedValue({});
  fetchSnapshot.mockClear();
  writeText.mockClear();
  useStatusStore.setState({ fetchSnapshot });
  useBackgroundJobsStore.setState({ bySession: {}, loadingBySession: {} });
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("StatusJobsPopover details", () => {
  it("expands a row to show command, output and metadata, copies both, then collapses", async () => {
    reply(
      job("a", {
        command: "echo one\necho two",
        pid: 4321,
        notifyPattern: "READY",
        outputTail: "line 1\nline 2",
      }),
    );
    await openPanel();
    expect(screen.queryByTestId("job-command")).toBeNull();

    fireEvent.click(rowToggle("a"));
    expect(rowToggle("a").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("job-command").textContent).toBe("echo one\necho two");
    expect(screen.getByTestId("job-output").textContent).toBe("line 1\nline 2");
    for (const text of ["/tmp/repo", "4321", "READY", "Started"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(screen.getByText(new Date(NOW - 10_000).toLocaleString("en"))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    await flush();
    expect(writeText).toHaveBeenLastCalledWith("echo one\necho two");
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy output" }));
    await flush();
    expect(writeText).toHaveBeenLastCalledWith("line 1\nline 2");
    await flush(1500);
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();

    fireEvent.click(rowToggle("a"));
    expect(screen.queryByTestId("job-command")).toBeNull();
  });

  it("says so when there is no output", async () => {
    reply(job("a"));
    await openPanel();
    fireEvent.click(rowToggle("a"));
    expect(screen.getByText("No output yet")).toBeTruthy();
  });

  it("uses a native toggle button and a sibling stop button that does not expand", async () => {
    reply(job("a"));
    await openPanel();
    const toggle = rowToggle("a");
    const stop = screen.getByRole("button", { name: "Stop process" });
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.contains(stop)).toBe(false);

    reply(job("a", { status: "killed", endedAt: NOW }));
    fireEvent.click(stop);
    await flush();
    expect(core.dispatch).toHaveBeenCalledWith({
      name: "session.job.kill",
      payload: { sessionId: "s1", jobId: "a" },
    });
    expect(fetchSnapshot).toHaveBeenCalledWith("s1");
    expect(rowToggle("a").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Stop process" })).toBeNull();
  });
});

describe("StatusJobsPopover refresh", () => {
  it("polls every 2s while running and stops when closed", async () => {
    reply(job("a"));
    await openPanel();
    expect(core.query).toHaveBeenCalledTimes(1);
    await flush(2000);
    expect(core.query).toHaveBeenCalledTimes(2);
    fireEvent.click(trigger());
    await flush(6000);
    expect(core.query).toHaveBeenCalledTimes(2);
  });

  it("does not poll without running jobs", async () => {
    reply(job("a", { status: "done", endedAt: NOW }));
    await openPanel();
    await flush(6000);
    expect(core.query).toHaveBeenCalledTimes(1);
  });

  it("refreshes when the status text changes and never overlaps requests", async () => {
    reply(job("a"));
    const view = await openPanel();
    let release: (value: unknown) => void = () => {};
    core.query.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    view.rerender(<StatusJobsPopover item={item("2 jobs")} sessionId="s1" />);
    await flush(6000);
    expect(core.query).toHaveBeenCalledTimes(2);
    await act(async () => release({ jobs: [job("a")] }));
    await flush(2000);
    expect(core.query).toHaveBeenCalledTimes(3);
    // Settle the pending request so it does not leak into later tests.
    await act(async () => release({ jobs: [] }));
  });

  it("drops the previous session's jobs and ignores its late response", async () => {
    reply(job("a"));
    const view = await openPanel();
    fireEvent.click(rowToggle("a"));
    let releaseOld: (value: unknown) => void = () => {};
    core.query.mockImplementation(({ params }: { params: { sessionId: string } }) =>
      params.sessionId === "s1"
        ? new Promise((resolve) => (releaseOld = resolve))
        : Promise.resolve({ jobs: [job("b", { sessionId: "s2" })] }),
    );
    await flush(2000);
    view.rerender(<StatusJobsPopover item={item()} sessionId="s2" />);
    expect(screen.queryByTestId("job-row-a")).toBeNull();
    await flush();
    await act(async () => releaseOld({ jobs: [job("a")] }));
    expect(screen.queryByTestId("job-row-a")).toBeNull();
    expect(rowToggle("b").getAttribute("aria-expanded")).toBe("false");
  });

  it("follows output only while at the bottom and keeps rows expanded", async () => {
    reply(job("a", { outputTail: "one" }));
    await openPanel();
    fireEvent.click(rowToggle("a"));
    const output = screen.getByTestId("job-output");
    let height = 500;
    Object.defineProperty(output, "scrollHeight", { get: () => height, configurable: true });
    Object.defineProperty(output, "clientHeight", { get: () => 200, configurable: true });

    output.scrollTop = 100;
    fireEvent.scroll(output);
    height = 700;
    reply(job("a", { outputTail: "one\ntwo" }));
    await flush(2000);
    expect(screen.getByTestId("job-output")).toBe(output);
    expect(output.textContent).toBe("one\ntwo");
    expect(output.scrollTop).toBe(100);
    expect(rowToggle("a").getAttribute("aria-expanded")).toBe("true");

    output.scrollTop = 500;
    fireEvent.scroll(output);
    height = 900;
    reply(job("a", { outputTail: "one\ntwo\nthree" }));
    await flush(2000);
    expect(output.scrollTop).toBe(900);
  });
});

describe("StatusJobsPopover recently finished", () => {
  it("lists at most 10, newest first, with status, exit code, duration and no stop", async () => {
    const statuses = ["done", "error", "killed"];
    reply(
      ...Array.from({ length: 12 }, (_, i) =>
        job(`f${i}`, {
          status: statuses[i % 3],
          exitCode: i % 3 === 2 ? null : i % 3,
          startedAt: NOW - 200_000,
          endedAt: NOW - 135_000 + i * 1000,
        }),
      ),
    );
    await openPanel("s1", item("10 recent"));
    expect(screen.getByText("Recently finished")).toBeTruthy();
    const ids = screen.getAllByTestId(/^job-row-/).map((el) => el.dataset.testid);
    expect(ids).toEqual(Array.from({ length: 10 }, (_, i) => `job-row-f${11 - i}`));
    expect(screen.getByTestId("job-row-f3").textContent).toContain("Succeeded · Exit code 0");
    expect(screen.getByTestId("job-row-f4").textContent).toContain("Failed · Exit code 1");
    expect(screen.getByTestId("job-row-f5").textContent).toContain("Stopped");
    expect(screen.getByTestId("job-row-f5").textContent).not.toContain("Exit code");
    expect(screen.getByTestId("job-row-f11").textContent).toContain("1m16s");
    expect(screen.queryByRole("button", { name: "Stop process" })).toBeNull();
  });

  it("de-emphasizes the trigger only when nothing is running", () => {
    const view = render(<StatusJobsPopover item={item("2 recent")} sessionId="s1" />);
    expect(trigger().dataset.recentOnly).toBe("true");
    expect(trigger().className).toContain("opacity-70");
    expect(trigger().textContent).toBe("2 recent");
    view.rerender(<StatusJobsPopover item={item("1 job")} sessionId="s1" />);
    expect(trigger().dataset.recentOnly).toBeUndefined();
    expect(trigger().className).not.toContain("opacity-70");
  });
});

describe("StatusJobsPopover time limit", () => {
  it("warns under 5 minutes using Core's limit, never for services", async () => {
    const startedAt = NOW - 57 * 60_000;
    reply(
      job("deadline", { expiresAt: NOW + 2 * 60_000 }),
      job("perJob", { startedAt, maxDurationMs: 61 * 60_000 }),
      job("fallback", { startedAt }),
      job("plenty", { expiresAt: NOW + 6 * 60_000, startedAt }),
      job("svc", { kind: "service", expiresAt: NOW + 1000, startedAt }),
    );
    await openPanel();
    const text = (id: string) => screen.getByTestId(`job-row-${id}`).textContent;
    expect(text("deadline")).toContain("in about 2 minutes");
    expect(text("perJob")).toContain("in about 4 minutes");
    expect(text("fallback")).toContain("in about 3 minutes");
    expect(text("plenty")).not.toContain("stopped automatically");
    expect(text("svc")).not.toContain("stopped automatically");
  });
});
