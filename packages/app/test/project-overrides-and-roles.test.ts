import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeProjectStorageId,
  CoreRpcRouter,
  createSecretService,
  externalProjectDir,
  InMemorySecretBackend,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  resolveCanonicalProjectRoot,
  RoleRegistry,
  SessionService,
  TeamModeService,
  WorkspaceCapabilityService,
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

function createStubRuntime(): AgentRuntime {
  const caps: RuntimeCapabilities = {
    subagents: true,
    sessionResume: false,
    thinkingStream: true,
    approvalCallback: false,
    mcp: true,
    modelSwitching: true,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: true,
    permissionModes: ["review", "default", "auto", "turbo"],
  };
  return {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => ["openai-completions"],
    async listModels() {
      return [];
    },
    async createSession(): Promise<RuntimeSession> {
      return {
        ref: { runtimeId: "stub", sessionId: "s-stub" },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not used");
    },
  };
}

describe("Out-of-repo project overrides, worktree sharing, role CRUD, team profile & compat", () => {
  it("stores local project overrides outside the Git repo (zero git status pollution) and shares across linked Git worktrees", async () => {
    const home = makeTempDir("mira-home-");
    const miraHome = path.join(home, ".mira");
    const repoMain = path.join(makeTempDir("mira-repo-"), "demo-app");
    const worktreeRoot = makeTempDir("mira-wt-");
    const wtPath = path.join(worktreeRoot, "feat-123");

    fs.mkdirSync(repoMain, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoMain });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoMain,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoMain });
    fs.writeFileSync(path.join(repoMain, "README.md"), "# Demo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoMain });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoMain });
    execFileSync(
      "git",
      ["worktree", "add", "-b", "feat/123", wtPath, "HEAD"],
      { cwd: repoMain },
    );

    // Canonical project root collapses worktree back to main repo root
    expect(resolveCanonicalProjectRoot(wtPath)).toBe(
      resolveCanonicalProjectRoot(repoMain),
    );
    expect(computeProjectStorageId(wtPath)).toBe(
      computeProjectStorageId(repoMain),
    );

    const kernel = createKernel();
    kernel.services.register("runtime", createStubRuntime());
    const configPath = path.join(miraHome, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
      env: {},
    });
    const models = new ModelService(kernel, { configStore, secrets });
    const caps = new WorkspaceCapabilityService(kernel, {
      configStore,
      secrets,
      miraHomeDir: miraHome,
      homeDir: home,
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

    // 1. Write global prompt via context.globalPrompt.set
    await router.dispatch("context.globalPrompt.set", {
      content: "# Global Rules\nAlways keep code clean.",
    });
    const gp = (await router.dispatch("context.globalPrompt.get", {})) as {
      exists: boolean;
      content: string;
    };
    expect(gp.exists).toBe(true);
    expect(gp.content).toContain("# Global Rules");

    // 2. Override context, team policy, role, team profile, MCP, and rule dir in `local` scope on repoMain
    await router.dispatch("config.set", {
      key: "context.compat.claudeProject",
      value: false,
      scope: "local",
      cwd: repoMain,
    });
    await router.dispatch("config.set", {
      key: "team.guard.forbidRoles",
      value: ["reviewer", "qa"],
      scope: "local",
      cwd: repoMain,
    });
    await router.dispatch("team.role.save", {
      name: "task",
      description: "Project-overridden task",
      body: "Follow demo-app conventions.",
      thinkingLevel: "high",
      autoloadSkills: "deploy-check",
      scope: "local",
      cwd: repoMain,
    });
    await router.dispatch("team.profile.set", {
      content: "# Demo App Team Profile\n- Single coder only.",
      scope: "local",
      cwd: repoMain,
    });
    await router.dispatch("mcp.add", {
      name: "local-db",
      transport: "stdio",
      command: "echo",
      args: ["db"],
      scope: "local",
      cwd: repoMain,
    });

    // 3. CRITICAL: Git working tree in BOTH repoMain and wtPath must remain 100% clean!
    const mainGitStatus = execFileSync(
      "git",
      ["status", "--porcelain"],
      { cwd: repoMain, encoding: "utf8" },
    ).trim();
    const wtGitStatus = execFileSync(
      "git",
      ["status", "--porcelain"],
      { cwd: wtPath, encoding: "utf8" },
    ).trim();
    expect(mainGitStatus).toBe("");
    expect(wtGitStatus).toBe("");
    expect(fs.existsSync(path.join(repoMain, ".mira"))).toBe(false);
    expect(fs.existsSync(externalProjectDir(repoMain, miraHome))).toBe(true);

    // 4. Linked worktree automatically inherits the exact same project overrides!
    const wtExplain = (await router.dispatch("config.explain", {
      key: "context.compat.claudeProject",
      cwd: wtPath,
    })) as { value: boolean; source: string };
    expect(wtExplain.value).toBe(false);
    expect(wtExplain.source).toBe("local");

    const wtTask = (await router.dispatch("team.role.get", {
      name: "task",
      cwd: wtPath,
    })) as {
      source: string;
      description: string;
      hasLowerFallback: boolean;
      lowerSource: string;
      autoloadSkills: string[];
    };
    expect(wtTask.source).toBe("local-mira");
    expect(wtTask.description).toBe("Project-overridden task");
    expect(wtTask.hasLowerFallback).toBe(true);
    expect(wtTask.lowerSource).toBe("builtin");
    expect(wtTask.autoloadSkills).toEqual(["deploy-check"]);

    const wtRoles = (await router.dispatch("team.roles", {
      cwd: wtPath,
    })) as Array<{ name: string; forbiddenByGuard?: boolean }>;
    expect(
      wtRoles.find((r) => r.name === "reviewer")?.forbiddenByGuard,
    ).toBe(true);

    const wtProfile = (await router.dispatch("team.profile.get", {
      cwd: wtPath,
    })) as { source: string; content: string };
    expect(wtProfile.source).toBe("local");
    expect(wtProfile.content).toContain("Demo App Team Profile");

    // Local user-added MCP is trusted without repo trust prompt
    const wtMcp = (await router.dispatch("mcp.list", {
      cwd: wtPath,
    })) as Array<{ name: string; trustState: string }>;
    expect(wtMcp.find((m) => m.name === "local-db")?.trustState).toBe(
      "not_required",
    );

    // 5. Deleting project role override & resetting profile restores global/builtin inheritance
    const delRes = (await router.dispatch("team.role.delete", {
      name: "task",
      scope: "local",
      cwd: wtPath,
    })) as { removed: boolean; fallbackRole?: { source: string } };
    expect(delRes.removed).toBe(true);
    expect(delRes.fallbackRole?.source).toBe("builtin");

    await router.dispatch("team.profile.reset", {
      scope: "local",
      cwd: wtPath,
    });
    const resetProfile = (await router.dispatch("team.profile.get", {
      cwd: wtPath,
    })) as { source: string };
    expect(resetProfile.source).toBe("none");

    await sessions.disposeAll();
    caps.dispose();
    models.dispose();
    await kernel.dispose();
  });

  it("merges global parent guard.yml, project .omp/config.yml modelRoles, null rule muting, forbidRoles prefix blocking, and compat profile.md", async () => {
    const home = makeTempDir("mira-compat-home-");
    const proj = makeTempDir("mira-compat-proj-");
    const globalConfigPath = path.join(home, ".mira", "config.yml");

    // Global ~/.omp/agent/config.yml + ~/.omp/agent/team/guard.yml
    fs.mkdirSync(path.join(home, ".omp", "agent", "team"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "config.yml"),
      [
        "modelRoles:",
        "  team_coder: magpie/group/team-coder-medium",
        "  smol: magpie/group/team-chore",
        "modelTags:",
        "  team_coder:",
        "    name: 编码·常规",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "team", "guard.yml"),
      [
        "writePaths:",
        "  apps/: coder-ui",
        "  packages/: coder",
        "commands:",
        "  mvn: coder",
        "localHttp: qa",
      ].join("\n"),
    );

    // Project <proj>/.omp/config.yml + <proj>/.omp/team/guard.yml + <proj>/.omp/team/profile.md
    fs.mkdirSync(path.join(proj, ".omp", "team"), { recursive: true });
    fs.writeFileSync(
      path.join(proj, ".omp", "config.yml"),
      [
        "modelRoles:",
        "  team_re: magpie/grok/grok-4.7",
        "  smol: magpie/group/team-scout",
        "modelTags:",
        "  team_re:",
        "    name: 逆向",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(proj, ".omp", "team", "guard.yml"),
      [
        "forbidRoles:",
        "  - reviewer",
        "  - qa",
        "writePaths:",
        "  apps/: null",
        "  re/: re",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(proj, ".omp", "team", "profile.md"),
      "# Project Compat Profile\nNo reviewer or QA.",
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir: home });
    const kernel = createKernel();
    kernel.services.register("config.layered", svc);

    // Out of the box (`compat.omp.enabled` defaults to false), external ~/.omp/agent/agents
    // are NOT loaded — clean installs only expose the 5 non-deletable built-in roles.
    fs.mkdirSync(path.join(home, ".omp", "agent", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "agents", "scout.md"),
      "---\nname: scout\ndescription: Custom omp scout without read-only key\n---\nExplore only.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "agents", "reviewer-claude.md"),
      "---\nname: reviewer-claude\ndescription: Claude reviewer variant\n---\nReview only.\n",
      "utf8",
    );

    const configStore = new MiraConfigStore(globalConfigPath);
    const rolesDefault = new RoleRegistry(kernel, { configStore, homeDir: home });
    const cleanInstallRoles = await rolesDefault.discoverRoles(proj);
    expect(cleanInstallRoles.map((r) => r.name).sort()).toEqual([
      "browser",
      "qa",
      "reviewer",
      "scout",
      "security-reviewer",
      "sonic",
      "task",
    ]);
    expect(cleanInstallRoles.every((r) => r.source === "builtin")).toBe(true);

    // Once opted in via `compat.omp.enabled: true`, external compat files merge cleanly
    svc.set("compat.omp.enabled", true, { scope: "global" });
    const eff = svc.getEffectiveConfig(proj);

    // 1. Project .omp/config.yml merges onto global .omp/agent/config.yml without wiping global entries
    expect(eff.modelRoles.team_coder).toEqual({
      model: "magpie/group/team-coder-medium",
      label: "编码·常规",
    });
    expect(eff.modelRoles.team_re).toEqual({
      model: "magpie/grok/grok-4.7",
      label: "逆向",
    });
    expect(eff.modelRoles.smol?.model).toBe("magpie/group/team-scout");

    // 2. Global parent guard + project subclass guard with `null` muting and `forbidRoles`
    expect(eff.team.guard.writePaths).toEqual({
      "apps/": null,
      "packages/": "coder",
      "re/": "re",
    });
    expect(eff.team.guard.forbidRoles).toEqual(["reviewer", "qa"]);
    expect(eff.team.guard.localHttp).toBe("qa");
    expect(eff.team.guard.commands).toEqual({ mvn: "coder" });

    // 3. Lead guard enforces forbidRoles (including hyphenated variants like reviewer-claude) even when team mode is off,
    //    and skips muted `apps/: null` while enforcing `packages/: coder` when team mode is on!
    kernel.services.register("mira.config.store", configStore);
    const discoveredCompatRoles = await rolesDefault.discoverRoles(proj);
    expect(
      discoveredCompatRoles.find((r) => r.name === "scout")?.readOnly,
    ).toBe(true);
    expect(
      discoveredCompatRoles.find((r) => r.name === "reviewer-claude")?.readOnly,
    ).toBe(true);
    const teamMode = new TeamModeService(kernel);
    const guardHook = teamMode.createLeadGuardHook();

    // Even with team mode off, dispatching reviewer-claude is blocked by forbidRoles!
    const blockedVariant = await guardHook.run({
      phase: "tool.before",
      sessionId: "lead-1",
      cwd: proj,
      toolName: "task",
      args: {
        tasks: [{ agent: "reviewer-claude", assignment: "Review PR" }],
      },
    });
    expect(blockedVariant.allow).toBe(false);
    expect(blockedVariant.reason).toContain("forbidRoles");

    // Top-level agent inherited by tasks[] items omitting agent is also blocked by forbidRoles
    const blockedTopLevel = await guardHook.run({
      phase: "tool.before",
      sessionId: "lead-1",
      cwd: proj,
      toolName: "task",
      args: {
        agent: "reviewer-claude",
        tasks: [{ task: "Review PR via top-level agent" }],
      },
    });
    expect(blockedTopLevel.allow).toBe(false);
    expect(blockedTopLevel.reason).toContain("forbidRoles");

    // Legacy single-task shorthand with top-level role is also blocked by forbidRoles
    const blockedShorthand = await guardHook.run({
      phase: "tool.before",
      sessionId: "lead-1",
      cwd: proj,
      toolName: "task",
      args: {
        role: "reviewer-claude",
        prompt: "Review PR via shorthand",
      },
    });
    expect(blockedShorthand.allow).toBe(false);
    expect(blockedShorthand.reason).toContain("forbidRoles");

    // Item-level allowed role overrides a forbidden top-level agent and is not blocked by forbidRoles
    const overriddenToAllowed = await guardHook.run({
      phase: "tool.before",
      sessionId: "lead-1",
      cwd: proj,
      toolName: "task",
      args: {
        agent: "reviewer-claude",
        tasks: [{ agent: "coder", task: "Implement fix" }],
      },
    });
    expect(overriddenToAllowed.reason ?? "").not.toContain("forbidRoles");
    expect(overriddenToAllowed.allow).toBe(true);

    // RoleRegistry also blocks resolveForDispatch on forbidden roles
    await expect(
      rolesDefault.resolveForDispatch({ roleName: "reviewer", cwd: proj }),
    ).rejects.toThrow(/forbidRoles/);

    // Compat profile.md is automatically discovered
    const compatProfile = teamMode.getTeamProfile(proj);
    expect(compatProfile.source).toBe("compat");
    expect(compatProfile.content).toContain("Project Compat Profile");

    // Turn on team mode and verify command + localHttp guard rules
    await teamMode.setMode({ sessionId: "lead-1", mode: "on", cwd: proj });
    const blockedMvn = await guardHook.run({
      phase: "tool.before",
      sessionId: "lead-1",
      cwd: proj,
      toolName: "bash",
      args: { command: "mvn test" },
    });
    expect(blockedMvn.allow).toBe(false);
    expect(blockedMvn.reason).toContain("coder");

    const blockedLocalHttp = await guardHook.run({
      phase: "tool.before",
      sessionId: "lead-1",
      cwd: proj,
      toolName: "bash",
      args: { command: "curl -s http://localhost:3000/api/health" },
    });
    expect(blockedLocalHttp.allow).toBe(false);
    expect(blockedLocalHttp.reason).toContain("qa");

    teamMode.dispose();
    await kernel.dispose();
  });

  it("imports leadPathsAlways via omp-compat and enforces it for root sessions even when team mode is off", async () => {
    const tmp = makeTempDir("mira-lead-paths-always-");
    const home = path.join(tmp, "home");
    const miraHome = path.join(tmp, "mira-home");
    const proj = path.join(tmp, "repo");
    fs.mkdirSync(path.join(home, ".omp", "agent", "team"), { recursive: true });
    fs.mkdirSync(path.join(proj, ".omp", "team"), { recursive: true });

    // Global guard.yml defines a base leadPathsAlways
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "team", "guard.yml"),
      ["leadPathsAlways:", "  - legacy/"].join("\n"),
      "utf8",
    );

    // Project guard.yml overrides leadPathsAlways (global base, project override)
    fs.writeFileSync(
      path.join(proj, ".omp", "team", "guard.yml"),
      ["leadPathsAlways:", "  - server/"].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    const svc = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: home,
    });
    svc.set("compat.omp.enabled", true, { scope: "global" });
    kernel.services.register("config.layered", svc);

    const eff = svc.getEffectiveConfig(proj);
    expect(eff.team.guard.leadPathsAlways).toEqual(["server/"]);

    // Mock agents service so subagent session is recognized
    kernel.services.register("agents", {
      getByChildSessionId: (sid: string) =>
        sid === "subagent-1" ? { id: "a1", name: "coder-1", childSessionId: "subagent-1" } : undefined,
    });

    const teamMode = new TeamModeService(kernel);
    expect(teamMode.getStatus("root-1", proj).mode).toBe("off");

    // Root session prompt section still injects concise end-turn rule when team mode is off
    const offPrompt = teamMode.buildTeamPromptSection("root-1", proj);
    expect(offPrompt).toBeDefined();
    expect(offPrompt).toContain("end your turn");
    expect(offPrompt).not.toContain("Current team mode: **on**");

    const guardHook = teamMode.createLeadGuardHook();

    // 1. Team mode off: root session editing server/x is blocked and told to delegate to a subagent
    const blockedEdit = await guardHook.run({
      phase: "tool.before",
      sessionId: "root-1",
      cwd: proj,
      toolName: "edit",
      args: { path: "server/x.ts" },
    });
    expect(blockedEdit.allow).toBe(false);
    expect(blockedEdit.reason).toContain("leadPathsAlways");
    expect(blockedEdit.reason).toContain("Delegate work on this path via `task`");

    // Also blocks read / grep / glob / bash referencing server/
    const blockedRead = await guardHook.run({
      phase: "tool.before",
      sessionId: "root-1",
      cwd: proj,
      toolName: "read",
      args: { path: "server/app.ts" },
    });
    expect(blockedRead.allow).toBe(false);

    const blockedGrep = await guardHook.run({
      phase: "tool.before",
      sessionId: "root-1",
      cwd: proj,
      toolName: "grep",
      args: { path: "server", pattern: "foo" },
    });
    expect(blockedGrep.allow).toBe(false);

    const blockedBash = await guardHook.run({
      phase: "tool.before",
      sessionId: "root-1",
      cwd: proj,
      toolName: "bash",
      args: { command: "cat server/x.ts" },
    });
    expect(blockedBash.allow).toBe(false);

    // 2. Subagent editing server/x is allowed
    const subagentAllowed = await guardHook.run({
      phase: "tool.before",
      sessionId: "subagent-1",
      cwd: proj,
      toolName: "edit",
      args: { path: "server/x.ts" },
    });
    expect(subagentAllowed.allow).toBe(true);

    // 3. Root session editing non-prefix path is allowed when team mode is off
    const nonPrefixAllowed = await guardHook.run({
      phase: "tool.before",
      sessionId: "root-1",
      cwd: proj,
      toolName: "edit",
      args: { path: "docs/readme.md" },
    });
    expect(nonPrefixAllowed.allow).toBe(true);

    teamMode.dispose();
    await kernel.dispose();
  });

  it("supports frontmatter label strings, localized labels maps, and built-in role labels", async () => {
    const tmp = makeTempDir("mira-role-labels-");
    const home = path.join(tmp, "home");
    const globalConfigPath = path.join(home, ".mira", "config.yml");
    fs.mkdirSync(path.dirname(globalConfigPath), { recursive: true });
    fs.writeFileSync(globalConfigPath, "theme: system\n", "utf8");

    const kernel = createKernel();
    const configStore = new MiraConfigStore(globalConfigPath);
    const roles = new RoleRegistry(kernel, { configStore, homeDir: home });

    // 1. Built-in roles keep clean English keys in Core (UI owns built-in i18n)
    const initial = await roles.discoverRoles();
    const scout = initial.find((r) => r.name === "scout");
    expect(scout?.name).toBe("scout");
    expect(scout?.label).toBe("scout");
    expect(scout?.labels).toBeUndefined();

    // 2. Saving a custom role with a single-string label persists it in frontmatter
    const savedSingle = await roles.saveRole({
      name: "coder-lite",
      label: "编码·简单",
      description: "Lightweight edits",
      body: "Do simple mechanical edits.",
      scope: "global",
    });
    expect(savedSingle.label).toBe("编码·简单");
    expect(savedSingle.labels).toBeUndefined();

    // 3. Updating body without passing label preserves the existing label
    const updatedBody = await roles.saveRole({
      name: "coder-lite",
      description: "Lightweight edits v2",
      body: "Do simple mechanical edits v2.",
      scope: "global",
    });
    expect(updatedBody.label).toBe("编码·简单");

    // 4. Saving a localized label map works and round-trips through YAML frontmatter
    const savedI18n = await roles.saveRole({
      name: "coder-lite",
      label: { "zh-CN": "编码·简单", en: "Simple Coder" },
      description: "Lightweight edits v2",
      body: "Do simple mechanical edits v2.",
      scope: "global",
    });
    expect(savedI18n.labels).toEqual({
      "zh-CN": "编码·简单",
      en: "Simple Coder",
    });
    expect(savedI18n.label).toBe("Simple Coder");

    // 5. Clearing label with null reverts back to role name
    const cleared = await roles.saveRole({
      name: "coder-lite",
      label: null,
      description: "Lightweight edits v2",
      body: "Do simple mechanical edits v2.",
      scope: "global",
    });
    expect(cleared.label).toBe("coder-lite");
    expect(cleared.labels).toBeUndefined();

    await kernel.dispose();
  });
});
