import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import type { StorageSessionRef } from "@mira/storage-api";
import type { KvStore, Store } from "@mira/store-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionService } from "../src/session-service.ts";

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];
const originalMiraHome = process.env.MIRA_HOME;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (disposables.length > 0) {
    try {
      await disposables.pop()!();
    } catch {
      // ignore cleanup errors
    }
  }
  if (originalMiraHome === undefined) {
    delete process.env.MIRA_HOME;
  } else {
    process.env.MIRA_HOME = originalMiraHome;
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createStubRuntime(id = "stub"): AgentRuntime {
  let seq = 0;
  return {
    id,
    capabilities() {
      return {
        subagents: false,
        sessionResume: true,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "fork",
        steer: false,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      };
    },
    async listModels() {
      return [
        {
          provider: id,
          id: `${id}-model`,
          name: `${id} Model`,
          contextWindow: 128_000,
        },
      ];
    },
    supportedApis() {
      return [];
    },
    async createSession() {
      const sid = `${id}-rt-${++seq}`;
      const listeners = new Set<(ev: RuntimeEvent) => void>();
      return {
        ref: { runtimeId: id, sessionId: sid },
        async *prompt() {},
        async abort() {},
        async setModel() {},
        async respond() {},
        onEvent(fn: (ev: RuntimeEvent) => void) {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
        async dispose() {},
      };
    },
    async resumeSession(ref) {
      return {
        ref,
        async *prompt() {},
        async abort() {},
        async setModel() {},
        async respond() {},
        onEvent: () => () => {},
        async dispose() {},
      };
    },
  };
}

interface FakeStoreOptions {
  readonly includeListEntries?: boolean;
  readonly onList?: (
    prefix: string | undefined,
    kvMap: Map<string, unknown>,
  ) => void;
  readonly onListEntries?: (
    prefix: string | undefined,
    kvMap: Map<string, unknown>,
  ) => void;
  readonly onGet?: (key: string, kvMap: Map<string, unknown>) => void;
  readonly throwOnGetKeys?: Set<string>;
  readonly unreadableButListedKeys?: Set<string>;
  readonly failDeleteKeys?: Set<string>;
}

function createFakeStore(options?: FakeStoreOptions): {
  readonly store: Store;
  readonly kvMap: Map<string, unknown>;
  readonly throwOnGetKeys: Set<string>;
  readonly unreadableButListedKeys: Set<string>;
  readonly failDeleteKeys: Set<string>;
} {
  const kvMap = new Map<string, unknown>();
  const throwOnGetKeys = options?.throwOnGetKeys ?? new Set<string>();
  const unreadableButListedKeys =
    options?.unreadableButListedKeys ?? new Set<string>();
  const failDeleteKeys = options?.failDeleteKeys ?? new Set<string>();
  const includeListEntries = options?.includeListEntries ?? true;

  const kv: KvStore = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      options?.onGet?.(key, kvMap);
      if (throwOnGetKeys.has(key)) {
        throw new SyntaxError(`Unexpected token in JSON for ${key}`);
      }
      if (unreadableButListedKeys.has(key)) {
        return undefined;
      }
      const val = kvMap.get(key);
      return val === undefined ? undefined : (structuredClone(val) as T);
    },
    async set(key: string, value: unknown): Promise<void> {
      throwOnGetKeys.delete(key);
      unreadableButListedKeys.delete(key);
      kvMap.set(key, structuredClone(value));
    },
    async delete(key: string): Promise<boolean> {
      if (failDeleteKeys.has(key)) {
        throw new Error(`simulated kv.delete failure for ${key}`);
      }
      throwOnGetKeys.delete(key);
      unreadableButListedKeys.delete(key);
      return kvMap.delete(key);
    },
    async list(prefix?: string): Promise<readonly string[]> {
      options?.onList?.(prefix, kvMap);
      const all = new Set<string>([
        ...kvMap.keys(),
        ...throwOnGetKeys,
        ...unreadableButListedKeys,
      ]);
      return [...all].filter((k) => !prefix || k.startsWith(prefix));
    },
    ...(includeListEntries
      ? {
          async listEntries<T = unknown>(prefix?: string) {
            options?.onListEntries?.(prefix, kvMap);
            const out: Array<{ readonly key: string; readonly value: T }> = [];
            for (const [k, v] of kvMap.entries()) {
              if (prefix && !k.startsWith(prefix)) continue;
              if (throwOnGetKeys.has(k) || unreadableButListedKeys.has(k)) {
                continue;
              }
              out.push({ key: k, value: structuredClone(v) as T });
            }
            return out;
          },
        }
      : {}),
  };

  const store: Store = {
    kv,
    events: {
      async append<TPayload = unknown>(input: {
        readonly streamId: string;
        readonly type: string;
        readonly payload: TPayload;
        readonly timestamp?: number;
      }) {
        return {
          id: "1",
          seq: 1,
          streamId: input.streamId,
          type: input.type,
          payload: input.payload,
          timestamp: input.timestamp ?? 0,
        };
      },
      async read() {
        return [];
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    async close() {},
  };

  return {
    store,
    kvMap,
    throwOnGetKeys,
    unreadableButListedKeys,
    failDeleteKeys,
  };
}

function makePersistedSummary(
  id: string,
  cwd: string,
  overrides?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const now = Date.now();
  return {
    id,
    runtimeId: "stub",
    cwd,
    projectCwd: cwd,
    createdAt: now - 10_000,
    lastActiveAt: now - 5_000,
    status: "idle",
    title: `Session ${id}`,
    ...overrides,
  };
}

function createHarness(storeOptions?: FakeStoreOptions) {
  const miraHome = makeTempDir("mira-session-safety-home-");
  process.env.MIRA_HOME = miraHome;
  const cwd = makeTempDir("mira-session-safety-cwd-");

  const kernel = createKernel();
  const fake = createFakeStore(storeOptions);
  kernel.services.register("store", fake.store, "test");
  kernel.services.register("runtime", createStubRuntime("stub"), "test");

  const sessions = new SessionService(kernel, "runtime", {
    persistDebounceEnabled: false,
  });
  disposables.push(async () => {
    await sessions.disposeAll();
  });

  return { kernel, sessions, cwd, miraHome, ...fake };
}

describe("SessionService storage safety (items 3, 4, 11, 12)", () => {
  describe("Item 3: persisted-only runtime refs, rebuild on health check, recently disposed session, and hasPersistedOrLiveSession", () => {
    it("keeps persisted-only session refs referenced and rebuilds the set on every health check", async () => {
      const h = createHarness();
      // Health is unknown before first check: hasPersistedOrLiveSession conservatively returns true
      expect(h.sessions.hasPersistedOrLiveSession("nonexistent")).toBe(true);

      // Seed two persisted records not loaded into this.sessions
      h.kvMap.set(
        "session:persisted-default-ref",
        makePersistedSummary("persisted-default-ref", h.cwd, {
          runtimeId: "pi",
        }),
      );
      h.kvMap.set(
        "session:persisted-explicit-ref",
        makePersistedSummary("persisted-explicit-ref", h.cwd, {
          runtimeId: "pi",
          runtimeSessionId: "rt-forked-42",
        }),
      );
      // A persisted record already marked disposed must NOT keep its ref referenced
      h.kvMap.set(
        "session:persisted-disposed",
        makePersistedSummary("persisted-disposed", h.cwd, {
          runtimeId: "pi",
          status: "disposed",
        }),
      );

      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);

      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "persisted-default-ref",
        }),
      ).toBe("referenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "rt-forked-42",
        }),
      ).toBe("referenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "persisted-disposed",
        }),
      ).toBe("unreferenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "never-existed",
        }),
      ).toBe("unreferenced");

      // hasPersistedOrLiveSession reflects persisted-only records accurately
      expect(
        h.sessions.hasPersistedOrLiveSession("persisted-default-ref"),
      ).toBe(true);
      expect(
        h.sessions.hasPersistedOrLiveSession("persisted-explicit-ref"),
      ).toBe(true);
      expect(h.sessions.hasPersistedOrLiveSession("persisted-disposed")).toBe(
        false,
      );
      expect(h.sessions.hasPersistedOrLiveSession("never-existed")).toBe(false);

      // Live session created after the last health check is also recognized
      const live = await h.sessions.createSession({ cwd: h.cwd });
      expect(h.sessions.hasPersistedOrLiveSession(live.id)).toBe(true);

      // Remove persisted-only records and re-check: sets MUST be rebuilt (not only grow)
      h.kvMap.delete("session:persisted-default-ref");
      h.kvMap.delete("session:persisted-explicit-ref");

      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "persisted-default-ref",
        }),
      ).toBe("unreferenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "rt-forked-42",
        }),
      ).toBe("unreferenced");
      expect(
        h.sessions.hasPersistedOrLiveSession("persisted-default-ref"),
      ).toBe(false);
      expect(
        h.sessions.hasPersistedOrLiveSession("persisted-explicit-ref"),
      ).toBe(false);
      // Live session still present
      expect(h.sessions.hasPersistedOrLiveSession(live.id)).toBe(true);
    });

    it("does not let a just-disposed session's stale KV record block releasing its own runtime file", async () => {
      const h = createHarness();
      const s = await h.sessions.createSession({ cwd: h.cwd });
      await h.sessions.updateSession(s.id, { title: "To Dispose" });
      expect(h.kvMap.has(`session:${s.id}`)).toBe(true);

      // Simulate kv.delete failing during disposal so the stale persisted record remains in KV
      h.failDeleteKeys.add(`session:${s.id}`);

      const releasedRefs: StorageSessionRef[] = [];
      const observedStatesDuringRelease: string[] = [];
      h.kernel.services.register(
        "storage",
        {
          async releaseSessionRefs(refs: readonly StorageSessionRef[]) {
            const healthy = await h.sessions.checkPersistedSessionsHealthy();
            expect(healthy).toBe(true);
            for (const ref of refs) {
              const state = h.sessions.getSessionStateForStorage(ref);
              observedStatesDuringRelease.push(state);
              if (state === "unreferenced") {
                releasedRefs.push(ref);
              }
            }
            return releasedRefs.length * 1024;
          },
        },
        "test",
      );

      const res = await h.sessions.disposeSession(s.id);
      expect(res.ok).toBe(true);
      // Stale KV record is still there, yet disposal was able to release its own runtime file
      expect(h.kvMap.has(`session:${s.id}`)).toBe(true);
      expect(observedStatesDuringRelease).toEqual(["unreferenced"]);
      expect(releasedRefs).toEqual([
        { runtimeId: "stub", runtimeSessionId: s.id },
      ]);
      expect(res.releasedRuntimeBytes).toBe(1024);
      expect(h.sessions.hasPersistedOrLiveSession(s.id)).toBe(false);

      // However, if ANOTHER non-disposed persisted record shares a runtime ref, that ref stays referenced
      const s2 = await h.sessions.createSession({ cwd: h.cwd });
      await h.sessions.updateSession(s2.id, { title: "Shared Ref Owner" });
      h.kvMap.set(
        "session:other-persisted-owner",
        makePersistedSummary("other-persisted-owner", h.cwd, {
          runtimeId: "stub",
          runtimeSessionId: s2.id,
        }),
      );
      releasedRefs.length = 0;
      observedStatesDuringRelease.length = 0;
      await h.sessions.disposeSession(s2.id);
      expect(observedStatesDuringRelease).toEqual(["referenced"]);
      expect(releasedRefs).toEqual([]);
    });

    it("keeps persisted record referenced when disposed with keepPersisted: true (midway and after completion, even if created after last health check)", async () => {
      const h = createHarness();
      // Run health check BEFORE creating the session so it is not in persistedSessionIds / persistedOnlyRuntimeRefs yet
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);

      const s = await h.sessions.createSession({ cwd: h.cwd });
      await h.sessions.updateSession(s.id, { title: "Keep Across Shutdown" });
      expect(h.kvMap.has(`session:${s.id}`)).toBe(true);

      let notifyDisposeStarted!: () => void;
      const disposeStarted = new Promise<void>((resolve) => {
        notifyDisposeStarted = resolve;
      });
      let releaseDispose!: () => void;
      const disposeGate = new Promise<void>((resolve) => {
        releaseDispose = resolve;
      });

      const internal = (
        h.sessions as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions.get(s.id)!;
      internal.runtimeSession = {
        ref: { runtimeId: "stub", sessionId: "rt-live-keep-midway" },
        async *prompt() {},
        async abort() {},
        async setModel() {},
        async respond() {},
        onEvent: () => () => {},
        async dispose() {
          notifyDisposeStarted();
          await disposeGate;
        },
      };

      const disposePromise = h.sessions.disposeSession(s.id, {
        keepPersisted: true,
      });
      await disposeStarted;

      // Midway: status is already "disposed", still registered in this.sessions
      expect(internal.status).toBe("disposed");
      expect(h.sessions.hasPersistedOrLiveSession(s.id)).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "stub",
          runtimeSessionId: s.id,
        }),
      ).toBe("referenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "stub",
          runtimeSessionId: "rt-live-keep-midway",
        }),
      ).toBe("referenced");

      // Finish keepPersisted dispose (unregisters session and removes from disposingRuntimeRefs)
      releaseDispose();
      await disposePromise;
      expect(h.sessions.getSession(s.id)).toBeUndefined();

      // Immediately after finish, BEFORE any new health check: MUST stay protected!
      expect(h.sessions.hasPersistedOrLiveSession(s.id)).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "stub",
          runtimeSessionId: s.id,
        }),
      ).toBe("referenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "stub",
          runtimeSessionId: "rt-live-keep-midway",
        }),
      ).toBe("referenced");

      // And after a subsequent health check, the persisted KV record keeps it protected
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(h.sessions.hasPersistedOrLiveSession(s.id)).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "stub",
          runtimeSessionId: s.id,
        }),
      ).toBe("referenced");
    });
  });

  describe("Item 4: checkPersistedSessionsHealthy races & sticky vs non-sticky failure", () => {
    it("handles create-in-between race without false unhealthy verdict", async () => {
      let injected = false;
      let cwd = "";
      const h = createHarness({
        onListEntries(prefix, kvMap) {
          if (prefix === "session:" && !injected) {
            injected = true;
            // New session created between kv.list and kv.listEntries
            kvMap.set(
              "session:created-mid-check",
              makePersistedSummary("created-mid-check", cwd, {
                runtimeId: "pi",
                runtimeSessionId: "rt-mid-created",
              }),
            );
          }
        },
      });
      cwd = h.cwd;
      h.kvMap.set(
        "session:existing",
        makePersistedSummary("existing", h.cwd, { runtimeId: "pi" }),
      );

      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(h.sessions.hasSessionLoadFailure()).toBe(false);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "rt-mid-created",
        }),
      ).toBe("referenced");
      expect(
        h.sessions.hasPersistedOrLiveSession("created-mid-check"),
      ).toBe(true);
    });

    it("handles delete-in-between race (with listEntries) without false unhealthy verdict", async () => {
      let deleted = false;
      const h = createHarness({
        onListEntries(prefix, kvMap) {
          if (prefix === "session:" && !deleted) {
            deleted = true;
            // Session deleted between kv.list and kv.listEntries
            kvMap.delete("session:deleted-mid-check");
          }
        },
      });
      h.kvMap.set(
        "session:survivor",
        makePersistedSummary("survivor", h.cwd, { runtimeId: "pi" }),
      );
      h.kvMap.set(
        "session:deleted-mid-check",
        makePersistedSummary("deleted-mid-check", h.cwd, { runtimeId: "pi" }),
      );

      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(h.sessions.hasSessionLoadFailure()).toBe(false);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "survivor",
        }),
      ).toBe("referenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "deleted-mid-check",
        }),
      ).toBe("unreferenced");
    });

    it("handles delete-in-between race (without listEntries) without false unhealthy verdict", async () => {
      let deleted = false;
      const h = createHarness({
        includeListEntries: false,
        onGet(key, kvMap) {
          if (key === "session:deleted-before-get" && !deleted) {
            deleted = true;
            kvMap.delete("session:deleted-before-get");
          }
        },
      });
      h.kvMap.set(
        "session:survivor",
        makePersistedSummary("survivor", h.cwd, { runtimeId: "pi" }),
      );
      h.kvMap.set(
        "session:deleted-before-get",
        makePersistedSummary("deleted-before-get", h.cwd, { runtimeId: "pi" }),
      );

      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(h.sessions.hasSessionLoadFailure()).toBe(false);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "deleted-before-get",
        }),
      ).toBe("unreferenced");
    });

    it("detects post-startup corruption without making it sticky across subsequent healthy checks", async () => {
      const h = createHarness();
      h.kvMap.set(
        "session:good",
        makePersistedSummary("good", h.cwd, { runtimeId: "pi" }),
      );
      await h.sessions.hydrateFromStore();
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);

      // Case A: SQLite-style corrupt row (kv.get throws JSON parse error)
      h.throwOnGetKeys.add("session:corrupt-json");
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(false);
      expect(h.sessions.hasSessionLoadFailure()).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "orphan-1",
        }),
      ).toBe("unknown");
      expect(h.sessions.hasPersistedOrLiveSession("orphan-1")).toBe(true);

      // Once fixed/removed, subsequent check recovers (NOT sticky)
      h.throwOnGetKeys.delete("session:corrupt-json");
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(h.sessions.hasSessionLoadFailure()).toBe(false);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "orphan-1",
        }),
      ).toBe("unreferenced");
      expect(h.sessions.hasPersistedOrLiveSession("orphan-1")).toBe(false);

      // Case B: Key still listed in kv.list while kv.get returns undefined
      h.unreadableButListedKeys.add("session:unreadable-listed");
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(false);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "orphan-1",
        }),
      ).toBe("unknown");
      h.unreadableButListedKeys.delete("session:unreadable-listed");
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "orphan-1",
        }),
      ).toBe("unreferenced");

      // Case C: Malformed object (missing string id)
      h.kvMap.set("session:malformed", { notAnId: 123 });
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(false);
      h.kvMap.delete("session:malformed");
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
    });

    it("keeps startup hydrateFromStore failure permanently sticky even after corruption is removed", async () => {
      const h = createHarness();
      h.unreadableButListedKeys.add("session:corrupt-at-startup");

      await h.sessions.hydrateFromStore();
      expect(h.sessions.hasSessionLoadFailure()).toBe(true);
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(false);

      // Even after removing the corrupt record, startup hydration failure stays sticky
      h.unreadableButListedKeys.delete("session:corrupt-at-startup");
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(false);
      expect(h.sessions.hasSessionLoadFailure()).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "anything",
        }),
      ).toBe("unknown");
      expect(h.sessions.hasPersistedOrLiveSession("anything")).toBe(true);
    });
  });

  describe("Item 11: cleanSessions restores previous status only if still registered", () => {
    it("restores previous status when disposeSession fails before unregistering the session", async () => {
      const h = createHarness();
      const s = await h.sessions.createSession({ cwd: h.cwd });
      const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
      const internal = (
        h.sessions as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions.get(s.id)!;
      internal.archived = true;
      internal.archivedAt = oldMs;
      internal.lastActiveAt = oldMs;
      internal.status = "error";

      vi.spyOn(h.sessions, "disposeSession").mockRejectedValueOnce(
        new Error("early dispose failure"),
      );

      const res = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: false,
        archivedOnly: true,
        includeArchived: true,
        sessionIds: [s.id],
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
      });

      expect(res.sessionIds).toEqual([]);
      expect(res.failedItems).toEqual([
        { sessionId: s.id, error: "early dispose failure" },
      ]);
      // Still registered, so previous status ("error") MUST be restored (not left "disposed")
      expect(h.sessions.getSession(s.id)?.status).toBe("error");
    });

    it("does NOT restore status when disposeSession fails after unregistering the session", async () => {
      const h = createHarness();
      const s = await h.sessions.createSession({ cwd: h.cwd });
      const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
      const internal = (
        h.sessions as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions.get(s.id)!;
      internal.archived = true;
      internal.archivedAt = oldMs;
      internal.lastActiveAt = oldMs;
      internal.status = "idle";
      // runtimeSession.dispose throws -> finally block runs unregisterManagedSession
      internal.runtimeSession = {
        ref: { runtimeId: "stub", sessionId: s.id },
        async prompt() {},
        async abort() {},
        onEvent: () => () => {},
        async dispose() {
          throw new Error("runtime dispose boom");
        },
      };

      const res = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: false,
        archivedOnly: true,
        includeArchived: true,
        sessionIds: [s.id],
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
      });

      expect(res.sessionIds).toEqual([]);
      expect(res.failedItems).toEqual([
        { sessionId: s.id, error: "runtime dispose boom" },
      ]);
      // Session was unregistered during disposeSession's finally block -> status stays "disposed"
      expect(h.sessions.getSession(s.id)).toBeUndefined();
      expect(internal.status).toBe("disposed");
    });
  });

  describe("Item 12: idle/aborted subagents eligible only when root ancestor is archived and all checks pass", () => {
    it("allows idle and aborted subagents (including nested descendants) only under archived root when all other checks pass", async () => {
      const h = createHarness();
      const now = Date.now();
      const oldMs = now - 45 * 24 * 60 * 60 * 1000;
      const recentMs = now - 2 * 24 * 60 * 60 * 1000;

      const makeSession = async (
        opts: {
          readonly parentId?: string;
          readonly title: string;
          readonly archived?: boolean;
          readonly pinned?: boolean;
          readonly openTodos?: number;
          readonly lastActiveAt?: number;
          readonly status?: string;
        },
      ) => {
        const created = await h.sessions.createSession({
          cwd: h.cwd,
          ...(opts.parentId
            ? { metadata: { parentSessionId: opts.parentId } }
            : {}),
        });
        await h.sessions.updateSession(created.id, { title: opts.title });
        const internal = (
          h.sessions as unknown as {
            sessions: Map<string, Record<string, unknown>>;
          }
        ).sessions.get(created.id)!;
        internal.createdAt = opts.lastActiveAt ?? oldMs;
        internal.lastActiveAt = opts.lastActiveAt ?? oldMs;
        if (opts.archived) {
          internal.archived = true;
          internal.archivedAt = opts.lastActiveAt ?? oldMs;
        }
        if (opts.pinned) {
          internal.pinned = true;
        }
        if (opts.openTodos !== undefined) {
          internal.openTodos = opts.openTodos;
        }
        if (opts.status) {
          internal.status = opts.status;
        }
        return created.id;
      };

      const archivedRoot = await makeSession({
        title: "Archived Root",
        archived: true,
      });
      const archivedPinnedRoot = await makeSession({
        title: "Archived Pinned Root",
        archived: true,
        pinned: true,
      });
      const archivedBusyRoot = await makeSession({
        title: "Archived Busy Root",
        archived: true,
        status: "running",
      });
      const liveRoot = await makeSession({
        title: "Live Root",
        archived: false,
      });

      // Eligible under archived root
      const subIdleEligible = await makeSession({
        parentId: archivedRoot,
        title: "Idle Eligible",
      });
      const subAbortedEligible = await makeSession({
        parentId: archivedRoot,
        title: "Aborted Eligible",
      });
      const subGrandchildEligible = await makeSession({
        parentId: subIdleEligible,
        title: "Grandchild Idle Eligible",
      });

      // Blocked under archived root by other safety checks
      const subPatchReady = await makeSession({
        parentId: archivedRoot,
        title: "Idle Patch Ready",
      });
      const subOpenTodo = await makeSession({
        parentId: archivedRoot,
        title: "Idle Open Todo",
        openTodos: 1,
      });
      const subReminder = await makeSession({
        parentId: archivedRoot,
        title: "Idle Pending Reminder",
      });
      const subTooRecent = await makeSession({
        parentId: archivedRoot,
        title: "Idle Too Recent",
        lastActiveAt: recentMs,
      });
      const subUnderPinnedRoot = await makeSession({
        parentId: archivedPinnedRoot,
        title: "Idle Under Pinned Archived Root",
      });
      const subUnderBusyRoot = await makeSession({
        parentId: archivedBusyRoot,
        title: "Idle Under Busy Archived Root",
      });

      // Blocked under non-archived root (including grandchild whose immediate parent is archived!)
      const subIdleUnderLive = await makeSession({
        parentId: liveRoot,
        title: "Idle Under Live Root",
        archived: true,
      });
      const subAbortedUnderLive = await makeSession({
        parentId: liveRoot,
        title: "Aborted Under Live Root",
      });
      const subGrandchildUnderLive = await makeSession({
        parentId: subIdleUnderLive,
        title: "Grandchild Under Live Root",
      });

      h.kernel.services.register(
        "automations",
        {
          hasPendingReminder(sessionId: string) {
            return sessionId === subReminder;
          },
        },
        "test",
      );

      h.kernel.services.register(
        "agents",
        {
          listAgents() {
            return [
              {
                id: "ag_idle_ok",
                parentSessionId: archivedRoot,
                childSessionId: subIdleEligible,
                status: "idle",
              },
              {
                id: "ag_aborted_ok",
                parentSessionId: archivedRoot,
                childSessionId: subAbortedEligible,
                status: "aborted",
                endedAt: oldMs,
              },
              {
                id: "ag_grandchild_ok",
                parentSessionId: subIdleEligible,
                childSessionId: subGrandchildEligible,
                status: "idle",
              },
              {
                id: "ag_patch",
                parentSessionId: archivedRoot,
                childSessionId: subPatchReady,
                status: "idle",
                isolation: { status: "patch_ready", worktreePath: "/tmp/wt" },
              },
              {
                id: "ag_todo",
                parentSessionId: archivedRoot,
                childSessionId: subOpenTodo,
                status: "idle",
              },
              {
                id: "ag_reminder",
                parentSessionId: archivedRoot,
                childSessionId: subReminder,
                status: "aborted",
                endedAt: oldMs,
              },
              {
                id: "ag_recent",
                parentSessionId: archivedRoot,
                childSessionId: subTooRecent,
                status: "idle",
              },
              {
                id: "ag_pinned",
                parentSessionId: archivedPinnedRoot,
                childSessionId: subUnderPinnedRoot,
                status: "idle",
              },
              {
                id: "ag_busy",
                parentSessionId: archivedBusyRoot,
                childSessionId: subUnderBusyRoot,
                status: "aborted",
                endedAt: oldMs,
              },
              {
                id: "ag_live_idle",
                parentSessionId: liveRoot,
                childSessionId: subIdleUnderLive,
                status: "idle",
              },
              {
                id: "ag_live_aborted",
                parentSessionId: liveRoot,
                childSessionId: subAbortedUnderLive,
                status: "aborted",
                endedAt: oldMs,
              },
              {
                id: "ag_live_grandchild",
                parentSessionId: subIdleUnderLive,
                childSessionId: subGrandchildUnderLive,
                status: "idle",
              },
            ];
          },
        },
        "test",
      );

      const preview = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: true,
        targetKind: "subagents",
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
        now,
      });

      expect(new Set(preview.sessionIds)).toEqual(
        new Set([subIdleEligible, subAbortedEligible, subGrandchildEligible]),
      );

      const skippedById = new Map(
        (preview.skippedDetails ?? []).map((d) => [d.sessionId, d.reason]),
      );
      expect(skippedById.get(subPatchReady)).toBe("undelivered");
      expect(skippedById.get(subOpenTodo)).toBe("open_todos");
      expect(skippedById.get(subReminder)).toBe("waiting");
      expect(skippedById.get(subTooRecent)).toBe("too_recent");
      expect(skippedById.get(subUnderPinnedRoot)).toBe("pinned");
      expect(skippedById.get(subUnderBusyRoot)).toBe("running");
      expect(skippedById.get(subIdleUnderLive)).toBe("in_use");
      expect(skippedById.get(subAbortedUnderLive)).toBe("in_use");
      expect(skippedById.get(subGrandchildUnderLive)).toBe("in_use");

      // Execute disposal and verify only eligible subagents are removed
      const cleaned = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: false,
        targetKind: "subagents",
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
        now,
      });
      expect(h.sessions.getSession(subIdleEligible)).toBeUndefined();
      expect(h.sessions.getSession(subAbortedEligible)).toBeUndefined();
      expect(h.sessions.getSession(subGrandchildEligible)).toBeUndefined();
      expect(cleaned.sessionIds.length).toBeGreaterThanOrEqual(2);
      // Every blocked subagent must remain intact
      for (const keptId of [
        subPatchReady,
        subOpenTodo,
        subReminder,
        subTooRecent,
        subUnderPinnedRoot,
        subUnderBusyRoot,
        subIdleUnderLive,
        subAbortedUnderLive,
        subGrandchildUnderLive,
      ]) {
        expect(h.sessions.getSession(keptId)).toBeDefined();
      }
    });

    it("blocks idle and aborted subagents in the synchronous re-check when root is unarchived right before dispose", async () => {
      const h = createHarness();
      const now = Date.now();
      const oldMs = now - 45 * 24 * 60 * 60 * 1000;

      const root = await h.sessions.createSession({ cwd: h.cwd });
      const internalMap = (
        h.sessions as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions;
      const rootInternal = internalMap.get(root.id)!;
      rootInternal.archived = true;
      rootInternal.archivedAt = oldMs;
      rootInternal.lastActiveAt = oldMs;

      const subIdle = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { parentSessionId: root.id },
      });
      const subAborted = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { parentSessionId: root.id },
      });
      for (const id of [subIdle.id, subAborted.id]) {
        const entry = internalMap.get(id)!;
        entry.createdAt = oldMs;
        entry.lastActiveAt = oldMs;
      }

      h.kernel.services.register(
        "agents",
        {
          listAgents() {
            return [
              {
                id: "ag_idle_race",
                parentSessionId: root.id,
                childSessionId: subIdle.id,
                status: "idle",
              },
              {
                id: "ag_aborted_race",
                parentSessionId: root.id,
                childSessionId: subAborted.id,
                status: "aborted",
                endedAt: oldMs,
              },
            ];
          },
        },
        "test",
      );

      let selectedTargetIds: readonly string[] = [];
      const res = await h.sessions.cleanSessions(
        {
          mode: "dispose",
          dryRun: false,
          targetKind: "subagents",
          olderThanMs: 30 * 24 * 60 * 60 * 1000,
          now,
        },
        {
          beforeExecute(targetIds) {
            selectedTargetIds = [...targetIds];
            // Unarchive the root right before the synchronous re-check & dispose loop!
            rootInternal.archived = false;
            rootInternal.archivedAt = undefined;
          },
        },
      );

      // Both were selected while root was archived
      expect(new Set(selectedTargetIds)).toEqual(
        new Set([subIdle.id, subAborted.id]),
      );
      // Synchronous re-check caught the unarchive and blocked BOTH disposals as "in_use"
      expect(res.sessionIds).toEqual([]);
      expect(h.sessions.getSession(subIdle.id)).toBeDefined();
      expect(h.sessions.getSession(subAborted.id)).toBeDefined();
      const skippedById = new Map(
        (res.skippedDetails ?? []).map((d) => [d.sessionId, d.reason]),
      );
      expect(skippedById.get(subIdle.id)).toBe("in_use");
      expect(skippedById.get(subAborted.id)).toBe("in_use");
    });

    it("keeps an archived secretary session targeted by a pending or in-flight secretary switch (#52)", async () => {
      const h = createHarness();
      const now = Date.now();
      const oldMs = now - 45 * 24 * 60 * 60 * 1000;

      const archivedSecretary = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { role: "secretary", secretaryId: "default" },
      });
      const raceSecretary = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { role: "secretary", secretaryId: "default" },
      });

      const internalMap = (
        h.sessions as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions;
      for (const s of [archivedSecretary, raceSecretary]) {
        const entry = internalMap.get(s.id)!;
        entry.archived = true;
        entry.archivedAt = oldMs;
        entry.lastActiveAt = oldMs;
        entry.runtimeId = "stub";
        entry.runtimeSessionId = `rt-${s.id}`;
      }

      const pendingTargets = new Set<string>([archivedSecretary.id]);
      h.kernel.services.register(
        "secretary",
        {
          hasPendingSwitchTarget(sessionId: string): boolean {
            return pendingTargets.has(sessionId);
          },
        },
        "test",
      );

      // Preview keeps archivedSecretary (already pending switch), selects raceSecretary
      const preview = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: true,
        archivedOnly: true,
        includeArchived: true,
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
        now,
      });
      expect(preview.sessionIds).toEqual([raceSecretary.id]);
      expect(
        preview.skippedDetails?.find((d) => d.sessionId === archivedSecretary.id),
      ).toMatchObject({
        reason: "waiting",
        detail: "pending secretary switch",
      });

      // Between selection and dispose, raceSecretary becomes a pending switch target too.
      const res = await h.sessions.cleanSessions(
        {
          mode: "dispose",
          dryRun: false,
          archivedOnly: true,
          includeArchived: true,
          olderThanMs: 30 * 24 * 60 * 60 * 1000,
          now,
        },
        {
          beforeExecute() {
            pendingTargets.add(raceSecretary.id);
          },
        },
      );

      expect(res.sessionIds).toEqual([]);
      expect(
        res.skippedDetails?.find((d) => d.sessionId === raceSecretary.id),
      ).toMatchObject({
        reason: "waiting",
        detail: "pending secretary switch",
      });

      // Both sessions remain alive, referenced for runtime orphan cleanup, and present for bash-outputs cleanup.
      await h.sessions.checkPersistedSessionsHealthy();
      for (const s of [archivedSecretary, raceSecretary]) {
        expect(h.sessions.getSession(s.id)).toBeDefined();
        expect(
          h.sessions.getSessionStateForStorage({
            runtimeId: "stub",
            runtimeSessionId: `rt-${s.id}`,
          }),
        ).toBe("referenced");
        expect(h.sessions.hasPersistedOrLiveSession(s.id)).toBe(true);
      }
    });
  });

  describe("Fix 6 + Fix 1 (session-service): getSessionStateForStorage health gating, cleanSessions descendant claim, and pruneWorktrees recheck", () => {
    it("Fix 6: getSessionStateForStorage returns unknown until checkPersistedSessionsHealthy succeeds", async () => {
      const h = createHarness();
      h.kvMap.set(
        "session:persisted-only",
        makePersistedSummary("persisted-only", h.cwd, {
          runtimeId: "pi",
          runtimeSessionId: "rt-persisted-only",
        }),
      );
      await h.sessions.hydrateFromStore();

      // Before checkPersistedSessionsHealthy has run (lastPersistedCheckHealthy === undefined):
      // MUST return "unknown" (S3), never "unreferenced" or "referenced".
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "rt-persisted-only",
        }),
      ).toBe("unknown");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "never-existed",
        }),
      ).toBe("unknown");

      // Once health check passes, state resolves accurately.
      expect(await h.sessions.checkPersistedSessionsHealthy()).toBe(true);
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "rt-persisted-only",
        }),
      ).toBe("referenced");
      expect(
        h.sessions.getSessionStateForStorage({
          runtimeId: "pi",
          runtimeSessionId: "never-existed",
        }),
      ).toBe("unreferenced");
    });

    it("Fix 1 (cleanSessions): claims descendants disposed synchronously before disposeSession awaits", async () => {
      const h = createHarness();
      const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;

      const root = await h.sessions.createSession({ cwd: h.cwd });
      const child = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { parentSessionId: root.id },
      });
      await h.sessions.archiveSession(root.id, { force: true });
      const internalMap = (
        h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
      ).sessions;
      for (const sid of [root.id, child.id]) {
        const m = internalMap.get(sid)!;
        m.archivedAt = oldMs;
        m.lastActiveAt = oldMs;
        m.createdAt = oldMs;
      }

      let notifyKillStarted!: () => void;
      const killStarted = new Promise<void>((r) => {
        notifyKillStarted = r;
      });
      let releaseKill!: () => void;
      const killGate = new Promise<void>((r) => {
        releaseKill = r;
      });
      h.kernel.services.register("agents", {
        listAgents: () => [
          {
            id: "ag_child",
            parentSessionId: root.id,
            childSessionId: child.id,
            status: "expired",
            endedAt: oldMs,
          },
        ],
        async killAll() {
          notifyKillStarted();
          await killGate;
        },
        async purgeBySession() {},
      });

      const cleanPromise = h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: false,
        archivedOnly: true,
        includeArchived: true,
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
      });

      await killStarted;
      // While disposeSession(root) is paused at agents.killAll, descendant child is ALREADY
      // claimed disposed synchronously and cannot be pinned or prompted.
      await expect(
        h.sessions.updateSession(child.id, { pinned: true }),
      ).rejects.toMatchObject({ code: "SESSION_DISPOSED" });

      releaseKill();
      const res = await cleanPromise;
      expect(res.sessionIds).toEqual([root.id]);
      expect(h.sessions.getSession(root.id)).toBeUndefined();
      expect(h.sessions.getSession(child.id)).toBeUndefined();
    });

    it("Fix 1 (pruneWorktrees): re-checks live session attachment synchronously inside worktreeRemove after resolveDefaultBranchRef await", async () => {
      const h = createHarness();
      const repoDir = makeTempDir("mira-wt-recheck-repo-");
      const remoteDir = makeTempDir("mira-wt-recheck-remote-");
      const gitRun = (cwd: string, args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

      gitRun(remoteDir, ["init", "--bare", "-b", "custom-base"]);
      gitRun(repoDir, ["init", "-b", "custom-base"]);
      gitRun(repoDir, ["config", "user.email", "t@example.com"]);
      gitRun(repoDir, ["config", "user.name", "T"]);
      fs.writeFileSync(path.join(repoDir, "README.md"), "# hi\n", "utf8");
      gitRun(repoDir, ["add", "README.md"]);
      gitRun(repoDir, ["commit", "-m", "init"]);
      gitRun(repoDir, ["remote", "add", "origin", remoteDir]);
      gitRun(repoDir, ["push", "-u", "origin", "custom-base"]);
      // Detach main checkout HEAD so resolveDefaultBranchRef returns undefined
      // (no origin/HEAD, no main/master, no main-worktree branch).
      gitRun(repoDir, ["checkout", "--detach"]);

      // Create a managed worktree pushed to origin so unpushedCommits === 0, while no
      // origin/HEAD or main/master exists so inspected.defaultBranchRef is undefined and
      // git.worktreeRemove awaits resolveDefaultBranchRef right before removal.
      const managedBase = path.join(
        h.miraHome,
        "worktrees",
        path.basename(repoDir),
      );
      fs.mkdirSync(managedBase, { recursive: true });
      const wtPath = path.join(managedBase, "race-wt");
      gitRun(repoDir, ["worktree", "add", "-b", "mira/race-wt", wtPath, "HEAD"]);
      gitRun(wtPath, ["push", "-u", "origin", "mira/race-wt"]);

      // Seed an archived session pointing at repoDir so pruneWorktrees discovers repoDir
      const seed = await h.sessions.createSession({ cwd: repoDir });
      await h.sessions.archiveSession(seed.id, { force: true });

      const gitSvc = (
        h.sessions as unknown as {
          getGitService(): {
            resolveDefaultBranchRef(
              repoRoot: string,
            ): Promise<{ readonly ref: string; readonly localName: string } | undefined>;
          };
        }
      ).getGitService();
      h.kernel.services.register("git", gitSvc, "test");
      const origResolve = gitSvc.resolveDefaultBranchRef.bind(gitSvc);
      let resolveCalls = 0;
      let injected = false;
      const resolveSpy = vi
        .spyOn(gitSvc, "resolveDefaultBranchRef")
        .mockImplementation(async (root: string) => {
          resolveCalls++;
          const result = await origResolve(root);
          // Call 1 is inside worktreeInspect; call 2 is inside git.worktreeRemove
          // AFTER pruneWorktrees' pre-removal checkWorktreeLiveReferencesSync!
          if (resolveCalls === 2 && !injected) {
            injected = true;
            // Attach a new live session to the worktree during worktreeRemove's async prep!
            await h.sessions.createSession({ cwd: wtPath });
          }
          return result;
        });

      try {
        const res = await h.sessions.pruneWorktrees({
          dryRun: false,
          paths: [wtPath],
        });
        expect(injected).toBe(true);
        expect(res.removed).toBe(0);
        expect(res.retained).toBe(1);
        expect(res.items[0]).toMatchObject({
          action: "retained",
          retainReason: "in_use",
        });
        expect(fs.existsSync(path.join(wtPath, "README.md"))).toBe(true);
      } finally {
        resolveSpy.mockRestore();
      }
    });
  });

  describe("#55: sessions actively managed by Autopilot (e.g. secretary multi-project takeover)", () => {
    it("excludes autopilot-managed sessions and their subagents from sessions.archived and sessions.subagents at scan and sync recheck", async () => {
      const h = createHarness();
      const now = Date.now();
      const oldMs = now - 45 * 24 * 60 * 60 * 1000;

      // Project A: idle managed root with a finished terminal subagent
      const managedRoot = await h.sessions.createSession({ cwd: h.cwd });
      const managedChild = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { parentSessionId: managedRoot.id },
      });

      // Project B: root that becomes managed between preview and dispose, with a terminal subagent
      const raceRoot = await h.sessions.createSession({ cwd: h.cwd });
      const raceChild = await h.sessions.createSession({
        cwd: h.cwd,
        metadata: { parentSessionId: raceRoot.id },
      });

      // Archived root still bound to an enabled autopilot run (e.g. before async settlement)
      const archivedBound = await h.sessions.createSession({ cwd: h.cwd });
      const archivedRace = await h.sessions.createSession({ cwd: h.cwd });

      const internalMap = (
        h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
      ).sessions;
      for (const s of [managedRoot, managedChild, raceRoot, raceChild]) {
        const entry = internalMap.get(s.id)!;
        entry.lastActiveAt = oldMs;
        entry.createdAt = oldMs;
      }
      for (const s of [archivedBound, archivedRace]) {
        const entry = internalMap.get(s.id)!;
        entry.archived = true;
        entry.archivedAt = oldMs;
        entry.lastActiveAt = oldMs;
        entry.createdAt = oldMs;
      }

      h.kernel.services.register(
        "agents",
        {
          listAgents: () => [
            {
              id: "ag_managed_child",
              parentSessionId: managedRoot.id,
              childSessionId: managedChild.id,
              status: "expired",
              endedAt: oldMs,
            },
            {
              id: "ag_race_child",
              parentSessionId: raceRoot.id,
              childSessionId: raceChild.id,
              status: "failed",
              endedAt: oldMs,
            },
          ],
          async killAll() {},
          async purgeBySession() {},
        },
        "test",
      );

      const managedIds = new Set<string>([managedRoot.id, archivedBound.id]);
      h.kernel.services.register(
        "autopilot",
        {
          isSessionManaged(sessionId: string): boolean {
            return managedIds.has(sessionId);
          },
        },
        "test",
      );

      // 1. sessions.subagents: managedChild is kept at scan time; raceChild becomes protected before dispose
      const subPreview = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: true,
        targetKind: "subagents",
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
        now,
      });
      expect(subPreview.sessionIds).toEqual([raceChild.id]);
      expect(
        subPreview.skippedDetails?.find((d) => d.sessionId === managedChild.id),
      ).toMatchObject({
        reason: "in_use",
        detail: "managed by autopilot",
      });

      const subClean = await h.sessions.cleanSessions(
        {
          mode: "dispose",
          dryRun: false,
          targetKind: "subagents",
          olderThanMs: 30 * 24 * 60 * 60 * 1000,
          now,
        },
        {
          beforeExecute() {
            managedIds.add(raceRoot.id);
          },
        },
      );
      expect(subClean.sessionIds).toEqual([]);
      expect(
        subClean.skippedDetails?.find((d) => d.sessionId === raceChild.id),
      ).toMatchObject({
        reason: "in_use",
        detail: "managed by autopilot",
      });
      expect(h.sessions.getSession(managedChild.id)).toBeDefined();
      expect(h.sessions.getSession(raceChild.id)).toBeDefined();

      // 2. sessions.archived: archivedBound kept at scan time; archivedRace becomes protected before dispose
      const archPreview = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: true,
        archivedOnly: true,
        includeArchived: true,
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
        now,
      });
      expect(archPreview.sessionIds).toEqual([archivedRace.id]);
      expect(
        archPreview.skippedDetails?.find((d) => d.sessionId === archivedBound.id),
      ).toMatchObject({
        reason: "in_use",
        detail: "managed by autopilot",
      });

      const archClean = await h.sessions.cleanSessions(
        {
          mode: "dispose",
          dryRun: false,
          archivedOnly: true,
          includeArchived: true,
          olderThanMs: 30 * 24 * 60 * 60 * 1000,
          now,
        },
        {
          beforeExecute() {
            managedIds.add(archivedRace.id);
          },
        },
      );
      expect(archClean.sessionIds).toEqual([]);
      expect(
        archClean.skippedDetails?.find((d) => d.sessionId === archivedRace.id),
      ).toMatchObject({
        reason: "in_use",
        detail: "managed by autopilot",
      });
      expect(h.sessions.getSession(archivedBound.id)).toBeDefined();
      expect(h.sessions.getSession(archivedRace.id)).toBeDefined();

      // 3. Once autopilot stops managing a session, normal eligibility resumes
      managedIds.delete(managedRoot.id);
      const afterRelease = await h.sessions.cleanSessions({
        mode: "dispose",
        dryRun: true,
        targetKind: "subagents",
        olderThanMs: 30 * 24 * 60 * 60 * 1000,
        now,
      });
      expect(afterRelease.sessionIds).toEqual([managedChild.id]);
    });
  });
});
