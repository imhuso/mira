import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  parseMiraConfig,
  serializeMiraConfig,
} from "../src/index.ts";

describe("secretaryWidth configuration & CLI/RPC parity", () => {
  it("round-trips secretaryWidth in MiraConfig while omitting default 560", () => {
    const defaultYaml = serializeMiraConfig({ secretaryWidth: 560 });
    expect(defaultYaml.trim()).toBe("{}");

    const customYaml = serializeMiraConfig({ secretaryWidth: 640 });
    expect(customYaml).toContain("secretaryWidth: 640");

    const parsed = parseMiraConfig(customYaml);
    expect(parsed.secretaryWidth).toBe(640);

    // Clamps out-of-range numeric values
    const clamped = parseMiraConfig("secretaryWidth: 1200\n");
    expect(clamped.secretaryWidth).toBe(920);

    const invalid = parseMiraConfig("secretaryWidth: wide\n");
    expect(invalid.secretaryWidth).toBeUndefined();
  });

  it("supports config.get, config.set, config.unset, and config.explain with config.updated events", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-secretary-width-cfg-"),
    );
    try {
      const configPath = path.join(tmpDir, "config.yml");
      const configStore = new MiraConfigStore(configPath);
      const kernel = createKernel();
      kernel.services.register("mira.config.store", configStore, "test");
      const router = new CoreRpcRouter(kernel);

      const events: Array<{ key?: string; value?: unknown; unset?: boolean }> = [];
      const unsub = router.subscribeEvents((ev) => {
        if (ev.topic === "config.updated") {
          events.push(
            ev.payload as { key?: string; value?: unknown; unset?: boolean },
          );
        }
      });

      const initialRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 1,
        method: "config.get",
        params: { key: "secretaryWidth" },
      });
      expect(initialRes && "result" in initialRes && initialRes.result).toEqual({
        key: "secretaryWidth",
        value: 560,
      });

      const setRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 2,
        method: "config.set",
        params: { key: "secretaryWidth", value: "480" },
      });
      expect(setRes && "result" in setRes && setRes.result).toEqual({
        ok: true,
        key: "secretaryWidth",
        value: 480,
      });

      const afterSetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 3,
        method: "config.get",
        params: { key: "secretaryWidth" },
      });
      expect(
        afterSetRes && "result" in afterSetRes && afterSetRes.result,
      ).toEqual({
        key: "secretaryWidth",
        value: 480,
      });

      const explainRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 4,
        method: "config.explain",
        params: { key: "secretaryWidth" },
      });
      expect(
        explainRes && "result" in explainRes && explainRes.result,
      ).toMatchObject({
        key: "secretaryWidth",
        value: 480,
        source: "global",
      });

      const unsetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 5,
        method: "config.unset",
        params: { key: "secretaryWidth" },
      });
      expect(unsetRes && "result" in unsetRes && unsetRes.result).toMatchObject({
        ok: true,
        key: "secretaryWidth",
        removed: true,
      });

      const invalidRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 6,
        method: "config.set",
        params: { key: "secretaryWidth", value: "not-a-number" },
      });
      expect(invalidRes && "error" in invalidRes).toBe(true);

      expect(events.some((e) => e.key === "secretaryWidth" && e.value === 480)).toBe(true);
      expect(events.some((e) => e.key === "secretaryWidth" && e.unset === true)).toBe(true);
      unsub();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
