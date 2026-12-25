import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceCapabilityService } from "../src/capability-service.ts";
import { LayeredConfigService } from "../src/config/index.ts";
import { discoverContextFiles } from "../src/context-loader.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import {
  readAgentsParityConfig,
  readModelRolesConfig,
  readTeamParityConfig,
} from "../src/parity-config.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { registerCapabilityRpcCommands } from "../src/rpc/capability-rpc.ts";
import { importTeamConfig } from "../src/team-import.ts";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function writeFileEnsure(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const d of cleanupDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("R1: Config safety, unification, and compaction thresholds", () => {
  it("refuses to write and preserves file when existing YAML has syntax errors", () => {
    const tmp = makeTempDir("mira-r1-yaml-");
    const globalPath = path.join(tmp, ".mira", "config.yml");
    const brokenYaml = "team:\n  maxConcurrent: [unterminated\n";
    writeFileEnsure(globalPath, brokenYaml);

    const svc = new LayeredConfigService({
      globalConfigPath: globalPath,
      homeDir: tmp,
    });

    expect(() =>
      svc.set("team.maxConcurrent", 4, { scope: "global" }),
    ).toThrow(/syntax error/i);
    // File must remain untouched!
    expect(fs.readFileSync(globalPath, "utf8")).toBe(brokenYaml);

    expect(() =>
      svc.unset("team.maxConcurrent", { scope: "global" }),
    ).toThrow(/syntax error/i);
    expect(fs.readFileSync(globalPath, "utf8")).toBe(brokenYaml);
  });

  it("team import preserves existing user values by default and requires overwrite=true to overwrite", () => {
    const homeDir = makeTempDir("mira-r1-import-home-");
    const repoDir = makeTempDir("mira-r1-import-repo-");

    writeFileEnsure(
      path.join(homeDir, ".omp", "agent", "config.yml"),
      [
        "task:",
        "  maxConcurrent: 3",
        "  maxEffort: medium",
      ].join("\n"),
    );

    const globalPath = path.join(homeDir, ".mira", "config.yml");
    writeFileEnsure(
      globalPath,
      [
        "team:",
        "  maxConcurrent: 9",
      ].join("\n"),
    );

    const configService = new LayeredConfigService({
      globalConfigPath: globalPath,
      homeDir,
    });

    // Default import (overwrite=false): fills unset maxEffort, skips existing maxConcurrent
    const resDefault = importTeamConfig({
      from: "omp",
      cwd: repoDir,
      homeDir,
      configService,
    });
    expect(resDefault.ok).toBe(true);
    expect(resDefault.overwrite).toBe(false);
    expect(resDefault.skippedCount).toBe(1);
    expect(
      resDefault.changes.find((c) => c.key === "team.maxConcurrent")?.action,
    ).toBe("skipped");
    expect(
      resDefault.changes.find((c) => c.key === "team.maxEffort")?.action,
    ).toBe("add");
    expect(configService.explain("team.maxConcurrent").value).toBe(9);
    expect(configService.explain("team.maxEffort").value).toBe("medium");

    // With overwrite=true: overwrites user value atomically
    const resOverwrite = importTeamConfig({
      from: "omp",
      overwrite: true,
      cwd: repoDir,
      homeDir,
      configService,
    });
    expect(resOverwrite.ok).toBe(true);
    expect(resOverwrite.overwrite).toBe(true);
    expect(
      resOverwrite.changes.find((c) => c.key === "team.maxConcurrent")?.action,
    ).toBe("update");
    expect(configService.explain("team.maxConcurrent").value).toBe(3);
  });

  it("unifies parity-config with LayeredConfigService including compat.omp and matches explain", () => {
    const homeDir = makeTempDir("mira-r1-parity-home-");
    const repoDir = makeTempDir("mira-r1-parity-repo-");
    const globalPath = path.join(homeDir, ".mira", "config.yml");

    writeFileEnsure(
      path.join(homeDir, ".omp", "agent", "config.yml"),
      [
        "modelRoles:",
        "  team_coder: magpie/devin/swe-2-1",
        "modelTags:",
        "  team_coder:",
        "    name: 编码常规",
        "task:",
        "  maxConcurrent: 5",
        "  maxEffort: medium",
        "  disabledAgents:",
        "    - legacy-agent",
        "  agentCompactionThreshold: 100000",
      ].join("\n"),
    );

    const svc = new LayeredConfigService({
      globalConfigPath: globalPath,
      homeDir,
    });
    svc.set("compat.omp.enabled", true, { scope: "global" });
    const configStore = new MiraConfigStore(globalPath);

    const teamCfg = readTeamParityConfig(configStore, repoDir);
    const agentsCfg = readAgentsParityConfig(configStore, repoDir);
    const rolesCfg = readModelRolesConfig(configStore, repoDir);

    // Must match LayeredConfigService.explain exactly
    expect(teamCfg.maxConcurrent).toBe(
      svc.explain("team.maxConcurrent", { cwd: repoDir }).value,
    );
    expect(teamCfg.maxConcurrent).toBe(5);
    expect(teamCfg.maxEffort).toBe("medium");
    expect(teamCfg.agentCompactionThreshold).toBe(100000);
    expect(agentsCfg.disabled).toEqual(["legacy-agent"]);
    expect(rolesCfg.team_coder).toEqual({
      model: "magpie/devin/swe-2-1",
      label: "编码常规",
    });
  });

  it("accepts both percentage (<=100) and absolute token count (>100) for compaction thresholds", () => {
    const homeDir = makeTempDir("mira-r1-thresh-");
    const globalPath = path.join(homeDir, ".mira", "config.yml");
    const svc = new LayeredConfigService({
      globalConfigPath: globalPath,
      homeDir,
    });

    // Percentage
    svc.set("team.agentCompactionThreshold", 80, { scope: "global" });
    expect(svc.explain("team.agentCompactionThreshold").value).toBe(80);

    // Absolute token count
    svc.set("team.agentCompactionThreshold", 120000, { scope: "global" });
    expect(svc.explain("team.agentCompactionThreshold").value).toBe(120000);

    // Role-overridable mix of percentage and token count
    svc.set(
      "team.watch.handoffNoticeAt",
      { default: 85, coder: 100000 },
      { scope: "global" },
    );
    expect(
      svc.getValue("team.watch.handoffNoticeAt", { role: "coder" }),
    ).toBe(100000);
    expect(
      svc.getValue("team.watch.handoffNoticeAt", { role: "qa" }),
    ).toBe(85);

    // Reject < 10
    expect(() =>
      svc.set("team.agentCompactionThreshold", 5, { scope: "global" }),
    ).toThrow(/Invalid value/);
  });
});

describe("R1: Global & compatible context loading + context.list", () => {
  it("loads ~/.claude/CLAUDE.md (lowest), ~/.mira/AGENTS.md, and project AGENTS.md/CLAUDE.md with @ref dedup", () => {
    const homeDir = makeTempDir("mira-r1-ctx-home-");
    const miraHomeDir = path.join(homeDir, ".mira");
    const repoDir = makeTempDir("mira-r1-ctx-repo-");
    const subDir = path.join(repoDir, "packages", "web");

    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    // ~/.claude/CLAUDE.md with host comment
    writeFileEnsure(
      path.join(homeDir, ".claude", "CLAUDE.md"),
      "<!-- host-only comment -->\nAlways reply in Chinese.\n",
    );
    // ~/.mira/AGENTS.md
    writeFileEnsure(
      path.join(miraHomeDir, "AGENTS.md"),
      "# Mira Global Rules\nUse conventional commits.\n",
    );
    // Project AGENTS.md + CLAUDE.md pointing to @AGENTS.md + extra ref
    writeFileEnsure(
      path.join(repoDir, "AGENTS.md"),
      "# Repo Rules\nRun bun test.\n",
    );
    writeFileEnsure(
      path.join(repoDir, "CLAUDE.md"),
      "@AGENTS.md\n",
    );
    writeFileEnsure(
      path.join(repoDir, "docs", "extra.md"),
      "# Extra Guide\nKeep modules small.\n",
    );
    writeFileEnsure(
      path.join(subDir, ".claude", "CLAUDE.md"),
      "@../../../docs/extra.md\nSubpackage specific note.\n",
    );

    const res = discoverContextFiles({
      cwd: subDir,
      homeDir,
      miraHomeDir,
    });

    // Order: ~/.claude/CLAUDE.md -> ~/.mira/AGENTS.md -> repo/AGENTS.md -> docs/extra.md -> subDir/.claude/CLAUDE.md
    expect(res.files.map((f) => f.layer)).toEqual([
      "compat-global",
      "global",
      "project",
      "compat-project",
      "compat-project",
    ]);
    // Host HTML comment stripped from ~/.claude/CLAUDE.md
    expect(res.files[0]?.content).toBe("Always reply in Chinese.");
    // Repo AGENTS.md appears ONCE (never duplicated by CLAUDE.md @AGENTS.md)
    const agentsEntries = res.files.filter(
      (f) => f.path === path.join(repoDir, "AGENTS.md"),
    );
    expect(agentsEntries).toHaveLength(1);
    // CLAUDE.md with only @AGENTS.md is recorded in skipped as duplicate
    expect(
      res.skipped.some(
        (s) =>
          s.path === path.join(repoDir, "CLAUDE.md") && s.reason === "duplicate",
      ),
    ).toBe(true);
    // @../../docs/extra.md resolved and included
    expect(
      res.files.some((f) => f.path === path.join(repoDir, "docs", "extra.md")),
    ).toBe(true);

    // Gating switches disable each layer cleanly
    const disabledAll = discoverContextFiles({
      cwd: subDir,
      homeDir,
      miraHomeDir,
      config: {
        global: { enabled: false },
        compat: { claudeGlobal: false, claudeProject: false },
      },
    });
    expect(disabledAll.files.map((f) => f.path)).toEqual([
      path.join(repoDir, "AGENTS.md"),
    ]);
    expect(disabledAll.skipped.filter((s) => s.reason === "disabled").length).toBeGreaterThanOrEqual(3);
    const disabledCompatGlobal = disabledAll.skipped.find(
      (s) => s.layer === "compat-global" && s.reason === "disabled",
    );
    expect(disabledCompatGlobal?.content).toBe("Always reply in Chinese.");
    expect(disabledCompatGlobal?.chars).toBe("Always reply in Chinese.".length);
  });

  it("exposes context.list RPC with optional cwd, skipped entries, skillSources, and subagentPreview", async () => {
    const homeDir = makeTempDir("mira-r1-rpc-home-");
    const miraHomeDir = path.join(homeDir, ".mira");
    const repoDir = makeTempDir("mira-r1-rpc-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    writeFileEnsure(
      path.join(homeDir, ".claude", "CLAUDE.md"),
      "Global Claude rules\n",
    );
    writeFileEnsure(
      path.join(repoDir, "AGENTS.md"),
      "Repo AGENTS rules\n",
    );
    writeFileEnsure(
      path.join(repoDir, "CLAUDE.md"),
      "@AGENTS.md\n",
    );
    writeFileEnsure(
      path.join(repoDir, ".mira", "skills", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo\n---\nBody\n",
    );

    const kernel = createKernel();
    const globalConfigPath = path.join(miraHomeDir, "config.yml");
    const configStore = new MiraConfigStore(globalConfigPath);
    const layered = new LayeredConfigService({ globalConfigPath, homeDir });
    kernel.services.register("config.layered", layered);

    const capabilities = new WorkspaceCapabilityService(kernel, {
      configStore,
      miraHomeDir,
      homeDir,
    });
    const commands = new CoreCommandRegistry(kernel);
    registerCapabilityRpcCommands({
      commands,
      capabilities,
    } as never);
    const contextListCmd = commands.get("context.list")!;
    expect(contextListCmd).toBeDefined();

    // Works without cwd (returns global context)
    const globalOnly = (await contextListCmd.handler({})) as {
      cwd: string | null;
      files: Array<{ path: string; layer: string; chars: number }>;
      skipped: unknown[];
      skillSources: unknown[];
    };
    expect(globalOnly.cwd).toBeNull();
    expect(globalOnly.files.map((f) => f.path)).toEqual([
      path.join(homeDir, ".claude", "CLAUDE.md"),
    ]);

    // Works with cwd + includeSubagentPreview
    const full = (await contextListCmd.handler({
      cwd: repoDir,
      includeSubagentPreview: true,
    })) as {
      cwd: string;
      files: Array<{ path: string; layer: string; chars: number }>;
      skipped: Array<{ path: string; reason: string }>;
      skillSources: Array<{ sourceLabel: string; count: number }>;
      subagentPreview?: { files: unknown[]; totalChars: number };
    };
    expect(full.files.map((f) => f.path)).toEqual([
      path.join(homeDir, ".claude", "CLAUDE.md"),
      path.join(repoDir, "AGENTS.md"),
    ]);
    expect(full.skipped.some((s) => s.path === path.join(repoDir, "CLAUDE.md"))).toBe(
      true,
    );
    expect(
      full.skillSources.some((s) => s.sourceLabel === "Project (.mira)" && s.count === 1),
    ).toBe(true);
    expect(full.subagentPreview?.files).toHaveLength(2);
    expect(full.subagentPreview?.totalChars).toBeGreaterThan(0);

    capabilities.dispose();
    await kernel.dispose();
  });
});
