import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLaunchdSupervisor,
  extractPlistBinaryPath,
  parseLaunchctlPrint,
  renderLaunchdPlist,
} from "../src/index.ts";

describe("LaunchdSupervisor", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-launchd-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders a valid LaunchAgent plist with KeepAlive.SuccessfulExit=false and extracts binaryPath", () => {
    const xml = renderLaunchdPlist({
      label: "app.mira.core",
      homeDir: "/Users/alice",
      resolvedPath: "/opt/homebrew/bin:/usr/bin:/bin",
      spec: {
        binaryPath: "/Applications/Mira & Co.app/Contents/MacOS/mira-core",
        args: ["serve"],
        stdoutPath: "/Users/alice/.mira/logs/core.out.log",
        stderrPath: "/Users/alice/.mira/logs/core.err.log",
        throttleIntervalSeconds: 10,
      },
    });

    expect(xml).toContain("<string>app.mira.core</string>");
    expect(xml).toContain(
      "<string>/Applications/Mira &amp; Co.app/Contents/MacOS/mira-core</string>",
    );
    expect(xml).toContain("<string>serve</string>");
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain(
      "<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>",
    );
    expect(xml).toContain("<key>ThrottleInterval</key>\n  <integer>10</integer>");
    expect(xml).toContain("<key>AbandonProcessGroup</key>\n  <true/>");
    expect(xml).toContain("<key>MIRA_DAEMON_MODE</key>\n    <string>launchd</string>");
    expect(xml).toContain("<key>MIMALLOC_PURGE_DELAY</key>\n    <string>100</string>");
    expect(xml).toContain("<key>MIMALLOC_PURGE_DECOMMITS</key>\n    <string>1</string>");
    expect(xml).toContain(
      "<key>StandardOutPath</key>\n  <string>/Users/alice/.mira/logs/core.out.log</string>",
    );
    expect(xml).toContain(
      "<key>StandardErrorPath</key>\n  <string>/Users/alice/.mira/logs/core.err.log</string>",
    );
    expect(extractPlistBinaryPath(xml)).toBe(
      "/Applications/Mira & Co.app/Contents/MacOS/mira-core",
    );
  });

  it("parses launchctl print running, stopped, and crashed outputs", () => {
    const runningOut = `
gui/501/app.mira.core = {
\tactive count = 1
\tstate = running
\truns = 1
\tpid = 48120
}
`;
    expect(parseLaunchctlPrint(runningOut)).toEqual({
      running: true,
      pid: 48120,
      runs: 1,
      lastExitCode: null,
    });

    const stoppedOut = `
gui/501/app.mira.core = {
\tactive count = 0
\tstate = spawn scheduled
\truns = 3
\tlast exit code = 1
}
`;
    expect(parseLaunchctlPrint(stoppedOut)).toEqual({
      running: false,
      pid: null,
      runs: 3,
      lastExitCode: 1,
    });
  });

  it("drives install, status, detached restart handoff, and uninstall via launchctl", async () => {
    const dir = makeTempDir();
    const plistPath = path.join(dir, "LaunchAgents", "app.mira.core.plist");
    const calls: string[][] = [];
    const detachedScripts: string[] = [];
    let isBootstrapped = false;
    let activePid = 9100;

    const supervisor = createLaunchdSupervisor({
      platform: "darwin",
      homeDir: dir,
      plistPath,
      uid: 501,
      resolvedPath: "/opt/homebrew/bin:/usr/bin:/bin",
      runLaunchctl: async (args) => {
        calls.push([...args]);
        if (args[0] === "bootstrap") {
          isBootstrapped = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "bootout") {
          isBootstrapped = false;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "kickstart") {
          activePid += 1;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "print") {
          if (!isBootstrapped) {
            return { code: 113, stdout: "", stderr: "Could not find service" };
          }
          return {
            code: 0,
            stdout: `gui/501/app.mira.core = {\n\tstate = running\n\tpid = ${activePid}\n}\n`,
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      runDetachedShell: (script) => {
        detachedScripts.push(script);
      },
    });

    const initial = await supervisor.status();
    expect(initial).toMatchObject({
      supported: true,
      installed: false,
      running: false,
      pid: null,
    });

    const stdoutPath = path.join(dir, ".mira", "logs", "core.out.log");
    const stderrPath = path.join(dir, ".mira", "logs", "core.err.log");
    const installed = await supervisor.install({
      binaryPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
      stdoutPath,
      stderrPath,
    });

    expect(fs.existsSync(plistPath)).toBe(true);
    expect(fs.existsSync(stdoutPath)).toBe(true);
    expect(fs.existsSync(stderrPath)).toBe(true);
    expect(installed).toMatchObject({
      supported: true,
      installed: true,
      running: true,
      pid: 9101,
      binaryPath: "/Applications/Mira.app/Contents/MacOS/mira-core",
    });

    await supervisor.restart({
      detached: true,
      waitForPidExit: 777,
      reloadManifest: true,
      forceRestart: true,
    });
    expect(detachedScripts).toHaveLength(1);
    expect(detachedScripts[0]).toContain("kill -0 777");
    expect(detachedScripts[0]).toContain("bootstrap");
    expect(detachedScripts[0]).toContain("kickstart -k 'gui/501/app.mira.core'");

    await supervisor.uninstall();
    expect(fs.existsSync(plistPath)).toBe(false);
    const after = await supervisor.status();
    expect(after.installed).toBe(false);
    expect(after.running).toBe(false);
  });

  it("reports supported=false on non-darwin platforms", async () => {
    const supervisor = createLaunchdSupervisor({ platform: "linux" });
    expect(supervisor.supported).toBe(false);
    expect(await supervisor.status()).toMatchObject({
      supported: false,
      installed: false,
      running: false,
      pid: null,
    });
  });

  it("retries registration while the old process is still exiting and does not restart the new one", async () => {
    const calls: string[] = [];
    let refusals = 2;
    const supervisor = createLaunchdSupervisor({
      platform: "darwin",
      homeDir: makeTempDir(),
      uid: 501,
      runLaunchctl: async (args) => {
        calls.push(args[0] ?? "");
        const refused = args[0] === "bootstrap" && refusals-- > 0;
        return { code: refused ? 5 : 0, stdout: "", stderr: "" };
      },
    });
    await supervisor.restart({ reloadManifest: true, forceRestart: true });
    expect(calls).toEqual(["bootout", "bootstrap", "bootstrap", "bootstrap"]);
  });

  it("retries bootstrap in install() and throws when spawnUpgradeWatchdog bootstrap fails", async () => {
    const installCalls: string[] = [];
    let installRefusals = 2;
    const homeDir = makeTempDir();
    const supervisor = createLaunchdSupervisor({
      platform: "darwin",
      homeDir,
      uid: 501,
      resolvedPath: "/usr/bin:/bin",
      bootstrapAttempts: 4,
      bootstrapRetryMs: 1,
      runLaunchctl: async (args) => {
        installCalls.push(args[0] ?? "");
        if (args[0] === "bootstrap" && installRefusals-- > 0) {
          return { code: 5, stdout: "", stderr: "still exiting" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await supervisor.install({
      binaryPath: "/usr/local/bin/mira",
      args: ["daemon"],
      stdoutPath: path.join(homeDir, "out.log"),
      stderrPath: path.join(homeDir, "err.log"),
    });
    expect(installCalls.slice(0, 4)).toEqual([
      "bootout",
      "bootstrap",
      "bootstrap",
      "bootstrap",
    ]);

    const failingWatchdog = createLaunchdSupervisor({
      platform: "darwin",
      homeDir,
      uid: 501,
      resolvedPath: "/usr/bin:/bin",
      bootstrapAttempts: 2,
      bootstrapRetryMs: 1,
      runLaunchctl: async (args) => {
        if (args[0] === "bootstrap") {
          return { code: 5, stdout: "", stderr: "bootstrap refused" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(
      failingWatchdog.spawnUpgradeWatchdog({
        binaryPath: "/usr/local/bin/mira",
        args: ["watchdog"],
      }),
    ).rejects.toThrow(/launchctl bootstrap failed for upgrade watchdog/);
  });

  it.runIf(process.platform === "darwin")(
    "lets a slow-exiting launchd job register itself again",
    async () => {
      const dir = makeTempDir();
      const label = `app.mira.core.test.${process.pid}.${Date.now()}`;
      const plistPath = path.join(dir, `${label}.plist`);
      const startsFile = path.join(dir, "starts");
      const common = { label, plistPath, homeDir: dir, resolvedPath: "/usr/bin:/bin" };
      let script = "";
      await createLaunchdSupervisor({
        ...common,
        runDetachedShell: (s) => {
          script = s;
        },
      }).restart({ detached: true, reloadManifest: true, forceRestart: true });

      // The first run hands over from inside the job, then takes a second to exit.
      const job = `
        const fs = require("node:fs");
        const first = !fs.existsSync(${JSON.stringify(startsFile)});
        fs.appendFileSync(${JSON.stringify(startsFile)}, process.pid + "\\n");
        process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1000));
        setInterval(() => {}, 1000);
        if (first) require("node:child_process").spawn("/bin/sh", ["-c", ${JSON.stringify(script)}], { detached: true, stdio: "ignore" }).unref();
      `;
      const supervisor = createLaunchdSupervisor(common);
      const starts = () =>
        fs.existsSync(startsFile)
          ? fs.readFileSync(startsFile, "utf8").trim().split("\n").map(Number)
          : [];
      try {
        await supervisor.install(
          {
            binaryPath: process.execPath,
            args: ["-e", job],
            stdoutPath: path.join(dir, "logs", "out.log"),
            stderrPath: path.join(dir, "logs", "err.log"),
          },
          { start: false },
        );
        await supervisor.restart({ reloadManifest: true });
        // Real launchd runs on the platform clock, so fake timers cannot drive this.
        const deadline = Date.now() + 9_000;
        while (starts().length < 2 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        // Long enough for a stray second restart to show up.
        await new Promise((r) => setTimeout(r, 1_500));
        expect(starts()).toHaveLength(2);
        expect(await supervisor.status()).toMatchObject({
          running: true,
          pid: starts()[1],
          runs: 1,
        });
      } finally {
        await supervisor.uninstall();
      }
    },
    20_000,
  );

  it.runIf(process.platform === "darwin")(
    "integrates with real macOS launchd and respawns within 10s after SIGKILL",
    async () => {
      const dir = makeTempDir();
      const label = `app.mira.core.test.${process.pid}.${Date.now()}`;
      const plistPath = path.join(dir, `${label}.plist`);
      const supervisor = createLaunchdSupervisor({
        label,
        plistPath,
        homeDir: dir,
        resolvedPath: "/usr/bin:/bin",
      });

      try {
        const installed = await supervisor.install({
          binaryPath: "/bin/sleep",
          args: ["60"],
          stdoutPath: path.join(dir, "logs", "out.log"),
          stderrPath: path.join(dir, "logs", "err.log"),
          throttleIntervalSeconds: 1,
        });

        expect(installed.installed).toBe(true);

        // Wait briefly for launchd to report running PID.
        let firstPid: number | null = installed.pid;
        const startDeadline = Date.now() + 5_000;
        while (!firstPid && Date.now() < startDeadline) {
          await new Promise((r) => setTimeout(r, 100));
          firstPid = (await supervisor.status()).pid;
        }
        expect(typeof firstPid).toBe("number");

        // Kill with SIGKILL (-9) and verify launchd KeepAlive{SuccessfulExit=false} respawns it < 10s.
        process.kill(firstPid!, "SIGKILL");

        let respawnedPid: number | null = null;
        const respawnDeadline = Date.now() + 9_500;
        while (Date.now() < respawnDeadline) {
          await new Promise((r) => setTimeout(r, 150));
          const st = await supervisor.status();
          if (st.running && st.pid !== null && st.pid !== firstPid) {
            respawnedPid = st.pid;
            break;
          }
        }
        expect(typeof respawnedPid).toBe("number");
        expect(respawnedPid).not.toBe(firstPid);
      } finally {
        await supervisor.uninstall();
        const finalSt = await supervisor.status();
        expect(finalSt.installed).toBe(false);
        expect(finalSt.running).toBe(false);
      }
    },
    15_000,
  );
});
