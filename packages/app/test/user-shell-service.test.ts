import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
  UserShellExecutionRecord,
} from "@mira/runtime-api";
import type {
  EventAppendInput,
  EventQuery,
  InboxInsertInput,
  InboxRecord,
  Store,
  StoredEvent,
  UnattendedLedgerEntry,
  UnattendedLedgerQuery,
  UnattendedStateRecord,
} from "@mira/store-api";
import { CoreRpcRouter, MiraConfigStore, USER_SHELL_SERVICE_NAME, type UserShellService } from "../src/index.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;
  const inboxItems = new Map<string, InboxRecord>();
  const states = new Map<string, UnattendedStateRecord>();
  const ledger = new Map<string, UnattendedLedgerEntry>();

  return {
    kv: {
      async get<T = unknown>(key: string) {
        return kvMap.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        kvMap.set(key, value);
      },
      async delete(key: string) {
        return kvMap.delete(key);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix));
      },
    },
    events: {
      async append<T = unknown>(ev: EventAppendInput<T>) {
        const stored: StoredEvent<T> = {
          seq: ++seq,
          id: ev.id ?? `ev_${seq}`,
          type: ev.type,
          timestamp: ev.timestamp ?? Date.now(),
          ...(ev.streamId ? { streamId: ev.streamId } : {}),
          payload: ev.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<T = unknown>(query?: EventQuery) {
        return events.filter((e) => {
          if (query?.streamId && e.streamId !== query.streamId) return false;
          if (query?.type && e.type !== query.type) return false;
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) {
            return false;
          }
          return true;
        }) as StoredEvent<T>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number) {
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeq) {
            events.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
    },
    inbox: {
      async insert(item: InboxInsertInput) {
        const rec: InboxRecord = {
          id: item.id ?? `in_${inboxItems.size + 1}`,
          sessionId: item.sessionId,
          kind: item.kind,
          sourceId: item.sourceId,
          payload: item.payload,
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxItems.set(rec.id, rec);
        return rec;
      },
      async list(
        sessionId: string,
        opts?: { readonly includeDelivered?: boolean },
      ) {
        return [...inboxItems.values()].filter(
          (i) =>
            i.sessionId === sessionId &&
            (opts?.includeDelivered || i.deliveredAt === undefined),
        );
      },
      async listAllPending() {
        return [...inboxItems.values()].filter(
          (i) => i.deliveredAt === undefined,
        );
      },
      async markDelivered(ids: readonly string[], deliveredAt = Date.now()) {
        let n = 0;
        for (const id of ids) {
          const cur = inboxItems.get(id);
          if (cur && cur.deliveredAt === undefined) {
            inboxItems.set(id, { ...cur, deliveredAt });
            n++;
          }
        }
        return n;
      },
      async incrementAttempt(ids: readonly string[]) {
        for (const id of ids) {
          const cur = inboxItems.get(id);
          if (cur) inboxItems.set(id, { ...cur, attempt: cur.attempt + 1 });
        }
      },
      async clear(
        sessionId: string,
        opts?: { readonly includeDelivered?: boolean },
      ) {
        let n = 0;
        for (const [id, cur] of inboxItems) {
          if (
            cur.sessionId === sessionId &&
            (opts?.includeDelivered || cur.deliveredAt === undefined)
          ) {
            inboxItems.delete(id);
            n++;
          }
        }
        return n;
      },
    },
    unattended: {
      async upsertState(rec: UnattendedStateRecord) {
        states.set(rec.scope, rec);
      },
      async getState(scope: string) {
        return states.get(scope);
      },
      async listStates() {
        return [...states.values()];
      },
      async deleteState(scope: string) {
        return states.delete(scope);
      },
      async insertLedger(entry: UnattendedLedgerEntry) {
        ledger.set(entry.id, entry);
        return entry;
      },
      async getLedger(id: string) {
        return ledger.get(id);
      },
      async listLedger(query?: UnattendedLedgerQuery) {
        return [...ledger.values()].filter((e) => {
          if (query?.repoRoot && e.repoRoot !== query.repoRoot) return false;
          if (query?.sessionId && e.sessionId !== query.sessionId) return false;
          if (query?.batchId && e.batchId !== query.batchId) return false;
          if (query?.kind && e.kind !== query.kind) return false;
          if (!query?.includeResolved && e.resolved) return false;
          return true;
        });
      },
      async resolveLedger(
        id: string,
        note?: string,
        resolvedAt = Date.now(),
        choice?: string,
      ) {
        const cur = ledger.get(id);
        if (!cur || cur.resolved) return false;
        ledger.set(id, {
          ...cur,
          resolved: true,
          ...(choice ? { resolvedChoice: choice } : {}),
          ...(note ? { resolvedNote: note } : {}),
          resolvedAt,
        });
        return true;
      },
      async clearLedgerForRepo(repoRoot: string) {
        let n = 0;
        for (const [id, e] of ledger) {
          if (e.repoRoot === repoRoot) {
            ledger.delete(id);
            n++;
          }
        }
        return n;
      },
    },
    async close() {},
  };
}

function createRecordingRuntime(opts: {
  readonly nativeShellRecord?: boolean;
  readonly recordedShells: UserShellExecutionRecord[];
  readonly receivedPrompts: string[];
}): AgentRuntime {
  let counter = 0;
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: true,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: true,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
    userShellContext: opts.nativeShellRecord === true,
  };
  const models: readonly ModelInfo[] = [
    { id: "mock-1", name: "Mock 1", provider: "mock" },
  ];

  const buildSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    ...(opts.nativeShellRecord
      ? {
          recordUserShellExecution(rec: UserShellExecutionRecord) {
            opts.recordedShells.push(rec);
          },
        }
      : {}),
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      opts.receivedPrompts.push(input.text);
      yield { type: "text.delta", text: `ack:${input.text.slice(0, 40)}` };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  return {
    id: "mock",
    capabilities: () => caps,
    supportedApis: () => ["openai-completions"],
    async listModels() {
      return models;
    },
    async createSession(sessionOpts: SessionOptions) {
      return buildSession({
        runtimeId: "mock",
        sessionId: `mock_${++counter}`,
        cwd: sessionOpts.cwd,
      });
    },
    async resumeSession(ref: SessionRef) {
      return buildSession(ref);
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("UserShellService & session shell commands", () => {
  it("passively queues AI-visible (!) shell runs, omits local-only (!!), supports post-hoc visibility toggle, and delivers via native runtime hook", async () => {
    const tmp = makeTempDir("mira-ushell-");
    tempDirs.push(tmp);
    const store = createMemoryStore();
    const recordedShells: UserShellExecutionRecord[] = [];
    const receivedPrompts: string[] = [];

    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    kernel.services.register(
      "runtime",
      createRecordingRuntime({
        nativeShellRecord: true,
        recordedShells,
        receivedPrompts,
      }),
      "test",
    );

    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });
    const session = (await router.dispatch("session.create", {
      cwd: tmp,
      model: { provider: "mock", id: "mock-1" },
    })) as { id: string };

    // 1. Run AI-visible command, then hide it before next turn
    const runHiddenAfter = (await router.dispatch("session.runShell", {
      sessionId: session.id,
      command: "echo SECRET_HIDDEN_111",
      includeInContext: true,
    })) as { ok: boolean; runId: string; stdout: string };
    expect(runHiddenAfter.ok).toBe(true);
    expect(runHiddenAfter.stdout.trim()).toBe("SECRET_HIDDEN_111");
    expect(receivedPrompts.length).toBe(0);

    await router.dispatch("session.setShellContext", {
      sessionId: session.id,
      runId: runHiddenAfter.runId,
      includeInContext: false,
    });

    // 2. Run local-only command, then promote it to AI-visible before next turn
    const runPromoted = (await router.dispatch("session.runShell", {
      sessionId: session.id,
      command: "echo PROMOTED_VISIBLE_222",
      includeInContext: false,
    })) as { ok: boolean; runId: string };
    expect(runPromoted.ok).toBe(true);

    await router.dispatch("session.setShellContext", {
      sessionId: session.id,
      runId: runPromoted.runId,
      includeInContext: true,
    });

    // 3. Run purely local-only command that stays hidden
    const runLocal = (await router.dispatch("session.runShell", {
      sessionId: session.id,
      command: "echo STAY_LOCAL_333",
      includeInContext: false,
    })) as { ok: boolean; runId: string };
    expect(runLocal.ok).toBe(true);

    // Still zero automatic LLM turns fired
    expect(receivedPrompts.length).toBe(0);

    // 4. Send next user prompt -> only runPromoted should reach runtime
    await router.sessions.prompt(session.id, { text: "check status" });
    expect(recordedShells.length).toBe(1);
    expect(recordedShells[0]?.command).toBe("echo PROMOTED_VISIBLE_222");
    expect(recordedShells[0]?.output).toContain("PROMOTED_VISIBLE_222");

    // 5. Already-sent shell run cannot be retroactively hidden
    await expect(
      router.dispatch("session.setShellContext", {
        sessionId: session.id,
        runId: runPromoted.runId,
        includeInContext: false,
      }),
    ).rejects.toThrow(/already been delivered/i);

    await router.dispose();
  });

  it("falls back to runtimeInput prefix on runtimes without native recordUserShellExecution and survives Core restart", async () => {
    const tmp = makeTempDir("mira-ushell-fallback-");
    tempDirs.push(tmp);
    const store = createMemoryStore();
    const receivedPrompts1: string[] = [];

    const kernel1 = createKernel();
    kernel1.services.register("store", store, "test");
    kernel1.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    kernel1.services.register(
      "runtime",
      createRecordingRuntime({
        nativeShellRecord: false,
        recordedShells: [],
        receivedPrompts: receivedPrompts1,
      }),
      "test",
    );

    const router1 = new CoreRpcRouter(kernel1, undefined, undefined, undefined, {
      headless: true,
    });
    const session = (await router1.dispatch("session.create", {
      cwd: tmp,
      model: { provider: "mock", id: "mock-1" },
    })) as { id: string };

    await router1.dispatch("session.runShell", {
      sessionId: session.id,
      command: "echo PERSISTED_ACROSS_RESTART_777",
      includeInContext: true,
    });
    await router1.dispose();

    // Boot a fresh CoreRpcRouter over the same persisted store
    const receivedPrompts2: string[] = [];
    const kernel2 = createKernel();
    kernel2.services.register("store", store, "test");
    kernel2.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    kernel2.services.register(
      "runtime",
      createRecordingRuntime({
        nativeShellRecord: false,
        recordedShells: [],
        receivedPrompts: receivedPrompts2,
      }),
      "test",
    );

    const router2 = new CoreRpcRouter(kernel2, undefined, undefined, undefined, {
      headless: true,
    });
    await router2.sessions.hydrateFromStore();
    await router2.waitForHydration();
    await router2.sessions.prompt(session.id, { text: "after restart" });

    expect(receivedPrompts2.length).toBe(1);
    expect(receivedPrompts2[0]).toContain(
      "Ran `echo PERSISTED_ACROSS_RESTART_777`",
    );
    expect(receivedPrompts2[0]).toContain("PERSISTED_ACROSS_RESTART_777");
    expect(receivedPrompts2[0]).toContain("after restart");

    // Second prompt should not re-send already delivered shell output
    await router2.sessions.prompt(session.id, { text: "second turn" });
    expect(receivedPrompts2[1]).not.toContain("PERSISTED_ACROSS_RESTART_777");

    await router2.dispose();
  });

  it("streams live output and supports session.abortShell cancellation", async () => {
    const tmp = makeTempDir("mira-ushell-abort-");
    tempDirs.push(tmp);
    const store = createMemoryStore();
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    kernel.services.register(
      "runtime",
      createRecordingRuntime({
        nativeShellRecord: true,
        recordedShells: [],
        receivedPrompts: [],
      }),
      "test",
    );

    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });
    const session = (await router.dispatch("session.create", {
      cwd: tmp,
      model: { provider: "mock", id: "mock-1" },
    })) as { id: string };

    let finishedStatus: string | undefined;
    kernel.events.on("session.shell.finished", (payload) => {
      finishedStatus = (payload as { status?: string }).status;
    });

    const started = (await router.dispatch("session.runShell", {
      sessionId: session.id,
      command: "echo START_LINE && sleep 30",
      wait: false,
    })) as { started: boolean; runId: string; status: string };
    expect(started.started).toBe(true);
    expect(started.status).toBe("running");

    await new Promise((r) => setTimeout(r, 150));
    const aborted = (await router.dispatch("session.abortShell", {
      sessionId: session.id,
      runId: started.runId,
    })) as { ok: boolean; abortedRunIds: string[] };
    expect(aborted.ok).toBe(true);
    expect(aborted.abortedRunIds).toContain(started.runId);

    const deadline = Date.now() + 5_000;
    while (finishedStatus === undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(finishedStatus).toBe("cancelled");

    await router.dispose();
  });

  it("mints a run-scoped user-shell token only for local callers and strips agent session ids from the child env", async () => {
    const tmp = makeTempDir("mira-ushell-token-");
    tempDirs.push(tmp);
    const kernel = createKernel();
    kernel.services.register("store", createMemoryStore(), "test");
    kernel.services.register("mira.config.store", new MiraConfigStore(path.join(tmp, "config.yml")), "test");
    kernel.services.register(
      "runtime",
      createRecordingRuntime({ nativeShellRecord: true, recordedShells: [], receivedPrompts: [] }),
      "test",
    );
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, { headless: true });
    const userShell = kernel.services.get<UserShellService>(USER_SHELL_SERVICE_NAME);
    const session = (await router.dispatch("session.create", {
      cwd: tmp,
      model: { provider: "mock", id: "mock-1" },
    })) as { id: string };
    const saved = { s: process.env.MIRA_SESSION_ID, a: process.env.MIRA_AGENT_SESSION_ID };
    process.env.MIRA_SESSION_ID = "sess_parent";
    process.env.MIRA_AGENT_SESSION_ID = "sess_agent";
    try {
      // Local caller: the token is live while the command runs and revoked once it exits.
      let activeDuringRun: boolean | undefined;
      let liveToken = "";
      // Backend tsconfig lib predates ES2024 (no Promise.withResolvers), so use the executor form.
      let off = () => {};
      const sawOutput = new Promise<void>((resolve) => {
        off = kernel.events.on("session.shell.output", (payload) => {
          const match = /T=(\w+)/.exec((payload as { output: string }).output);
          if (!match || liveToken) return;
          liveToken = match[1]!;
          activeDuringRun = userShell.hasActiveLocalRunToken(liveToken);
          resolve();
        });
      });
      const started = (await router.dispatch(
        "session.runShell",
        {
          sessionId: session.id,
          command: 'echo "T=$MIRA_USER_SHELL_TOKEN S=[$MIRA_SESSION_ID] A=[$MIRA_AGENT_SESSION_ID]" && sleep 30',
          wait: false,
          includeInContext: false,
        },
        { kind: "local" },
      )) as { runId: string };
      await sawOutput;
      off();
      const finished = new Promise<string>((resolve) => {
        kernel.events.on("session.shell.finished", (payload) => {
          const p = payload as { runId: string; output: string };
          if (p.runId === started.runId) resolve(p.output);
        });
      });
      await router.dispatch("session.abortShell", { sessionId: session.id, runId: started.runId });
      const output = await finished;
      expect(activeDuringRun).toBe(true);
      expect(output).toContain("S=[] A=[]");
      expect(userShell.hasActiveLocalRunToken(liveToken)).toBe(false);

      // Remote callers cannot reach session.runShell; any run without a local caller mints no token.
      await expect(
        router.dispatch("session.runShell", { sessionId: session.id, command: "true" }, { kind: "remote" }),
      ).rejects.toThrow(/not permitted/);
      const internal = await userShell.runShell({
        sessionId: session.id,
        command: 'echo "T=[$MIRA_USER_SHELL_TOKEN]"',
        includeInContext: false,
      });
      expect(internal.output).toContain("T=[]");
    } finally {
      process.env.MIRA_SESSION_ID = saved.s ?? "";
      process.env.MIRA_AGENT_SESSION_ID = saved.a ?? "";
      await router.dispose();
    }
  });
});
