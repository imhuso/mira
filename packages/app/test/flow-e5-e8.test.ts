import * as fs from "node:fs";
import { createRequire } from "node:module";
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
import type {
  CommandUsageRecord,
  EventAppendInput,
  EventQuery,
  ExternalSqliteRow,
  PromptHistoryRecord,
  SessionSearchDocument,
  Store,
  StoredEvent,
} from "@mira/store-api";
import {
  SLASH_COMMAND_CONTRIBUTION_POINT,
  type PathCompletionResult,
  type PromptHistoryEntry,
  type SlashCommandEntry,
} from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  completeDirectoryPath,
  executeReadTool,
  MiraConfigStore,
  resolveTitleSystemPrompt,
  type SessionSummary,
} from "../src/index.ts";
import { LayeredConfigService } from "../src/config/layered-config-service.ts";

interface RecordedPromptCall {
  readonly cwd: string;
  readonly text: string;
}

function createRecordingRuntime(
  replyFn?: (input: UserInput, cwd: string) => string,
): {
  readonly runtime: AgentRuntime;
  readonly calls: RecordedPromptCall[];
} {
  const calls: RecordedPromptCall[] = [];
  let seq = 0;

  const makeSession = (id: string, cwd: string): RuntimeSession => ({
    ref: { runtimeId: "fake-flow", sessionId: id, cwd },
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      calls.push({ cwd, text: input.text });
      const reply = replyFn ? replyFn(input, cwd) : `ok:${cwd}:${input.text}`;
      yield { type: "text.delta", text: reply };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  const runtime: AgentRuntime = {
    id: "fake-flow",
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
      return makeSession(`rt-${++seq}`, opts.cwd);
    },
    async resumeSession(ref) {
      return makeSession(ref.sessionId, ref.cwd ?? "");
    },
  };

  return { runtime, calls };
}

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
    },
    events: {
      async append<TPayload = unknown>(ev: EventAppendInput<TPayload>) {
        const row: StoredEvent<TPayload> = {
          seq: ++seq,
          id: ev.id ?? `ev-${seq}`,
          type: ev.type,
          timestamp: ev.timestamp ?? Date.now(),
          ...(ev.streamId !== undefined ? { streamId: ev.streamId } : {}),
          payload: ev.payload,
        };
        events.push(row);
        return row;
      },
      async read<TPayload = unknown>(q?: EventQuery) {
        let out = events.filter((e) => {
          if (q?.streamId !== undefined && e.streamId !== q.streamId) return false;
          if (q?.type !== undefined && e.type !== q.type) return false;
          if (q?.afterSeq !== undefined && e.seq <= q.afterSeq) return false;
          return true;
        });
        if (q?.limit && q.limit > 0) out = out.slice(0, q.limit);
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
      async search(query, options) {
        const q = query.trim().toLowerCase();
        const limit = options?.limit ?? 50;
        const hits: Array<{ sessionId: string; rank: number; snippet?: string }> = [];
        let rank = 1;
        for (const doc of searchDocs.values()) {
          const hay = `${doc.title}\n${doc.recap}\n${doc.content}\n${doc.cwd}`.toLowerCase();
          if (hay.includes(q)) {
            hits.push({
              sessionId: doc.sessionId,
              rank: rank++,
              snippet: doc.recap || doc.content.slice(0, 120) || doc.title,
            });
            if (hits.length >= limit) break;
          }
        }
        return hits;
      },
    },
    promptHistory: {
      async record(input, options) {
        const trimmed = input.text.trim();
        const norm = trimmed.replace(/\s+/g, " ");
        const cwdKey = input.cwd?.trim() ?? "";
        const now = input.updatedAt ?? Date.now();
        const idx = promptHistoryRows.findIndex(
          (r) => r.text.replace(/\s+/g, " ") === norm && (r.cwd ?? "") === cwdKey,
        );
        if (idx >= 0) {
          const prev = promptHistoryRows[idx]!;
          const next: PromptHistoryRecord = {
            ...prev,
            text: trimmed,
            count: prev.count + (input.count ?? 1),
            updatedAt: Math.max(prev.updatedAt, now),
          };
          promptHistoryRows[idx] = next;
          return next;
        }
        const row: PromptHistoryRecord = {
          id: `ph-${promptHistoryRows.length + 1}`,
          text: trimmed,
          ...(cwdKey ? { cwd: cwdKey } : {}),
          count: input.count ?? 1,
          createdAt: input.createdAt ?? now,
          updatedAt: now,
        };
        promptHistoryRows.push(row);
        if (options?.maxEntries && promptHistoryRows.length > options.maxEntries) {
          promptHistoryRows.sort((a, b) => b.updatedAt - a.updatedAt);
          promptHistoryRows.length = options.maxEntries;
        }
        return row;
      },
      async search(options) {
        const q = options?.query?.trim().toLowerCase();
        const cwd = options?.cwd?.trim();
        const limit = options?.limit ?? 50;
        const offset = options?.offset ?? 0;
        const filtered = promptHistoryRows.filter((r) =>
          q ? r.text.toLowerCase().includes(q) : true,
        );
        filtered.sort((a, b) => {
          if (cwd) {
            const am = a.cwd === cwd ? 0 : 1;
            const bm = b.cwd === cwd ? 0 : 1;
            if (am !== bm) return am - bm;
          }
          if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
          return b.count - a.count;
        });
        return filtered.slice(offset, offset + limit);
      },
      async count() {
        return promptHistoryRows.length;
      },
      async prune(maxEntries) {
        const before = promptHistoryRows.length;
        if (before <= maxEntries) return 0;
        promptHistoryRows.sort((a, b) => b.updatedAt - a.updatedAt);
        promptHistoryRows.length = maxEntries;
        return before - maxEntries;
      },
    },
    commandUsage: {
      async record(name, usedAt = Date.now()) {
        const key = name.trim().toLowerCase();
        const prev = cmdUsage.get(key);
        const next: CommandUsageRecord = {
          name: key,
          count: (prev?.count ?? 0) + 1,
          lastUsedAt: usedAt,
        };
        cmdUsage.set(key, next);
        return next;
      },
      async get(name) {
        return cmdUsage.get(name.trim().toLowerCase());
      },
      async list() {
        return [...cmdUsage.values()].sort(
          (a, b) => b.count - a.count || b.lastUsedAt - a.lastUsedAt,
        );
      },
    },
    externalSqlite: {
      query(dbPath, fn) {
        const req = createRequire(import.meta.url);
        if ("Bun" in globalThis) {
          const { Database } = req("bun:sqlite") as {
            Database: new (
              f: string,
              o?: { readonly?: boolean },
            ) => {
              prepare(sql: string): {
                all(...p: unknown[]): ExternalSqliteRow[];
                finalize?(): void;
              };
              close(): void;
            };
          };
          const db = new Database(dbPath, { readonly: true });
          try {
            return fn((sql, params = []) => {
              const stmt = db.prepare(sql);
              try {
                return stmt.all(...params);
              } finally {
                try {
                  stmt.finalize?.();
                } catch {
                  // ignore already-finalized statement
                }
              }
            });
          } finally {
            db.close();
          }
        }
        const { DatabaseSync } = req("node:sqlite") as {
          DatabaseSync: new (
            f: string,
            o?: { readOnly?: boolean },
          ) => {
            prepare(sql: string): { all(...p: unknown[]): ExternalSqliteRow[] };
            close(): void;
          };
        };
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          return fn((sql, params = []) => db.prepare(sql).all(...params));
        } finally {
          db.close();
        }
      },
    },
    async close() {},
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("E5-E8: Flow Parity", () => {
  it("E5: indexes title/recap/content in SQLite FTS, supports session.list --search, recap, and TITLE_SYSTEM.md", async () => {
    const tmp = makeTempDir("mira-e5-");
    const projA = path.join(tmp, "proj-a");
    const projB = path.join(tmp, "proj-b");
    fs.mkdirSync(path.join(projA, ".mira"), { recursive: true });
    fs.mkdirSync(path.join(projB, ".omp"), { recursive: true });
    fs.writeFileSync(
      path.join(projA, ".mira", "TITLE_SYSTEM.md"),
      "Always format titles in 5 words max.",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projB, ".omp", "TITLE_SYSTEM.md"),
      "Compat title prompt from omp.",
      "utf8",
    );

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime } = createRecordingRuntime(
      (input, cwd) => `Handled "${input.text}" in ${path.basename(cwd)}.`,
    );
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "config.yml"),
      homeDir: tmp,
    });
    layered.set("compat.omp.enabled", true, { scope: "global" });
    kernel.services.register("config.layered", layered, "test");

    const router = new CoreRpcRouter(kernel);

    // Title prompt resolution: .mira/TITLE_SYSTEM.md & compat .omp/TITLE_SYSTEM.md
    const titleA = resolveTitleSystemPrompt(projA, layered);
    expect(titleA.source).toBe("project");
    expect(titleA.content).toContain("5 words max");

    const titleB = resolveTitleSystemPrompt(projB, layered);
    expect(titleB.source).toBe("compat");
    expect(titleB.content).toContain("Compat title prompt");

    const s1 = (await router.dispatch("session.create", {
      cwd: projA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const s2 = (await router.dispatch("session.create", {
      cwd: projB,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    await router.dispatch("session.update", {
      sessionId: s1.id,
      title: "修复登录鉴权问题",
    });
    await router.dispatch("session.prompt", {
      sessionId: s1.id,
      text: "Please check quantum-flux pagination",
      wait: true,
    });
    await router.dispatch("session.prompt", {
      sessionId: s2.id,
      text: "Refactor billing webhooks",
      wait: true,
    });

    // FTS search by transcript content
    const byContent = (await router.dispatch("session.list", {
      search: "quantum-flux",
    })) as SessionSummary[];
    expect(byContent.map((s) => s.id)).toEqual([s1.id]);

    // CJK substring search by title
    const byCjkTitle = (await router.dispatch("session.list", {
      search: "登录鉴权",
    })) as SessionSummary[];
    expect(byCjkTitle.map((s) => s.id)).toEqual([s1.id]);

    // Session ID search works for both indexed and newly created unindexed sessions
    const s3 = (await router.dispatch("session.create", {
      cwd: projA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const byExactId = (await router.dispatch("session.list", {
      search: s3.id,
    })) as SessionSummary[];
    expect(byExactId[0]?.id).toBe(s3.id);

    const byQuotedId = (await router.dispatch("session.list", {
      search: `\`${s1.id}\``,
    })) as SessionSummary[];
    expect(byQuotedId[0]?.id).toBe(s1.id);

    // Leave recap: not idle enough without force
    const notIdle = (await router.dispatch("session.recap", {
      sessionId: s1.id,
    })) as { generated: boolean; reason?: string };
    expect(notIdle.generated).toBe(false);
    expect(notIdle.reason).toBe("not_idle_enough");

    // Force recap generates and persists 2-3 line recap
    const forced = (await router.dispatch("session.recap", {
      sessionId: s1.id,
      force: true,
    })) as { generated: boolean; recap: { text: string } | null };
    expect(forced.generated).toBe(true);
    expect(forced.recap?.text).toContain("quantum-flux");

    const refreshed = (await router.dispatch("session.get", {
      sessionId: s1.id,
    })) as SessionSummary;
    expect(refreshed.recap?.text).toBe(forced.recap?.text);

    // Later activity settles the recap's pending action: the stale recap is dropped
    await router.dispatch("session.prompt", {
      sessionId: s1.id,
      text: "I already merged it",
      wait: true,
    });
    const afterActivity = (await router.dispatch("session.get", {
      sessionId: s1.id,
    })) as SessionSummary;
    expect(afterActivity.recap).toBeUndefined();

    await store.close();
  });

  it("E6: moves session cwd, re-anchors runtime, auto-continues when waiting for move, and suppresses sibling completions on exact dir", async () => {
    const tmp = makeTempDir("mira-e6-");
    const dirA = path.join(tmp, "alpha");
    const dirB = path.join(tmp, "alpha-sibling");
    const nested = path.join(dirA, "sub");
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    // Path completion invariant: exact existing dir (without trailing slash) => exactMatch: true, items: []
    const exactRes = completeDirectoryPath(dirA, tmp);
    expect(exactRes.exactMatch).toBe(true);
    expect(exactRes.items).toEqual([]);

    // Prefix match returns both alpha and alpha-sibling
    const prefixRes = completeDirectoryPath(path.join(tmp, "alp"), tmp);
    expect(prefixRes.exactMatch).toBe(false);
    expect(prefixRes.items.map((i) => i.name)).toEqual(["alpha", "alpha-sibling"]);

    // Trailing slash lists subdirectories inside alpha
    const childRes = completeDirectoryPath(`${dirA}/`, tmp);
    expect(childRes.exactMatch).toBe(false);
    expect(childRes.items.map((i) => i.name)).toEqual(["sub"]);

    const store = createInMemoryStore();
    const kernel = createKernel();
    let turnCount = 0;
    const { runtime, calls } = createRecordingRuntime((_input, cwd) => {
      turnCount++;
      if (turnCount === 1) {
        return "Please use /move to switch to the target directory so I can continue.";
      }
      return `Now running in ${cwd}`;
    });
    const configStore = new MiraConfigStore(path.join(tmp, "config.yml"));
    configStore.update((cur) => ({ ...cur, language: "zh-CN" }));
    kernel.services.register("mira.config.store", configStore, "test");
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const router = new CoreRpcRouter(kernel);
    const userPrompts: { text: string; source?: string; noticeKind?: string }[] = [];
    kernel.events.on<{ text: string; source?: string; noticeKind?: string }>(
      "session.user_prompt",
      (p) => {
        userPrompts.push(p);
      },
    );

    const session = (await router.dispatch("session.create", {
      cwd: dirA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    // Invalid directory fails cleanly
    await expect(
      router.dispatch("session.move", {
        sessionId: session.id,
        cwd: path.join(tmp, "does-not-exist"),
      }),
    ).rejects.toThrow(/Directory does not exist/);

    // Turn 1 asks user to /move
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "Check files",
      wait: true,
    });

    // Move to dirB triggers auto-continue and runs runtime in dirB
    const moveRes = (await router.dispatch("session.move", {
      sessionId: session.id,
      cwd: dirB,
    })) as {
      ok: true;
      previousCwd: string;
      cwd: string;
      autoContinued: boolean;
      session: SessionSummary;
    };
    expect(moveRes.ok).toBe(true);
    expect(moveRes.cwd).toBe(path.resolve(dirB));
    expect(moveRes.autoContinued).toBe(true);
    expect(moveRes.session.cwd).toBe(path.resolve(dirB));

    // Wait briefly for auto-continued turn to settle under parallel worker load
    for (let i = 0; i < 80 && calls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[calls.length - 1]?.cwd).toBe(path.resolve(dirB));
    // The auto-continue prompt follows the interface language.
    expect(calls[calls.length - 1]?.text).toContain(
      `工作目录已从 ${path.resolve(dirA)} 切换到 ${path.resolve(dirB)}，请继续。`,
    );
    // The auto-continue prompt is a folded system notice, not a user bubble.
    expect(userPrompts.at(-1)).toMatchObject({ source: "system", noticeKind: "cwd-moved" });

    // Also test RPC workspace.completePath
    const rpcComp = (await router.dispatch("workspace.completePath", {
      path: dirA,
      cwd: tmp,
    })) as PathCompletionResult;
    expect(rpcComp.exactMatch).toBe(true);
    expect(rpcComp.items).toEqual([]);

    await store.close();
  });

  it("E7: persists prompt history with dedup/count/cwd priority, filters secrets, and imports from omp sqlite db", async () => {
    const tmp = makeTempDir("mira-e7-");
    const projA = path.join(tmp, "proj-a");
    const projB = path.join(tmp, "proj-b");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime } = createRecordingRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const router = new CoreRpcRouter(kernel);

    const sA = (await router.dispatch("session.create", {
      cwd: projA,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    const sB = (await router.dispatch("session.create", {
      cwd: projB,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    // Send prompts including duplicate and secret
    await router.dispatch("session.prompt", {
      sessionId: sA.id,
      text: "fix pagination bug",
      wait: true,
    });
    await router.dispatch("session.prompt", {
      sessionId: sA.id,
      text: "fix pagination bug",
      wait: true,
    });
    await router.dispatch("session.prompt", {
      sessionId: sB.id,
      text: "deploy release build",
      wait: true,
    });
    await router.dispatch("session.prompt", {
      sessionId: sA.id,
      text: "export API_KEY=super_secret_token_12345",
      wait: true,
    });
    await router.dispatch("session.prompt", {
      sessionId: sA.id,
      text: "use key sk-1234567890abcdefghijklmno",
      wait: true,
    });

    // Search prioritizing projA puts projA prompt first, deduplicated with count = 2, and excludes secrets
    const results = (await router.dispatch("prompt.history.search", {
      cwd: projA,
    })) as PromptHistoryEntry[];
    expect(results.length).toBe(2);
    expect(results[0]?.text).toBe("fix pagination bug");
    expect(results[0]?.count).toBe(2);
    expect(results[0]?.cwd).toBe(projA);
    expect(results[1]?.text).toBe("deploy release build");

    // Create a mock omp history.db and import it
    const ompDbPath = path.join(tmp, "omp-history.db");
    const req = createRequire(import.meta.url);
    if ("Bun" in globalThis) {
      const bunSqlite = req("bun:sqlite") as {
        Database: new (p: string) => { exec(s: string): void; close(): void };
      };
      const db = new bunSqlite.Database(ompDbPath);
      db.exec(`
        CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT, cwd TEXT, created_at INTEGER);
        INSERT INTO history (prompt, cwd, created_at) VALUES ('imported task one', '${projA}', 1700000000);
        INSERT INTO history (prompt, cwd, created_at) VALUES ('password=mysecretpass', '${projA}', 1700000001);
      `);
      db.close();
    } else {
      const nodeSqlite = req("node:sqlite") as {
        DatabaseSync: new (p: string) => { exec(s: string): void; close(): void };
      };
      const db = new nodeSqlite.DatabaseSync(ompDbPath);
      db.exec(`
        CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT, cwd TEXT, created_at INTEGER);
        INSERT INTO history (prompt, cwd, created_at) VALUES ('imported task one', '${projA}', 1700000000);
        INSERT INTO history (prompt, cwd, created_at) VALUES ('password=mysecretpass', '${projA}', 1700000001);
      `);
      db.close();
    }

    const importRes = (await router.dispatch("prompt.history.import", {
      from: "omp",
      path: ompDbPath,
    })) as { ok: boolean; imported: number; filtered: number };
    expect(importRes.ok).toBe(true);
    expect(importRes.imported).toBe(1);
    expect(importRes.filtered).toBe(1);

    const afterImport = (await router.dispatch("prompt.history.search", {
      query: "imported",
    })) as PromptHistoryEntry[];
    expect(afterImport.map((e) => e.text)).toEqual(["imported task one"]);

    // When store / externalSqlite is absent, importFromOmp returns ok: false like an unreadable DB
    const noStoreKernel = createKernel();
    const noStoreRouter = new CoreRpcRouter(noStoreKernel);
    const missingReaderRes = (await noStoreRouter.dispatch("prompt.history.import", {
      from: "omp",
      path: ompDbPath,
    })) as { ok: boolean; imported: number; filtered: number; skipped: number; total: number; error?: string };
    expect(missingReaderRes).toMatchObject({
      ok: false,
      imported: 0,
      filtered: 0,
      skipped: 0,
      total: 0,
    });
    expect(missingReaderRes.error).toBe("Read-only SQLite reader is not available");
    await noStoreRouter.dispose();
    await noStoreKernel.dispose();

    await store.close();
  });

  it("E8: unifies slash commands in Core, expands /review & custom MD in session.prompt, sorts by usage, and supports startPrompt", async () => {
    const tmp = makeTempDir("mira-e8-");
    const proj = path.join(tmp, "proj");
    fs.mkdirSync(path.join(proj, ".mira", "commands"), { recursive: true });
    fs.writeFileSync(
      path.join(proj, ".mira", "commands", "ship.md"),
      `---\ndescription: Run full ship checklist\n---\nRun build, test, and verify $ARGUMENTS before shipping.`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(proj, ".mira", "config.yml"),
      `commands:\n  startPrompt: "Check open tasks and start the highest priority item."\n`,
      "utf8",
    );

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime, calls } = createRecordingRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "config.yml"),
      homeDir: tmp,
    });
    layered.set("compat.omp.enabled", true, { scope: "global" });
    kernel.services.register("config.layered", layered, "test");

    // Register a plugin-contributed slash command
    kernel.contributions.add(
      SLASH_COMMAND_CONTRIBUTION_POINT,
      {
        name: "release-notes",
        kind: "prompt",
        description: "Generate release notes",
        promptTemplate: "Generate release notes for $ARGUMENTS",
        pluginId: "test-plugin",
      },
      "test-plugin",
    );

    const router = new CoreRpcRouter(kernel);

    // Default commands.list still returns Core RPC commands (backwards compatible)
    const coreCmds = (await router.dispatch("commands.list")) as Array<{
      id: string;
    }>;
    expect(coreCmds.some((c) => c.id === "session.move")).toBe(true);
    expect(coreCmds.some((c) => c.id === "prompt.history.search")).toBe(true);

    // commands.list { kind: "slash", cwd } returns built-in + custom MD + plugin commands
    const slashList = (await router.dispatch("commands.list", {
      kind: "slash",
      cwd: proj,
    })) as SlashCommandEntry[];
    expect(slashList.some((c) => c.name === "review" && c.source === "builtin")).toBe(
      true,
    );
    expect(slashList.some((c) => c.name === "ship" && c.source === "custom")).toBe(
      true,
    );
    expect(
      slashList.some((c) => c.name === "release-notes" && c.source === "plugin"),
    ).toBe(true);

    // Create session and send "/review" & "/ship auth" via session.prompt
    const session = (await router.dispatch("session.create", {
      cwd: proj,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "/review",
      wait: true,
    });
    expect(calls[0]?.text).toContain("Review the current workspace git changes");

    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "/ship auth module",
      wait: true,
    });
    expect(calls[1]?.text).toBe(
      "Run build, test, and verify auth module before shipping.",
    );
    // Persisted & UI-visible prompt text stays the raw slash input; only the
    // runtime receives the expanded template via runtimeText.
    const promptRows = await store.events.read({
      streamId: session.id,
      type: "session.user_prompt",
    });
    expect(
      promptRows.map((row) => (row.payload as { text?: string } | undefined)?.text),
    ).toEqual(["/review", "/ship auth module"]);

    // Usage sorting: record extra usage on "fix" so it rises to top
    await router.dispatch("commands.recordUsage", { name: "fix" });
    await router.dispatch("commands.recordUsage", { name: "fix" });
    await router.dispatch("commands.recordUsage", { name: "fix" });
    const sorted = (await router.dispatch("commands.list", {
      kind: "slash",
      cwd: proj,
    })) as SlashCommandEntry[];
    expect(sorted[0]?.name).toBe("fix");
    expect(sorted[0]?.usageCount).toBe(3);

    // Start prompt & startWork
    const sp = (await router.dispatch("commands.startPrompt", {
      cwd: proj,
    })) as { configured: boolean; prompt: string | null };
    expect(sp.configured).toBe(true);
    expect(sp.prompt).toContain("Check open tasks");

    const startRes = (await router.dispatch("commands.startWork", {
      cwd: proj,
      sessionId: session.id,
      wait: true,
    })) as { ok: boolean; sessionId: string; prompt: string };
    expect(startRes.ok).toBe(true);
    expect(calls[calls.length - 1]?.text).toContain("Check open tasks");

    await store.close();
  });

  it("commands.startSkill injects the configured skill body into start-work prompts and skips missing skills", async () => {
    const tmp = makeTempDir("mira-");
    const proj = path.join(tmp, "proj");
    fs.mkdirSync(path.join(proj, ".mira", "skills", "start-flow"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(proj, ".mira", "skills", "start-flow", "SKILL.md"),
      `---\nname: start-flow\ndescription: Issue start workflow\n---\nClaim the issue before creating a branch.`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(proj, ".mira", "config.yml"),
      `commands:\n  startPrompt: "Start the next task."\n  startSkill: start-flow\n`,
      "utf8",
    );

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime, calls } = createRecordingRuntime();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(tmp, "config.yml"),
      homeDir: tmp,
    });
    kernel.services.register("config.layered", layered, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: proj,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    await router.dispatch("commands.startWork", {
      cwd: proj,
      sessionId: session.id,
      wait: true,
    });
    const injected = calls[calls.length - 1]?.text ?? "";
    expect(injected.startsWith('<skill name="start-flow"')).toBe(true);
    expect(injected).toContain("Claim the issue before creating a branch.");
    expect(injected).toContain("Start the next task.");

    fs.writeFileSync(
      path.join(proj, ".mira", "config.yml"),
      `commands:\n  startPrompt: "Start the next task."\n  startSkill: no-such-skill\n`,
      "utf8",
    );
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "/start",
      wait: true,
    });
    expect(calls[calls.length - 1]?.text).toBe("Start the next task.");

    // Launch options cannot change a session that already exists
    await expect(
      router.dispatch("commands.startWork", {
        cwd: proj,
        sessionId: session.id,
        teamMode: true,
      }),
    ).rejects.toThrow(/only apply to a new session/);

    await store.close();
  });

  it("queries active & archived sessions via read session://, formats mira://session links, and auto-unarchives on prompt", async () => {
    const tmp = makeTempDir("mira-adr58-");
    const projMain = path.join(tmp, "proj-main");
    const projOther = path.join(tmp, "proj-other");
    fs.mkdirSync(projMain, { recursive: true });
    fs.mkdirSync(projOther, { recursive: true });

    const store = createInMemoryStore();
    const kernel = createKernel();
    const { runtime } = createRecordingRuntime(
      (input, cwd) => `Reply in ${path.basename(cwd)}: resolved ${input.text}`,
    );
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", runtime, "test");
    const router = new CoreRpcRouter(kernel);

    const archivedSameProj = (await router.dispatch("session.create", {
      cwd: projMain,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    await router.dispatch("session.update", {
      sessionId: archivedSameProj.id,
      title: "历史数据库索引迁移",
    });
    await router.dispatch("session.prompt", {
      sessionId: archivedSameProj.id,
      text: "Apply ZEPHYR-4091 migration token",
      wait: true,
    });
    await router.dispatch("session.prompt", {
      sessionId: archivedSameProj.id,
      text: "Verify index selectivity on orders",
      wait: true,
    });
    await router.dispatch("session.archive", {
      sessionId: archivedSameProj.id,
      archived: true,
    });

    const archivedOtherProj = (await router.dispatch("session.create", {
      cwd: projOther,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;
    await router.dispatch("session.update", {
      sessionId: archivedOtherProj.id,
      title: "跨项目缓存优化",
    });
    await router.dispatch("session.prompt", {
      sessionId: archivedOtherProj.id,
      text: "Check ZEPHYR-4091 cache ttl",
      wait: true,
    });
    await router.dispatch("session.archive", {
      sessionId: archivedOtherProj.id,
      archived: true,
    });

    const caller = (await router.dispatch("session.create", {
      cwd: projMain,
      model: { id: "test-model", provider: "test" },
    })) as SessionSummary;

    // 1. session://search/<query> finds archived sessions across projects and ranks current project first
    const searchRes = await executeReadTool(
      { path: "session://search/ZEPHYR-4091" },
      { cwd: projMain, metadata: { sessionId: caller.id } },
      kernel,
    );
    expect(searchRes.isError).toBeFalsy();
    const searchText =
      searchRes.content[0]?.type === "text" ? searchRes.content[0].text : "";
    expect(searchText).toContain(
      `[历史数据库索引迁移](mira://session/${archivedSameProj.id})`,
    );
    expect(searchText).toContain("[archived]");
    expect(searchText).toContain("[current-project]");
    expect(searchText).toContain(
      `[跨项目缓存优化](mira://session/${archivedOtherProj.id})`,
    );
    expect(searchText.indexOf(archivedSameProj.id)).toBeLessThan(
      searchText.indexOf(archivedOtherProj.id),
    );

    // 2. session://list?cwd=current filters strictly to current project
    const listCurrent = await executeReadTool(
      { path: "session://list?cwd=current" },
      { cwd: projMain, metadata: { sessionId: caller.id } },
      kernel,
    );
    const listText =
      listCurrent.content[0]?.type === "text" ? listCurrent.content[0].text : "";
    expect(listText).toContain(archivedSameProj.id);
    expect(listText).not.toContain(archivedOtherProj.id);
    expect(listText).not.toContain(caller.id);

    // 3. session://<id> and ?turn=0 and mira://session/<id> alias read structured turns without unarchiving
    const readFull = await executeReadTool(
      { path: `session://${archivedSameProj.id}` },
      { cwd: projMain, metadata: { sessionId: caller.id } },
      kernel,
    );
    expect(readFull.isError).toBeFalsy();
    const fullText =
      readFull.content[0]?.type === "text" ? readFull.content[0].text : "";
    expect(fullText).toContain("### Turn 0");
    expect(fullText).toContain("### Turn 1");
    expect(fullText).toContain("ZEPHYR-4091");

    const readTurn0 = await executeReadTool(
      { path: `mira://session/${archivedSameProj.id}?turn=0` },
      { cwd: projMain, metadata: { sessionId: caller.id } },
      kernel,
    );
    expect(readTurn0.isError).toBeFalsy();
    const turn0Text =
      readTurn0.content[0]?.type === "text" ? readTurn0.content[0].text : "";
    expect(turn0Text).toContain("### Turn 0");
    expect(turn0Text).not.toContain("### Turn 1");

    // Still archived after reading!
    const stillArchived = (await router.dispatch("session.get", {
      sessionId: archivedSameProj.id,
    })) as SessionSummary;
    expect(stillArchived.archived).toBe(true);

    // 4. Sending a follow-up prompt in the archived session auto-unarchives it
    await router.dispatch("session.prompt", {
      sessionId: archivedSameProj.id,
      text: "Follow up on archived thread",
      wait: true,
    });
    const restoredAfterPrompt = (await router.dispatch("session.get", {
      sessionId: archivedSameProj.id,
    })) as SessionSummary;
    expect(Boolean(restoredAfterPrompt.archived)).toBe(false);

    await store.close();
  });
});
