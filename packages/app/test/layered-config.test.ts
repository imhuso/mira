import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_DANGER_FLOOR_RULES,
  checkPerCallModelAllowed,
  clampEffort,
  clampPermissionMode,
  CoreRpcRouter,
  DEPRECATED_CONFIG_REGISTRY,
  KeybindingRegistry,
  LayeredConfigService,
  MiraConfigStore,
  PROMPT_TEMPLATE_IDS,
  PromptTemplateRegistry,
  resolveForRole,
} from "../src/index.ts";

let tempRoot: string;
let homeDir: string;
let miraHomeDir: string;
let globalConfigPath: string;
let projectDir: string;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-c1-test-"));
  homeDir = path.join(tempRoot, "home");
  miraHomeDir = path.join(homeDir, ".mira");
  globalConfigPath = path.join(miraHomeDir, "config.yml");
  projectDir = path.join(tempRoot, "repo");
  fs.mkdirSync(miraHomeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function writeFileEnsure(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("LayeredConfigService & Zod schemas (C1)", () => {
  it("provides built-in defaults for all namespaces", () => {
    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    const cfg = svc.getEffectiveConfig(projectDir);

    expect(cfg.inbox.userPromptFirst).toBe(true);
    expect(cfg.inbox.mergeWindowMs).toBe(1500);
    expect(cfg.inbox.maxItemChars).toBe(6000);
    expect(cfg.agents.default).toBe("task");
    expect(cfg.modelRoles.fast?.model).toBe("fast");
    expect(cfg.team.enabled).toBe(true);
    expect(cfg.team.maxConcurrent).toBe("unlimited");
    expect(cfg.heavyTasks.enabled).toBe(true);
    expect(cfg.heavyTasks.slots).toBe(3);
    expect(cfg.heavyTasks.patterns).toEqual([]);
    expect(cfg.heavyTasks.exclude).toEqual([]);
    expect(cfg.team.maxDepth).toBe(2);
    expect(cfg.team.maxEffort).toBe("high");
    expect(cfg.team.watch.repeatLimit).toBe(3);
    expect(cfg.team.watch.stallMinutes).toBe(15);
    expect(cfg.session.stallMinutes).toBe(10);
    expect(cfg.session.continueShortcut).toBe(".");
    expect(cfg.compaction.methodOrder).toEqual(["shake", "remote", "handoff", "soft"]);
    expect(cfg.compaction.shake.minResultChars).toBe(4000);
    expect(cfg.history.maxEntries).toBe(20_000);
    expect(cfg.composer.shellPrefix).toBe(true);
    expect(cfg.notifications.enabled).toBe(true);
    expect(cfg.notifications.sound).toBe(false);
    expect(cfg.commands.sortByUsage).toBe(true);
    expect(cfg.unattended.autoContinueMax).toBe(50);
    expect(cfg.unattended.stallNoToolTurns).toBe(3);
    expect(cfg.hooks.dangerFloor.rules.length).toBeGreaterThanOrEqual(
      BUILTIN_DANGER_FLOOR_RULES.length,
    );
    expect(cfg.keybindings.agentHub).toBe("Alt+A");
    expect(cfg.compat.omp.enabled).toBe(false);
  });

  it("merges layers in precedence order: default < compat < global < project < local", () => {
    // Compat layer sets maxConcurrent = 3, flow.team = on
    writeFileEnsure(
      path.join(homeDir, ".omp", "agent", "config.yml"),
      `task:\n  maxConcurrent: 3\n  maxEffort: medium\n`,
    );
    writeFileEnsure(
      path.join(projectDir, ".omp", "team", "guard.yml"),
      `flow:\n  team: on\n  tier: light\n`,
    );
    // Global enables compat and sets maxConcurrent = 4
    writeFileEnsure(
      globalConfigPath,
      `compat:\n  omp:\n    enabled: true\nteam:\n  maxConcurrent: 4\n`,
    );
    // Project sets maxConcurrent = 8, rigor.default = strict
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.yml"),
      `team:\n  maxConcurrent: 8\n  rigor:\n    default: strict\n`,
    );
    // Local sets rigor.default = self
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.local.yml"),
      `team:\n  rigor:\n    default: self\n`,
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });

    const expEffort = svc.explain("team.maxEffort", { cwd: projectDir });
    expect(expEffort.value).toBe("medium");
    expect(expEffort.source).toBe("compat");

    const expConcurrent = svc.explain("team.maxConcurrent", { cwd: projectDir });
    expect(expConcurrent.value).toBe(8);
    expect(expConcurrent.source).toBe("project");

    const expRigor = svc.explain("team.rigor.default", { cwd: projectDir });
    expect(expRigor.value).toBe("self");
    expect(expRigor.source).toBe("local");

    const expTeam = svc.explain("team.flow.team", { cwd: projectDir });
    expect(expTeam.value).toBe("on");
    expect(expTeam.source).toBe("compat");
  });

  it("resolves role-overridable keys ({ default, <role> }) across layers", () => {
    writeFileEnsure(
      globalConfigPath,
      `team:\n  watch:\n    stallMinutes:\n      default: 12\n      coder: 20\n`,
    );
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.yml"),
      `team:\n  watch:\n    stallMinutes:\n      reviewer: 8\n`,
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    expect(svc.getValue("team.watch.stallMinutes", { cwd: projectDir, role: "coder" })).toBe(20);
    expect(svc.getValue("team.watch.stallMinutes", { cwd: projectDir, role: "reviewer" })).toBe(8);
    expect(svc.getValue("team.watch.stallMinutes", { cwd: projectDir, role: "qa" })).toBe(12);

    expect(resolveForRole({ default: 10, scout: 5 }, "scout")).toBe(5);
    expect(resolveForRole({ default: 10, scout: 5 }, "unknown")).toBe(10);
    expect(resolveForRole(15, "coder")).toBe(15);
  });

  it("enforces caps for team.maxEffort, permission mode, and team.perCallModel.allow", () => {
    expect(clampEffort("max", "high")).toBe("high");
    expect(clampEffort("hi", "medium")).toBe("medium");
    expect(clampEffort("lo", "high")).toBe("low");
    expect(clampEffort("medium", "xhigh")).toBe("medium");

    expect(clampPermissionMode("turbo", "auto")).toBe("auto");
    expect(clampPermissionMode("review", "auto")).toBe("review");
    expect(clampPermissionMode("auto", "default")).toBe("default");

    expect(
      checkPerCallModelAllowed("openai/gpt-5", {
        enabled: false,
        allow: ["openai/gpt-5"],
      }).allowed,
    ).toBe(false);

    expect(
      checkPerCallModelAllowed("openai/gpt-5", {
        enabled: true,
        allow: ["openai/gpt-5"],
      }).allowed,
    ).toBe(true);

    expect(
      checkPerCallModelAllowed("anthropic/claude-sonnet", {
        enabled: true,
        allow: [],
        parentModel: "anthropic/claude-sonnet",
      }).allowed,
    ).toBe(true);

    expect(
      checkPerCallModelAllowed("unapproved/model", {
        enabled: true,
        allow: ["openai/gpt-5"],
        parentModel: "anthropic/claude-sonnet",
      }).allowed,
    ).toBe(false);
  });

  it("recovers invalid fields individually without blocking valid siblings and reports them in doctor", () => {
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.yml"),
      [
        "team:",
        "  maxConcurrent: not-a-number",
        "  maxDepth: 4",
        "hooks:",
        "  dangerFloor:",
        "    skip:",
        "      repoA:",
        "        - git-push-force",
      ].join("\n"),
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    const cfg = svc.getEffectiveConfig(projectDir);

    // Invalid maxConcurrent falls back to default ("unlimited"), while valid sibling maxDepth (4) is preserved!
    expect(cfg.team.maxConcurrent).toBe("unlimited");
    expect(cfg.team.maxDepth).toBe(4);
    // hooks.dangerFloor.skip in project scope is rejected!
    expect(cfg.hooks.dangerFloor.skip).toEqual({});

    const report = svc.doctor(projectDir);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.key === "team.maxConcurrent")).toBe(true);
    expect(report.issues.some((i) => i.key === "hooks.dangerFloor.skip")).toBe(true);
  });

  it("appends hooks.dangerFloor.rules without allowing project to delete built-in rules", () => {
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.yml"),
      [
        "hooks:",
        "  dangerFloor:",
        "    rules:",
        "      - id: custom-prod-drop",
        "        pattern: 'kubectl delete namespace prod'",
        "        reason: 'Never delete prod namespace'",
      ].join("\n"),
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    const rules = svc.getEffectiveConfig(projectDir).hooks.dangerFloor.rules;
    expect(rules.some((r) => r.id === "rm-rf-root")).toBe(true);
    expect(rules.some((r) => r.id === "custom-prod-drop")).toBe(true);
  });

  it("hot-reloads config files immediately when mtime/size changes", async () => {
    const projFile = path.join(projectDir, ".mira", "config.yml");
    writeFileEnsure(projFile, "team:\n  maxConcurrent: 5\n");

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    expect(svc.getEffectiveConfig(projectDir).team.maxConcurrent).toBe(5);

    // Mutate file on disk without recreating service (advance past same-tick stat coalescing)
    writeFileEnsure(projFile, "team:\n  maxConcurrent: 11\n  maxDepth: 3\n");
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(projFile, future, future);
    await Promise.resolve();

    expect(svc.getEffectiveConfig(projectDir).team.maxConcurrent).toBe(11);
    expect(svc.getEffectiveConfig(projectDir).team.maxDepth).toBe(3);
  });

  it("reads OMP compat layer read-only with custom paths and disables cleanly", () => {
    const customWatch = path.join(tempRoot, "custom-watch.yml");
    writeFileEnsure(customWatch, "repeatLimit: 9\nscriptGuard: false\n");

    writeFileEnsure(
      globalConfigPath,
      `compat:\n  omp:\n    enabled: true\n    paths:\n      teamWatch: "${customWatch}"\n`,
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    expect(svc.explain("team.watch.repeatLimit", { cwd: projectDir }).value).toBe(9);
    expect(svc.explain("team.watch.repeatLimit", { cwd: projectDir }).source).toBe("compat");

    // Writing via Mira writes to Mira config, NEVER to customWatch
    svc.set("team.watch.repeatLimit", 4, { scope: "global" });
    expect(fs.readFileSync(customWatch, "utf8")).toContain("repeatLimit: 9");
    expect(svc.explain("team.watch.repeatLimit", { cwd: projectDir }).value).toBe(4);
    expect(svc.explain("team.watch.repeatLimit", { cwd: projectDir }).source).toBe("global");

    // Disable compat layer
    svc.set("compat.omp.enabled", false, { scope: "global" });
    expect(svc.explain("team.watch.scriptGuard", { cwd: projectDir }).source).toBe("default");
    expect(svc.explain("team.watch.scriptGuard", { cwd: projectDir }).value).toBe(true);
  });

  it("preserves unified namespaces when MiraConfigStore updates legacy keys", () => {
    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    svc.set("team.maxConcurrent", 9, { scope: "global" });
    svc.set("notifications.sound", true, { scope: "global" });

    const legacyStore = new MiraConfigStore(globalConfigPath);
    legacyStore.update((cur) => ({ ...cur, theme: "dark" }));

    const after = svc.getEffectiveConfig();
    expect(after.team.maxConcurrent).toBe(9);
    expect(after.notifications.sound).toBe(true);
    expect(legacyStore.read().theme).toBe("dark");
  });
});

