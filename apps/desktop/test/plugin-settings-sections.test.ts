import { describe, expect, it } from "vitest";
import {
  PLUGIN_SETTINGS_SECTION_PREFIX,
  resolvePluginSettingsSections,
} from "../src/components/plugins/plugin-settings-sections.tsx";

describe("resolvePluginSettingsSections", () => {
  it("returns empty list when plugin declares no extensionPoints", () => {
    expect(resolvePluginSettingsSections({})).toEqual([]);
    expect(resolvePluginSettingsSections({ extensionPoints: [] })).toEqual([]);
  });

  it("resolves channel section from the channel extension point", () => {
    const sections = resolvePluginSettingsSections({
      extensionPoints: ["channel", "ui.page"],
    });
    expect(sections.map((s) => s.id)).toEqual(["channel"]);
  });

  it("resolves custom settings sections strictly by declared capability keys", () => {
    const sections = resolvePluginSettingsSections({
      extensionPoints: [
        "issue.provider",
        `${PLUGIN_SETTINGS_SECTION_PREFIX}github-app-identity`,
        `${PLUGIN_SETTINGS_SECTION_PREFIX}github-preflight`,
      ],
    });
    expect(sections.map((s) => s.id)).toEqual([
      "github-app-identity",
      "github-preflight",
    ]);
  });

  it("preserves channel, github-app-identity, and github-preflight section order", () => {
    const sections = resolvePluginSettingsSections({
      extensionPoints: [
        `${PLUGIN_SETTINGS_SECTION_PREFIX}github-preflight`,
        `${PLUGIN_SETTINGS_SECTION_PREFIX}github-app-identity`,
        "channel",
      ],
    });
    expect(sections.map((s) => s.id)).toEqual([
      "channel",
      "github-app-identity",
      "github-preflight",
    ]);
  });

  it("ignores unknown settings section capabilities", () => {
    const sections = resolvePluginSettingsSections({
      extensionPoints: [`${PLUGIN_SETTINGS_SECTION_PREFIX}nonexistent`],
    });
    expect(sections).toEqual([]);
  });
});
