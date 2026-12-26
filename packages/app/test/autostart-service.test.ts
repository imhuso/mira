import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AutostartStatus } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTOSTART_CHANGED_TOPIC,
  AutostartError,
  AutostartService,
  DESKTOP_AUTOSTART_LABEL,
  DESKTOP_MINIMIZED_ARG,
  parseMacOsAutostartPlistArgs,
} from "../src/autostart/autostart-service.ts";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";
import { MiraConfigStore } from "../src/mira-config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function setupMacEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autostart-"));
  dirs.push(home);
  const appBin = path.join(
    home,
    "Applications",
    "Mira.app",
    "Contents",
    "MacOS",
  );
  fs.mkdirSync(appBin, { recursive: true });
  const coreBin = path.join(appBin, "mira-core");
  const desktopBin = path.join(appBin, "mira-desktop");
  fs.writeFileSync(coreBin, "");
  fs.writeFileSync(desktopBin, "");

  const miraHome = path.join(home, ".mira");
  const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
  const plistPath = path.join(
    home,
    "Library",
    "LaunchAgents",
    `${DESKTOP_AUTOSTART_LABEL}.plist`,
  );

  return {
    home,
    miraHome,
    coreBin,
    desktopBin,
    configStore,
    plistPath,
  };
}

describe("AutostartService", () => {
  it("writes and updates macOS LaunchAgent plist, persists config, and emits autostart.changed", () => {
    const env = setupMacEnv();
    const kernel = createKernel();
    const events: AutostartStatus[] = [];
    kernel.events.on(AUTOSTART_CHANGED_TOPIC, (payload) => {
      events.push(payload as AutostartStatus);
    });

    const svc = new AutostartService(kernel, {
      configStore: env.configStore,
      execPath: env.coreBin,
      homeDir: env.home,
      miraHome: env.miraHome,
      platform: "darwin",
    });

    const initial = svc.getStatus();
    expect(initial).toMatchObject({
      supported: true,
      installed: false,
      config: { enabled: false, minimized: true },
      manifestPath: env.plistPath,
      targetPath: env.desktopBin,
    });

    const enabled = svc.update({ enabled: true });
    expect(enabled).toMatchObject({
      supported: true,
      installed: true,
      config: { enabled: true, minimized: true },
    });
    expect(fs.existsSync(env.plistPath)).toBe(true);
    const xmlWithMin = fs.readFileSync(env.plistPath, "utf8");
    expect(parseMacOsAutostartPlistArgs(xmlWithMin)).toEqual([
      env.desktopBin,
      DESKTOP_MINIMIZED_ARG,
    ]);
    expect(xmlWithMin).toContain("<string>Aqua</string>");
    expect(xmlWithMin).toContain(`<string>${DESKTOP_AUTOSTART_LABEL}</string>`);
    expect(xmlWithMin).not.toContain("<key>KeepAlive</key>");
    expect(env.configStore.read().autostart).toEqual({ enabled: true });

    const nonMinimized = svc.update({ minimized: false });
    expect(nonMinimized.config).toEqual({ enabled: true, minimized: false });
    const xmlNoMin = fs.readFileSync(env.plistPath, "utf8");
    expect(parseMacOsAutostartPlistArgs(xmlNoMin)).toEqual([env.desktopBin]);
    expect(env.configStore.read().autostart).toEqual({
      enabled: true,
      minimized: false,
    });

    const disabled = svc.update({ enabled: false, minimized: true });
    expect(disabled).toMatchObject({
      supported: true,
      installed: false,
      config: { enabled: false, minimized: true },
    });
    expect(fs.existsSync(env.plistPath)).toBe(false);
    expect(env.configStore.read().autostart).toBeUndefined();
    expect(events).toHaveLength(3);
  });

  it("resolves packaged desktop binary when Core runs as resident background daemon", () => {
    const env = setupMacEnv();
    const residentCore = path.join(
      env.miraHome,
      "core",
      "versions",
      "0.1.0-abc123",
      "mira-core",
    );
    fs.mkdirSync(path.dirname(residentCore), { recursive: true });
    fs.writeFileSync(residentCore, "");

    const cliLink = path.join(env.home, ".local", "bin", "mira");
    fs.mkdirSync(path.dirname(cliLink), { recursive: true });
    fs.symlinkSync(env.coreBin, cliLink);

    const svc = new AutostartService(createKernel(), {
      configStore: env.configStore,
      execPath: residentCore,
      homeDir: env.home,
      miraHome: env.miraHome,
      platform: "darwin",
    });

    expect(svc.getStatus()).toMatchObject({
      supported: true,
      targetPath: env.desktopBin,
    });
  });

  it("reconciles stale LaunchAgent target path on startup when enabled in config.yml", () => {
    const env = setupMacEnv();
    env.configStore.update((prev) => ({
      ...prev,
      autostart: { enabled: true, minimized: true },
    }));
    fs.mkdirSync(path.dirname(env.plistPath), { recursive: true });
    fs.writeFileSync(
      env.plistPath,
      `<plist><dict><key>ProgramArguments</key><array><string>/Moved/Mira.app/Contents/MacOS/mira-desktop</string></array></dict></plist>`,
    );

    const svc = new AutostartService(createKernel(), {
      configStore: env.configStore,
      execPath: env.coreBin,
      homeDir: env.home,
      miraHome: env.miraHome,
      platform: "darwin",
    });

    const status = svc.ensureReconciled();
    expect(status.installed).toBe(true);
    const args = parseMacOsAutostartPlistArgs(
      fs.readFileSync(env.plistPath, "utf8"),
    );
    expect(args).toEqual([env.desktopBin, DESKTOP_MINIMIZED_ARG]);
  });

  it("isolates dev/non-default MIRA_HOME and source-run Core without touching LaunchAgents", () => {
    const env = setupMacEnv();
    const devHome = path.join(env.home, ".mira-dev");
    const devStore = new MiraConfigStore(path.join(devHome, "config.yml"));

    const devSvc = new AutostartService(createKernel(), {
      configStore: devStore,
      execPath: env.coreBin,
      homeDir: env.home,
      miraHome: devHome,
      platform: "darwin",
    });
    expect(devSvc.getStatus()).toMatchObject({
      supported: false,
      installed: false,
    });
    expect(() => devSvc.update({ enabled: true })).toThrow(AutostartError);
    expect(fs.existsSync(env.plistPath)).toBe(false);

    const sourceSvc = new AutostartService(createKernel(), {
      configStore: env.configStore,
      execPath: "/opt/homebrew/bin/bun",
      homeDir: env.home,
      miraHome: env.miraHome,
      platform: "darwin",
    });
    expect(sourceSvc.getStatus()).toMatchObject({
      supported: false,
      installed: false,
    });
    expect(() => sourceSvc.update({ enabled: true })).toThrow(AutostartError);
    expect(fs.existsSync(env.plistPath)).toBe(false);
  });

  it("supports Linux XDG autostart desktop entry and Windows Run registry runner", () => {
    const env = setupMacEnv();
    const linuxDesktopBin = path.join(env.home, "bin", "mira-desktop");
    fs.mkdirSync(path.dirname(linuxDesktopBin), { recursive: true });
    fs.writeFileSync(linuxDesktopBin, "");
    const xdgDir = path.join(env.home, ".config");

    const linuxSvc = new AutostartService(createKernel(), {
      configStore: env.configStore,
      desktopBinaryPath: linuxDesktopBin,
      homeDir: env.home,
      miraHome: env.miraHome,
      xdgConfigHome: xdgDir,
      platform: "linux",
    });

    linuxSvc.update({ enabled: true, minimized: true });
    const desktopEntryPath = path.join(
      xdgDir,
      "autostart",
      `${DESKTOP_AUTOSTART_LABEL}.desktop`,
    );
    expect(fs.existsSync(desktopEntryPath)).toBe(true);
    expect(fs.readFileSync(desktopEntryPath, "utf8")).toContain(
      `Exec=${linuxDesktopBin} ${DESKTOP_MINIMIZED_ARG}`,
    );
    linuxSvc.update({ enabled: false });
    expect(fs.existsSync(desktopEntryPath)).toBe(false);

    // Windows Run key simulation
    const winBin = path.join(env.home, "Mira.exe");
    fs.writeFileSync(winBin, "");
    let regValue: string | null = null;
    const winSvc = new AutostartService(createKernel(), {
      configStore: env.configStore,
      desktopBinaryPath: winBin,
      homeDir: env.home,
      miraHome: env.miraHome,
      platform: "win32",
      windowsRegRunner: (args) => {
        if (args[0] === "query") {
          return regValue
            ? { code: 0, stdout: `    Mira    REG_SZ    ${regValue}`, stderr: "" }
            : { code: 1, stdout: "", stderr: "not found" };
        }
        if (args[0] === "add") {
          const dIdx = args.indexOf("/d");
          regValue = dIdx >= 0 ? (args[dIdx + 1] ?? null) : null;
          return { code: 0, stdout: "OK", stderr: "" };
        }
        if (args[0] === "delete") {
          regValue = null;
          return { code: 0, stdout: "OK", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unknown" };
      },
    });

    const winOn = winSvc.update({ enabled: true, minimized: true });
    expect(winOn.installed).toBe(true);
    expect(regValue).toBe(`"${winBin}" ${DESKTOP_MINIMIZED_ARG}`);
    const winOff = winSvc.update({ enabled: false });
    expect(winOff.installed).toBe(false);
    expect(regValue).toBeNull();
  });

  it("denies autostart.* commands to remote callers under default operate scope", () => {
    expect(
      isCommandAllowedForCaller(
        "autostart.set",
        { kind: "remote", deviceId: "dev-1" },
        "operate",
      ),
    ).toBe(false);
    expect(
      isCommandAllowedForCaller(
        "autostart.get",
        { kind: "remote", deviceId: "dev-1" },
        "operate",
      ),
    ).toBe(false);
    expect(
      isCommandAllowedForCaller("autostart.set", { kind: "local" }, "operate"),
    ).toBe(true);
  });
});
