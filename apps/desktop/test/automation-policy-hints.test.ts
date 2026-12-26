import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { AutomationPolicySection } from "../src/components/automations/AutomationPolicySection.tsx";
import { createBlankFormState } from "../src/components/automations/automation-form-state.ts";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";

const HINT_FIELDS = [
  "overlap",
  "catchUp",
  "timeoutMinutes",
  "maxFailures",
  "maxItemsPerRun",
  "maxActiveSessions",
  "maxRunsPerDay",
  "maxTokensPerRun",
  "maxTokensPerDay",
  "activeWindow",
  "baseline",
] as const;

const SECTION_SOURCES = import.meta.glob<string>(
  "../src/components/automations/AutomationPolicySection.tsx",
  { query: "?raw", import: "default", eager: true },
);
const SECTION_SOURCE =
  SECTION_SOURCES["../src/components/automations/AutomationPolicySection.tsx"] ?? "";

function renderSection(): string {
  const form = { ...createBlankFormState(), sourceId: "github.issues.new" };
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(AutomationPolicySection, { form, patchForm: () => {} }),
    ),
  );
}

function hintAriaLabel(field: string): string {
  return i18n.t("common.fieldHint", { label: i18n.t(`automations.policy.${field}`) });
}

describe("automation policy field hints", () => {
  it("renders one labelled ? hint button per advanced policy field", async () => {
    await ensureLanguageLoaded("zh-CN");
    await i18n.changeLanguage("zh-CN");
    const html = renderSection();
    const text = html.replace(/<[^>]+>/g, "");
    const buttons = html.match(/<button[^>]*aria-label="[^"]*"[^>]*>.*?<\/button>/g) ?? [];

    expect(buttons, "hint button count").toHaveLength(HINT_FIELDS.length);

    for (const field of HINT_FIELDS) {
      const visibleLabel = i18n.t(`automations.policy.${field}`);
      const ariaLabel = hintAriaLabel(field);
      const button = buttons.find((b) => b.includes(`aria-label="${ariaLabel}"`));
      expect(button, `hint button for "${field}" should be labelled "${ariaLabel}"`).toBeDefined();
      expect(button, `hint button for "${field}" should render the ? icon`).toContain("<svg");
      expect(text, `visible label for "${field}" should be rendered next to its hint`).toContain(
        visibleLabel,
      );
    }
  });

  it("pairs every FieldHint label with the matching hints key in the section source", () => {
    expect(SECTION_SOURCE.length, "section source should be loaded").toBeGreaterThan(0);
    const pairRe =
      /label=\{t\("automations\.policy\.([A-Za-z]+)"\)\}\s*content=\{t\("automations\.policy\.hints\.([A-Za-z]+)"\)\}/g;
    const pairs = [...SECTION_SOURCE.matchAll(pairRe)].map((m) => ({
      labelKey: m[1] as string,
      hintKey: m[2] as string,
    }));

    expect(
      pairs,
      "every policy hint should be wired as label/hints of the same field",
    ).toHaveLength(HINT_FIELDS.length);

    for (const { labelKey, hintKey } of pairs) {
      expect(hintKey, `"automations.policy.${labelKey}" is wired to hints.${hintKey}`).toBe(
        labelKey,
      );
    }

    expect(
      new Set(pairs.map((p) => p.labelKey)).size,
      "each field should have exactly one hint",
    ).toBe(HINT_FIELDS.length);
    for (const field of HINT_FIELDS) {
      expect(
        pairs.some((p) => p.labelKey === field),
        `missing hint wiring for "${field}"`,
      ).toBe(true);
    }
  });

  it.each(["zh-CN", "en"])("has non-empty hint copy in %s", async (lng) => {
    await ensureLanguageLoaded(lng as "zh-CN" | "en");
    await i18n.changeLanguage(lng);
    for (const field of HINT_FIELDS) {
      const full = `automations.policy.hints.${field}`;
      const text = i18n.t(full);
      expect(text, full).not.toBe("");
      expect(text, full).not.toBe(full);
    }
    expect(i18n.t("common.fieldHint"), "common.fieldHint").not.toBe("common.fieldHint");
    expect(hintAriaLabel("overlap"), "common.fieldHint should include the field name").toContain(
      i18n.t("automations.policy.overlap"),
    );
  });
});
