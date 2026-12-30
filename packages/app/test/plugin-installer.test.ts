import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createKernel, loadExternalPlugins } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseGitSource, PluginInstaller } from "../src/plugin-installer.ts";

let tmp: string;
let pluginsDir: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-installer-")));
  pluginsDir = path.join(tmp, "plugins");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writePlugin(root: string, dir: string, id: string, version: string): void {
  const target = path.join(root, dir);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "mira-plugin.json"), '{"entry":"./index.mjs"}');
  fs.writeFileSync(
    path.join(target, "index.mjs"),
    `export default { id: "${id}", version: "${version}", api: "^1", apply() {} };`,
  );
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "pipe",
  });
}

function commitAll(repo: string): void {
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "x");
}

function createRepo(): { repo: string; url: string } {
  const repo = path.join(tmp, "repo");
  writePlugin(repo, "alpha", "alpha", "1.0.0");
  writePlugin(repo, "beta", "beta", "1.0.0");
  git(repo, "init", "-q");
  commitAll(repo);
  return { repo, url: pathToFileURL(repo).href };
}

describe("parseGitSource", () => {
  it("recognizes GitHub shorthand and git URLs, and rejects option-like input", () => {
    expect(parseGitSource("acme/plugins/alpha")).toEqual({
      url: "https://github.com/acme/plugins.git",
      subdir: "alpha",
    });
    expect(parseGitSource("git@github.com:acme/plugins.git")).toEqual({
      url: "git@github.com:acme/plugins.git",
    });
    expect(parseGitSource("--upload-pack=evil/x")).toBeUndefined();
    expect(parseGitSource("ext::sh -c id")).toBeUndefined();
    expect(parseGitSource("alpha")).toBeUndefined();
  });
});

describe("PluginInstaller", () => {
  it("installs a local directory disabled, reloads it on update and keeps the source on removal", async () => {
    const kernel = createKernel();
    const installer = new PluginInstaller(kernel, pluginsDir);
    writePlugin(tmp, "src", "alpha", "1.0.0");

    expect(await installer.add(path.join(tmp, "src"))).toMatchObject({ id: "alpha", source: "path" });
    expect(kernel.getPluginRecord("alpha")).toMatchObject({ builtin: false, enabled: false });
    expect((await loadExternalPlugins([pluginsDir])).plugins.map((p) => p.id)).toEqual(["alpha"]);
    await expect(installer.add(path.join(tmp, "src"))).rejects.toMatchObject({
      code: "PLUGIN_ALREADY_INSTALLED",
    });

    writePlugin(tmp, "src", "alpha", "1.1.0");
    expect((await installer.update("alpha")).updated).toMatchObject([{ version: "1.1.0" }]);

    expect(installer.origins(kernel.listPlugins()).get("alpha")).toEqual({
      source: "local",
      dir: path.join(tmp, "src"),
      managed: true,
    });

    kernel.setPluginEnabled("alpha", true);
    await installer.remove("alpha");
    expect(kernel.getPluginRecord("alpha")).toBeUndefined();
    expect(fs.existsSync(path.join(tmp, "src", "index.mjs"))).toBe(true);
    await installer.add(path.join(tmp, "src"));
    expect(kernel.getPluginRecord("alpha")?.enabled).toBe(true);
  });

  it("refuses to shadow a bundled plugin", async () => {
    const kernel = createKernel();
    kernel.register({ id: "alpha", builtin: true, api: "^1", apply() {} });
    writePlugin(tmp, "src", "alpha", "1.0.0");
    await expect(
      new PluginInstaller(kernel, pluginsDir).add(path.join(tmp, "src")),
    ).rejects.toMatchObject({ code: "PLUGIN_ALREADY_INSTALLED" });
    expect(fs.existsSync(path.join(pluginsDir, "alpha"))).toBe(false);
  });

  it("lists available plugins and leaves no checkout behind when none was chosen", async () => {
    const { url } = createRepo();
    const installer = new PluginInstaller(createKernel(), pluginsDir);
    await expect(installer.add(url)).rejects.toMatchObject({
      code: "PLUGIN_ENTRY_NOT_FOUND",
      data: { available: ["alpha", "beta"] },
    });
    await expect(installer.add(url, "../../..")).rejects.toMatchObject({
      code: "PLUGIN_SOURCE_INVALID",
    });
    expect(fs.readdirSync(path.join(pluginsDir, ".sources"))).toEqual([]);
  });

  it("shares one checkout per repository and removes it with the last plugin", async () => {
    const { repo, url } = createRepo();
    const kernel = createKernel();
    const installer = new PluginInstaller(kernel, pluginsDir);
    await installer.add(url, "alpha");
    await installer.add(url, "beta");
    const sources = path.join(pluginsDir, ".sources");
    expect(fs.readdirSync(sources)).toHaveLength(1);

    writePlugin(repo, "alpha", "alpha", "2.0.0");
    commitAll(repo);
    const result = await installer.update();
    expect(result.errors).toEqual([]);
    expect(kernel.getPluginRecord("alpha")?.version).toBe("2.0.0");

    await installer.remove("alpha");
    expect(fs.readdirSync(sources)).toHaveLength(1);
    await installer.remove("beta");
    expect(fs.readdirSync(sources)).toEqual([]);
  });

  it("reports the repository of downloaded plugins without credentials, and unmanaged folders", async () => {
    const kernel = createKernel();
    const installer = new PluginInstaller(kernel, pluginsDir);
    const { url } = createRepo();
    const { dir } = await installer.add(url, "alpha");
    const checkout = path.dirname(dir);
    git(checkout, "remote", "set-url", "origin", "https://user:secret@example.com/acme/plugins.git");
    writePlugin(pluginsDir, "by-hand", "by-hand", "1.0.0");
    const { plugins } = await loadExternalPlugins([pluginsDir]);

    const origins = installer.origins(plugins);
    expect(origins.get("alpha")).toEqual({
      source: "git",
      dir,
      repository: "https://example.com/acme/plugins",
      managed: true,
    });
    expect(origins.get("by-hand")).toMatchObject({ source: "local", managed: false });
  });

  it("restores the previous checkout when an update does not load", async () => {
    const { repo, url } = createRepo();
    const kernel = createKernel();
    const installer = new PluginInstaller(kernel, pluginsDir);
    const { dir } = await installer.add(url, "alpha");
    fs.writeFileSync(path.join(repo, "alpha", "index.mjs"), "export default {");
    commitAll(repo);

    const result = await installer.update("alpha");
    expect(result.updated).toEqual([]);
    expect(result.errors.map((e) => e.id)).toEqual(["alpha"]);
    expect(kernel.getPluginRecord("alpha")?.version).toBe("1.0.0");
    expect(fs.readFileSync(path.join(dir, "index.mjs"), "utf8")).toContain("1.0.0");
  });
});
