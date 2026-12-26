import { describe, expect, it } from "vitest";
import {
  buildRedirectPrefixSuggestions,
  extractPatternProviderId,
  matchDirectModelRedirect,
} from "../src/components/models/model-redirect-match.ts";
import type {
  DesktopModelEntry,
  DesktopModelHealthEntry,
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
    expect(hit?.targets).toMatchObject([
      {
        ref: "antigravity/gemini-4-neon",
        name: "Gemini 4 Neon",
        qualifier: "Antigravity",
        channel: { id: "antigravity", label: "Antigravity" },
        state: "available",
        inUse: true,
      },
    ]);

    expect(
      matchDirectModelRedirect(
        "magpie/disabled/x",
        [{ from: "magpie/disabled/*", to: "antigravity/*", enabled: false }],
        entries,
        providers,
      ),
    ).toBeNull();
  });

  it("marks the first usable target of a rule with several targets", () => {
    const rules: DesktopModelRedirectRule[] = [
      { from: "magpie/native-agy/*", to: ["ultra/*", "antigravity/*"] },
    ];
    const ultra: DesktopModelEntry = {
      ...entries[2]!,
      provider: "ultra",
      ref: "ultra/gemini-4-neon",
    };
    const target = (
      list: readonly DesktopModelEntry[],
      health: readonly DesktopModelHealthEntry[] = [],
    ) =>
      matchDirectModelRedirect("magpie/native-agy/gemini-4-neon", rules, list, providers, health)
        ?.targets.find((t) => t.inUse)?.ref;

    expect(target([...entries, ultra])).toBe("ultra/gemini-4-neon");
    expect(target(entries)).toBe("antigravity/gemini-4-neon");
    expect(target([...entries, { ...ultra, disabled: true }])).toBe("antigravity/gemini-4-neon");
    expect(
      target([...entries, ultra], [
        {
          key: `${ultra.provider}/${ultra.id}`,
          scope: "model",
          provider: "ultra",
          modelId: "gemini-4-neon",
          kind: "quota-exhausted",
          state: "cooling",
          reason: "quota",
          since: 0,
          consecutiveFailures: 1,
        },
      ]),
    ).toBe("antigravity/gemini-4-neon");
    expect(target([])).toBeUndefined();
  });

  describe("chain", () => {
    const from = "magpie/native-agy/gemini-4-neon";
    const ultra: DesktopModelEntry = {
      ...entries[2]!,
      provider: "ultra",
      ref: "ultra/gemini-4-neon",
      providerLabel: "Google AI Ultra",
    };
    const all = [...entries, ultra];
    const rule: DesktopModelRedirectRule = {
      from: "magpie/native-agy/*",
      to: ["ultra/*", "antigravity/*"],
    };
    const cooling: DesktopModelHealthEntry = {
      key: "ultra",
      scope: "provider",
      provider: "ultra",
      kind: "rate-limit",
      state: "cooling",
      reason: "429",
      since: 0,
      consecutiveFailures: 1,
    };
    const match = (
      list: readonly DesktopModelEntry[] = all,
      health: readonly DesktopModelHealthEntry[] = [],
      rules: readonly DesktopModelRedirectRule[] = [rule],
    ) => matchDirectModelRedirect(from, rules, list, providers, health)!;

    it("keeps rule order and tells same-named targets apart by channel", () => {
      expect(match().targets.map((t) => [t.name, t.qualifier, t.inUse])).toEqual([
        ["Gemini 4 Neon", "Google AI Ultra", true],
        ["Gemini 4 Neon", "Antigravity", false],
      ]);
    });

    it("keeps a cooling first target in the chain and marks the second as in use", () => {
      expect(match(all, [cooling]).targets.map((t) => [t.state, t.inUse])).toEqual([
        ["cooling", false],
        ["available", true],
      ]);
      // Half-open without a running probe is usable again.
      expect(match(all, [{ ...cooling, state: "half-open" }]).targets[0]?.inUse).toBe(true);
      expect(
        match(all, [{ ...cooling, state: "half-open", probing: true }]).targets[0]?.inUse,
      ).toBe(false);
    });

    it("reports disabled, unavailable and missing targets", () => {
      const state = (list: readonly DesktopModelEntry[]) => match(list).targets[0]?.state;
      expect(state([...entries, { ...ultra, disabled: true }])).toBe("disabled");
      expect(state([...entries, { ...ultra, available: false }])).toBe("unavailable");
      expect(state(entries)).toBe("missing");
    });

    it("falls back to the source only when the rule allows it", () => {
      const missing = { from: rule.from, to: ["gone/*"] };
      expect(match(all, [], [missing]).source.inUse).toBe(true);
      expect(
        match(all, [], [{ ...missing, fallbackOnUnavailable: false }]).source.inUse,
      ).toBe(false);
      expect(match().source.inUse).toBe(false);
    });

    it("omits the channel for unique names and uses the ref when the channel is the same", () => {
      const other = { ...ultra, id: "other", ref: "ultra/other", name: "Other" };
      expect(
        match([...all, other], [], [{ from, to: "ultra/other" }]).targets[0]?.qualifier,
      ).toBeUndefined();
      const renamed = { ...entries[2]!, id: "group/gemini-4-neon", provider: "magpie", ref: "magpie/group/gemini-4-neon", name: "Neon Group" };
      expect(
        match([...all, renamed], [], [{ from, to: renamed.ref }]).targets[0]?.qualifier,
      ).toBeUndefined();
      const twin = { ...ultra, id: "preview/gemini-4-neon", ref: "ultra/preview/gemini-4-neon" };
      expect(
        match([...all, twin], [], [{ from, to: [ultra.ref, twin.ref] }]).targets.map(
          (t) => t.qualifier,
        ),
      ).toEqual([ultra.ref, twin.ref]);
    });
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
