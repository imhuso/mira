import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import { TOOL_EXTENSION_POINT, type ToolProvider } from "@mira/tool-api";
import {
  SESSION_NOTE_MAX_LENGTH,
  type SessionNote,
} from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  SESSION_NOTE_UPDATED_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionNoteUpdatedPayload,
  type SessionSummary,
  type SetSessionNoteResult,
} from "../src/index.ts";
import { CORE_SESSION_NOTE_TOOL_PROVIDER_ID } from "../src/tools/index.ts";

function createFakeRuntime(): AgentRuntime {
  let seq = 0;
  const makeSession = (id: string, cwd: string): RuntimeSession => ({
    ref: { runtimeId: "fake-note", sessionId: id, cwd },
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      yield { type: "text.delta", text: `echo:${input.text}` };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });
  return {
    id: "fake-note",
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
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      seq += 1;
      return makeSession(`s_${seq}`, opts.cwd);
    },
    async resumeSession(ref): Promise<RuntimeSession> {
      return makeSession(ref.sessionId, ref.cwd ?? "");
    },
    async listModels() {
      return [];
    },
  };
}

function createMemoryStore(): Store {
  const kv = new Map<string, unknown>();
  return {
    kv: {
      async get<T>(key: string): Promise<T | undefined> {
        return kv.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T): Promise<void> {
        kv.set(key, value);
      },
      async delete(key: string): Promise<void> {
        kv.delete(key);
      },
      async list(prefix?: string): Promise<readonly string[]> {
        const keys = Array.from(kv.keys());
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      },
    },
    events: {
      async append() {
        return {
          seq: 1,
          streamId: "s",
          topic: "t",
          timestamp: Date.now(),
          payload: {},
        };
      },
      async read() {
        return [];
      },
      async tail() {
        return [];
      },
      async deleteStream() {},
    },
    async close() {},
  } as unknown as Store;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-session-note-"));
  tempDirs.push(dir);
  return dir;
}

