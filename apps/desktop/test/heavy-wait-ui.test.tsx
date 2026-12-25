// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { HeavyWaitDetails } from "../src/components/agent-hub/HeavyWaitDetails.tsx";
import { BackgroundJobsList } from "../src/components/status-line/BackgroundJobsList.tsx";
import { isActiveJob } from "../src/components/status-line/background-jobs.ts";
import { activeHeavyWait, formatHeavyWait, type HeavyTaskWaitInfo } from "../src/lib/heavy-wait.ts";
import { settingsMatchById } from "../src/lib/settings-search.ts";

const NOW = 1_800_000_000_000;

const wait: HeavyTaskWaitInfo = {
  reason: "heavy_slot",
  since: NOW - 5_000,
  limit: 1,
  ahead: 2,
  holders: [
    {
      sessionId: "s1",
      sessionTitle: "Fix login",
      projectName: "mira",
      command: "git push",
      since: NOW - 65_000,
    },
  ],
};

beforeAll(async () => {
  await i18n.changeLanguage("zh-CN");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("heavy-task slot waiting", () => {
  it("is only active while the tool is running and the wait is set", () => {
    const progress = { kind: "waiting", wait };
    expect(activeHeavyWait({ status: "running", progress })).toBe(wait);
    expect(activeHeavyWait({ status: "running", progress: { kind: "waiting" } })).toBeUndefined();
    expect(activeHeavyWait({ status: "running", progress: { kind: "stream" } })).toBeUndefined();
    expect(activeHeavyWait({ status: "done", progress })).toBeUndefined();
    expect(formatHeavyWait(i18n.t.bind(i18n), wait)).toBe("等待重任务名额 · 前面还有 2 个");
  });

  it("shows holders with project, session and running time", () => {
    render(<HeavyWaitDetails wait={wait} />);
    const holders = screen.getByTestId("heavy-wait-holders");
    expect(holders.textContent).toContain("mira · Fix login");
    expect(holders.textContent).toContain("已运行 1m 5s");
    expect(screen.getByTestId("heavy-wait-details").textContent).toContain("占用中 1/1");
  });

  it("keeps a queued job stoppable without pid or start time", () => {
    const job = {
      id: "j1",
      sessionId: "s",
      kind: "job" as const,
      command: "bun run test",
      cwd: "/tmp",
      status: "queued" as const,
      startedAt: NOW - 5_000,
      outputTail: "",
      heavyWait: wait,
    };
    expect(isActiveJob(job)).toBe(true);
    const onStop = vi.fn();
    render(<BackgroundJobsList jobs={[job]} now={NOW} killingId={null} onStop={onStop} />);
    const row = screen.getByTestId("job-row-j1");
    expect(row.textContent).toContain("等待重任务名额 · 前面还有 2 个");
    screen.getByRole("button", { name: i18n.t("statusLine.jobsPopover.stop") }).click();
    expect(onStop).toHaveBeenCalledWith("j1");
  });

  it("is findable in settings search", () => {
    expect(settingsMatchById("heavyTasks.slots", (key) => key)).toMatchObject({ tab: "tools" });
  });
});