describe("PromptTemplateRegistry & KeybindingRegistry (C1)", () => {
  it("loads all 11 built-in templates and resolves project > global > default with hot reload", () => {
    const registry = new PromptTemplateRegistry({ miraHomeDir });
    const all = registry.list(projectDir);
    expect(all.map((p) => p.id)).toEqual([...PROMPT_TEMPLATE_IDS]);
    expect(all.every((p) => p.source === "default")).toBe(true);

    const globalPrompt = path.join(miraHomeDir, "prompts", "team.rules.md");
    const projectPrompt = path.join(projectDir, ".mira", "prompts", "team.rules.md");

    writeFileEnsure(globalPrompt, "# Global Custom Rules\n");
    const fromGlobal = registry.show("team.rules", projectDir);
    expect(fromGlobal.source).toBe("global");
    expect(fromGlobal.content).toBe("# Global Custom Rules\n");

    writeFileEnsure(projectPrompt, "# Project Custom Rules\n");
    const fromProject = registry.show("team.rules", projectDir);
    expect(fromProject.source).toBe("project");
    expect(fromProject.content).toBe("# Project Custom Rules\n");

    // Reset project override -> falls back to global
    const resetProj = registry.reset("team.rules", {
      scope: "project",
      cwd: projectDir,
    });
    expect(resetProj.source).toBe("global");

    // Reset global override -> falls back to default
    const resetGlobal = registry.reset("team.rules", { scope: "global" });
    expect(resetGlobal.source).toBe("default");
  });

  it("manages keybindings registry defaults, set, and reset", () => {
    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    const kb = new KeybindingRegistry(svc);

    const initial = kb.list();
    expect(initial.map((i) => i.action)).toEqual([
      "agentHub",
      "sessionSwitcher",
      "historySearch",
      "cycleEffort",
      "cyclePermission",
    ]);
    expect(kb.get("agentHub").binding).toBe("Alt+A");

    kb.set("agentHub", "Mod+Shift+A");
    expect(kb.get("agentHub").binding).toBe("Mod+Shift+A");
    expect(kb.get("agentHub").customized).toBe(true);

    kb.reset("agentHub");
    expect(kb.get("agentHub").binding).toBe("Alt+A");
    expect(kb.get("agentHub").customized).toBe(false);
  });
});

