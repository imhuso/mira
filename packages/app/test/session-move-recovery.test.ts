import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type {
  CommandUsageRecord,
  EventAppendInput,
  EventQuery,
  PromptHistoryRecord,
  SessionSearchDocument,
  Store,
  StoredEvent,
} from "@mira/store-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentService,
  AppPluginHost,
  ChannelService,
  CoreCommandRegistry,
  CoreRpcRouter,
  createSecretService,
  DEFAULT_TEAM_PARITY_CONFIG,
  GitService,
  InMemorySecretBackend,
  LayeredConfigService,
  MiraConfigStore,
  PromptTemplateRegistry,
  RoleRegistry,
  SESSION_COMPACTED_TOPIC,
  SESSION_UPDATED_TOPIC,
  SessionInboxService,
  SessionService,
  type SessionCompactedEventPayload,
  type SessionSummary,
} from "../src/index.ts";

const tempDirs: string[] = [];

/** Flushes fire-and-forget KV writes so persistence assertions see them. */
async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** An explicit model keeps `app.sessions.start` independent of any ModelService setup. */
const PLUGIN_TEST_MODEL = { provider: "test", id: "test-model" } as const;

interface PluginHostHarness {
  readonly sessions: SessionService;
  readonly host: AppPluginHost;
  readonly router: CoreRpcRouter;
  readonly fake: FakeMoveRuntime;
  readonly emitted: readonly SessionSummary[];
  waitForIdle(sessionId: string): Promise<void>;
}

/**
 * Boots a plugin-facing stack (`app.sessions.start` -> SessionService -> RPC) on top
 * of the transcript fake so project ownership can be asserted end to end.
 */
function createPluginHostHarness(store: Store): PluginHostHarness {
  const fake = createTranscriptRuntime();
  const kernel = createKernel();
  kernel.services.register("store", store, "test");
  kernel.services.register("runtime", fake.runtime, "test");
  const sessions = new SessionService(kernel);
  const emitted: SessionSummary[] = [];
  kernel.events.on<SessionSummary>(SESSION_UPDATED_TOPIC, (summary) => {
    emitted.push(summary);
  });
  const secrets = createSecretService({ backend: new InMemorySecretBackend() });
  const host = new AppPluginHost({
    kernel,
    sessions,
    channels: new ChannelService(kernel),
    commands: new CoreCommandRegistry(kernel),
    listWorkspaces: async () => [],
    getSecrets: () => secrets,
  });
  const router = new CoreRpcRouter(kernel, sessions);
  return {
    sessions,
    host,
    router,
    fake,
    emitted,
    async waitForIdle(sessionId: string): Promise<void> {
      for (let i = 0; i < 200; i++) {
        const current = sessions.getSession(sessionId);
        if (current?.status !== "running") {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`session ${sessionId} did not become idle`);
    },
  };
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function real(p: string): string {
  return fs.realpathSync(p);
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_ALLOW_PROTOCOL: "file",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on temp dirs
    }
  }
});

function createInMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  const searchDocs = new Map<string, SessionSearchDocument>();
  const promptHistoryRows: PromptHistoryRecord[] = [];
  const cmdUsage = new Map<string, CommandUsageRecord>();
  let seq = 0;

  return {
    kv: {
      async get<T>(k: string) {
        return kvMap.get(k) as T | undefined;
      },
      async set<T>(k: string, v: T) {
        kvMap.set(k, v);
      },
      async delete(k: string) {
        return kvMap.delete(k);
      },
      async list(prefix?: string) {
        const keys = [...kvMap.keys()].sort();
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      },
      async listEntries<T>(prefix?: string) {
        const keys = [...kvMap.keys()].sort();
        const filtered = prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
        return filtered.map((key) => ({ key, value: kvMap.get(key) as T }));
      },
    },
    events: {
      async append<TPayload = unknown>(e: EventAppendInput<TPayload>) {
        const stored: StoredEvent<TPayload> = {
          seq: ++seq,
          id: e.id ?? `ev-${seq}`,
          timestamp: e.timestamp ?? Date.now(),
          type: e.type,
          ...(e.streamId !== undefined ? { streamId: e.streamId } : {}),
          payload: e.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<TPayload = unknown>(opts?: EventQuery) {
        let out = events.filter((e) => !opts?.streamId || e.streamId === opts.streamId);
        if (opts?.type) out = out.filter((e) => e.type === opts.type);
        if (opts?.afterSeq !== undefined) {
          out = out.filter((e) => e.seq > opts.afterSeq!);
        }
        if (opts?.order === "desc") out = [...out].reverse();
        if (opts?.limit !== undefined) out = out.slice(0, opts.limit);
        return out as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number) {
        const before = events.length;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeq) {
            events.splice(i, 1);
          }
        }
        return before - events.length;
      },
    },
    sessionSearch: {
      async upsert(doc) {
        searchDocs.set(doc.sessionId, doc);
      },
      async remove(sessionId) {
        return searchDocs.delete(sessionId);
      },
      async search() {
        return [];
      },
    },
    promptHistory: {
      async record(entry) {
        const now = entry.updatedAt ?? Date.now();
        const row: PromptHistoryRecord = {
          id: `ph-${promptHistoryRows.length + 1}`,
          text: entry.text,
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
          count: entry.count ?? 1,
          createdAt: entry.createdAt ?? now,
          updatedAt: now,
        };
        promptHistoryRows.push(row);
        return row;
      },
      async search() {
        return [];
      },
      async count() {
        return promptHistoryRows.length;
      },
      async prune() {
        return 0;
      },
    },
    commandUsage: {
      async record(name, timestamp) {
        const prev = cmdUsage.get(name);
        const next: CommandUsageRecord = {
          name,
          count: (prev?.count ?? 0) + 1,
          lastUsedAt: timestamp ?? Date.now(),
        };
        cmdUsage.set(name, next);
        return next;
      },
      async get(name) {
        return cmdUsage.get(name);
      },
      async list() {
        return [...cmdUsage.values()];
      },
    },
    async close() {},
  };
}

interface TranscriptEntry {
  readonly role: "user" | "assistant" | "toolResult";
  readonly text: string;
}

interface FakeMoveRuntime {
  readonly runtime: AgentRuntime;
  readonly createCalls: Array<{ readonly sessionId: string; readonly opts: SessionOptions }>;
  readonly resumeCalls: Array<{
    readonly ref: SessionRef;
    readonly opts?: Partial<SessionOptions>;
  }>;
  readonly promptCalls: Array<{
    readonly sessionId: string;
    readonly cwd: string;
    readonly text: string;
    readonly seenHistory: readonly TranscriptEntry[];
  }>;
  readonly transcripts: Map<string, TranscriptEntry[]>;
  setFailResume(fail: boolean | ((ref: SessionRef, opts?: Partial<SessionOptions>) => boolean)): void;
  setHoldNextTurn(hold: boolean): void;
  releaseHeldTurn(): void;
}

