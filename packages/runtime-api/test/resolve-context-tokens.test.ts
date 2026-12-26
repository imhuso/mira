import { describe, expect, it } from "vitest";
import { resolveContextTokens, type TokenUsage } from "../src/index.ts";

const ISSUE_1063_USAGE: TokenUsage = {
  inputTokens: 695_136,
  outputTokens: 129_197,
  cacheReadTokens: 28_894_144,
  cacheWriteTokens: 0,
  reasoningTokens: 45_675,
  contextTokens: 82_593,
};

describe("resolveContextTokens", () => {
  it("uses finite contextTokens when present regardless of includeOutput", () => {
    expect(resolveContextTokens(ISSUE_1063_USAGE)).toBe(82_593);
    expect(resolveContextTokens(ISSUE_1063_USAGE, { includeOutput: true })).toBe(82_593);
  });

  it("clamps negative contextTokens to 0 and returns 0 when contextTokens is 0", () => {
    expect(
      resolveContextTokens({
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 300,
        contextTokens: -50,
      }),
    ).toBe(0);
    expect(
      resolveContextTokens(
        {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 300,
          contextTokens: 0,
        },
        { includeOutput: true },
      ),
    ).toBe(0);
  });

  it("falls back to caller sum when contextTokens is missing, NaN, or non-finite", () => {
    const base: TokenUsage = {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 400,
    };
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const usage: TokenUsage = { ...base, ...(bad !== undefined ? { contextTokens: bad } : {}) };
      expect(resolveContextTokens(usage)).toBe(4_400);
      expect(resolveContextTokens(usage, { includeOutput: false })).toBe(4_400);
      expect(resolveContextTokens(usage, { includeOutput: true })).toBe(4_600);
    }
  });
});
