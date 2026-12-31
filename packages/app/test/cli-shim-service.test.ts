import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_PATH_BLOCK_START,
  CliShimError,
  CliShimService,
} from "../src/cli-shim-service.ts";
import { MiraConfigStore } from "../src/mira-config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(opts: { envPath?: string; execPath?: string } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cli-shim-"));
  dirs.push(home);
  const appBin = path.join(home, "Applications", "Mira.app", "Contents", "MacOS");
  fs.mkdirSync(appBin, { recursive: true });
  const core = path.join(appBin, "mira-core");
  fs.writeFileSync(core, "");
  const configStore = new MiraConfigStore(path.join(home, ".mira", "config.yml"));
  const make = (execPath = opts.execPath ?? core) =>
    new CliShimService({
      configStore,
      execPath,
      homeDir: home,
      envPath: opts.envPath ?? "/usr/bin:/bin",
      platform: "darwin",
    });
  return {
    home,
    core,
    configStore,
    make,
    link: path.join(home, ".local", "bin", "mira"),
    rc: path.join(home, ".zshrc"),
  };
}

describe("CliShimService", () => {
  it("auto-installs a symlink to the bundled core and adds PATH once", async () => {
    const s = setup();
    const svc = s.make();
    await svc.ensureInstalled();
    expect(fs.readlinkSync(s.link)).toBe(s.core);
    expect(await svc.getStatus()).toMatchObject({
      supported: true,
      installed: true,
      pathConfigured: true,
    });
    await svc.ensureInstalled();
    const rc = fs.readFileSync(s.rc, "utf8");
    expect(rc.split(CLI_PATH_BLOCK_START)).toHaveLength(2);
  });

  it("links to the stable path when Core runs inside its helper app", async () => {
    const s = setup();
    const contents = path.dirname(path.dirname(s.core));
    const real = path.join(contents, "Helpers", "Mira Core.app", "Contents", "MacOS", "mira-core");
    const svc = s.make(real);
    await svc.ensureInstalled();
    expect(await svc.getStatus()).toMatchObject({ supported: true, installed: true });
    expect(fs.readlinkSync(s.link)).toBe(s.core);
  });

  it("does not touch the shell rc when ~/.local/bin is already on PATH", async () => {
    const s = setup();
    const svc = new CliShimService({
      configStore: s.configStore,
      execPath: s.core,
      homeDir: s.home,
      envPath: `/usr/bin:${path.join(s.home, ".local", "bin")}`,
      platform: "darwin",
    });
    await svc.ensureInstalled();
    expect(fs.existsSync(s.rc)).toBe(false);
  });

  it("repoints a stale link left by a moved app", async () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.link), { recursive: true });
    fs.symlinkSync("/Old/Mira.app/Contents/MacOS/mira-core", s.link);
    await s.make().ensureInstalled();
    expect(fs.readlinkSync(s.link)).toBe(s.core);
  });

  it("never overwrites a foreign file and reports the conflict", async () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.link), { recursive: true });
    fs.writeFileSync(s.link, "#!/bin/sh\necho mine\n");
    const svc = s.make();
    await svc.ensureInstalled();
    expect(await svc.getStatus()).toMatchObject({ installed: false, conflict: s.link });
    await expect(svc.install()).rejects.toThrow(CliShimError);
    expect(fs.readFileSync(s.link, "utf8")).toContain("echo mine");
  });

  it("uninstall removes link and PATH block and stops auto-install; install re-enables", async () => {
    const s = setup();
    const svc = s.make();
    await svc.ensureInstalled();
    fs.appendFileSync(s.rc, "alias ll='ls -l'\n");
    const after = await svc.uninstall();
    expect(fs.existsSync(s.link)).toBe(false);
    expect(fs.readFileSync(s.rc, "utf8")).not.toContain(CLI_PATH_BLOCK_START);
    expect(fs.readFileSync(s.rc, "utf8")).toContain("alias ll");
    expect(after.autoInstall).toBe(false);

    await svc.ensureInstalled();
    expect(fs.existsSync(s.link)).toBe(false);

    expect(await svc.install()).toMatchObject({ installed: true, autoInstall: true });
    expect(s.configStore.read().cli).toBeUndefined();
  });

  it("does nothing when running from source (not a packaged app)", async () => {
    const s = setup({ execPath: "/opt/homebrew/bin/bun" });
    const svc = s.make();
    await svc.ensureInstalled();
    expect(await svc.getStatus()).toMatchObject({ supported: false, installed: false });
    expect(fs.existsSync(s.link)).toBe(false);
    await expect(svc.install()).rejects.toThrow(CliShimError);
  });
});

describe("CliShimService on Windows", () => {
  const originalPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = originalPath;
  });

  function setupWindows(options: { packaged?: boolean; otherCommand?: boolean } = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cli-win-"));
    dirs.push(home);
    const bin = path.join(home, "Programs", "Mira", "bin");
    const other = path.join(home, "other");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(other);
    if (options.packaged !== false) fs.writeFileSync(path.join(bin, "mira.cmd"), "");
    if (options.otherCommand) fs.writeFileSync(path.join(other, "mira.exe"), "");
    const userPath = new Set<string>();
    const svc = new CliShimService({
      configStore: new MiraConfigStore(path.join(home, ".mira", "config.yml")),
      execPath: path.join(home, "Programs", "Mira", "mira-core.exe"),
      homeDir: home,
      envPath: other,
      platform: "win32",
      editUserPath: async (operation, dir) => {
        if (operation === "add") userPath.add(dir);
        if (operation === "remove") userPath.delete(dir);
        return userPath.has(dir);
      },
    });
    const ownPath = () => (process.env.PATH ?? "").split(path.delimiter);
    return { bin, other, userPath, svc, ownPath };
  }

  it("adds the packaged command to the user PATH and to commands run by Core", async () => {
    const s = setupWindows();
    await s.svc.ensureInstalled();
    await s.svc.ensureInstalled();
    expect([...s.userPath]).toEqual([s.bin]);
    expect(s.ownPath().filter((dir) => dir === s.bin)).toHaveLength(1);
    expect(s.ownPath().at(-1)).toBe(s.bin);
    expect(await s.svc.getStatus()).toMatchObject({
      supported: true,
      installed: true,
      linkPath: path.join(s.bin, "mira.cmd"),
      pathConfigured: false,
    });
  });

  it("stays uninstalled in terminals but keeps working inside Mira", async () => {
    const s = setupWindows();
    await s.svc.ensureInstalled();
    expect(await s.svc.uninstall()).toMatchObject({ installed: false, autoInstall: false });
    await s.svc.ensureInstalled();
    expect(s.userPath.size).toBe(0);
    expect(s.ownPath()).toContain(s.bin);
    expect(await s.svc.install()).toMatchObject({ installed: true, autoInstall: true });
  });

  it("leaves another program's mira command alone", async () => {
    const s = setupWindows({ otherCommand: true });
    await s.svc.ensureInstalled();
    const conflict = path.join(s.other, "mira.exe");
    expect(s.userPath.size).toBe(0);
    expect(await s.svc.getStatus()).toMatchObject({ installed: false, conflict, linkPath: conflict });
    await expect(s.svc.install()).rejects.toThrow(CliShimError);
  });

  it("does nothing without the packaged command", async () => {
    const s = setupWindows({ packaged: false });
    await s.svc.ensureInstalled();
    expect(s.userPath.size).toBe(0);
    expect(s.ownPath()).not.toContain(s.bin);
    await expect(s.svc.install()).rejects.toThrow(CliShimError);
  });
});
