import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBuiltinSkillsProvider } from "./builtin-skills/index.ts";
import { LayeredConfigService } from "./config/index.ts";
import { importTeamConfig } from "./team-import.ts";

describe("T13 Team Config Import & Built-in Skill", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const d of cleanupDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("imports external config idempotently and supports --dry-run", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t13-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t13-repo-"));
    cleanupDirs.push(homeDir, repoDir);

    const ompDir = path.join(homeDir, ".omp", "agent");
    fs.mkdirSync(ompDir, { recursive: true });
    fs.writeFileSync(
      path.join(ompDir, "config.yml"),
      [
        "modelRoles:",
        "  team_coder: magpie/devin/swe-2-1",
        "modelTags:",
        "  team_coder: 编码·常规",
        "task:",
        "  maxEffort: high",
        "  maxConcurrent: 4",
        "  disabledAgents:",
        "    - legacy-bot",
      ].join("\n"),
      "utf8",
    );

    const guardDir = path.join(repoDir, ".omp", "team");
    fs.mkdirSync(guardDir, { recursive: true });
    fs.writeFileSync(
      path.join(guardDir, "guard.yml"),
      [
        "flow:",
        "  team: auto",
        "  tier: full",
        "guard:",
        "  enabled: true",
        "  continuationLimit: 6",
      ].join("\n"),
      "utf8",
    );

    const configService = new LayeredConfigService({
      globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
      homeDir,
    });

    // Dry run should report changes without writing files
    const dry = importTeamConfig({
      from: "omp",
      dryRun: true,
      cwd: repoDir,
      homeDir,
      configService,
    });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.appliedCount).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(homeDir, ".mira", "config.yml"))).toBe(false);

    // Real import writes global & project config
    const first = importTeamConfig({
      from: "omp",
      dryRun: false,
      cwd: repoDir,
      homeDir,
      configService,
    });
    expect(first.ok).toBe(true);
    expect(first.appliedCount).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(homeDir, ".mira", "config.yml"))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, ".mira", "config.yml"))).toBe(true);

    // Second import is idempotent (0 applied)
    const second = importTeamConfig({
      from: "omp",
      dryRun: false,
      cwd: repoDir,
      homeDir,
      configService,
    });
    expect(second.appliedCount).toBe(0);
    expect(second.unchangedCount).toBeGreaterThan(0);
  });

  it("imports flow.escalate as a whole object and flow.team: auto from OMP guard.yml", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
    cleanupDirs.push(homeDir, repoDir);

    const guardDir = path.join(repoDir, ".omp", "team");
    fs.mkdirSync(guardDir, { recursive: true });
    fs.writeFileSync(
      path.join(guardDir, "guard.yml"),
      [
        "flow:",
        "  team: auto",
        "  tier: auto",
        "  escalate:",
        "    reason: auth and db migrations",
        "    migrations: true",
        "    paths:",
        "      - src/auth/**",
        "      - db/migrations/**",
      ].join("\n"),
      "utf8",
    );

    const configService = new LayeredConfigService({
      homeDir,
      globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
    });

    const result = importTeamConfig({
      from: "omp",
      dryRun: false,
      cwd: repoDir,
      homeDir,
      configService,
    });

    expect(result.ok).toBe(true);
    expect(result.changes.some((c) => c.key === "team.rigor.strict")).toBe(true);
    expect(result.changes.some((c) => c.key.startsWith("team.rigor.strict."))).toBe(false);
    expect(result.changes.some((c) => c.key === "team.flow.team")).toBe(true);

    const explainedStrict = configService.explain("team.rigor.strict", {
      cwd: repoDir,
    });
    expect(explainedStrict.value).toEqual({
      migrations: true,
      paths: ["src/auth/**", "db/migrations/**"],
    });
    expect(explainedStrict.source).toBe("project");

    const explainedTeam = configService.explain("team.flow.team", {
      cwd: repoDir,
    });
    expect(explainedTeam.value).toBe("auto");
    expect(explainedTeam.source).toBe("project");

    // Idempotent on second import
    const second = importTeamConfig({
      from: "omp",
      dryRun: false,
      cwd: repoDir,
      homeDir,
      configService,
    });
    expect(second.appliedCount).toBe(0);
    expect(second.unchangedCount).toBeGreaterThanOrEqual(2);
  });

  it("exposes built-in team-collaboration skill without internal terminology", async () => {
    const provider = createBuiltinSkillsProvider();
    const skills = await provider.listSkills("");
    const teamSkill = skills.find((s) => s.name === "team-collaboration");
    expect(teamSkill).toBeDefined();
    const content = fs.readFileSync(teamSkill!.filePath, "utf8");
    expect(content).not.toMatch(/\bOMP\b|omp-|ADR-\d+/i);
    expect(content).toContain("team_mode");
  });
});
