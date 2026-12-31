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
  SupervisorWatchdogSpec,
} from "@mira/supervisor-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationInput, NotificationService } from "../notification-service.ts";
import { SESSION_ACTIVITY_TOPIC, type SessionService } from "../session-service.ts";
import {
  DaemonService,
  runSelfCheck,
  selfCheckDirPrefix,
  type DaemonClock,
} from "./daemon-service.ts";
import {
  CORE_BINARY_FILENAME,
  coreCurrentBinaryPath,
  coreCurrentLinkPath,
  coreEntryPath,
  corePreviousLinkPath,
  evaluateEarlyBootPendingUpgrade,
  readPendingUpgrade,
  resolveVersionSymlinkId,
  selectPrunableVersions,
} from "./version-layout.ts";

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

class MockUpgradeSupervisor implements ServiceSupervisor {
  readonly id = "launchd";
  supported = true;
  readonly label = "app.mira.core";
  readonly manifestPath = "/Users/test/Library/LaunchAgents/app.mira.core.plist";

  installed = true;
  running = true;
  pid: number | null = 4000;
  runs = 1;
  binaryPath?: string;

  restartCalls: Array<SupervisorHandoffOptions | undefined> = [];
  watchdogCalls: SupervisorWatchdogSpec[] = [];

  async status(): Promise<SupervisorStatus> {
    return {
      supported: this.supported,
      installed: this.installed,
      running: this.running,
      pid: this.pid,
      runs: this.runs,
      lastExitCode: 0,
      label: this.label,
      manifestPath: this.manifestPath,
      ...(this.binaryPath ? { binaryPath: this.binaryPath } : {}),
    };
  }

  async install(
    spec: SupervisorInstallSpec,
    _options?: SupervisorInstallOptions,
  ): Promise<SupervisorStatus> {
    this.installed = true;
    this.binaryPath = spec.binaryPath;
    return this.status();
  }

  async uninstall(): Promise<void> {
    this.installed = false;
    this.running = false;
    this.pid = null;
  }

  async restart(options?: SupervisorHandoffOptions): Promise<void> {
    this.restartCalls.push(options);
    this.runs += 1;
    this.pid = (this.pid ?? 4000) + 1;
  }

  async spawnUpgradeWatchdog(spec: SupervisorWatchdogSpec): Promise<void> {
    this.watchdogCalls.push(spec);
  }
}

