import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_PROMPT_TEMPLATES,
  BUILTIN_ROLE_SPECS,
  PROMPT_TEMPLATE_IDS,
} from "../src/index.ts";
import { appendPeerReviewFixGuidance } from "../src/role-registry.ts";

const CJK_RE = /\p{Script=Han}/u;
const APP_SRC_DIR = path.resolve(import.meta.dirname, "../src");

function stripFrontmatter(markdown: string): string {
  const trimmed = markdown.trimStart();
  if (!trimmed.startsWith("---")) return trimmed;
  const endIdx = trimmed.indexOf("\n---", 3);
  if (endIdx < 0) return trimmed;
  return trimmed.slice(endIdx + "\n---".length).trim();
}

function collectBuiltinSkillFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectBuiltinSkillFiles(full));
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      files.push(full);
    }
  }
  return files;
}

describe("Built-in prompt language layering guard", () => {
  it("keeps all built-in role bodies single-source English (user-visible labels/descriptions excluded)", () => {
    for (const role of BUILTIN_ROLE_SPECS) {
      expect(
        role.body.trim().length,
        `built-in role "${role.name}" must have a non-empty English body`,
      ).toBeGreaterThan(0);
      expect(
        CJK_RE.test(role.body),
        `built-in role "${role.name}" body must be English-only`,
      ).toBe(false);
      expect(
        "bodies" in role,
        `built-in role "${role.name}" must not maintain localized bodies`,
      ).toBe(false);
    }

    const fixGuidance = appendPeerReviewFixGuidance("Review assigned diff.");
    expect(fixGuidance).toContain("/fix");
    expect(CJK_RE.test(fixGuidance)).toBe(false);
  });

  it("keeps all built-in prompt template defaults single-source English", () => {
    for (const id of PROMPT_TEMPLATE_IDS) {
      const def = BUILTIN_PROMPT_TEMPLATES[id];
      expect(def, `missing prompt template "${id}"`).toBeDefined();
      expect(
        def.defaultContent.trim().length,
        `built-in prompt template "${id}" must be non-empty`,
      ).toBeGreaterThan(0);
      expect(
        CJK_RE.test(def.defaultContent),
        `built-in prompt template "${id}" defaultContent must be English-only`,
      ).toBe(false);
      expect(
        "localized" in def,
        `built-in prompt template "${id}" must not carry bilingual localized map`,
      ).toBe(false);
    }
  });

  it("keeps all built-in skill bodies single-source English (frontmatter description excluded)", () => {
    const skillFiles = collectBuiltinSkillFiles(
      path.join(APP_SRC_DIR, "builtin-skills"),
    );
    expect(skillFiles.length).toBeGreaterThan(0);
    for (const filePath of skillFiles) {
      const raw = fs.readFileSync(filePath, "utf8");
      const body = stripFrontmatter(raw);
      expect(
        body.length,
        `built-in skill ${filePath} must have a non-empty body`,
      ).toBeGreaterThan(0);
      expect(
        CJK_RE.test(body),
        `built-in skill ${filePath} model-visible body must be English-only`,
      ).toBe(false);
    }
  });

  it("never tells agents to run `mira team|session` CLI commands themselves", () => {
    // A CLI call carries no session context, so agent-run `mira team ...` reads the wrong state
    // (e.g. `rigor check` falls back to the main checkout's level). Lines may still name such a
    // command only to forbid it or to mark it as a user-only operation.
    const CLI_RE = /\bmira (?:team|session) [a-z]/;
    const ALLOWED_RE = /\b(?:never|do not|user-only)\b|用户专属/i;
    const sources: Array<{ readonly label: string; readonly text: string }> = [
      ...BUILTIN_ROLE_SPECS.map((role) => ({ label: `role ${role.name}`, text: role.body })),
      ...PROMPT_TEMPLATE_IDS.map((id) => ({
        label: `prompt template ${id}`,
        text: BUILTIN_PROMPT_TEMPLATES[id].defaultContent,
      })),
      ...collectBuiltinSkillFiles(path.join(APP_SRC_DIR, "builtin-skills")).map((filePath) => ({
        label: `skill ${path.relative(APP_SRC_DIR, filePath)}`,
        text: stripFrontmatter(fs.readFileSync(filePath, "utf8")),
      })),
    ];
    const offenders = sources.flatMap(({ label, text }) =>
      text
        .split("\n")
        .filter((line) => CLI_RE.test(line) && !ALLOWED_RE.test(line))
        .map((line) => `${label}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
    for (const { label, text } of sources) {
      expect(text, `${label} must not point agents at the rigor CLI`).not.toMatch(
        /\bmira team rigor\b/,
      );
    }
  });

  it("forbids language-branched built-in prompt bodies in role-registry and prompt-registry", () => {
    const roleRegistrySrc = fs.readFileSync(
      path.join(APP_SRC_DIR, "role-registry.ts"),
      "utf8",
    );
    expect(roleRegistrySrc).not.toMatch(/PEER_REVIEW_FIX_GUIDANCE_ZH/);
    expect(roleRegistrySrc).not.toMatch(/\bbodies\s*\?:/);
    expect(roleRegistrySrc).not.toMatch(/lang\s*===\s*["']zh["']/);

    const promptRegistrySrc = fs.readFileSync(
      path.join(APP_SRC_DIR, "config/prompt-registry.ts"),
      "utf8",
    );
    expect(promptRegistrySrc).not.toMatch(/defineBilingualTemplate/);
    expect(promptRegistrySrc).not.toMatch(/\blocalized\s*:/);
  });
});
