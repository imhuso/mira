import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addQaRole } from "./qa-role.ts";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type { KvStore, Store } from "@mira/store-api";
import type { ToolResult } from "@mira/tool-api";
import {
  AgentService,
  computeRigor,
  computeTeamSizingSuggestion,
  CoreCommandRegistry,
  createCoreOutcomeToolProvider,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  MiraConfigStore,
  predictOpeningRigor,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  TeamModeService,
  TeamWatchService,
} from "../src/index.ts";
import { collectWorkspaceChanges } from "../src/agent-verdict.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import { readInternalUrl } from "../src/tools/internal-url.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function createMemoryKv(): KvStore {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async set<T>(key: string, value: T): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return map.delete(key);
    },
    async list(prefix?: string): Promise<readonly string[]> {
      const keys = [...map.keys()];
      return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
    },
    async listEntries<T>(prefix?: string): Promise<readonly { key: string; value: T }[]> {
      const out: Array<{ key: string; value: T }> = [];
      for (const [key, value] of map.entries()) {
        if (!prefix || key.startsWith(prefix)) {
          out.push({ key, value: value as T });
        }
      }
      return out;
    },
  };
}

function makeFakeRuntime(): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    },
    async abort(): Promise<void> {},
    async setModel(): Promise<void> {},
    async respond(): Promise<void> {},
    async dispose(): Promise<void> {},
  });
  return {
    id: "fake",
    capabilities: () => ({
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      seq += 1;
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };
}

function initMigrationRepo(): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
  tempDirs.push(repoDir);
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@mira.local"]);
  git(repoDir, ["config", "user.name", "Mira Test"]);
  fs.mkdirSync(path.join(repoDir, "db", "migration"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# demo repo\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "db", "migration", "V1__init.sql"),
    "CREATE TABLE demo (id BIGINT PRIMARY KEY);\n",
    "utf8",
  );
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-q", "-m", "init"]);
  return repoDir;
}

function firstText(res: ToolResult | null | undefined): string {
  const block = res?.content[0];
  return block?.type === "text" ? block.text : "";
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return cond();
}

describe("opening rigor prediction persistence, sizing linkage, and PR-delivery rigor closure", () => {
  it("predicts strict rigor deterministically from migration paths, destructive SQL, risk labels, and strict path rules", () => {
    const migPred = predictOpeningRigor({
      text: "Please add migration script db/migration/V20261214__add_order_index.sql for #2770",
      config: {
        default: "standard",
        strict: { migrations: ["db/migration/**/*.sql"] },
      },
      source: "github-start-batch",
    });
    expect(migPred.level).toBe("strict");
    expect(migPred.source).toBe("github-start-batch");
    expect(migPred.files).toContain("db/migration/V20261214__add_order_index.sql");
    expect(migPred.reasons.some((r) => r.includes("migrations"))).toBe(true);

    const sqlPred = predictOpeningRigor({
      text: "Run ALTER TABLE orders ADD COLUMN tracking_no VARCHAR(64);",
      source: "github-start",
    });
    expect(sqlPred.level).toBe("strict");
    expect(sqlPred.reasons.some((r) => r.includes("SQL"))).toBe(true);

    const labelPred = predictOpeningRigor({
      text: "Update copy",
      labels: ["risk:high"],
      source: "github-start",
    });
    expect(labelPred.level).toBe("strict");
    expect(labelPred.reasons.some((r) => r.includes("risk:high"))).toBe(true);

    const docPred = predictOpeningRigor({
      files: ["docs/guide.md"],
      source: "opening",
    });
    expect(docPred.level).toBe("self");
  });

  it("persists opening rigor prediction across restarts, exposes it via team.rigor.get, and feeds team.sizing.suggest", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    tempDirs.push(homeDir);
    const repoDir = initMigrationRepo();
    const sharedKv = createMemoryKv();

    const buildStack = () => {
      const kernel = createKernel();
      const store = { kv: sharedKv } as unknown as Store;
      kernel.services.register("store", store, "core");
      kernel.services.register("runtime", makeFakeRuntime(), "core");
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
      });
      layered.set("team.rigor.strict.migrations", ["db/migration/**/*.sql"], {
        scope: "project",
        cwd: repoDir,
      });
      kernel.services.register("config.layered", layered, "core");
      const configStore = new MiraConfigStore(path.join(homeDir, ".mira", "config.yml"));
      kernel.services.register("mira.config.store", configStore, "core");
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      addQaRole(kernel);
      const roles = new RoleRegistry(kernel);
      const teamMode = new TeamModeService(kernel);
      if (!kernel.services.has("teamMode")) {
        kernel.services.register("teamMode", teamMode, "core");
      }
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });
      if (!kernel.services.has("agents")) {
        kernel.services.register("agents", agents, "core");
      }
      const teamWatch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });
      const commands = new CoreCommandRegistry(kernel);
      registerTeamRpcCommands({
        kernel,
        commands,
        configService: layered,
        getConfigStore: () => configStore,
        sessions,
        agents,
        roles,
        teamMode,
        teamWatch,
      } as unknown as Parameters<typeof registerTeamRpcCommands>[0]);
      return { kernel, sessions, teamMode, agents, teamWatch, commands };
    };

    const boot1 = buildStack();
    const created = await boot1.sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      teamMode: true,
      metadata: {
        deliveryTarget: "pr",
        issueNumbers: [2770, 2782, 2638],
      },
      rigorPredictionInput: {
        text: "Batch issues #2770 #2782 #2638: add db/migration/V2770__idx.sql",
        source: "github-start-batch",
      },
    });

    // Wait for async KV persistence microtask
    await new Promise((r) => setTimeout(r, 20));

    // `team.rigor.get --session` surfaces persisted prediction and effective level
    const rigorGet1 = (await boot1.commands.get("team.rigor.get")!.handler({
      sessionId: created.id,
    })) as {
      sessionId?: string;
      default: string;
      effectiveLevel: string;
      predictedLevel?: string;
      predictedReasons?: string[];
      deliveryTarget?: string;
    };
    expect(rigorGet1.sessionId).toBe(created.id);
    expect(rigorGet1.predictedLevel).toBe("strict");
    expect(rigorGet1.effectiveLevel).toBe("strict");
    expect(rigorGet1.deliveryTarget).toBe("pr");
    expect(rigorGet1.predictedReasons?.some((r) => r.includes("migrations"))).toBe(true);

    // `team.sizing.suggest --session` reads persisted prediction & upgrades solo to boost with verifiers
    const sizingSession = (await boot1.commands.get("team.sizing.suggest")!.handler({
      sessionId: created.id,
      prompt: "single file tweak",
    })) as {
      shape: string;
      verifiers: number;
      rigorPreview: { level: string; triggers: string[] };
      reason: string;
      hintLine: string;
    };
    expect(sizingSession.rigorPreview.level).toBe("strict");
    expect(sizingSession.verifiers).toBeGreaterThanOrEqual(1);
    expect(sizingSession.shape).not.toBe("solo");
    expect(sizingSession.hintLine).toContain("strict");

    // `team.sizing.suggest` also accepts `--files` and `--predicted-rigor` directly
    const sizingExplicit = (await boot1.commands.get("team.sizing.suggest")!.handler({
      cwd: repoDir,
      prompt: "tiny copy update",
      files: "README.md",
      predictedRigor: "strict",
    })) as {
      shape: string;
      authors: number;
      verifiers: number;
      rigorPreview: { level: string };
    };
    expect(sizingExplicit.shape).toBe("boost");
    expect(sizingExplicit.authors).toBe(1);
    expect(sizingExplicit.verifiers).toBe(1);
    expect(sizingExplicit.rigorPreview.level).toBe("strict");

    // Simulate Core restart: hydrateFromStore recovers persisted opening prediction
    const boot2 = buildStack();
    await boot2.teamMode.hydrateFromStore();
    const rigorGetAfterRestart = boot2.teamMode.getRigorStatus({
      sessionId: created.id,
      cwd: repoDir,
    });
    expect(rigorGetAfterRestart.predictedLevel).toBe("strict");
    expect(rigorGetAfterRestart.effectiveLevel).toBe("strict");
    expect(rigorGetAfterRestart.predictedReasons?.some((r) => r.includes("migrations"))).toBe(true);

    // Pure computeTeamSizingSuggestion upgrades solo -> boost under predictedRigor strict
    const directSizing = computeTeamSizingSuggestion({
      prompt: "fix typo in README.md",
      files: ["README.md"],
      predictedRigor: {
        level: "strict",
        reasons: ["命中迁移规则（db/migration/**/*.sql）"],
      },
    });
    expect(directSizing.shape).toBe("boost");
    expect(directSizing.verifiers).toBe(1);
    expect(directSizing.rigorPreview.level).toBe("strict");
    expect(directSizing.reason).toContain("strict");

    await boot1.agents.dispose();
    boot1.teamWatch.dispose();
    await boot2.agents.dispose();
    boot2.teamWatch.dispose();
  });

  it("enforces qa + cross-vendor review verdicts on delivery=pr across isolated coder worktrees (silence watch + team://rigor + report_outcome gate)", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pr-home-"));
    tempDirs.push(homeDir);
    const repoDir = initMigrationRepo();

    // Create an isolated coder worktree on a separate branch that ONLY modifies db/migration/**/*.sql
    const coderWt = fs.mkdtempSync(path.join(os.tmpdir(), "mira-coder-wt-"));
    fs.rmSync(coderWt, { recursive: true, force: true });
    tempDirs.push(coderWt);
    git(repoDir, ["worktree", "add", "-b", "issue-2770", coderWt, "main"]);
    fs.writeFileSync(
      path.join(coderWt, "db", "migration", "V2770__add_index.sql"),
      "CREATE INDEX idx_demo_id ON demo(id);\n",
      "utf8",
    );
    git(coderWt, ["add", "."]);
    git(coderWt, ["commit", "-q", "-m", "feat: add migration for #2770"]);
    const coderHeadSha = git(coderWt, ["rev-parse", "HEAD"]);

    const kernel = createKernel();
    kernel.services.register("runtime", makeFakeRuntime(), "core");
    const layered = new LayeredConfigService({
      homeDir,
      globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
    });
    layered.set("team.rigor.strict.migrations", ["db/migration/**/*.sql"], {
      scope: "local",
      cwd: repoDir,
    });
    kernel.services.register("config.layered", layered, "core");
    const configStore = new MiraConfigStore(path.join(homeDir, ".mira", "config.yml"));
    kernel.services.register("mira.config.store", configStore, "core");
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel);
    const teamMode = new TeamModeService(kernel);
    if (!kernel.services.has("teamMode")) {
      kernel.services.register("teamMode", teamMode, "core");
    }
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
    });
    if (!kernel.services.has("agents")) {
      kernel.services.register("agents", agents, "core");
    }
    const teamWatch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });
    const commands = new CoreCommandRegistry(kernel);
    registerTeamRpcCommands({
      kernel,
      commands,
      configService: layered,
      getConfigStore: () => configStore,
      sessions,
      agents,
      roles,
      teamMode,
      teamWatch,
    } as unknown as Parameters<typeof registerTeamRpcCommands>[0]);

    // Lead session sits on clean main repoDir with deliveryTarget="pr"
    const parent = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      teamMode: true,
      metadata: {
        deliveryTarget: "pr",
        issueNumbers: [2770],
      },
      rigorPredictionInput: {
        text: "#2770 migration db/migration/V2770__add_index.sql",
        source: "github-start-batch",
      },
    });

    // Spawn a coder record attached to the isolated worktree with an Anthropic author model
    const spawnedCoder = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ task: "write sql migration", agent: "task", name: "coder-2770", isolated: false }],
    });
    const coderId = spawnedCoder.agents[0]!.id;
    expect(await waitFor(() => agents.findAgent(coderId)?.status === "idle")).toBe(true);
    // The coder's result is queued in the lead inbox and starts a lead turn when delivered.
    // Let that turn finish, or it can start mid-check and defer the silence watch below.
    expect(
      await waitFor(async () => {
        const items = await inbox.list(parent.id, { includeDelivered: true });
        return (
          items.some((i) => i.kind === "agent.result" && i.deliveredAt !== undefined) &&
          sessions.getSession(parent.id)?.status === "idle"
        );
      }),
    ).toBe(true);

    // Attach isolated worktree metadata + servedModel to simulate coder working in its own branch/worktree
    const coderRec = agents.findAgent(coderId)!;
    (agents as unknown as { cache: Map<string, unknown> }).cache.set(coderId, {
      ...coderRec,
      servedModel: "anthropic/claude-sonnet-4-6",
      isolation: {
        mode: "worktree",
        repoRoot: repoDir,
        worktreePath: coderWt,
        branch: "issue-2770",
        baseBranch: "main",
        status: "patch_ready",
      },
    });

    // 1. Lead workspace itself is clean, yet `team://rigor` and `team.rigor.check --session`
    // MUST detect the strict migration change in coder-2770's unmerged worktree!
    const rigorUrlRes = await readInternalUrl(
      "team://rigor",
      { cwd: repoDir, metadata: { sessionId: parent.id } },
      kernel,
    );
    const rigorView = JSON.parse(firstText(rigorUrlRes)) as {
      ok: boolean;
      level: string;
      deliveryTarget?: string;
      predictedLevel?: string;
      files: string[];
      missing: Array<{ kind: string }>;
      targets: Array<{ label: string; headSha?: string }>;
    };
    expect(rigorView.ok).toBe(false);
    expect(rigorView.level).toBe("strict");
    expect(rigorView.deliveryTarget).toBe("pr");
    expect(rigorView.predictedLevel).toBe("strict");
    expect(rigorView.files).toContain("db/migration/V2770__add_index.sql");
    expect(rigorView.missing.map((m) => m.kind).sort()).toEqual(["gate", "review"]);
    expect(rigorView.targets[0]?.headSha).toBe(coderHeadSha);

    const cliCheck = (await commands.get("team.rigor.check")!.handler({
      sessionId: parent.id,
    })) as { ok: boolean; level: string; missing: Array<{ kind: string }> };
    expect(cliCheck.ok).toBe(false);
    expect(cliCheck.level).toBe("strict");
    expect(cliCheck.missing.map((m) => m.kind).sort()).toEqual(["gate", "review"]);

    // 2. Silence watch MUST wake lead when all teammates are idle and verdicts are missing
    const watchRes = await agents.checkSilenceWatch(parent.id);
    expect(watchRes.woken).toBe(true);
    expect(watchRes.missing).toEqual(["gate", "review"]);
    const notices = (await inbox.list(parent.id, { includeDelivered: true })).filter((i) =>
      i.sourceId.startsWith("silence:"),
    );
    expect(notices).toHaveLength(1);
    expect(String(notices[0]!.payload.message)).toContain("delivery=pr");
    expect(String(notices[0]!.payload.message)).toContain("team://rigor");

    // 3. `report_outcome(state: "done")` MUST be blocked while qa + cross-vendor review are missing
    const outcomeProvider = createCoreOutcomeToolProvider(kernel);
    const blockedOutcome = await outcomeProvider.callTool(
      {
        id: "ro_1",
        name: "report_outcome",
        arguments: { state: "done", summary: "已开 PR，等待人工评审合并" },
      },
      { cwd: repoDir, metadata: { sessionId: parent.id } },
    );
    expect(blockedOutcome.isError).toBe(true);
    expect(firstText(blockedOutcome)).toContain("deliveryTarget=pr");
    expect(firstText(blockedOutcome)).toContain("strict");

    // 4. Record qa gate pass verdict + cross-vendor (openai) reviewer pass verdict for coder-2770's HEAD
    const qaSpawn = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        {
          task: "verify migration",
          agent: "qa",
          name: "qa-2770",
          reviews: ["coder-2770"],
          isolated: false,
        },
      ],
    });
    const qaId = qaSpawn.agents[0]!.id;
    expect(await waitFor(() => agents.findAgent(qaId)?.status === "idle")).toBe(true);
    const qaRec = agents.findAgent(qaId)!;
    const qaYield = await agents.recordYield(qaRec.childSessionId!, {
      data: { summary: "migration verified" },
      verdict: { outcome: "pass", commit: coderHeadSha, findings: [] },
    });
    expect(qaYield.ok).toBe(true);

    // The gate verdict alone does not satisfy strict readiness
    const stillBlocked = await teamMode.checkSessionRigorReadiness(parent.id);
    expect(stillBlocked.ok).toBe(false);
    expect(stillBlocked.missing.map((m) => m.kind)).toEqual(["review"]);

    // A same-vendor (anthropic) review satisfies it, with a note
    const sameVendorRevId = "agent_rev_same";
    (agents as unknown as { cache: Map<string, unknown> }).cache.set(sameVendorRevId, {
      ...qaRec,
      id: sameVendorRevId,
      name: "rev-same",
      role: "reviewer",
      reviews: ["coder-2770"],
      servedModel: "anthropic/claude-opus-4-6",
      verdict: {
        outcome: "pass",
        kind: "review",
        commit: coderHeadSha,
        findings: [],
        role: "reviewer",
        vendor: "anthropic",
        servedModel: "anthropic/claude-opus-4-6",
        at: Date.now(),
      },
    });
    const sameVendorReady = await teamMode.checkSessionRigorReadiness(parent.id);
    expect(sameVendorReady.ok).toBe(true);
    expect(sameVendorReady.vendorCheckNote).toContain("anthropic");

    // A cross-vendor (openai) review is preferred
    const crossVendorRevId = "agent_rev_cross";
    (agents as unknown as { cache: Map<string, unknown> }).cache.set(crossVendorRevId, {
      ...qaRec,
      id: crossVendorRevId,
      name: "rev-openai",
      role: "reviewer",
      reviews: ["coder-2770"],
      servedModel: "openai/gpt-5.4",
      verdict: {
        outcome: "pass",
        kind: "review",
        commit: coderHeadSha,
        findings: [],
        role: "reviewer",
        vendor: "openai",
        servedModel: "openai/gpt-5.4",
        at: Date.now() + 10,
      },
    });

    const ready = await teamMode.checkSessionRigorReadiness(parent.id);
    expect(ready.ok).toBe(true);
    expect(ready.missing).toHaveLength(0);
    expect(ready.present.map((p) => p.kind).sort()).toEqual(["gate", "review"]);

    // Silence watch no longer wakes, and `report_outcome("done")` succeeds!
    const watchAfter = await agents.checkSilenceWatch(parent.id);
    expect(watchAfter.woken).toBe(false);

    const okOutcome = await outcomeProvider.callTool(
      {
        id: "ro_2",
        name: "report_outcome",
        arguments: { state: "done", summary: "PR 已创建且 qa 与跨厂商评审均通过" },
      },
      { cwd: repoDir, metadata: { sessionId: parent.id } },
    );
    expect(okOutcome.isError).toBeUndefined();

    await agents.dispose();
    teamWatch.dispose();
  });

  it("wakes silence watch and blocks report_outcome even with zero subagents on delivery=pr when lead edits strict migration directly", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-solo-pr-home-"));
    tempDirs.push(homeDir);
    const repoDir = initMigrationRepo();
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V2__drop.sql"),
      "ALTER TABLE demo ADD COLUMN note TEXT;\n",
      "utf8",
    );

    const kernel = createKernel();
    kernel.services.register("runtime", makeFakeRuntime(), "core");
    const layered = new LayeredConfigService({
      homeDir,
      globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
    });
    layered.set("team.rigor.strict.migrations", ["db/migration/**/*.sql"], {
      scope: "local",
      cwd: repoDir,
    });
    kernel.services.register("config.layered", layered, "core");
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel);
    const teamMode = new TeamModeService(kernel);
    if (!kernel.services.has("teamMode")) {
      kernel.services.register("teamMode", teamMode, "core");
    }
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
    });
    if (!kernel.services.has("agents")) {
      kernel.services.register("agents", agents, "core");
    }

    const parent = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      metadata: { deliveryTarget: "pr" },
    });

    // Zero subagents spawned, yet silence watch catches the strict change on delivery=pr
    const watchRes = await agents.checkSilenceWatch(parent.id);
    expect(watchRes.woken).toBe(true);
    expect(watchRes.missing).toEqual(["gate", "review"]);

    // And report_outcome("done") is blocked
    const outcomeProvider = createCoreOutcomeToolProvider(kernel);
    const blocked = await outcomeProvider.callTool(
      {
        id: "ro_solo",
        name: "report_outcome",
        arguments: { state: "done", summary: "opened migration PR" },
      },
      { cwd: repoDir, metadata: { sessionId: parent.id } },
    );
    expect(blocked.isError).toBe(true);

    await agents.dispose();
  });

  it("expands team.rigor.strict.migrations=true to default migration path patterns in computeRigor and predictOpeningRigor", () => {
    const sqlHit = computeRigor({
      files: ["db/migration/V20261214__add_idx.sql"],
      config: { default: "standard", strict: { migrations: true } },
    });
    expect(sqlHit.level).toBe("strict");
    expect(sqlHit.triggers.some((t) => t.includes("migrations"))).toBe(true);

    const prismaHit = computeRigor({
      files: ["prisma/migrations/20261214_init/migration.sql"],
      config: { default: "standard", strict: { migrations: true } },
    });
    expect(prismaHit.level).toBe("strict");

    const railsHit = computeRigor({
      files: ["db/migrate/20261214_add_col.rb"],
      config: { default: "standard", strict: { migrations: true } },
    });
    expect(railsHit.level).toBe("strict");

    const ordinaryCode = computeRigor({
      files: ["src/orders/service.ts"],
      config: { default: "standard", strict: { migrations: true } },
    });
    expect(ordinaryCode.level).toBe("standard");

    const predHit = predictOpeningRigor({
      text: "Add db/migration/V3__add_idx.sql without destructive keywords",
      config: { default: "standard", strict: { migrations: true } },
      source: "github-start",
    });
    expect(predHit.level).toBe("strict");
    expect(predHit.reasons.some((r) => r.includes("migrations"))).toBe(true);
  });

  it("does not treat arbitrary subagents as team mode enabled in report_outcome for standard changes, while still blocking strict", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-non-team-home-"));
    tempDirs.push(homeDir);
    const repoDir = initMigrationRepo();
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const ok = true;\n", "utf8");

    const kernel = createKernel();
    kernel.services.register("runtime", makeFakeRuntime(), "core");
    const layered = new LayeredConfigService({
      homeDir,
      globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
    });
    layered.set("team.enabled", false, { scope: "local", cwd: repoDir });
    layered.set("team.rigor.strict.migrations", true, { scope: "local", cwd: repoDir });
    kernel.services.register("config.layered", layered, "core");
    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel);
    const teamMode = new TeamModeService(kernel);
    if (!kernel.services.has("teamMode")) {
      kernel.services.register("teamMode", teamMode, "core");
    }
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, enabled: false }),
    });
    if (!kernel.services.has("agents")) {
      kernel.services.register("agents", agents, "core");
    }

    const parent = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      teamMode: false,
      metadata: { deliveryTarget: "pr" },
    });
    // Spawn a plain scout subagent while team mode is disabled
    const spawned = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ task: "read files", agent: "scout", name: "scout-1", isolated: false }],
    });
    expect(await waitFor(() => agents.findAgent(spawned.agents[0]!.id)?.status === "idle")).toBe(
      true,
    );

    // Ordinary standard change with team disabled must NOT be blocked by report_outcome
    const outcomeProvider = createCoreOutcomeToolProvider(kernel);
    const allowedStandard = await outcomeProvider.callTool(
      {
        id: "ro_std_nonteam",
        name: "report_outcome",
        arguments: { state: "done", summary: "updated src/app.ts and opened PR" },
      },
      { cwd: repoDir, metadata: { sessionId: parent.id } },
    );
    expect(allowedStandard.isError).toBeUndefined();

    // Strict migration change MUST still be blocked even when team.enabled=false and teamMode=false
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V2__strict.sql"),
      "CREATE INDEX idx_demo ON demo(id);\n",
      "utf8",
    );
    const blockedStrict = await outcomeProvider.callTool(
      {
        id: "ro_strict_nonteam",
        name: "report_outcome",
        arguments: { state: "done", summary: "opened migration PR" },
      },
      { cwd: repoDir, metadata: { sessionId: parent.id } },
    );
    expect(blockedStrict.isError).toBe(true);
    expect(firstText(blockedStrict)).toContain("strict");

    await agents.dispose();
  });

  it("collectWorkspaceChanges preserves early strict commits on multi-commit feature branches and avoids unrelated trunk history on dirty trunk", async () => {
    // 1. Repo whose trunk branch is `develop` (no origin/*, no main/master)
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-multi-commit-"));
    tempDirs.push(repoDir);
    git(repoDir, ["init", "-b", "develop"]);
    git(repoDir, ["config", "user.email", "test@mira.local"]);
    git(repoDir, ["config", "user.name", "Mira Test"]);
    fs.mkdirSync(path.join(repoDir, "db", "migration"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# base\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "base"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Feature branch with 2 commits: commit #1 adds migration SQL, commit #2 only touches README.md
    git(repoDir, ["checkout", "-q", "-b", "feat/multi-sql"]);
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V10__early.sql"),
      "CREATE TABLE t10 (id INT);\n",
      "utf8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "commit 1: add migration"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# updated docs\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "commit 2: docs"]);

    const featureChanges = await collectWorkspaceChanges(repoDir);
    expect(featureChanges.baseRef).toBe(baseSha);
    expect(featureChanges.files).toContain("db/migration/V10__early.sql");
    expect(featureChanges.files).toContain("README.md");

    // 2. Explicit baseRef (worktree baseCommit) always captures all commits since that baseline
    const explicitChanges = await collectWorkspaceChanges(repoDir, { baseRef: baseSha });
    expect(explicitChanges.baseRef).toBe(baseSha);
    expect(explicitChanges.files).toContain("db/migration/V10__early.sql");

    // 3. On a multi-commit local-only `main` branch with dirty working tree, only dirty files are measured
    const trunkDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dirty-trunk-"));
    tempDirs.push(trunkDir);
    git(trunkDir, ["init", "-b", "main"]);
    git(trunkDir, ["config", "user.email", "test@mira.local"]);
    git(trunkDir, ["config", "user.name", "Mira Test"]);
    fs.mkdirSync(path.join(trunkDir, "db", "migration"), { recursive: true });
    fs.writeFileSync(path.join(trunkDir, "README.md"), "# init\n", "utf8");
    git(trunkDir, ["add", "."]);
    git(trunkDir, ["commit", "-q", "-m", "init"]);
    fs.writeFileSync(
      path.join(trunkDir, "db", "migration", "V0__prior.sql"),
      "CREATE TABLE old_t (id INT);\n",
      "utf8",
    );
    git(trunkDir, ["add", "."]);
    git(trunkDir, ["commit", "-q", "-m", "prior unrelated migration on main"]);
    // Now make a docs-only uncommitted edit on main
    fs.writeFileSync(path.join(trunkDir, "README.md"), "# docs tweak\n", "utf8");
    const dirtyTrunkChanges = await collectWorkspaceChanges(trunkDir);
    expect(dirtyTrunkChanges.files).toEqual(["README.md"]);
  });

  it("ensureSessionSizingHint records opening rigor prediction before computing sizing so the first hint reflects it immediately", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sizing-order-home-"));
    tempDirs.push(homeDir);
    const repoDir = initMigrationRepo();

    const kernel = createKernel();
    kernel.services.register("runtime", makeFakeRuntime(), "core");
    const layered = new LayeredConfigService({
      homeDir,
      globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
    });
    layered.set("team.rigor.strict.migrations", true, { scope: "local", cwd: repoDir });
    kernel.services.register("config.layered", layered, "core");
    const sessions = new SessionService(kernel);
    const teamMode = new TeamModeService(kernel);
    if (!kernel.services.has("teamMode")) {
      kernel.services.register("teamMode", teamMode, "core");
    }

    const sess = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      teamMode: true,
    });
    expect(teamMode.getRigorPrediction(sess.id)).toBeUndefined();

    const firstHint = await teamMode.ensureSessionSizingHint(sess.id, {
      prompt: "Only edit db/migration/V99__add_idx.sql for this single file change",
      cwd: repoDir,
    });
    expect(teamMode.getRigorPrediction(sess.id)?.level).toBe("strict");
    expect(firstHint.rigorPreview.level).toBe("strict");
    expect(firstHint.verifiers).toBeGreaterThanOrEqual(1);
    expect(firstHint.shape).not.toBe("solo");
    expect(teamMode.getSessionSizingHint(sess.id)).toEqual(firstHint);
  });
});
