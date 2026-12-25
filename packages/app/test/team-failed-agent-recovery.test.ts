import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  executeReadTool,
  MiraConfigStore,
  RoleRegistry,
  SessionInboxService,
  SessionService,
} from "../src/index.ts";
import { GitService } from "../src/git-service.ts";
import { classifyModelError, quotaExhaustedUntil } from "../src/rate-limit-retry.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempGitRepo(): string {
  const dir = makeTempDir("mira-repo-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.email", "test@mira.local");
  git("config", "user.name", "Mira Test");
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial");
  return dir;
}

const CAPS: RuntimeCapabilities = {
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
};

/** Runtime whose turns run until aborted, so agents stay `running`. */
function makeHangingRuntime(): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => {
    let release: () => void = () => {};
    // Target lib predates Promise.withResolvers.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      ref,
      async *prompt(): AsyncIterable<RuntimeEvent> {
        await gate;
        yield { type: "turn.end", reason: "aborted" };
      },
      async abort() {
        release();
      },
      async setModel() {},
      async respond() {},
      async dispose() {
        release();
      },
    };
  };
  return {
    id: "fake",
    capabilities: () => CAPS,
    async createSession(opts: SessionOptions) {
      return makeSession({ runtimeId: "fake", sessionId: `rt_${++seq}`, cwd: opts.cwd });
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };
}

function textOf(result: { readonly content: readonly unknown[] }): string {
  const first = result.content[0];
  return first && typeof first === "object" && "text" in first && typeof first.text === "string"
    ? first.text
    : "";
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Harness {
  readonly kernel: Kernel;
  readonly sessions: SessionService;
  readonly agents: AgentService;
  readonly inbox: SessionInboxService;
  readonly repoDir: string;
  readonly miraHome: string;
}

function createHarness(): Harness {
  const repoDir = makeTempGitRepo();
  const miraHome = makeTempDir("mira-home-");
  const wtBase = makeTempDir("mira-wt-");
  const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
  const kernel = createKernel();
  kernel.services.register("runtime", makeHangingRuntime());
  kernel.services.register("git", new GitService(() => configStore));
  const sessions = new SessionService(kernel);
  const roles = new RoleRegistry(kernel, { homeDir: miraHome });
  const inbox = new SessionInboxService(kernel, sessions, {
    getConfig: () => ({
      userPromptFirst: true,
      steerWhileRunning: false,
      mergeWindowMs: 5,
      maxItemChars: 6000,
      pauseAfterUserAbort: true,
    }),
  });
  const agents = new AgentService(kernel, sessions, roles, inbox, {
    configStore,
    idleSweepIntervalMs: 0,
    getTeamConfig: () => ({
      ...DEFAULT_TEAM_PARITY_CONFIG,
      yieldReminderMax: 0,
      isolationRoot: wtBase,
    }),
  });
  kernel.services.register("inbox", inbox);
  kernel.services.register("agents", agents);
  return { kernel, sessions, agents, inbox, repoDir, miraHome };
}

async function spawnIsolated(h: Harness, parentId: string) {
  const { agents } = await h.agents.spawn({
    parentSessionId: parentId,
    cwd: h.repoDir,
    tasks: [{ agent: "scout", name: "owner", task: "edit files", isolated: true }],
  });
  const id = agents[0]!.id;
  await waitFor(() => h.agents.findAgent(id)?.status === "running");
  const isolation = h.agents.findAgent(id)!.isolation;
  const wt = typeof isolation?.worktreePath === "string" ? isolation.worktreePath : "";
  return { id, wt };
}

describe("killing an isolated agent keeps work alive", () => {
  it("keeps the worktree while a successor agent runs inside it and tells the lead", async () => {
    const h = createHarness();
    const parent = await h.sessions.createSession({ cwd: h.repoDir });
    const owner = await spawnIsolated(h, parent.id);

    const { agents: succ } = await h.agents.spawn({
      parentSessionId: parent.id,
      cwd: owner.wt,
      tasks: [{ agent: "scout", name: "successor", task: "continue", isolated: false }],
    });
    await waitFor(() => h.agents.findAgent(succ[0]!.id)?.status === "running");
    fs.writeFileSync(path.join(owner.wt, "WIP.txt"), "successor work\n", "utf8");

    await h.agents.kill(owner.id);

    expect(fs.existsSync(path.join(owner.wt, "WIP.txt"))).toBe(true);
    const notices = await h.inbox.list(parent.id);
    expect(
      notices.some(
        (n) => n.kind === "system.notice" && JSON.stringify(n.payload).includes("NOT removed"),
      ),
    ).toBe(true);
    h.agents.dispose();
  });

  it("saves uncommitted changes to a patch before removing an unused worktree", async () => {
    const h = createHarness();
    const parent = await h.sessions.createSession({ cwd: h.repoDir });
    const owner = await spawnIsolated(h, parent.id);
    fs.writeFileSync(path.join(owner.wt, "WIP.txt"), "unsaved work\n", "utf8");

    await h.agents.kill(owner.id);

    expect(fs.existsSync(owner.wt)).toBe(false);
    const patchesDir = path.join(h.miraHome, "patches");
    const saved = fs.readdirSync(patchesDir).filter((f) => f.startsWith(`${owner.id}-discarded-`));
    expect(saved).toHaveLength(1);
    expect(fs.readFileSync(path.join(patchesDir, saved[0]!), "utf8")).toContain("unsaved work");
    h.agents.dispose();
  });
});

describe("a failed agent still exposes its original brief", () => {
  it("returns assignment and context from agent://<id> and agent://<id>/assignment after failure", async () => {
    const h = createHarness();
    const parent = await h.sessions.createSession({ cwd: h.repoDir });
    const { agents } = await h.agents.spawn({
      parentSessionId: parent.id,
      cwd: h.repoDir,
      context: "Shared goal: ship #2607",
      tasks: [{ agent: "scout", name: "worker", task: "Audit the payment module" }],
    });
    const id = agents[0]!.id;
    await waitFor(() => h.agents.findAgent(id)?.status === "running");
    await h.agents.kill(id);
    const ctx = { metadata: { sessionId: parent.id } };

    const full = await executeReadTool({ path: `agent://${id}` }, ctx, h.kernel);
    const fullText = textOf(full);
    expect(fullText).toContain("status=killed");
    expect(fullText).toContain("Audit the payment module");
    expect(fullText).toContain("Shared goal: ship #2607");

    const brief = await executeReadTool({ path: `agent://${id}/assignment` }, ctx, h.kernel);
    expect(brief.isError).toBeUndefined();
    expect(textOf(brief)).toContain("Audit the payment module");
    h.agents.dispose();
  });
});

describe("monthly allowance 429 is a hard quota", () => {
  const MSG =
    "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset.";

  it("classifies the allowance error as quota-exhausted and caps guessed cooldowns at 6h", () => {
    expect(classifyModelError(MSG)).toEqual({ kind: "quota-exhausted" });
    expect(quotaExhaustedUntil(MSG, Date.UTC(2026, 11, 10, 12))).toBe(Date.UTC(2026, 11, 10, 18));
    expect(quotaExhaustedUntil(MSG, Date.UTC(2026, 11, 31, 22))).toBe(Date.UTC(2027, 0, 1));
    expect(quotaExhaustedUntil("daily quota exceeded", 1_000)).toBe(1_000 + 6 * 3_600_000);
    // Ordinary 429 stays a transient rate limit.
    expect(classifyModelError("429 Too Many Requests").kind).toBe("rate-limit");
  });
});