function createTranscriptRuntime(
  replyFn?: (input: UserInput, cwd: string, history: readonly TranscriptEntry[]) => {
    readonly text: string;
    readonly toolCall?: { readonly name: string; readonly output: string };
  },
): FakeMoveRuntime {
  let seq = 0;
  const createCalls: FakeMoveRuntime["createCalls"] = [];
  const resumeCalls: FakeMoveRuntime["resumeCalls"] = [];
  const promptCalls: FakeMoveRuntime["promptCalls"] = [];
  const transcripts = new Map<string, TranscriptEntry[]>();
  let failResumePredicate: (ref: SessionRef, opts?: Partial<SessionOptions>) => boolean =
    () => false;
  let holdNextTurn = false;
  let heldResolve: (() => void) | undefined;

  const makeSession = (id: string, cwd: string): RuntimeSession => {
    if (!transcripts.has(id)) {
      transcripts.set(id, []);
    }
    const history = transcripts.get(id)!;
    return {
      ref: { runtimeId: "test-rt", sessionId: id, cwd },
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        const snapshot = [...history];
        promptCalls.push({ sessionId: id, cwd, text: input.text, seenHistory: snapshot });
        history.push({ role: "user", text: input.text });
        if (holdNextTurn) {
          holdNextTurn = false;
          await new Promise<void>((resolve) => {
            heldResolve = resolve;
          });
        }
        const reply = replyFn
          ? replyFn(input, cwd, snapshot)
          : { text: `ok@${cwd}` };
        if (reply.toolCall) {
          yield {
            type: "tool.start",
            id: `tc-${promptCalls.length}`,
            name: reply.toolCall.name,
            input: { cwd },
          };
          yield {
            type: "tool.end",
            id: `tc-${promptCalls.length}`,
            output: reply.toolCall.output,
          };
          history.push({ role: "toolResult", text: reply.toolCall.output });
        }
        yield { type: "text.delta", text: reply.text };
        history.push({ role: "assistant", text: reply.text });
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {},
      async respond() {},
      async setModel() {},
      async compact() {
        return { summary: "compacted" };
      },
      async dispose() {},
    };
  };

  const runtime: AgentRuntime = {
    id: "test-rt",
    supportedApis: () => [],
    capabilities: () => ({
      sessionResume: true,
      streaming: true,
      thinkingStream: false,
      toolCalls: true,
      approvalCallback: false,
      mcp: false,
      customTools: true,
      imageAttachments: false,
      permissionModes: ["default", "auto"],
      thinkingLevels: false,
      compaction: true,
      contextShake: true,
      contextUsage: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      subagents: false,
      modelSwitching: true,
      modelProviders: false,
      listModels: true,
      modelSwitchInTurn: false,
    }),
    async listModels() {
      return [{ id: "test-model", provider: "test", name: "Test Model" }];
    },
    async createSession(opts: SessionOptions) {
      const id = `rt-${++seq}`;
      createCalls.push({ sessionId: id, opts });
      return makeSession(id, opts.cwd);
    },
    async resumeSession(ref: SessionRef, opts?: Partial<SessionOptions>) {
      resumeCalls.push({ ref, opts });
      if (failResumePredicate(ref, opts)) {
        throw new Error(`ENOTFOUND: raw internal disk path /secret/${ref.sessionId}.jsonl`);
      }
      return makeSession(ref.sessionId, opts?.cwd ?? ref.cwd ?? "");
    },
  };

  return {
    runtime,
    createCalls,
    resumeCalls,
    promptCalls,
    transcripts,
    setFailResume(fail) {
      failResumePredicate = typeof fail === "function" ? fail : () => fail;
    },
    setHoldNextTurn(hold) {
      holdNextTurn = hold;
    },
    releaseHeldTurn() {
      heldResolve?.();
      heldResolve = undefined;
    },
  };
}

