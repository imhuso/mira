import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  REMOTE_PREFERENCE_CONFIG_KEYS,
} from "../src/index.ts";

type RpcRes = { result?: unknown; error?: { code: number; message: string } } | undefined;

async function withRouter(
  fn: (ctx: {
    call: (method: string, params: Record<string, unknown>, caller?: unknown) => Promise<RpcRes>;
    events: Array<{ key?: string; value?: unknown; unset?: boolean }>;
    configPath: string;
  }) => Promise<void>,
): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-model-pref-cfg-"));
  try {
    const configPath = path.join(tmpDir, "config.yml");
    const kernel = createKernel();
    kernel.services.register("mira.config.store", new MiraConfigStore(configPath), "test");
    const router = new CoreRpcRouter(kernel);
    const events: Array<{ key?: string; value?: unknown; unset?: boolean }> = [];
    const unsub = router.subscribeEvents((ev) => {
      if (ev.topic === "config.updated") {
        events.push(ev.payload as { key?: string; value?: unknown });
      }
    });
    let id = 0;
    const call = async (method: string, params: Record<string, unknown>, caller?: unknown) =>
      (await router.handleRaw(
        { jsonrpc: "2.0", id: ++id, method, params },
        // biome-ignore lint/suspicious/noExplicitAny: test caller shape
        caller as any,
      )) as RpcRes;
    try {
      await fn({ call, events, configPath });
    } finally {
      unsub();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const remoteOperate = {
  kind: "remote" as const,
  deviceId: "dev_test1",
  platform: "ios" as const,
  scopes: "operate" as const,
};

describe("defaultModel / stars Core config keys", () => {
  it("exposes defaults in the config.get snapshot and per key, including models.* aliases", async () => {
    await withRouter(async ({ call }) => {
      const snap = (await call("config.get", {}))?.result as Record<string, unknown>;
      expect(snap.defaultModel).toBeNull();
      expect(snap.stars).toEqual([]);
      expect((await call("config.get", { key: "models.defaultModel" }))?.result).toEqual({
        key: "models.defaultModel",
        value: null,
      });
      expect((await call("config.get", { key: "models.stars" }))?.result).toEqual({
        key: "models.stars",
        value: [],
      });
    });
  });

  it("sets, explains and unsets defaultModel with config.updated events", async () => {
    await withRouter(async ({ call, events, configPath }) => {
      const set = await call("config.set", {
        key: "defaultModel",
        value: " magpie/devin/swe-2-1 ",
      });
      expect(set?.result).toEqual({ ok: true, key: "defaultModel", value: "magpie/devin/swe-2-1" });
      expect((await call("config.get", { key: "defaultModel" }))?.result).toEqual({
        key: "defaultModel",
        value: "magpie/devin/swe-2-1",
      });
      expect(fs.readFileSync(configPath, "utf8")).toContain("defaultModel: magpie/devin/swe-2-1");
      expect((await call("config.explain", { key: "defaultModel" }))?.result).toMatchObject({
        key: "defaultModel",
        value: "magpie/devin/swe-2-1",
        source: "global",
      });
      expect(
        events.some((e) => e.key === "defaultModel" && e.value === "magpie/devin/swe-2-1"),
      ).toBe(true);

      const unset = await call("config.unset", { key: "models.defaultModel" });
      expect(unset?.result).toMatchObject({ ok: true, key: "defaultModel", removed: true });
      expect((await call("config.get", { key: "defaultModel" }))?.result).toEqual({
        key: "defaultModel",
        value: null,
      });
      expect(events.some((e) => e.key === "defaultModel" && e.unset === true)).toBe(true);

      await call("config.set", { key: "defaultModel", value: "openai/gpt-5" });
      const cleared = await call("config.set", { key: "defaultModel", value: "" });
      expect(cleared?.result).toEqual({ ok: true, key: "defaultModel", value: null });
    });
  });

  it("rejects malformed defaultModel values", async () => {
    await withRouter(async ({ call }) => {
      for (const value of ["gpt-5", "a b/c", "/x", "x/", 42]) {
        const res = await call("config.set", { key: "defaultModel", value });
        expect(res?.error?.code).toBe(-32602);
      }
    });
  });

  it("sets stars from array, JSON or CSV, dedupes, and unsets", async () => {
    await withRouter(async ({ call, events }) => {
      const arr = await call("config.set", {
        key: "stars",
        value: ["openai/gpt-5", " magpie/devin/swe-2-1", "openai/gpt-5", ""],
      });
      expect(arr?.result).toEqual({
        ok: true,
        key: "stars",
        value: ["openai/gpt-5", "magpie/devin/swe-2-1"],
      });
      expect(
        events.some(
          (e) => e.key === "stars" && Array.isArray(e.value) && e.value.length === 2,
        ),
      ).toBe(true);

      const json = await call("config.set", { key: "models.stars", value: '["a/b","a/b"]' });
      expect(json?.result).toEqual({ ok: true, key: "stars", value: ["a/b"] });

      const csv = await call("config.set", { key: "stars", value: "a/b, c/d,a/b" });
      expect(csv?.result).toEqual({ ok: true, key: "stars", value: ["a/b", "c/d"] });
      expect((await call("config.get", { key: "stars" }))?.result).toEqual({
        key: "stars",
        value: ["a/b", "c/d"],
      });

      expect((await call("config.explain", { key: "stars" }))?.result).toMatchObject({
        value: ["a/b", "c/d"],
        source: "global",
      });

      const unset = await call("config.unset", { key: "stars" });
      expect(unset?.result).toMatchObject({ ok: true, key: "stars", removed: true });
      expect((await call("config.get", { key: "stars" }))?.result).toEqual({
        key: "stars",
        value: [],
      });

      for (const value of [42, "nope", ["a/b", 1], "[not json"]) {
        const bad = await call("config.set", { key: "stars", value });
        expect(bad?.error?.code).toBe(-32602);
      }
    });
  });

  it("lets a remote operate caller write defaultModel / stars but not non-preference keys", async () => {
    for (const key of ["defaultModel", "models.defaultModel", "stars", "models.stars"]) {
      expect(REMOTE_PREFERENCE_CONFIG_KEYS.has(key)).toBe(true);
    }
    await withRouter(async ({ call }) => {
      const dm = await call(
        "config.set",
        { key: "defaultModel", value: "openai/gpt-5" },
        remoteOperate,
      );
      expect(dm?.result).toEqual({ ok: true, key: "defaultModel", value: "openai/gpt-5" });
      const st = await call("config.set", { key: "stars", value: ["openai/gpt-5"] }, remoteOperate);
      expect(st?.result).toEqual({ ok: true, key: "stars", value: ["openai/gpt-5"] });
      const un = await call("config.unset", { key: "stars" }, remoteOperate);
      expect(un?.result).toMatchObject({ ok: true, key: "stars" });

      const denied = await call(
        "config.set",
        { key: "permissionMode", value: "turbo" },
        remoteOperate,
      );
      expect(denied?.error?.code).toBe(-32043);
    });
  });
});
