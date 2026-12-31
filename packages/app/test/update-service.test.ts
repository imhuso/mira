import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { UpdateStatus } from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayeredConfigService } from "../src/config/layered-config-service.ts";
import { type DaemonService, DaemonSelfCheckError } from "../src/daemon/daemon-service.ts";
import { appBackupPath, DESKTOP_BUNDLE_ID, replaceAppBundle } from "../src/update/app-bundle.ts";
import { UpdateService } from "../src/update/update-service.ts";
import { writeUpdateManifest } from "../../../scripts/write-update-manifest.ts";

const COMMIT = "a".repeat(40);
const RELEASES_URL = "https://github.com/imhuso/mira/releases";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

interface HarnessOptions {
  readonly current?: string;
  /** The only release with files attached. */
  readonly latest?: string;
  /** Versions in the release feed, in feed order; defaults to `latest`. */
  readonly published?: readonly string[];
  /** Published versions marked as prereleases, besides the `-beta.N` ones. */
  readonly prereleases?: readonly string[];
  readonly resident?: boolean;
  readonly tamper?: (files: Map<string, Buffer>) => void;
  readonly packagedVersion?: string;
  readonly upgradeError?: string;
  /** Core keeps waiting for running tasks until it is told to switch. */
  readonly busy?: boolean;
  readonly selfCheckError?: string;
  readonly selfCheckTimedOut?: boolean;
  readonly failReplace?: boolean;
  readonly status?: number;
}

function harness(options: HarnessOptions = {}) {
  const { current = "0.0.9", latest = "0.0.10", resident = true } = options;
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-update-"));
  cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const miraHome = path.join(homeDir, ".mira");
  const appPath = path.join(homeDir, "Applications", "Mira.app");
  const execPath = path.join(appPath, "Contents", "MacOS", "mira-core");
  fs.mkdirSync(path.dirname(execPath), { recursive: true });
  fs.writeFileSync(execPath, current);

  const zipName = `Mira-v${latest}-macos-arm64.zip`;
  const releaseDir = path.join(homeDir, "release");
  fs.mkdirSync(releaseDir);
  fs.writeFileSync(path.join(releaseDir, zipName), latest);
  writeUpdateManifest({ zipPath: path.join(releaseDir, zipName), version: latest, commit: COMMIT });
  const files = new Map(fs.readdirSync(releaseDir).map((f) => [f, fs.readFileSync(path.join(releaseDir, f))]));
  options.tamper?.(files);

  const kernel = createKernel();
  const config = new LayeredConfigService({ globalConfigPath: path.join(miraHome, "config.yml"), homeDir });
  kernel.services.register("config.layered", config, "core");
  const notices: string[] = [];
  const notifications = { notify: async (n: { params: { version: string } }) => void notices.push(n.params.version) };
  kernel.services.register("notifications", notifications, "core");
  const requests: string[] = [];
  const events: UpdateStatus[] = [];
  kernel.events.on<UpdateStatus>("update.changed", (s) => void events.push(s));

  const upgrades: string[] = [];
  let cutovers = 0;
  const daemon = {
    getStatus: async () => ({ installed: resident }),
    selfCheck: async () =>
      options.selfCheckError ? { ok: false, version: "", error: options.selfCheckError } : { ok: true, version: latest },
    upgrade: async ({ from, onSelfCheckPassed }: { from: string; onSelfCheckPassed?: () => void }) => {
      upgrades.push(from);
      if (options.selfCheckError || options.selfCheckTimedOut) {
        throw new DaemonSelfCheckError({ ok: false, version: "", timedOut: options.selfCheckTimedOut });
      }
      if (options.upgradeError) throw new Error(options.upgradeError);
      onSelfCheckPassed?.();
      if (options.busy) await vi.waitUntil(() => cutovers > 0);
    },
    waitForRunningTurns: async () => {
      if (options.busy) await vi.waitUntil(() => cutovers > 0);
    },
    cutoverNow: () => void cutovers++,
  } as unknown as DaemonService;

  const create = (version: string) => {
    const service = new UpdateService(kernel, {
      daemon,
      miraHome,
      homeDir,
      version,
      execPath,
      platform: "darwin-arm64",
      settleDelayMs: 0,
      fetch: async (url) => {
        requests.push(url);
        if (options.status) return new Response("", { status: options.status });
        const published = options.published ?? [latest];
        if (url === `${RELEASES_URL}/latest`) {
          const stable = published.find((v) => !v.includes("-") && !options.prereleases?.includes(v));
          const location = stable ? `${RELEASES_URL}/tag/v${stable}` : RELEASES_URL;
          return new Response(null, { status: 302, headers: { location } });
        }
        if (url === `${RELEASES_URL}.atom`) {
          const entries = published.map(
            (v) =>
              `<entry><link rel="alternate" type="text/html" href="${RELEASES_URL}/tag/v${v}"/>` +
              `<content type="html">&lt;a href="${RELEASES_URL}/tag/v99.0.0"&gt;</content></entry>`,
          );
          return new Response(`<feed><link rel="self" href="${RELEASES_URL}.atom"/>${entries.join("")}</feed>`);
        }
        const prefix = `${RELEASES_URL}/download/v${latest}/`;
        const file = url.startsWith(prefix) ? files.get(url.slice(prefix.length)) : undefined;
        return file ? new Response(new Uint8Array(file)) : new Response("", { status: 404 });
      },
      bundle: {
        extract: async (zip, dir) => {
          const app = path.join(dir, "Mira.app");
          fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
          fs.copyFileSync(zip, path.join(app, "Contents", "MacOS", "mira-core"));
          return app;
        },
        readInfo: async () => ({ bundleId: DESKTOP_BUNDLE_ID, version: options.packagedVersion ?? latest }),
        replace: (sourceApp, destApp) =>
          replaceAppBundle({
            sourceApp,
            destApp,
            copy: (from, to) => {
              fs.cpSync(from, to, { recursive: true });
              if (options.failReplace) throw new Error("disk full");
            },
          }),
      },
    });
    cleanups.push(() => service.dispose());
    return service;
  };
  return {
    service: create(current),
    create,
    events,
    notices,
    requests,
    upgrades,
    cutovers: () => cutovers,
    appPath,
    config,
    installed: () => fs.readFileSync(execPath, "utf8"),
    leftovers: () => fs.readdirSync(path.dirname(appPath)).filter((f) => f !== "Mira.app"),
  };
}