describe("session move full-context recovery and project ownership", () => {
  it("AC1: resumes original transcript with full messages & tool results, delivers only one-line move notice, and handles multi-move + move-back", async () => {
    const tmp = makeTempDir("mira-ac1-");
    const dirA = path.join(tmp, "dir-a");
    const dirB = path.join(tmp, "dir-b");
    const dirC = path.join(tmp, "dir-c");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime((input, cwd) => {
      if (input.text === "turn-1") {
        return {
          text: "read complete in dir-a",
          toolCall: { name: "read", output: "TOOL_RESULT_SECRET_42" },
        };
      }
      return { text: `replied@${cwd}` };
    });
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const originalRuntimeId = fake.createCalls[0]!.sessionId;

    // Turn 1 in dirA produces a tool result and assistant reply.
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "turn-1",
      wait: true,
    });

    // Move dirA -> dirB
    await router.dispatch("session.move", {
      sessionId: session.id,
      cwd: dirB,
    });

    // Turn 2 in dirB must resume original runtime session (not createSession)
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "turn-2",
      wait: true,
    });

    expect(fake.createCalls).toHaveLength(1);
    expect(fake.resumeCalls).toHaveLength(1);
    expect(fake.resumeCalls[0]!.ref.sessionId).toBe(originalRuntimeId);
    expect(fake.resumeCalls[0]!.ref.cwd).toBe(path.resolve(dirB));

    const turn2 = fake.promptCalls[1]!;
    expect(turn2.sessionId).toBe(originalRuntimeId);
    expect(turn2.cwd).toBe(path.resolve(dirB));
    // Full history (user + toolResult + assistant) preserved without rewriting.
    expect(turn2.seenHistory).toEqual([
      { role: "user", text: "turn-1" },
      { role: "toolResult", text: "TOOL_RESULT_SECRET_42" },
      { role: "assistant", text: "read complete in dir-a" },
    ]);
    // Only the one-line move notice is prepended; no `<mira_recovered_context>`.
    expect(turn2.text).toBe(
      `[Session working directory moved from ${dirA} to ${path.resolve(dirB)}]\n\nturn-2`,
    );
    expect(turn2.text).not.toContain("<mira_recovered_context>");

    // Two moves before a turn: dirB -> dirC -> dirA (model last knew dirB)
    await router.dispatch("session.move", { sessionId: session.id, cwd: dirC });
    await router.dispatch("session.move", { sessionId: session.id, cwd: dirA });
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "turn-3",
      wait: true,
    });
    const turn3 = fake.promptCalls[2]!;
    expect(turn3.text).toBe(
      `[Session working directory moved from ${path.resolve(dirB)} to ${path.resolve(dirA)}]\n\nturn-3`,
    );

    // Move away and back before any turn: dirA -> dirC -> dirA => no notice needed!
    await router.dispatch("session.move", { sessionId: session.id, cwd: dirC });
    await router.dispatch("session.move", { sessionId: session.id, cwd: dirA });
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "turn-4",
      wait: true,
    });
    expect(fake.promptCalls[3]!.text).toBe("turn-4");

    await store.close();
  });

  it("AC2: falls back to summary + persistent localized degraded notice (no raw errors) when resume fails with activity, and stays silent without activity", async () => {
    const tmp = makeTempDir("mira-ac2-");
    const dirA = path.join(tmp, "dir-a");
    const dirB = path.join(tmp, "dir-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime();
    const notifications: Array<{
      readonly code?: string;
      readonly message: string;
      readonly title?: string;
      readonly tone?: string;
    }> = [];
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    const router = new CoreRpcRouter(kernel);
    kernel.events.on<{
      readonly code?: string;
      readonly message: string;
      readonly title?: string;
      readonly tone?: string;
    }>("plugin.notification", (p) => {
      notifications.push(p);
    });

    const compactedEvents: SessionCompactedEventPayload[] = [];
    kernel.events.on<SessionCompactedEventPayload>(SESSION_COMPACTED_TOPIC, (p) => {
      compactedEvents.push(p);
    });

    // Case 1: Session WITH activity fails resume -> fallback createSession + summary + persistent degraded notice
    const activeSession = (await router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    await router.dispatch("session.prompt", {
      sessionId: activeSession.id,
      text: "remember banana-123",
      wait: true,
    });

    fake.setFailResume(true);
    await router.dispatch("session.move", {
      sessionId: activeSession.id,
      cwd: dirB,
    });
    await router.dispatch("session.prompt", {
      sessionId: activeSession.id,
      text: "after-failed-resume",
      wait: true,
    });

    const fallbackPrompt = fake.promptCalls.at(-1)!;
    expect(fallbackPrompt.text).toContain("<mira_recovered_context>");
    expect(fallbackPrompt.text).toContain("remember banana-123");
    expect(fallbackPrompt.text).toContain(
      `[Session working directory moved from ${dirA} to ${path.resolve(dirB)}]`,
    );

    // Persistent `session.compacted` event stored in SQLite event log with `degraded: true` and no raw error
    expect(compactedEvents).toHaveLength(1);
    expect(compactedEvents[0]).toEqual({
      sessionId: activeSession.id,
      automatic: true,
      degraded: true,
    });
    const persistedDegraded = await store.events.read({
      streamId: activeSession.id,
      type: SESSION_COMPACTED_TOPIC,
    });
    expect(persistedDegraded).toHaveLength(1);
    expect(JSON.stringify(persistedDegraded[0]!.payload)).not.toContain("ENOTFOUND");
    expect(JSON.stringify(persistedDegraded[0]!.payload)).not.toContain("/secret/");

    // Localized notification emitted without raw error text
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.code).toBe("session.contextDegraded");
    expect(notifications[0]!.message).not.toContain("ENOTFOUND");
    expect(notifications[0]!.message).not.toContain("/secret/");

    // Case 2: Empty session WITH NO activity fails resume -> silent fallback, NO degraded notice, NO summary
    const emptySession = (await router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    await router.dispatch("session.move", {
      sessionId: emptySession.id,
      cwd: dirB,
    });
    await router.dispatch("session.prompt", {
      sessionId: emptySession.id,
      text: "first-ever-turn",
      wait: true,
    });

    expect(compactedEvents).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    const emptyPrompt = fake.promptCalls.at(-1)!;
    expect(emptyPrompt.text).not.toContain("<mira_recovered_context>");

    await store.close();
  });

  it("AC3: resolves project ownership for worktrees, normal repo subdirs, submodules, plain dirs, other repos, and respects explicit projectCwd across restarts", async () => {
    const tmp = makeTempDir("mira-ac3-");
    const repoA = initGitRepo(path.join(tmp, "repo-a"));
    const repoASubdir = path.join(repoA, "packages", "sub");
    fs.mkdirSync(repoASubdir, { recursive: true });

    const wtA = path.join(tmp, "repo-a-wt");
    git(repoA, ["worktree", "add", "-b", "feat/a", wtA, "HEAD"]);
    const wtASubdir = path.join(wtA, "nested");
    fs.mkdirSync(wtASubdir, { recursive: true });

    const subSource = initGitRepo(path.join(tmp, "sub-source"));
    git(repoA, ["submodule", "add", subSource, "vendor/submod"]);
    git(repoA, ["commit", "-m", "add submodule"]);
    const repoASubmodule = path.join(repoA, "vendor", "submod");

    const repoB = initGitRepo(path.join(tmp, "repo-b"));
    const wtB = path.join(tmp, "repo-b-wt");
    git(repoB, ["worktree", "add", "-b", "feat/b", wtB, "HEAD"]);

    const plainDir = path.join(tmp, "plain-dir");
    fs.mkdirSync(plainDir, { recursive: true });

    const store = createInMemoryStore();
    const fake = createTranscriptRuntime();
    const makeRouter = () => {
      const kernel = createKernel();
      kernel.services.register("store", store, "test");
      kernel.services.register("runtime", fake.runtime, "test");
      return { kernel, router: new CoreRpcRouter(kernel) };
    };

    const { router } = makeRouter();

    // 1. Create directly in linked worktree -> projectCwd is main repoA root
    const sWt = (await router.dispatch("session.create", {
      cwd: wtA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    expect(real(sWt.projectCwd ?? sWt.cwd)).toBe(real(repoA));

    // 2. Create in subdirectory of linked worktree -> projectCwd is main repoA root
    const sWtSub = (await router.dispatch("session.create", {
      cwd: wtASubdir,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    expect(real(sWtSub.projectCwd ?? sWtSub.cwd)).toBe(real(repoA));

    // 3. Create in subdirectory of normal repo -> stays that subdirectory
    const sNormalSub = (await router.dispatch("session.create", {
      cwd: repoASubdir,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    expect(real(sNormalSub.projectCwd ?? sNormalSub.cwd)).toBe(real(repoASubdir));

    // 4. Create in git submodule -> stays the submodule directory (not superproject)
    const sSubmod = (await router.dispatch("session.create", {
      cwd: repoASubmodule,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    expect(real(sSubmod.projectCwd ?? sSubmod.cwd)).toBe(real(repoASubmodule));

    // 5. Move across worktree, normal subdir, submodule, plain dir, another repo & its worktree
    const sMain = (await router.dispatch("session.create", {
      cwd: repoA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    await router.dispatch("session.prompt", {
      sessionId: sMain.id,
      text: "hi",
      wait: true,
    });

    const m1 = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: wtA,
    })) as { session: SessionSummary };
    expect(real(m1.session.projectCwd ?? m1.session.cwd)).toBe(real(repoA));

    const m2 = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: repoASubdir,
    })) as { session: SessionSummary };
    expect(real(m2.session.projectCwd ?? m2.session.cwd)).toBe(real(repoASubdir));

    const m3 = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: repoASubmodule,
    })) as { session: SessionSummary };
    expect(real(m3.session.projectCwd ?? m3.session.cwd)).toBe(real(repoASubmodule));

    const m4 = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: plainDir,
    })) as { session: SessionSummary };
    expect(real(m4.session.projectCwd ?? m4.session.cwd)).toBe(real(plainDir));

    const m5 = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: repoB,
    })) as { session: SessionSummary };
    expect(real(m5.session.projectCwd ?? m5.session.cwd)).toBe(real(repoB));

    const m6 = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: wtB,
    })) as { session: SessionSummary };
    expect(real(m6.session.projectCwd ?? m6.session.cwd)).toBe(real(repoB));

    // 6. Reorder within the SAME projectCwd does NOT mark explicit
    await router.dispatch("session.reorder", {
      sessionIds: [sMain.id],
      movedSessionId: sMain.id,
      projectCwd: repoB,
    });
    const mAfterSameReorder = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: plainDir,
    })) as { session: SessionSummary };
    expect(real(mAfterSameReorder.session.projectCwd ?? mAfterSameReorder.session.cwd)).toBe(
      real(plainDir),
    );

    // 7. Reorder that REALLY changes projectCwd marks explicit and survives moves + Core restart
    await router.dispatch("session.reorder", {
      sessionIds: [sMain.id],
      movedSessionId: sMain.id,
      projectCwd: repoA,
    });
    const mAfterDiffReorder = (await router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: repoB,
    })) as { session: SessionSummary };
    expect(real(mAfterDiffReorder.session.projectCwd ?? mAfterDiffReorder.session.cwd)).toBe(
      real(repoA),
    );

    // 8. Explicit projectCwd via session.update survives moves + Core restart
    const sExplicit = (await router.dispatch("session.create", {
      cwd: repoA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    await router.dispatch("session.prompt", {
      sessionId: sExplicit.id,
      text: "pin me",
      wait: true,
    });
    await router.dispatch("session.update", {
      sessionId: sExplicit.id,
      projectCwd: repoA,
    });
    const mPinned = (await router.dispatch("session.move", {
      sessionId: sExplicit.id,
      cwd: plainDir,
    })) as { session: SessionSummary };
    expect(real(mPinned.session.projectCwd ?? mPinned.session.cwd)).toBe(real(repoA));

    // 9. Legacy persisted session (no projectCwdExplicit marker) is treated as not explicit
    await store.kv.set(`session:legacy-1`, {
      id: "legacy-1",
      runtimeId: "test-rt",
      cwd: repoA,
      projectCwd: repoB,
      status: "idle",
      model: { id: "test-model", provider: "test" },
      modelSource: "explicit",
      thinkingSource: "settings",
      permissionMode: "default",
      permissionSource: "settings",
      createdAt: Date.now(),
      title: "legacy session",
      activity: { state: "idle", since: Date.now(), lastEventAt: Date.now() },
    });

    // Simulate Core restart
    const restarted = makeRouter();
    await restarted.kernel.services.get<SessionService>("sessions").hydrateFromStore();

    const mAfterRestart1 = (await restarted.router.dispatch("session.move", {
      sessionId: sMain.id,
      cwd: plainDir,
    })) as { session: SessionSummary };
    expect(real(mAfterRestart1.session.projectCwd ?? mAfterRestart1.session.cwd)).toBe(
      real(repoA),
    );

    const mAfterRestart2 = (await restarted.router.dispatch("session.move", {
      sessionId: sExplicit.id,
      cwd: repoB,
    })) as { session: SessionSummary };
    expect(real(mAfterRestart2.session.projectCwd ?? mAfterRestart2.session.cwd)).toBe(
      real(repoA),
    );

    const mLegacy = (await restarted.router.dispatch("session.move", {
      sessionId: "legacy-1",
      cwd: plainDir,
    })) as { session: SessionSummary };
    expect(real(mLegacy.session.projectCwd ?? mLegacy.session.cwd)).toBe(real(plainDir));

    await store.close();
  });

  it("AC4: survives Core restart after move (full resume + one-time move notice) and preserves pending summary rebuild across restart", async () => {
    const tmp = makeTempDir("mira-ac4-");
    const dirA = path.join(tmp, "dir-a");
    const dirB = path.join(tmp, "dir-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const store = createInMemoryStore();
    const fake = createTranscriptRuntime((input, cwd) => ({
      text: input.text.includes("first") ? "alpha-answer" : `ok@${cwd}`,
    }));
    const bootCore = async () => {
      const kernel = createKernel();
      kernel.services.register("store", store, "test");
      kernel.services.register("runtime", fake.runtime, "test");
      const router = new CoreRpcRouter(kernel);
      await kernel.services.get<SessionService>("sessions").hydrateFromStore();
      return { kernel, router };
    };

    // Boot 1: create -> prompt -> move
    const core1 = await bootCore();
    const session = (await core1.router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const origRtId = fake.createCalls[0]!.sessionId;

    await core1.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "first turn",
      wait: true,
    });
    await core1.router.dispatch("session.move", {
      sessionId: session.id,
      cwd: dirB,
    });

    // Boot 2 (Core restart before next turn): must resume original transcript and deliver move notice ONCE
    const core2 = await bootCore();
    await core2.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "second turn after restart",
      wait: true,
    });

    expect(fake.createCalls).toHaveLength(1);
    expect(fake.resumeCalls).toHaveLength(1);
    expect(fake.resumeCalls[0]!.ref.sessionId).toBe(origRtId);
    expect(fake.resumeCalls[0]!.ref.cwd).toBe(path.resolve(dirB));
    expect(fake.promptCalls[1]!.text).toBe(
      `[Session working directory moved from ${dirA} to ${path.resolve(dirB)}]\n\nsecond turn after restart`,
    );
    expect(fake.promptCalls[1]!.text).not.toContain("<mira_recovered_context>");

    // Boot 3 (another Core restart after notice was consumed): must NOT re-deliver move notice
    const core3 = await bootCore();
    await core3.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "third turn",
      wait: true,
    });
    expect(fake.promptCalls[2]!.text).toBe("third turn");

    // Pending `needsContextRebuild` survives Core restart and is consumed once
    const kvKey = `session:${session.id}`;
    const persisted = (await store.kv.get<Record<string, unknown>>(kvKey))!;
    await store.kv.set(kvKey, {
      ...persisted,
      needsContextRebuild: true,
      movedFromCwd: dirA,
    });

    const core4 = await bootCore();
    await core4.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "fourth turn after pending rebuild",
      wait: true,
    });
    expect(fake.promptCalls[3]!.text).toContain("<mira_recovered_context>");
    expect(fake.promptCalls[3]!.text).toContain(
      `[Session working directory moved from ${dirA} to ${path.resolve(dirB)}]`,
    );

    // Boot 5: flags cleared once consumed
    const core5 = await bootCore();
    await core5.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "fifth turn",
      wait: true,
    });
    expect(fake.promptCalls[4]!.text).toBe("fifth turn");

    await store.close();
  });

  it("AC4b: a real resume failure (not a simulated KV write) followed by a Core restart still delivers the recovered summary exactly once", async () => {
    const tmp = makeTempDir("mira-ac4b-");
    const dirA = path.join(tmp, "dir-a");
    const dirB = path.join(tmp, "dir-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const store = createInMemoryStore();
    const fake = createTranscriptRuntime((input) => ({ text: `answer:${input.text}` }));
    const bootCore = async () => {
      const kernel = createKernel();
      kernel.services.register("store", store, "test");
      kernel.services.register("runtime", fake.runtime, "test");
      const sessions = new SessionService(kernel);
      await sessions.hydrateFromStore();
      const router = new CoreRpcRouter(kernel, sessions);
      return { kernel, sessions, router };
    };

    // Boot 1: create -> prompt -> move
    const core1 = await bootCore();
    const session = (await core1.router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    await core1.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "first turn",
      wait: true,
    });
    await core1.router.dispatch("session.move", {
      sessionId: session.id,
      cwd: dirB,
    });

    // A real resume failure outside a prompt turn: `shakeSession` re-opens the runtime
    // session, the runtime cannot resume it, and the fallback rebuilds a fresh one and
    // persists the pending summary without delivering it yet. The call itself then fails
    // on the capability check (the fake runtime implements no `shake`).
    fake.setFailResume(true);
    await expect(core1.sessions.shakeSession(session.id)).rejects.toThrow(
      /does not implement session.shake/,
    );
    fake.setFailResume(false);

    expect(fake.createCalls).toHaveLength(2); // original + real fallback rebuild
    const persistedAfterFailure = (await store.kv.get<Record<string, unknown>>(
      `session:${session.id}`,
    ))!;
    expect(persistedAfterFailure.needsContextRebuild).toBe(true);

    // Boot 2 (Core restart before the summary is delivered): delivers it once, with the move notice.
    const core2 = await bootCore();
    await core2.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "second turn after real failure",
      wait: true,
    });
    expect(fake.promptCalls[1]!.text).toContain("<mira_recovered_context>");
    expect(fake.promptCalls[1]!.text).toContain(
      `[Session working directory moved from ${dirA} to ${path.resolve(dirB)}]`,
    );

    // Boot 3: the recovered summary is not re-delivered.
    const core3 = await bootCore();
    await core3.router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "third turn",
      wait: true,
    });
    expect(fake.promptCalls[2]!.text).toBe("third turn");

    await store.close();
  });

  it("recovers deleted worktree via full transcript resume (no summary) and preserves explicit projectCwd if still existing", async () => {
    const tmp = makeTempDir("mira-deleted-wt-");
    const repo = initGitRepo(path.join(tmp, "repo"));
    const wt = path.join(tmp, "repo-wt-del");
    git(repo, ["worktree", "add", "-b", "feat/del", wt, "HEAD"]);
    const pinnedProject = path.join(tmp, "pinned-project");
    fs.mkdirSync(pinnedProject, { recursive: true });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: wt,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const origRtId = fake.createCalls[0]!.sessionId;

    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "work in worktree",
      wait: true,
    });

    // Remove worktree on disk while session still points at it
    git(repo, ["worktree", "remove", "--force", wt]);
    expect(fs.existsSync(wt)).toBe(false);

    // Next turn recovers to main repo root, resumes original transcript, no summary injected
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "continue after worktree deleted",
      wait: true,
    });

    expect(fake.createCalls).toHaveLength(1);
    expect(fake.resumeCalls).toHaveLength(1);
    expect(fake.resumeCalls[0]!.ref.sessionId).toBe(origRtId);
    expect(real(fake.resumeCalls[0]!.ref.cwd!)).toBe(real(repo));
    const afterRecovery = fake.promptCalls[1]!;
    expect(afterRecovery.seenHistory).toHaveLength(2);
    expect(afterRecovery.text).toContain("Session working directory moved from");
    expect(afterRecovery.text).not.toContain("<mira_recovered_context>");

    // Also test explicit projectCwd preservation during missing-cwd recovery
    const wt2 = path.join(tmp, "repo-wt-del-2");
    git(repo, ["worktree", "add", "-b", "feat/del2", wt2, "HEAD"]);
    const s2 = (await router.dispatch("session.create", {
      cwd: wt2,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    await router.dispatch("session.update", {
      sessionId: s2.id,
      projectCwd: pinnedProject,
    });
    git(repo, ["worktree", "remove", "--force", wt2]);
    await router.dispatch("session.prompt", {
      sessionId: s2.id,
      text: "recover with explicit project",
      wait: true,
    });
    const s2After = (await router.dispatch("session.get", {
      sessionId: s2.id,
    })) as SessionSummary;
    expect(real(s2After.cwd)).toBe(real(pinnedProject));
    expect(real(s2After.projectCwd ?? s2After.cwd)).toBe(real(pinnedProject));

    await store.close();
  });

  it("AC5: rejects moving a running session with SESSION_BUSY and auto-continues a session waiting for move with resumed transcript", async () => {
    const tmp = makeTempDir("mira-ac5-");
    const dirA = path.join(tmp, "dir-a");
    const dirB = path.join(tmp, "dir-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime((input) => {
      if (input.text === "waiting-turn") {
        return {
          text: "Please use /move to switch to the target directory so I can continue.",
        };
      }
      return { text: "continued" };
    });
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const origRtId = fake.createCalls[0]!.sessionId;

    // Hold a turn in flight and verify session.move rejects with SESSION_BUSY
    fake.setHoldNextTurn(true);
    const inFlight = router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "waiting-turn",
      wait: true,
    });
    for (let i = 0; i < 40 && fake.promptCalls.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await expect(
      router.dispatch("session.move", {
        sessionId: session.id,
        cwd: dirB,
      }),
    ).rejects.toMatchObject({ code: "SESSION_BUSY" });

    fake.releaseHeldTurn();
    await inFlight;

    // Now move while idle & waiting for move -> auto-continues AND resumes original transcript
    const moveRes = (await router.dispatch("session.move", {
      sessionId: session.id,
      cwd: dirB,
    })) as { ok: true; autoContinued: boolean };
    expect(moveRes.autoContinued).toBe(true);

    for (let i = 0; i < 80 && fake.promptCalls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fake.createCalls).toHaveLength(1);
    expect(fake.resumeCalls).toHaveLength(1);
    expect(fake.resumeCalls[0]!.ref.sessionId).toBe(origRtId);
    expect(fake.promptCalls[1]!.text).not.toContain("<mira_recovered_context>");

    await store.close();
  });

  it("refreshes write roots, promptCwd, and directory-specific systemPrompt only when needed (keeping systemPrompt byte-identical otherwise)", async () => {
    const tmp = makeTempDir("mira-req5-");
    const dirA = path.join(tmp, "dir-a");
    const dirB = path.join(tmp, "dir-b");
    const dirC = path.join(tmp, "dir-c");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(path.join(dirC, ".mira", "prompts"), { recursive: true });
    fs.writeFileSync(
      path.join(dirC, ".mira", "prompts", "session.outcomeRule.md"),
      "CUSTOM_OUTCOME_RULE_FOR_DIR_C",
    );

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "global-config.yml"),
    });
    const prompts = new PromptTemplateRegistry({
      miraHomeDir: path.join(tmp, "mira-home"),
    });
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    kernel.services.register("config.layered", layered, "test");
    kernel.services.register("prompts.registry", prompts, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
      allowedWriteRoots: [dirA],
      metadata: { promptCwd: dirA },
    })) as SessionSummary;
    const initialSystemPrompt = fake.createCalls[0]!.opts.systemPrompt;
    expect(initialSystemPrompt).toBeTruthy();

    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "turn-a",
      wait: true,
    });

    // Move dirA -> dirB (identical outcome rule): systemPrompt stays byte-identical, stale write root & promptCwd cleared
    await router.dispatch("session.move", { sessionId: session.id, cwd: dirB });
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "turn-b",
      wait: true,
    });

    const resumeB = fake.resumeCalls[0]!.opts!;
    expect(resumeB.systemPrompt).toBe(initialSystemPrompt);
    expect(resumeB.allowedWriteRoots).not.toContain(path.resolve(dirA));
    expect(resumeB.metadata?.promptCwd).toBeUndefined();

    // Move dirB -> dirC (dirC overrides session.outcomeRule): systemPrompt updates to include dirC's rule
    await router.dispatch("session.move", { sessionId: session.id, cwd: dirC });
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "turn-c",
      wait: true,
    });

    const resumeC = fake.resumeCalls[1]!.opts!;
    expect(resumeC.systemPrompt).not.toBe(initialSystemPrompt);
    expect(resumeC.systemPrompt).toContain("CUSTOM_OUTCOME_RULE_FOR_DIR_C");

    await store.close();
  });

  it("handles `/move <dir>` through session.prompt identically to session.move without sending `/move` to the model", async () => {
    const tmp = makeTempDir("mira-slash-move-");
    const repo = initGitRepo(path.join(tmp, "repo"));
    const wt = path.join(tmp, "repo-wt");
    git(repo, ["worktree", "add", "-b", "feat/slash-move", wt, "HEAD"]);
    const spacedDir = path.join(tmp, "folder with spaces");
    fs.mkdirSync(spacedDir, { recursive: true });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime((input, cwd) => {
      if (input.text === "initial question") {
        return {
          text: "initial answer",
          toolCall: { name: "read", output: "SLASH_MOVE_TOOL_RESULT_99" },
        };
      }
      return { text: `after-slash-move@${cwd}` };
    });
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: repo,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const origRtId = fake.createCalls[0]!.sessionId;

    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "initial question",
      wait: true,
    });
    expect(fake.promptCalls).toHaveLength(1);

    // Send `/move <wt>` through session.prompt -> routes to SessionService.moveSession
    const moveRes = (await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: `/move ${wt}`,
    })) as {
      ok: true;
      command: string;
      previousCwd: string;
      cwd: string;
      session: SessionSummary;
    };
    expect(moveRes.ok).toBe(true);
    expect(moveRes.command).toBe("move");
    expect(real(moveRes.cwd)).toBe(real(wt));
    // Project ownership stays main repo root, identical to `session.move`
    expect(real(moveRes.session.projectCwd ?? moveRes.session.cwd)).toBe(real(repo));
    // `/move` text itself MUST NOT reach the model
    expect(fake.promptCalls).toHaveLength(1);

    // Next real turn resumes original transcript with full history & tool results, no summary
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "follow up in worktree",
      wait: true,
    });
    expect(fake.createCalls).toHaveLength(1);
    expect(fake.resumeCalls).toHaveLength(1);
    expect(fake.resumeCalls[0]!.ref.sessionId).toBe(origRtId);
    expect(real(fake.resumeCalls[0]!.ref.cwd!)).toBe(real(wt));

    const nextTurn = fake.promptCalls[1]!;
    expect(nextTurn.seenHistory).toEqual([
      { role: "user", text: "initial question" },
      { role: "toolResult", text: "SLASH_MOVE_TOOL_RESULT_99" },
      { role: "assistant", text: "initial answer" },
    ]);
    expect(nextTurn.text).toBe(
      `[Session working directory moved from ${repo} to ${path.resolve(wt)}]\n\nfollow up in worktree`,
    );
    expect(nextTurn.text).not.toContain("<mira_recovered_context>");
    expect(nextTurn.text).not.toContain("/move");

    // Also verify relative path with spaces through `/move`
    const relSpaced = path.relative(wt, spacedDir);
    const relRes = (await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: `/move ${relSpaced}`,
    })) as { ok: true; command: string; cwd: string; session: SessionSummary };
    expect(relRes.ok).toBe(true);
    expect(relRes.command).toBe("move");
    expect(real(relRes.cwd)).toBe(real(spacedDir));
    expect(real(relRes.session.projectCwd ?? relRes.session.cwd)).toBe(real(spacedDir));
    expect(fake.promptCalls).toHaveLength(2);

    await store.close();
  });

  it("regression (memory): memory calls from a worktree session receive the main repo path", async () => {
    const tmp = makeTempDir("mira-reg-memory-");
    const repo = initGitRepo(path.join(tmp, "main-repo"));
    const wt = path.join(tmp, "worktree-feature");
    git(repo, ["worktree", "add", "-b", "feat/memory-scope", wt, "HEAD"]);

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime();

    const contextCwds: Array<string | undefined> = [];
    const recordedCwds: Array<string | undefined> = [];
    const flushedCwds: Array<string | undefined> = [];
    const fakeMemory = {
      async contextForSession(session: { readonly cwd?: string }) {
        contextCwds.push(session.cwd);
        return "";
      },
      async recordCompletedTurn(turn: { readonly cwd?: string }) {
        recordedCwds.push(turn.cwd);
      },
      async flushBufferedTurns(_sessionId: string, cwd?: string) {
        flushedCwds.push(cwd);
      },
    };

    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    kernel.services.register("memory", fakeMemory, "test");
    const sessions = new SessionService(kernel);

    const session = await sessions.createSession({
      cwd: wt,
      model: { id: "test-model", provider: "test" },
    });
    expect(real(session.cwd)).toBe(real(wt));
    expect(real(session.projectCwd ?? session.cwd)).toBe(real(repo));

    await sessions.prompt(session.id, { text: "hello from worktree" });
    await sessions.compactSession(session.id);

    expect(contextCwds).toHaveLength(1);
    expect(real(contextCwds[0]!)).toBe(real(repo));
    expect(recordedCwds).toHaveLength(1);
    expect(real(recordedCwds[0]!)).toBe(real(repo));
    expect(flushedCwds).toHaveLength(1);
    expect(real(flushedCwds[0]!)).toBe(real(repo));

    await store.close();
  });

  it("regression (project config): delivery, recap, and promptSuggestion resolve from main project after worktree directory is removed", async () => {
    const tmp = makeTempDir("mira-reg-config-");
    const repo = initGitRepo(path.join(tmp, "main-repo"));
    const wt = path.join(tmp, "worktree-config");
    git(repo, ["worktree", "add", "-b", "feat/config-scope", wt, "HEAD"]);

    // Project-level delivery config lives in main repo only (untracked, absent from deleted worktree).
    fs.mkdirSync(path.join(repo, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".mira", "config.yml"),
      [
        "session:",
        "  delivery:",
        "    archiveOnPrOpen: true",
        "    autoArchiveOnMerged: true",
        "",
      ].join("\n"),
      "utf8",
    );

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "global-config.yml"),
    });
    const configSpy = vi.spyOn(layered, "getEffectiveConfig");
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    kernel.services.register("config.layered", layered, "test");
    const sessions = new SessionService(kernel);

    const session = await sessions.createSession({
      cwd: wt,
      model: { id: "test-model", provider: "test" },
    });
    expect(real(session.projectCwd ?? session.cwd)).toBe(real(repo));

    // Delete the worktree directory so any lookup by `managed.cwd` misses repo/.mira/config.yml.
    fs.rmSync(wt, { recursive: true, force: true });
    configSpy.mockClear();

    await sessions.generateRecap(session.id);
    expect(configSpy).toHaveBeenCalledTimes(1);
    expect(real(configSpy.mock.calls[0]![0]!)).toBe(real(repo));

    configSpy.mockClear();
    await sessions.suggestNextPrompt(session.id);
    expect(configSpy).toHaveBeenCalledTimes(1);
    expect(real(configSpy.mock.calls[0]![0]!)).toBe(real(repo));

    // Delivery inspection (archiveOnPrOpen) resolves project config from main repo, not deleted wt.
    configSpy.mockClear();
    const deliveryStatus = await sessions.inspectSessionDelivery(session.id, {
      withForeignChanges: true,
    });
    expect(deliveryStatus.target).toBe("none");
    expect(configSpy).toHaveBeenCalled();
    expect(
      configSpy.mock.calls.every(
        ([arg]) => typeof arg === "string" && real(arg) === real(repo),
      ),
    ).toBe(true);

    // Auto-archive on merged resolves `autoArchiveOnMerged: true` from main repo even after wt is gone.
    sessions.setSessionOutcome(session.id, {
      state: "can_close",
      summary: "finished",
      source: "reported",
      updatedAt: Date.now(),
    });
    const managed = (
      sessions as unknown as {
        sessions: Map<string, unknown>;
      }
    ).sessions.get(session.id);
    const merged = {
      sessionId: session.id,
      target: "worktree",
      state: "delivered",
      archivable: true,
      shared: false,
      checkedAt: Date.now(),
      pr: { number: 972, state: "merged" },
    } as const;
    // Without its worktree the session has no PR facts left to inspect.
    vi.spyOn(sessions, "inspectSessionDelivery").mockResolvedValue(merged);
    (
      sessions as unknown as {
        storeSessionDelivery: (
          m: unknown,
          d: {
            sessionId: string;
            target: string;
            state: string;
            archivable: boolean;
            shared: boolean;
            checkedAt: number;
            pr: { number: number; state: string };
          },
        ) => void;
      }
    ).storeSessionDelivery(managed, merged);
    await new Promise((r) => setTimeout(r, 30));
    expect(sessions.getSession(session.id)?.archived).toBe(true);

    await store.close();
  });

  it("regression (worktree state): worktree state for a session inside a linked worktree points at the main repo even when projectCwd is pinned elsewhere", async () => {
    const tmp = makeTempDir("mira-reg-wt-state-");
    const repoA = initGitRepo(path.join(tmp, "repo-alpha"));
    const wtA = path.join(tmp, "wt-alpha");
    git(repoA, ["worktree", "add", "-b", "feat/wt-state", wtA, "HEAD"]);
    const repoB = initGitRepo(path.join(tmp, "repo-beta"));

    const configStore = new MiraConfigStore(path.join(tmp, "mira-config.json"));
    const gitService = new GitService(configStore);
    const resolveRepoRootSpy = vi.spyOn(gitService, "resolveRepoRoot");

    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    kernel.services.register("git", gitService, "test");
    const sessions = new SessionService(kernel);

    const session = await sessions.createSession({
      cwd: wtA,
      model: { id: "test-model", provider: "test" },
    });
    // Explicitly pin projectCwd to another repo (repoB).
    await sessions.updateSession(session.id, { projectCwd: repoB });
    resolveRepoRootSpy.mockClear();

    const updated = await sessions.setWorktreeMode(session.id, true);
    expect(updated.worktree?.enabled).toBe(true);
    expect(real(updated.worktree!.repoRoot)).toBe(real(repoA));
    expect(updated.worktree!.projectWorktreeDir).toContain("repo-alpha");
    expect(updated.worktree!.projectWorktreeDir).not.toContain("repo-beta");
    expect(updated.worktree!.projectWorktreeDir).not.toContain("wt-alpha");
    // Must pass the main repo root of `managed.cwd` (via resolveSessionProjectRoot), not raw `wtA` or pinned `repoB`.
    expect(resolveRepoRootSpy).toHaveBeenCalled();
    expect(real(resolveRepoRootSpy.mock.calls[0]![0]!)).toBe(real(repoA));

    await store.close();
  });

  it("regression (child promptCwd): non-isolated child gets worktree, isolated child gets project root, and create/resume fallbacks match", async () => {
    const tmp = makeTempDir("mira-reg-child-prompt-cwd-");
    const repo = initGitRepo(path.join(tmp, "main-repo"));
    const wt = path.join(tmp, "feature-wt");
    git(repo, ["worktree", "add", "-b", "feat/child-prompt-cwd", wt, "HEAD"]);
    const miraHome = path.join(tmp, "mira-home");
    const isoRoot = path.join(tmp, "iso-root");
    fs.mkdirSync(miraHome, { recursive: true });
    fs.mkdirSync(isoRoot, { recursive: true });

    const configStore = new MiraConfigStore(path.join(miraHome, "config.json"));
    const gitService = new GitService(configStore);
    const store = createInMemoryStore();
    const kernel = createKernel();
    const fake = createTranscriptRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", fake.runtime, "test");
    kernel.services.register("git", gitService, "test");
    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: miraHome, configStore });
    const inbox = new SessionInboxService(kernel, sessions);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      configStore,
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 10,
        yieldReminderMax: 0,
        isolationRoot: isoRoot,
      }),
    });
    kernel.services.register("inbox", inbox, "test");
    kernel.services.register("agents", agents, "test");

    const parent = await sessions.createSession({
      cwd: wt,
      model: { id: "test-model", provider: "test" },
    });
    expect(real(parent.cwd)).toBe(real(wt));
    expect(real(parent.projectCwd ?? parent.cwd)).toBe(real(repo));

    // 1. Non-isolated child spawned from a worktree session must receive the worktree as promptCwd.
    const { agents: nonIsoBatch } = await agents.spawn({
      parentSessionId: parent.id,
      cwd: wt,
      tasks: [{ agent: "task", name: "non-iso-worker", task: "check files", isolated: false }],
    });
    const nonIsoAgentId = nonIsoBatch[0]!.id;
    for (let i = 0; i < 80; i++) {
      if (fake.createCalls.some((c) => c.opts.metadata?.agentId === nonIsoAgentId)) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const nonIsoCreate = fake.createCalls.find(
      (c) => c.opts.metadata?.agentId === nonIsoAgentId,
    );
    expect(nonIsoCreate).toBeDefined();
    expect(nonIsoCreate!.opts.metadata?.isolatedWorktree).toBeUndefined();
    expect(real(nonIsoCreate!.opts.cwd)).toBe(real(wt));
    expect(real(String(nonIsoCreate!.opts.metadata?.promptCwd))).toBe(real(wt));

    // 2. Isolated child keeps the stable project-root anchor.
    const { agents: isoBatch } = await agents.spawn({
      parentSessionId: parent.id,
      cwd: wt,
      tasks: [{ agent: "task", name: "iso-worker", task: "edit files", isolated: true }],
    });
    const isoAgentId = isoBatch[0]!.id;
    for (let i = 0; i < 200; i++) {
      if (fake.createCalls.some((c) => c.opts.metadata?.agentId === isoAgentId)) break;
      const rec = agents.findAgent(isoAgentId);
      if (rec && (rec.status === "failed" || rec.status === "aborted")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const isoCreate = fake.createCalls.find(
      (c) => c.opts.metadata?.agentId === isoAgentId,
    );
    expect(isoCreate, JSON.stringify(agents.findAgent(isoAgentId))).toBeDefined();
    expect(typeof isoCreate!.opts.metadata?.isolatedWorktree).toBe("string");
    expect(real(String(isoCreate!.opts.metadata?.promptCwd))).toBe(real(repo));

    // 3. Direct createSession fallback for a subagent missing promptCwd uses opts.cwd (not project root).
    const directSub = await sessions.createSession({
      cwd: wt,
      model: { id: "test-model", provider: "test" },
      metadata: {
        parentSessionId: parent.id,
        isSubagent: true,
      },
    });
    const directCreate = fake.createCalls.find((c) => c.sessionId === directSub.id);
    expect(directCreate).toBeDefined();
    expect(real(String(directCreate!.opts.metadata?.promptCwd))).toBe(real(wt));

    // 4. Resume fallback: uses project root ONLY when metadata.isolatedWorktree is set, otherwise managed.cwd.
    const now = Date.now();
    await store.kv.set("session:sub-resume-noniso", {
      id: "sub-resume-noniso",
      title: "sub-resume-noniso",
      runtimeId: "test-rt",
      runtimeSessionId: "sub-resume-noniso",
      parentSessionId: parent.id,
      cwd: wt,
      projectCwd: real(repo),
      status: "idle",
      createdAt: now,
      hasActivity: true,
      metadata: {
        parentSessionId: parent.id,
        isSubagent: true,
      },
    });
    await store.kv.set("session:sub-resume-iso", {
      id: "sub-resume-iso",
      title: "sub-resume-iso",
      runtimeId: "test-rt",
      runtimeSessionId: "sub-resume-iso",
      parentSessionId: parent.id,
      cwd: wt,
      projectCwd: real(repo),
      status: "idle",
      createdAt: now,
      hasActivity: true,
      metadata: {
        parentSessionId: parent.id,
        isSubagent: true,
        isolatedWorktree: wt,
      },
    });

    const kernel2 = createKernel();
    const fake2 = createTranscriptRuntime();
    kernel2.services.register("store", store, "test");
    kernel2.services.register("runtime", fake2.runtime, "test");
    const sessions2 = new SessionService(kernel2);
    await sessions2.hydrateFromStore();

    await sessions2.prompt("sub-resume-noniso", { text: "continue non-iso" });
    await sessions2.prompt("sub-resume-iso", { text: "continue iso" });

    const nonIsoResume = fake2.resumeCalls.find(
      (c) => c.ref.sessionId === "sub-resume-noniso",
    );
    const isoResume = fake2.resumeCalls.find(
      (c) => c.ref.sessionId === "sub-resume-iso",
    );
    expect(nonIsoResume).toBeDefined();
    expect(real(String(nonIsoResume!.opts?.metadata?.promptCwd))).toBe(real(wt));
    expect(isoResume).toBeDefined();
    expect(real(String(isoResume!.opts?.metadata?.promptCwd))).toBe(real(repo));

    await store.close();
  });
  it("plugin start (app.sessions.start): project stays the one createSession resolved, is persisted+emitted immediately without a title, and a move re-assigns it", async () => {
    const tmp = makeTempDir("mira-plugin-start-");
    const repoA = initGitRepo(path.join(tmp, "repo-a"));
    const repoB = initGitRepo(path.join(tmp, "repo-b"));

    const store = createInMemoryStore();
    const harness = createPluginHostHarness(store);

    const titled = await harness.host.sessions.start({
      cwd: repoA,
      prompt: "处理 Issue #972",
      title: "Issue #972",
      model: PLUGIN_TEST_MODEL,
      leadGoverned: false,
    });
    expect(real(titled.projectCwd ?? titled.cwd)).toBe(real(repoA));
    // Emitted before the first turn ends, so the sidebar can group it right away.
    expect(
      harness.emitted.some(
        (s) => s.id === titled.id && real(s.projectCwd ?? s.cwd) === real(repoA),
      ),
    ).toBe(true);

    // Same guarantee without a title: the plugin start must still persist + emit.
    const untitled = await harness.host.sessions.start({
      cwd: repoA,
      prompt: "无标题起步",
      model: PLUGIN_TEST_MODEL,
      leadGoverned: false,
    });
    // `opts.title` is empty here, so the annotation patch changes nothing: the plugin start
    // must still persist + emit (create + annotation), otherwise the sidebar stays empty.
    expect(harness.emitted.filter((s) => s.id === untitled.id).length).toBeGreaterThanOrEqual(2);
    expect(real(untitled.projectCwd ?? untitled.cwd)).toBe(real(repoA));

    await flushAsync();
    for (const started of [titled, untitled]) {
      const persisted = await store.kv.get<Record<string, unknown>>(`session:${started.id}`);
      expect(persisted).toBeDefined();
      // Summaries omit `projectCwd` when it equals `cwd`, so compare the effective project.
      expect(real(String(persisted!.projectCwd ?? persisted!.cwd))).toBe(real(repoA));
      // An automatic (plugin) start must never look like an explicit user choice.
      expect(persisted!.projectCwdExplicit).toBeUndefined();
    }

    await harness.waitForIdle(titled.id);
    await harness.waitForIdle(untitled.id);
    const moved = (await harness.router.dispatch("session.move", {
      sessionId: titled.id,
      cwd: repoB,
    })) as { readonly session: SessionSummary };
    expect(real(moved.session.projectCwd ?? moved.session.cwd)).toBe(real(repoB));

    await store.close();
  });

  it("plugin start inside a linked worktree belongs to the main repo (not the worktree) and still follows later moves", async () => {
    const tmp = makeTempDir("mira-plugin-wt-");
    const repo = initGitRepo(path.join(tmp, "repo"));
    const wt = path.join(tmp, "repo-wt");
    git(repo, ["worktree", "add", "-b", "feat/plugin", wt, "HEAD"]);
    const plainDir = path.join(tmp, "plain-dir");
    fs.mkdirSync(plainDir, { recursive: true });

    const store = createInMemoryStore();
    const harness = createPluginHostHarness(store);

    const started = await harness.host.sessions.start({
      cwd: wt,
      prompt: "在 worktree 里起步",
      title: "worktree start",
      model: PLUGIN_TEST_MODEL,
      leadGoverned: false,
    });
    // The session really runs inside the worktree, but is grouped under the main repo.
    expect(real(started.cwd)).toBe(real(wt));
    expect(real(started.projectCwd ?? started.cwd)).toBe(real(repo));

    await flushAsync();
    const persisted = await store.kv.get<Record<string, unknown>>(`session:${started.id}`);
    expect(real(String(persisted!.projectCwd ?? persisted!.cwd))).toBe(real(repo));
    expect(persisted!.projectCwdExplicit).toBeUndefined();

    await harness.waitForIdle(started.id);
    const moved = (await harness.router.dispatch("session.move", {
      sessionId: started.id,
      cwd: plainDir,
    })) as { readonly session: SessionSummary };
    expect(real(moved.session.projectCwd ?? moved.session.cwd)).toBe(real(plainDir));

    await store.close();
  });

  it("explicit `session.update --projectCwd` on a plugin-started session is preserved across a move and a Core restart", async () => {
    const tmp = makeTempDir("mira-plugin-explicit-");
    const repoA = initGitRepo(path.join(tmp, "repo-a"));
    const repoB = initGitRepo(path.join(tmp, "repo-b"));
    const plainDir = path.join(tmp, "plain-dir");
    fs.mkdirSync(plainDir, { recursive: true });

    const store = createInMemoryStore();
    const harness = createPluginHostHarness(store);

    const started = await harness.host.sessions.start({
      cwd: repoA,
      prompt: "plugin start",
      title: "pinned later",
      model: PLUGIN_TEST_MODEL,
      leadGoverned: false,
    });
    await flushAsync();
    const beforePin = await store.kv.get<Record<string, unknown>>(`session:${started.id}`);
    expect(beforePin!.projectCwdExplicit).toBeUndefined();

    // The user then chooses a project through the user-facing command.
    const pinned = (await harness.router.dispatch("session.update", {
      sessionId: started.id,
      projectCwd: repoB,
    })) as SessionSummary;
    expect(real(pinned.projectCwd ?? pinned.cwd)).toBe(real(repoB));
    await flushAsync();
    const afterPin = await store.kv.get<Record<string, unknown>>(`session:${started.id}`);
    expect(afterPin!.projectCwdExplicit).toBe(true);

    await harness.waitForIdle(started.id);
    const moved = (await harness.router.dispatch("session.move", {
      sessionId: started.id,
      cwd: plainDir,
    })) as { readonly session: SessionSummary };
    expect(real(moved.session.projectCwd ?? moved.session.cwd)).toBe(real(repoB));

    // ... and survives a Core restart.
    const restarted = createPluginHostHarness(store);
    await restarted.sessions.hydrateFromStore();
    const movedAfterRestart = (await restarted.router.dispatch("session.move", {
      sessionId: started.id,
      cwd: repoA,
    })) as { readonly session: SessionSummary };
    expect(real(movedAfterRestart.session.projectCwd ?? movedAfterRestart.session.cwd)).toBe(
      real(repoB),
    );

    await store.close();
  });
});