describe("session notes", () => {
  it("supports get/set/clear, length validation, event broadcast, and --has-note filtering", async () => {
    const workdir = makeTempDir();
    const store = createMemoryStore();
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.contributions.add("runtime", createFakeRuntime(), "test");
    const router = new CoreRpcRouter(kernel);

    const noteEvents: SessionNoteUpdatedPayload[] = [];
    const updatedSummaries: SessionSummary[] = [];
    kernel.events.on(SESSION_NOTE_UPDATED_TOPIC, (p) => {
      noteEvents.push(p as SessionNoteUpdatedPayload);
    });
    kernel.events.on(SESSION_UPDATED_TOPIC, (p) => {
      updatedSummaries.push(p as SessionSummary);
    });

    const s1 = await router.sessions.createSession({ cwd: workdir });
    const s2 = await router.sessions.createSession({ cwd: workdir });

    // Initial get returns null
    const emptyGet = (await router.dispatch("session.note.get", {
      sessionId: s1.id,
    })) as { sessionId: string; note: SessionNote | null };
    expect(emptyGet).toEqual({ sessionId: s1.id, note: null });

    // Empty / whitespace rejected
    await expect(
      router.dispatch("session.note.set", { sessionId: s1.id, text: "   " }),
    ).rejects.toThrow(/empty/i);

    // >500 chars rejected
    await expect(
      router.dispatch("session.note.set", {
        sessionId: s1.id,
        text: "字".repeat(SESSION_NOTE_MAX_LENGTH + 1),
      }),
    ).rejects.toThrow(/500/);

    // Exactly 500 chars accepted
    const exact500 = "测".repeat(SESSION_NOTE_MAX_LENGTH);
    const setRes = (await router.dispatch("session.note.set", {
      sessionId: s1.id,
      text: `  ${exact500}  `,
    })) as SetSessionNoteResult;
    expect(setRes.updated).toBe(true);
    expect(setRes.note.author).toBe("user");
    expect(setRes.note.text).toBe(exact500);
    expect(typeof setRes.note.updatedAt).toBe("number");

    // Events emitted
    expect(noteEvents.length).toBe(1);
    expect(noteEvents[0]!.sessionId).toBe(s1.id);
    expect(noteEvents[0]!.note?.text).toBe(exact500);
    expect(updatedSummaries.some((u) => u.id === s1.id && u.note?.text === exact500)).toBe(true);

    // session.list --has-note filtering
    const withNote = (await router.dispatch("session.list", {
      hasNote: true,
    })) as SessionSummary[];
    expect(withNote.map((x) => x.id)).toEqual([s1.id]);

    const withoutNote = (await router.dispatch("session.list", {
      hasNote: false,
    })) as SessionSummary[];
    expect(withoutNote.map((x) => x.id)).toEqual([s2.id]);

    // Convenience command `session.note` (view, set, clear)
    const convSet = (await router.dispatch("session.note", {
      sessionId: s1.id,
      text: "等待接口联调确认后再合并",
    })) as SetSessionNoteResult;
    expect(convSet.note.text).toBe("等待接口联调确认后再合并");

    const convGet = (await router.dispatch("session.note", {
      sessionId: s1.id,
    })) as { sessionId: string; note: SessionNote | null };
    expect(convGet.note?.text).toBe("等待接口联调确认后再合并");

    // Search matches note text
    const searchHits = (await router.dispatch("session.list", {
      search: "接口联调",
      hasNote: true,
    })) as SessionSummary[];
    expect(searchHits.map((x) => x.id)).toEqual([s1.id]);

    // Persists across hydrateFromStore
    const kernel2 = createKernel();
    kernel2.services.register("store", store, "test");
    kernel2.contributions.add("runtime", createFakeRuntime(), "test");
    const router2 = new CoreRpcRouter(kernel2);
    await router2.sessions.hydrateFromStore();
    expect(router2.sessions.getSessionNote(s1.id)?.text).toBe(
      "等待接口联调确认后再合并",
    );

    // Clear via convenience command
    const convClear = (await router.dispatch("session.note", {
      sessionId: s1.id,
      clear: true,
    })) as { sessionId: string; cleared: boolean };
    expect(convClear).toEqual({ sessionId: s1.id, cleared: true });
    expect(router.sessions.getSessionNote(s1.id)).toBeNull();

    // Clearing again is idempotent
    const clearAgain = (await router.dispatch("session.note.clear", {
      sessionId: s1.id,
    })) as { sessionId: string; cleared: boolean };
    expect(clearAgain).toEqual({ sessionId: s1.id, cleared: false });
  });

  it("allows agent tool to write/update agent notes but refuses to overwrite user notes", async () => {
    const workdir = makeTempDir();
    const kernel = createKernel();
    kernel.contributions.add("runtime", createFakeRuntime(), "test");
    const router = new CoreRpcRouter(kernel);

    const session = await router.sessions.createSession({ cwd: workdir });

    const providers = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
    const noteProvider = providers.find(
      (p) => p.id === CORE_SESSION_NOTE_TOOL_PROVIDER_ID,
    );
    expect(noteProvider).toBeDefined();

    // Agent writes initial note
    const r1 = await noteProvider!.callTool(
      {
        id: "c1",
        name: "set_session_note",
        arguments: { text: "等待 CI 回归测试结果" },
      },
      { cwd: workdir, metadata: { sessionId: session.id } },
    );
    expect(r1.isError).toBe(false);
    expect(router.sessions.getSessionNote(session.id)?.author).toBe("agent");
    expect(router.sessions.getSessionNote(session.id)?.text).toBe(
      "等待 CI 回归测试结果",
    );

    // Agent can update its own agent-authored note
    const r2 = await noteProvider!.callTool(
      {
        id: "c2",
        name: "set_session_note",
        arguments: { text: "CI 已通过，下一步准备合并" },
      },
      { cwd: workdir, metadata: { sessionId: session.id } },
    );
    expect(r2.isError).toBe(false);
    expect(router.sessions.getSessionNote(session.id)?.text).toBe(
      "CI 已通过，下一步准备合并",
    );

    // User overwrites agent note
    const userRes = router.sessions.setSessionNote(
      session.id,
      "等明天上午评审完再合",
      "user",
    );
    expect(userRes.updated).toBe(true);
    expect(userRes.note.author).toBe("user");

    // Agent attempts to overwrite user note -> refused, user note preserved
    const r3 = await noteProvider!.callTool(
      {
        id: "c3",
        name: "set_session_note",
        arguments: { text: "试图覆盖用户备注" },
      },
      { cwd: workdir, metadata: { sessionId: session.id } },
    );
    expect(r3.isError).toBe(false);
    const firstBlock = r3.content[0];
    expect(firstBlock?.type === "text" ? firstBlock.text : "").toMatch(
      /user-authored note/i,
    );
    expect((r3.details as SetSessionNoteResult | undefined)?.updated).toBe(false);
    expect((r3.details as SetSessionNoteResult | undefined)?.reason).toBe(
      "user_note_exists",
    );
    expect(router.sessions.getSessionNote(session.id)?.text).toBe(
      "等明天上午评审完再合",
    );
    expect(router.sessions.getSessionNote(session.id)?.author).toBe("user");
  });
});
