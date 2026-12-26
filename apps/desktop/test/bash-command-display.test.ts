import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { describeBashCommand, buildCommandIndex } from "../src/lib/bash-command-display.ts";
import en from "../src/locales/en/translation.json";

function lookup(key: string): string | undefined {
  let cur: unknown = en;
  for (const part of `stream.${key.replace(/^stream\./, "")}`.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "string" ? cur : undefined;
}

const t = ((key: string, opts?: Record<string, unknown>) => {
  const raw = lookup(key) ?? key;
  return raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(opts?.[k] ?? ""));
}) as unknown as TFunction;

describe("describeBashCommand", () => {
  it("maps a mira command to its registry title with the key argument", () => {
    expect(describeBashCommand("mira team role get coder --json", t)).toEqual({
      title: "View role config · coder",
      readOnly: true,
    });
  });

  it("drops --session noise and keeps writes prominent", () => {
    expect(
      describeBashCommand("mira config set team.directFix.enabled true --session abc", t),
    ).toEqual({ title: "Change config · team.directFix.enabled", readOnly: false });
  });

  it("falls back to the registry description for commands without a dedicated title", () => {
    const index = buildCommandIndex([{ id: "foo.bar", description: "Do the bar", kind: "query" }]);
    expect(describeBashCommand("mira foo bar", t, index)).toEqual({
      title: "Do the bar",
      readOnly: true,
    });
  });

  it("merges same-kind && chains and shows first +N for mixed chains", () => {
    expect(
      describeBashCommand(
        "mira team role get coder --json && mira team role get qa --json && mira team role get ops",
        t,
      )?.title,
    ).toBe("View role config (3)");
    expect(
      describeBashCommand("mira team role get coder && mira team guard status", t)?.title,
    ).toBe("View role config · coder +1 more");
  });

  it("describes gh issue view", () => {
    expect(describeBashCommand("gh issue view 571 --json title", t)).toEqual({
      title: "View issue #571",
      readOnly: true,
    });
  });

  it("marks git push as a write", () => {
    expect(describeBashCommand("git push origin feat/x", t)).toEqual({
      title: "Push · feat/x",
      readOnly: false,
    });
  });

  it("returns null for unknown commands", () => {
    expect(describeBashCommand("bun run check", t)).toBeNull();
    expect(describeBashCommand("ls -la && cat foo", t)).toBeNull();
  });
});
