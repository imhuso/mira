import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  RoleRegistry,
  SESSION_APPROVAL_RESOLVED_TOPIC,
  SessionInboxService,
  SessionService,
  TeamModeService,
  type SessionApprovalResolvedPayload,
} from "../src/index.ts";
import { DEFAULT_INBOX_PARITY_CONFIG } from "../src/parity-config.ts";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(path.join(repoDir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "auth", "login.ts"), "export const v = 1;\n", "utf8");
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@mira.local"]);
  git(repoDir, ["config", "user.name", "Test"]);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "-m", "initial commit"]);
  return repoDir;
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return cond();
}

function makeBasicRuntime(
  onPrompt?: (ref: SessionRef, input: UserInput) => AsyncIterable<RuntimeEvent>,
): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      if (onPrompt) {
        yield* onPrompt(ref, input);
        return;
      }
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

describe("duplicate agent completion delivery, stale rigor silence watch, and stuck waiting_approval", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe("1. Subagent completion notification deduplication by agentId + turn sequence", () => {
    it("delivers the same agent completion only once, while allowing a redispatched/continued turn to deliver again", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dedup-"));
      tempDirs.push(tmp);

      const kernel = createKernel();
      kernel.services.register("runtime", makeBasicRuntime(), "core");
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions, {
        getConfig: () => ({
          ...DEFAULT_INBOX_PARITY_CONFIG,
          enabled: true,
          debounceMs: 5,
          mergeWindowMs: 5,
          maxBatchSize: 10,
          maxItemChars: 4000,
          steerWhileRunning: false,
        }),
      });
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });
      cleanups.push(async () => {
        await agents.dispose();
        inbox.dispose();
      });

      const parent = await sessions.createSession({ cwd: tmp, permissionMode: "auto" });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "round 1", agent: "task", name: "worker-1" }],
      });
      const agentId = spawned.agents[0]!.id;

      expect(await waitFor(() => agents.findAgent(agentId)?.status === "idle")).toBe(true);
      expect(
        await waitFor(async () => {
          const items = await inbox.list(parent.id, { includeDelivered: true });
          return items.filter((i) => i.kind === "agent.result" && i.sourceId === agentId).length === 1;
        }),
      ).toBe(true);

      const firstItems = (await inbox.list(parent.id, { includeDelivered: true })).filter(
        (i) => i.kind === "agent.result" && i.sourceId === agentId,
      );
      expect(firstItems).toHaveLength(1);
      const firstPayload = firstItems[0]!.payload;
      expect(typeof firstPayload.deliveryKey).toBe("string");
      expect(typeof firstPayload.turnSeq).toBe("number");

      // Duplicate enqueue for the exact same agentId + turn (e.g. concurrent path or replay) must be deduplicated.
      await Promise.all([
        inbox.enqueue({
          sessionId: parent.id,
          kind: "agent.result",
          sourceId: agentId,
          payload: { ...firstPayload },
        }),
        inbox.enqueue({
          sessionId: parent.id,
          kind: "agent.result",
          sourceId: agentId,
          payload: { ...firstPayload },
        }),
      ]);

      // Direct duplicate call to deliverResultToParent for the same completed record must also be deduplicated.
      const completedRec = agents.findAgent(agentId)!;
      await (
        agents as unknown as { deliverResultToParent(rec: typeof completedRec): Promise<void> }
      ).deliverResultToParent(completedRec);

      const afterDupes = (await inbox.list(parent.id, { includeDelivered: true })).filter(
        (i) => i.kind === "agent.result" && i.sourceId === agentId,
      );
      expect(afterDupes).toHaveLength(1);

      // Continuing / redispatching the same agent for round 2 must deliver a new completion notification.
      await agents.message(agentId, "round 2 follow-up");
      expect(
        await waitFor(async () => {
          const cur = agents.findAgent(agentId);
          if (!cur || cur.status !== "idle" || cur.continuationCount < 1) return false;
          const items = await inbox.list(parent.id, { includeDelivered: true });
          return items.filter((i) => i.kind === "agent.result" && i.sourceId === agentId).length === 2;
        }),
      ).toBe(true);

      const afterRound2 = (await inbox.list(parent.id, { includeDelivered: true })).filter(
        (i) => i.kind === "agent.result" && i.sourceId === agentId,
      );
      expect(afterRound2).toHaveLength(2);
      expect(afterRound2[1]!.payload.deliveryKey).not.toBe(afterRound2[0]!.payload.deliveryKey);
    });
  });

  describe("2. Rigor silence-watch binds to session worktree and stops after merge/cleanup/wrap-up", () => {
    it("does not fall back to main checkout HEAD after session worktree is deleted and unrelated commits land on main", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-rigor-"));
      tempDirs.push(tmp);
      const repoDir = initTempGitRepo(tmp);
      const wtDir = path.join(tmp, "wt-924");
      git(repoDir, ["worktree", "add", "-q", "-b", "fix/issue-924-sim", wtDir]);

      const kernel = createKernel();
      kernel.services.register("runtime", makeBasicRuntime(), "core");
      const layered = new LayeredConfigService({
        homeDir: tmp,
        globalConfigPath: path.join(tmp, ".mira", "config.yml"),
      });
      layered.set("team.rigor.strict.paths", ["src/auth/**"], {
        scope: "project",
        cwd: repoDir,
      });
      kernel.services.register("config.layered", layered, "core");

      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      const roles = new RoleRegistry(kernel);
      const teamMode = new TeamModeService(kernel);
      kernel.services.register("teamMode", teamMode, "core");
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });
      cleanups.push(async () => {
        await agents.dispose();
        inbox.dispose();
      });

      // Session opened on main repo root with a dedicated worktree bound.
      const lead = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        metadata: { deliveryTarget: "pr" },
      });
      // Bind the session's dedicated worktree info (matching worktree sessions).
      const managed = (
        sessions as unknown as {
          sessions: Map<
            string,
            {
              worktree?: {
                enabled: boolean;
                path?: string;
                branch?: string;
                repoRoot?: string;
              };
            }
          >;
        }
      ).sessions.get(lead.id)!;
      managed.worktree = {
        enabled: true,
        path: wtDir,
        branch: "fix/issue-924-sim",
        repoRoot: repoDir,
      };

      // Someone else merges a strict-path commit onto the main checkout HEAD!
      fs.writeFileSync(
        path.join(repoDir, "src", "auth", "login.ts"),
        "export const v = 2; // someone else's merged PR on main\n",
        "utf8",
      );
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-q", "-m", "other PR merged to main"]);

      // While worktree still exists (and has 0 changes), rigor check must inspect wtDir, NOT main checkout!
      const readinessWhileWtAlive = await teamMode.checkSessionRigorReadiness(lead.id);
      expect(readinessWhileWtAlive.hasChanges).toBe(false);
      expect(readinessWhileWtAlive.ok).toBe(true);

      // Now simulate PR merged + worktree removed.
      git(repoDir, ["worktree", "remove", "--force", wtDir]);
      expect(fs.existsSync(wtDir)).toBe(false);

      // Rigor readiness must NOT fall back to checking main checkout HEAD.
      const readinessAfterWtRemoved = await teamMode.checkSessionRigorReadiness(lead.id);
      expect(readinessAfterWtRemoved.hasChanges).toBe(false);
      expect(readinessAfterWtRemoved.ok).toBe(true);

      // Silence watch must NOT wake the lead for main checkout's unrelated commit.
      const watchResult = await agents.checkSilenceWatch(lead.id);
      expect(watchResult.woken).toBe(false);
      const silenceNotices = (await inbox.list(lead.id, { includeDelivered: true })).filter((i) =>
        i.sourceId.startsWith("silence:"),
      );
      expect(silenceNotices).toHaveLength(0);
    });

    it("does not trigger silence-watch when session is marked can_close or delivery PR is merged", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-closed-"));
      tempDirs.push(tmp);
      const repoDir = initTempGitRepo(tmp);

      // Dirty strict file in workspace so rigor would normally fail.
      fs.writeFileSync(path.join(repoDir, "src", "auth", "login.ts"), "export const v = 99;\n", "utf8");

      const kernel = createKernel();
      kernel.services.register("runtime", makeBasicRuntime(), "core");
      const layered = new LayeredConfigService({
        homeDir: tmp,
        globalConfigPath: path.join(tmp, ".mira", "config.yml"),
      });
      layered.set("team.rigor.strict.paths", ["src/auth/**"], {
        scope: "project",
        cwd: repoDir,
      });
      kernel.services.register("config.layered", layered, "core");

      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      const roles = new RoleRegistry(kernel);
      const teamMode = new TeamModeService(kernel);
      kernel.services.register("teamMode", teamMode, "core");
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });
      cleanups.push(async () => {
        await agents.dispose();
        inbox.dispose();
      });

      const lead = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        metadata: { deliveryTarget: "pr" },
      });

      // Case A: outcome.state === "can_close"
      sessions.setSessionOutcome(lead.id, {
        state: "can_close",
        summary: "PR 已合并，会话收尾完成",
        source: "reported",
        updatedAt: Date.now(),
      });
      expect((await agents.checkSilenceWatch(lead.id)).woken).toBe(false);

      // Case B: outcome cleared, but delivery.pr.state === "merged"
      sessions.setSessionOutcome(lead.id, null);
      const managed = (
        sessions as unknown as {
          sessions: Map<
            string,
            {
              delivery?: {
                sessionId: string;
                target: "repo";
                state: "pr_open";
                archivable: false;
                shared: true;
                checkedAt: number;
                pr?: { number: number; state: "merged" };
              };
            }
          >;
        }
      ).sessions.get(lead.id)!;
      managed.delivery = {
        sessionId: lead.id,
        target: "repo",
        state: "pr_open",
        archivable: false,
        shared: true,
        checkedAt: Date.now(),
        pr: { number: 924, state: "merged" },
      };
      expect((await agents.checkSilenceWatch(lead.id)).woken).toBe(false);
    });
  });

  describe("3. Approval abort / timeout resets activity.state from waiting_approval", () => {
    it("resets activity.state to idle when approval times out with Operation aborted and emits approval resolved", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-appr-"));
      tempDirs.push(tmp);

      let releaseApproval!: () => void;
      const approvalGate = new Promise<void>((resolve) => {
        releaseApproval = resolve;
      });
      let mode: "tool-abort-then-done" | "turn-error" | "manual-abort" = "tool-abort-then-done";

      const runtime = makeBasicRuntime(async function* (_ref, _input) {
        yield {
          type: "tool.start",
          id: "call_write_1",
          name: "write",
          input: { path: "notes.md" },
        };
        yield {
          type: "approval.request",
          id: "call_write_1",
          action: "write",
          detail: { toolName: "write", input: { path: "notes.md" } },
        };
        await approvalGate;
        if (mode === "tool-abort-then-done") {
          yield {
            type: "tool.end",
            id: "call_write_1",
            output: null,
            error: "Operation aborted",
          };
          yield { type: "turn.end", reason: "done" };
        } else if (mode === "turn-error") {
          yield {
            type: "turn.end",
            reason: "error",
            error: "Operation aborted",
          };
        } else {
          yield { type: "turn.end", reason: "aborted" };
        }
      });

      const kernel = createKernel();
      kernel.services.register("runtime", runtime, "core");
      const sessions = new SessionService(kernel);
      const resolvedEvents: SessionApprovalResolvedPayload[] = [];
      const off = kernel.events.on<SessionApprovalResolvedPayload>(
        SESSION_APPROVAL_RESOLVED_TOPIC,
        (payload) => {
          if (payload) resolvedEvents.push(payload);
        },
      );
      cleanups.push(() => off());

      const s1 = await sessions.createSession({ cwd: tmp, permissionMode: "default" });
      const turn1 = sessions.prompt(s1.id, { text: "write a note" });

      expect(
        await waitFor(() => sessions.getSession(s1.id)?.activity?.state === "waiting_approval"),
      ).toBe(true);
      expect(sessions.listPendingApprovals(s1.id)).toHaveLength(1);

      // Simulate 30m timeout -> tool returns Operation aborted -> turn finishes.
      releaseApproval();
      await turn1;

      const after1 = sessions.getSession(s1.id)!;
      expect(after1.status).toBe("idle");
      expect(after1.activity?.state).toBe("idle");
      expect(sessions.listPendingApprovals(s1.id)).toHaveLength(0);
      expect(resolvedEvents.some((e) => e.requestId === "call_write_1" && e.status === "expired")).toBe(
        true,
      );
    });

    it("resets activity.state from waiting_approval when turn ends with error (Operation aborted) without respond()", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-appr-err-"));
      tempDirs.push(tmp);

      let releaseApproval!: () => void;
      const approvalGate = new Promise<void>((resolve) => {
        releaseApproval = resolve;
      });

      const runtime = makeBasicRuntime(async function* () {
        yield {
          type: "approval.request",
          id: "req_timeout_err",
          action: "write",
          detail: { toolName: "write", input: { path: "insight.md" } },
        };
        await approvalGate;
        yield {
          type: "turn.end",
          reason: "error",
          error: "Operation aborted",
        };
      });

      const kernel = createKernel();
      kernel.services.register("runtime", runtime, "core");
      const sessions = new SessionService(kernel);

      const s = await sessions.createSession({ cwd: tmp, permissionMode: "default" });
      const turn = sessions.prompt(s.id, { text: "run insight" });

      expect(
        await waitFor(() => sessions.getSession(s.id)?.activity?.state === "waiting_approval"),
      ).toBe(true);

      releaseApproval();
      await turn;

      const after = sessions.getSession(s.id)!;
      expect(after.status).toBe("error");
      expect(after.activity?.state).toBe("idle");
      expect(sessions.listPendingApprovals(s.id)).toHaveLength(0);
    });

    it("resets activity.state from waiting_approval immediately when session.abort() is called", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-appr-abort-"));
      tempDirs.push(tmp);

      let releaseApproval!: () => void;
      const approvalGate = new Promise<void>((resolve) => {
        releaseApproval = resolve;
      });

      const runtime: AgentRuntime = {
        ...makeBasicRuntime(),
        async createSession(opts: SessionOptions): Promise<RuntimeSession> {
          return {
            ref: { runtimeId: "fake", sessionId: "rt_abort_1", cwd: opts.cwd },
            async *prompt(): AsyncIterable<RuntimeEvent> {
              yield {
                type: "approval.request",
                id: "req_manual_abort",
                action: "write",
                detail: { toolName: "write" },
              };
              await approvalGate;
              yield { type: "turn.end", reason: "aborted" };
            },
            async abort(): Promise<void> {
              releaseApproval();
            },
            async setModel(): Promise<void> {},
            async respond(): Promise<void> {},
            async dispose(): Promise<void> {},
          };
        },
      };

      const kernel = createKernel();
      kernel.services.register("runtime", runtime, "core");
      const sessions = new SessionService(kernel);

      const s = await sessions.createSession({ cwd: tmp, permissionMode: "default" });
      const turn = sessions.prompt(s.id, { text: "trigger approval" });

      expect(
        await waitFor(() => sessions.getSession(s.id)?.activity?.state === "waiting_approval"),
      ).toBe(true);

      await sessions.abort(s.id);
      await turn;

      const after = sessions.getSession(s.id)!;
      expect(after.activity?.state).not.toBe("waiting_approval");
      expect(sessions.listPendingApprovals(s.id)).toHaveLength(0);
    });
  });
});
