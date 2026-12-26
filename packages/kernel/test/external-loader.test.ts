import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKernel, loadExternalPlugins } from "../src/index.ts";

describe("External plugin loader", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ext-plugins-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads valid external plugins, isolates broken ones, and disables cleanly", async () => {
    // 1. Valid external plugin using mira-plugin.json
    const goodDir = path.join(tmpDir, "hello-ext");
    fs.mkdirSync(goodDir);
    fs.writeFileSync(
      path.join(goodDir, "mira-plugin.json"),
      JSON.stringify({ entry: "./index.mjs" }),
    );
    fs.writeFileSync(
      path.join(goodDir, "index.mjs"),
      `export default {
        id: "ext.hello",
        name: "Hello External",
        api: "^1",
        apply(ctx) {
          ctx.contribute("ui.panel", {
            id: "ext.hello.panel",
            slot: "ui.panel",
            title: "Hello Panel",
            order: 10,
          });
        },
      };`,
    );

    // 2. Broken syntax plugin (must be isolated, not crash loader)
    const brokenDir = path.join(tmpDir, "broken-ext");
    fs.mkdirSync(brokenDir);
    fs.writeFileSync(
      path.join(brokenDir, "package.json"),
      JSON.stringify({ name: "broken-ext", mira: { entry: "./entry.mjs" } }),
    );
    fs.writeFileSync(path.join(brokenDir, "entry.mjs"), "export default {{{;");

    // 3. Throwing apply() plugin (must be isolated by kernel reconcile)
    const throwDir = path.join(tmpDir, "throw-ext");
    fs.mkdirSync(throwDir);
    fs.writeFileSync(
      path.join(throwDir, "index.mjs"),
      `export default {
        id: "ext.throw",
        api: "^1",
        apply() {
          throw new Error("deliberate plugin failure");
        },
      };`,
    );

    const res = await loadExternalPlugins([tmpDir]);
    expect(res.plugins.map((p) => p.id).sort()).toEqual([
      "ext.hello",
      "ext.throw",
    ]);
    expect(res.plugins.every((p) => p.builtin === false)).toBe(true);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]?.dir).toBe(brokenDir);

    const kernel = createKernel();
    kernel.registerAll(res.plugins);
    await kernel.reconcile();

    // Non-builtin external plugins are disabled by default until explicitly enabled.
    expect(kernel.getPluginRecord("ext.hello")?.enabled).toBe(false);
    expect(kernel.getPluginRecord("ext.hello")?.state).toBe("off");
    expect(kernel.getPluginRecord("ext.throw")?.enabled).toBe(false);
    expect(kernel.getPluginRecord("ext.throw")?.state).toBe("off");
    expect(kernel.contributions.getAll("ui.panel")).toHaveLength(0);

    // Explicitly enabling them activates healthy plugins and isolates failing ones.
    kernel.setPluginEnabled("ext.hello", true);
    kernel.setPluginEnabled("ext.throw", true);
    await kernel.reconcile();

    expect(kernel.getPluginRecord("ext.hello")?.state).toBe("active");
    expect(kernel.getPluginRecord("ext.throw")?.state).toBe("failed");
    expect(kernel.contributions.getAll("ui.panel")).toHaveLength(1);

    // Disabling ext.hello withdraws its UI slot contribution cleanly
    kernel.setPluginEnabled("ext.hello", false);
    await kernel.reconcile();
    expect(kernel.getPluginRecord("ext.hello")?.state).toBe("disposed");
    expect(kernel.contributions.getAll("ui.panel")).toHaveLength(0);

    await kernel.dispose();
  });
});
