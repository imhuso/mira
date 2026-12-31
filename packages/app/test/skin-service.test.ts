import { createKernel } from "@mira/kernel";
import { UI_SKIN_CONTRIBUTION_POINT, type SkinContribution } from "@mira/ui-api";
import { describe, expect, it, vi } from "vitest";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";
import { parseSkinManifest, SkinService } from "../src/skin-service.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const base = { schema: 1, id: "test.forest", name: "Forest", extends: "sage" };
const background = (image: string) => ({
  ...base,
  slots: { "window.background": { light: image } },
});

describe("skins over a remote connection", () => {
  it("can be read but not created or reloaded by a paired device", () => {
    const caller = { kind: "remote-chat", deviceId: "d1", scopes: "operate" } as const;
    const allowed = (command: string) => isCommandAllowedForCaller(command, caller, "operate");
    expect(["theme.list", "theme.asset"].map(allowed)).toEqual([true, true]);
    expect(["skin.create", "skin.reload"].map(allowed)).toEqual([false, false]);
  });
});

describe("skin manifest", () => {
  it.each([
    ["an ID without a namespace", { ...base, id: "nord" }],
    ["an unknown base theme", { ...base, extends: "test.other" }],
    ["an unknown field", { ...base, css: "body{}" }],
    ["a status color", { ...base, colors: { light: { danger: "#00ff00" } } }],
    ["CSS in a color", { ...base, colors: { light: { brand: "url(https://x.test)" } } }],
    ["unreadable text", { ...base, colors: { light: { fg: "#eeeeee", bg: "#ffffff" } } }],
    ["a text color without its background", { ...base, colors: { light: { fg: "#000000" } } }],
    ["a parent path", background("../secret.png")],
    ["an absolute path", background("/etc/secret.png")],
    ["a remote image", background("https://x.test/a.png")],
    ["an SVG", background("a.svg")],
  ])("rejects %s", (_name, manifest) => {
    expect(() => parseSkinManifest(manifest)).toThrow(/Invalid skin/);
  });
});