describe("CoreRpcRouter config, prompts & keybindings commands", () => {
  it("supports config.get/set/unset/explain/doctor/section and prompts/keybindings via RPC", async () => {
    const kernel = new Kernel();
    const store = new MiraConfigStore(globalConfigPath);
    kernel.services.register("mira.config.store", store, "test");
    const router = new CoreRpcRouter(kernel);

    const setRes = (await router.dispatch("config.set", {
      key: "team.maxConcurrent",
      value: "7",
      scope: "project",
      cwd: projectDir,
    })) as { ok: boolean; value: number; scope: string };
    expect(setRes.ok).toBe(true);
    expect(setRes.value).toBe(7);
    expect(setRes.scope).toBe("project");

    const explained = (await router.dispatch("config.explain", {
      key: "team.maxConcurrent",
      cwd: projectDir,
    })) as { value: number; source: string };
    expect(explained.value).toBe(7);
    expect(explained.source).toBe("project");

    const section = (await router.dispatch("config.section", {
      namespace: "team",
      cwd: projectDir,
    })) as { namespace: string; entries: Array<{ key: string; source: string }> };
    expect(section.namespace).toBe("team");
    expect(
      section.entries.find((e) => e.key === "team.maxConcurrent")?.source,
    ).toBe("project");

    const unsetRes = (await router.dispatch("config.unset", {
      key: "team.maxConcurrent",
      scope: "project",
      cwd: projectDir,
    })) as { ok: boolean; removed: boolean };
    expect(unsetRes.ok).toBe(true);
    expect(unsetRes.removed).toBe(true);

    const afterUnset = (await router.dispatch("config.explain", {
      key: "team.maxConcurrent",
      cwd: projectDir,
    })) as { value: string | number; source: string };
    expect(afterUnset.value).toBe("unlimited");
    expect(afterUnset.source).toBe("default");

    // Clearing team.maxConcurrent in the UI writes 'unlimited' at any writable layer
    for (const scope of ["global", "project", "local"] as const) {
      const res = (await router.dispatch("config.set", {
        key: "team.maxConcurrent",
        value: "unlimited",
        scope,
        cwd: projectDir,
      })) as { ok: boolean; value: unknown; scope: string };
      expect(res.ok).toBe(true);
      expect(res.value).toBe("unlimited");
      expect(res.scope).toBe(scope);
    }

    // Settings page reads config.section for "heavyTasks"
    const heavySection = (await router.dispatch("config.section", {
      namespace: "heavyTasks",
      cwd: projectDir,
    })) as {
      namespace: string;
      entries: Array<{ key: string; value: unknown; allowedScopes: string[] }>;
    };
    expect(heavySection.namespace).toBe("heavyTasks");
    expect(heavySection.entries.map((e) => e.key)).toEqual([
      "heavyTasks.enabled",
      "heavyTasks.slots",
      "heavyTasks.patterns",
      "heavyTasks.exclude",
    ]);
    expect(
      heavySection.entries.find((e) => e.key === "heavyTasks.slots")?.allowedScopes,
    ).toEqual(["global"]);

    const doctorRes = (await router.dispatch("config.doctor", {
      cwd: projectDir,
    })) as { ok: boolean; issues: unknown[] };
    expect(doctorRes.ok).toBe(true);

    const promptsList = (await router.dispatch("prompts.list", {
      cwd: projectDir,
    })) as Array<{ id: string }>;
    expect(promptsList.length).toBe(PROMPT_TEMPLATE_IDS.length);

    const kbList = (await router.dispatch("keybindings.list", {})) as Array<{
      action: string;
    }>;
    expect(kbList.length).toBe(5);
  });

  it("preserves remote and all other unified global config sections across MiraConfigStore rewrites", async () => {
    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    svc.set("remote.enabled", true, { scope: "global" });
    svc.set("remote.port", 44192, { scope: "global" });
    svc.set("presence.awayAfterMinutes", 25, { scope: "global" });
    svc.set("changeGate.sqlScan", false, { scope: "global" });
    svc.set("secretary.maxRunning", 5, { scope: "global" });
    svc.set("remoteControl.approvalRemote", "off", { scope: "global" });
    svc.set("tools.bash.rtk", false, { scope: "global" });
    svc.set("tools.webSearch.provider", "searxng", { scope: "global" });

    // Simulate any legacy MiraConfigStore rewrite (e.g. Desktop reconnect config.set after daemon upgrade)
    const store = new MiraConfigStore(globalConfigPath);
    store.update((cur) => ({ ...cur, theme: "dark" }));

    // Fresh service reading back from disk must still see every section intact
    const freshSvc = new LayeredConfigService({ globalConfigPath, homeDir });
    const remoteEnabled = freshSvc.explain("remote.enabled");
    expect(remoteEnabled.value).toBe(true);
    expect(remoteEnabled.source).toBe("global");
    expect(freshSvc.explain("remote.port").value).toBe(44192);
    expect(freshSvc.explain("presence.awayAfterMinutes").value).toBe(25);
    expect(freshSvc.explain("changeGate.sqlScan").value).toBe(false);
    expect(freshSvc.explain("secretary.maxRunning").value).toBe(5);
    expect(freshSvc.explain("remoteControl.approvalRemote").value).toBe("off");
    expect(freshSvc.explain("tools.bash.rtk").value).toBe(false);
    expect(freshSvc.explain("tools.webSearch.provider").value).toBe("searxng");

    const freshStore = new MiraConfigStore(globalConfigPath);
    expect(freshStore.read().theme).toBe("dark");
  });

  it("reads fresh remote.enabled after LayeredConfigService atomic write even when MiraConfigStore previously cached config", () => {
    const store = new MiraConfigStore(globalConfigPath);
    store.write({ theme: "light" });
    // Populate MiraConfigStore in-memory cache before LayeredConfigService writes remote.enabled
    expect(store.read().theme).toBe("light");
    expect(store.read().remote).toBeUndefined();

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    svc.set("remote.enabled", true, { scope: "global" });

    // Immediate MiraConfigStore.update (e.g. config.set right after remote.enable)
    // must detect the new file inode and preserve remote.enabled
    store.update((cur) => ({ ...cur, theme: "dark" }));

    const freshSvc = new LayeredConfigService({ globalConfigPath, homeDir });
    expect(freshSvc.explain("remote.enabled").value).toBe(true);
    expect(freshSvc.explain("remote.enabled").source).toBe("global");
    expect(new MiraConfigStore(globalConfigPath).read().theme).toBe("dark");
  });
});

