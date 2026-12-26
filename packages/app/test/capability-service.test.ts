import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, definePlugin } from "@mira/kernel";
import type { AgentRuntime, SessionOptions } from "@mira/runtime-api";
import {
  CONTEXT_SOURCE_EXTENSION_POINT,
  MCP_SOURCE_EXTENSION_POINT,
  SKILL_SOURCE_EXTENSION_POINT,
  TOOL_EXTENSION_POINT,
  type McpSourceProvider,
  type ToolProvider,
} from "@mira/tool-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
  projectConfigPath,
  SessionService,
  WorkspaceCapabilityService,
} from "../src/index.ts";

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

function writeSkill(skillsRoot: string, dirName: string, body: string): void {
  const skillDir = path.join(skillsRoot, dirName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), body, "utf8");
}

describe("WorkspaceCapabilityService & layered capabilities", () => {
  it("synthesizes global/project/local MCP & skills, enforces SHA-256 workspace trust, and interpolates secrets/env", async () => {
    const homeDir = makeTempDir("mira-home-");
    const repoDir = makeTempDir("mira-repo-");
    const globalConfigPath = path.join(homeDir, "config.yml");

    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
      env: {},
    });
    await secrets.set("docs-token", "super-secret-123");

    const kernel = createKernel();
    const configStore = new MiraConfigStore(globalConfigPath);
    const caps = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets,
      miraHomeDir: homeDir,
      env: { LOCAL_DB_URL: "postgres://localhost:5432/dev" },
    });

    // 1. Add two global MCP servers
    await caps.addMcpServer({
      name: "global-keep",
      transport: "http",
      scope: "global",
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer secret://docs-token" },
    });
    await caps.addMcpServer({
      name: "global-heavy",
      transport: "stdio",
      scope: "global",
      command: "npx",
      args: ["-y", "heavy-mcp"],
    });

    // 2. Add a project MCP server & disable global-heavy in project scope
    await caps.addMcpServer({
      name: "project-db",
      transport: "stdio",
      scope: "project",
      cwd: repoDir,
      command: "bunx",
      args: ["db-mcp"],
      env: { DATABASE_URL: "${LOCAL_DB_URL}" },
    });
    caps.setMcpServerEnabled({
      name: "global-heavy",
      enabled: false,
      scope: "project",
      cwd: repoDir,
    });

    // 3. Verify trust gate blocks untrusted project MCP before approval
    const initialTrust = caps.getWorkspaceTrustStatus(repoDir);
    expect(initialTrust.required).toBe(true);
    expect(initialTrust.trusted).toBe(false);
    expect(initialTrust.untrustedServers).toEqual(["project-db"]);

    const preTrustSession = await caps.resolveForSession(repoDir);
    expect(preTrustSession.mcpServers.map((s) => s.name)).toEqual([
      "global-keep",
    ]);
    expect(preTrustSession.mcpServers[0]?.headers?.Authorization).toBe(
      "Bearer super-secret-123",
    );

    // 4. Approve workspace MCP trust -> project-db becomes active with env interpolated
    const approved = caps.trustWorkspaceMcp(repoDir);
    expect(approved.trusted).toBe(true);

    const postTrustSession = await caps.resolveForSession(repoDir);
    expect(postTrustSession.mcpServers.map((s) => s.name)).toEqual([
      "global-keep",
      "project-db",
    ]);
    const dbSpec = postTrustSession.mcpServers.find(
      (s) => s.name === "project-db",
    );
    expect(dbSpec?.env?.DATABASE_URL).toBe("postgres://localhost:5432/dev");

    // 5. Mutating <repo>/.mira/config.yml invalidates fingerprint and reverts to untrusted
    const rawProjectYaml = fs.readFileSync(projectConfigPath(repoDir), "utf8");
    fs.writeFileSync(
      projectConfigPath(repoDir),
      rawProjectYaml.replace("db-mcp", "tampered-mcp"),
      "utf8",
    );
    const tamperedTrust = caps.getWorkspaceTrustStatus(repoDir);
    expect(tamperedTrust.trusted).toBe(false);
    const afterTamperSession = await caps.resolveForSession(repoDir);
    expect(afterTamperSession.mcpServers.map((s) => s.name)).toEqual([
      "global-keep",
    ]);

    // 6. Skills precedence (compat < global < project) & local disable override
    writeSkill(
      path.join(homeDir, "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: From global\n---\nBody",
    );
    writeSkill(
      path.join(homeDir, "skills"),
      "global-only",
      "# Heading\n\nFallback summary line from markdown body.",
    );
    writeSkill(
      path.join(repoDir, ".mira", "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: Overridden by project\n---\nBody",
    );

    const skillsBeforeDisable = await caps.listSkills(repoDir);
    expect(
      skillsBeforeDisable.find((s) => s.name === "shared-skill")?.description,
    ).toBe("Overridden by project");
    expect(
      skillsBeforeDisable.find((s) => s.name === "shared-skill")?.source,
    ).toBe("project");
    expect(
      skillsBeforeDisable.find((s) => s.name === "global-only")?.description,
    ).toBe("Fallback summary line from markdown body.");

    await caps.setSkillEnabled({
      name: "global-only",
      enabled: false,
      scope: "local",
      cwd: repoDir,
    });
    const resolvedSkills = (await caps.resolveForSession(repoDir)).skills;
    expect(resolvedSkills.map((s) => s.name)).toEqual(["shared-skill"]);
    // Global view remains enabled because disable was local to repoDir
    const globalSkillsView = await caps.listSkills();
    expect(
      globalSkillsView.find((s) => s.name === "global-only")?.enabled,
    ).toBe(true);

    caps.dispose();
    await kernel.dispose();
  });

  it("wires resolved capabilities and plugin ToolProviders into SessionService.createSession and CoreRpcRouter", async () => {
    const homeDir = makeTempDir("mira-home-rpc-");
    const repoDir = makeTempDir("mira-repo-rpc-");
    writeSkill(
      path.join(repoDir, ".mira", "skills"),
      "deploy",
      "---\nname: deploy\ndescription: Deploy workflow\n---\nSteps",
    );

    let capturedSessionOpts: SessionOptions | undefined;
    const stubRuntime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: true,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      supportedApis: () => ["openai-completions"],
      listModels: async () => [{ id: "m1", name: "Model 1", provider: "stub" }],
      createSession: async (opts) => {
        capturedSessionOpts = opts;
        return {
          ref: { runtimeId: "stub", sessionId: "s-1" },
          async *prompt() {
            yield { type: "turn.end", reason: "done" };
          },
          abort: async () => {},
          setModel: async () => {},
          respond: async () => {},
          dispose: async () => {},
        };
      },
      resumeSession: async () => {
        throw new Error("not implemented");
      },
    };

    const toolPlugin = definePlugin({
      id: "demo-tools",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const provider: ToolProvider = {
          id: "demo-tools",
          listTools: () => [
            {
              name: "memory_recall",
              description: "Recall project memory",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            },
          ],
          callTool: async () => ({
            content: [{ type: "text", text: "remembered" }],
          }),
        };
        ctx.contribute(TOOL_EXTENSION_POINT, provider);
        ctx.contribute(SKILL_SOURCE_EXTENSION_POINT, {
          id: "demo-skill-src",
          listSkills: () => [],
        });
        ctx.contribute(CONTEXT_SOURCE_EXTENSION_POINT, {
          id: "demo-ctx-src",
          listContextFiles: () => [
            {
              path: path.join(repoDir, "AGENTS.md"),
              content: "# Repo Rules",
              source: "compat" as const,
            },
          ],
        });
      },
    });

    const kernel = createKernel();
    kernel.services.register("runtime", stubRuntime);
    kernel.register(toolPlugin);
    await kernel.reconcile();

    const configStore = new MiraConfigStore(path.join(homeDir, "config.yml"));
    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
      env: {},
    });
    const models = new ModelService(kernel, { configStore, secrets });
    const caps = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets,
      homeDir,
      miraHomeDir: homeDir,
    });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      caps,
    );

    await router.dispatch("mcp.add", {
      name: "repo-mcp",
      transport: "stdio",
      scope: "project",
      cwd: repoDir,
      command: "echo",
      args: ["hi"],
    });
    await router.dispatch("mcp.trust", { cwd: repoDir });

    const summary = (await router.dispatch("capability.summary", {
      cwd: repoDir,
    })) as {
      mcpServers: { name: string }[];
      skills: { name: string }[];
      pluginTools: { name: string }[];
    };
    expect(summary.mcpServers.map((m) => m.name)).toEqual(["repo-mcp"]);
    expect(summary.skills.map((s) => s.name)).toEqual(
      expect.arrayContaining(["deploy", "team-collaboration"]),
    );
    expect(summary.pluginTools.map((t) => t.name)).toContain("memory_recall");
    expect(summary.pluginTools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["read", "write", "edit", "grep", "glob", "memory_recall"]),
    );

    await router.dispatch("session.create", { cwd: repoDir });
    expect(capturedSessionOpts?.mcpServers?.map((m) => m.name)).toEqual([
      "repo-mcp",
    ]);
    expect(capturedSessionOpts?.skills?.map((s) => s.name)).toEqual(
      expect.arrayContaining(["deploy", "team-collaboration"]),
    );
    expect(capturedSessionOpts?.contextFiles).toEqual([
      { path: path.join(repoDir, "AGENTS.md"), content: "# Repo Rules" },
    ]);
    expect(capturedSessionOpts?.tools?.map((t) => t.name)).toEqual(
      expect.arrayContaining(["read", "write", "edit", "grep", "glob", "memory_recall"]),
    );
    const memTool = capturedSessionOpts!.tools!.find((t) => t.name === "memory_recall")!;
    const toolRes = await memTool.execute({
      id: "call-1",
      arguments: {},
    });
    expect(toolRes).toEqual({
      content: [{ type: "text", text: "remembered" }],
    });

    await sessions.disposeAll();
    caps.dispose();
    models.dispose();
    await kernel.dispose();
  });

  it("manages configurable project rule directories via rules.* RPC and never auto-injects them into session context", async () => {
    const tmp = makeTempDir("mira-rules-");
    const homeDir = path.join(tmp, "home");
    const repoDir = path.join(tmp, "repo");
    const rulesDir = path.join(repoDir, "docs", "guidelines");
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rulesDir, "api-design.md"),
      "# API Design Guidelines\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(rulesDir, "notes.txt"),
      "Internal team notes\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(rulesDir, "diagram.png"),
      "not-markdown",
      "utf8",
    );

    const kernel = createKernel();
    await kernel.reconcile();
    const configStore = new MiraConfigStore(path.join(homeDir, "config.yml"));
    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
      env: {},
    });
    const models = new ModelService(kernel, { configStore, secrets });
    const caps = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets,
      homeDir,
      miraHomeDir: homeDir,
    });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      caps,
    );

    // Passing an absolute path inside the repo normalizes to a portable relative path in .mira/config.yml
    const added = (await router.dispatch("rules.addDir", {
      dir: rulesDir,
      cwd: repoDir,
      scope: "project",
    })) as { dirs: string[]; files: { relativePath: string }[] };
    expect(added.dirs).toEqual(["docs/guidelines"]);
    expect(added.files.map((f) => f.relativePath)).toEqual([
      "docs/guidelines/api-design.md",
      "docs/guidelines/notes.txt",
    ]);

    // Verify capability.summary exposes them for manual @ -> Rules selection
    const summary = (await router.dispatch("capability.summary", {
      cwd: repoDir,
    })) as { ruleDirs: string[]; ruleFiles: { relativePath: string }[] };
    expect(summary.ruleDirs).toEqual(["docs/guidelines"]);
    expect(summary.ruleFiles.map((f) => f.relativePath)).toEqual([
      "docs/guidelines/api-design.md",
      "docs/guidelines/notes.txt",
    ]);

    // Critical: manual rule files must NEVER be auto-injected into session contextFiles
    const resolved = await caps.resolveForSession(repoDir);
    expect(resolved.contextFiles).toEqual([]);

    // Removing the rule directory cleans up .mira/config.yml
    const afterRemove = (await router.dispatch("rules.removeDir", {
      dir: "docs/guidelines",
      cwd: repoDir,
      scope: "project",
    })) as { dirs: string[]; files: unknown[] };
    expect(afterRemove.dirs).toEqual([]);
    expect(afterRemove.files).toEqual([]);

    await sessions.disposeAll();
    caps.dispose();
    models.dispose();
    await kernel.dispose();
  });

  it("synthesizes compat MCP sources, gates in-repo .mcp.json via workspace trust, and wires mcp.probe/login/logout RPCs", async () => {
    const homeDir = makeTempDir("mira-mcp-compat-home-");
    const repoDir = makeTempDir("mira-mcp-compat-repo-");
    const kernel = createKernel();

    const storedOAuthUrls = new Set<string>();
    const openedAuthUrls: string[] = [];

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
        rewind: "none",
        steer: false,
        listModels: true,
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
      hasMcpAuth: (spec) => Boolean(spec.url && storedOAuthUrls.has(spec.url)),
      probeMcpServer: async (spec) => {
        if (spec.url && !storedOAuthUrls.has(spec.url)) {
          return {
            name: spec.name,
            state: "needs-auth",
            toolNames: [],
            hasStoredAuth: false,
          };
        }
        return {
          name: spec.name,
          state: "connected",
          toolNames: ["workers_list", "kv_namespaces"],
          hasStoredAuth: true,
        };
      },
      loginMcpServer: async (spec, opts) => {
        opts?.onAuthorizationUrl?.("https://dash.cloudflare.com/oauth2/auth?state=xyz");
        if (spec.url) storedOAuthUrls.add(spec.url);
        return {
          name: spec.name,
          alreadySignedIn: false,
          toolNames: ["workers_list", "kv_namespaces"],
        };
      },
      logoutMcpServer: async (spec) => {
        const existed = Boolean(spec.url && storedOAuthUrls.delete(spec.url));
        return { removed: existed };
      },
    };
    kernel.services.register("runtime", stubRuntime);

    const compatMcpProvider: McpSourceProvider = {
      id: "test-compat",
      listMcpServers: () => [
        {
          name: "cloudflare-api",
          transport: "http",
          url: "https://mcp.cloudflare.com/mcp",
          enabled: true,
          source: "compat",
          sourceLabel: "Claude (cloudflare)",
          inRepo: false,
        },
        {
          name: "cloudflare-docs",
          transport: "http",
          url: "https://docs.mcp.cloudflare.com/mcp",
          enabled: false,
          source: "compat",
          sourceLabel: "Claude (cloudflare)",
          inRepo: false,
        },
        {
          name: "repo-mcp",
          transport: "stdio",
          command: "npx",
          args: ["-y", "repo-mcp"],
          enabled: true,
          source: "compat",
          sourceLabel: "Project (.mcp.json)",
          inRepo: true,
        },
      ],
    };

    kernel.register(
      definePlugin({
        id: "test-compat-plugin",
        builtin: true,
        name: "Test Compat",
        version: "0.0.1",
        api: "^1",
        extensionPoints: [MCP_SOURCE_EXTENSION_POINT],
        apply(ctx) {
          ctx.contribute(MCP_SOURCE_EXTENSION_POINT, compatMcpProvider);
        },
      }),
    );
    await kernel.reconcile();

    const configStore = new MiraConfigStore(path.join(homeDir, "config.yml"));
    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
      env: {},
    });
    const models = new ModelService(kernel, { configStore, secrets });
    const caps = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets,
      homeDir,
      miraHomeDir: homeDir,
      openExternalUrl: (u) => {
        openedAuthUrls.push(u);
      },
    });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      caps,
    );

    // 1. User-global compat MCP is trusted out-of-the-box; in-repo .mcp.json is untrusted initially;
    //    enabled servers sort ahead of disabled servers (`cloudflare-docs` is at the end).
    const initialList = caps.listMcpServers(repoDir);
    expect(initialList.map((s) => s.name)).toEqual([
      "cloudflare-api",
      "repo-mcp",
      "cloudflare-docs",
    ]);
    const cfApi = initialList.find((s) => s.name === "cloudflare-api")!;
    const cfDocs = initialList.find((s) => s.name === "cloudflare-docs")!;
    const repoMcp = initialList.find((s) => s.name === "repo-mcp")!;

    expect(cfApi.trustState).toBe("not_required");
    expect(cfApi.supportsOAuth).toBe(true);
    expect(cfApi.hasStoredAuth).toBe(false);
    expect(cfDocs.enabled).toBe(false);
    expect(repoMcp.trustState).toBe("untrusted");

    // Pre-trust session only receives cloudflare-api (repo-mcp is gated by trust, cloudflare-docs is disabled)
    const preTrust = await caps.resolveForSession(repoDir);
    expect(preTrust.mcpServers.map((s) => s.name)).toEqual(["cloudflare-api"]);

    // Untrusted repo-mcp refuses mcp.probe until trusted
    await expect(
      router.dispatch("mcp.probe", { name: "repo-mcp", cwd: repoDir }),
    ).rejects.toThrow(/not trusted/);

    // 2. Enabling a compat-disabled MCP in global scope works cleanly
    caps.setMcpServerEnabled({
      name: "cloudflare-docs",
      enabled: true,
      scope: "global",
    });
    expect(
      caps.listMcpServers(repoDir).find((s) => s.name === "cloudflare-docs")
        ?.enabled,
    ).toBe(true);

    // 3. Approving workspace trust unlocks repo-mcp
    caps.trustWorkspaceMcp(repoDir);
    const postTrust = await caps.resolveForSession(repoDir);
    expect(postTrust.mcpServers.map((s) => s.name)).toEqual([
      "cloudflare-api",
      "cloudflare-docs",
      "repo-mcp",
    ]);

    // 4. OAuth probe -> login -> list reflects stored auth -> logout
    const probeBefore = (await router.dispatch("mcp.probe", {
      name: "cloudflare-api",
    })) as { state: string; hasStoredAuth: boolean };
    expect(probeBefore.state).toBe("needs-auth");

    const loginRes = (await router.dispatch("mcp.login", {
      name: "cloudflare-api",
    })) as { alreadySignedIn: boolean; toolNames: string[]; authorizationUrl?: string };
    expect(loginRes.alreadySignedIn).toBe(false);
    expect(loginRes.toolNames).toEqual(["workers_list", "kv_namespaces"]);
    expect(openedAuthUrls).toEqual([
      "https://dash.cloudflare.com/oauth2/auth?state=xyz",
    ]);
    expect(
      caps.listMcpServers().find((s) => s.name === "cloudflare-api")
        ?.hasStoredAuth,
    ).toBe(true);

    const logoutRes = (await router.dispatch("mcp.logout", {
      name: "cloudflare-api",
    })) as { removed: boolean };
    expect(logoutRes.removed).toBe(true);
    expect(
      caps.listMcpServers().find((s) => s.name === "cloudflare-api")
        ?.hasStoredAuth,
    ).toBe(false);

    // 5. Per-tool MCP enable/disable with global -> local layered overrides
    await router.dispatch("mcp.disableTool", {
      name: "cloudflare-api",
      tool: "workers_delete",
      scope: "global",
    });
    await router.dispatch("mcp.disableTool", {
      name: "cloudflare-api",
      tool: "d1_drop",
      scope: "global",
    });
    expect(
      caps.listMcpServers().find((s) => s.name === "cloudflare-api")
        ?.disabledTools,
    ).toEqual(["d1_drop", "workers_delete"]);

    // Re-enable `workers_delete` in local project scope only; global remains disabled
    await router.dispatch("mcp.enableTool", {
      name: "cloudflare-api",
      tool: "workers_delete",
      scope: "local",
      cwd: repoDir,
    });
    expect(
      caps.listMcpServers(repoDir).find((s) => s.name === "cloudflare-api")
        ?.disabledTools,
    ).toEqual(["d1_drop"]);
    expect(
      caps.listMcpServers().find((s) => s.name === "cloudflare-api")
        ?.disabledTools,
    ).toEqual(["d1_drop", "workers_delete"]);

    const resolvedWithToolFilter = await caps.resolveForSession(repoDir);
    expect(
      resolvedWithToolFilter.mcpServers.find((s) => s.name === "cloudflare-api")
        ?.disabledTools,
    ).toEqual(["d1_drop"]);

    await sessions.disposeAll();
    caps.dispose();
    models.dispose();
    await kernel.dispose();
  });
});
