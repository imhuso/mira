import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  ServiceSupervisor,
  SupervisorHandoffOptions,
  SupervisorInstallOptions,
  SupervisorInstallSpec,
  SupervisorStatus,
} from "@mira/supervisor-api";
import type { DaemonStatus } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_ACTIVITY_TOPIC } from "../session-service.ts";
import {
  DAEMON_CHANGED_TOPIC,
  DaemonError,
  DaemonService,
  trimLogFile,
  type DaemonClock,
} from "./daemon-service.ts";

describe("trimLogFile", () => {
  it("keeps the newest whole lines and later output of a process that has the log open", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-log-trim-"));
    const logPath = path.join(dir, "core.out.log");
    const fd = fs.openSync(logPath, "a");
    try {
      for (let i = 0; i < 100; i++) fs.writeSync(fd, `line ${i}\n`);
      expect(trimLogFile(logPath, 10_000, 20)).toBe(false);
      expect(trimLogFile(logPath, 500, 20)).toBe(true);
      fs.writeSync(fd, "after\n");
      expect(fs.readFileSync(logPath, "utf8")).toBe("line 98\nline 99\nafter\n");
    } finally {
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

class FakeClock implements DaemonClock {
  currentMs = 1_700_000_000_000;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { readonly dueAt: number; readonly fn: () => void }
  >();

  readonly now = (): number => this.currentMs;

  readonly setTimeout = (
    fn: () => void,
    ms: number,
  ): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.timers.set(id, {
      dueAt: this.currentMs + Math.max(0, ms),
      fn,
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  readonly clearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    this.timers.delete(handle as unknown as number);
  };

  advance(deltaMs: number): void {
    const target = this.currentMs + deltaMs;
    while (true) {
      let earliestId: number | undefined;
      let earliestDue = Number.POSITIVE_INFINITY;
      for (const [id, entry] of this.timers) {
        if (entry.dueAt <= target && entry.dueAt < earliestDue) {
          earliestDue = entry.dueAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) {
        break;
      }
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = entry.dueAt;
      entry.fn();
    }
    this.currentMs = target;
  }
}

class MockSupervisor implements ServiceSupervisor {
  readonly id = "launchd";
  supported = true;
  readonly label = "app.mira.core";
  readonly manifestPath = "/Users/test/Library/LaunchAgents/app.mira.core.plist";

  installed = false;
  running = false;
  pid: number | null = null;
  binaryPath?: string;

  installCalls: Array<{
    spec: SupervisorInstallSpec;
    options?: SupervisorInstallOptions;
  }> = [];
  restartCalls: Array<SupervisorHandoffOptions | undefined> = [];
  uninstallCalls: Array<
    | {
        readonly waitForPidExit?: number;
        readonly detached?: boolean;
        readonly manifestOnly?: boolean;
      }
    | undefined
  > = [];

  async status(): Promise<SupervisorStatus> {
    return {
      supported: this.supported,
      installed: this.installed,
      running: this.running,
      pid: this.pid,
      label: this.label,
      manifestPath: this.manifestPath,
      ...(this.binaryPath ? { binaryPath: this.binaryPath } : {}),
    };
  }

  async install(
    spec: SupervisorInstallSpec,
    options?: SupervisorInstallOptions,
  ): Promise<SupervisorStatus> {
    this.installCalls.push({ spec, options });
    this.installed = true;
    this.binaryPath = spec.binaryPath;
    if (options?.start !== false) {
      this.running = true;
      this.pid = 4242;
    }
    return this.status();
  }

  async uninstall(options?: {
    readonly waitForPidExit?: number;
    readonly detached?: boolean;
    readonly manifestOnly?: boolean;
  }): Promise<void> {
    this.uninstallCalls.push(options);
    this.installed = false;
    if (!options?.detached && !options?.manifestOnly) {
      this.running = false;
      this.pid = null;
    }
  }

  async restart(options?: SupervisorHandoffOptions): Promise<void> {
    this.restartCalls.push(options);
    if (!options?.detached) {
      this.running = true;
      this.pid = (this.pid ?? 4200) + 1;
    }
  }
}

describe("DaemonService", () => {
  const tempDirs: string[] = [];

  function makeTempHome(): { homeDir: string; miraHome: string } {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-daemon-svc-"));
    tempDirs.push(homeDir);
    return { homeDir, miraHome: path.join(homeDir, ".mira") };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates dev/non-default MIRA_HOME from production launchd state", async () => {
    const { homeDir } = makeTempHome();
    const devHome = path.join(homeDir, ".mira-dev");
    const kernel = createKernel();
    const supervisor = new MockSupervisor();
    supervisor.installed = true;
    supervisor.running = true;
    supervisor.pid = 9999;

    const svc = new DaemonService(kernel, {
      supervisor,
      homeDir,
      miraHome: devHome,
      execPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
      mode: "sidecar",
      pid: 1234,
    });

    const status = await svc.getStatus();
    expect(status.supported).toBe(false);
    expect(status.installed).toBe(false);
    expect(status.running).toBe(true);
    expect(status.mode).toBe("sidecar");
    expect(status.pid).toBe(1234);

    await expect(svc.install()).rejects.toThrow(DaemonError);
  });

  it("reports accurate stopped/running supervisor state in headless CLI mode", async () => {
    const { homeDir, miraHome } = makeTempHome();
    const kernel = createKernel();
    const supervisor = new MockSupervisor();

    const svc = new DaemonService(kernel, {
      supervisor,
      homeDir,
      miraHome,
      execPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
      headless: true,
    });

    expect(await svc.getStatus()).toMatchObject({
      supported: true,
      installed: false,
      running: false,
      pid: null,
      mode: "foreground",
      startedAt: null,
    });

    const installed = await svc.install();
    expect(installed).toMatchObject({
      supported: true,
      installed: true,
      running: true,
      pid: 4242,
      mode: "launchd",
    });
  });

  it("hands off immediately from idle sidecar to launchd on install()", async () => {
    const { homeDir, miraHome } = makeTempHome();
    const kernel = createKernel();
    const supervisor = new MockSupervisor();
    const clock = new FakeClock();
    const events: DaemonStatus[] = [];
    let shutdownCount = 0;

    kernel.events.on(DAEMON_CHANGED_TOPIC, (payload) => {
      events.push(payload as DaemonStatus);
    });

    const svc = new DaemonService(kernel, {
      supervisor,
      homeDir,
      miraHome,
      execPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
      mode: "sidecar",
      pid: 3100,
      clock,
      requestSelfShutdown: () => {
        shutdownCount += 1;
      },
    });

    const res = await svc.install();
    expect(res.installed).toBe(true);
    expect(res.mode).toBe("launchd");
    expect(supervisor.installCalls[0]?.options).toEqual({ start: false });
    expect(supervisor.restartCalls[0]).toEqual({
      detached: true,
      waitForPidExit: 3100,
      reloadManifest: true,
      forceRestart: true,
    });
    expect(events).toHaveLength(1);

    // Self-shutdown fires after the 40ms response flush delay.
    expect(shutdownCount).toBe(0);
    clock.advance(50);
    expect(shutdownCount).toBe(1);
  });

  it("defers sidecar-to-launchd handoff while a session is busy and completes once idle", async () => {
    const { homeDir, miraHome } = makeTempHome();
    const kernel = createKernel();
    const supervisor = new MockSupervisor();
    const clock = new FakeClock();
    let busy = true;
    let shutdownCount = 0;

    const fakeSessions = {
      hasBusySessions: () => busy,
      listSessions: () => (busy ? [{ id: "s1", status: "running" }] : []),
    } as unknown as import("../session-service.ts").SessionService;

    const svc = new DaemonService(kernel, {
      supervisor,
      sessions: fakeSessions,
      homeDir,
      miraHome,
      execPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
      mode: "sidecar",
      pid: 3200,
      clock,
      requestSelfShutdown: () => {
        shutdownCount += 1;
      },
    });

    const res = await svc.install();
    expect(res.installed).toBe(true);
    expect(res.pendingRestart).toBe(true);
    expect(supervisor.restartCalls).toHaveLength(0);
    clock.advance(1_000);
    expect(shutdownCount).toBe(0);

    // Session finishes its turn -> handoff executes automatically.
    busy = false;
    kernel.events.emit(SESSION_ACTIVITY_TOPIC, { sessionId: "s1" });
    await new Promise((r) => setImmediate(r));

    expect(supervisor.restartCalls).toHaveLength(1);
    clock.advance(50);
    expect(shutdownCount).toBe(1);
  });

  it("waits for idle on restart({ whenIdle: true }) and times out cleanly if still busy", async () => {
    const { homeDir, miraHome } = makeTempHome();
    const kernel = createKernel();
    const supervisor = new MockSupervisor();
    supervisor.installed = true;
    supervisor.running = true;
    supervisor.pid = 5000;
    const clock = new FakeClock();
    let busy = true;
    let shutdownCount = 0;

    const fakeSessions = {
      hasBusySessions: () => busy,
      listSessions: () => (busy ? [{ id: "s1", status: "running" }] : []),
    } as unknown as import("../session-service.ts").SessionService;

    const svc = new DaemonService(kernel, {
      supervisor,
      sessions: fakeSessions,
      homeDir,
      miraHome,
      execPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
      mode: "launchd",
      pid: 5000,
      clock,
      requestSelfShutdown: () => {
        shutdownCount += 1;
      },
    });

    // 1. Timeout when session stays busy past timeoutMs.
    const timeoutPromise = svc.restart({ whenIdle: true, timeoutMs: 3_000 });
    await new Promise((r) => setImmediate(r));
    expect((await svc.getStatus()).pendingRestart).toBe(true);
    clock.advance(3_100);
    await expect(timeoutPromise).rejects.toThrow(/Timed out after 3s/);
    expect((await svc.getStatus()).pendingRestart).toBeUndefined();
    expect(shutdownCount).toBe(0);

    // 2. Succeeds once session becomes idle before timeout.
    const restartPromise = svc.restart({ whenIdle: true, timeoutMs: 10_000 });
    await new Promise((r) => setImmediate(r));
    clock.advance(1_000);
    expect(shutdownCount).toBe(0);

    busy = false;
    kernel.events.emit(SESSION_ACTIVITY_TOPIC, { sessionId: "s1" });
    const result = await restartPromise;
    expect(result).toEqual({
      restarting: true,
      previousPid: 5000,
      mode: "launchd",
      waitedForIdle: true,
    });
    expect(supervisor.restartCalls).toHaveLength(0);
    clock.advance(70);
    expect(supervisor.restartCalls).toEqual([{ forceRestart: true }]);
  });

  it("uninstalls cleanly from launchd mode via deferred bootout after removing manifest", async () => {
    const { homeDir, miraHome } = makeTempHome();
    const kernel = createKernel();
    const supervisor = new MockSupervisor();
    supervisor.installed = true;
    supervisor.running = true;
    supervisor.pid = 6100;
    const clock = new FakeClock();

    const svc = new DaemonService(kernel, {
      supervisor,
      homeDir,
      miraHome,
      execPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
      mode: "launchd",
      pid: 6100,
      clock,
    });

    const status = await svc.uninstall();
    expect(status.installed).toBe(false);
    expect(supervisor.uninstallCalls).toEqual([{ manifestOnly: true }]);
    clock.advance(70);
    expect(supervisor.uninstallCalls).toEqual([
      { manifestOnly: true },
      undefined,
    ]);
  });
});