const editManifest = (edit: (manifest: Record<string, unknown>) => void): HarnessOptions => ({
  tamper: (f) => {
    const manifest = JSON.parse(f.get("mira-update.json")!.toString()) as Record<string, unknown>;
    edit(manifest);
    f.set("mira-update.json", Buffer.from(JSON.stringify(manifest)));
  },
});

describe("UpdateService", () => {
  it("replaces the app, hands Core over, and drops the old app once the new version runs", async () => {
    const h = harness();
    expect((await h.service.check()).available).toMatchObject({ version: "0.0.10", downgrade: false });
    expect((await h.service.install({ wait: true })).phase).toBe("restart-required");
    expect(h.installed()).toBe("0.0.10");
    expect(h.upgrades).toEqual([h.appPath]);
    const phases = h.events.map((e) => e.phase);
    expect(phases.filter((p, i) => p !== phases[i - 1])).toEqual([
      "checking", "idle", "downloading", "installing", "verifying", "switching", "restart-required",
    ]);
    await expect(h.service.check()).rejects.toMatchObject({ code: "restart-required" });

    expect(fs.existsSync(appBackupPath(h.appPath))).toBe(true);
    h.create("0.0.10").start();
    await expect.poll(h.leftovers).toEqual([]);
    expect(h.installed()).toBe("0.0.10");
  });

  it("restores the old app when Core comes back on the old version", async () => {
    const h = harness();
    await h.service.install({ wait: true });
    const next = h.create("0.0.9");
    next.start();
    expect(h.installed()).toBe("0.0.9");
    expect(h.leftovers()).toEqual([]);
    expect(next.getStatus().error?.code).toBe("rolled-back");
  });

  it.each<[string, HarnessOptions, string]>([
    ["a changed package", { tamper: (f) => f.set("Mira-v0.0.10-macos-arm64.zip", Buffer.from("0.0.66")) }, "verification-failed"],
    ["a longer package", { tamper: (f) => f.set("Mira-v0.0.10-macos-arm64.zip", Buffer.from("0.0.10 and more")) }, "verification-failed"],
    ["a truncated package", { tamper: (f) => f.set("Mira-v0.0.10-macos-arm64.zip", Buffer.from("0.0")) }, "verification-failed"],
    ["a wrong SHA-256 in the manifest", editManifest((m) => void (m.sha256 = "0".repeat(64))), "verification-failed"],
    ["a wrong size in the manifest", editManifest((m) => void (m.size = 7)), "verification-failed"],
    ["a manifest of another version", editManifest((m) => void (m.version = "0.0.8")), "verification-failed"],
    ["a manifest without a hash", editManifest((m) => void delete m.sha256), "verification-failed"],
    ["a manifest that is not JSON", { tamper: (f) => f.set("mira-update.json", Buffer.from("not json")) }, "verification-failed"],
    ["an oversized manifest", editManifest((m) => void (m.padding = "x".repeat(64 * 1024))), "verification-failed"],
    ["an app of another version", { packagedVersion: "0.0.8" }, "verification-failed"],
    ["a failed copy", { failReplace: true }, "install-failed"],
    ["a refused Core upgrade", { upgradeError: "self-check failed" }, "install-failed"],
    ["a failed self-check without a resident Core", { resident: false, selfCheckError: "bad" }, "self-check-failed"],
    ["a failed self-check", { selfCheckError: "bad" }, "self-check-failed"],
    ["a self-check that hangs", { selfCheckTimedOut: true }, "self-check-timeout"],
  ])("keeps the current app for %s", async (_name, options, code) => {
    const h = harness(options);
    await expect(h.service.install({ wait: true })).rejects.toMatchObject({ code });
    expect(h.installed()).toBe("0.0.9");
    expect(h.leftovers()).toEqual([]);
    expect(h.service.getStatus().phase).toBe("idle");
    // The restart is announced only for a version that can start.
    if (code.startsWith("self-check")) expect(h.events.map((e) => e.phase)).not.toContain("switching");
  });

  it.each([true, false])("switches on request only while an update is waiting (resident: %s)", async (resident) => {
    const h = harness({ busy: true, resident });
    h.service.switchNow();
    expect(h.cutovers()).toBe(0);

    await h.service.check();
    await h.service.install();
    await vi.waitFor(() => expect(h.service.getStatus().phase).toBe("switching"));
    h.service.switchNow();
    await vi.waitFor(() => expect(h.service.getStatus().phase).toBe("restart-required"));
    expect(h.cutovers()).toBe(1);
  });

  it("installs an older stable version only after confirmation", async () => {
    const h = harness({ current: "0.0.10-beta.2", latest: "0.0.9" });
    h.service.setChannel("beta");
    h.service.setChannel("stable");
    expect((await h.service.check()).available).toMatchObject({ version: "0.0.9", downgrade: true });
    await expect(h.service.install({ wait: true })).rejects.toMatchObject({ code: "downgrade" });
    expect(h.installed()).toBe("0.0.10-beta.2");
    await h.service.install({ wait: true, allowDowngrade: true });
    expect(h.installed()).toBe("0.0.9");
  });

  it.each([
    ["0.1.1-beta.2", "beta", true, "0.1.2"],
    ["0.1.1-beta.2", "stable", true, undefined],
    ["0.1.1-beta.2", "beta", false, "0.1.2"],
    ["0.1.1-beta.2", "stable", false, "0.1.2"],
    ["0.1.1", "beta", true, "0.1.2"],
    ["0.1.1", "stable", true, undefined],
    ["0.1.1", "beta", false, "0.1.2"],
    ["0.1.1", "stable", false, "0.1.2"],
  ] as const)("on %s, channel %s with 0.1.2 as prerelease=%s offers %s", async (current, channel, pre, offered) => {
    const h = harness({
      current,
      latest: "0.1.2",
      published: ["0.1.2", "0.1.1", "0.1.1-beta.2"],
      prereleases: pre ? ["0.1.2"] : [],
    });
    h.service.setChannel(channel);
    expect((await h.service.check()).available?.version).toBe(offered);
  });

  it("offers beta users the highest version that has a build", async () => {
    const h = harness({
      latest: "0.0.10-beta.10",
      published: ["0.0.10-beta.2", "0.0.11", "0.0.10-beta.10", "0.0.9"],
    });
    h.service.setChannel("beta");
    expect((await h.service.check()).available).toMatchObject({ version: "0.0.10-beta.10" });
  });

  it("offers nothing while the newest stable release has no build yet", async () => {
    const h = harness({ latest: "0.0.10-beta.1", published: ["0.0.11", "0.0.10-beta.1"] });
    const status = await h.service.check();
    expect(status.available).toBeUndefined();
    expect(status.error).toBeUndefined();
  });

  it.each(["stable", "beta"] as const)("reports a repository without releases on %s", async (channel) => {
    const h = harness({ published: [] });
    h.service.setChannel(channel);
    await expect(h.service.check()).rejects.toMatchObject({ code: "no-release" });
  });

  it("checks by itself only when asked to, and announces a version once", async () => {
    const h = harness();
    h.service.start();
    expect(h.requests).toEqual([]);

    h.service.setAutoCheck(true);
    await vi.waitFor(() => expect(h.notices).toEqual(["0.0.10"]));
    expect(h.installed()).toBe("0.0.9");

    // A due check sends its first request before `start` returns.
    const checked = h.requests.length;
    h.create("0.0.9").start();
    expect(h.requests).toHaveLength(checked);
  });

  it("still offers the found version after a restart, and installs it", async () => {
    const h = harness();
    await h.service.check();
    const next = h.create("0.0.9");
    next.start();
    expect(next.getStatus().available).toMatchObject({ version: "0.0.10", downgrade: false });
    await next.install({ wait: true });
    expect(h.installed()).toBe("0.0.10");

    const updated = h.create("0.0.10");
    updated.start();
    expect(updated.getStatus().available).toBeUndefined();
  });

  it.each([
    ["stable", 23, 25],
    ["beta", 0.9, 1.1],
  ] as const)("on %s, a running Core checks again after %d to %d hours", async (channel, early, due) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    cleanups.push(() => vi.useRealTimers());
    const h = harness();
    h.service.setChannel(channel);
    h.service.setAutoCheck(true);
    h.service.start();
    await vi.waitUntil(() => h.notices.length === 1);
    const checked = h.requests.length;
    vi.advanceTimersByTime(early * 3_600_000);
    expect(h.requests).toHaveLength(checked);
    vi.advanceTimersByTime((due - early) * 3_600_000);
    expect(h.requests.length).toBeGreaterThan(checked);
    await vi.waitUntil(() => h.service.getStatus().phase === "idle");
    expect(h.notices).toEqual(["0.0.10"]);
  });

  it("checks when Core starts, unless it just did", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const h = harness();
    h.service.setAutoCheck(true);
    await h.service.check();
    const checked = h.requests.length;
    h.create("0.0.9").start();
    expect(h.requests).toHaveLength(checked);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    h.create("0.0.9").start();
    expect(h.requests.length).toBeGreaterThan(checked);
  });

  it("checks the new channel right away when it changes", async () => {
    const h = harness();
    h.service.start();
    h.service.setAutoCheck(true);
    await vi.waitFor(() => expect(h.notices).toHaveLength(1));
    h.service.setChannel("beta");
    await vi.waitFor(() => expect(h.service.getStatus().available?.version).toBe("0.0.10"));
  });

  it("keeps reporting a rolled-back update after the automatic check", async () => {
    const h = harness();
    await h.service.install({ wait: true });
    fs.rmSync(path.join(h.appPath, "../../.mira/updates/auto-check.json"));
    const next = h.create("0.0.9");
    next.setAutoCheck(true);
    next.start();
    await vi.waitFor(() => expect(h.notices).toHaveLength(1));
    expect(next.getStatus().error?.code).toBe("rolled-back");
  });

  it("keeps reporting a failed self-check after the automatic check", async () => {
    const h = harness({ selfCheckTimedOut: true });
    h.config.set("updates.autoCheck", true, { scope: "global" });
    await expect(h.service.install({ wait: true })).rejects.toMatchObject({ code: "self-check-timeout" });
    fs.rmSync(path.join(path.dirname(path.dirname(h.appPath)), ".mira", "updates", "auto-check.json"));
    const before = h.requests.length;
    h.service.start();
    await vi.waitFor(() => expect(h.requests.length).toBeGreaterThan(before));
    await vi.waitFor(() => expect(h.service.getStatus().phase).toBe("idle"));
    expect(h.service.getStatus().error?.code).toBe("self-check-timeout");
  });

  it("keeps a failed automatic check silent", async () => {
    const h = harness({ status: 500 });
    h.service.start();
    h.service.setAutoCheck(true);
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    await vi.waitFor(() => expect(h.service.getStatus().phase).toBe("idle"));
    expect(h.service.getStatus().error).toBeUndefined();
    expect(h.notices).toEqual([]);
  });

  it("does not announce an older version", async () => {
    const h = harness({ current: "0.0.11" });
    h.service.start();
    h.service.setAutoCheck(true);
    // The record is written once the check is over.
    const record = path.join(h.appPath, "../../.mira/updates/auto-check.json");
    await vi.waitFor(() => expect(fs.existsSync(record)).toBe(true));
    expect(h.service.getStatus().available?.downgrade).toBe(true);
    expect(h.notices).toEqual([]);
  });

  it("forgets the version found on the previous channel and saves the choice", async () => {
    const h = harness();
    await h.service.check();
    const status = h.service.setChannel("beta");
    expect(status).toMatchObject({ channel: "beta" });
    expect(status.available).toBeUndefined();
    expect(h.config.explain("updates.channel").value).toBe("beta");
  });

  it.each([
    [404, "no-release"],
    [403, "rate-limited"],
    [500, "network"],
  ])("reports GitHub status %i as %s", async (status, code) => {
    const h = harness({ status });
    await expect(h.service.check()).rejects.toMatchObject({ code });
    expect(h.service.getStatus()).toMatchObject({ phase: "idle", error: { code } });
  });
});

