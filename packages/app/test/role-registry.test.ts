import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel, MODEL_PROVIDER_POINT } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import {
  assembleSubagentSystemPrompt,
  buildCoreToolPolicy,
  formatSubagentAssignmentPrompt,
  isToolExcludedForSubagentRole,
  MiraConfigStore,
  ModelService,
  parseRoleMarkdown,
  resolveEffectiveThinkingLevel,
  RoleRegistry,
  stripSubagentAssignmentBoilerplate,
  syncAvailableToolsInPolicyPrompt,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function registerFakeModels(kernel: ReturnType<typeof createKernel>): void {
  kernel.services.register("runtime", {
    id: "pi",
    capabilities: () => ({
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession() {
      throw new Error("not used");
    },
    async resumeSession() {
      throw new Error("not used");
    },
    async listModels() {
      return [
        { id: "devin/swe-2-1", name: "SWE-2.1", provider: "magpie" },
        { id: "claude-sonnet", name: "Claude Sonnet", provider: "magpie" },
        { id: "gpt-mini", name: "GPT Mini", provider: "magpie" },
      ];
    },
    supportedApis: () => ["openai-completions"],
    registerModelProvider() {
      return { dispose() {} };
    },
  });
  const provider: ModelProvider = {
    id: "magpie",
    label: "Magpie",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18080/v1",
    source: "plugin",
    async apiKey() {
      return "test-key";
    },
    async listModels() {
      return [
        { id: "devin/swe-2-1", name: "SWE-2.1" },
        { id: "claude-sonnet", name: "Claude Sonnet" },
        { id: "gpt-mini", name: "GPT Mini" },
      ];
    },
  };
  kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");
}

describe("RoleRegistry & ModelRoles (T2)", () => {
  it("parses YAML frontmatter, strips it from body, records unknown/compat warnings and reports syntax errors", () => {
    const valid = parseRoleMarkdown(
      `---
name: coder-pro
description: Senior coding role
model:
  - "@team_coder"
  - magpie/devin/swe-2-1:high
thinking-level: medium
spawns:
  - scout
tools:
  - read
  - edit
read-summarize: true
customFlag: 42
---

Write clean, well-tested code.`,
      "fallback",
    );

    expect(valid.error).toBeUndefined();
    expect(valid.frontmatter.name).toBe("coder-pro");
    expect(valid.frontmatter.description).toBe("Senior coding role");
    expect(valid.frontmatter.model).toEqual(["@team_coder", "magpie/devin/swe-2-1:high"]);
    expect(valid.frontmatter.thinkingLevel).toBe("medium");
    expect(valid.frontmatter.spawns).toEqual(["scout"]);
    expect(valid.frontmatter.tools).toEqual(["read", "edit"]);
    expect(valid.frontmatter.warnings.length).toBe(2);
    expect(valid.body).toBe("Write clean, well-tested code.");
    expect(valid.body).not.toContain("---");

    const broken = parseRoleMarkdown(
      `---
name: broken
model: [unclosed
---
body`,
      "broken",
    );
    expect(broken.error).toBeDefined();
  });

  it("discovers roles with priority project .mira > project .omp > user .mira > user .omp > builtin", async () => {
    const home = makeTempDir("mira-t2-home-");
    const project = makeTempDir("mira-t2-proj-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "compat:\n  omp:\n    enabled: true\n", "utf8");
    const configStore = new MiraConfigStore(configPath);

    // User OMP role
    const userOmpDir = path.join(home, ".omp", "agent", "agents");
    fs.mkdirSync(userOmpDir, { recursive: true });
    fs.writeFileSync(
      path.join(userOmpDir, "coder.md"),
      `---\nname: coder\ndescription: User OMP coder\nmodel: "@team_coder"\n---\nUser OMP body`,
    );
    fs.writeFileSync(
      path.join(userOmpDir, "ops.md"),
      `---\nname: ops\ndescription: Ops role\n---\nOps body`,
    );
    fs.writeFileSync(
      path.join(userOmpDir, "bad.md"),
      `---\nname: bad\nmodel: [broken\n---\nBad body`,
    );

    // Project Mira override for coder
    const projMiraDir = path.join(project, ".mira", "agents");
    fs.mkdirSync(projMiraDir, { recursive: true });
    fs.writeFileSync(
      path.join(projMiraDir, "coder.md"),
      `---\nname: coder\ndescription: Project Mira coder\nmodel: "@team_coder"\n---\nProject Mira body`,
    );

    const kernel = createKernel();
    registerFakeModels(kernel);
    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    models.setProviderEnabled("magpie", true);
    await models.refreshProvider("magpie");
    await models.setModelRole("team_coder", "magpie/devin/swe-2-1:high", "编码·常规");

    const registry = new RoleRegistry(kernel, { configStore, homeDir: home });
    const roles = await registry.discoverRoles(project);

    const coder = roles.find((r) => r.name === "coder");
    expect(coder?.source).toBe("project-mira");
    expect(coder?.description).toBe("Project Mira coder");
    expect(coder?.resolvedModel).toEqual({
      provider: "magpie",
      id: "devin/swe-2-1",
    });
    expect(coder?.resolvedModelLabel).toBe("编码·常规");
    expect(coder?.thinkingLevel).toBe("high");

    const ops = roles.find((r) => r.name === "ops");
    expect(ops?.source).toBe("user-omp");

    const bad = roles.find((r) => r.name === "bad");
    expect(bad?.error).toBeDefined();

    // Built-in scout & task still present
    expect(roles.some((r) => r.name === "scout" && r.readOnly)).toBe(true);
    expect(roles.some((r) => r.name === "task")).toBe(true);

    models.dispose();
  });

  it("clamps thinking effort by team.maxEffort and enforces task.model allowlist", async () => {
    expect(resolveEffectiveThinkingLevel("low", "hi", "medium")).toBe("medium");
    expect(resolveEffectiveThinkingLevel("high", "lo", "high")).toBe("high");

    const home = makeTempDir("mira-t2-allow-");
    const configPath = path.join(home, ".mira", "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const kernel = createKernel();
    registerFakeModels(kernel);
    const models = new ModelService(kernel, { configStore });
    models.syncProviders();
    models.setProviderEnabled("magpie", true);
    await models.refreshProvider("magpie");
    await models.setModelRole("team_coder", "magpie/devin/swe-2-1", "编码");

    const registry = new RoleRegistry(kernel, { configStore, homeDir: home });

    // Off by default: a lead-issued per-call model is rejected before dispatch
    await expect(
      registry.resolveForDispatch({ roleName: "task", requestedModel: "magpie/devin/swe-2-1" }),
    ).rejects.toThrow(/disabled by team\.perCallModel\.enabled\. Omit "model"/);

    // A user-issued override (redispatch) bypasses the switch; approved model succeeds
    const ok = await registry.resolveForDispatch({
      roleName: "task",
      requestedModel: "magpie/devin/swe-2-1",
      effort: "hi",
      operatorInitiated: true,
    });
    expect(ok.model).toEqual({ provider: "magpie", id: "devin/swe-2-1" });
    expect(ok.thinkingLevel).toBe("high");

    // ...but stays allowlisted: unapproved model fails with explicit error (no silent fallback)
    await expect(
      registry.resolveForDispatch({
        roleName: "task",
        requestedModel: "magpie/gpt-mini",
        operatorInitiated: true,
      }),
    ).rejects.toThrow(/not in the approved model list/i);

    models.dispose();
  });

  it("rejects a disabled role and lists enabled roles to redispatch to", async () => {
    const home = makeTempDir("mira-t2-disabled-");
    const configPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "agents:\n  disabled:\n    - task\n");
    const configStore = new MiraConfigStore(configPath);
    const registry = new RoleRegistry(createKernel(), { configStore, homeDir: home });

    const err = await registry.resolveForDispatch({ roleName: "task" }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/"task" is disabled by configuration\. Available roles: .*scout/);
    expect((err as Error).message).not.toMatch(/Available roles: .*\btask\b/);
  });

  it("assembles subagent system prompt preserving Core policy, collaboration section, role body, and context files", () => {
    const assembled = assembleSubagentSystemPrompt({
      roleName: "scout",
      roleBody: "Inspect only.",
      sharedContext: "# Goal\nFind all RPC handlers.",
      cwd: "/repo",
      readOnly: true,
      peers: [{ id: "coder-1", name: "coder-1", role: "coder" }],
      contextFiles: [{ path: "AGENTS.md", content: "Follow layered deps." }],
    });

    expect(assembled).toContain("Subagent Collaboration");
    expect(assembled).toContain("# Goal\nFind all RPC handlers.");
    expect(assembled).toContain("Inspect only.");
    expect(assembled).toContain("Follow layered deps.");
    expect(assembled).toContain("agent://coder-1");
    expect(assembled).toContain("yield");

    // Static role system prompts stay byte-identical across sibling subagents when
    // instance-specific fields are routed through formatSubagentAssignmentPrompt.
    const staticA = assembleSubagentSystemPrompt({
      roleName: "scout",
      roleBody: "Inspect only.",
      cwd: "/repo",
      readOnly: true,
      contextFiles: [{ path: "AGENTS.md", content: "Follow layered deps." }],
    });
    const staticB = assembleSubagentSystemPrompt({
      roleName: "scout",
      roleBody: "Inspect only.",
      cwd: "/repo",
      readOnly: true,
      contextFiles: [{ path: "AGENTS.md", content: "Follow layered deps." }],
    });
    expect(staticA).toBe(staticB);
    expect(staticA).not.toContain("Delivery budget");

    const withBudgetReadOnly = assembleSubagentSystemPrompt({
      roleName: "scout",
      roleBody: "Inspect only.",
      cwd: "/repo",
      readOnly: true,
      deliveryBudgetChars: 900,
    });
    expect(withBudgetReadOnly).toContain("Delivery budget");
    expect(withBudgetReadOnly).toContain("900");
    expect(withBudgetReadOnly).toContain("do not write separate report files");

    const withBudgetWritable = assembleSubagentSystemPrompt({
      roleName: "coder",
      roleBody: "Implement changes.",
      cwd: "/repo",
      readOnly: false,
      deliveryBudgetChars: 900,
    });
    expect(withBudgetWritable).toContain("Delivery budget");
    expect(withBudgetWritable).toContain("do not write separate report files");

    const turnPrompt = formatSubagentAssignmentPrompt({
      assignment: "Inspect auth flow.",
      agentName: "scout-alpha",
      peers: [{ id: "coder-1", name: "coder-1", role: "coder" }],
      sharedContext: "# Goal\nVerify auth.",
      solutionSpace: "src/auth/**",
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
    expect(turnPrompt).toContain("# Agent Instance");
    expect(turnPrompt).toContain("scout-alpha");
    expect(turnPrompt).toContain("agent://coder-1");
    expect(stripSubagentAssignmentBoilerplate(turnPrompt)).toBe("Inspect auth flow.");
  });

  it("prunes main-session governance and role-irrelevant heavy tools from subagents", () => {
    // Non-spawning coder drops browser/debug/wait/github_issue_*/recall, while coder-ui & qa keep browser
    expect(
      isToolExcludedForSubagentRole("browser", { roleName: "coder", canSpawn: false }),
    ).toBe(true);
    expect(
      isToolExcludedForSubagentRole("debug", { roleName: "coder-pro", canSpawn: false }),
    ).toBe(true);
    expect(
      isToolExcludedForSubagentRole("wait", { roleName: "coder", canSpawn: false }),
    ).toBe(true);
    expect(
      isToolExcludedForSubagentRole("issue_claim", {
        roleName: "coder",
        canSpawn: false,
      }),
    ).toBe(true);
    expect(
      isToolExcludedForSubagentRole("recall", { roleName: "coder", canSpawn: false }),
    ).toBe(true);
    expect(
      isToolExcludedForSubagentRole("browser", { roleName: "coder-ui", canSpawn: false }),
    ).toBe(false);
    expect(
      isToolExcludedForSubagentRole("browser", { roleName: "qa", canSpawn: false }),
    ).toBe(false);
    expect(
      isToolExcludedForSubagentRole("eval", { roleName: "chore", canSpawn: false }),
    ).toBe(true);
    expect(
      isToolExcludedForSubagentRole("wait", { roleName: "reviewer", canSpawn: true }),
    ).toBe(false);
    // Explicit role frontmatter `tools` allowlist always overrides default family pruning
    expect(
      isToolExcludedForSubagentRole("browser", {
        roleName: "coder",
        canSpawn: false,
        allowedTools: new Set(["read", "browser"]),
      }),
    ).toBe(false);
  });

  it("omits bash instructions and lists available tools for read-only subagents", () => {
    const readOnlyPolicy = buildCoreToolPolicy({
      readOnly: true,
      availableTools: ["read", "grep", "glob", "lsp", "yield"],
    });
    expect(readOnlyPolicy).toContain("`bash` is unavailable in this session");
    expect(readOnlyPolicy).not.toContain("Use `bash` only for running programs");
    expect(readOnlyPolicy).toContain(
      "Available tools in this session: `read`, `grep`, `glob`, `lsp`, `yield`.",
    );

    const scoutPrompt = assembleSubagentSystemPrompt({
      roleName: "scout",
      roleBody: "Inspect only.",
      cwd: "/repo",
      readOnly: true,
      availableTools: ["read", "grep", "glob", "yield"],
    });
    expect(scoutPrompt).toContain("`bash` is unavailable in this session");
    expect(scoutPrompt).toContain("Available tools in this session: `read`, `grep`, `glob`, `yield`.");
    expect(scoutPrompt).not.toContain("Use `bash` only for running programs");

    const synced = syncAvailableToolsInPolicyPrompt(scoutPrompt, [
      "read",
      "grep",
      "glob",
      "web_search",
      "yield",
    ]);
    expect(synced).toContain(
      "Available tools in this session: `read`, `grep`, `glob`, `web_search`, `yield`.",
    );
    expect(synced).not.toContain("Available tools in this session: `read`, `grep`, `glob`, `yield`.");
  });

  it("keeps system prompts byte-identical across isolated worktree subagents and puts workingDirectory in user turn", async () => {
    const { parseSkillMarkdown, MAX_SKILL_DESCRIPTION_CHARS } = await import(
      "../src/skill-loader.ts"
    );
    const wtA = "/repo/.mira/worktrees/coder-alpha";
    const wtB = "/repo/.mira/worktrees/coder-beta";

    const sysA = assembleSubagentSystemPrompt({
      roleName: "coder",
      roleBody: "Implement requested changes.",
      cwd: wtA,
      readOnly: false,
      availableTools: ["read", "edit", "write", "bash", "yield"],
      contextFiles: [
        { path: `${wtA}/AGENTS.md`, content: "Follow architecture rules." },
        { path: `${wtA}/packages/app/AGENTS.md`, content: "Keep services clean." },
      ],
    });
    const sysB = assembleSubagentSystemPrompt({
      roleName: "coder",
      roleBody: "Implement requested changes.",
      cwd: wtB,
      readOnly: false,
      availableTools: ["read", "edit", "write", "bash", "yield"],
      contextFiles: [
        { path: `${wtB}/AGENTS.md`, content: "Follow architecture rules." },
        { path: `${wtB}/packages/app/AGENTS.md`, content: "Keep services clean." },
      ],
    });

    expect(sysA).toBe(sysB);
    expect(sysA).not.toContain("coder-alpha");
    expect(sysA).not.toContain("coder-beta");
    expect(sysA).toContain("### Context File: `AGENTS.md`");
    expect(sysA).toContain("### Context File: `packages/app/AGENTS.md`");

    const turnA = formatSubagentAssignmentPrompt({
      assignment: "Fix caching bug in module A.",
      agentName: "coder-alpha",
      workingDirectory: wtA,
    });
    expect(turnA).toContain(`- Working Directory: \`${wtA}\``);
    expect(stripSubagentAssignmentBoilerplate(turnA)).toBe("Fix caching bug in module A.");

    const longDesc = Array.from({ length: 40 }, (_, i) => `capability-${i}   with\nnewlines`).join(" ");
    const parsedSkill = parseSkillMarkdown(
      `---\nname: verbose-skill\ndescription: |\n  ${longDesc.replace(/\n/g, "\n  ")}\n---\n# Body`,
      "fallback-skill",
    );
    expect(parsedSkill.name).toBe("verbose-skill");
    expect(parsedSkill.description.length).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION_CHARS);
    expect(parsedSkill.description).not.toContain("\n");
    expect(parsedSkill.description.endsWith("...")).toBe(true);
  });

  it("localizes user-visible description (zh/en) while keeping model-visible body single-source English", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-role-i18n-"));
    try {
      const configStore = new MiraConfigStore(path.join(tmpRoot, "config.yml"));
      const kernel = createKernel();
      const registry = new RoleRegistry(kernel, { configStore, homeDir: tmpRoot });
      const targetRoles = ["task", "security-reviewer", "sonic", "browser"] as const;

      configStore.write({ ...configStore.read(), language: "zh-CN" });
      const zhRolesFirst = await registry.discoverRoles(tmpRoot);
      const zhRolesSecond = await registry.discoverRoles(tmpRoot);

      configStore.write({ ...configStore.read(), language: "en" });
      const enRolesFirst = await registry.discoverRoles(tmpRoot);
      const enRolesSecond = await registry.discoverRoles(tmpRoot);

      for (const name of targetRoles) {
        const zh1 = zhRolesFirst.find((r) => r.name === name);
        const zh2 = zhRolesSecond.find((r) => r.name === name);
        const en1 = enRolesFirst.find((r) => r.name === name);
        const en2 = enRolesSecond.find((r) => r.name === name);

        expect(zh1).toBeDefined();
        expect(en1).toBeDefined();
        // User-visible description stays localized
        expect(zh1?.description).toMatch(/[\u4e00-\u9fff]/);
        expect(en1?.description).not.toMatch(/[\u4e00-\u9fff]/);

        // Model-visible body is single-source English regardless of UI language
        expect(zh1?.body).not.toMatch(/[\u4e00-\u9fff]/);
        expect(en1?.body).not.toMatch(/[\u4e00-\u9fff]/);
        expect(zh1?.body).toBe(en1?.body);
        expect(zh1?.systemPrompt).toBe(zh1?.body);
        expect(en1?.systemPrompt).toBe(en1?.body);

        // Static prefix stability
        expect(zh1?.description).toBe(zh2?.description);
        expect(zh1?.body).toBe(zh2?.body);
        expect(en1?.description).toBe(en2?.description);
        expect(en1?.body).toBe(en2?.body);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("omits verdict-channel keys from displayed Required Output Schema for reviewsPeers roles", () => {
    const jsonSchema = {
      type: "object",
      required: ["verdict", "summary"],
      properties: {
        verdict: { enum: ["pass", "fail"] },
        summary: { type: "string" },
      },
    };

    const reviewerPrompt = formatSubagentAssignmentPrompt({
      assignment: "Verify the patch.",
      outputSchema: jsonSchema,
      reviewsPeers: true,
    });
    expect(reviewerPrompt).toContain("# Required Output Schema");
    expect(reviewerPrompt).toContain('"summary"');
    expect(reviewerPrompt).not.toContain('"verdict"');
    expect(stripSubagentAssignmentBoilerplate(reviewerPrompt)).toBe("Verify the patch.");

    const jtdPrompt = formatSubagentAssignmentPrompt({
      assignment: "Verify JTD patch.",
      outputSchema: {
        properties: {
          verdict: { enum: ["pass", "fail"] },
          outcome: { enum: ["pass", "fail"] },
          summary: { type: "string" },
        },
      },
      reviewsPeers: true,
    });
    expect(jtdPrompt).toContain('"summary"');
    expect(jtdPrompt).not.toContain('"verdict"');
    expect(jtdPrompt).not.toContain('"outcome"');
    expect(stripSubagentAssignmentBoilerplate(jtdPrompt)).toBe("Verify JTD patch.");

    // Non-reviewing roles keep the original outputSchema intact.
    const scoutPrompt = formatSubagentAssignmentPrompt({
      assignment: "Inspect verdict field.",
      outputSchema: jsonSchema,
    });
    expect(scoutPrompt).toContain('"verdict"');
    expect(scoutPrompt).toContain('"summary"');
    expect(stripSubagentAssignmentBoilerplate(scoutPrompt)).toBe("Inspect verdict field.");
  });
});
