import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PROMPT_TEMPLATES,
  PROMPT_TEMPLATE_IDS,
  PromptTemplateRegistry,
  buildCoreToolPolicy,
  renderPromptTemplate,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PromptTemplateRegistry single-source English defaults & user overrides", () => {
  it("provides a non-empty English-only defaultContent for every built-in prompt template", () => {
    const cjkRe = /\p{Script=Han}/u;
    for (const id of PROMPT_TEMPLATE_IDS) {
      const def = BUILTIN_PROMPT_TEMPLATES[id];
      expect(def, `missing template definition for ${id}`).toBeDefined();
      expect(def.defaultContent.trim().length, `empty defaultContent for ${id}`).toBeGreaterThan(0);
      expect(
        cjkRe.test(def.defaultContent),
        `built-in defaultContent of ${id} must be English-only`,
      ).toBe(false);
    }
  });

  it("uses English built-in default regardless of UI language while still honoring user <id>.<lang>.md and <id>.md overrides", () => {
    const home = makeTempDir("mira-prompts-home-");
    const repo = makeTempDir("mira-prompts-repo-");
    let uiLang: "zh-CN" | "en" = "zh-CN";

    const registry = new PromptTemplateRegistry({
      miraHomeDir: home,
      getLanguage: () => uiLang,
    });

    // Built-in stays single-source English even when UI language is zh-CN
    const zhDefault = registry.show("team.subagent", repo);
    expect(zhDefault.language).toBe("zh");
    expect(zhDefault.source).toBe("default");
    expect(zhDefault.content).toContain("Subagent Collaboration Contract");

    uiLang = "en";
    const enDefault = registry.show("team.subagent", repo);
    expect(enDefault.language).toBe("en");
    expect(enDefault.source).toBe("default");
    expect(enDefault.content).toBe(zhDefault.content);

    // Global generic override (<id>.md) applies as fallback
    const globalDir = path.join(home, "prompts");
    fs.mkdirSync(globalDir, { recursive: true });
    fs.writeFileSync(path.join(globalDir, "team.subagent.md"), "GLOBAL GENERIC", "utf8");
    expect(registry.show("team.subagent", repo).content).toBe("GLOBAL GENERIC");

    // Global language-specific override (<id>.<lang>.md) beats generic <id>.md
    fs.writeFileSync(path.join(globalDir, "team.subagent.en.md"), "GLOBAL EN ONLY", "utf8");
    expect(registry.show("team.subagent", repo).content).toBe("GLOBAL EN ONLY");

    // Switching back to zh-CN falls back to generic <id>.md when <id>.zh.md does not exist
    uiLang = "zh-CN";
    expect(registry.show("team.subagent", repo).content).toBe("GLOBAL GENERIC");

    // Project language-specific override beats everything
    const projDir = path.join(repo, ".mira", "prompts");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "team.subagent.md"), "PROJECT GENERIC", "utf8");
    expect(registry.show("team.subagent", repo).content).toBe("PROJECT GENERIC");
    fs.writeFileSync(path.join(projDir, "team.subagent.zh.md"), "PROJECT ZH ONLY", "utf8");
    expect(registry.show("team.subagent", repo).content).toBe("PROJECT ZH ONLY");

    // Reset removes both generic and language-specific override files
    const resetRes = registry.reset("team.subagent", { cwd: repo });
    expect(resetRes.removedPaths.length).toBe(4);
    expect(registry.show("team.subagent", repo).source).toBe("default");
  });

  it("renders placeholders and builds bilingual read-only tool policies", () => {
    expect(
      renderPromptTemplate("Hello {{name}}, count={{count}}", {
        name: "Mira",
        count: 3,
      }),
    ).toBe("Hello Mira, count=3");

    const zhReadOnly = buildCoreToolPolicy({
      lang: "zh",
      readOnly: true,
      availableTools: ["read", "grep", "glob", "yield"],
    });
    expect(zhReadOnly).toContain("`bash` is unavailable in this session");
    expect(zhReadOnly).toContain("Available tools in this session: `read`, `grep`, `glob`, `yield`.");

    const enReadOnly = buildCoreToolPolicy({
      lang: "en",
      readOnly: true,
      availableTools: ["read", "grep", "glob", "yield"],
    });
    expect(enReadOnly).toContain("`bash` is unavailable in this session");
    expect(enReadOnly).toContain("Available tools in this session: `read`, `grep`, `glob`, `yield`.");
  });

  it("forbids sleep polling in the subagent contract and English tool policy", () => {
    expect(BUILTIN_PROMPT_TEMPLATES["team.subagent"].defaultContent).toContain(
      "Never use `sleep` to poll or wait: run the command in the foreground with a larger bash `timeout` (max 600s), or use bash with `notify` regex or a `ready` probe.",
    );
    const enPolicy = buildCoreToolPolicy({ lang: "en" });
    expect(enPolicy).toContain(
      "Never use `sleep` to poll or wait: run the command in the foreground with a larger bash `timeout` (max 600s), or use bash with `notify` regex or a `ready` probe.",
    );
  });

  it("requires todo checklist tracking only when the todo tool is available", () => {
    for (const lang of ["zh", "en"] as const) {
      const withTodo = buildCoreToolPolicy({ lang, availableTools: ["bash", "edit", "todo"] });
      const withoutTodo = buildCoreToolPolicy({ lang, availableTools: ["bash", "edit"] });
      expect(withTodo).toMatch(/`todo`[\s\S]*`init`[\s\S]*`done`[\s\S]*`append`/);
      expect(withoutTodo).not.toContain("`todo`");
    }
  });
});