describe("UpdateService on Windows", () => {
  function windowsHarness(options: {
    readonly current?: string;
    readonly latest?: string;
    readonly includeWindowsPackage?: boolean;
    readonly tamperExe?: (bytes: Buffer) => Buffer;
    readonly launchError?: string;
    readonly customMiraHome?: boolean;
    readonly missingDesktopExe?: boolean;
    readonly published?: readonly string[];
    readonly macOnlyVersions?: readonly string[];
  } = {}) {
    const {
      current = "0.1.40",
      latest = "0.1.41",
      includeWindowsPackage = true,
    } = options;
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-update-win-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const miraHome = options.customMiraHome
      ? path.join(homeDir, ".mira-dev")
      : path.join(homeDir, ".mira");
    const installDir = path.join(homeDir, "Programs", "Mira");
    const execPath = path.join(installDir, "mira-core.exe");
    fs.mkdirSync(path.join(installDir, "desktop-dist"), { recursive: true });
    fs.writeFileSync(execPath, current);
    if (!options.missingDesktopExe) {
      fs.writeFileSync(path.join(installDir, "mira-desktop.exe"), "desktop");
      fs.writeFileSync(path.join(installDir, "desktop-dist", "index.html"), "<html></html>");
    }

    const releaseDir = path.join(homeDir, "release");
    fs.mkdirSync(releaseDir);
    const macOnlySet = new Set(options.macOnlyVersions ?? []);
    const allVersions = options.published ?? [latest];
    const filesByVersion = new Map<string, Map<string, Buffer<ArrayBufferLike>>>();
    for (const v of allVersions) {
      const vDir = path.join(releaseDir, v);
      fs.mkdirSync(vDir, { recursive: true });
      const zipPath = path.join(vDir, `Mira-v${v}-macos-arm64.zip`);
      fs.writeFileSync(zipPath, `mac-${v}`);
      const hasWin = includeWindowsPackage && !macOnlySet.has(v);
      const exePath = path.join(vDir, `Mira-v${v}-windows-x64.exe`);
      if (hasWin) fs.writeFileSync(exePath, `win-installer-${v}`);
      writeUpdateManifest({
        zipPath,
        version: v,
        commit: COMMIT,
        ...(hasWin ? { windowsExePath: exePath } : {}),
      });
      const map = new Map<string, Buffer<ArrayBufferLike>>(
        fs.readdirSync(vDir).map((f) => [f, fs.readFileSync(path.join(vDir, f))]),
      );
      if (v === latest && hasWin && options.tamperExe) {
        const exeName = `Mira-v${v}-windows-x64.exe`;
        map.set(exeName, options.tamperExe(map.get(exeName)!));
      }
      filesByVersion.set(v, map);
    }

    const kernel = createKernel();
    const config = new LayeredConfigService({ globalConfigPath: path.join(miraHome, "config.yml"), homeDir });
    kernel.services.register("config.layered", config, "core");
    const launched: Array<{ installerPath: string; installDir: string; currentPid: number }> = [];
    let waited = 0;
    const daemon = {
      getStatus: async () => ({ installed: false }),
      waitForRunningTurns: async () => {
        waited += 1;
      },
      cutoverNow: () => {},
    } as unknown as DaemonService;

    const create = (version: string) => {
      const service = new UpdateService(kernel, {
        daemon,
        miraHome,
        homeDir,
        version,
        execPath,
        platform: "win32-x64",
        settleDelayMs: 0,
        windowsInstaller: {
          launch: (opts) => {
            if (options.launchError) throw new Error(options.launchError);
            launched.push(opts);
          },
        },
        fetch: async (url) => {
          if (url === `${RELEASES_URL}/latest`) {
            return new Response(null, { status: 302, headers: { location: `${RELEASES_URL}/tag/v${allVersions[0]}` } });
          }
          if (url === `${RELEASES_URL}.atom`) {
            const entries = allVersions.map(
              (v) => `<entry><link rel="alternate" type="text/html" href="${RELEASES_URL}/tag/v${v}"/></entry>`,
            );
            return new Response(`<feed>${entries.join("")}</feed>`);
          }
          for (const [v, map] of filesByVersion) {
            const prefix = `${RELEASES_URL}/download/v${v}/`;
            if (url.startsWith(prefix)) {
              const file = map.get(url.slice(prefix.length));
              return file ? new Response(new Uint8Array(file)) : new Response("", { status: 404 });
            }
          }
          return new Response("", { status: 404 });
        },
      });
      cleanups.push(() => service.dispose());
      return service;
    };
    return { service: create(current), create, installDir, miraHome, launched, waited: () => waited };
  }

  it("reports supported only for an installed Windows x64 package using default MIRA_HOME", () => {
    expect(windowsHarness().service.getStatus().supported).toBe(true);
    expect(windowsHarness({ customMiraHome: true }).service.getStatus().supported).toBe(false);
    expect(windowsHarness({ missingDesktopExe: true }).service.getStatus().supported).toBe(false);
  });

  it("skips older macOS-only manifests when checking on Windows beta channel", async () => {
    const h = windowsHarness({
      current: "0.1.40",
      latest: "0.1.41",
      published: ["0.1.42", "0.1.41"],
      macOnlyVersions: ["0.1.42"],
    });
    h.service.setChannel("beta");
    expect((await h.service.check()).available).toMatchObject({ version: "0.1.41", downgrade: false });
  });

  it("downloads, verifies SHA-256, launches the silent installer, and settles after restart", async () => {
    const h = windowsHarness();
    const installedStatus = await h.service.install({ wait: true });
    expect(installedStatus).toMatchObject({
      supported: true,
      phase: "restart-required",
      restartMode: "quit",
    });
    expect(h.waited()).toBe(1);
    expect(h.launched).toHaveLength(1);
    const launch = h.launched[0]!;
    expect(launch.installDir).toBe(h.installDir);
    expect(fs.existsSync(launch.installerPath)).toBe(true);
    expect(fs.readFileSync(launch.installerPath, "utf8")).toBe("win-installer-0.1.41");

    const upgraded = h.create("0.1.41");
    upgraded.start();
    await expect.poll(() => fs.existsSync(launch.installerPath)).toBe(false);
    expect(upgraded.getStatus().error).toBeUndefined();
  });

  it("records install-failed and removes installer when the app restarts on the old version", async () => {
    const h = windowsHarness();
    await h.service.install({ wait: true });
    const installerPath = h.launched[0]!.installerPath;
    const old = h.create("0.1.40");
    old.start();
    expect(fs.existsSync(installerPath)).toBe(false);
    expect(old.getStatus().error?.code).toBe("install-failed");
  });

  it("rejects a tampered Windows installer and does not launch it", async () => {
    const h = windowsHarness({ tamperExe: () => Buffer.from("tampered") });
    await expect(h.service.install({ wait: true })).rejects.toMatchObject({ code: "verification-failed" });
    expect(h.launched).toHaveLength(0);
    expect(fs.existsSync(path.join(h.miraHome, "updates", "installer"))).toBe(false);
  });

  it("cleans up pending state if launching the Windows installer throws", async () => {
    const h = windowsHarness({ launchError: "spawn failed" });
    await expect(h.service.install({ wait: true })).rejects.toMatchObject({ code: "install-failed" });
    expect(fs.existsSync(path.join(h.miraHome, "updates", "pending.json"))).toBe(false);
    expect(fs.existsSync(path.join(h.miraHome, "updates", "installer"))).toBe(false);
  });
});
