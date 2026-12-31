import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listConfigKeyMetadata } from "../src/config/index.ts";
import { CoreRpcRouter, MiraConfigStore } from "../src/index.ts";

let tempRoot: string;
let miraHomeDir: string;
let projectDir: string;
let router: CoreRpcRouter;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-test-"));
  miraHomeDir = path.join(tempRoot, "home", ".mira");
  projectDir = path.join(tempRoot, "repo");
  fs.mkdirSync(miraHomeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const kernel = new Kernel();
  kernel.services.register(
    "mira.config.store",
    new MiraConfigStore(path.join(miraHomeDir, "config.yml")),
    "test",
  );
  router = new CoreRpcRouter(kernel);
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

interface Layer {
  readonly layer: string;
  readonly defined: boolean;
  readonly filePath: string;
}

describe("config discoverability", () => {
  it("documents every config key in both languages", () => {
    const keys = listConfigKeyMetadata();
    expect(keys.some((k) => k.key.startsWith("memory."))).toBe(true);
    const undocumented = keys
      .filter((k) => !k.description.zh.trim() || !k.description.en.trim())
      .map((k) => k.key);
    expect(undocumented).toEqual([]);
  });

  it("lists every readable config key, including those outside the unified schema", async () => {
    const snapshot = (await router.dispatch("config.get", {})) as Record<string, unknown>;
    const documented = listConfigKeyMetadata().map((k) => k.key);
    const missing = Object.keys(snapshot).filter(
      (key) =>
        key !== "languageConfigured" &&
        !documented.some((d) => d === key || d === `models.${key}` || d.startsWith(`${key}.`)),
    );
    expect(missing).toEqual([]);
  });

  it("reads the current value of every listed key", async () => {
    const unreadable: string[] = [];
    for (const { key } of listConfigKeyMetadata()) {
      const command = key.startsWith("memory.") ? "config.explain" : "config.get";
      await router.dispatch(command, { key }).catch(() => unreadable.push(key));
    }
    expect(unreadable).toEqual([]);
  });

  it("notification.channel.set switches one channel and leaves the others alone", async () => {
    const read = async () =>
      ((await router.dispatch("config.get", { key: "notifications" })) as {
        value: { enabled: boolean; desktop: boolean; channels: string[] };
      }).value;
    await router.dispatch("config.set", { key: "notifications.channels", value: ["telegram", "weixin"] });
    await router.dispatch("notification.channel.set", { channel: "desktop", enabled: false });
    expect(await read()).toMatchObject({ enabled: true, desktop: false, channels: ["telegram", "weixin"] });
    await router.dispatch("notification.channel.set", { channel: "telegram", enabled: false });
    expect(await read()).toMatchObject({ desktop: false, channels: ["weixin"] });
    await router.dispatch("notification.channel.set", { channel: "desktop", enabled: true });
    expect(await read()).toMatchObject({ desktop: true, channels: ["weixin"] });
    await expect(
      router.dispatch("notification.channel.set", { channel: "nope", enabled: true }),
    ).rejects.toThrow(/Unknown notification channel/);
  });

  it("config.keys filters by prefix and returns meaning, values and the set command", async () => {
    const res = (await router.dispatch("config.keys", { prefix: "team.rigor" })) as {
      keys: Array<{ key: string; description: { zh: string; en: string }; values?: unknown[]; setCommand: string }>;
    };
    expect(res.keys.length).toBeGreaterThan(0);
    expect(res.keys.every((k) => k.key.startsWith("team.rigor"))).toBe(true);
    const rigor = res.keys.find((k) => k.key === "team.rigor.default");
    expect(rigor?.values?.length).toBe(3);
    expect(rigor?.setCommand).toBe("mira config set team.rigor.default <value> --cwd <repo>");
  });

  it("config.explain names a file for every layer, including memory keys", async () => {
    const unified = (await router.dispatch("config.explain", {
      key: "team.guard.forbidRoles",
      cwd: projectDir,
    })) as { layers: Layer[]; description: { zh: string; en: string }; setCommand: string };
    expect(unified.description.en.length).toBeGreaterThan(0);
    expect(unified.layers.map((l) => l.layer)).toEqual(["default", "compat", "global", "project", "local"]);
    for (const layer of unified.layers) expect(layer.filePath.length).toBeGreaterThan(0);
    expect(unified.layers.find((l) => l.layer === "project")?.filePath).toBe(
      path.join(projectDir, ".mira", "config.yml"),
    );

    const memory = (await router.dispatch("config.explain", {
      key: "memory.scoping",
      cwd: projectDir,
    })) as { value: unknown; layers: Layer[]; setCommand: string };
    expect(memory.value).toBe("per-project");
    for (const layer of memory.layers) expect(layer.filePath.length).toBeGreaterThan(0);
    expect(memory.setCommand).toContain("mira memory config set scoping");
  });

  it("config.set with --cwd and no scope writes the local layer outside the repo", async () => {
    const res = (await router.dispatch("config.set", {
      key: "team.guard.forbidRoles",
      value: ["reviewer"],
      cwd: projectDir,
    })) as { scope: string; filePath: string; warnings?: string[] };
    expect(res.scope).toBe("local");
    expect(res.filePath.startsWith(projectDir)).toBe(false);
    expect(res.warnings).toBeUndefined();
    expect(fs.existsSync(path.join(projectDir, ".mira"))).toBe(false);

    const unset = (await router.dispatch("config.unset", {
      key: "team.guard.forbidRoles",
      cwd: projectDir,
    })) as { removed: boolean };
    expect(unset.removed).toBe(true);
  });

  it("keeps global-only keys global when --cwd is given without a scope", async () => {
    const res = (await router.dispatch("config.set", {
      key: "language",
      value: "en",
      cwd: projectDir,
    })) as { scope?: string };
    expect(res.scope ?? "global").toBe("global");
  });

  it("warns that a project-scope write is committed to git", async () => {
    const res = (await router.dispatch("config.set", {
      key: "team.rigor.default",
      value: "self",
      scope: "project",
      cwd: projectDir,
    })) as { scope: string; warnings?: string[] };
    expect(res.scope).toBe("project");
    expect(res.warnings?.[0]).toContain("git");
  });

  it("project.policy.get summarizes reviewer dispatch, merge gate and memory with sources", async () => {
    await router.dispatch("config.set", {
      key: "team.guard.forbidRoles",
      value: ["reviewer"],
      cwd: projectDir,
    });
    const res = (await router.dispatch("project.policy.get", { cwd: projectDir })) as {
      items: Array<{ id: string; value: unknown; source: string; filePath: string; changeCommand: string }>;
      text: string;
    };
    const byId = new Map(res.items.map((item) => [item.id, item]));
    const forbid = byId.get("forbiddenRoles");
    expect(forbid?.value).toEqual(["reviewer"]);
    expect(forbid?.source).toBe("local");
    expect(forbid?.filePath.startsWith(projectDir)).toBe(false);
    expect(byId.get("mergeGatePaths")?.source).toBe("default");
    expect(byId.get("memoryProvider")?.value).toBe("file");
    for (const item of res.items) expect(item.changeCommand.startsWith("mira ")).toBe(true);
    expect(res.text).toContain(projectDir);

    await expect(router.dispatch("project.policy.get", { cwd: "relative/dir" })).rejects.toThrow();
  });

  it("project.policy.get summarizes team.rigor.default across self/standard/strict", async () => {
    const rigorSummary = async (): Promise<string | undefined> => {
      const policy = (await router.dispatch("project.policy.get", { cwd: projectDir })) as PolicyView;
      return policy.items.find((item) => item.id === "teamRigor")?.summary.en;
    };
    const setRigor = (value: string) =>
      router.dispatch("config.set", { key: "team.rigor.default", value, cwd: projectDir });

    expect(await rigorSummary()).toContain("standard: requires qa gate verdict");
    expect(await rigorSummary()).toContain("team.rigor.strict");

    await setRigor("self");
    expect(await rigorSummary()).toContain("self: no mandatory verdict by default");

    await setRigor("strict");
    expect(await rigorSummary()).toContain("strict: requires qa gate and review verdicts before merge");
  });

  it("memory.config.set with --cwd and no scope changes only this project", async () => {
    await router.dispatch("memory.config.set", { key: "retainEveryNTurns", value: 3, cwd: projectDir });
    const policy = (await router.dispatch("project.policy.get", { cwd: projectDir })) as PolicyView;
    const retain = policy.items.find((item) => item.id === "memoryRetainEvery");
    expect(retain?.value).toBe(3);
    expect(retain?.source).toBe("local");
    const status = (await router.dispatch("memory.status", {})) as { config: { retainEveryNTurns: number } };
    expect(status.config.retainEveryNTurns).toBe(0);
  });

  it("project.policy.get states whether merges show an approval card", async () => {
    const approval = async (): Promise<string | undefined> => {
      const policy = (await router.dispatch("project.policy.get", { cwd: projectDir })) as PolicyView;
      return policy.items.find((item) => item.id === "mergeApproval")?.summary.en;
    };
    expect(await approval()).not.toContain("no approval card");
    await router.dispatch("change.gate.policy.set", {
      cwd: projectDir,
      scope: "local",
      policy: { blockedPaths: [], sqlScan: false, blockedLabels: [] },
    });
    expect(await approval()).toContain("no approval card");
  });
});

interface PolicyView {
  readonly items: ReadonlyArray<{ id: string; value: unknown; source: string; summary: { en: string } }>;
}
