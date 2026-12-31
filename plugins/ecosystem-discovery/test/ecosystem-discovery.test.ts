import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import {
  CONTEXT_SOURCE_EXTENSION_POINT,
  MCP_SOURCE_EXTENSION_POINT,
  SKILL_SOURCE_EXTENSION_POINT,
  type ContextSourceProvider,
  type McpSourceProvider,
  type SkillSourceProvider,
} from "@mira/tool-api";
import { afterEach, describe, expect, it } from "vitest";
import { createEcosystemDiscoveryPlugin } from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@mira/plugin-ecosystem-discovery", () => {
  it("discovers AGENTS.md, .agents/skills, .claude/skills, and runtime.listBuiltinSkills and honors toggles", async () => {
    const fakeHome = makeTempDir("compat-home-");
    const repoDir = makeTempDir("compat-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "AGENTS.md"),
      "# Project Instructions\nAlways test.",
      "utf8",
    );

    const claudeSkillDir = path.join(repoDir, ".claude", "skills", "lint-fix");
    fs.mkdirSync(claudeSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeSkillDir, "SKILL.md"),
      "---\nname: lint-fix\ndescription: Fix lint issues\n---\nBody",
      "utf8",
    );

    const agentsSkillDir = path.join(fakeHome, ".agents", "skills", "global-helper");
    fs.mkdirSync(agentsSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsSkillDir, "SKILL.md"),
      "---\nname: global-helper\ndescription: Shared helper\n---\nBody",
      "utf8",
    );

    const stubRuntime: AgentRuntime = {
      id: "pi",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: true,
        modelSwitching: true,
        modelProviders: true,
        costTracking: true,
        rewind: true,
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      supportedApis: () => [],
      listModels: async () => [],
      createSession: async () => {
        throw new Error("not needed");
      },
      resumeSession: async () => {
        throw new Error("not needed");
      },
      listBuiltinSkills: async () => [
        {
          name: "omp-builtin",
          description: "Imported from PI/OMP",
          filePath: "/tmp/omp/SKILL.md",
          baseDir: "/tmp/omp",
          source: "runtime",
        },
      ],
    };

    // Legacy host-only orchestration skills (omp-team / team-core) in ~/.claude/skills must be excluded
    for (const legacySkill of ["omp-team", "team-core"]) {
      const legacyDir = path.join(fakeHome, ".claude", "skills", legacySkill);
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, "SKILL.md"),
        `---\nname: ${legacySkill}\ndescription: Legacy host skill\n---\n`,
        "utf8",
      );
    }

    const kernel = createKernel();
    kernel.services.register("runtime", stubRuntime);
    kernel.register(createEcosystemDiscoveryPlugin({ homeDir: fakeHome }));
    await kernel.reconcile();

    const skillProvider = kernel.contributions.getAll<SkillSourceProvider>(
      SKILL_SOURCE_EXTENSION_POINT,
    )[0]!;
    const ctxProvider = kernel.contributions.getAll<ContextSourceProvider>(
      CONTEXT_SOURCE_EXTENSION_POINT,
    )[0]!;

    const skills = await skillProvider.listSkills(repoDir);
    expect(skills.map((s) => s.name).sort()).toEqual([
      "global-helper",
      "lint-fix",
      "omp-builtin",
    ]);

    const ctxFiles = await ctxProvider.listContextFiles(repoDir);
    expect(ctxFiles).toHaveLength(1);
    expect(ctxFiles[0]?.path).toBe(path.join(repoDir, "AGENTS.md"));

    // Toggle off claudeSkills & agentsMd dynamically
    kernel.setPluginConfig("ecosystem-discovery", {
      claudeSkills: false,
      agentsMd: false,
    });
    const filteredSkills = await skillProvider.listSkills(repoDir);
    expect(filteredSkills.map((s) => s.name).sort()).toEqual([
      "global-helper",
      "omp-builtin",
    ]);
    expect(await ctxProvider.listContextFiles(repoDir)).toEqual([]);

    // Plugin is non-essential and can be disabled cleanly
    kernel.setPluginEnabled("ecosystem-discovery", false);
    await kernel.reconcile();
    expect(
      kernel.contributions.getAll(SKILL_SOURCE_EXTENSION_POINT),
    ).toHaveLength(0);

    await kernel.dispose();
  });

  it("walks upward from nested cwd to git repo root for .claude/skills and .agents/skills (inner overrides outer)", async () => {
    const fakeHome = makeTempDir("compat-upward-home-");
    const repoDir = makeTempDir("compat-upward-repo-");
    const subDir = path.join(repoDir, "packages", "app");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    // Root .claude/skills has two skills: root-only and shared-skill
    const rootOnlyDir = path.join(repoDir, ".claude", "skills", "root-only");
    fs.mkdirSync(rootOnlyDir, { recursive: true });
    fs.writeFileSync(
      path.join(rootOnlyDir, "SKILL.md"),
      "---\nname: root-only\ndescription: From repo root\n---\nRoot body",
      "utf8",
    );

    const rootSharedDir = path.join(repoDir, ".claude", "skills", "shared-skill");
    fs.mkdirSync(rootSharedDir, { recursive: true });
    fs.writeFileSync(
      path.join(rootSharedDir, "SKILL.md"),
      "---\nname: shared-skill\ndescription: Outer version\n---\nOuter",
      "utf8",
    );

    // Inner subDir .claude/skills overrides shared-skill
    const innerSharedDir = path.join(subDir, ".claude", "skills", "shared-skill");
    fs.mkdirSync(innerSharedDir, { recursive: true });
    fs.writeFileSync(
      path.join(innerSharedDir, "SKILL.md"),
      "---\nname: shared-skill\ndescription: Inner version\n---\nInner",
      "utf8",
    );

    // Root .agents/skills has agents-root-skill
    const agentsRootDir = path.join(repoDir, ".agents", "skills", "agents-root-skill");
    fs.mkdirSync(agentsRootDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsRootDir, "SKILL.md"),
      "---\nname: agents-root-skill\ndescription: Agents root\n---\nBody",
      "utf8",
    );

    // Legacy host-only orchestration skills (omp-team / team-core) in ~/.claude/skills must be excluded
    for (const legacySkill of ["omp-team", "team-core"]) {
      const legacyDir = path.join(fakeHome, ".claude", "skills", legacySkill);
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, "SKILL.md"),
        `---\nname: ${legacySkill}\ndescription: Legacy host skill\n---\n`,
        "utf8",
      );
    }

    const kernel = createKernel();
    kernel.register(createEcosystemDiscoveryPlugin({ homeDir: fakeHome }));
    await kernel.reconcile();

    const skillProvider = kernel.contributions.getAll<SkillSourceProvider>(
      SKILL_SOURCE_EXTENSION_POINT,
    )[0]!;

    const skills = await skillProvider.listSkills(subDir);
    const byName = new Map(skills.map((s) => [s.name, s]));

    expect(byName.has("root-only")).toBe(true);
    expect(byName.has("agents-root-skill")).toBe(true);
    expect(byName.get("shared-skill")?.description).toBe("Inner version");
    expect(byName.get("shared-skill")?.baseDir).toBe(innerSharedDir);

    await kernel.dispose();
  });

  it("discovers enabled Claude plugin skills & MCP servers, ~/.claude.json, ~/.cursor/mcp.json, and flags repo .mcp.json as inRepo", async () => {
    const fakeHome = makeTempDir("compat-mcp-home-");
    const repoDir = makeTempDir("compat-mcp-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    // 1. Set up enabled Claude plugin "cloudflare@cloudflare" with skills/ and .mcp.json
    const cfPluginDir = path.join(
      fakeHome,
      ".claude",
      "plugins",
      "cache",
      "cloudflare",
      "cloudflare",
      "1.0.0",
    );
    fs.mkdirSync(path.join(cfPluginDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(cfPluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "cloudflare", version: "1.0.0" }),
      "utf8",
    );
    fs.mkdirSync(path.join(cfPluginDir, "skills", "workers-best-practices"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(cfPluginDir, "skills", "workers-best-practices", "SKILL.md"),
      "---\nname: workers-best-practices\ndescription: Cloudflare Workers guidelines\n---\nBody",
      "utf8",
    );
    fs.writeFileSync(
      path.join(cfPluginDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "cloudflare-api": {
            type: "http",
            url: "https://mcp.cloudflare.com/mcp",
          },
          "cloudflare-docs": {
            type: "http",
            url: "https://docs.mcp.cloudflare.com/mcp",
          },
          "local-helper": {
            type: "stdio",
            command: "${CLAUDE_PLUGIN_ROOT}/bin/helper",
            args: ["--root", "${CLAUDE_PLUGIN_ROOT}"],
          },
        },
      }),
      "utf8",
    );

    // Disabled Claude plugin should be skipped
    const disabledPluginDir = path.join(
      fakeHome,
      ".claude",
      "plugins",
      "cache",
      "other",
      "disabled-plugin",
      "1.0.0",
    );
    fs.mkdirSync(path.join(disabledPluginDir, "skills", "ignored-skill"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(disabledPluginDir, "skills", "ignored-skill", "SKILL.md"),
      "---\nname: ignored-skill\ndescription: Should not load\n---\n",
      "utf8",
    );

    fs.mkdirSync(path.join(fakeHome, ".claude", "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "cloudflare@cloudflare": [
            { scope: "user", installPath: cfPluginDir, version: "1.0.0" },
          ],
          "disabled-plugin@other": [
            { scope: "user", installPath: disabledPluginDir, version: "1.0.0" },
          ],
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(fakeHome, ".claude", "settings.json"),
      JSON.stringify({
        enabledPlugins: {
          "cloudflare@cloudflare": true,
          "disabled-plugin@other": false,
        },
        disabledMcpjsonServers: ["plugin:cloudflare:cloudflare-docs"],
      }),
      "utf8",
    );

    // 2. ~/.claude.json global mcpServers
    fs.writeFileSync(
      path.join(fakeHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          pencil: {
            command: "/Applications/Pen.app/mcp-server",
            args: ["--desktop"],
            type: "stdio",
          },
        },
      }),
      "utf8",
    );

    // 3. ~/.cursor/mcp.json + repo .mcp.json
    fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "cursor-docs": { url: "https://cursor-docs.example.com/mcp" },
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "repo-stdio": { command: "npx", args: ["-y", "repo-mcp"] },
        },
      }),
      "utf8",
    );

    // Legacy host-only orchestration skills (omp-team / team-core) in ~/.claude/skills must be excluded
    for (const legacySkill of ["omp-team", "team-core"]) {
      const legacyDir = path.join(fakeHome, ".claude", "skills", legacySkill);
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, "SKILL.md"),
        `---\nname: ${legacySkill}\ndescription: Legacy host skill\n---\n`,
        "utf8",
      );
    }

    const kernel = createKernel();
    kernel.register(createEcosystemDiscoveryPlugin({ homeDir: fakeHome }));
    await kernel.reconcile();

    const skillProvider = kernel.contributions.getAll<SkillSourceProvider>(
      SKILL_SOURCE_EXTENSION_POINT,
    )[0]!;
    const mcpProvider = kernel.contributions.getAll<McpSourceProvider>(
      MCP_SOURCE_EXTENSION_POINT,
    )[0]!;

    const skills = await skillProvider.listSkills(repoDir);
    expect(skills.map((s) => s.name)).toEqual(["workers-best-practices"]);
    expect(skills[0]?.sourceLabel).toBe("Claude (cloudflare)");

    const mcpServers = mcpProvider.listMcpServers(repoDir);
    const mcpByName = new Map(mcpServers.map((s) => [s.name, s]));

    expect(mcpByName.get("cloudflare-api")).toMatchObject({
      transport: "http",
      url: "https://mcp.cloudflare.com/mcp",
      enabled: true,
      source: "compat",
      sourceLabel: "Claude (cloudflare)",
      inRepo: false,
    });
    expect(mcpByName.get("cloudflare-docs")).toMatchObject({
      transport: "http",
      url: "https://docs.mcp.cloudflare.com/mcp",
      enabled: false,
      sourceLabel: "Claude (cloudflare)",
      inRepo: false,
    });
    expect(mcpByName.get("local-helper")).toMatchObject({
      transport: "stdio",
      command: `${cfPluginDir}/bin/helper`,
      args: ["--root", cfPluginDir],
      inRepo: false,
    });
    expect(mcpByName.get("pencil")).toMatchObject({
      transport: "stdio",
      sourceLabel: "Claude (~/.claude.json)",
      inRepo: false,
    });
    expect(mcpByName.get("cursor-docs")).toMatchObject({
      transport: "http",
      sourceLabel: "Cursor (~/.cursor)",
      inRepo: false,
    });
    expect(mcpByName.get("repo-stdio")).toMatchObject({
      transport: "stdio",
      sourceLabel: "Project (.mcp.json)",
      inRepo: true,
    });

    await kernel.dispose();
  });

  it("localizes built-in runtime sourceLabel via AgentRuntime.isBuiltin and falls back to displayName/id", async () => {
    const fakeHome = makeTempDir("compat-rt-label-home-");
    const repoDir = makeTempDir("compat-rt-label-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    let currentLang: "zh-CN" | "en" = "en";
    const makeRuntime = (overrides: Partial<AgentRuntime>): AgentRuntime => ({
      id: "custom-rt",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: true,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: false,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      }),
      supportedApis: () => [],
      listModels: async () => [],
      createSession: async () => {
        throw new Error("not needed");
      },
      resumeSession: async () => {
        throw new Error("not needed");
      },
      listBuiltinSkills: async () => [
        {
          name: "rt-skill",
          description: "Runtime skill",
          filePath: "/tmp/rt/SKILL.md",
          baseDir: "/tmp/rt",
        },
      ],
      listBuiltinMcpServers: () => [
        {
          name: "rt-mcp",
          transport: "stdio",
          command: "echo",
        },
      ],
      ...overrides,
    });

    const kernel = createKernel({ language: () => currentLang });
    kernel.services.register(
      "runtime",
      makeRuntime({ id: "custom-builtin", isBuiltin: true, displayName: "Custom" }),
    );
    kernel.register(createEcosystemDiscoveryPlugin({ homeDir: fakeHome }));
    await kernel.reconcile();

    const skillProvider = kernel.contributions.getAll<SkillSourceProvider>(
      SKILL_SOURCE_EXTENSION_POINT,
    )[0]!;
    const mcpProvider = kernel.contributions.getAll<McpSourceProvider>(
      MCP_SOURCE_EXTENSION_POINT,
    )[0]!;

    // Built-in runtime uses the plugin locale label in English
    expect((await skillProvider.listSkills(repoDir))[0]?.sourceLabel).toBe(
      "Built-in runtime",
    );
    expect(mcpProvider.listMcpServers(repoDir)[0]?.sourceLabel).toBe(
      "Built-in runtime",
    );

    // Switches to Chinese when kernel language changes
    currentLang = "zh-CN";
    expect((await skillProvider.listSkills(repoDir))[0]?.sourceLabel).toBe(
      "内置运行时",
    );
    expect(mcpProvider.listMcpServers(repoDir)[0]?.sourceLabel).toBe(
      "内置运行时",
    );

    await kernel.dispose();

    // Non-builtin runtime uses displayName
    const kernel2 = createKernel({ language: () => currentLang });
    kernel2.services.register(
      "runtime",
      makeRuntime({ id: "agy", isBuiltin: false, displayName: "Antigravity" }),
    );
    kernel2.register(createEcosystemDiscoveryPlugin({ homeDir: fakeHome }));
    await kernel2.reconcile();

    const skillProvider2 = kernel2.contributions.getAll<SkillSourceProvider>(
      SKILL_SOURCE_EXTENSION_POINT,
    )[0]!;
    const mcpProvider2 = kernel2.contributions.getAll<McpSourceProvider>(
      MCP_SOURCE_EXTENSION_POINT,
    )[0]!;

    expect((await skillProvider2.listSkills(repoDir))[0]?.sourceLabel).toBe(
      "Antigravity",
    );
    expect(mcpProvider2.listMcpServers(repoDir)[0]?.sourceLabel).toBe(
      "Antigravity",
    );

    await kernel2.dispose();

    // Non-builtin runtime without displayName falls back to id
    const kernel3 = createKernel({ language: () => currentLang });
    kernel3.services.register(
      "runtime",
      makeRuntime({ id: "fallback-rt", isBuiltin: false }),
    );
    kernel3.register(createEcosystemDiscoveryPlugin({ homeDir: fakeHome }));
    await kernel3.reconcile();

    const skillProvider3 = kernel3.contributions.getAll<SkillSourceProvider>(
      SKILL_SOURCE_EXTENSION_POINT,
    )[0]!;
    const mcpProvider3 = kernel3.contributions.getAll<McpSourceProvider>(
      MCP_SOURCE_EXTENSION_POINT,
    )[0]!;

    expect((await skillProvider3.listSkills(repoDir))[0]?.sourceLabel).toBe(
      "fallback-rt",
    );
    expect(mcpProvider3.listMcpServers(repoDir)[0]?.sourceLabel).toBe(
      "fallback-rt",
    );

    await kernel3.dispose();
  });
});
