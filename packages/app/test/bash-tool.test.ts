import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import type { ToolProgress } from "@mira/tool-api";
import { STATUS_CONTRIBUTION_POINT, type StatusItemContributor } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import {
  BASH_JOBS_CHANGED_TOPIC,
  BASH_STATUS_ITEM_ID,
  BashJobManager,
  MAX_BACKGROUND_JOB_MS,
  detectBroadFilesystemScanCommand,
  detectUnboundedFollowCommand,
  registerCoreBashTool,
} from "../src/tools/bash-tool.ts";

describe("WP-3 Core bash tool (background jobs, services, notify, status, CLI)", () => {
  const managers: BashJobManager[] = [];

  afterEach(() => {
    for (const m of managers) {
      m.disposeAll();
    }
    managers.length = 0;
  });

  it("reports foreground and background commands as running, but not services", async () => {
    const manager = new BashJobManager();
    managers.push(manager);
    const ctx = { cwd: process.cwd(), metadata: { sessionId: "sess-busy" } };

    await manager.execute({ command: "sleep 30", name: "dev-server" }, ctx);
    expect(manager.hasCommandRunningSince(Date.now())).toBe(false);

    const foreground = manager.execute({ command: "sleep 0.5" }, ctx);
    await expect.poll(() => manager.hasCommandRunningSince(Date.now())).toBe(true);
    expect(manager.hasCommandRunningSince(Date.now() - 30_000)).toBe(false);
    await foreground;
    expect(manager.hasCommandRunningSince(Date.now())).toBe(false);

    await manager.execute({ command: "sleep 30", async: true }, ctx);
    expect(manager.hasCommandRunningSince(Date.now())).toBe(true);
  });

  it("promotes long-running foreground commands to background on timeout and notifies on completion", async () => {
    const manager = new BashJobManager();
    managers.push(manager);

    const notifications: Array<{ reason: string; jobId: string; outputTail: string }> = [];
    manager.onNotification((ev) => {
      notifications.push({
        reason: ev.reason,
        jobId: ev.job.id,
        outputTail: ev.job.outputTail,
      });
    });

    const res = await manager.execute(
      {
        command: 'echo "starting"; sleep 0.45; echo "finished-ok"',
        timeout: 0.2,
      },
      { cwd: process.cwd(), metadata: { sessionId: "sess-bg" } },
    );

    expect(res.isError).toBeFalsy();
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("[background:bg_");
    expect(text).toContain("moved to background");

    // Wait for background job to finish and trigger notification
    const deadline = Date.now() + 3000;
    while (notifications.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.reason).toBe("completed");
    expect(notifications[0]?.outputTail).toContain("finished-ok");
  });

  it("starts a named service with log ready detection, reports ui.status, and supports RPC jobs/kill", async () => {
    const kernel = new Kernel();
    const router = new CoreRpcRouter(kernel);
    const manager = registerCoreBashTool(kernel);
    managers.push(manager);

    const res = await manager.execute(
      {
        name: "api-dev",
        command: 'echo "booting"; sleep 0.1; echo "LISTENING_OK"; sleep 30',
        ready: "LISTENING_OK",
        readyTimeout: 5,
      },
      { cwd: process.cwd(), metadata: { sessionId: "sess-svc" } },
    );

    expect(res.isError).toBeFalsy();
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("[service:api-dev");
    expect(text).toContain("ready]");

    // ui.status contributor reports running service count
    const contributors = kernel.contributions.getAll<StatusItemContributor>(
      STATUS_CONTRIBUTION_POINT,
    );
    const bashContrib = contributors.find((c) => c.id === BASH_STATUS_ITEM_ID);
    expect(bashContrib).toBeDefined();
    const statusCtx = {
      sessionId: "sess-svc",
      cwd: process.cwd(),
      runtimeId: "pi",
    };
    const statusItem = await bashContrib!.provide(statusCtx);
    expect(statusItem && "text" in statusItem ? statusItem.text : "").toContain("1 svc");

    // CLI/RPC parity: session.jobs & session.job.kill
    const listed = (await router.dispatch("session.jobs", {
      sessionId: "sess-svc",
    })) as {
      jobs: Array<{
        id: string;
        name?: string;
        status: string;
        maxDurationMs?: number;
        expiresAt?: number;
      }>;
      maxBackgroundJobMs: number;
    };
    expect(listed.maxBackgroundJobMs).toBe(MAX_BACKGROUND_JOB_MS);
    expect(listed.jobs).toHaveLength(1);
    expect(listed.jobs[0]?.name).toBe("api-dev");
    expect(listed.jobs[0]?.status).toBe("ready");
    expect(listed.jobs[0]?.maxDurationMs).toBeUndefined();
    expect(listed.jobs[0]?.expiresAt).toBeUndefined();

    const changedEvents: Array<{ sessionId: string; jobs: Array<{ status: string }> }> = [];
    const offChanged = kernel.events.on(BASH_JOBS_CHANGED_TOPIC, (payload) => {
      changedEvents.push(
        payload as { sessionId: string; jobs: Array<{ status: string }> },
      );
    });
    const killed = (await router.dispatch("session.job.kill", {
      sessionId: "sess-svc",
      jobId: "api-dev",
    })) as { ok: boolean; job: { status: string } };
    offChanged();
    expect(killed.ok).toBe(true);
    expect(killed.job.status).toBe("killed");
    expect(changedEvents).toHaveLength(1);
    expect(changedEvents[0]?.sessionId).toBe("sess-svc");
    expect(changedEvents[0]?.jobs[0]?.status).toBe("killed");

    // Status item retains recent finished entry once service is stopped
    const recentItem = await bashContrib!.provide(statusCtx);
    expect(recentItem).toEqual({
      id: BASH_STATUS_ITEM_ID,
      group: "left",
      priority: 60,
      icon: "terminal",
      text: "1 recent",
      tooltip: "0 active, 1 recent finished",
      command: {
        id: "session.jobs",
        input: { sessionId: "sess-svc" },
      },
    });
  });

  it("exposes maxDurationMs and expiresAt for background jobs only and reports session.jobs maxBackgroundJobMs", async () => {
    const kernel = new Kernel();
    const manager = new BashJobManager(kernel, { maxBackgroundJobMs: 10_000 });
    managers.push(manager);
    kernel.services.register("bashJobs", manager, "test");
    const router = new CoreRpcRouter(kernel);

    const before = Date.now();
    const bgRes = await manager.execute(
      { command: "sleep 30", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "sess-meta" } },
    );
    const after = Date.now();
    expect(bgRes.isError).toBeFalsy();

    const svcRes = await manager.execute(
      {
        name: "svc-meta",
        command: 'echo "UP"; sleep 30',
        ready: "UP",
        readyTimeout: 5,
      },
      { cwd: process.cwd(), metadata: { sessionId: "sess-meta" } },
    );
    expect(svcRes.isError).toBeFalsy();

    const listed = (await router.dispatch("session.jobs", {
      sessionId: "sess-meta",
    })) as {
      jobs: Array<{
        kind: string;
        status: string;
        maxDurationMs?: number;
        expiresAt?: number;
      }>;
      maxBackgroundJobMs: number;
    };
    expect(listed.maxBackgroundJobMs).toBe(10_000);

    const job = listed.jobs.find((j) => j.kind === "job");
    const svc = listed.jobs.find((j) => j.kind === "service");
    expect(job?.maxDurationMs).toBe(10_000);
    expect(job?.expiresAt).toBeGreaterThanOrEqual(before + 10_000);
    expect(job?.expiresAt).toBeLessThanOrEqual(after + 10_000 + 250);
    expect(svc?.maxDurationMs).toBeUndefined();
    expect(svc?.expiresAt).toBeUndefined();

    // After killing the job, expiresAt is omitted while maxDurationMs remains
    const killed = manager.killJob(
      listed.jobs.find((j) => j.kind === "job") ? "bg_1" : "missing",
      "sess-meta",
    );
    expect(killed?.status).toBe("killed");
    expect(killed?.maxDurationMs).toBe(10_000);
    expect(killed?.expiresAt).toBeUndefined();
  });

  it("reports null when empty, only active counts when mixed, and caps recent finished status item at 10", async () => {
    const kernel = new Kernel();
    const manager = registerCoreBashTool(kernel);
    managers.push(manager);

    const contrib = kernel.contributions
      .getAll<StatusItemContributor>(STATUS_CONTRIBUTION_POINT)
      .find((c) => c.id === BASH_STATUS_ITEM_ID)!;
    const statusCtx = {
      sessionId: "sess-status-recent",
      cwd: process.cwd(),
      runtimeId: "pi",
    };

    // No jobs at all -> null
    expect(await contrib.provide(statusCtx)).toBeNull();

    // Create 11 finished jobs
    for (let i = 0; i < 11; i++) {
      await manager.execute(
        { command: `echo job-${i}; sleep 30`, async: true },
        { cwd: process.cwd(), metadata: { sessionId: "sess-status-recent" } },
      );
    }
    for (const j of manager.listJobs("sess-status-recent")) {
      manager.killJob(j.id, "sess-status-recent");
    }

    // Finished only -> capped at 10 recent
    const capped = await contrib.provide(statusCtx);
    expect(capped).toEqual({
      id: BASH_STATUS_ITEM_ID,
      group: "left",
      priority: 60,
      icon: "terminal",
      text: "10 recent",
      tooltip: "0 active, 10 recent finished",
      command: {
        id: "session.jobs",
        input: { sessionId: "sess-status-recent" },
      },
    });

    // Mix active + finished -> counts active only
    await manager.execute(
      { command: "sleep 30", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "sess-status-recent" } },
    );
    const mixed = await contrib.provide(statusCtx);
    expect(mixed && "text" in mixed ? mixed.text : "").toBe("1 job");
    expect(mixed && "tooltip" in mixed ? mixed.tooltip : "").toBe(
      "1 background job(s), 0 service(s)",
    );
  });

  it("triggers notify regex on async background jobs", async () => {
    const manager = new BashJobManager();
    managers.push(manager);

    const matched: string[] = [];
    manager.onNotification((ev) => {
      if (ev.reason === "notify" && ev.matchedLine) {
        matched.push(ev.matchedLine);
      }
    });

    const res = await manager.execute(
      {
        command: 'echo "step 1"; sleep 0.1; echo "BUILD_READY:42"',
        async: true,
        notify: "BUILD_READY:\\d+",
      },
      { cwd: process.cwd(), metadata: { sessionId: "sess-notify" } },
    );
    expect(res.isError).toBeFalsy();

    const deadline = Date.now() + 2500;
    while (matched.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(matched).toEqual(["BUILD_READY:42"]);
  });

  it("reports per-line live steps progress for multi-line bash commands and marks failed/skipped lines", async () => {
    const manager = new BashJobManager();
    managers.push(manager);

    const reports: ToolProgress[] = [];
    const okRes = await manager.execute(
      {
        command: [
          "echo line-one",
          "# comment line ignored",
          "sleep 0.05",
          "echo line-three",
        ].join("\n"),
      },
      {
        cwd: process.cwd(),
        report: (p) => reports.push(p),
      },
    );

    expect(okRes.isError).toBeFalsy();
    const okText = okRes.content[0]?.type === "text" ? okRes.content[0].text : "";
    expect(okText).toBe("line-one\nline-three");

    const stepUpdates = reports.filter(
      (r): r is Extract<ToolProgress, { kind: "steps" }> => r.kind === "steps",
    );
    // Initial upfront pending list + live per-line running transitions + final settled snapshot
    expect(stepUpdates.length).toBeGreaterThanOrEqual(4);
    expect(stepUpdates[0]?.steps.map((s) => s.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    // Saw each line highlighted as current while running
    const seenCurrent = new Set(
      stepUpdates.map((u) => u.current).filter((c): c is string => Boolean(c)),
    );
    expect(seenCurrent.has("l1")).toBe(true);
    expect(seenCurrent.has("l3")).toBe(true);
    expect(seenCurrent.has("l4")).toBe(true);

    const finalOk = stepUpdates[stepUpdates.length - 1]!;
    expect(finalOk.steps.map((s) => s.status)).toEqual(["ok", "ok", "ok"]);

    // Failing multi-line script with set -e marks failing line as error and remaining lines as skipped
    const failReports: ToolProgress[] = [];
    const failRes = await manager.execute(
      {
        command: ["set -e", "echo before-fail", "false", "echo after-fail"].join("\n"),
      },
      {
        cwd: process.cwd(),
        report: (p) => failReports.push(p),
      },
    );
    expect(failRes.isError).toBe(true);
    const failSteps = failReports.filter(
      (r): r is Extract<ToolProgress, { kind: "steps" }> => r.kind === "steps",
    );
    const finalFail = failSteps[failSteps.length - 1]!;
    expect(finalFail.steps.map((s) => s.status)).toEqual([
      "ok",
      "ok",
      "error",
      "skipped",
    ]);
  });

  it("tracks single-line && chained commands step-by-step without splitting quoted &&", async () => {
    const manager = new BashJobManager();
    managers.push(manager);

    const reports: ToolProgress[] = [];
    const res = await manager.execute(
      {
        command: 'echo "a && b" && false && echo never-runs',
      },
      {
        cwd: process.cwd(),
        report: (p) => reports.push(p),
      },
    );
    expect(res.isError).toBe(true);
    const outText = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(outText).toContain("a && b");
    expect(outText).not.toContain("never-runs");

    const stepUpdates = reports.filter(
      (r): r is Extract<ToolProgress, { kind: "steps" }> => r.kind === "steps",
    );
    expect(stepUpdates.length).toBeGreaterThanOrEqual(3);
    const finalSnap = stepUpdates[stepUpdates.length - 1]!;
    expect(finalSnap.steps.map((s) => s.label)).toEqual([
      'echo "a && b"',
      "false",
      "echo never-runs",
    ]);
    expect(finalSnap.steps.map((s) => s.status)).toEqual([
      "ok",
      "error",
      "skipped",
    ]);
  });

  it("returns clear CWD_NOT_FOUND error instead of ENOENT posix_spawn when cwd does not exist", async () => {
    const manager = new BashJobManager();
    managers.push(manager);

    const missingDir = "/tmp/mira-nonexistent-worktree-dir-test-999999";
    const res = await manager.execute(
      { command: "echo hi" },
      { cwd: missingDir },
    );
    expect(res.isError).toBe(true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toMatch(/does not exist on disk|在磁盘上不存在/);
    expect(text).toContain(missingDir);
  });

  it("injects canonical root session ID into MIRA_SESSION_ID and PI_SESSION_ID for subagent bash commands", async () => {
    const kernel = new Kernel();
    kernel.services.register("sessions", {
      getSession(id: string) {
        if (id === "subagent_coder_1") {
          return { id: "subagent_coder_1", parentSessionId: "root_lead_42" };
        }
        if (id === "root_lead_42") {
          return { id: "root_lead_42" };
        }
        return undefined;
      },
    });

    const manager = new BashJobManager(kernel);
    managers.push(manager);

    const prevPi = process.env.PI_SESSION_ID;
    delete process.env.PI_SESSION_ID;
    try {
      const res = await manager.execute(
        {
          command:
            'printf "root=%s|pi=%s|agent=%s\\n" "$MIRA_SESSION_ID" "$PI_SESSION_ID" "$MIRA_AGENT_SESSION_ID"',
        },
        { cwd: process.cwd(), metadata: { sessionId: "subagent_coder_1" } },
      );
      expect(res.isError).toBeFalsy();
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(text).toContain(
        "root=root_lead_42|pi=|agent=subagent_coder_1",
      );
    } finally {
      if (prevPi === undefined) {
        delete process.env.PI_SESSION_ID;
      } else {
        process.env.PI_SESSION_ID = prevPi;
      }
    }
  });

  it("bounds background job logs via formatBashInlineOutput and spills oversized output", async () => {
    const manager = new BashJobManager();
    managers.push(manager);

    let completedJobId: string | undefined;
    manager.onNotification((ev) => {
      if (ev.reason === "completed") {
        completedJobId = ev.job.id;
      }
    });

    const bgRes = await manager.execute(
      {
        command: `node -e 'process.stdout.write("HEAD_MARK\\n" + "x\\n".repeat(16000) + "TAIL_MARK\\n")'`,
        async: true,
      },
      { cwd: process.cwd(), metadata: { sessionId: "sess-logs-cap" } },
    );
    expect(bgRes.isError).toBeFalsy();
    const bgText = bgRes.content[0]?.type === "text" ? bgRes.content[0].text : "";
    const jobIdMatch = /\[background:(bg_\d+)\]/.exec(bgText);
    expect(jobIdMatch?.[1]).toBeTruthy();
    const jobId = jobIdMatch![1]!;

    const deadline = Date.now() + 3000;
    while (!completedJobId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(completedJobId).toBe(jobId);

    const logsRes = await manager.execute(
      { action: "logs", jobId },
      { cwd: process.cwd(), metadata: { sessionId: "sess-logs-cap" } },
    );
    expect(logsRes.isError).toBeFalsy();
    const logsText = logsRes.content[0]?.type === "text" ? logsRes.content[0].text : "";
    expect(logsText.length).toBeLessThan(20_000);
    expect(logsText).toContain("HEAD_MARK");
    expect(logsText).toContain("TAIL_MARK");
    expect(logsText).toContain("output truncated");
    const spillPath = (logsRes.details as { spillPath?: string } | undefined)?.spillPath;
    expect(spillPath).toBeTruthy();
  });

  it("recovers a deleted working directory through the session service and runs the command there", async () => {
    const kernel = new Kernel();
    kernel.services.register(
      "mira.config.store",
      { read: () => ({ language: "zh-CN" }) },
      "test",
    );
    const manager = registerCoreBashTool(kernel);
    managers.push(manager);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-bash-recover-"));
    const missing = path.join(root, "removed-worktree");
    const recovered = path.join(root, "repo");
    fs.mkdirSync(recovered, { recursive: true });
    const seenSessions: string[] = [];
    kernel.services.register(
      "sessions",
      {
        ensureValidCwd(id: string) {
          seenSessions.push(id);
          return recovered;
        },
      },
      "test",
    );
    try {
      const res = await manager.execute(
        { command: "pwd" },
        { cwd: missing, metadata: { sessionId: "sess-recover" } },
      );
      expect(res.isError).toBeFalsy();
      const text = res.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n");
      expect(seenSessions).toContain("sess-recover");
      expect(text).toContain("ran in recovered directory");
      expect(text).toContain(fs.realpathSync(recovered));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports an actionable error with nearest existing parent when the cwd cannot be recovered", async () => {
    const kernel = new Kernel();
    kernel.services.register(
      "mira.config.store",
      { read: () => ({ language: "zh-CN" }) },
      "test",
    );
    const manager = new BashJobManager(kernel);
    managers.push(manager);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-bash-missing-"));
    const missing = path.join(root, "gone", "worktree");
    try {
      const res = await manager.execute(
        { command: "echo hi" },
        { cwd: missing, metadata: { sessionId: "sess-missing" } },
      );
      expect(res.isError).toBe(true);
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(text).toContain(missing);
      expect(text).toContain("could not be recovered automatically");
      expect(text).toContain(`Nearest existing parent directory: ${root}`);
      expect(text).toContain("Do not retry bash in this session");
      expect(text).toContain("even with `cd` or `git -C`");
      expect(text).toContain(`mira session move sess-missing ${root}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects unbounded tail -f commands while ignoring quoted strings and timeout-bounded forms", () => {
    expect(detectUnboundedFollowCommand("tail -f app.log")).toBe("tail -f");
    expect(detectUnboundedFollowCommand("tail -F /var/log/app.log")).toBe("tail -f");
    expect(detectUnboundedFollowCommand("tail --follow app.log | grep ERROR")).toBe("tail -f");
    expect(detectUnboundedFollowCommand("sudo tail -n 100 -f app.log")).toBe("tail -f");
    expect(detectUnboundedFollowCommand("tail -fn 50 app.log")).toBe("tail -f");

    expect(detectUnboundedFollowCommand("tail -n 200 app.log")).toBeNull();
    expect(detectUnboundedFollowCommand('echo "tail -f app.log"')).toBeNull();
    expect(detectUnboundedFollowCommand("timeout 5 tail -f app.log")).toBeNull();
    expect(detectUnboundedFollowCommand("# tail -f app.log\necho ok")).toBeNull();
  });

  it("warns when an unbounded tail -f command is run in the foreground", async () => {
    const manager = new BashJobManager();
    managers.push(manager);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-bash-tailf-"));
    const logFile = path.join(tmpDir, "demo.log");
    fs.writeFileSync(logFile, "line1\n", "utf8");
    try {
      const res = await manager.execute(
        {
          command: `tail -f "${logFile}"`,
          timeout: 0.15,
        },
        { cwd: tmpDir, metadata: { sessionId: "sess-tailf" } },
      );
      expect(res.isError).toBeFalsy();
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(text).toContain("moved to background");
      expect(text).toContain("Detected an unbounded `tail -f`");
      expect(text).toContain('action: "stop"');
    } finally {
      manager.disposeAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("adds a background-mode hint when a foreground command exceeds the long-running threshold", async () => {
    const manager = new BashJobManager(undefined, { longForegroundHintMs: 80 });
    managers.push(manager);

    const slow = await manager.execute(
      { command: 'sleep 0.15; echo "done-slow"', timeout: 5 },
      { cwd: process.cwd(), metadata: { sessionId: "sess-long-fg" } },
    );
    expect(slow.isError).toBeFalsy();
    const slowText = slow.content[0]?.type === "text" ? slow.content[0].text : "";
    expect(slowText).toContain("done-slow");
    expect(slowText).toContain("prefer `async: true`");

    const fast = await manager.execute(
      { command: 'echo "done-fast"', timeout: 5 },
      { cwd: process.cwd(), metadata: { sessionId: "sess-long-fg" } },
    );
    expect(fast.isError).toBeFalsy();
    const fastText = fast.content[0]?.type === "text" ? fast.content[0].text : "";
    expect(fastText).toContain("done-fast");
    expect(fastText).not.toContain("prefer `async: true`");
  });

  it("detects broad recursive scans on root, home, and Library while allowing scoped or bounded commands", () => {
    const homeDir = "/Users/alice";
    const cwd = "/Users/alice/Workspace/app";
    const opts = { homeDir, cwd };

    expect(detectBroadFilesystemScanCommand("find / -name foo.md", opts)).toEqual({
      tool: "find",
      target: "/",
    });
    expect(detectBroadFilesystemScanCommand('find "/" -name foo.md', opts)).toEqual({
      tool: "find",
      target: "/",
    });
    expect(detectBroadFilesystemScanCommand("rtk find / -name inventory-posthog.md 2>/dev/null | head", opts)).toEqual({
      tool: "find",
      target: "/",
    });
    expect(detectBroadFilesystemScanCommand("find ~ -name secret", opts)).toEqual({
      tool: "find",
      target: "~",
    });
    expect(detectBroadFilesystemScanCommand('find "$HOME" -type f', opts)).toEqual({
      tool: "find",
      target: "$HOME",
    });
    expect(detectBroadFilesystemScanCommand("find ${HOME}/Library/CloudStorage -name '*.pdf'", opts)).toEqual({
      tool: "find",
      target: "${HOME}/Library/CloudStorage",
    });
    expect(detectBroadFilesystemScanCommand("find /Users/alice/Library -name '*.plist'", opts)).toEqual({
      tool: "find",
      target: "/Users/alice/Library",
    });
    expect(detectBroadFilesystemScanCommand("find / -maxdepth 3 -name foo", opts)).toEqual({
      tool: "find",
      target: "/",
    });
    expect(detectBroadFilesystemScanCommand("cd / && find . -name foo", opts)).toEqual({
      tool: "find",
      target: "/",
    });
    expect(detectBroadFilesystemScanCommand("grep -rn needle /", opts)).toEqual({
      tool: "grep -r",
      target: "/",
    });
    expect(detectBroadFilesystemScanCommand("rg -n needle ~", opts)).toEqual({
      tool: "rg",
      target: "~",
    });
    expect(detectBroadFilesystemScanCommand("cd ~ && rg needle", opts)).toEqual({
      tool: "rg",
      target: "~",
    });
    expect(detectBroadFilesystemScanCommand("fd needle /", opts)).toEqual({
      tool: "fd",
      target: "/",
    });
    expect(detectBroadFilesystemScanCommand("ls -laR ~", opts)).toEqual({
      tool: "ls -R",
      target: "~",
    });

    // Safe / scoped / quoted / bounded invocations must be allowed
    expect(detectBroadFilesystemScanCommand("find . -name foo.md", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("find ~/Workspace/app -name foo.md", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("find /opt/homebrew/bin -name rg", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("find / -maxdepth 1", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("find ~ -maxdepth 2 -name '*.md'", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand('echo "find / -name foo"', opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("# find / -name foo\necho ok", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("ls -la ~", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("grep foo /etc/hosts", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("rg foo", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("rg --max-depth 2 foo ~", opts)).toBeNull();
    expect(detectBroadFilesystemScanCommand("fd -d 2 foo /", opts)).toBeNull();
  });

  it("blocks broad recursive scans before spawning a shell process", async () => {
    const kernel = new Kernel();
    kernel.services.register(
      "mira.config.store",
      { read: () => ({ language: "en" }) },
      "test",
    );
    const manager = new BashJobManager(kernel);
    managers.push(manager);

    const res = await manager.execute(
      { command: 'find / -name "should-not-run"' },
      { cwd: process.cwd(), metadata: { sessionId: "sess-broad" } },
    );
    expect(res.isError).toBe(true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("Blocked broad recursive scan");
    expect(text).toContain("mdfind");
    expect(manager.listJobs("sess-broad")).toHaveLength(0);
  });

  it("terminates non-service background jobs once maxBackgroundJobMs is reached", async () => {
    const manager = new BashJobManager(undefined, { maxBackgroundJobMs: 180 });
    managers.push(manager);

    const notifications: Array<{ reason: string; status: string; outputTail: string }> = [];
    manager.onNotification((ev) => {
      notifications.push({
        reason: ev.reason,
        status: ev.job.status,
        outputTail: ev.job.outputTail,
      });
    });

    const res = await manager.execute(
      {
        command: 'echo "bg-started"; sleep 30',
        async: true,
      },
      { cwd: process.cwd(), metadata: { sessionId: "sess-bg-cap" } },
    );
    expect(res.isError).toBeFalsy();

    const deadline = Date.now() + 2000;
    while (notifications.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.reason).toBe("completed");
    expect(notifications[0]?.status).toBe("killed");
    expect(notifications[0]?.outputTail).toContain("background job limit");
  });

  it("does not terminate managed services when maxBackgroundJobMs is reached", async () => {
    const manager = new BashJobManager(undefined, { maxBackgroundJobMs: 120 });
    managers.push(manager);

    const res = await manager.execute(
      {
        name: "svc-no-cap",
        command: 'echo "READY_OK"; sleep 30',
        ready: "READY_OK",
        readyTimeout: 5,
      },
      { cwd: process.cwd(), metadata: { sessionId: "sess-svc-cap" } },
    );
    expect(res.isError).toBeFalsy();

    await new Promise((r) => setTimeout(r, 260));
    const jobs = manager.listJobs("sess-svc-cap");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("ready");
  });
});
