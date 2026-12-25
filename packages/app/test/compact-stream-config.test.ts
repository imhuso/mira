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

describe("compactStream configuration & CLI/RPC parity", () => {
  it("round-trips compactStream in MiraConfig while omitting default true", () => {
    const defaultYaml = serializeMiraConfig({ compactStream: true });
    expect(defaultYaml.trim()).toBe("{}");

    const detailedYaml = serializeMiraConfig({ compactStream: false });
    expect(detailedYaml).toContain("compactStream: false");

    const parsed = parseMiraConfig(detailedYaml);
    expect(parsed.compactStream).toBe(false);

    const invalid = parseMiraConfig("compactStream: maybe\n");
    expect(invalid.compactStream).toBeUndefined();
  });

  it("supports config.get, config.set, config.unset, and config.explain with config.updated events", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-compact-stream-cfg-"),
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
        params: { key: "compactStream" },
      });
      expect(initialRes && "result" in initialRes && initialRes.result).toEqual(
        {
          key: "compactStream",
          value: true,
        },
      );

      const setDetailedRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 2,
        method: "config.set",
        params: { key: "compactStream", value: "false" },
      });
      expect(
        setDetailedRes && "result" in setDetailedRes && setDetailedRes.result,
      ).toEqual({
        ok: true,
        key: "compactStream",
        value: false,
      });

      const afterSetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 3,
        method: "config.get",
        params: { key: "compactStream" },
      });
      expect(
        afterSetRes && "result" in afterSetRes && afterSetRes.result,
      ).toEqual({
        key: "compactStream",
        value: false,
      });

      const explainRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 4,
        method: "config.explain",
        params: { key: "compactStream" },
      });
      expect(
        explainRes && "result" in explainRes && explainRes.result,
      ).toMatchObject({
        key: "compactStream",
        value: false,
        source: "global",
      });

      const unsetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 5,
        method: "config.unset",
        params: { key: "compactStream" },
      });
      expect(unsetRes && "result" in unsetRes && unsetRes.result).toMatchObject(
        {
          ok: true,
          key: "compactStream",
          removed: true,
        },
      );

      const afterUnsetRes = await router.handleRaw({
        jsonrpc: "2.0",
        id: 6,
        method: "config.get",
        params: { key: "compactStream" },
      });
      expect(
        afterUnsetRes && "result" in afterUnsetRes && afterUnsetRes.result,
      ).toEqual({
        key: "compactStream",
        value: true,
      });

      expect(
        events.some((e) => e.key === "compactStream" && e.value === false),
      ).toBe(true);
      unsub();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
