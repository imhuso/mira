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
  it("auto-installs a symlink to the bundled core and adds PATH once", () => {
    const s = setup();
    const svc = s.make();
    const status = svc.ensureInstalled();
    expect(fs.readlinkSync(s.link)).toBe(s.core);
    expect(status).toMatchObject({ supported: true, installed: true, pathConfigured: true });
    svc.ensureInstalled();
    const rc = fs.readFileSync(s.rc, "utf8");
    expect(rc.split(CLI_PATH_BLOCK_START)).toHaveLength(2);
  });

  it("links to the stable path when Core runs inside its helper app", () => {
    const s = setup();
    const contents = path.dirname(path.dirname(s.core));
    const real = path.join(contents, "Helpers", "Mira Core.app", "Contents", "MacOS", "mira-core");
    expect(s.make(real).ensureInstalled()).toMatchObject({ supported: true, installed: true });
    expect(fs.readlinkSync(s.link)).toBe(s.core);
  });

  it("does not touch the shell rc when ~/.local/bin is already on PATH", () => {
    const s = setup();
    const svc = new CliShimService({
      configStore: s.configStore,
      execPath: s.core,
      homeDir: s.home,
      envPath: `/usr/bin:${path.join(s.home, ".local", "bin")}`,
      platform: "darwin",
    });
    svc.ensureInstalled();
    expect(fs.existsSync(s.rc)).toBe(false);
  });

  it("repoints a stale link left by a moved app", () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.link), { recursive: true });
    fs.symlinkSync("/Old/Mira.app/Contents/MacOS/mira-core", s.link);
    s.make().ensureInstalled();
    expect(fs.readlinkSync(s.link)).toBe(s.core);
  });

  it("never overwrites a foreign file and reports the conflict", () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.link), { recursive: true });
    fs.writeFileSync(s.link, "#!/bin/sh\necho mine\n");
    const svc = s.make();
    expect(svc.ensureInstalled()).toMatchObject({ installed: false, conflict: s.link });
    expect(() => svc.install()).toThrow(CliShimError);
    expect(fs.readFileSync(s.link, "utf8")).toContain("echo mine");
  });

  it("uninstall removes link and PATH block and stops auto-install; install re-enables", () => {
    const s = setup();
    const svc = s.make();
    svc.ensureInstalled();
    fs.appendFileSync(s.rc, "alias ll='ls -l'\n");
    const after = svc.uninstall();
    expect(fs.existsSync(s.link)).toBe(false);
    expect(fs.readFileSync(s.rc, "utf8")).not.toContain(CLI_PATH_BLOCK_START);
    expect(fs.readFileSync(s.rc, "utf8")).toContain("alias ll");
    expect(after.autoInstall).toBe(false);

    svc.ensureInstalled();
    expect(fs.existsSync(s.link)).toBe(false);

    expect(svc.install()).toMatchObject({ installed: true, autoInstall: true });
    expect(s.configStore.read().cli).toBeUndefined();
  });

  it("does nothing when running from source (not a packaged app)", () => {
    const s = setup({ execPath: "/opt/homebrew/bin/bun" });
    const svc = s.make();
    expect(svc.ensureInstalled()).toMatchObject({ supported: false, installed: false });
    expect(fs.existsSync(s.link)).toBe(false);
    expect(() => svc.install()).toThrow(CliShimError);
  });
});
