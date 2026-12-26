import { describe, expect, it } from "vitest";
import {
  extractDomainLabel,
  extractWebSearchData,
  formatLocalizedSearchAge,
} from "../src/lib/web-search-display.ts";

describe("web-search-display", () => {
  it("extracts structured details.webSearch with domains, monograms, and localized relative ages", () => {
    const data = extractWebSearchData(
      "web_search",
      { query: "Apprise vs shoutrrr vs novu" },
      {
        content: [{ type: "text", text: "1. [Guide](https://www.example.com/guide)" }],
        details: {
          webSearch: {
            query: "Apprise vs shoutrrr vs novu",
            provider: "parallel",
            providerLabel: "Parallel",
            authMode: "keyless",
            sources: [
              {
                title: "Self-Hosted Notification Infrastructure Guide",
                url: "https://www.example.com/guide",
                ageSeconds: 7 * 30 * 86_400,
                snippet:
                  "Key Features | Template engine, subscriber management\nDigest scheduling and routing",
              },
            ],
            notes: ["answered by Parallel"],
          },
        },
      },
      "en",
    );

    expect(data).not.toBeNull();
    expect(data?.providerLabel).toBe("Parallel");
    expect(data?.authMode).toBe("keyless");
    expect(data?.sources).toHaveLength(1);
    expect(data?.sources[0]?.domain).toBe("example.com");
    expect(data?.sources[0]?.monogram).toBe("E");
    expect(data?.sources[0]?.ageLabel).toBe("7mo ago");
    expect(data?.sources[0]?.snippet).toContain("Template engine");
  });

  it("falls back to parsing numbered markdown output when structured details are absent", () => {
    const fallback = extractWebSearchData(
      "web_search",
      { query: "novu notification", provider: "exa" },
      {
        content: [
          {
            type: "text",
            text: [
              "Note: answered by Exa",
              "",
              "1. [Novu Open Source](https://novu.co/docs) (2mo ago)",
              "   Open-source notification infrastructure for developers.",
              "",
              "2. [Apprise Repo](https://github.com/caronc/apprise)",
              "   Push notifications that work with almost every platform.",
            ].join("\n"),
          },
        ],
      },
      "zh-CN",
    );

    expect(fallback).not.toBeNull();
    expect(fallback?.providerLabel).toBe("Exa");
    expect(fallback?.notes).toEqual(["answered by Exa"]);
    expect(fallback?.sources).toHaveLength(2);
    expect(fallback?.sources[0]?.domain).toBe("novu.co");
    expect(fallback?.sources[1]?.domain).toBe("github.com");
    expect(extractDomainLabel("https://www.libhunt.com/compare")).toBe(
      "libhunt.com",
    );
    expect(formatLocalizedSearchAge(3 * 86_400, undefined, "zh-CN")).toBe(
      "3天前",
    );
  });
});