describe("DaemonService self-upgrade & auto-rollback", () => {
  const tempDirs: string[] = [];

  function makeEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-upgrade-test-"));
    tempDirs.push(root);
    const homeDir = path.join(root, "home");
    const miraHome = path.join(homeDir, ".mira");
    fs.mkdirSync(miraHome, { recursive: true });

    const makeFakeBin = (name: string, content: string): string => {
      const p = path.join(root, name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, { mode: 0o755 });
      return p;
    };

    const notices: NotificationInput[] = [];
    const notifications = {
      notify: vi.fn(async (input: NotificationInput) => {
        notices.push(input);
        return { desktopEmitted: true, deliveries: [] };
      }),
    } as unknown as NotificationService;

    return { root, homeDir, miraHome, makeFakeBin, notices, notifications };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("keeps the helper app when installing and upgrading Core", async () => {
    const { root, homeDir, miraHome, makeFakeBin, notifications } = makeEnv();
    const makeApp = (name: string, content: string) => {
      const contents = path.join(name, "Contents");
      const real = makeFakeBin(
        path.join(contents, "Helpers", "Mira Core.app", "Contents", "MacOS", CORE_BINARY_FILENAME),
        content,
      );
      makeFakeBin(path.join(contents, "Helpers", "Mira Core.app", "Contents", "Info.plist"), content);
      makeFakeBin(path.join(contents, "MacOS", "desktop-dist", "index.html"), content);
      const link = path.join(root, contents, "MacOS", CORE_BINARY_FILENAME);
      fs.symlinkSync(
        path.join("..", "Helpers", "Mira Core.app", "Contents", "MacOS", CORE_BINARY_FILENAME),
        link,
      );
      return { app: path.join(root, name), real, link };
    };
    const v1 = makeApp("old/Mira.app", "v1");
    const v2 = makeApp("new/Mira.app", "v2");
    expect(coreEntryPath(v1.real)).toBe(v1.link);

    const svc = new DaemonService(createKernel(), {
      supervisor: new MockUpgradeSupervisor(),
      notifications,
      homeDir,
      miraHome,
      execPath: v1.real,
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      pid: 4000,
      clock: new FakeClock(),
      selfCheckRunner: async () => ({ ok: true, version: "0.2.0", commit: "bbb2222" }),
    });
    const expectCurrent = (content: string) => {
      const bin = coreCurrentBinaryPath(miraHome);
      const dir = fs.realpathSync(coreCurrentLinkPath(miraHome));
      expect(fs.readFileSync(bin, "utf8")).toBe(content);
      expect(coreEntryPath(fs.realpathSync(bin))).toBe(path.join(dir, CORE_BINARY_FILENAME));
      expect(fs.readFileSync(path.join(dir, "Mira Core.app", "Contents", "Info.plist"), "utf8")).toBe(content);
      expect(fs.readFileSync(path.join(dir, "desktop-dist", "index.html"), "utf8")).toBe(content);
    };

    await svc.install();
    expectCurrent("v1");
    await svc.upgrade({ from: v2.app });
    expectCurrent("v2");
    svc.dispose();
  });

  it("stages .app bundle, passes self-check, switches symlinks, confirms after 60s, and sends notification", async () => {
    const { homeDir, miraHome, makeFakeBin, notices, notifications } = makeEnv();
    const v1Bin = makeFakeBin(
      `v1.app/Contents/MacOS/${CORE_BINARY_FILENAME}`,
      "#!/bin/sh\n# v0.1.0-aaa1111\n",
    );
    const v2AppDir = path.dirname(
      path.dirname(
        path.dirname(
          makeFakeBin(
            `Mira.app/Contents/MacOS/${CORE_BINARY_FILENAME}`,
            "#!/bin/sh\n# v0.2.0-bbb2222\n",
          ),
        ),
      ),
    );

    const kernel = createKernel();
    const supervisor = new MockUpgradeSupervisor();
    const clock = new FakeClock();

    // Seed initial v0.1.0 installation
    const oldSvc = new DaemonService(kernel, {
      supervisor,
      notifications,
      homeDir,
      miraHome,
      execPath: v1Bin,
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      pid: 4000,
      clock,
      selfCheckRunner: async () => ({
        ok: true,
        version: "0.2.0",
        commit: "bbb2222",
      }),
    });

    await oldSvc.install();
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe(
      "0.1.0-aaa1111",
    );

    const upg = await oldSvc.upgrade({
      from: v2AppDir,
      confirmSeconds: 60,
    });
    expect(upg).toMatchObject({
      upgrading: true,
      from: "0.1.0-aaa1111",
      to: "0.2.0-bbb2222",
      toVersion: "0.2.0",
      waitedForIdle: false,
    });
    expect(resolveVersionSymlinkId(corePreviousLinkPath(miraHome))).toBe(
      "0.1.0-aaa1111",
    );
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe(
      "0.2.0-bbb2222",
    );
    expect(supervisor.watchdogCalls).toHaveLength(1);
    expect(readPendingUpgrade(miraHome)).not.toBeNull();

    clock.advance(70);
    expect(supervisor.restartCalls.at(-1)).toEqual({
      detached: true,
      reloadManifest: true,
      forceRestart: true,
    });
    oldSvc.dispose();

    // New v0.2.0 Core boots, passes early boot guard (attempt 1), and confirms after 60s!
    const guard1 = evaluateEarlyBootPendingUpgrade(miraHome, clock.now());
    expect(guard1).toMatchObject({ action: "proceed", attempts: 1 });

    const newKernel = createKernel();
    const newSvc = new DaemonService(newKernel, {
      supervisor,
      notifications,
      homeDir,
      miraHome,
      execPath: path.join(miraHome, "core", "current", CORE_BINARY_FILENAME),
      version: "0.2.0",
      commit: "bbb2222",
      mode: "launchd",
      pid: 4001,
      clock,
    });
    newSvc.startLifecycleChecks();

    // Before 60s: still pending confirmation.
    clock.advance(59_000);
    expect(readPendingUpgrade(miraHome)).not.toBeNull();
    expect(notices).toHaveLength(0);

    // At 60s: pending cleared and success notification dispatched!
    clock.advance(1_500);
    await new Promise((r) => setImmediate(r));
    expect(readPendingUpgrade(miraHome)).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.code).toBe("daemon.upgrade.confirmed");
    newSvc.dispose();
  });

  it("lets running turns finish before the app restarts and then accepts work again", async () => {
    const { homeDir, miraHome } = makeEnv();
    const clock = new FakeClock();
    const drainCalls: boolean[] = [];
    let running = true;
    const svc = new DaemonService(createKernel(), {
      supervisor: new MockUpgradeSupervisor(),
      sessions: {
        hasRunningTurns: () => running,
        hasLongRunningCommands: () => false,
        setDraining: (v: boolean) => drainCalls.push(v),
      } as unknown as SessionService,
      homeDir,
      miraHome,
      version: "0.1.0",
      mode: "sidecar",
      clock,
    });
    let done = false;
    const wait = svc.waitForRunningTurns().then(() => {
      done = true;
    });
    clock.advance(1_000);
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    expect(drainCalls).toEqual([true]);
    running = false;
    clock.advance(500);
    await wait;
    expect(drainCalls).toEqual([true, false]);
  });

  it("waits for a long command without holding new turns, then drains", async () => {
    const { homeDir, miraHome } = makeEnv();
    const clock = new FakeClock();
    const drainCalls: boolean[] = [];
    let testing = true;
    const svc = new DaemonService(createKernel(), {
      supervisor: new MockUpgradeSupervisor(),
      sessions: {
        hasRunningTurns: () => false,
        hasLongRunningCommands: () => testing,
        setDraining: (v: boolean) => drainCalls.push(v),
      } as unknown as SessionService,
      homeDir,
      miraHome,
      version: "0.1.0",
      mode: "sidecar",
      clock,
    });
    const wait = svc.waitForRunningTurns();
    clock.advance(60_000);
    await new Promise((r) => setImmediate(r));
    expect(drainCalls).toEqual([]);
    testing = false;
    clock.advance(500);
    await wait;
    expect(drainCalls).toEqual([true, false]);
  });

  it.skipIf(process.platform === "win32")("stops a hanging self-check and removes its copy of the data", async () => {
    const { homeDir, makeFakeBin } = makeEnv();
    const record = path.join(homeDir, "scratch-path");
    const prefix = path.join(os.tmpdir(), selfCheckDirPrefix(12345)).split("12345").join('"$$"');
    const bin = makeFakeBin(
      "hanging-core",
      `#!/bin/sh\ndir="${prefix}x"\nmkdir "$dir" && printf %s "$dir" > "${record}"\necho unrelated log >&2\nexec sleep 30\n`,
    );
    const result = await runSelfCheck(bin, process.env, 1_000);
    expect(result).toMatchObject({ ok: false, timedOut: true });
    expect(result.error).not.toContain("unrelated log");
    const scratch = fs.readFileSync(record, "utf8");
    expect(path.basename(scratch)).toMatch(/^mira-selfcheck-\d+-x$/);
    expect(fs.existsSync(scratch)).toBe(false);
  });

  it("aborts upgrade and keeps current untouched when --self-check fails", async () => {
    const { homeDir, miraHome, makeFakeBin } = makeEnv();
    const v1Bin = makeFakeBin(
      `v1.app/Contents/MacOS/${CORE_BINARY_FILENAME}`,
      "#!/bin/sh\n# v0.1.0\n",
    );
    const badBin = makeFakeBin("bad-mira-core", "#!/bin/sh\nexit 1\n");

    const kernel = createKernel();
    const supervisor = new MockUpgradeSupervisor();
    const svc = new DaemonService(kernel, {
      supervisor,
      homeDir,
      miraHome,
      execPath: v1Bin,
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      selfCheckRunner: async () => ({
        ok: false,
        version: "0.0.0",
        error: "SQLite dry-run migration failed",
      }),
    });

    await svc.install();
    await expect(svc.upgrade({ from: badBin })).rejects.toThrow(
      /Upgrade self-check failed: SQLite dry-run migration failed/,
    );

    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe(
      "0.1.0-aaa1111",
    );
    expect(readPendingUpgrade(miraHome)).toBeNull();
  });

  it("waits for running sessions to become idle before cutting over", async () => {
    const { homeDir, miraHome, makeFakeBin } = makeEnv();
    const v1Bin = makeFakeBin(
      `v1.app/Contents/MacOS/${CORE_BINARY_FILENAME}`,
      "#!/bin/sh\n# v1\n",
    );
    const v2Bin = makeFakeBin("v2-mira-core", "#!/bin/sh\n# v2\n");

    const kernel = createKernel();
    const supervisor = new MockUpgradeSupervisor();
    const clock = new FakeClock();
    let busy = true;

    const fakeSessions = {
      hasBusySessions: () => busy,
      listSessions: () => (busy ? [{ id: "s1", status: "running" }] : []),
      hasRunningTurns: () => busy,
      hasLongRunningCommands: () => false,
      setDraining: () => {},
      isDraining: () => false,
    } as unknown as import("../session-service.ts").SessionService;

    const svc = new DaemonService(kernel, {
      supervisor,
      sessions: fakeSessions,
      homeDir,
      miraHome,
      execPath: v1Bin,
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      clock,
      selfCheckRunner: async () => ({
        ok: true,
        version: "0.2.0",
        commit: "bbb2222",
      }),
    });
    await svc.install();

    const upgPromise = svc.upgrade({ from: v2Bin });
    await new Promise((r) => setImmediate(r));

    // Still busy -> current has NOT switched yet!
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe(
      "0.1.0-aaa1111",
    );

    busy = false;
    kernel.events.emit(SESSION_ACTIVITY_TOPIC, { sessionId: "s1" });
    const res = await upgPromise;
    expect(res.waitedForIdle).toBe(true);
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe(
      "0.2.0-bbb2222",
    );
  });

  it("drains and cuts over at the deadline instead of abandoning when turns keep running", async () => {
    const { homeDir, miraHome, makeFakeBin } = makeEnv();
    const v1Bin = makeFakeBin(
      `v1.app/Contents/MacOS/${CORE_BINARY_FILENAME}`,
      "#!/bin/sh\n# v1\n",
    );
    const v2Bin = makeFakeBin("v2-mira-core", "#!/bin/sh\n# v2\n");
    const kernel = createKernel();
    const supervisor = new MockUpgradeSupervisor();
    const clock = new FakeClock();
    const drainCalls: boolean[] = [];
    const fakeSessions = {
      // Queued work and parked leads keep the old predicate busy forever.
      hasBusySessions: () => true,
      listSessions: () => [{ id: "s1", status: "running" }],
      hasRunningTurns: () => true,
      hasLongRunningCommands: () => false,
      setDraining: (v: boolean) => drainCalls.push(v),
      isDraining: () => drainCalls.at(-1) === true,
    } as unknown as SessionService;
    const svc = new DaemonService(kernel, {
      supervisor,
      sessions: fakeSessions,
      homeDir,
      miraHome,
      execPath: v1Bin,
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      clock,
      selfCheckRunner: async () => ({ ok: true, version: "0.2.0", commit: "bbb2222" }),
    });
    await svc.install();

    const upgPromise = svc.upgrade({ from: v2Bin, timeoutMs: 5_000 });
    await new Promise((r) => setImmediate(r));
    expect(drainCalls).toEqual([true]);
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe("0.1.0-aaa1111");

    clock.advance(5_000);
    const res = await upgPromise;
    expect(res.waitedForIdle).toBe(true);
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe("0.2.0-bbb2222");
  });

  it.each(["while waiting", "during the self-check"])("cuts over on request %s", async (when) => {
    const { homeDir, miraHome, makeFakeBin } = makeEnv();
    const v1Bin = makeFakeBin(`v1.app/Contents/MacOS/${CORE_BINARY_FILENAME}`, "#!/bin/sh\n# v1\n");
    const v2Bin = makeFakeBin("v2-mira-core", "#!/bin/sh\n# v2\n");
    const clock = new FakeClock();
    const svc: DaemonService = new DaemonService(createKernel(), {
      supervisor: new MockUpgradeSupervisor(),
      sessions: {
        hasBusySessions: () => true,
        listSessions: () => [{ id: "s1", status: "running" }],
        hasRunningTurns: () => true,
        hasLongRunningCommands: () => true,
        setDraining: () => {},
        isDraining: () => true,
      } as unknown as SessionService,
      homeDir,
      miraHome,
      execPath: v1Bin,
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      clock,
      selfCheckRunner: async () => {
        if (when === "during the self-check") svc.cutoverNow();
        return { ok: true, version: "0.2.0", commit: "bbb2222" };
      },
    });
    await svc.install();

    const upgrade = svc.upgrade({ from: v2Bin });
    if (when === "while waiting") {
      await new Promise((r) => setImmediate(r));
      expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe("0.1.0-aaa1111");
      svc.cutoverNow();
      clock.advance(500);
    }
    await upgrade;
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe("0.2.0-bbb2222");
  });

  it("auto-rolls back to previous after >= 2 startup crashes and emits rollback notification", async () => {
    const { homeDir, miraHome, makeFakeBin, notices, notifications } = makeEnv();
    const v1Bin = makeFakeBin(
      `v1.app/Contents/MacOS/${CORE_BINARY_FILENAME}`,
      "#!/bin/sh\n# v1\n",
    );
    const v2Bin = makeFakeBin("v2-crashy", "#!/bin/sh\n# v2\n");

    const kernel = createKernel();
    const supervisor = new MockUpgradeSupervisor();
    const clock = new FakeClock();

    const svc = new DaemonService(kernel, {
      supervisor,
      notifications,
      homeDir,
      miraHome,
      execPath: v1Bin,
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      clock,
      selfCheckRunner: async () => ({
        ok: true,
        version: "0.2.0",
        commit: "bad2222",
      }),
    });
    await svc.install();
    await svc.upgrade({ from: v2Bin, confirmSeconds: 60 });
    svc.dispose();

    // Candidate attempt #1 -> crashes mid-boot
    expect(evaluateEarlyBootPendingUpgrade(miraHome, clock.now())).toMatchObject({
      action: "proceed",
      attempts: 1,
    });
    // Candidate attempt #2 -> crashes mid-boot (2 crashes total!)
    clock.advance(10_000);
    expect(evaluateEarlyBootPendingUpgrade(miraHome, clock.now())).toMatchObject({
      action: "proceed",
      attempts: 2,
    });
    // Candidate attempt #3 -> detects 2 prior crashes, rolls current back to 0.1.0-aaa1111!
    clock.advance(10_000);
    const third = evaluateEarlyBootPendingUpgrade(miraHome, clock.now());
    expect(third).toEqual({
      action: "rolled_back",
      attempts: 3,
      from: "0.1.0-aaa1111",
      to: "0.2.0-bad2222",
    });
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe(
      "0.1.0-aaa1111",
    );
    expect(readPendingUpgrade(miraHome)).toBeNull();

    // Old v0.1.0 Core boots up and dispatches the rollback notification with logPath!
    const recoveredSvc = new DaemonService(createKernel(), {
      supervisor,
      notifications,
      homeDir,
      miraHome,
      execPath: path.join(miraHome, "core", "current", CORE_BINARY_FILENAME),
      version: "0.1.0",
      commit: "aaa1111",
      mode: "launchd",
      clock,
    });
    recoveredSvc.startLifecycleChecks();
    await new Promise((r) => setImmediate(r));

    expect(notices).toHaveLength(1);
    expect(notices[0]?.code).toBe("daemon.upgrade.rolled_back");
    expect(notices[0]?.message).toContain(recoveredSvc.stderrLogPath);
    recoveredSvc.dispose();
  });

  it("prunes version directories beyond recent 3 and supports manual daemon.rollback", async () => {
    const { homeDir, miraHome, makeFakeBin } = makeEnv();
    const v1Bin = makeFakeBin(
      `v1.app/Contents/MacOS/${CORE_BINARY_FILENAME}`,
      "#!/bin/sh\n# v1\n",
    );

    const supervisor = new MockUpgradeSupervisor();
    const clock = new FakeClock();
    let checkVer = "0.1.0";
    let checkSha = "sha0";

    const svc = new DaemonService(createKernel(), {
      supervisor,
      homeDir,
      miraHome,
      execPath: v1Bin,
      version: "0.1.0",
      commit: "sha0",
      mode: "launchd",
      clock,
      selfCheckRunner: async () => ({
        ok: true,
        version: checkVer,
        commit: checkSha,
      }),
    });
    await svc.install();

    for (const [ver, sha] of [
      ["0.2.0", "sha2"],
      ["0.3.0", "sha3"],
      ["0.4.0", "sha4"],
      ["0.5.0", "sha5"],
    ] as const) {
      clock.advance(5_000);
      checkVer = ver;
      checkSha = sha;
      const bin = makeFakeBin(`bin-${ver}`, `#!/bin/sh\n# ${ver}\n`);
      await svc.upgrade({ from: bin });
    }

    const listed = svc.listVersions();
    expect(listed.current).toBe("0.5.0-sha5");
    expect(listed.previous).toBe("0.4.0-sha4");
    expect(listed.versions.map((v) => v.id)).toEqual([
      "0.5.0-sha5",
      "0.4.0-sha4",
      "0.3.0-sha3",
    ]);

    const rolled = await svc.rollback();
    expect(rolled).toMatchObject({
      rollingBack: true,
      from: "0.5.0-sha5",
      to: "0.4.0-sha4",
      toVersion: "0.4.0",
    });
    expect(resolveVersionSymlinkId(coreCurrentLinkPath(miraHome))).toBe(
      "0.4.0-sha4",
    );
  });

  it("exposes inFlightUpgradeVersionId during drain wait so selectPrunableVersions keeps the staged target", async () => {
    const { homeDir, miraHome, makeFakeBin } = makeEnv();
    const v1Bin = makeFakeBin("mira-core-v1", "#!/bin/sh\necho v1\n");
    const v2Bin = makeFakeBin("mira-core-v2", "#!/bin/sh\necho v2\n");
    const supervisor = new MockUpgradeSupervisor();
    const clock = new FakeClock();
    const kernel = createKernel();

    let running = true;
    const mockSessions = {
      setDraining: vi.fn(),
      hasRunningTurns: () => running,
      hasLongRunningCommands: () => false,
      hasBusySessions: () => running,
      listSessions: () => [],
    } as unknown as SessionService;

    const svc = new DaemonService(kernel, {
      supervisor,
      sessions: mockSessions,
      homeDir,
      miraHome,
      execPath: v1Bin,
      binaryPath: v1Bin,
      version: "0.1.12",
      commit: "aaa",
      mode: "launchd",
      clock,
      selfCheckRunner: async () => ({
        ok: true,
        version: "0.1.13",
        commit: "bbb",
      }),
    });
    await svc.install();
    expect(svc.getInFlightUpgradeVersionId()).toBeNull();

    const upgradePromise = svc.upgrade({ from: v2Bin, timeoutMs: 10_000 });
    // Yield so selfCheck + rename finish and upgrade enters drain wait
    await Promise.resolve();
    await Promise.resolve();

    const inFlightId = svc.getInFlightUpgradeVersionId();
    expect(inFlightId).toBe("0.1.13-bbb");

    const duringDrain = selectPrunableVersions(miraHome, {
      keepRecent: 0,
      now: clock.now(),
      pendingVersionIds: new Set([inFlightId!]),
    });
    expect(duringDrain.removable.map((e) => e.id)).toEqual([]);
    expect(duringDrain.kept.find((e) => e.id === "0.1.13-bbb")?.reason).toBe(
      "pending_upgrade",
    );

    // Finish drain -> cutover completes -> inFlightUpgradeVersionId clears while current/pending-upgrade protect it
    running = false;
    kernel.events.emit(SESSION_ACTIVITY_TOPIC, {});
    await upgradePromise;

    expect(svc.getInFlightUpgradeVersionId()).toBeNull();
    const afterCutover = selectPrunableVersions(miraHome, {
      keepRecent: 0,
      now: clock.now(),
    });
    expect(afterCutover.kept.find((e) => e.id === "0.1.13-bbb")?.reason).toBe(
      "current_version",
    );
    expect(afterCutover.kept.find((e) => e.id === "0.1.12-aaa")?.reason).toBe(
      "previous_version",
    );
    svc.dispose();
  });
});
