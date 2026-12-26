import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_COLOR_THEMES,
  CoreRpcRouter,
  MiraConfigStore,
  parseMiraConfig,
  serializeMiraConfig,
} from "../src/index.ts";

describe("Theme configuration & CLI/RPC parity", () => {
  it("round-trips theme and colorTheme in MiraConfig while omitting defaults", () => {
    const emptyYaml = serializeMiraConfig({
      theme: "system",
      colorTheme: "graphite",
    });
    expect(emptyYaml.trim()).toBe("{}");

    const customYaml = serializeMiraConfig({
      theme: "dark",
      colorTheme: "paper",
    });
    expect(customYaml).toContain("theme: dark");
    expect(customYaml).toContain("colorTheme: paper");

    const parsed = parseMiraConfig(customYaml);
    expect(parsed.theme).toBe("dark");
    expect(parsed.colorTheme).toBe("paper");

    const invalid = parseMiraConfig("theme: neon\ncolorTheme: rainbow\n");
    expect(invalid.theme).toBeUndefined();
    expect(invalid.colorTheme).toBeUndefined();
  });

  it("exposes theme.list, theme.get, theme.set, and config.get/set with config.updated events", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-theme-test-"));
    try {
      const configPath = path.join(tmpDir, "config.yml");
      const configStore = new MiraConfigStore(configPath);
      const kernel = createKernel();
      kernel.services.register("mira.config.store", configStore, "test");
      const router = new CoreRpcRouter(kernel);

      const events: Array<{ key?: string; value?: unknown }> = [];
      const unsub = router.subscribeEvents((ev) => {
        if (ev.topic === "config.updated") {
          events.push(ev.payload as { key?: string; value?: unknown });
        }
      });

      const listRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 1,
        method: "theme.list",
      });
      expect(listRes && "result" in listRes && listRes.result).toHaveLength(
        BUILTIN_COLOR_THEMES.length,
      );

      const setRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 2,
        method: "theme.set",
        params: { colorTheme: "nord", mode: "dark" },
      });
      expect(setRes && "result" in setRes && setRes.result).toEqual({
        ok: true,
        colorTheme: "nord",
        mode: "dark",
      });

      const getRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 3,
        method: "theme.get",
      });
      expect(getRes && "result" in getRes && getRes.result).toEqual({
        colorTheme: "nord",
        mode: "dark",
      });

      const cfgRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 4,
        method: "config.get",
        params: { key: "colorTheme" },
      });
      expect(cfgRes && "result" in cfgRes && cfgRes.result).toEqual({
        key: "colorTheme",
        value: "nord",
      });

      const cfgSetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 5,
        method: "config.set",
        params: { key: "colorTheme", value: "mint" },
      });
      expect(cfgSetRes && "result" in cfgSetRes && cfgSetRes.result).toEqual({
        ok: true,
        key: "colorTheme",
        value: "mint",
      });

      unsub();
      expect(events).toEqual([
        { ok: true, key: "colorTheme", value: "nord" },
        { ok: true, key: "theme", value: "dark" },
        { ok: true, key: "colorTheme", value: "mint" },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes config.yml atomically and preserves theme/colorTheme across unrelated updates and restarts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-theme-atomic-"));
    try {
      const configPath = path.join(tmpDir, "config.yml");
      const store = new MiraConfigStore(configPath);
      store.update((cur) => ({
        ...cur,
        theme: "light",
        colorTheme: "nord",
      }));

      // Perform multiple updates to unrelated keys
      store.update((cur) => ({
        ...cur,
        fontSize: "compact",
      }));
      store.update((cur) => ({
        ...cur,
        models: {
          ...cur.models,
          recentModels: ["openai/gpt-5", "anthropic/claude-opus-4"],
        },
      }));

      // Ensure no leftover atomic temp files remain in directory
      const files = fs.readdirSync(tmpDir);
      expect(files).toEqual(["config.yml"]);

      // Simulate restart with a fresh MiraConfigStore instance
      const restartedStore = new MiraConfigStore(configPath);
      const reloaded = restartedStore.read();
      expect(reloaded.theme).toBe("light");
      expect(reloaded.colorTheme).toBe("nord");
      expect(reloaded.fontSize).toBe("compact");
      expect(reloaded.models?.recentModels).toEqual([
        "openai/gpt-5",
        "anthropic/claude-opus-4",
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