describe("SkinService", () => {
  const add = (
    kernel: ReturnType<typeof createKernel>,
    manifest: unknown,
    bytes: Uint8Array = PNG,
  ) =>
    kernel.contributions.add<SkinContribution>(
      UI_SKIN_CONTRIBUTION_POINT,
      { manifest, readAsset: () => bytes },
      "test",
    );

  it("skips an invalid skin, keeps the others and follows removal", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kernel = createKernel();
    const service = new SkinService(kernel);
    add(kernel, { ...base, id: "bad" });
    const remove = add(kernel, base);
    expect(service.list().map((s) => s.manifest.id)).toEqual(["test.forest"]);
    expect(service.has("test.forest")).toBe(true);
    remove();
    expect(service.has("test.forest")).toBe(false);
    expect(service.has("nord")).toBe(true);
    warn.mockRestore();
  });

  it("says which field and file is wrong and how to fix it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kernel = createKernel();
    const service = new SkinService(kernel);
    // A PNG header that declares 100x50 px.
    const strip = new Uint8Array(24);
    strip.set(PNG);
    new DataView(strip.buffer).setUint32(16, 100);
    new DataView(strip.buffer).setUint32(20, 50);
    const figure = (id: string, frames: number, width = 50) => ({
      ...base,
      id,
      slots: {
        "home.figure": {
          width,
          height: 50,
          states: { idle: { image: "a.png", frames, fps: 8 } },
        },
      },
    });
    add(kernel, figure("test.good", 2), strip);
    add(kernel, figure("test.uneven", 3), strip);
    add(kernel, figure("test.stretched", 2, 80), strip);
    add(kernel, { ...base, id: "test.color", colors: { light: { brand: "green" } } });
    kernel.contributions.add<SkinContribution>(
      UI_SKIN_CONTRIBUTION_POINT,
      {
        manifest: figure("test.missing", 2),
        readAsset: () => {
          throw new Error("ENOENT");
        },
      },
      "test",
    );

    const { checked, problems } = await service.check();
    expect(checked).toBe(5);
    const of = Object.fromEntries(problems.map((p) => [p.skin, p.problem]));
    expect(Object.keys(of).sort()).toEqual([
      "test.color",
      "test.missing",
      "test.stretched",
      "test.uneven",
    ]);
    expect(of["test.uneven"]).toMatch(/home\.figure\.states\.idle.*a\.png.*3 frames/);
    expect(of["test.stretched"]).toMatch(/stretched/);
    expect(of["test.color"]).toMatch(/colors\.light\.brand/);
    expect(of["test.missing"]).toMatch(/cannot read "a\.png"/);
    await expect(service.check("test.none")).rejects.toThrow(/No skin/);
    warn.mockRestore();
  });

  it("lists every mistake of a manifest at once", async () => {
    const kernel = createKernel();
    const service = new SkinService(kernel);
    kernel.contributions.add<SkinContribution>(
      UI_SKIN_CONTRIBUTION_POINT,
      {
        manifest: {
          schema: 1,
          id: "test.many",
          name: "",
          extends: "nope",
          slots: {
            "window.background": { light: "a.gif", dim: 2 },
            "composer.figure": {
              width: 80,
              height: 72,
              states: { idle: { image: "gone.png", frames: 2, fps: 99 } },
            },
          },
        },
        readAsset: () => {
          throw new Error("missing");
        },
      },
      "test",
    );
    const { problems } = await service.check("test.many");
    expect(problems.map((p) => p.problem.split(/[ :]/)[0])).toEqual([
      "name",
      "extends",
      "window.background.light",
      "window.background.dim",
      "composer.figure.states.idle.fps",
      "composer.figure.states.idle.image",
    ]);
  });

  it("allows roaming only for the work states on the message box", () => {
    const manifest = (slot: string, state: string, extra: object) => ({
      schema: 1,
      id: "test.roam",
      name: "Roam",
      extends: "graphite",
      slots: {
        [slot]: {
          width: 80,
          height: 72,
          states: {
            idle: { image: "idle.png", frames: 1, fps: 1 },
            [state]: { image: "a.png", frames: 1, fps: 1, ...extra },
          },
        },
      },
    });
    expect(() =>
      parseSkinManifest(manifest("composer.figure", "editing", { roam: true, facing: "left" })),
    ).not.toThrow();
    expect(() => parseSkinManifest(manifest("composer.figure", "done", { roam: true }))).toThrow(
      /done\.roam only works in composer\.figure/,
    );
    expect(() => parseSkinManifest(manifest("home.figure", "running", { facing: "left" }))).toThrow(
      /home\.figure\.states\.running\.facing only works/,
    );
    expect(() =>
      parseSkinManifest(manifest("composer.figure", "running", { facing: "up" })),
    ).toThrow(/facing must be/);
  });

  it("reports why a source could not read a skin", async () => {
    const kernel = createKernel();
    const service = new SkinService(kernel);
    kernel.contributions.add<SkinContribution>(
      UI_SKIN_CONTRIBUTION_POINT,
      {
        manifest: { id: "test.broken" },
        problem: "skin.json cannot be read: unexpected end",
        readAsset: () => new Uint8Array(),
      },
      "test",
    );
    expect((await service.check("test.broken")).problems).toEqual([
      { skin: "test.broken", problem: "skin.json cannot be read: unexpected end" },
    ]);
  });

  it("serves only declared files that really are images", async () => {
    const kernel = createKernel();
    const service = new SkinService(kernel);
    add(kernel, background("a.png"));
    add(kernel, { ...background("a.png"), id: "test.fake" }, new TextEncoder().encode("<html>"));
    add(kernel, { ...background("a.png"), id: "test.big" }, new Uint8Array(4 * 1024 * 1024 + 1));
    expect((await service.asset("test.forest", "a.png")).dataUrl).toMatch(/^data:image\/png;base64,/);
    await expect(service.asset("test.forest", "b.png")).rejects.toThrow(/not found/);
    await expect(service.asset("test.fake", "a.png")).rejects.toThrow(/not a PNG/);
    await expect(service.asset("test.big", "a.png")).rejects.toThrow(/larger than/);
  });
});
