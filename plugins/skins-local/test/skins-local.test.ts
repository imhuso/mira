import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  UI_SKIN_CONTRIBUTION_POINT,
  type CommandDefinition,
  type SkinContribution,
} from "@mira/ui-api";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { skinsLocalPlugin } from "../src/index.ts";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-skins-"));
  vi.stubEnv("MIRA_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("creates a skin, reads its images and refuses links that leave the folder", async () => {
  const kernel = createKernel();
  kernel.register(skinsLocalPlugin);
  kernel.setPluginEnabled("skins-local", true);
  await kernel.reconcile();
  const run = (id: string, input: Record<string, unknown> = {}) =>
    kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === id)!
      .handler(input);
  const skins = () => kernel.contributions.getAll<SkinContribution>(UI_SKIN_CONTRIBUTION_POINT);

  await run("skin.create", { id: "test.forest" });
  expect(skins().map((s) => (s.manifest as { id: string }).id)).toEqual(["test.forest"]);
  await expect(run("skin.create", { id: "../escape" })).rejects.toThrow();
  await expect(run("skin.create", { id: "test.forest" })).rejects.toThrow(/already exists/);

  const dir = path.join(home, "skins", "test.forest");
  fs.writeFileSync(path.join(dir, "a.png"), "image");
  fs.writeFileSync(path.join(home, "secret.png"), "secret");
  fs.symlinkSync(path.join(home, "secret.png"), path.join(dir, "link.png"));
  expect(Buffer.from(await skins()[0]!.readAsset("a.png")).toString()).toBe("image");
  expect(() => skins()[0]!.readAsset("link.png")).toThrow(/outside/);

  fs.mkdirSync(path.join(home, "skins", "broken"));
  fs.writeFileSync(path.join(home, "skins", "broken", "skin.json"), '{\n  "schema": 1,\n}');
  expect(await run("skin.reload")).toMatchObject({
    found: 1,
    problems: [{ skin: "broken", problem: expect.stringContaining("line 3, column 1") }],
  });
});

it("copies another skin with its images and never overwrites a folder", async () => {
  const kernel = createKernel();
  kernel.register(skinsLocalPlugin);
  kernel.setPluginEnabled("skins-local", true);
  await kernel.reconcile();
  const create = async (id: string, from: string) =>
    kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === "skin.create")!
      .handler({ id, from });
  const contribute = (id: string, image: string) =>
    kernel.contributions.add<SkinContribution>(
      UI_SKIN_CONTRIBUTION_POINT,
      {
        manifest: {
          schema: 1,
          id,
          name: "Source",
          extends: "sage",
          slots: { "window.background": { light: image } },
        },
        readAsset: () => Buffer.from("pixels"),
      },
      "test",
    );
  contribute("test.source", "art/a.png");
  contribute("test.escaping", "../../a.png");

  await create("test.copy", "test.source");
  const dir = path.join(home, "skins", "test.copy");
  expect(fs.readFileSync(path.join(dir, "art", "a.png"), "utf8")).toBe("pixels");
  expect(JSON.parse(fs.readFileSync(path.join(dir, "skin.json"), "utf8"))).toMatchObject({
    id: "test.copy",
    slots: { "window.background": { light: "art/a.png" } },
  });

  fs.writeFileSync(path.join(dir, "art", "a.png"), "mine");
  await expect(create("test.copy", "test.source")).rejects.toThrow(/already exists/);
  expect(fs.readFileSync(path.join(dir, "art", "a.png"), "utf8")).toBe("mine");
  await expect(create("test.other", "test.missing")).rejects.toThrow(/No skin/);
  await expect(create("test.other", "test.escaping")).rejects.toThrow(/outside/);
  expect(fs.existsSync(path.join(home, "skins", "test.other"))).toBe(false);
});
