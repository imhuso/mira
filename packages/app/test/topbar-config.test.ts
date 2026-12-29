import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  parseMiraConfig,
  serializeMiraConfig,
} from "../src/index.ts";

describe("topbar configuration", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const run of cleanups.splice(0)) run();
  });

  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-topbar-cfg-"));
    const file = path.join(dir, "config.yml");
    const kernel = createKernel();
    kernel.services.register("mira.config.store", new MiraConfigStore(file), "test");
    const router = new CoreRpcRouter(kernel);
    const events: unknown[] = [];
    const unsubscribe = router.subscribeEvents((ev) => {
      if (ev.topic === "config.updated") events.push(ev.payload);
    });
    cleanups.push(unsubscribe, () => fs.rmSync(dir, { recursive: true, force: true }));
    const get = async () =>
      ((await router.dispatch("config.get", { key: "topbar" })) as { value: unknown }).value;
    return { router, events, get, reread: () => new MiraConfigStore(file).read().topbar };
  }

  it("keeps order and unknown ids across a save, and drops only the bad entries", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const layout = { bar: ["b", "plugin:gone"], menu: ["a"] };
    expect(parseMiraConfig(serializeMiraConfig({ topbar: layout })).topbar).toEqual(layout);

    expect(
      parseMiraConfig("topbar:\n  bar: [x, 3, ' y ', x]\n  menu: [y, z]\n").topbar,
    ).toEqual({ bar: ["x", "y"], menu: ["z"] });
    expect(parseMiraConfig("topbar:\n  bar: nope\n  menu: [z]\n").topbar).toEqual({
      bar: [],
      menu: ["z"],
    });
    expect(parseMiraConfig("theme: dark\ntopbar: [x]\n")).toEqual({ theme: "dark" });
  });

  it("is set, announced, persisted and reset through the config commands", async () => {
    const { router, events, get, reread } = setup();
    expect(await get()).toBeNull();

    // The CLI passes JSON as text.
    await router.dispatch("config.set", { key: "topbar", value: '{"bar":["b","a"]}' });
    expect(await get()).toEqual({ bar: ["b", "a"], menu: [] });
    expect(reread()).toEqual({ bar: ["b", "a"], menu: [] });
    expect(events.at(-1)).toMatchObject({ key: "topbar", value: { bar: ["b", "a"], menu: [] } });

    await router.dispatch("config.set", { key: "topbar", value: null });
    expect(await get()).toBeNull();
    expect(events.at(-1)).toMatchObject({ key: "topbar", value: null });

    await router.dispatch("config.set", { key: "topbar", value: { bar: [], menu: ["a"] } });
    await router.dispatch("config.unset", { key: "topbar" });
    expect(await get()).toBeNull();
    expect(reread()).toBeUndefined();
  });

  it.each([["bar"], [42], [["a"]], [{ bar: "a" }], [{ bar: [1] }], [{ left: ["a"] }]])(
    "rejects %j and keeps the saved layout",
    async (value) => {
      const { router, get } = setup();
      const saved = { bar: ["a"], menu: ["b"] };
      await router.dispatch("config.set", { key: "topbar", value: saved });
      await expect(router.dispatch("config.set", { key: "topbar", value })).rejects.toThrow(
        /Invalid topbar/,
      );
      expect(await get()).toEqual(saved);
    },
  );
});
