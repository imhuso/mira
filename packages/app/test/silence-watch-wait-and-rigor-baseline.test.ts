import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addQaRole } from "./qa-role.ts";
import { createKernel, type Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelRef,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AgentService,
  AskManager,
  createCoreOutcomeToolProvider,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  RoleRegistry,
  SESSION_INBOX_UPDATED_TOPIC,
  SESSION_UPDATED_TOPIC,
  SessionInboxService,
  SessionService,
  TeamModeService,
  type SessionSummary,
} from "../src/index.ts";
import { DEFAULT_INBOX_PARITY_CONFIG } from "../src/parity-config.ts";
import { readInternalUrl } from "../src/tools/internal-url.ts";

function makeFakeRuntime(promptsBySession: Map<string, string[]>): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef, initialModel?: ModelRef): RuntimeSession => {
    let currentModel = initialModel;
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        let list = promptsBySession.get(ref.sessionId);
        if (!list) {
          list = [];
          promptsBySession.set(ref.sessionId, list);
        }
        list.push(input.text);
        if (currentModel) {
          yield {
            type: "model.resolved",
            servedModel: `${currentModel.provider}/${currentModel.id}`,
          };
        }
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort(): Promise<void> {},
      async setModel(model: ModelRef): Promise<void> {
        currentModel = model;
      },
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  };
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
      return makeSession(
        {
          runtimeId: "fake",
          sessionId: `rt_${seq}`,
          cwd: opts.cwd,
        },
        opts.model,
      );
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [
        { provider: "openai", id: "gpt-5.4", name: "GPT-5.4" },
        { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6" },
      ];
    },
    supportedApis: () => [],
  };
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initStrictGitRepo(rootDir: string): {
  readonly repoDir: string;
  readonly initialSha: string;
} {
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(path.join(repoDir, ".mira", "team", "roles"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".mira", "team", "roles", "coder.md"),
    "---\nname: coder\ndescription: Coding worker\n---\nWrite code.\n",
  );
  fs.writeFileSync(
    path.join(repoDir, ".mira", "team", "roles", "qa.md"),
    "---\nname: qa\ndescription: QA gate\nreviewsPeers: true\nreadOnly: true\n---\nRun gates.\n",
  );
  fs.writeFileSync(
    path.join(repoDir, ".mira", "team", "roles", "reviewer.md"),
    "---\nname: reviewer\ndescription: Code reviewer\nreviewsPeers: true\nreadOnly: true\n---\nReview code.\n",
  );
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n");

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@mira.local"]);
  git(repoDir, ["config", "user.name", "Test"]);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "-m", "initial commit"]);
  const initialSha = git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, initialSha };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    // Executor form: backend tsconfig lib predates ES2024 Promise.withResolvers.
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
  }
}

async function waitForSilenceDelivery(
  kernel: Kernel,
  inbox: SessionInboxService,
  sessionId: string,
  getPrompts: () => readonly string[],
): Promise<void> {
  if (getPrompts().some((p) => p.includes("Silence watch reminder"))) return;

  const hasSilenceQueued = async () => {
    const items = await inbox.list(sessionId, { includeDelivered: true });
    return items.some((i) => i.sourceId.startsWith("silence:"));
  };

  if (!(await hasSilenceQueued())) {
    // Executor form: backend tsconfig lib predates ES2024 Promise.withResolvers.
    await new Promise<void>((resolve) => {
      const off = kernel.events.on<{ readonly sessionId?: string }>(
        SESSION_INBOX_UPDATED_TOPIC,
        (ev) => {
          if (ev?.sessionId === sessionId) {
            off();
            resolve();
          }
        },
      );
      void hasSilenceQueued().then((queued) => {
        if (queued) {
          off();
          resolve();
        }
      });
    });
  }

  await inbox.deliver(sessionId);
  if (getPrompts().some((p) => p.includes("Silence watch reminder"))) return;

  // Executor form: backend tsconfig lib predates ES2024 Promise.withResolvers.
  await new Promise<void>((resolve) => {
    const offSession = kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
      const s = raw as SessionSummary | undefined;
      if (s?.id === sessionId && s.status === "idle") {
        offSession();
        resolve();
      }
    });
    if (getPrompts().some((p) => p.includes("Silence watch reminder"))) {
      offSession();
      resolve();
    }
  });
}

