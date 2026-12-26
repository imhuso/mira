import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeSession,
  SessionOptions,
  SessionPromptCacheConfig,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type { EventAppendInput, StoredEvent, Store } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  isCommandAllowedForCaller,
  isRemotePreferenceConfigKey,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  PromptTemplateRegistry,
  resolvePromptCacheConfig,
  SessionService,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-prompt-cache-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("promptCache config, RPC parity, and live session propagation", () => {
  it("resolves defaults, omits defaults on YAML write, and persists non-default settings", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.yml");
    const store = new MiraConfigStore(configPath);

    expect(resolvePromptCacheConfig(store.read())).toEqual({
      retention: "short",
      warming: true,
      idleMaxMinutes: 10,
    });

    store.update((cur) => ({
      ...cur,
      promptCache: { retention: "short", warming: true },
    }));
    expect(fs.readFileSync(configPath, "utf8").trim()).toBe("{}");

    store.update((cur) => ({
      ...cur,
      promptCache: { retention: "long", warming: false },
    }));
    const rawYaml = fs.readFileSync(configPath, "utf8");
    expect(rawYaml).toContain("promptCache:");
    expect(rawYaml).toContain("retention: long");
    expect(rawYaml).toContain("warming: false");
    expect(resolvePromptCacheConfig(store.read())).toEqual({
      retention: "long",
      warming: false,
      idleMaxMinutes: 10,
    });

    store.update((cur) => ({
      ...cur,
      promptCache: { retention: "short", warming: true, idleMaxMinutes: 3 },
    }));
    expect(fs.readFileSync(configPath, "utf8")).toContain("idleMaxMinutes: 3");
    expect(resolvePromptCacheConfig(store.read()).idleMaxMinutes).toBe(3);
    store.update((cur) => ({
      ...cur,
      promptCache: { retention: "long", warming: false },
    }));

    const layered = new LayeredConfigService({
      globalConfigPath: configPath,
      homeDir: dir,
    });
    expect(layered.getEffectiveConfig(dir).promptCache).toEqual({
      retention: "long",
      warming: false,
      idleMaxMinutes: 10,
    });
  });

  it("supports prompt-cache.get/set (including 5m/1h aliases), config.set, remote operate scope, and live session updates", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.yml");
    const kernel = createKernel();
    const configStore = new MiraConfigStore(configPath);
    kernel.services.register("mira.config.store", configStore);

    const createdOpts: SessionOptions[] = [];
    const liveUpdates: SessionPromptCacheConfig[] = [];

    const stubRuntime: AgentRuntime = {
      id: "pi",
      capabilities: () => ({
        subagents: false,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
        inProcessTools: true,
        builtinToolsOverridable: true,
        turnContext: true,
      }),
      supportedApis: () => ["anthropic-messages"],
      listModels: async () => [
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          provider: "anthropic",
          api: "anthropic-messages",
        },
      ],
      async createSession(opts) {
        createdOpts.push(opts);
        const sess: RuntimeSession = {
          ref: { runtimeId: "pi", sessionId: `sess-${createdOpts.length}` },
          async *prompt() {
            yield { type: "turn.end", reason: "done" };
          },
          abort: async () => {},
          setModel: async () => {},
          setPromptCacheConfig: (cfg) => {
            liveUpdates.push(cfg);
          },
          respond: async () => {},
          dispose: async () => {},
        };
        return sess;
      },
      async resumeSession(ref) {
        throw new Error(`Unexpected resume ${ref.sessionId}`);
      },
    };

    kernel.services.register("runtime", stubRuntime);

    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    // Remote `"operate"` scope permissions
    const remoteCaller = {
      kind: "remote" as const,
      deviceId: "iphone-1",
      scopes: "operate" as const,
    };
    expect(
      isCommandAllowedForCaller("prompt-cache.get", remoteCaller, "operate"),
    ).toBe(true);
    expect(
      isCommandAllowedForCaller("prompt-cache.set", remoteCaller, "operate"),
    ).toBe(true);
    expect(isRemotePreferenceConfigKey("promptCache.retention")).toBe(true);
    expect(isRemotePreferenceConfigKey("promptCache.idleMaxMinutes")).toBe(true);
    expect(isRemotePreferenceConfigKey("promptCache.warming")).toBe(true);

    // Create a live session and verify initial default promptCache options
    await sessions.createSession({
      cwd: dir,
      model: { provider: "anthropic", id: "claude-opus-5-5" },
    });
    expect(createdOpts[0]?.promptCache).toEqual({
      retention: "short",
      warming: true,
      idleMaxMinutes: 10,
    });

    const initial = await router.dispatch("prompt-cache.get", {});
    expect(initial).toEqual({
      retention: "short",
      warming: true,
      idleMaxMinutes: 10,
    });

    // Update via `prompt-cache.set` using `"1h"` alias -> normalizes to `"long"` and propagates live
    const afterSet = await router.dispatch("prompt-cache.set", {
      retention: "1h",
      warming: false,
    });
    expect(afterSet).toEqual({
      retention: "long",
      warming: false,
      idleMaxMinutes: 10,
    });
    expect(liveUpdates[liveUpdates.length - 1]).toEqual({
      retention: "long",
      warming: false,
      idleMaxMinutes: 10,
    });

    // Update via `config.set` using `"5m"` alias -> normalizes to `"short"` and propagates live
    await router.dispatch("config.set", {
      key: "promptCache.retention",
      value: "5m",
    });
    await router.dispatch("config.set", {
      key: "promptCache.warming",
      value: true,
    });
    await router.dispatch("config.set", {
      key: "promptCache.idleMaxMinutes",
      value: 4,
    });
    expect(await router.dispatch("prompt-cache.get", {})).toEqual({
      retention: "short",
      warming: true,
      idleMaxMinutes: 4,
    });
    expect(liveUpdates[liveUpdates.length - 1]).toEqual({
      retention: "short",
      warming: true,
      idleMaxMinutes: 4,
    });
    await expect(
      router.dispatch("config.set", {
        key: "promptCache.idleMaxMinutes",
        value: 61,
      }),
    ).rejects.toBeDefined();

    await sessions.disposeAll();
  });

  it("keeps systemPrompt (<addendum>), worktreeInstructionSent, and handoff runtimeSessionId byte-identical across resume and Core restart", async () => {
    const dir = makeTempDir();
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    const configPath = path.join(dir, "config.yml");

    // Minimal in-memory Store backing hydrateFromStore() across simulated Core restarts
    const kvMap = new Map<string, unknown>();
    const eventRows: StoredEvent[] = [];
    let seq = 0;
    const store: Store = {
      kv: {
        async get<T>(key: string) {
          return kvMap.get(key) as T | undefined;
        },
        async set<T>(key: string, value: T) {
          kvMap.set(key, JSON.parse(JSON.stringify(value)));
        },
        async delete(key: string) {
          return kvMap.delete(key);
        },
        async list(prefix = "") {
          return [...kvMap.keys()].filter((k) => k.startsWith(prefix));
        },
        async listEntries<T>(prefix = "") {
          return [...kvMap.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([key, value]) => ({ key, value: value as T }));
        },
      },
      events: {
        async append<T>(input: EventAppendInput<T>): Promise<StoredEvent<T>> {
          const stored: StoredEvent<T> = {
            seq: ++seq,
            id: input.id ?? `ev-${seq}`,
            type: input.type,
            timestamp: input.timestamp ?? Date.now(),
            ...(input.streamId ? { streamId: input.streamId } : {}),
            payload: input.payload,
          };
          eventRows.push(stored);
          return stored;
        },
        async read<T>(query?: { streamId?: string; limit?: number }) {
          let filtered = eventRows;
          if (query?.streamId) {
            filtered = filtered.filter((e) => e.streamId === query.streamId);
          }
          if (typeof query?.limit === "number") {
            filtered = filtered.slice(0, query.limit);
          }
          return filtered as unknown as readonly StoredEvent<T>[];
        },
        async deleteFromSeq(streamId: string, fromSeqInclusive: number) {
          const before = eventRows.length;
          for (let i = eventRows.length - 1; i >= 0; i--) {
            if (
              eventRows[i]!.streamId === streamId &&
              eventRows[i]!.seq >= fromSeqInclusive
            ) {
              eventRows.splice(i, 1);
            }
          }
          return before - eventRows.length;
        },
        async listNonEmptyStreams() {
          return new Set(
            eventRows
              .map((e) => e.streamId)
              .filter((s): s is string => typeof s === "string"),
          );
        },
      },
      async close() {},
    };

    const createCalls: Array<{ id: string; opts: SessionOptions }> = [];
    const resumeCalls: Array<{ ref: SessionRef; opts?: Partial<SessionOptions> }> = [];
    const receivedPrompts: Array<{ runtimeSessionId: string; text: string }> = [];
    let nextSessNum = 0;

    const makeRuntimeSession = (sessionId: string): RuntimeSession => ({
      ref: { runtimeId: "pi", sessionId },
      async *prompt(input: UserInput) {
        receivedPrompts.push({ runtimeSessionId: sessionId, text: input.text });
        yield { type: "text.delta", text: "ack" };
        yield { type: "turn.end", reason: "done" };
      },
      abort: async () => {},
      setModel: async () => {},
      setAllowedWriteRoots: async () => {},
      setPromptCacheConfig: () => {},
      compact: async () => ({ summary: "Handoff summary after long work" }),
      respond: async () => {},
      dispose: async () => {},
    });

    const stubRuntime: AgentRuntime = {
      id: "pi",
      capabilities: () => ({
        subagents: false,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
        inProcessTools: true,
        builtinToolsOverridable: true,
        turnContext: true,
      }),
      supportedApis: () => ["anthropic-messages"],
      listModels: async () => [
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          provider: "anthropic",
          api: "anthropic-messages",
          contextWindow: 200_000,
        },
      ],
      async createSession(opts) {
        const id = `pi-sess-${++nextSessNum}`;
        createCalls.push({ id, opts });
        return makeRuntimeSession(id);
      },
      async resumeSession(ref, opts) {
        resumeCalls.push({ ref, opts });
        return makeRuntimeSession(ref.sessionId);
      },
    };

    const buildServices = () => {
      const kernel = createKernel();
      const configStore = new MiraConfigStore(configPath);
      kernel.services.register("mira.config.store", configStore);
      kernel.services.register("store", store);
      kernel.services.register("runtime", stubRuntime);
      // Register PromptTemplateRegistry in zh-CN so `prompts.show("session.outcomeRule")`
      // returns the Chinese paragraph — previously this caused `ensureLiveRuntimeSession`
      // to append a duplicate 233-char Chinese rule onto `<addendum>` on resume.
      const promptRegistry = new PromptTemplateRegistry({
        miraHomeDir: dir,
        getLanguage: () => "zh-CN",
      });
      kernel.services.register("prompts.registry", promptRegistry);
      new ModelService(kernel, { configStore });
      const sessions = new SessionService(kernel);
      return { kernel, sessions };
    };

    const first = buildServices();
    const created = await first.sessions.createSession({
      cwd: repoDir,
      worktree: true,
      model: { provider: "anthropic", id: "claude-opus-5-5" },
    });
    expect(createCalls).toHaveLength(1);
    const initialSystemPrompt = createCalls[0]!.opts.systemPrompt;
    expect(initialSystemPrompt).toBeDefined();
    expect(initialSystemPrompt).toContain("# Session outcome");

    // Turn 1: sends `<mira_worktree_instruction>` once (worktree.path remains unset, as in team-lead mode)
    await first.sessions.prompt(created.id, { text: "Turn 1 task" });
    expect(receivedPrompts).toHaveLength(1);
    expect(receivedPrompts[0]!.text).toContain("<mira_worktree_instruction>");

    // Simulate idle eviction / archive+unarchive reload inside the same Core process
    await first.sessions.archiveSession(created.id, { force: true });
    await first.sessions.unarchiveSession(created.id);
    await first.sessions.prompt(created.id, { text: "Turn 2 after idle resume" });

    expect(resumeCalls).toHaveLength(1);
    // System prompt passed to resumeSession MUST match createSession byte-for-byte!
    expect(resumeCalls[0]!.opts?.systemPrompt).toBe(initialSystemPrompt);
    expect(receivedPrompts[1]!.text).not.toContain("<mira_worktree_instruction>");

    // Simulate a full Core restart (`hydrateFromStore()`):
    // 1. `systemPrompt` on resume still matches `initialSystemPrompt` byte-for-byte
    // 2. `<mira_worktree_instruction>` is NOT re-injected even though `worktree.path` is still unset
    await first.kernel.dispose();
    const second = buildServices();
    await second.sessions.hydrateFromStore();

    await second.sessions.prompt(created.id, { text: "Turn 3 after Core restart" });
    expect(resumeCalls).toHaveLength(2);
    expect(resumeCalls[1]!.ref.sessionId).toBe("pi-sess-1");
    expect(resumeCalls[1]!.opts?.systemPrompt).toBe(initialSystemPrompt);
    expect(receivedPrompts[2]!.text).not.toContain("<mira_worktree_instruction>");

    // Trigger a context handoff (`freshRuntimeOnNextStart = true` + updated `systemPrompt`),
    // simulate a Core restart BEFORE the next turn runs (verifying `freshRuntimeOnNextStart`
    // survives `hydrateFromStore()` and opens `pi-sess-2`), then simulate ANOTHER Core restart
    // and verify `hydrateFromStore()` resumes `pi-sess-2` (never `pi-sess-1`!).
    const handoffRes = await second.sessions.compactSessionByOrder(
      created.id,
      undefined,
      { methods: ["handoff"] },
    );
    expect(handoffRes.method).toBe("handoff");

    await second.kernel.dispose();
    const afterHandoffRestart = buildServices();
    await afterHandoffRestart.sessions.hydrateFromStore();
    await afterHandoffRestart.sessions.prompt(created.id, {
      text: "Turn 4 on fresh handoff window after restart",
    });
    expect(createCalls).toHaveLength(2);
    expect(createCalls[1]!.id).toBe("pi-sess-2");
    const handoffSystemPrompt = createCalls[1]!.opts.systemPrompt;
    expect(handoffSystemPrompt).toContain("## Context Handoff Summary");

    await afterHandoffRestart.kernel.dispose();
    const third = buildServices();
    await third.sessions.hydrateFromStore();
    await third.sessions.prompt(created.id, { text: "Turn 5 after post-handoff restart" });

    expect(resumeCalls).toHaveLength(3);
    expect(resumeCalls[2]!.ref.sessionId).toBe("pi-sess-2");
    expect(resumeCalls[2]!.opts?.systemPrompt).toBe(handoffSystemPrompt);

    await third.sessions.disposeAll();
    await third.kernel.dispose();
  });
});
