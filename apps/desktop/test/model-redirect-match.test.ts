import { describe, expect, it } from "vitest";
import {
  buildRedirectPrefixSuggestions,
  extractPatternProviderId,
  matchDirectModelRedirect,
} from "../src/components/models/model-redirect-match.ts";
import type {
  DesktopModelEntry,
  DesktopModelRedirectRule,
  DesktopProviderView,
} from "../src/store/session/types.ts";

describe("desktop model-redirect-match helpers", () => {
  const providers: DesktopProviderView[] = [
    {
      id: "magpie",
      label: "Magpie Gateway",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:3425/v1",
      source: "plugin",
      sourceLabel: "Magpie",
      ownerPluginId: "models-magpie",
      readOnly: false,
      enabled: true,
      hasApiKey: false,
      accountSignIn: false,
      status: "ok",
      stale: false,
      modelCount: 3,
    },
    {
      id: "antigravity",
      label: "Antigravity",
      api: "antigravity-acp",
      baseUrl: "",
      source: "runtime",
      sourceLabel: "Antigravity",
      ownerPluginId: "runtime-agy",
      readOnly: true,
      enabled: true,
      hasApiKey: false,
      accountSignIn: true,
      status: "ok",
      stale: false,
      modelCount: 2,
    },
  ];

  const entries: DesktopModelEntry[] = [
    {
      id: "native-agy/gemini-4-neon",
      name: "Gemini 4 Neon",
      provider: "magpie",
      ref: "magpie/native-agy/gemini-4-neon",
      providerLabel: "Magpie Gateway",
      source: "plugin",
      available: true,
    },
    {
      id: "group/team-coder-pro",
      name: "Team Coder Pro",
      provider: "magpie",
      ref: "magpie/group/team-coder-pro",
      providerLabel: "Magpie Gateway",
      source: "plugin",
      available: true,
    },
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      provider: "antigravity",
      ref: "antigravity/gemini-4-neon",
      providerLabel: "Antigravity",
      source: "runtime",
      available: true,
    },
  ];

  it("matches exact > longest prefix wildcard and resolves friendly target display", () => {
    const rules: DesktopModelRedirectRule[] = [
      { from: "magpie/*", to: "fallback/*" },
      { from: "magpie/native-agy/*", to: "antigravity/*" },
      { from: "magpie/disabled/*", to: "antigravity/*", enabled: false },
    ];

    const hit = matchDirectModelRedirect(
      "magpie/native-agy/gemini-4-neon",
      rules,
      entries,
      providers,
    );
    expect(hit).not.toBeNull();
    expect(hit?.target).toBe("antigravity/gemini-4-neon");
    expect(hit?.targetProviderId).toBe("antigravity");
    expect(hit?.targetProviderLabel).toBe("Antigravity");
    expect(hit?.targetDisplayLabel).toBe("Gemini 4 Neon");

    expect(
      matchDirectModelRedirect(
        "magpie/disabled/x",
        [{ from: "magpie/disabled/*", to: "antigravity/*", enabled: false }],
        entries,
        providers,
      ),
    ).toBeNull();
  });

  it("extracts pattern provider prefix and builds smart wildcard suggestions", () => {
    expect(extractPatternProviderId("magpie/native-agy/*")).toBe("magpie");
    expect(extractPatternProviderId("antigravity/*")).toBe("antigravity");
    expect(extractPatternProviderId("bare")).toBeUndefined();

    const suggestions = buildRedirectPrefixSuggestions(providers, entries);
    expect(suggestions.fromSuggestions).toContain("magpie/native-agy/*");
    expect(suggestions.fromSuggestions).toContain("magpie/*");
    expect(suggestions.fromSuggestions).not.toContain("magpie/group/*");
    expect(suggestions.toSuggestions).toContain("antigravity/*");
    expect(suggestions.toSuggestions).toContain("magpie/*");
  });
});
