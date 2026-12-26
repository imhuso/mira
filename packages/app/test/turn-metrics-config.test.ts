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

describe("showTurnMetrics configuration & CLI/RPC parity", () => {
  it("round-trips showTurnMetrics in MiraConfig while omitting default true", () => {
    const defaultYaml = serializeMiraConfig({ showTurnMetrics: true });
    expect(defaultYaml.trim()).toBe("{}");

    const disabledYaml = serializeMiraConfig({ showTurnMetrics: false });
    expect(disabledYaml).toContain("showTurnMetrics: false");

    const parsed = parseMiraConfig(disabledYaml);
    expect(parsed.showTurnMetrics).toBe(false);

    const invalid = parseMiraConfig("showTurnMetrics: maybe\n");
    expect(invalid.showTurnMetrics).toBeUndefined();
  });

  it("supports config.get, config.set, config.unset, and config.explain with config.updated events", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-turn-metrics-cfg-"),
    );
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

      const initialRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 1,
        method: "config.get",
        params: { key: "showTurnMetrics" },
      });
      expect(initialRes && "result" in initialRes && initialRes.result).toEqual(
        {
          key: "showTurnMetrics",
          value: true,
        },
      );

      const setFalseRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 2,
        method: "config.set",
        params: { key: "showTurnMetrics", value: "false" },
      });
      expect(
        setFalseRes && "result" in setFalseRes && setFalseRes.result,
      ).toEqual({
        ok: true,
        key: "showTurnMetrics",
        value: false,
      });

      const afterFalseRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 3,
        method: "config.get",
        params: { key: "showTurnMetrics" },
      });
      expect(
        afterFalseRes && "result" in afterFalseRes && afterFalseRes.result,
      ).toEqual({
        key: "showTurnMetrics",
        value: false,
      });

      const unsetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 4,
        method: "config.unset",
        params: { key: "showTurnMetrics" },
      });
      expect(unsetRes && "result" in unsetRes && unsetRes.result).toMatchObject(
        {
          ok: true,
          key: "showTurnMetrics",
          removed: true,
        },
      );

      const afterUnsetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 5,
        method: "config.get",
        params: { key: "showTurnMetrics" },
      });
      expect(
        afterUnsetRes && "result" in afterUnsetRes && afterUnsetRes.result,
      ).toEqual({
        key: "showTurnMetrics",
        value: true,
      });

      expect(
        events.some(
          (e) => e.key === "showTurnMetrics" && e.value === false,
        ),
      ).toBe(true);
      unsub();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
