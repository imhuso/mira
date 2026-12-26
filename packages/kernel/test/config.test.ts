import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CURRENT_PLUGINS_SCHEMA_VERSION,
  createKernel,
  definePlugin,
  exportSettingsJsonSchema,
  migratePluginsConfigOnStartup,
  parsePluginsYaml,
  serializePluginsYaml,
  synthesizePluginConfig,
  type KernelLogger,
} from "../src/index.ts";

describe("Kernel config & schema", () => {
  it("falls back invalid fields to schema defaults while preserving valid fields", () => {
    const warns: string[] = [];
    const logger: KernelLogger = {
      warn(msg) {
        warns.push(msg);
      },
      error() {},
    };

    const schema = z.object({
      maxRetries: z.number().int().min(0).max(10).default(3),
      mode: z.enum(["fast", "thorough"]).default("fast"),
      enabledFlag: z.boolean().default(true),
    });

    // maxRetries is invalid (>10), mode is valid, enabledFlag is invalid type
    const result = synthesizePluginConfig(
      schema,
      {
        maxRetries: 999,
        mode: "thorough",
        enabledFlag: "not-a-boolean",
      },
      logger,
      "demo",
    );

    expect(result).toEqual({
      maxRetries: 3,
      mode: "thorough",
      enabledFlag: true,
    });
    expect(warns.length).toBe(2);
  });

  it("applies synthesized fallback config inside plugin apply(ctx)", async () => {
    const warns: string[] = [];
    const logger: KernelLogger = {
      warn(msg) {
        warns.push(msg);
      },
      error() {},
    };

    const schema = z.object({
      timeoutMs: z.number().positive().default(250),
      label: z.string().default("default-label"),
    });

    let observed: { timeoutMs: number; label: string } | undefined;

    const plugin = definePlugin({
      id: "configured",
      api: "^1",
      builtin: true,
      settings: schema,
      apply(ctx) {
        observed = ctx.config;
      },
    });

    const kernel = createKernel({
      logger,
      pluginsConfig: {
        preset: "all",
        plugins: [
          {
            id: "configured",
            config: {
              timeoutMs: -50, // invalid -> fallback to 250
              label: "custom", // valid -> preserved
            },
          },
        ],
      },
    });

    kernel.register(plugin);
    await kernel.reconcile();

    expect(observed).toEqual({ timeoutMs: 250, label: "custom" });
    expect(warns.length).toBeGreaterThan(0);
  });

  it("exports JSON Schema from Zod v4 settings via z.toJSONSchema", () => {
    const schema = z.object({
      retries: z.number().int().default(2),
      verbose: z.boolean().default(false),
    });

    const jsonSchema = exportSettingsJsonSchema(schema);
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.properties).toBeDefined();

    const kernel = createKernel();
    kernel.register(
      definePlugin({
        id: "schema-plugin",
        api: "^1",
        settings: schema,
        apply() {},
      }),
    );
    const fromKernel = kernel.getSettingsJsonSchema("schema-plugin");
    expect(fromKernel?.type).toBe("object");
  });

  it("parses and serializes plugins.yml keeping only user-modified entries", () => {
    const yamlText = serializePluginsYaml({
      preset: "essentials",
      plugins: [
        { id: "team", enabled: true, config: { maxAgents: 4 } },
        { id: "unchanged" },
        { id: "empty-cfg", config: {} },
      ],
    });

    const parsed = parsePluginsYaml(yamlText);
    expect(parsed).toEqual({
      preset: "essentials",
      plugins: [{ id: "team", enabled: true, config: { maxAgents: 4 } }],
    });
  });

  it("handles YAML syntax errors and partially invalid plugins.yml without wiping valid entries", () => {
    const warns: string[] = [];
    const logger: KernelLogger = {
      warn(msg) {
        warns.push(msg);
      },
      error() {},
    };

    // Malformed YAML returns {} with warning instead of throwing.
    expect(parsePluginsYaml("preset: [unclosed", logger)).toEqual({});
    expect(warns.length).toBeGreaterThan(0);

    warns.length = 0;
    // One invalid preset and one invalid plugin entry; valid entry must survive!
    const partial = parsePluginsYaml(
      `
preset: invalid-preset
plugins:
  - id: good-plugin
    enabled: false
    config:
      retries: 5
  - id: ""
    enabled: true
  - id: partial-plugin
    enabled: "not-a-bool"
    config:
      keepMe: true
`,
      logger,
    );
    expect(partial.preset).toBeUndefined();
    expect(partial.plugins).toEqual([
      { id: "good-plugin", enabled: false, config: { retries: 5 } },
      { id: "partial-plugin", config: { keepMe: true } },
    ]);
    expect(warns.length).toBeGreaterThanOrEqual(3);
  });

  it("recovers nested object and wrapped schema fields individually", () => {
    const warns: string[] = [];
    const logger: KernelLogger = {
      warn(msg) {
        warns.push(msg);
      },
      error() {},
    };

    const schema = z
      .object({
        nested: z
          .object({
            a: z.number().default(1),
            b: z.string().default("ok"),
          })
          .default({ a: 1, b: "ok" }),
        flag: z.boolean().default(false),
      })
      .default({ nested: { a: 1, b: "ok" }, flag: false });

    const result = synthesizePluginConfig(
      schema,
      {
        nested: { a: "bad-number", b: "kept" },
        flag: true,
      },
      logger,
      "nested-plugin",
    );

    expect(result).toEqual({
      nested: { a: 1, b: "kept" },
      flag: true,
    });
    expect(warns.length).toBe(1);
  });

  it("distinguishes fresh installs from existing installs during plugins.yml v2 and v3 migrations", () => {
    const legacyV1Ids = ["sample-tool", "models-magpie", "sample-report", "memory-hindsight", "push-apns"];
    const legacyV2Ids = ["telegram", "weixin", "secretary"];

    // 1. Fresh install: stamps schemaVersion=3 without enabling optional plugins.
    const fresh = migratePluginsConfigOnStartup({
      existing: undefined,
      isExistingInstall: false,
      legacyDefaultEnabledIds: legacyV1Ids,
      legacyV2DefaultEnabledIds: legacyV2Ids,
    });
    expect(fresh.changed).toBe(true);
    expect(fresh.config).toEqual({ schemaVersion: CURRENT_PLUGINS_SCHEMA_VERSION });
    expect(CURRENT_PLUGINS_SCHEMA_VERSION).toBe(3);
    expect(parsePluginsYaml(serializePluginsYaml(fresh.config))).toEqual(fresh.config);

    // Second startup on already-migrated fresh install is a no-op.
    const freshSecond = migratePluginsConfigOnStartup({
      existing: fresh.config,
      isExistingInstall: true,
      legacyDefaultEnabledIds: legacyV1Ids,
      legacyV2DefaultEnabledIds: legacyV2Ids,
    });
    expect(freshSecond.changed).toBe(false);
    expect(freshSecond.config).toEqual(fresh.config);

    // 2. Existing pre-v2 install: runs both v1->v2 and v2->v3 steps while respecting explicit false and config.
    const upgradedFromV1 = migratePluginsConfigOnStartup({
      existing: {
        preset: "all",
        plugins: [
          { id: "push-apns", enabled: false },
          { id: "models-magpie", config: { baseUrl: "http://127.0.0.1:3425/v1" } },
          { id: "weixin", enabled: false },
          { id: "telegram", config: { pollIntervalMs: 5000 } },
        ],
      },
      isExistingInstall: true,
      legacyDefaultEnabledIds: legacyV1Ids,
      legacyV2DefaultEnabledIds: legacyV2Ids,
    });
    expect(upgradedFromV1.changed).toBe(true);
    expect(upgradedFromV1.config.schemaVersion).toBe(CURRENT_PLUGINS_SCHEMA_VERSION);
    const byIdV1 = new Map((upgradedFromV1.config.plugins ?? []).map((p) => [p.id, p]));
    expect(byIdV1.get("push-apns")?.enabled).toBe(false);
    expect(byIdV1.get("models-magpie")).toEqual({
      id: "models-magpie",
      enabled: true,
      config: { baseUrl: "http://127.0.0.1:3425/v1" },
    });
    expect(byIdV1.get("sample-tool")?.enabled).toBe(true);
    expect(byIdV1.get("sample-report")?.enabled).toBe(true);
    expect(byIdV1.get("memory-hindsight")?.enabled).toBe(true);
    expect(byIdV1.get("telegram")).toEqual({
      id: "telegram",
      enabled: true,
      config: { pollIntervalMs: 5000 },
    });
    expect(byIdV1.get("weixin")?.enabled).toBe(false);
    expect(byIdV1.get("secretary")?.enabled).toBe(true);

    // 3. Existing v2 install: applies only v2->v3 IDs, preserves explicit false and config, skips v1 IDs.
    const upgradedFromV2 = migratePluginsConfigOnStartup({
      existing: {
        schemaVersion: 2,
        plugins: [
          { id: "telegram", enabled: false, config: { allowedUsers: ["u1"] } },
          { id: "weixin", config: { mode: "qr" } },
        ],
      },
      isExistingInstall: true,
      legacyDefaultEnabledIds: legacyV1Ids,
      legacyV2DefaultEnabledIds: legacyV2Ids,
    });
    expect(upgradedFromV2.changed).toBe(true);
    expect(upgradedFromV2.config.schemaVersion).toBe(3);
    const byIdV2 = new Map((upgradedFromV2.config.plugins ?? []).map((p) => [p.id, p]));
    expect(byIdV2.get("telegram")).toEqual({
      id: "telegram",
      enabled: false,
      config: { allowedUsers: ["u1"] },
    });
    expect(byIdV2.get("weixin")).toEqual({
      id: "weixin",
      enabled: true,
      config: { mode: "qr" },
    });
    expect(byIdV2.get("secretary")?.enabled).toBe(true);
    expect(byIdV2.has("sample-tool")).toBe(false);
    expect(byIdV2.has("models-magpie")).toBe(false);

    // 4. Existing install under preset=essentials does not auto-enable non-essential plugins.
    const essentialsUpgrade = migratePluginsConfigOnStartup({
      existing: { schemaVersion: 2, preset: "essentials" },
      isExistingInstall: true,
      legacyDefaultEnabledIds: legacyV1Ids,
      legacyV2DefaultEnabledIds: legacyV2Ids,
    });
    expect(essentialsUpgrade.changed).toBe(true);
    expect(essentialsUpgrade.config).toEqual({
      schemaVersion: CURRENT_PLUGINS_SCHEMA_VERSION,
      preset: "essentials",
    });
  });
});
