import { describe, expect, it } from "vitest";
import { formatTokenCount } from "../src/index.ts";

describe("formatTokenCount locale formatting", () => {
  it("preserves default Chinese 万/亿 formatting when locale is omitted", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(9_999)).toBe("9999");
    expect(formatTokenCount(10_000)).toBe("1万");
    expect(formatTokenCount(128_000)).toBe("12.8万");
    expect(formatTokenCount(1_048_576)).toBe("105万");
    expect(formatTokenCount(200_000_000)).toBe("2亿");
  });

  it("uses Chinese 万/亿 formatting for zh locales", () => {
    expect(formatTokenCount(128_000, "zh-CN")).toBe("12.8万");
    expect(formatTokenCount(200_000, { locale: "zh-TW" })).toBe("20万");
  });

  it("uses K/M/B compact units for English and non-Chinese locales", () => {
    expect(formatTokenCount(0, "en")).toBe("0");
    expect(formatTokenCount(950, "en")).toBe("950");
    expect(formatTokenCount(1_000, "en")).toBe("1K");
    expect(formatTokenCount(128_000, "en")).toBe("128K");
    expect(formatTokenCount(200_000, "en-US")).toBe("200K");
    expect(formatTokenCount(1_000_000, "en")).toBe("1M");
    expect(formatTokenCount(1_048_576, "en-US")).toBe("1.05M");
    expect(formatTokenCount(2_500_000_000, { locale: "en" })).toBe("2.5B");
  });
});