describe("config.doctor deprecated registry, --all grouping & config.doctor.fix", () => {
  it("detects every registered deprecated key with category, reason, replacementKey, and fix hint", () => {
    writeFileEnsure(
      globalConfigPath,
      [
        "unattended:",
        "  interceptAsk: true",
        "  autoApprovePlans: false",
        "  broadcast: true",
        "secretary:",
        "  autonomy: auto",
        "  model: anthropic/claude-haiku",
      ].join("\n"),
    );

    writeFileEnsure(
      path.join(projectDir, ".mira", "config.yml"),
      [
        "team:",
        "  flow:",
        "    tier: auto",
        "    escalate:",
        "      paths:",
        "        - packages/security/**",
        "      migrations: true",
        "      reason: Security boundary",
        "  mysterySpelling: true",
        "  maxConcurrent: bad-int",
        "changeGate:",
        "  mode: shadow",
        "  graduateAfter: 10",
        "  maxFiles: 20",
        "  maxLines: 500",
        "  sizeExcludePaths:",
        "    - '**/*.lock'",
        "  reviewPaths:",
        "    - 'src/auth/**'",
        "  requireChecksGreen: true",
        "  requireNonZeroTests: true",
        "  judge:",
        "    enabled: true",
        "    model: fast",
        "hooks:",
        "  dangerFloor:",
        "    skip:",
        "      repoA:",
        "        - rm-rf-root",
      ].join("\n"),
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    const report = svc.doctor(projectDir);
    expect(report.ok).toBe(false);

    const byKey = new Map(report.issues.map((i) => [i.key, i]));

    const expectedDeprecatedKeys = [
      "unattended.interceptAsk",
      "unattended.autoApprovePlans",
      "unattended.broadcast",
      "secretary.autonomy",
      "secretary.model",
      "team.flow.tier",
      "team.flow.escalate",
      "changeGate.mode",
      "changeGate.graduateAfter",
      "changeGate.maxFiles",
      "changeGate.maxLines",
      "changeGate.sizeExcludePaths",
      "changeGate.reviewPaths",
      "changeGate.requireChecksGreen",
      "changeGate.requireNonZeroTests",
      "changeGate.judge",
    ];

    for (const key of expectedDeprecatedKeys) {
      const issue = byKey.get(key);
      expect(issue, `expected deprecated diagnostic for ${key}`).toBeDefined();
      expect(issue?.category).toBe("deprecated");
      expect(issue?.reason).toBe(DEPRECATED_CONFIG_REGISTRY[key]?.reason);
      expect(issue?.fix && issue.fix.length > 0).toBe(true);
      expect(issue?.fixable).toBe(true);
    }

    expect(byKey.get("team.flow.escalate")?.deprecationKind).toBe("moved");
    expect(byKey.get("team.flow.escalate")?.replacementKey).toBe(
      "team.rigor.strict",
    );
    expect(byKey.get("secretary.model")?.deprecationKind).toBe("moved");
    expect(byKey.get("secretary.model")?.replacementKey).toBe(
      "modelRoles.secretary",
    );
    expect(byKey.get("team.flow.tier")?.deprecationKind).toBe("removed");

    // Non-deprecated categories
    expect(byKey.get("team.mysterySpelling")?.category).toBe("unknown");
    expect(byKey.get("team.mysterySpelling")?.fixable).toBe(false);
    expect(byKey.get("team.maxConcurrent")?.category).toBe("invalid");
    expect(byKey.get("team.maxConcurrent")?.fixable).toBe(false);
    expect(byKey.get("hooks.dangerFloor.skip")?.category).toBe("scope");
    expect(byKey.get("hooks.dangerFloor.skip")?.fixable).toBe(false);
  });

  it("supports dry-run preview without modifying disk, then migrates escalate union with YAML comment and writes timestamped backup", () => {
    const projectConfigFile = path.join(projectDir, ".mira", "config.yml");
    const originalYaml = [
      "# Project team policy",
      "team:",
      "  maxConcurrent: 5",
      "  rigor:",
      "    strict:",
      "      paths:",
      "        - src/existing/**",
      "        - src/shared/**",
      "  flow:",
      "    tier: full",
      "    escalate:",
      "      paths:",
      "        - src/shared/**",
      "        - db/migrations/**",
      "      migrations: true",
      "      reason: Core auth and schema changes require strict review",
      "  unknownCustomFlag: 123",
      "changeGate:",
      "  mode: enforce",
      "  maxFiles: 25",
      "  blockedPaths:",
      "    - deploy/**",
      "",
    ].join("\n");
    writeFileEnsure(projectConfigFile, originalYaml);

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });

    // 1. Dry-run must not write files or create backups
    const dryPlan = svc.doctorFix({ cwd: projectDir, dryRun: true });
    expect(dryPlan.dryRun).toBe(true);
    expect(dryPlan.actionCount).toBe(4);
    expect(dryPlan.changedFiles).toEqual([]);
    expect(dryPlan.backups).toEqual([]);
    expect(fs.readFileSync(projectConfigFile, "utf8")).toBe(originalYaml);
    expect(
      fs
        .readdirSync(path.dirname(projectConfigFile))
        .filter((f) => f.includes(".bak.")),
    ).toEqual([]);
    // Non-deterministic unknown key remains listed in dry-run remainingIssues
    expect(
      dryPlan.remainingIssues.map((i) => i.key),
    ).toEqual(["team.unknownCustomFlag"]);

    // 2. Apply migrations
    const applied = svc.doctorFix({ cwd: projectDir, dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.actionCount).toBe(4);
    expect(applied.changedFiles).toEqual([projectConfigFile]);
    expect(applied.backups.length).toBe(1);

    const backupFile = applied.backups[0]!;
    expect(backupFile).toMatch(/config\.yml\.bak\.\d{8}-\d{6}$/);
    expect(fs.existsSync(backupFile)).toBe(true);
    expect(fs.readFileSync(backupFile, "utf8")).toBe(originalYaml);

    const updatedYaml = fs.readFileSync(projectConfigFile, "utf8");
    // Preserves file header comment and sibling settings
    expect(updatedYaml).toContain("# Project team policy");
    expect(updatedYaml).toContain(
      "Core auth and schema changes require strict review",
    );
    // Pruned obsolete keys & empty team.flow parent
    expect(updatedYaml).not.toContain("escalate:");
    expect(updatedYaml).not.toContain("tier:");
    expect(updatedYaml).not.toContain("flow:");
    expect(updatedYaml).not.toContain("maxFiles:");
    expect(updatedYaml).not.toContain("mode: enforce");
    // Untouched unknown key and valid sibling keys remain intact
    expect(updatedYaml).toContain("unknownCustomFlag: 123");
    expect(updatedYaml).toContain("deploy/**");

    const effective = svc.getEffectiveConfig(projectDir);
    expect(effective.team.maxConcurrent).toBe(5);
    expect(effective.team.rigor.strict?.migrations).toBe(true);
    expect(effective.team.rigor.strict?.paths).toEqual([
      "src/existing/**",
      "src/shared/**",
      "db/migrations/**",
    ]);
    expect(effective.changeGate.blockedPaths).toEqual(["deploy/**"]);

    // Subsequent doctor only reports the untouched unknown key
    const afterDoctor = svc.doctor(projectDir);
    expect(afterDoctor.issues.map((i) => i.key)).toEqual([
      "team.unknownCustomFlag",
    ]);
  });

  it("never touches values it cannot migrate deterministically", () => {
    const projectConfigFile = path.join(projectDir, ".mira", "config.yml");
    const raw = [
      "team:",
      "  flow:",
      "    escalate: invalid-scalar-shape",
      "secretary:",
      "  model: fast",
      "",
    ].join("\n");
    writeFileEnsure(projectConfigFile, raw);

    // Global already defines modelRoles.secretary, so even a global secretary.model conflict won't overwrite it
    writeFileEnsure(
      globalConfigPath,
      [
        "modelRoles:",
        "  secretary:",
        "    model: openai/gpt-5",
        "secretary:",
        "  model: anthropic/claude-haiku",
        "",
      ].join("\n"),
    );

    const svc = new LayeredConfigService({ globalConfigPath, homeDir });
    const res = svc.doctorFix({ cwd: projectDir, dryRun: false });
    expect(res.actionCount).toBe(0);
    expect(res.changedFiles).toEqual([]);
    expect(res.backups).toEqual([]);
    expect(fs.readFileSync(projectConfigFile, "utf8")).toBe(raw);
    expect(res.remainingIssues.map((i) => i.key).sort()).toEqual([
      "secretary.model",
      "secretary.model",
      "team.flow.escalate",
    ]);
  });

  it("checks global plus all registered workspaces with --all via RPC without duplicating global issues", async () => {
    const repoB = path.join(tempRoot, "repo-b");
    fs.mkdirSync(repoB, { recursive: true });

    writeFileEnsure(
      globalConfigPath,
      ["secretary:", "  autonomy: manual", ""].join("\n"),
    );
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.yml"),
      ["changeGate:", "  requireNonZeroTests: true", ""].join("\n"),
    );
    writeFileEnsure(
      path.join(repoB, ".mira", "config.local.yml"),
      ["team:", "  flow:", "    tier: light", ""].join("\n"),
    );

    const kernel = new Kernel();
    const store = new MiraConfigStore(globalConfigPath);
    kernel.services.register("mira.config.store", store, "test");
    kernel.services.register(
      "config.layered",
      new LayeredConfigService({ globalConfigPath, homeDir }),
      "test",
    );
    const router = new CoreRpcRouter(kernel);
    await router.dispatch("workspace.add", { path: projectDir });
    await router.dispatch("workspace.add", { path: repoB });

    const doctorAll = (await router.dispatch("config.doctor", {
      all: true,
    })) as {
      ok: boolean;
      issues: Array<{ key: string; filePath?: string }>;
      groups: Array<{
        filePath: string;
        layer: string;
        issues: Array<{ key: string }>;
      }>;
    };

    expect(doctorAll.ok).toBe(false);
    expect(doctorAll.issues.map((i) => i.key)).toEqual([
      "secretary.autonomy",
      "changeGate.requireNonZeroTests",
      "team.flow.tier",
    ]);
    expect(doctorAll.groups.length).toBe(3);

    const fixAll = (await router.dispatch("config.doctor.fix", {
      all: true,
      dryRun: false,
    })) as {
      ok: boolean;
      actionCount: number;
      backups: string[];
      remainingIssues: unknown[];
    };
    expect(fixAll.ok).toBe(true);
    expect(fixAll.actionCount).toBe(3);
    expect(fixAll.backups.length).toBe(3);
    expect(fixAll.remainingIssues).toEqual([]);

    const afterAll = (await router.dispatch("config.doctor", {
      all: true,
    })) as { ok: boolean; issues: unknown[] };
    expect(afterAll.ok).toBe(true);
    expect(afterAll.issues).toEqual([]);
  });

  it("supports team.maxConcurrent 'unlimited' and arbitrary >=1 integers, plus heavyTasks.* with global-only slots", () => {
    const svc = new LayeredConfigService({ globalConfigPath, homeDir });

    // Default values & keyDoc metadata
    expect(svc.explain("team.maxConcurrent").value).toBe("unlimited");
    expect(svc.explain("team.maxConcurrent").description?.zh).toContain("unlimited");
    expect(svc.explain("team.maxConcurrent").description?.en).toContain("unlimited");
    expect(svc.explain("heavyTasks.enabled").value).toBe(true);
    expect(svc.explain("heavyTasks.slots").value).toBe(3);
    expect(svc.explain("heavyTasks.slots").allowedScopes).toEqual(["global"]);
    expect(svc.explain("heavyTasks.patterns").value).toEqual([]);
    expect(svc.explain("heavyTasks.exclude").value).toEqual([]);

    // CLI string coercion: unlimited, arbitrary int > 64, and back to unlimited
    const set120 = svc.set("team.maxConcurrent", "120", { scope: "global" });
    expect(set120.value).toBe(120);
    expect(svc.getEffectiveConfig(projectDir).team.maxConcurrent).toBe(120);

    const setUnlimited = svc.set("team.maxConcurrent", "unlimited", { scope: "global" });
    expect(setUnlimited.value).toBe("unlimited");
    expect(svc.getEffectiveConfig(projectDir).team.maxConcurrent).toBe("unlimited");

    // Explicit project override still caps that project while global stays unlimited
    svc.set("team.maxConcurrent", "4", { scope: "project", cwd: projectDir });
    expect(svc.explain("team.maxConcurrent", { cwd: projectDir }).value).toBe(4);
    expect(svc.explain("team.maxConcurrent", { cwd: projectDir }).source).toBe("project");
    expect(svc.explain("team.maxConcurrent").value).toBe("unlimited");

    // Invalid maxConcurrent values rejected by set()
    expect(() => svc.set("team.maxConcurrent", "0", { scope: "global" })).toThrow(/Invalid value/);
    expect(() => svc.set("team.maxConcurrent", "-3", { scope: "global" })).toThrow(/Invalid value/);
    expect(() => svc.set("team.maxConcurrent", "invalid", { scope: "global" })).toThrow(/Invalid value/);

    // heavyTasks.slots is global-only; patterns/exclude/enabled are project-declarable
    expect(svc.set("heavyTasks.slots", "6", { scope: "global" }).value).toBe(6);
    expect(() =>
      svc.set("heavyTasks.slots", "8", { scope: "project", cwd: projectDir }),
    ).toThrow(/cannot be set in "project" scope/);
    expect(() =>
      svc.set("heavyTasks.slots", "8", { scope: "local", cwd: projectDir }),
    ).toThrow(/cannot be set in "local" scope/);

    svc.set("heavyTasks.patterns", '["cargo\\\\s+bench"]', {
      scope: "project",
      cwd: projectDir,
    });
    svc.set("heavyTasks.exclude", '["vitest\\\\s+run\\\\s+fast"]', {
      scope: "project",
      cwd: projectDir,
    });
    const projCfg = svc.getEffectiveConfig(projectDir);
    expect(projCfg.heavyTasks.slots).toBe(6);
    expect(projCfg.heavyTasks.patterns).toEqual(["cargo\\s+bench"]);
    expect(projCfg.heavyTasks.exclude).toEqual(["vitest\\s+run\\s+fast"]);

    // Hand-edited project and local heavyTasks.slots are both flagged as scope violations and ignored
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.yml"),
      "heavyTasks:\n  slots: 12\n  patterns:\n    - 'make\\s+all'\n",
    );
    writeFileEnsure(
      path.join(projectDir, ".mira", "config.local.yml"),
      "heavyTasks:\n  slots: 20\n  exclude:\n    - 'echo'\n",
    );
    svc.invalidateCache();
    const afterHandEdit = svc.getEffectiveConfig(projectDir);
    expect(afterHandEdit.heavyTasks).toEqual({
      enabled: true,
      slots: 6,
      patterns: ["make\\s+all"],
      exclude: ["echo"],
    });
    const doc = svc.doctor(projectDir);
    expect(
      doc.issues.some(
        (i) => i.key === "heavyTasks.slots" && i.layer === "project" && i.category === "scope",
      ),
    ).toBe(true);
    expect(
      doc.issues.some(
        (i) => i.key === "heavyTasks.slots" && i.layer === "local" && i.category === "scope",
      ),
    ).toBe(true);

    // OMP compat layer supports both 'unlimited' and integers > 64
    writeFileEnsure(
      path.join(homeDir, ".omp", "agent", "config.yml"),
      "task:\n  maxConcurrent: 128\n",
    );
    writeFileEnsure(
      globalConfigPath,
      "compat:\n  omp:\n    enabled: true\n",
    );
    expect(svc.explain("team.maxConcurrent").value).toBe(128);
    expect(svc.explain("team.maxConcurrent").source).toBe("compat");

    writeFileEnsure(
      path.join(homeDir, ".omp", "agent", "config.yml"),
      "task:\n  maxConcurrent: unlimited\n",
    );
    svc.invalidateCache();
    expect(svc.explain("team.maxConcurrent").value).toBe("unlimited");
  });
});