describe("silence-watch user-wait pause & session rigor baseline / cross-session verdicts", () => {
  const tempDirs: string[] = [];
  const asyncCleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (asyncCleanups.length > 0) {
      await asyncCleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  function setupHarness(homeDir: string, repoDir: string) {
    const promptsByRuntimeSession = new Map<string, string[]>();
    const kernel = createKernel();
    kernel.services.register("runtime", makeFakeRuntime(promptsByRuntimeSession), "core");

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
    if (!kernel.services.has("sessions")) {
      kernel.services.register("sessions", sessions, "core");
    }
    const asks = new AskManager(kernel);
    kernel.services.register("asks", asks, "core");

    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        ...DEFAULT_INBOX_PARITY_CONFIG,
        enabled: true,
        debounceMs: 5,
        maxBatchSize: 10,
        maxItemChars: 4000,
        steerWhileRunning: false,
      }),
    });
    if (!kernel.services.has("inbox")) {
      kernel.services.register("inbox", inbox, "core");
    }
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel);
    if (!kernel.services.has("roles")) {
      kernel.services.register("roles", roles, "core");
    }
    const teamMode = new TeamModeService(kernel);
    if (!kernel.services.has("teamMode")) {
      kernel.services.register("teamMode", teamMode, "core");
    }
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, silenceWatchEnabled: true }),
    });
    if (!kernel.services.has("agents")) {
      kernel.services.register("agents", agents, "core");
    }
    const outcomeProvider = createCoreOutcomeToolProvider(kernel);

    const getReceivedPrompts = (sessionId: string): readonly string[] => {
      return promptsByRuntimeSession.get(sessionId) ?? [];
    };

    asyncCleanups.push(async () => {
      await agents.dispose();
      inbox.dispose();
    });

    return {
      kernel,
      sessions,
      asks,
      inbox,
      roles,
      teamMode,
      agents,
      outcomeProvider,
      getReceivedPrompts,
    };
  }

  it("pauses silence-watch while a session has a pending ask and resumes without losing fingerprint after ask resolves", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ask-"));
    tempDirs.push(tmp);
    const { repoDir } = initStrictGitRepo(tmp);

    const { kernel, sessions, asks, inbox, agents, getReceivedPrompts } = setupHarness(
      tmp,
      repoDir,
    );
    const lead = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      model: { provider: "openai", id: "gpt-5.4" },
      metadata: { deliveryTarget: "pr" },
    });

    // Create an uncommitted strict migration change AFTER session start so rigor is unsatisfied.
    fs.mkdirSync(path.join(repoDir, "db", "migration"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V668__strict_change.sql"),
      "CREATE INDEX idx_668 ON users (email);\n",
    );

    // Open a pending ask on the lead session.
    const askView = asks.openDecision(
      {
        sessionId: lead.id,
        title: "Confirm migration strategy",
        fields: [
          {
            name: "choice",
            label: "Should we proceed?",
            type: "single",
            options: [
              { value: "proceed", label: "Proceed" },
              { value: "abort", label: "Abort" },
            ],
          },
        ],
      },
      () => {},
    );
    expect(asks.listPending(lead.id)).toHaveLength(1);

    // Silence-watch must pause and must NOT enqueue or burn the dedupe fingerprint.
    const pausedRes = await agents.checkSilenceWatch(lead.id);
    expect(pausedRes.woken).toBe(false);
    await flushMicrotasks();

    const pendingWhilePaused = await inbox.list(lead.id, { includeDelivered: true });
    expect(pendingWhilePaused.filter((i) => i.sourceId.startsWith("silence:"))).toHaveLength(0);
    expect(getReceivedPrompts(lead.id)).toHaveLength(0);

    // User answers the ask; session remains idle with unsatisfied strict rigor -> silence-watch resumes and wakes once.
    const answered = asks.answer(lead.id, askView.askId, {
      answers: { choice: "proceed" },
    });
    expect(answered).toBe(true);
    await waitForSilenceDelivery(kernel, inbox, lead.id, () => getReceivedPrompts(lead.id));

    const afterResolve = await inbox.list(lead.id, { includeDelivered: true });
    const silenceItems = afterResolve.filter((i) => i.sourceId.startsWith("silence:"));
    expect(silenceItems).toHaveLength(1);
    expect(getReceivedPrompts(lead.id).some((p) => p.includes("Silence watch reminder"))).toBe(true);
  });

  it("pauses silence-watch on needs_user (with or without options) and blocked outcomes, holds in-flight silence notices without wiping outcome, and resumes when cleared", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-outcome-"));
    tempDirs.push(tmp);
    const { repoDir } = initStrictGitRepo(tmp);

    const { kernel, sessions, asks, inbox, agents, outcomeProvider, getReceivedPrompts } =
      setupHarness(tmp, repoDir);
    const lead = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      model: { provider: "openai", id: "gpt-5.4" },
      metadata: { deliveryTarget: "pr" },
    });

    // Introduce strict uncommitted change during the session.
    fs.mkdirSync(path.join(repoDir, "db", "migration"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V668_2__strict.sql"),
      "ALTER TABLE orders ADD COLUMN note TEXT;\n",
    );

    // Case A: report_outcome("needs_user") WITHOUT options (exact Session C scenario).
    const plainRes = await outcomeProvider.callTool(
      {
        id: "ro_plain",
        name: "report_outcome",
        arguments: {
          state: "needs_user",
          summary: "目标目录不匹配，请确认正确仓库路径后再继续。",
        },
      },
      { cwd: repoDir, metadata: { sessionId: lead.id } },
    );
    expect(plainRes.isError).toBeUndefined();
    expect(sessions.getSessionOutcome(lead.id)?.state).toBe("needs_user");
    expect(asks.listPending(lead.id)).toHaveLength(0);

    const watchPlain = await agents.checkSilenceWatch(lead.id);
    expect(watchPlain.woken).toBe(false);

    // Even if an in-flight silence:* notice had already been enqueued right before needs_user,
    // SessionInboxService.deliver must hold it and preserve the needs_user outcome card!
    await inbox.enqueue({
      sessionId: lead.id,
      kind: "system.notice",
      sourceId: "silence:inflight-race",
      payload: { kind: "silence_watch", message: "沉默看护提醒：测试在途竞态" },
    });
    const heldDeliver = await inbox.deliver(lead.id);
    expect(heldDeliver.delivered).toBe(false);
    expect(heldDeliver.reason).toBe("paused");
    expect(sessions.getSessionOutcome(lead.id)?.state).toBe("needs_user");
    expect(getReceivedPrompts(lead.id)).toHaveLength(0);

    // Case B: report_outcome("needs_user") WITH options (decision card) -> cancelling card keeps needs_user paused.
    const cardRes = await outcomeProvider.callTool(
      {
        id: "ro_card",
        name: "report_outcome",
        arguments: {
          state: "needs_user",
          summary: "发现严格级改动，请选择处理方式",
          question: "如何处理？",
          options: [{ label: "补跑核验" }, { label: "申请降级" }],
        },
      },
      { cwd: repoDir, metadata: { sessionId: lead.id } },
    );
    expect(cardRes.isError).toBeUndefined();
    expect(asks.listPending(lead.id)).toHaveLength(1);
    const cardAskId = asks.listPending(lead.id)[0]!.askId;

    // User dismisses/cancels the choice card without answering -> askId is cleared, but outcome is STILL needs_user.
    asks.answer(lead.id, cardAskId, { cancelled: true });
    await flushMicrotasks();
    expect(asks.listPending(lead.id)).toHaveLength(0);
    expect(sessions.getSessionOutcome(lead.id)?.state).toBe("needs_user");
    expect((await agents.checkSilenceWatch(lead.id)).woken).toBe(false);
    expect((await inbox.deliver(lead.id)).delivered).toBe(false);
    expect(getReceivedPrompts(lead.id)).toHaveLength(0);

    // Case C: report_outcome("blocked") also keeps silence-watch paused.
    const blockedRes = await outcomeProvider.callTool(
      {
        id: "ro_blocked",
        name: "report_outcome",
        arguments: {
          state: "blocked",
          summary: "测试环境数据库不可达，等待运维恢复。",
        },
      },
      { cwd: repoDir, metadata: { sessionId: lead.id } },
    );
    expect(blockedRes.isError).toBeUndefined();
    expect(sessions.getSessionOutcome(lead.id)?.state).toBe("blocked");
    expect((await agents.checkSilenceWatch(lead.id)).woken).toBe(false);
    expect((await inbox.deliver(lead.id)).delivered).toBe(false);
    expect(getReceivedPrompts(lead.id)).toHaveLength(0);

    // Once user clears blocking outcome (or sends a new message that clears outcome), held/paused watch resumes!
    sessions.setSessionOutcome(lead.id, null);
    await waitForSilenceDelivery(kernel, inbox, lead.id, () => getReceivedPrompts(lead.id));
    expect(getReceivedPrompts(lead.id).length).toBeGreaterThanOrEqual(1);
    expect(getReceivedPrompts(lead.id).some((p) => p.includes("Silence watch reminder"))).toBe(true);

    // Case D: synthetic "missing outcome" fallback on a silent GitHub Issue session must NOT suppress silence-watch!
    const ghLead = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      model: { provider: "openai", id: "gpt-5.4" },
      metadata: {
        deliveryTarget: "pr",
        source: { pluginId: "github-issues" },
      },
    });
    sessions.setSessionOutcome(ghLead.id, {
      state: "needs_user",
      summary: "本轮已结束但未汇报结果：可继续该会话让它补充汇报，或确认无误后归档",
      source: "fallback",
      updatedAt: Date.now(),
    });
    const ghWatch = await agents.checkSilenceWatch(ghLead.id);
    expect(ghWatch.woken).toBe(true);
  });

  it("new session on a branch with prior strict commits uses opening HEAD as rigor baseline (no false positive on untouched repo), while catching new edits made in the new session", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-baseline-"));
    tempDirs.push(tmp);
    const { repoDir } = initStrictGitRepo(tmp);

    // Prior work BEFORE Session B exists: switch to feature branch and commit a strict migration.
    git(repoDir, ["checkout", "-q", "-b", "feat/prior-migration"]);
    fs.mkdirSync(path.join(repoDir, "db", "migration"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V2770__add_index.sql"),
      "CREATE INDEX idx_orders_created_at ON orders (created_at);\n",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-q", "-m", "feat: add orders created_at index"]);
    const priorCommitSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Session B opens AFTER `priorCommitSha` is already HEAD and touches 0 files.
    const { kernel, sessions, inbox, agents, teamMode, outcomeProvider, getReceivedPrompts } =
      setupHarness(tmp, repoDir);
    const sessionB = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      model: { provider: "anthropic", id: "claude-opus-4-6" },
      metadata: { deliveryTarget: "pr" },
    });
    await teamMode.setMode({ sessionId: sessionB.id, mode: "on", manual: true, cwd: repoDir });

    const baseline = await sessions.getSessionRigorBaseline(sessionB.id);
    expect(baseline?.openingGitHeadSha).toBe(priorCommitSha);

    // 1. Session B made 0 changes since opening -> workspace diff against opening HEAD is empty!
    const readinessUntouched = await teamMode.checkSessionRigorReadiness(sessionB.id);
    expect(readinessUntouched.files).toEqual([]);
    expect(readinessUntouched.hasChanges).toBe(false);
    expect(readinessUntouched.ok).toBe(true);
    expect(readinessUntouched.missing).toEqual([]);

    const rigorResource = await readInternalUrl(
      "team://rigor",
      { cwd: repoDir, metadata: { sessionId: sessionB.id } },
      kernel,
    );
    expect(rigorResource).toBeDefined();
    const resourceText =
      rigorResource?.content.find(
        (c): c is { readonly type: "text"; readonly text: string } => c.type === "text",
      )?.text ?? "{}";
    const resourceJson = JSON.parse(resourceText) as {
      readonly files: readonly string[];
      readonly hasChanges: boolean;
      readonly ok: boolean;
    };
    expect(resourceJson.files).toEqual([]);
    expect(resourceJson.hasChanges).toBe(false);
    expect(resourceJson.ok).toBe(true);

    // Silence-watch must NOT wake Session B for `priorCommitSha`.
    const silenceUntouched = await agents.checkSilenceWatch(sessionB.id);
    expect(silenceUntouched.woken).toBe(false);
    await flushMicrotasks();
    expect(await inbox.list(sessionB.id, { includeDelivered: true })).toHaveLength(0);
    expect(getReceivedPrompts(sessionB.id)).toHaveLength(0);

    // report_outcome("done") on deliveryTarget="pr" succeeds cleanly when Session B made no changes.
    const doneRes = await outcomeProvider.callTool(
      {
        id: "ro_done_untouched",
        name: "report_outcome",
        arguments: {
          state: "done",
          summary: "检查完毕，无需修改代码。",
        },
      },
      { cwd: repoDir, metadata: { sessionId: sessionB.id } },
    );
    expect(doneRes.isError).toBeUndefined();

    // 2. Now Session B DOES commit a new strict migration on top of `priorCommitSha` -> caught!
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V2771__new_in_session_b.sql"),
      "CREATE INDEX idx_orders_user_id ON orders (user_id);\n",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-q", "-m", "feat: add orders user_id index in session B"]);

    const readinessAfterNewCommit = await teamMode.checkSessionRigorReadiness(sessionB.id);
    expect(readinessAfterNewCommit.files).toEqual(["db/migration/V2771__new_in_session_b.sql"]);
    expect(readinessAfterNewCommit.level).toBe("strict");
    expect(readinessAfterNewCommit.ok).toBe(false);
    expect(readinessAfterNewCommit.missing.map((m) => m.kind).sort()).toEqual(["gate", "review"]);
  });

  it("reuses same-commit qa gate + cross-vendor review pass verdicts across sessions in the same workspace while preserving true commit author vendor checks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-verdicts-"));
    tempDirs.push(tmp);
    const { repoDir } = initStrictGitRepo(tmp);

    git(repoDir, ["checkout", "-q", "-b", "feat/verified-migration"]);
    fs.mkdirSync(path.join(repoDir, "db", "migration"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "db", "migration", "V2770__verified.sql"),
      "CREATE INDEX idx_verified ON payments (status);\n",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-q", "-m", "feat: add verified payments index"]);
    const verifiedHeadSha = git(repoDir, ["rev-parse", "HEAD"]);

    const { sessions, agents, teamMode } = setupHarness(tmp, repoDir);
    const agentInternals = agents as unknown as {
      getAgentStore: () => { upsert: (r: unknown) => Promise<void> };
      cache: Map<string, unknown>;
      parentSessionIndex: Map<string, Set<string>>;
    };

    const insertCompletedAgent = async (rec: {
      readonly id: string;
      readonly name: string;
      readonly parentSessionId: string;
      readonly role: string;
      readonly servedModel: string;
      readonly reviews?: readonly string[];
      readonly verdict?: {
        readonly kind: "gate" | "review";
        readonly outcome: "pass" | "changes_requested" | "fail";
        readonly commit: string;
        readonly vendor?: string;
        readonly model?: string;
        readonly findings: readonly [];
        readonly at: number;
      };
    }) => {
      const now = Date.now();
      const full = {
        id: rec.id,
        name: rec.name,
        parentSessionId: rec.parentSessionId,
        role: rec.role,
        task: `${rec.role} task`,
        status: "completed" as const,
        depth: 1,
        requestedModel: rec.servedModel,
        servedModel: rec.servedModel,
        ...(rec.reviews ? { reviews: rec.reviews } : {}),
        ...(rec.verdict ? { verdict: rec.verdict } : {}),
        createdAt: now,
        updatedAt: now,
      };
      agentInternals.cache.set(full.id, full);
      let set = agentInternals.parentSessionIndex.get(full.parentSessionId);
      if (!set) {
        set = new Set();
        agentInternals.parentSessionIndex.set(full.parentSessionId, set);
      }
      set.add(full.id);
      await agentInternals.getAgentStore().upsert(full);
    };

    // Session 1: OpenAI coder authored `verifiedHeadSha`, QA passed gate, Anthropic reviewer passed cross-vendor review.
    const session1 = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      model: { provider: "openai", id: "gpt-5.4" },
    });
    await insertCompletedAgent({
      id: "ag_s1_coder",
      name: "coder-s1",
      parentSessionId: session1.id,
      role: "coder",
      servedModel: "openai/gpt-5.4",
    });
    await insertCompletedAgent({
      id: "ag_s1_qa",
      name: "qa-s1",
      parentSessionId: session1.id,
      role: "qa",
      servedModel: "openai/gpt-5.4",
      reviews: ["coder-s1"],
      verdict: {
        kind: "gate",
        outcome: "pass",
        commit: verifiedHeadSha,
        vendor: "openai",
        model: "openai/gpt-5.4",
        findings: [],
        at: Date.now() - 20,
      },
    });
    await insertCompletedAgent({
      id: "ag_s1_reviewer",
      name: "reviewer-s1",
      parentSessionId: session1.id,
      role: "reviewer",
      servedModel: "anthropic/claude-opus-4-6",
      reviews: ["coder-s1"],
      verdict: {
        kind: "review",
        outcome: "pass",
        commit: verifiedHeadSha,
        vendor: "anthropic",
        model: "anthropic/claude-opus-4-6",
        findings: [],
        at: Date.now() - 10,
      },
    });

    // Session B opens on the SAME branch/commit with an attached PR against `main`
    // AND uses `anthropic/claude-opus-4-6` as its own lead model (without authoring any commits!).
    const sessionB = await sessions.createSession({
      cwd: repoDir,
      permissionMode: "auto",
      model: { provider: "anthropic", id: "claude-opus-4-6" },
      metadata: {
        deliveryTarget: "pr",
        pullRequest: {
          number: 669,
          state: "OPEN",
          baseRefName: "main",
        },
      },
    });
    await teamMode.setMode({ sessionId: sessionB.id, mode: "on", manual: true, cwd: repoDir });

    // Because Session B has an explicit PR base (`main`), its PR diff includes `db/migration/V2770__verified.sql`,
    // AND it must recognize Session 1's `gate: pass` + cross-vendor `review: pass` on `verifiedHeadSha`!
    const readinessB = await teamMode.checkSessionRigorReadiness(sessionB.id);
    expect(readinessB.files).toEqual(["db/migration/V2770__verified.sql"]);
    expect(readinessB.level).toBe("strict");
    expect(readinessB.ok).toBe(true);
    expect(readinessB.missing).toEqual([]);

    const silenceB = await agents.checkSilenceWatch(sessionB.id);
    expect(silenceB.woken).toBe(false);

    // Safety check: if Session 1's review was SAME-VENDOR (`openai` reviewing `openai` coder),
    // cross-session lookup in Session B must STILL reject the same-vendor review!
    await insertCompletedAgent({
      id: "ag_s1_reviewer",
      name: "reviewer-s1",
      parentSessionId: session1.id,
      role: "reviewer",
      servedModel: "openai/gpt-5.4",
      reviews: ["coder-s1"],
      verdict: {
        kind: "review",
        outcome: "pass",
        commit: verifiedHeadSha,
        vendor: "openai",
        model: "openai/gpt-5.4",
        findings: [],
        at: Date.now(),
      },
    });

    const readinessSameVendor = await teamMode.checkSessionRigorReadiness(sessionB.id);
    expect(readinessSameVendor.ok).toBe(false);
    expect(readinessSameVendor.missing.some((m) => m.kind === "review")).toBe(true);
    expect(readinessSameVendor.vendorCheckNote ?? "").toContain("openai");
  });
});
