import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import { describe, expect, it } from "vitest";
import {
  createModelsCustomPlugin,
  sanitizeCustomMaxOutputTokens,
} from "../src/index.ts";

describe("@mira/plugin-models-custom user model values", () => {
  it("overrides fetched values per field and keeps the rest", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-models-custom-"));
    try {
      const configPath = path.join(dir, "config.yml");
      fs.writeFileSync(
        configPath,
        `models:
  providers:
    - id: gw
      api: openai-completions
      baseUrl: http://gateway.invalid/v1
      models:
        - id: m1
          name: Mine
          contextWindow: 300000
`,
      );
      const kernel = createKernel();
      kernel.services.register("secrets", { get: async () => undefined });
      kernel.registerAll([
        createModelsCustomPlugin({
          configPath,
          fetchImpl: (async () =>
            Response.json({
              data: [{ id: "m1", context_window: 200000, max_output_tokens: 32000 }],
            })) as unknown as typeof fetch,
        }),
      ]);
      await kernel.reconcile();
      const [entry] = kernel.contributions.getEntries<ModelProvider>("model.provider");
      const [model] = await entry!.item.listModels!();
      expect(model).toMatchObject({
        name: "Mine",
        contextWindow: 300000,
        maxOutputTokens: 32000,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("@mira/plugin-models-custom declared output budget clamping", () => {
  it("returns undefined for missing or invalid declarations", () => {
    expect(sanitizeCustomMaxOutputTokens(undefined, 200_000)).toBeUndefined();
    expect(sanitizeCustomMaxOutputTokens(0, 200_000)).toBeUndefined();
    expect(sanitizeCustomMaxOutputTokens(-4_096, 200_000)).toBeUndefined();
    expect(sanitizeCustomMaxOutputTokens(Number.NaN, 200_000)).toBeUndefined();
    expect(sanitizeCustomMaxOutputTokens(Number.POSITIVE_INFINITY, 200_000)).toBeUndefined();
  });

  it("clamps max_output_tokens that the gateway filled with the context window", () => {
    expect(sanitizeCustomMaxOutputTokens(262_000, 262_000)).toBe(65_536);
    expect(sanitizeCustomMaxOutputTokens(1_000_000, 1_000_000)).toBe(65_536);
    expect(sanitizeCustomMaxOutputTokens(4_194_304, 4_194_304)).toBe(65_536);
    expect(sanitizeCustomMaxOutputTokens(1_048_576, 1_048_576)).toBe(65_536);
    // output budget larger than the context window with no matching declaration
    expect(sanitizeCustomMaxOutputTokens(384_000, 1_000_000)).toBe(65_536);
  });

  it("preserves legitimately small or explicitly bounded declarations", () => {
    expect(sanitizeCustomMaxOutputTokens(32_768, 32_768)).toBe(32_768);
    expect(sanitizeCustomMaxOutputTokens(8_192, 8_192)).toBe(8_192);
    expect(sanitizeCustomMaxOutputTokens(16_000, 200_000)).toBe(16_000);
    expect(sanitizeCustomMaxOutputTokens(65_536, 1_048_576)).toBe(65_536);
    expect(sanitizeCustomMaxOutputTokens(128_000, 200_000)).toBe(128_000);
    // no context window declared: only the absolute ceiling applies
    expect(sanitizeCustomMaxOutputTokens(500_000)).toBe(65_536);
    expect(sanitizeCustomMaxOutputTokens(4_096)).toBe(4_096);
  });
});
