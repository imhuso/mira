import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_CODE_FONTS,
  BUILTIN_UI_FONTS,
  CoreRpcRouter,
  MiraConfigStore,
  parseMiraConfig,
  serializeMiraConfig,
} from "../src/index.ts";

describe("Font configuration & CLI/RPC parity", () => {
  it("round-trips fontFamily and codeFontFamily in MiraConfig while omitting defaults and rejecting unsafe values", () => {
    const emptyYaml = serializeMiraConfig({
      fontFamily: "system",
      codeFontFamily: "system",
    });
    expect(emptyYaml.trim()).toBe("{}");

    const customYaml = serializeMiraConfig({
      fontFamily: "LXGW WenKai",
      codeFontFamily: "jetbrains-mono",
    });
    expect(customYaml).toContain("fontFamily: LXGW WenKai");
    expect(customYaml).toContain("codeFontFamily: jetbrains-mono");

    const parsed = parseMiraConfig(customYaml);
    expect(parsed.fontFamily).toBe("LXGW WenKai");
    expect(parsed.codeFontFamily).toBe("jetbrains-mono");

    const presetCase = parseMiraConfig(
      "fontFamily: SERIF\ncodeFontFamily: Fira-Code\n",
    );
    expect(presetCase.fontFamily).toBe("serif");
    expect(presetCase.codeFontFamily).toBe("fira-code");

    const invalid = parseMiraConfig(
      'fontFamily: "Bad; color: red"\ncodeFontFamily: "Evil{}"\n',
    );
    expect(invalid.fontFamily).toBeUndefined();
    expect(invalid.codeFontFamily).toBeUndefined();
  });

  it("exposes font.list, font.get, font.set, and config.get/set with config.updated events", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-font-test-"));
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
        method: "font.list",
      });
      expect(listRes && "result" in listRes && listRes.result).toHaveLength(
        BUILTIN_UI_FONTS.length + BUILTIN_CODE_FONTS.length,
      );

      const setRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 2,
        method: "font.set",
        params: {
          fontFamily: "LXGW WenKai",
          codeFontFamily: "fira-code",
        },
      });
      expect(setRes && "result" in setRes && setRes.result).toEqual({
        ok: true,
        fontFamily: "LXGW WenKai",
        codeFontFamily: "fira-code",
      });

      const getRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 3,
        method: "font.get",
      });
      expect(getRes && "result" in getRes && getRes.result).toEqual({
        fontFamily: "LXGW WenKai",
        codeFontFamily: "fira-code",
      });

      const cfgGetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 4,
        method: "config.get",
        params: { key: "fontFamily" },
      });
      expect(cfgGetRes && "result" in cfgGetRes && cfgGetRes.result).toEqual({
        key: "fontFamily",
        value: "LXGW WenKai",
      });

      const cfgSetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 5,
        method: "config.set",
        params: { key: "fontFamily", value: "serif" },
      });
      expect(cfgSetRes && "result" in cfgSetRes && cfgSetRes.result).toEqual({
        ok: true,
        key: "fontFamily",
        value: "serif",
      });

      const resetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 6,
        method: "config.set",
        params: { key: "codeFontFamily", value: "" },
      });
      expect(resetRes && "result" in resetRes && resetRes.result).toEqual({
        ok: true,
        key: "codeFontFamily",
        value: "system",
      });

      unsub();
      expect(events).toEqual([
        { ok: true, key: "fontFamily", value: "LXGW WenKai" },
        { ok: true, key: "codeFontFamily", value: "fira-code" },
        { ok: true, key: "fontFamily", value: "serif" },
        { ok: true, key: "codeFontFamily", value: "system" },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
